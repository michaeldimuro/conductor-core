import { statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from 'playwright';
import type { BuiltinToolProvider, ToolCallContext, ToolDef, ToolResult } from '../contracts/tools.js';
import { AUTONOMY } from '../contracts/types.js';
import { errorMessage, invalid, notFound } from '../shared/errors.js';
import { sha256, TimeoutError, truncate, withTimeout } from '../shared/util.js';
import { ATTACH_HINT, saveArtifact, screenshotName } from './artifacts.js';
import { checkNavigation, hostOf } from './domains.js';
import { isOpReference, opVault, readOnePassword } from './onepassword.js';
import type { RunBrowser } from './engine.js';
import { ATTRIBUTES_JS, LINKS_JS, MARK_SECRET_JS, SECRET_FIELDS_SELECTOR, TABLES_JS } from './page-scripts.js';
import { touchesSensitiveDomain } from './sensitive.js';
import type { TakeoverManager } from './takeover.js';
import { devtoolsTool } from './devtools.js';
import { recordingHandlers } from './recording.js';
import { renderVideo } from './render.js';
import { EVALUATE_TIMEOUT_MS, isToolName, RENDER_TIMEOUT_MS, TOOL_TIMEOUT_MS, toolDefs, type ToolName } from './tool-defs.js';
import {
  actAndSettle, afterAction, errorResult, failure, gateElementAction, hasTarget, locate, locateField, pageResult, parseArgs,
  publicUrl, runAgentScript, safeFileName, workspaceFile, workspaceRelative, type Call, type ToolEnv,
} from './tool-runtime.js';

const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;
type Handler = (c: Call, args: unknown) => Promise<ToolResult>;

/** Copy a finished download into the org's artifacts for this run's issue; `artifact` is the path to attach. */
function artifactOf(c: Call, file: string): { artifact?: string; attach?: string } {
  const saved = saveArtifact(c, file, { file });
  return saved ? { artifact: saved.path, attach: ATTACH_HINT } : {};
}

const agentActor = (c: Call) => ({ kind: 'agent' as const, id: c.ctx.agentId, runId: c.ctx.runId });

const handlers: Record<Exclude<ToolName, 'request_human' | 'restart' | 'render_video'>, Handler> = {
  ...recordingHandlers,
  devtools: devtoolsTool,

  async navigate(c, args) {
    const a = parseArgs('navigate', args);
    const check = checkNavigation(a.url, c.env.engine.profileOf(c.rb).domainAllowlist);
    if (!check.ok) {
      c.env.kernel.audit.record({
        orgId: c.ctx.orgId, actor: agentActor(c), action: 'browser.navigation_blocked', entityKind: 'browser_profile', entityId: c.rb.profileId,
        runId: c.ctx.runId, data: { host: hostOf(a.url), why: check.reason },
      });
      return errorResult(check.reason);
    }
    const resp = await c.page.goto(check.url, { waitUntil: a.waitUntil });
    return afterAction(c, { status: resp?.status() ?? null });
  },

  async snapshot(c) {
    const tree = await c.page.ariaSnapshot({ mode: 'ai' });
    return pageResult(c, `url: ${c.page.url()}\ntitle: ${await c.page.title().catch(() => '')}\n\n${tree}`);
  },

  async click(c, args) {
    const a = parseArgs('click', args);
    const loc = locate(c.page, a);
    const gated = await gateElementAction(c, loc, 'click');
    if (gated) return gated;
    await actAndSettle(c.page, () => loc.click({ button: a.button, clickCount: a.doubleClick ? 2 : 1 }));
    return afterAction(c, { clicked: true });
  },

  async scroll(c, args) {
    const a = parseArgs('scroll', args);
    const behavior = a.smooth ? 'smooth' : 'instant';
    if (a.ref !== undefined || a.selector !== undefined) {
      await locate(c.page, a).evaluate((el: unknown, o) => (el as { scrollIntoView(opts: object): void }).scrollIntoView(o), { behavior, block: a.block });
    } else {
      await c.page.evaluate(`((o) => {
        const top = o.to === 'top' ? 0 : o.to === 'bottom' ? document.documentElement.scrollHeight : window.scrollY + (o.by || 0);
        window.scrollTo({ top, behavior: o.behavior });
      })(${JSON.stringify({ to: a.to ?? null, by: a.by ?? 0, behavior })})`);
    }
    // Wait for a smooth scroll to come to rest (scrollY stable), at most 3 s.
    let last = -1;
    for (let i = 0; i < 30; i++) {
      const y = Number(await c.page.evaluate('window.scrollY'));
      if (y === last) break;
      last = y;
      await new Promise((r) => setTimeout(r, 100));
    }
    return afterAction(c, { scrolled: true, scrollY: Math.round(last) });
  },

  async type(c, args) {
    const a = parseArgs('type', args);
    const loc = locate(c.page, a);
    if (a.submit) {
      const gated = await gateElementAction(c, loc, 'submit');
      if (gated) return gated;
    }
    await actAndSettle(c.page, async () => {
      if (a.clear) await loc.fill(a.text);
      else await loc.pressSequentially(a.text);
      if (a.submit) await loc.press('Enter');
    });
    return afterAction(c, { typed: true, submitted: a.submit });
  },

  async select(c, args) {
    const a = parseArgs('select', args);
    const loc = locate(c.page, a);
    let selected: string[] = [];
    await actAndSettle(c.page, async () => {
      try {
        selected = await loc.selectOption(a.values, { timeout: 3000 });
      } catch {
        selected = await loc.selectOption(a.values.map((label) => ({ label })));
      }
    });
    return afterAction(c, { selected });
  },

  async screenshot(c, args) {
    const a = parseArgs('screenshot', args);
    const mask = [c.page.locator(SECRET_FIELDS_SELECTOR)];
    const buf = hasTarget(a)
      ? await locate(c.page, a).screenshot({ type: a.format, mask })
      : await c.page.screenshot({ type: a.format, fullPage: a.fullPage, mask });
    // Kept under the org's artifacts for this run's issue, so the result comment can carry it.
    const saved = saveArtifact(c, screenshotName(c.env.kernel.clock.now(), hostOf(c.page.url()), a.format), { data: buf });
    return pageResult(c, `Screenshot of ${c.page.url()}${saved ? `\nSaved as artifact: ${saved.path}\n${ATTACH_HINT}` : ''}`, {
      extra: [{ type: 'image', data: buf.toString('base64'), mimeType: a.format === 'png' ? 'image/png' : 'image/jpeg' }],
    });
  },

  async extract(c, args) {
    const a = parseArgs('extract', args);
    const root = hasTarget(a) ? locate(c.page, a) : c.page.locator('body');
    const many = a.all && a.selector ? c.page.locator(a.selector) : null;
    let value: unknown;
    if (a.kind === 'text') value = many ? await many.allInnerTexts() : await root.innerText();
    else if (a.kind === 'links') value = await root.evaluate(LINKS_JS);
    else if (a.kind === 'tables') value = await root.evaluate(TABLES_JS);
    else {
      if (!a.attribute) throw invalid('extract: `attribute` is required when kind is "attribute"');
      const values = await (many ?? root).evaluateAll(ATTRIBUTES_JS, a.attribute);
      if (!many && values.length === 0) throw invalid('extract: no element matched');
      value = many ? values : values[0];
    }
    return pageResult(c, value, { maxChars: a.maxChars });
  },

  async download(c, args) {
    const a = parseArgs('download', args);
    const ws = c.ctx.workspacePath;
    const dest = (suggested: string) => workspaceFile(ws, a.path ?? join('downloads', safeFileName(suggested)), 'write');
    if (a.path) dest(''); // refuse an escaping destination before touching the network
    if (a.url) {
      let url = a.url;
      for (let hop = 0; ; hop++) {
        const check = checkNavigation(url, c.env.engine.profileOf(c.rb).domainAllowlist);
        if (!check.ok) return errorResult(check.reason.replace('navigation', 'download'));
        const resp = await c.rb.context.request.get(check.url, { maxRedirects: 0 });
        const location = resp.headers()['location'];
        if (resp.status() >= 300 && resp.status() < 400 && location) {
          await resp.dispose();
          if (hop >= 5) return errorResult('download failed: too many redirects');
          url = new URL(location, check.url).toString();
          continue;
        }
        if (!resp.ok()) return errorResult(`download failed: HTTP ${resp.status()}`);
        const body = await resp.body();
        if (body.length > MAX_DOWNLOAD_BYTES) return errorResult('download failed: file is larger than 200 MB');
        const named = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(resp.headers()['content-disposition'] ?? '')?.[1];
        const file = dest(named ? decodeURIComponent(named) : new URL(check.url).pathname.split('/').pop() || 'download');
        writeFileSync(file, body);
        return pageResult(c, { saved: workspaceRelative(ws, file), bytes: body.length, from: publicUrl(check.url), ...artifactOf(c, file) });
      }
    }
    const loc = locate(c.page, a);
    const gated = await gateElementAction(c, loc, 'click');
    if (gated) return gated;
    const [dl] = await Promise.all([c.page.waitForEvent('download'), loc.click()]);
    const file = dest(dl.suggestedFilename());
    await dl.saveAs(file);
    return pageResult(c, { saved: workspaceRelative(ws, file), bytes: statSync(file).size, suggestedFilename: dl.suggestedFilename(), ...artifactOf(c, file) });
  },

  async upload(c, args) {
    const a = parseArgs('upload', args);
    const files = a.paths.map((p) => workspaceFile(c.ctx.workspacePath, p, 'read'));
    await locate(c.page, a).setInputFiles(files);
    return afterAction(c, { uploaded: a.paths });
  },

  async tabs(c, args) {
    const a = parseArgs('tabs', args);
    const { engine } = c.env;
    const pick = (): Page => {
      const p = a.index === undefined ? undefined : engine.pages(c.rb)[a.index];
      if (!p) throw invalid(`tabs: no tab with index ${a.index ?? '(missing)'}`);
      return p;
    };
    if (a.action === 'new') {
      const check = a.url ? checkNavigation(a.url, engine.profileOf(c.rb).domainAllowlist) : null;
      if (check && !check.ok) return errorResult(check.reason);
      const page = await c.rb.context.newPage();
      c.rb.ownedPages.add(page);
      c.rb.page = page;
      if (check?.ok) await page.goto(check.url);
    } else if (a.action === 'switch') {
      c.rb.page = pick();
      await c.rb.page.bringToFront().catch(() => {});
    } else if (a.action === 'close') {
      await (a.index === undefined ? c.page : pick()).close();
    }
    const active = await engine.activePage(c.rb);
    c.page = active;
    const parked = await engine.enforceAllowlist(c.rb, active);
    c.rb.blockedHosts = [];
    if (parked) return errorResult(`navigation blocked: ${parked} is not on this browser profile's domain allowlist`);
    const tabs = await Promise.all(engine.pages(c.rb).map(async (p, index) => ({
      index, url: p.url(), title: await p.title().catch(() => ''), active: p === active,
    })));
    return pageResult(c, { tabs });
  },

  async evaluate(c, args) {
    const a = parseArgs('evaluate', args);
    const profile = c.env.engine.profileOf(c.rb);
    const host = hostOf(c.page.url()) ?? '';
    const scriptSha256 = sha256(a.script);
    if (touchesSensitiveDomain(profile, c.page.url())) {
      const gated = c.env.gate.check({
        ctx: c.ctx, profile, pageUrl: c.page.url(), descriptor: `evaluate|${scriptSha256}`,
        title: `Run a script on ${host}`,
        detail: { action: 'evaluate', url: publicUrl(c.page.url()), scriptSha256, scriptPreview: c.env.engine.scrub(c.rb, truncate(a.script, 400)) },
      });
      if (gated) return gated;
    }
    c.env.kernel.audit.record({
      orgId: c.ctx.orgId, actor: agentActor(c), action: 'browser.evaluate', entityKind: 'browser_profile', entityId: c.rb.profileId,
      runId: c.ctx.runId, issueId: c.ctx.issueId ?? undefined, data: { host, scriptSha256 },
    });
    let value: unknown;
    await actAndSettle(c.page, async () => {
      value = await runAgentScript(c.page, hasTarget(a) ? locate(c.page, a) : null, a.script);
    });
    return afterAction(c, { result: value ?? null });
  },

  async fill_secret(c, args) {
    const a = parseArgs('fill_secret', args);
    const ref = a.secret_ref;
    const prefix = `org/${c.env.org.getOrg(c.ctx.orgId).slug}/`;
    const audit = (action: string, data: Record<string, unknown>) => c.env.kernel.audit.record({
      orgId: c.ctx.orgId, actor: agentActor(c), action, entityKind: 'browser_profile', entityId: c.rb.profileId,
      runId: c.ctx.runId, issueId: c.ctx.issueId ?? undefined,
      data: { secretRef: ref, field: a.field, host: hostOf(c.page.url()), ...data },
    });
    const refuse = (why: string, message: string): ToolResult => {
      audit('browser.secret_refused', { why });
      return errorResult(message);
    };
    /** `op read` through the 1Password CLI; the value never passes through logs, audit data or the result. */
    const fromOnePassword = async (opRef: string): Promise<string | ToolResult> => {
      try {
        return await readOnePassword(opRef, c.env.onePassword);
      } catch (e) {
        return refuse('1password unavailable', `could not read ${ref} from 1Password: ${errorMessage(e)}`);
      }
    };

    let value: string | null;
    if (isOpReference(ref)) {
      // A direct 1Password reference: only into vaults the owner allowed for this browser profile.
      const vault = opVault(ref);
      const allowed = c.env.engine.settingsOf(c.rb).onePasswordVaults.map((v) => v.toLowerCase());
      if (vault === null) return refuse('malformed 1password reference', '1Password references look like op://<vault>/<item>/<field>');
      if (!allowed.includes(vault.toLowerCase())) {
        return refuse('1password vault not allowed for this profile', `the 1Password vault "${vault}" is not allowed for this browser profile. Ask the owner to allow it on the profile, or to store the reference under ${prefix}… and use that.`);
      }
      const read = await fromOnePassword(ref);
      if (typeof read !== 'string') return read;
      value = read;
    } else {
      // Org confinement: only this org's namespace, and never the browser service's own keys.
      if (!ref.startsWith(prefix) || ref.includes('..') || ref.startsWith(`${prefix}browser/`)) {
        return refuse('reference is outside this organization', `secret reference ${ref} is not available to this organization (use ${prefix}…)`);
      }
      value = await c.env.kernel.secrets.get(ref);
      if (value === null || value.length === 0) return refuse('not found', `secret reference ${ref} was not found`);
      // The owner may store a 1Password reference instead of the value itself.
      if (isOpReference(value.trim())) {
        const read = await fromOnePassword(value.trim());
        if (typeof read !== 'string') return read;
        value = read;
      }
    }
    c.rb.secrets.add(value); // before touching the page, so even an error message cannot echo it
    const loc = locateField(c.page, a.field);
    await loc.fill(value);
    await loc.evaluate(MARK_SECRET_JS);
    audit('browser.secret_filled', {});
    return pageResult(c, { filled: true, field: a.field, secret_ref: ref });
  },
};

/**
 * A tool call ran past its ceiling: the tab is almost always stuck in a script or a
 * load that will never finish. Swap in a fresh tab on the same URL so the run keeps
 * its browser (and its time), and tell the agent plainly what happened and what to do.
 */
async function timedOut(env: ToolEnv, ctx: ToolCallContext, rb: RunBrowser, tool: string, e: TimeoutError): Promise<ToolResult> {
  let reopened: string | null = null;
  try {
    reopened = await env.engine.recoverTab(rb, rb.page);
  } catch {
    /* the browser itself is stuck: the agent can call restart */
  }
  env.kernel.audit.record({
    orgId: ctx.orgId, actor: { kind: 'agent' as const, id: ctx.agentId, runId: ctx.runId }, action: 'browser.tool_timed_out', entityKind: 'browser_profile', entityId: rb.profileId,
    runId: ctx.runId, issueId: ctx.issueId ?? undefined, data: { tool, timeoutMs: e.ms, recovered: reopened !== null },
  });
  const why = tool === 'evaluate'
    ? 'The script was most likely waiting on something that never came (a fetch with no timeout, an endless loop, a promise that never resolves).'
    : 'The page was most likely stuck loading or running a script.';
  const next = reopened !== null
    ? `The stuck tab was closed and a fresh tab is open${/^https?:/i.test(reopened) ? ` on ${publicUrl(reopened)}` : ''}; your logins are kept, so continue from there.`
    : 'A fresh tab could not be opened: call `conductor-browser__restart` for a new browser (logins are kept), then continue.';
  const tip = tool === 'evaluate'
    ? ' Split the work into smaller scripts (one short batch per call) and give each fetch `signal: AbortSignal.timeout(15000)`.'
    : '';
  return errorResult(`${tool} did not finish within ${Math.round(e.ms / 1000)}s and was stopped. ${why} ${next}${tip}`);
}

/** The `conductor-browser` builtin tool server. */
export function createToolProvider(env: ToolEnv, takeover: TakeoverManager): BuiltinToolProvider {
  return {
    id: 'conductor-browser',
    description: 'A real Chromium with persistent logins: navigate, read, click, type, download/upload, record the tab to video, inspect it with DevTools panels, render HTML animations to video, and ask a human to take over for logins, MFA or CAPTCHAs.',
    tools(ctx: ToolCallContext): ToolDef[] {
      return toolDefs(ctx.autonomyLevel);
    },
    async call(ctx: ToolCallContext, tool: string, args: Record<string, unknown>): Promise<ToolResult> {
      if (!isToolName(tool)) throw notFound('conductor-browser tool', tool);
      let rb: RunBrowser | undefined = env.engine.peek(ctx.runId);
      try {
        if (tool === 'evaluate' && ctx.autonomyLevel < AUTONOMY.AUTONOMOUS) {
          return errorResult('evaluate is refused by policy below autonomy level 2 (Autonomous)');
        }
        // The agent is input-locked while a human has (or is being handed) control of the tab.
        let lock = takeover.lockReason(ctx.runId);
        if (lock && tool !== 'request_human') {
          // The owner (or a requested human) has the tab: wait for hand-back rather than fail the step.
          await takeover.waitForControl(ctx.runId);
          lock = takeover.lockReason(ctx.runId);
        }
        if (lock) return errorResult(lock);
        if (tool === 'request_human') return await takeover.requestHuman(ctx, parseArgs('request_human', args).reason);
        parseArgs(tool, args); // reject bad input before launching a browser
        // Renders run in a browser of their own: the agent's logged-in browser is not needed (or launched).
        if (tool === 'render_video') {
          try {
            return await withTimeout(renderVideo(env, ctx, args), RENDER_TIMEOUT_MS, tool);
          } catch (e) {
            if (e instanceof TimeoutError) return errorResult(`render_video did not finish within ${RENDER_TIMEOUT_MS / 60_000} minutes: render shorter segments (or fewer fps) and join them in post-production.`);
            throw e;
          }
        }
        const identity = { orgId: ctx.orgId, agentId: ctx.agentId, runId: ctx.runId };
        if (tool === 'restart') {
          // Bounded: a stuck browser is killed rather than waited on. Logins persist in the profile.
          await env.engine.close(ctx.runId);
          rb = await env.engine.acquire(identity);
          env.kernel.audit.record({
            orgId: ctx.orgId, actor: { kind: 'agent' as const, id: ctx.agentId, runId: ctx.runId }, action: 'browser.restarted', entityKind: 'browser_profile', entityId: rb.profileId,
            runId: ctx.runId, issueId: ctx.issueId ?? undefined,
          });
          return pageResult({ ctx, rb, page: await env.engine.activePage(rb), env }, { restarted: true, note: 'Fresh browser on the same profile. Navigate to continue.' });
        }
        rb = await env.engine.acquire(identity);
        rb.blockedHosts = [];
        const page = await env.engine.activePage(rb);
        const parked = await env.engine.enforceAllowlist(rb, page);
        if (parked && tool !== 'navigate' && tool !== 'tabs') {
          return errorResult(`navigation blocked: ${parked} is not on this browser profile's domain allowlist`);
        }
        const limit = Math.min(env.toolTimeoutMs ?? TOOL_TIMEOUT_MS, tool === 'evaluate' ? EVALUATE_TIMEOUT_MS : Infinity);
        try {
          return await withTimeout(handlers[tool]({ ctx, rb, page, env }, args), limit, tool);
        } catch (e) {
          if (!(e instanceof TimeoutError)) throw e;
          return await timedOut(env, ctx, rb, tool, e);
        }
      } catch (e) {
        return failure(env, rb ?? env.engine.peek(ctx.runId), e);
      }
    },
  };
}
