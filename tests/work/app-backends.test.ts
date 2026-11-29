import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BuiltinToolProvider } from '../../src/contracts/tools.js';
import { OWNER } from '../../src/contracts/types.js';
import { createAppBackends } from '../../src/work/app-backends.js';
import { createTasksToolProvider, createWorkService, createWorkspaceAppService, type WorkspaceAppService } from '../../src/work/index.js';
import { createTestKernel, type TestKernel } from '../helpers/kernel.js';
import { createFakeOrg, errorOf, mockApprovals, payloadOf, recordEvents, seedCompany, toolCtx, type Fixture } from './helpers.js';

const SERVER = `
import { stage } from './lib.js';
export default function setup(ctx) {
  ctx.db.exec('CREATE TABLE IF NOT EXISTS deals (id INTEGER PRIMARY KEY, title TEXT, stage TEXT)');
  return { tools: {
    list_deals: { description: 'All deals', readOnly: true, run: (a, c) => c.db.prepare('SELECT * FROM deals ORDER BY id').all() },
    add_deal: { description: 'Add', input: { properties: { title: { type: 'string' } }, required: ['title'] },
      run: (a, c) => { if (!a.title) throw new Error('title is required'); console.log('noise on stdout must not break the protocol'); return { id: Number(c.db.prepare('INSERT INTO deals (title, stage) VALUES (?, ?)').run(a.title, stage).lastInsertRowid) }; } },
    peek: { description: 'Tries to read outside its folder', readOnly: true, run: async () => (await import('node:fs')).readFileSync(process.env.PEEK ?? '/etc/hosts', 'utf8') },
    spawn: { description: 'Tries to run a program', run: async () => (await import('node:child_process')).execSync('echo hi').toString() },
  } };
}`;

describe('workspace app backends: modules with their own data, run over MCP', () => {
  let k: TestKernel;
  let apps: WorkspaceAppService;
  let tools: BuiltinToolProvider;
  let f: Fixture;

  beforeEach(() => {
    k = createTestKernel();
    const org = createFakeOrg(k);
    apps = createWorkspaceAppService(k, org, createAppBackends({ idleMs: 60_000 }));
    tools = createTasksToolProvider(k, { work: createWorkService(k, { org }), org, approvals: mockApprovals(), apps });
    f = seedCompany(k);
  });
  afterEach(async () => {
    await apps.close();
    k.dispose();
  });

  it('an agent builds a backend, its data persists in the app, and agents and pages call its tools', async () => {
    const ev = recordEvents(k);
    await tools.call(toolCtx(f.dev), 'define_app', { slug: 'pipeline', name: 'Pipeline' });
    const wrote = payloadOf<{ backend?: unknown }>(await tools.call(toolCtx(f.dev), 'write_app_files', { app: 'pipeline', files: [
      { path: 'server/index.js', content: SERVER }, { path: 'server/lib.js', content: "export const stage = 'lead';" },
    ] }));
    expect(wrote.backend).toBeUndefined();
    const def = payloadOf<{ backend: { ok: boolean; tools: string[] } }>(await tools.call(toolCtx(f.dev), 'define_app', { slug: 'pipeline', server: 'server/index.js' }));
    expect(def.backend).toEqual({ ok: true, tools: ['list_deals', 'add_deal', 'peek', 'spawn'] });

    expect(payloadOf<{ result: { id: number } }>(await tools.call(toolCtx(f.dev), 'call_app', { app: 'pipeline', tool: 'add_deal', args: { title: 'Golf cart' } })).result).toEqual({ id: 1 });
    expect(ev.of('app.data').some((e) => e.key === 'tool:add_deal')).toBe(true);
    expect(await apps.callTool(f.org.id, 'pipeline', 'list_deals', {})).toEqual([{ id: 1, title: 'Golf cart', stage: 'lead' }]);
    expect(errorOf(await tools.call(toolCtx(f.dev), 'call_app', { app: 'pipeline', tool: 'add_deal', args: {} }))).toMatch(/title is required/);
    expect(errorOf(await tools.call(toolCtx(f.dev), 'call_app', { app: 'pipeline', tool: 'nope' }))).toMatch(/no tool "nope".*list_deals/);
    await expect(apps.callTool(f.org.id, 'pipeline', 'add_deal', { title: 'x' }, { readOnlyOnly: true })).rejects.toThrow(/read-only/);

    // The listing shows each tool's input; the prompt index names them.
    const listed = payloadOf<{ tools: Array<{ name: string; readOnly: boolean }> }>(await tools.call(toolCtx(f.dev), 'list_apps', { app: 'pipeline' }));
    expect(listed.tools.find((t) => t.name === 'list_deals')?.readOnly).toBe(true);
    expect(apps.get(f.org.id, 'pipeline').toolNames).toEqual(['list_deals', 'add_deal', 'peek', 'spawn']);

    // A new version restarts the process with the new code; the data stays.
    await apps.writeFiles(f.org.id, 'pipeline', [{ path: 'server/lib.js', content: "export const stage = 'messaged';" }], [], OWNER);
    await apps.callTool(f.org.id, 'pipeline', 'add_deal', { title: 'Dresser' });
    expect(await apps.callTool(f.org.id, 'pipeline', 'list_deals', {})).toEqual([{ id: 1, title: 'Golf cart', stage: 'lead' }, { id: 2, title: 'Dresser', stage: 'messaged' }]);
  }, 60_000);

  it('the module is sandboxed: no files outside the app, no programs', async () => {
    apps.define(f.org.id, { slug: 'box', name: 'Box' }, OWNER);
    await apps.writeFiles(f.org.id, 'box', [{ path: 'server/index.js', content: SERVER }, { path: 'server/lib.js', content: "export const stage = 'x';" }], [], OWNER);
    apps.define(f.org.id, { slug: 'box', server: 'server/index.js' }, OWNER);
    expect((await apps.backendTools(f.org.id, 'box')).length).toBe(4);
    await apps.callTool(f.org.id, 'box', 'add_deal', { title: 'ok' });
    await expect(apps.callTool(f.org.id, 'box', 'peek', {})).rejects.toThrow(/ERR_ACCESS_DENIED|denied|permission/i);
    await expect(apps.callTool(f.org.id, 'box', 'spawn', {})).rejects.toThrow(/ERR_ACCESS_DENIED|denied|permission/i);
  }, 60_000);

  it('a broken module is reported to the agent that wrote it', async () => {
    await tools.call(toolCtx(f.dev), 'define_app', { slug: 'broken', name: 'Broken' });
    await tools.call(toolCtx(f.dev), 'write_app_files', { app: 'broken', files: [{ path: 'server.js', content: 'export default function () { throw new Error("bad setup") }' }] });
    const def = payloadOf<{ backend: { ok: boolean; error: string } }>(await tools.call(toolCtx(f.dev), 'define_app', { slug: 'broken', server: 'server.js' }));
    expect(def.backend.ok).toBe(false);
    expect(def.backend.error).toMatch(/did not start/);
    expect(errorOf(await tools.call(toolCtx(f.dev), 'call_app', { app: 'broken', tool: 'x' }))).toMatch(/did not start/);
    expect(errorOf(await tools.call(toolCtx(f.dev), 'call_app', { app: 'nothing', tool: 'x' }))).toMatch(/not_found|not found/i);
  }, 60_000);
});
