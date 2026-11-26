import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BrowserEngine, isBrowserInternalUrl, type RunBrowser } from '../../src/browser/engine.js';
import { ProfileStore } from '../../src/browser/profiles.js';
import { ViewerLink } from '../../src/browser/viewer.js';
import type { BrowserInputEvent } from '../../src/contracts/services.js';
import { OWNER } from '../../src/contracts/types.js';
import { createTestKernel, seedAgent, seedDept, seedOrg, type TestKernel } from '../helpers/kernel.js';
import { BROWSER_TEST_TIMEOUT, orgLookup } from './harness.js';

/** Chrome's own pages (Settings, "About Chrome") only exist in Google Chrome, not the bundled test browser. */
const HAS_CHROME = process.platform === 'darwin' && existsSync('/Applications/Google Chrome.app');

/** Shift held for a capital, a space, then Cmd+A (a Chrome shortcut) and more typing. */
const TYPING: BrowserInputEvent[] = [
  { type: 'key', action: 'down', key: 'Shift', mods: 8 }, { type: 'key', action: 'press', key: 'M', mods: 8 }, { type: 'key', action: 'up', key: 'Shift', mods: 0 },
  { type: 'key', action: 'press', key: 'a', mods: 0 }, { type: 'key', action: 'press', key: ' ', mods: 0 },
  // Cmd+W would close the tab as a Chrome shortcut: it must do nothing. Cmd+A runs as the page's select-all.
  { type: 'key', action: 'down', key: 'Meta', mods: 4 }, { type: 'key', action: 'press', key: 'w', mods: 4 }, { type: 'key', action: 'press', key: 'a', mods: 4 }, { type: 'key', action: 'up', key: 'Meta', mods: 0 },
  { type: 'key', action: 'press', key: 'b', mods: 0 },
];
/** "Ma " typed, then selected by Cmd+A and replaced by "b". */
const TYPED = 'b';

describe('takeover input and Chrome\'s own pages', () => {
  let k: TestKernel;
  let engine: BrowserEngine;
  let viewer: ViewerLink | null = null;
  afterEach(async () => {
    await viewer?.stop();
    viewer = null;
    await engine?.closeAll();
    k?.dispose();
  });

  /** A run's browser on a sign-in page, with a live viewer attached. */
  const open = async (chrome: boolean): Promise<{ rb: RunBrowser; urls: string[] }> => {
    k = createTestKernel();
    const org = seedOrg(k, 'Acme');
    const ada = seedAgent(k, org.id, seedDept(k, org.id).id, 'Ada');
    const profiles = new ProfileStore(k, orgLookup(k));
    if (chrome) profiles.update(org.id, profiles.ensure(org.id, ada.id).id, { engine: { kind: 'channel', channel: 'chrome' } }, OWNER);
    engine = new BrowserEngine(k, profiles, { headless: true });
    const rb = await engine.acquire({ orgId: org.id, agentId: ada.id, runId: 'run_1' });
    await rb.page.setContent('<title>Sign in</title><input id="email" name="email" autocomplete="username">');
    await rb.page.focus('#email');
    const urls: string[] = [];
    viewer = new ViewerLink(rb, engine, (_data, meta) => void urls.push(meta.url), k.log);
    await viewer.start();
    await vi.waitFor(() => expect(urls.length).toBeGreaterThan(0), { timeout: 20_000 });
    return { rb, urls };
  };

  it('recognises internal URLs only', () => {
    for (const u of ['chrome://settings/help', 'CHROME://version', 'chrome-extension://abc/x.html', 'devtools://devtools/x', 'edge://settings']) expect(isBrowserInternalUrl(u), u).toBe(true);
    for (const u of ['about:blank', 'chrome-error://chromewebdata/', 'https://www.facebook.com/login', 'http://127.0.0.1:3000/chrome://x']) expect(isBrowserInternalUrl(u), u).toBe(false);
  });

  it('types characters; bare modifiers and Chrome shortcuts never reach the browser, editing shortcuts work', async () => {
    const { rb } = await open(false);
    for (const ev of TYPING) await viewer!.input(ev);
    expect(await rb.page.inputValue('#email')).toBe(TYPED);
    expect(rb.context.pages()).toEqual([rb.page]);
  }, BROWSER_TEST_TIMEOUT);

  it.skipIf(!HAS_CHROME)('in Google Chrome: Shift opens no Settings tab, and a Chrome page that opens anyway is closed', async () => {
    const { rb, urls } = await open(true);
    const real = rb.page;
    // Shift on its own once opened chrome://settings/help on macOS, and the live view followed it.
    for (const ev of TYPING) await viewer!.input(ev);
    await new Promise((r) => setTimeout(r, 1500));
    expect(await real.inputValue('#email')).toBe(TYPED);
    expect(rb.context.pages().map((p) => p.url())).toEqual([real.url()]);

    // Chrome opening one of its own tabs regardless (as it does for "About Chrome"): closed, focus stays.
    const cdp = await rb.context.newCDPSession(real);
    await cdp.send('Target.createTarget', { url: 'chrome://settings/help' });
    await vi.waitFor(() => expect(rb.context.pages()).toEqual([real]), { timeout: 10_000 });
    expect(await engine.activePage(rb)).toBe(real);
    urls.length = 0;
    await real.evaluate(() => document.body.append('still here'));
    await vi.waitFor(() => expect(urls.length).toBeGreaterThan(0), { timeout: 10_000 });
    expect(urls.every((u) => !isBrowserInternalUrl(u))).toBe(true);
  }, BROWSER_TEST_TIMEOUT);
});
