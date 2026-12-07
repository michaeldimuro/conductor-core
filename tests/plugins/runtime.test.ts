import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withPlugins } from '../../src/adapters/shared/proc.js';
import { createConnectorGateway } from '../../src/connectors/index.js';
import type { Agent } from '../../src/contracts/rows.js';
import type { ConnectorGateway } from '../../src/contracts/services.js';
import type { ToolCallContext } from '../../src/contracts/tools.js';
import { OWNER } from '../../src/contracts/types.js';
import type { Installer } from '../../src/plugins/installer.js';
import { isPrivatePath } from '../../src/plugins/cache.js';
import { createPluginService, type PluginService } from '../../src/plugins/service.js';
import { createPluginToolProvider } from '../../src/plugins/tools.js';
import type { Upstream } from '../../src/plugins/upstream.js';
import { buildSystemPrompt } from '../../src/runtime/prompt.js';
import { createTestKernel, seedAgent, seedDept, seedOrg, type TestKernel } from '../helpers/kernel.js';
import { fakeApprovals, fakeOrg, runCtx, textOf } from '../connectors/helpers.js';

/** Installs each plugin as a shell script that prints its arguments and working directory. */
function scriptInstaller(root: string): Installer {
  const current = (id: string): string => join(root, id, 'current');
  return {
    async install(m, version) {
      const dir = join(root, m.id, 'versions', version);
      mkdirSync(join(dir, 'bin'), { recursive: true });
      for (const b of m.bins ?? []) {
        writeFileSync(join(dir, 'bin', b), '#!/bin/sh\necho "args:$*"\necho "cwd:$(pwd)"\necho "telemetry:${HYPERFRAMES_NO_TELEMETRY:-on}"\necho "cache:${HYPERFRAMES_CACHE_DIR:-none}"\n[ "$1" = "fail" ] && exit 3\nexit 0\n');
        chmodSync(join(dir, 'bin', b), 0o755);
      }
      rmSync(current(m.id), { force: true });
      symlinkSync(join('versions', version), current(m.id));
      return { version, dir };
    },
    detect: async () => null,
    brewLatest: async () => null,
    remove: (id) => rmSync(join(root, id), { recursive: true, force: true }),
    currentDir: (id) => (existsSync(current(id)) ? current(id) : null),
    cacheDir: (id) => join(root, id, 'cache'),
  };
}

const upstream: Upstream = {
  latestRelease: async () => ({ tag: 'v1.0.0', name: 'v1.0.0', url: '', publishedAt: null, body: '' }),
  release: async (_r, tag) => ({ tag, name: tag, url: '', publishedAt: null, body: '' }),
  packageVersion: async () => '1.0.0',
  diff: async (_r, from, l) => ({ from, to: l.tag, compareUrl: null, commits: 0, filesChanged: 0, releases: [], commitSubjects: [] }),
};

describe('plugins in an agent\'s run: the run tool, the gateway gate, PATH and the prompt', () => {
  let k: TestKernel;
  let root: string;
  let plugins: PluginService;
  let gw: ConnectorGateway;
  let rowan: Agent;
  let jordan: Agent;
  let workspace: string;
  let ctx: ToolCallContext;

  beforeEach(async () => {
    k = createTestKernel();
    root = mkdtempSync(join(tmpdir(), 'plugins-run-'));
    const skills = { syncPluginSkills: async () => ({ created: [], updated: [], skipped: [], failed: [] }), removePluginSkills: async () => [] };
    plugins = createPluginService(k, { skills, installer: scriptInstaller(root), upstream, dailyChecks: false });
    gw = createConnectorGateway(k, { approvals: fakeApprovals(k), org: fakeOrg(k) });
    gw.registerBuiltin(createPluginToolProvider(k, plugins));
    gw.setPluginGate?.((orgId, agentId) => plugins.toolGate(orgId, agentId));
    const org = seedOrg(k);
    const dept = seedDept(k, org.id, 'Marketing');
    rowan = seedAgent(k, org.id, dept.id, 'Rowan', { autonomyLevel: 2 });
    jordan = seedAgent(k, org.id, dept.id, 'Jordan', { autonomyLevel: 2 });
    workspace = join(k.paths.home, 'workspace');
    mkdirSync(join(workspace, 'video'), { recursive: true });
    ctx = runCtx(k, rowan, { workspacePath: workspace });
    plugins.install(org.id, 'hyperframes', OWNER);
    await vi.waitFor(() => expect(plugins.get(org.id, 'hyperframes').status).toBe('installed'));
  });
  afterEach(async () => {
    await gw.close();
    rmSync(root, { recursive: true, force: true });
    k.dispose();
  });

  const run = (args: Record<string, unknown>, c: ToolCallContext = ctx) => gw.callTool(c, 'conductor-plugins__run', args);

  it('offers the run tool only to agents a runnable plugin is attached to', async () => {
    expect((await gw.listTools(ctx)).map((t) => t.name)).not.toContain('conductor-plugins__run');
    plugins.setAccess(ctx.orgId, 'hyperframes', 'agents', [rowan.id], OWNER);
    expect((await gw.listTools(ctx)).map((t) => t.name)).toContain('conductor-plugins__run');
    expect((await gw.listTools(runCtx(k, jordan, { workspacePath: workspace }))).map((t) => t.name)).not.toContain('conductor-plugins__run');
  });

  it('runs the plugin\'s command in the workspace with its environment, and refuses what agents may not do', async () => {
    plugins.setAccess(ctx.orgId, 'hyperframes', 'agents', [rowan.id], OWNER);
    const ok = JSON.parse(textOf(await run({ plugin: 'hyperframes', args: ['render', '-o', 'out.mp4'], cwd: 'video' })));
    expect(ok.exitCode).toBe(0);
    expect(ok.output).toContain('args:render -o out.mp4');
    expect(ok.output).toMatch(/cwd:.*workspace\/video/);
    expect(ok.output).toContain('telemetry:1');
    // The browser cache goes to a folder no other account can change (HyperFrames refuses anything else).
    const cache = /cache:(.*)/.exec(ok.output)![1]!;
    expect(cache).not.toBe('none');
    expect(isPrivatePath(cache)).toBe(true);

    const failed = await run({ plugin: 'hyperframes', args: ['fail'] });
    expect(failed.isError).toBe(true);
    expect(JSON.parse(textOf(failed)).exitCode).toBe(3);

    expect(textOf(await run({ plugin: 'hyperframes', args: ['preview'] }))).toMatch(/not available to agents/);
    expect(textOf(await run({ plugin: 'hyperframes', args: ['render', '-o', '/tmp/x.mp4'] }))).toMatch(/inside your workspace/);
    expect(textOf(await run({ plugin: 'hyperframes', args: ['render'], cwd: '../..' }))).toMatch(/outside|escapes|workspace/i);
    expect(textOf(await run({ plugin: 'hyperframes', args: ['render'] }, runCtx(k, jordan, { workspacePath: workspace })))).toMatch(/not found|unknown|not available/i);
  });

  it('a built-in plugin turned off for an agent takes its tools away through the gateway', async () => {
    plugins.setAccess(ctx.orgId, 'hyperframes', 'agents', [rowan.id], OWNER);
    // conductor-plugins is not a plugin-owned server, so this checks the gate leaves other servers alone.
    plugins.setAccess(ctx.orgId, 'elevenlabs', 'off', [], OWNER);
    expect((await gw.listTools(ctx)).map((t) => t.name)).toContain('conductor-plugins__run');
    expect(plugins.toolGate(ctx.orgId, rowan.id).deniedServers.has('conductor-voice')).toBe(true);
  });

  it('puts attached plugins first on PATH and lists them in the system prompt', () => {
    plugins.setAccess(ctx.orgId, 'hyperframes', 'agents', [rowan.id], OWNER);
    const env = plugins.runEnv(ctx.orgId, rowan.id);
    expect(withPlugins({ PATH: '/usr/bin:/bin' }, env).PATH).toBe(`${join(root, 'hyperframes', 'current', 'bin')}:/usr/bin:/bin`);
    expect(withPlugins({ PATH: '/usr/bin' }, undefined).PATH).toBe('/usr/bin');

    const prompt = buildSystemPrompt({
      org: { name: 'Acme', mission: '' } as never, dept: { name: 'Marketing', charter: '' } as never,
      agent: { name: 'Rowan', role: 'Content Creator', goal: '', backstory: '', autonomyLevel: 2 } as never,
      manager: null, reports: [], recall: { profile: '', ownerModel: '', memories: [], graph: [] } as never,
      skills: [], budgetRemainingUsd: null, nativeSkills: true, plugins: plugins.promptEntries(ctx.orgId, rowan.id),
    });
    expect(prompt).toContain('## Plugins attached to you');
    expect(prompt).toMatch(/- HyperFrames 1\.0\.0: .*conductor-plugins__run/);
    expect(plugins.promptEntries(ctx.orgId, jordan.id).map((e) => e.id)).not.toContain('hyperframes');
  });
});

describe('private cache folders', () => {
  it('treats a path as private only when nothing above it is writable by others', () => {
    const base = mkdtempSync(join(tmpdir(), 'plugins-priv-'));
    try {
      mkdirSync(join(base, 'shared', 'inner'), { recursive: true });
      chmodSync(join(base, 'shared'), 0o777);
      expect(isPrivatePath(join(base, 'shared', 'inner'))).toBe(false);
      expect(isPrivatePath(join(base, 'shared', 'inner', 'not-yet'))).toBe(false);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
