import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { BrowserEngine, COOKIE_JAR_FILE } from '../../src/browser/engine.js';
import { seedAgent, seedDept, seedOrg } from '../helpers/kernel.js';
import { browserProfiles } from '../../src/db/schema/index.js';
import { commandUsesProfile } from '../../src/browser/processes.js';
import { ProfileStore } from '../../src/browser/profiles.js';
import { TimeoutError, withTimeout } from '../../src/shared/util.js';
import { BROWSER_TEST_TIMEOUT, createHarness, orgLookup, text, type Harness } from './harness.js';
import { startSite, type TestSite } from './site.js';

const T = BROWSER_TEST_TIMEOUT;
/** A script that pins the renderer: nothing else on that page runs again. */
const SPIN = '() => { for (;;) {} }';

describe('stuck browsers recover without the owner', () => {
  let site: TestSite;
  let h: Harness;

  beforeAll(async () => {
    site = await startSite();
  });
  afterAll(() => site.close());
  beforeEach(() => {
    h = createHarness();
  });
  afterEach(() => h.dispose());

  function setup() {
    const org = seedOrg(h.k, 'Acme');
    const dept = seedDept(h.k, org.id);
    const ada = seedAgent(h.k, org.id, dept.id, 'Ada', { autonomyLevel: 2 });
    return { org, ada };
  }

  it('takes over a lease whose run ended without closing its browser', async () => {
    const { org, ada } = setup();
    expect((await h.call(h.ctx(ada, 'run_old'), 'navigate', { url: site.url('/help') })).isError).toBeFalsy();
    // The run ends, but its teardown never ran (the MARKETPLACE-26 case): the lease is still held.
    h.runControl.ended.add('run_old');
    expect(h.svc.listProfiles(org.id)[0]?.leasedRunId).toBe('run_old');

    const next = await h.call(h.ctx(ada, 'run_new'), 'navigate', { url: site.url('/help') });
    expect(next.isError).toBeFalsy();
    expect(text(next)).toContain('Help');
    expect(h.svc.listProfiles(org.id)[0]?.leasedRunId).toBe('run_new');
    const actions = h.k.audit.query({ orgId: org.id }).map((a) => a.action);
    expect(actions).toContain('browser.lease_taken_over');
  }, T);

  it('still refuses a lease held by a live run, and says what to do instead', async () => {
    const { ada } = setup();
    await h.call(h.ctx(ada, 'run_a'), 'navigate', { url: site.url('/help') });
    const refused = await h.call(h.ctx(ada, 'run_b'), 'snapshot');
    expect(refused.isError).toBe(true);
    expect(text(refused)).toMatch(/in use by run run_a, which is still running/);
    expect(text(refused)).toMatch(/Do not retry in a loop/);
  }, T);

  it('stops a script that never returns, replaces the tab and keeps the browser usable', async () => {
    const svc = h.newService(h.k, { toolTimeoutMs: 2500, closeStepTimeoutMs: 2000 });
    const { ada } = setup();
    const ctx = h.ctx(ada, 'run_spin');
    const call = (tool: string, args: Record<string, unknown> = {}) => svc.toolProvider().call(ctx, tool, args);
    expect((await call('navigate', { url: site.url('/help') })).isError).toBeFalsy();

    const t0 = Date.now();
    const stuck = await call('evaluate', { script: SPIN });
    expect(Date.now() - t0).toBeLessThan(20_000);
    expect(stuck.isError).toBe(true);
    expect(text(stuck)).toMatch(/did not finish within 3s/);
    expect(text(stuck)).toMatch(/fresh tab is open on .*\/help/);

    // The next call works on the fresh tab, on the same page.
    const after = await call('extract', { kind: 'text' });
    expect(after.isError).toBeFalsy();
    expect(text(after)).toContain('Help center');
    await svc.endRun('run_spin');
  }, T);

  it('endRun releases the lease even when the page is stuck in a script', async () => {
    const svc = h.newService(h.k, { closeStepTimeoutMs: 1500 });
    const { org, ada } = setup();
    const ctx = h.ctx(ada, 'run_wedged');
    const call = (tool: string, args: Record<string, unknown> = {}) => svc.toolProvider().call(ctx, tool, args);
    expect((await call('navigate', { url: site.url('/help') })).isError).toBeFalsy();
    void call('evaluate', { script: SPIN }); // never returns on its own

    await new Promise((r) => setTimeout(r, 500));
    const t0 = Date.now();
    await svc.endRun('run_wedged');
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(svc.listProfiles(org.id)[0]?.leasedRunId).toBeNull();

    // The profile is usable again by the next run.
    const next = await svc.toolProvider().call(h.ctx(ada, 'run_after'), 'navigate', { url: site.url('/help') });
    expect(next.isError).toBeFalsy();
    await svc.endRun('run_after');
  }, T);

  it('a teardown step that hangs is cut off: cookies are still saved and the lease is released', async () => {
    const svc = h.newService(h.k, { closeStepTimeoutMs: 1000 });
    const { org, ada } = setup();
    const ctx = h.ctx(ada, 'run_hang');
    expect((await svc.toolProvider().call(ctx, 'navigate', { url: site.url('/help') })).isError).toBeFalsy();
    // What a huge IndexedDB (or a stuck page) does to the full storage-state export: it never returns.
    const spy = vi.spyOn(BrowserEngine.prototype, 'flushCookies').mockImplementation(() => new Promise(() => {}));
    try {
      const t0 = Date.now();
      await svc.endRun('run_hang');
      expect(Date.now() - t0).toBeLessThan(10_000);
    } finally {
      spy.mockRestore();
    }
    expect(svc.listProfiles(org.id)[0]?.leasedRunId).toBeNull();
    const dir = join(h.k.paths.home, 'orgs', 'acme', 'browser-profiles', 'ada');
    expect(existsSync(join(dir, COOKIE_JAR_FILE))).toBe(true); // the cookies-only fallback wrote the jar
  }, T);

  it('restart gives the run a fresh browser on the same profile', async () => {
    const { org, ada } = setup();
    const ctx = h.ctx(ada, 'run_r');
    await h.call(ctx, 'navigate', { url: site.url('/help') });
    const r = await h.call(ctx, 'restart');
    expect(r.isError).toBeFalsy();
    expect(text(r)).toContain('restarted');
    expect(h.svc.listProfiles(org.id)[0]?.leasedRunId).toBe('run_r');
    expect(text(await h.call(ctx, 'navigate', { url: site.url('/help') }))).toContain('Help');
    expect(h.k.audit.query({ orgId: org.id }).map((a) => a.action)).toContain('browser.restarted');
  }, T);

  it('recoverLeases (the periodic sweep) frees a lease of an ended run', () => {
    const { org, ada } = setup();
    const store = new ProfileStore(h.k, orgLookup(h.k));
    const p = store.ensure(org.id, ada.id);
    h.k.db.update(browserProfiles).set({ leasedRunId: 'run_gone', leasedAt: 1 }).run();
    h.svc.recoverLeases(['run_live']);
    expect(store.get(org.id, p.id).leasedRunId).toBeNull();
  });
});

describe('stuck-browser units', () => {
  it('matches a profile folder only as a whole --user-data-dir argument', () => {
    const dir = '/home/x/.conductor/orgs/acme/browser-profiles/ada';
    expect(commandUsesProfile(`/Chrome --headless --user-data-dir=${dir} --remote-debugging-pipe`, dir)).toBe(true);
    expect(commandUsesProfile(`/Chrome --user-data-dir=${dir}`, dir)).toBe(true);
    expect(commandUsesProfile(`/Chrome --user-data-dir=${dir}-2 --x`, dir)).toBe(false);
    expect(commandUsesProfile(`/Chrome --user-data-dir=${dir}/sub`, dir)).toBe(false);
    expect(commandUsesProfile('/bin/zsh', dir)).toBe(false);
  });

  it('acquireLease takes over only from runs that are not alive', () => {
    const h = createHarness();
    try {
      const org = seedOrg(h.k, 'Acme');
      const ada = seedAgent(h.k, org.id, seedDept(h.k, org.id).id, 'Ada');
      const store = new ProfileStore(h.k, orgLookup(h.k));
      const p = store.ensure(org.id, ada.id);
      expect(store.acquireLease(org.id, p.id, 'run_1')).toBeNull();
      expect(() => store.acquireLease(org.id, p.id, 'run_2', () => true)).toThrow(/still running/);
      expect(() => store.acquireLease(org.id, p.id, 'run_2')).toThrow(/in use by run run_1/); // no liveness: never steals
      expect(store.acquireLease(org.id, p.id, 'run_2', (id) => id !== 'run_1')).toBe('run_1');
      expect(store.get(org.id, p.id).leasedRunId).toBe('run_2');
      expect(h.k.audit.query({ orgId: org.id, action: 'browser.lease_taken_over' })[0]?.data).toEqual({ deadRunId: 'run_1' });
    } finally {
      void h.dispose();
    }
  });

  it('withTimeout rejects with a TimeoutError and passes results through', async () => {
    await expect(withTimeout(new Promise(() => {}), 20, 'waiting')).rejects.toBeInstanceOf(TimeoutError);
    await expect(withTimeout(Promise.resolve(7), 1000, 'x')).resolves.toBe(7);
  });
});
