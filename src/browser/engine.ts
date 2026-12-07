import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Frame, type Page } from 'playwright';

/** Chrome's own UI pages: never a page of the flow, never shown to a viewer. */
export const isBrowserInternalUrl = (url: string): boolean => /^(chrome|chrome-untrusted|chrome-search|chrome-extension|devtools|edge):/i.test(url);
import type { Kernel } from '../contracts/kernel.js';
import type { BrowserProfile } from '../contracts/rows.js';
import { SYSTEM } from '../contracts/types.js';
import { ConductorError, errorMessage, forbidden } from '../shared/errors.js';
import { redact, TimeoutError, withTimeout } from '../shared/util.js';
import { scrubPlaintextStores } from './at-rest.js';
import { profileProcesses, type ProfileProcesses } from './processes.js';
import { decryptJar, encryptJar } from './crypto.js';
import { newDevtoolsLog, watchPage, type DevtoolsLog } from './devtools.js';
import { finishRecording, type ActiveRecording } from './recording.js';
import { hostOf, isUrlAllowed } from './domains.js';
import { SENSITIVE_VALUES_JS } from './page-scripts.js';
import type { ProfileSettings, ProfileStore } from './profiles.js';

export const COOKIE_JAR_FILE = 'cookies.enc';

type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>;

/** One run's live browser: a leased profile, its context and the tab the agent is on. */
export interface RunBrowser {
  readonly runId: string;
  readonly orgId: string;
  readonly agentId: string;
  readonly profileId: string;
  readonly profileDir: string;
  readonly context: BrowserContext;
  /** Set when attached to an external Chrome over CDP (we disconnect instead of closing it). */
  readonly browser: Browser | null;
  readonly ownedPages: Set<Page>;
  page: Page;
  /** Hosts the navigation guard refused since the current tool call started. */
  blockedHosts: string[];
  /** Values that must never appear in tool output for the rest of the run (filled secrets, password fields). */
  readonly secrets: Set<string>;
  /** Console and network activity of every tab, for the `devtools` tool. */
  readonly devtools: DevtoolsLog;
  /** The tab being recorded by `record_start`, until `record_stop` (or the run ends). */
  recording?: ActiveRecording;
}

export interface EngineOptions {
  headless: boolean;
  actionTimeoutMs?: number;
  navigationTimeoutMs?: number;
  /** Ceiling on each teardown step (saving cookies, closing the browser) before it is forced. Default 10s. */
  closeStepTimeoutMs?: number;
  /** Whether a run is still in flight. A lease held by an ended run is then taken over instead of refused. */
  isRunAlive?: (runId: string) => boolean;
  /** Finds and kills Chrome processes left on a profile folder (tests substitute it). */
  processes?: ProfileProcesses;
}

const DEFAULT_CLOSE_STEP_MS = 10_000;

export interface RunIdentity {
  orgId: string;
  agentId: string;
  runId: string;
}

/** Launches and tears down per-run browser contexts over leased persistent profiles. */
/**
 * Camera, microphone and screen-share requests get a synthetic feed (a test pattern and a tone), granted
 * without a prompt. Pages that require a share to go on (a proctored session's "share your entire screen"
 * check) work, and nothing real from this machine's screen, camera or microphone ever reaches a page.
 * Not applied to an attached Chrome (CDP), which is the user's own browser.
 */
export const SYNTHETIC_MEDIA_ARGS = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'];

export class BrowserEngine {
  private readonly runs = new Map<string, RunBrowser>();
  private readonly launching = new Map<string, Promise<RunBrowser>>();
  /** Teardowns in progress: a second close joins the first, and a takeover waits for it. */
  private readonly closing = new Map<string, Promise<void>>();
  /** Runs whose close gave up waiting for their launch: the launch closes itself when it lands. */
  private readonly abandoned = new Set<string>();

  constructor(private readonly kernel: Kernel, private readonly profiles: ProfileStore, private readonly opts: EngineOptions) {}

  peek(runId: string): RunBrowser | undefined {
    return this.runs.get(runId);
  }

  liveRunIds(): string[] {
    return [...this.runs.keys()];
  }

  /** The run's browser, launching it (and taking the profile lease) on first use. */
  async acquire(id: RunIdentity): Promise<RunBrowser> {
    const existing = this.runs.get(id.runId) ?? (await this.launching.get(id.runId));
    if (existing) {
      if (existing.orgId !== id.orgId || existing.agentId !== id.agentId) throw forbidden('browser session belongs to another agent');
      return existing;
    }
    const p = this.launch(id).finally(() => this.launching.delete(id.runId));
    this.launching.set(id.runId, p);
    return p;
  }

  private get processes(): ProfileProcesses {
    return this.opts.processes ?? profileProcesses;
  }

  private get closeStepMs(): number {
    return this.opts.closeStepTimeoutMs ?? DEFAULT_CLOSE_STEP_MS;
  }

  private async launch(id: RunIdentity): Promise<RunBrowser> {
    const profile = this.profiles.ensure(id.orgId, id.agentId);
    const deadHolder = this.profiles.acquireLease(id.orgId, profile.id, id.runId, this.opts.isRunAlive);
    try {
      // A run that ended without closing its browser: finish (or force) that close before reusing the folder.
      if (deadHolder) await this.close(deadHolder);
      const dir = this.profiles.dir(profile);
      const settings = this.profiles.settings(profile);
      const engine = settings.engine;
      // We hold the lease, so any Chrome still on this folder belongs to a run that is gone
      // (a wedged close, or a daemon restart that left it behind). It would block the launch.
      if (engine.kind !== 'cdp') await this.reapStrays(id, profile.id, dir);
      let context: BrowserContext;
      let browser: Browser | null = null;
      if (engine.kind === 'cdp') {
        browser = await chromium.connectOverCDP(engine.endpoint);
        const first = browser.contexts()[0];
        if (!first) {
          await browser.close().catch(() => {});
          throw new ConductorError('unavailable', 'the Chrome at the CDP endpoint exposes no browser context');
        }
        context = first;
      } else {
        context = await chromium.launchPersistentContext(dir, {
          // Per-profile headed mode wins over the daemon default (a visible window on this Mac).
          headless: settings.headed === null ? this.opts.headless : !settings.headed,
          viewport: { width: 1280, height: 800 },
          acceptDownloads: true,
          // Playwright's `--enable-automation` sets `navigator.webdriver` and shows the automation
          // infobar; bot checks (Cloudflare Turnstile on LinkedIn) then fail every time, including
          // when a human clicks the checkbox during a takeover. Launch like a normal browser instead.
          ignoreDefaultArgs: ['--enable-automation'],
          args: ['--disable-blink-features=AutomationControlled', ...SYNTHETIC_MEDIA_ARGS],
          ...(engine.kind === 'channel' ? { channel: engine.channel } : {}),
        });
      }
      context.setDefaultTimeout(this.opts.actionTimeoutMs ?? 15_000);
      context.setDefaultNavigationTimeout(this.opts.navigationTimeoutMs ?? 30_000);
      const ownedPages = new Set<Page>();
      // On an attached Chrome never hijack the user's own tabs: work in a tab of our own.
      const page = browser ? await context.newPage() : (context.pages()[0] ?? (await context.newPage()));
      ownedPages.add(page);
      const rb: RunBrowser = {
        runId: id.runId, orgId: id.orgId, agentId: id.agentId, profileId: profile.id, profileDir: dir,
        context, browser, ownedPages, page, blockedHosts: [], secrets: new Set(), devtools: newDevtoolsLog(),
      };
      const now = () => this.kernel.clock.now();
      watchPage(rb.devtools, page, now);
      await this.restoreCookies(rb, profile);
      if (profile.domainAllowlist.length > 0) await this.installNavigationGuard(rb);
      context.on('page', (p) => {
        // Chrome's own pages (settings, "About Chrome", what's new) are never part of the flow: close them.
        if (isBrowserInternalUrl(p.url())) {
          void p.close().catch(() => {});
          return;
        }
        // Popups / target=_blank become the active tab so the agent follows the flow.
        const previous = rb.page;
        watchPage(rb.devtools, p, now);
        rb.ownedPages.add(p);
        rb.page = p;
        // A popup that only turns into one of Chrome's own pages after opening goes too, and focus returns.
        const watch = (f: Frame): void => {
          if (f !== p.mainFrame() || !isBrowserInternalUrl(f.url())) return;
          p.off('framenavigated', watch);
          rb.ownedPages.delete(p);
          if (rb.page === p) rb.page = previous;
          void p.close().catch(() => {});
        };
        p.on('framenavigated', watch);
      });
      context.on('close', () => {
        if (this.runs.get(id.runId) !== rb) return;
        this.runs.delete(id.runId);
        this.profiles.releaseLease(rb.orgId, rb.profileId, rb.runId);
      });
      this.runs.set(id.runId, rb);
      if (this.abandoned.delete(id.runId)) {
        // The run ended while we were still launching: nobody will use this browser.
        void this.close(id.runId);
        return rb;
      }
      this.kernel.audit.record({
        orgId: id.orgId, actor: { kind: 'agent', id: id.agentId, runId: id.runId }, action: 'browser.lease_acquired',
        entityKind: 'browser_profile', entityId: profile.id, runId: id.runId, data: { engine: engine.kind },
      });
      return rb;
    } catch (e) {
      this.profiles.releaseLease(id.orgId, profile.id, id.runId);
      throw e;
    }
  }

  /** The agent's browser profile (created on first use), without launching a browser. */
  profileFor(orgId: string, agentId: string): BrowserProfile {
    return this.profiles.ensure(orgId, agentId);
  }

  /** Engine / headed / 1Password settings of the run's profile. */
  settingsOf(rb: RunBrowser): ProfileSettings {
    return this.profiles.settings(this.profileOf(rb));
  }

  /** Current profile row (allowlist / sensitive domains may be edited mid-run). */
  profileOf(rb: RunBrowser): BrowserProfile {
    return this.profiles.get(rb.orgId, rb.profileId);
  }

  /** The tab the agent is on; falls back to another open tab (or a new one) if it was closed. */
  async activePage(rb: RunBrowser): Promise<Page> {
    if (!rb.page.isClosed()) return rb.page;
    const open = [...rb.ownedPages].filter((p) => !p.isClosed());
    const next = open[open.length - 1] ?? (await rb.context.newPage());
    rb.ownedPages.add(next);
    rb.page = next;
    return next;
  }

  /** Tabs the run may see and control (on an attached Chrome: only the ones it opened). */
  pages(rb: RunBrowser): Page[] {
    for (const p of rb.ownedPages) if (p.isClosed()) rb.ownedPages.delete(p);
    return [...rb.ownedPages];
  }

  /** Block top-level document requests to hosts off the profile's allowlist. */
  private async installNavigationGuard(rb: RunBrowser): Promise<void> {
    await rb.context.route('**/*', async (route) => {
      const req = route.request();
      let topLevelDocument = false;
      try {
        topLevelDocument = req.isNavigationRequest() && req.frame().parentFrame() === null;
      } catch {
        /* service-worker requests have no frame */
      }
      if (topLevelDocument) {
        let allowlist: string[] = [];
        try {
          allowlist = this.profileOf(rb).domainAllowlist;
        } catch {
          /* profile vanished: fail closed below only if we had a list */
        }
        const host = hostOf(req.url());
        if (allowlist.length > 0 && host !== null && !isUrlAllowed(req.url(), allowlist)) {
          this.kernel.audit.record({
            orgId: rb.orgId, actor: { kind: 'agent', id: rb.agentId, runId: rb.runId }, action: 'browser.navigation_blocked',
            entityKind: 'browser_profile', entityId: rb.profileId, runId: rb.runId, data: { host },
          });
          rb.blockedHosts.push(host);
          await route.abort('blockedbyclient').catch(() => {});
          return;
        }
      }
      await route.continue().catch(() => {});
    });
  }

  /**
   * Defence in depth for navigations the request guard cannot see (allowlist
   * added mid-run, history API): if the tab sits on an off-list host, park it
   * on about:blank and report the blocked host.
   */
  async enforceAllowlist(rb: RunBrowser, page: Page): Promise<string | null> {
    const allowlist = this.profileOf(rb).domainAllowlist;
    const url = page.url();
    if (isUrlAllowed(url, allowlist)) return null;
    await page.goto('about:blank').catch(() => {});
    return hostOf(url) ?? url.slice(0, 80);
  }

  /** Merge the encrypted at-rest jar into a live store that lost cookies (session cookies, wiped profile dir). */
  private async restoreCookies(rb: RunBrowser, profile: BrowserProfile): Promise<void> {
    const file = join(rb.profileDir, COOKIE_JAR_FILE);
    if (!existsSync(file)) return;
    try {
      const key = await this.profiles.cookieKey(profile, false);
      if (!key) throw new Error('cookie vault key is missing from the secret store');
      const state = JSON.parse(decryptJar(readFileSync(file), key)) as StorageState;
      const live = await rb.context.cookies();
      if (live.length === 0 && !rb.browser) {
        // Cookie store missing/empty: restore the full state (cookies + localStorage).
        try {
          await rb.context.setStorageState(state);
          return;
        } catch (e) {
          this.kernel.log.warn({ err: errorMessage(e), profileId: profile.id }, 'full storage-state restore failed; restoring cookies only');
        }
      }
      const has = new Set(live.map((c) => `${c.name}\n${c.domain}\n${c.path}`));
      const missing = state.cookies.filter((c) => !has.has(`${c.name}\n${c.domain}\n${c.path}`));
      if (missing.length > 0) await rb.context.addCookies(missing);
    } catch (e) {
      this.kernel.log.warn({ err: errorMessage(e), profileId: profile.id }, 'could not restore encrypted cookie jar');
    }
  }

  /** Export the context's storage state to `<profileDir>/cookies.enc` (AES-256-GCM, key in the secret store). */
  async flushCookies(rb: RunBrowser): Promise<void> {
    const state = await rb.context.storageState({ indexedDB: true });
    const key = await this.profiles.cookieKey(this.profileOf(rb), true);
    if (!key) throw new ConductorError('internal', 'could not obtain cookie vault key');
    const file = join(rb.profileDir, COOKIE_JAR_FILE);
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, encryptJar(JSON.stringify(state), key), { mode: 0o600 });
    renameSync(tmp, file);
  }

  /** Kill Chrome processes left on a profile folder this engine has no live browser on. */
  private async reapStrays(id: RunIdentity, profileId: string, dir: string): Promise<void> {
    if ([...this.runs.values()].some((rb) => rb.profileDir === dir)) return;
    const killed = await this.processes.kill(dir).catch(() => []);
    if (killed.length === 0) return;
    this.kernel.log.warn({ runId: id.runId, profileId, pids: killed }, 'killed a browser left running on the profile by an ended run');
    this.kernel.audit.record({
      orgId: id.orgId, actor: SYSTEM, action: 'browser.stray_killed', entityKind: 'browser_profile', entityId: profileId, runId: id.runId,
      data: { pids: killed },
    });
    await new Promise((r) => setTimeout(r, 300)); // let the OS reap them and drop the folder lock
  }

  /**
   * Persist the storage state encrypted, close the context (or detach from an
   * external Chrome), remove Chromium's plaintext stores and release the lease.
   * At rest the profile directory then holds credentials only inside `cookies.enc`.
   *
   * Every step is bounded: a page stuck in a script can make Playwright wait
   * forever, and the lease is only freed at the end. A step that does not finish
   * in time is forced (cookies are saved without page storage, the browser is
   * killed), and the lease is always released.
   */
  close(runId: string): Promise<void> {
    const inFlight = this.closing.get(runId);
    if (inFlight) return inFlight;
    const p = this.closeNow(runId).finally(() => this.closing.delete(runId));
    this.closing.set(runId, p);
    return p;
  }

  private async closeNow(runId: string): Promise<void> {
    const step = this.closeStepMs;
    const launching = this.launching.get(runId);
    if (launching) {
      try {
        await withTimeout(launching.catch(() => {}), step, 'launching the browser');
      } catch {
        this.abandoned.add(runId); // it closes itself when (if) the launch lands; a failed launch releases its own lease
        return;
      }
    }
    const rb = this.runs.get(runId);
    if (!rb) return;
    this.runs.delete(runId);
    // A recording still running when the run ends is finished, so its video is complete on disk.
    if (rb.recording) await withTimeout(finishRecording(rb.recording, { upscale: false }), step, 'saving the recording').catch(() => {});
    rb.recording = undefined;
    let sealed = false;
    try {
      await withTimeout(this.flushCookies(rb), step, 'saving the cookie jar');
      sealed = true;
    } catch (e) {
      this.kernel.log.warn({ err: errorMessage(e), runId }, 'could not persist the full storage state; saving cookies only');
      // Page storage is read through the pages, which a stuck script blocks; cookies come from the browser itself.
      try {
        await withTimeout(this.flushCookiesOnly(rb), step, 'saving cookies');
        sealed = true;
      } catch (e2) {
        this.kernel.log.warn({ err: errorMessage(e2), runId }, 'could not persist encrypted cookie jar');
      }
    }
    let forced = false;
    try {
      if (rb.browser) {
        for (const p of rb.ownedPages) await withTimeout(p.close(), step, 'closing a tab').catch(() => {});
        await withTimeout(rb.browser.close(), step, 'detaching from Chrome');
      } else {
        await withTimeout(rb.context.close(), step, 'closing the browser');
      }
    } catch (e) {
      this.kernel.log.warn({ err: errorMessage(e), runId }, 'browser context did not close cleanly');
      if (!rb.browser && e instanceof TimeoutError) {
        // Never the owner's own Chrome (CDP): only a browser we launched on our own profile folder.
        const killed = await this.processes.kill(rb.profileDir).catch(() => []);
        forced = true;
        this.kernel.audit.record({
          orgId: rb.orgId, actor: SYSTEM, action: 'browser.force_closed', entityKind: 'browser_profile', entityId: rb.profileId, runId,
          data: { pids: killed, reason: e.message },
        });
        await new Promise((r) => setTimeout(r, 300));
      }
    } finally {
      if (!rb.browser) {
        // Only when the jar was written: otherwise the plaintext store is the last copy of the login.
        if (sealed) {
          const { failed } = scrubPlaintextStores(rb.profileDir);
          if (failed.length > 0) this.kernel.log.warn({ runId, profileId: rb.profileId, failed: failed.length }, 'some plaintext browser stores could not be removed');
        } else {
          this.kernel.log.warn({ runId, profileId: rb.profileId }, 'browser profile left unencrypted at rest: the cookie jar could not be written');
        }
      }
      this.profiles.releaseLease(rb.orgId, rb.profileId, rb.runId);
      this.kernel.audit.record({
        orgId: rb.orgId, actor: SYSTEM, action: 'browser.lease_released', entityKind: 'browser_profile', entityId: rb.profileId, runId,
        ...(forced ? { data: { forced: true } } : {}),
      });
    }
  }

  /** Cookies only, merged over the page storage of the last full jar (which a stuck page could not give us). */
  private async flushCookiesOnly(rb: RunBrowser): Promise<void> {
    const cookies = await rb.context.cookies();
    const key = await this.profiles.cookieKey(this.profileOf(rb), true);
    if (!key) throw new ConductorError('internal', 'could not obtain cookie vault key');
    const file = join(rb.profileDir, COOKIE_JAR_FILE);
    let origins: StorageState['origins'] = [];
    if (existsSync(file)) {
      try {
        origins = (JSON.parse(decryptJar(readFileSync(file), key)) as StorageState).origins ?? [];
      } catch {
        /* unreadable old jar: cookies alone still keep the logins */
      }
    }
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, encryptJar(JSON.stringify({ cookies, origins }), key), { mode: 0o600 });
    renameSync(tmp, file);
  }

  /**
   * A tool call on this tab did not finish in time: the page is most likely stuck in a
   * script. Give the run a fresh tab on the same URL and close the stuck one, so the
   * next call works instead of hanging the same way. Returns the URL it reopened.
   */
  async recoverTab(rb: RunBrowser, stuck: Page): Promise<string> {
    const step = this.closeStepMs;
    const url = stuck.isClosed() ? 'about:blank' : stuck.url();
    const fresh = await withTimeout(rb.context.newPage(), step, 'opening a fresh tab');
    rb.ownedPages.add(fresh);
    rb.page = fresh;
    rb.ownedPages.delete(stuck);
    await withTimeout(stuck.close({ runBeforeUnload: false }), step, 'closing the stuck tab').catch(() => {});
    if (/^https?:/i.test(url)) {
      await fresh.goto(url, { waitUntil: 'domcontentloaded', timeout: this.opts.navigationTimeoutMs ?? 30_000 }).catch(() => {});
      await this.enforceAllowlist(rb, fresh).catch(() => null);
    }
    return fresh.url();
  }

  async closeAll(): Promise<void> {
    const ids = new Set([...this.runs.keys(), ...this.launching.keys()]);
    await Promise.all([...ids].map((id) => this.close(id)));
  }

  /** Remember what is currently typed into password / secret-filled fields so it can be redacted from output. */
  async collectSensitiveValues(rb: RunBrowser, page: Page): Promise<void> {
    for (const frame of page.frames()) {
      try {
        const values = await frame.evaluate(SENSITIVE_VALUES_JS);
        for (const v of values) if (typeof v === 'string' && v.length > 0) rb.secrets.add(v);
      } catch {
        /* detached or cross-process frame mid-navigation */
      }
    }
  }

  /** Redact every known secret value (raw, URL-encoded, JSON-escaped) plus anything credential-shaped. */
  scrub(rb: RunBrowser | undefined, text: string): string {
    let out = text;
    if (rb) {
      const needles = new Set<string>();
      const short: string[] = [];
      for (const s of rb.secrets) {
        if (s.length < 4) {
          short.push(s);
          continue;
        }
        needles.add(s);
        needles.add(encodeURIComponent(s));
        needles.add(JSON.stringify(s).slice(1, -1));
        needles.add(s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'));
      }
      for (const n of [...needles].sort((a, b) => b.length - a.length)) out = out.split(n).join('[REDACTED]');
      // Very short secrets (PINs) are only redacted as whole tokens so ordinary text survives.
      for (const s of short) {
        const esc = s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        out = out.replace(new RegExp(`(?<![A-Za-z0-9])${esc}(?![A-Za-z0-9])`, 'g'), '[REDACTED]');
      }
    }
    return redact(out);
  }
}
