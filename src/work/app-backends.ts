import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ConductorError, errorMessage } from '../shared/errors.js';

/**
 * Workspace app backends: each app may ship a server module (its own tools
 * and its own SQLite datastore). Conductor runs it as an MCP server in a
 * separate, sandboxed Node process (see apps/runner.ts) and talks to it as an
 * MCP client: agents through `call_app`, the app's frontend through the
 * dashboard bridge. Processes start on first use, restart when the app
 * changes, and stop when idle.
 */

export interface BackendTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
}

/** Who made a call, passed to the module as ctx.caller. */
export interface Caller { kind: 'agent' | 'owner' | 'system'; id: string | null; name: string }

export interface BackendLocation {
  /** The app's files folder (where its server module lives). */
  files: string;
  /** The app's private store folder (its SQLite database and any files it writes). */
  store: string;
  entry: string;
  version: number;
  slug: string;
  orgSlug: string;
}

export interface AppBackends {
  tools(key: string, loc: BackendLocation): Promise<BackendTool[]>;
  call(key: string, loc: BackendLocation, tool: string, args: Record<string, unknown>, opts?: { readOnlyOnly?: boolean; caller?: Caller }): Promise<{ value: unknown; readOnly: boolean }>;
  stop(key: string): Promise<void>;
  close(): Promise<void>;
}

/** What a backend module pushed to Conductor (ctx.notify / ctx.badge). */
export type BackendSignal = { type: 'notify'; notice: Record<string, unknown> } | { type: 'badge'; badge: unknown };

export interface BackendOptions {
  /** Called with signals a backend sends (keyed like calls: "<orgId>/<slug>"). */
  onSignal?: (key: string, signal: BackendSignal) => void;
  idleMs?: number;
  callTimeoutMs?: number;
  startTimeoutMs?: number;
}

interface Running {
  version: number;
  client: Client;
  transport: StdioClientTransport;
  tools: BackendTool[];
  stderr: string[];
  idle: NodeJS.Timeout | null;
  busy: number;
}

/** The runner script and the folders it must read to load (its own code and the MCP SDK). */
function runnerPaths(): { runner: string; reads: string[] } {
  const here = dirname(fileURLToPath(import.meta.url));
  const compiled = resolve(here, '../apps/runner.js');
  const runner = existsSync(compiled) ? compiled : resolve(here, '../apps/runner.ts');
  let root = here;
  while (!existsSync(join(root, 'node_modules', '@modelcontextprotocol')) && dirname(root) !== root) root = dirname(root);
  return { runner, reads: [dirname(runner), join(root, 'node_modules'), join(root, 'package.json')] };
}

export function createAppBackends(opts: BackendOptions = {}): AppBackends {
  const idleMs = opts.idleMs ?? 10 * 60_000;
  const callTimeoutMs = opts.callTimeoutMs ?? 120_000;
  const startTimeoutMs = opts.startTimeoutMs ?? 30_000;
  const running = new Map<string, Promise<Running>>();

  const tail = (r: Running | null) => (r?.stderr.join('').slice(-1500).trim() ?? '');

  const stop = async (key: string) => {
    const p = running.get(key);
    running.delete(key);
    const r = await p?.catch(() => null);
    if (r?.idle) clearTimeout(r.idle);
    await r?.client.close().catch(() => {});
  };

  const start = async (key: string, loc: BackendLocation): Promise<Running> => {
    if (!existsSync(join(loc.files, loc.entry))) throw new ConductorError('validation', `the app's server module "${loc.entry}" does not exist; write it with write_app_files`);
    mkdirSync(loc.store, { recursive: true });
    const { runner, reads } = runnerPaths();
    // Real paths: Node checks permissions after resolving symlinks (e.g. macOS /var → /private/var).
    const real = (p: string) => (existsSync(p) ? realpathSync(p) : p);
    const files = real(loc.files);
    const store = real(loc.store);
    const args = [
      '--permission', '--allow-net', '--disable-warning=ExperimentalWarning',
      ...[...reads.map(real), files, store].map((p) => `--allow-fs-read=${p}`),
      `--allow-fs-write=${store}`,
      real(runner), files, store, loc.entry, loc.slug, loc.orgSlug,
    ];
    const env: Record<string, string> = { NODE_ENV: 'production', HOME: loc.store, TMPDIR: loc.store };
    for (const k of ['PATH', 'TZ', 'LANG', 'LC_ALL']) if (process.env[k]) env[k] = process.env[k]!;
    const transport = new StdioClientTransport({ command: process.execPath, args, env, cwd: store, stderr: 'pipe' });
    const stderr: string[] = [];
    transport.stderr?.on('data', (d: Buffer) => { stderr.push(d.toString()); if (stderr.length > 40) stderr.splice(0, stderr.length - 40); });
    const client = new Client({ name: 'conductor', version: '1' });
    client.fallbackNotificationHandler = async (n) => {
      if (n.method !== 'notifications/conductor/signal' || !opts.onSignal) return;
      const p = (n.params ?? {}) as Record<string, unknown>;
      if (p.type === 'notify' && p.notice && typeof p.notice === 'object') opts.onSignal(key, { type: 'notify', notice: p.notice as Record<string, unknown> });
      else if (p.type === 'badge') opts.onSignal(key, { type: 'badge', badge: p.badge ?? null });
    };
    const r: Running = { version: loc.version, client, transport, tools: [], stderr, idle: null, busy: 0 };
    transport.onclose = () => { void running.get(key)?.then((x) => { if (x === r) running.delete(key); }).catch(() => {}); };
    try {
      await client.connect(transport, { timeout: startTimeoutMs });
      const listed = await client.listTools(undefined, { timeout: startTimeoutMs });
      r.tools = listed.tools.map((t) => ({
        name: t.name, description: t.description ?? '', inputSchema: t.inputSchema as Record<string, unknown>, readOnly: t.annotations?.readOnlyHint === true,
      }));
    } catch (e) {
      await client.close().catch(() => {});
      throw new ConductorError('unavailable', `the app's server did not start: ${errorMessage(e)}${tail(r) ? `\n${tail(r)}` : ''}`);
    }
    return r;
  };

  const get = async (key: string, loc: BackendLocation): Promise<Running> => {
    let p = running.get(key);
    if (p) {
      const r = await p.catch(() => null);
      if (!r || r.version !== loc.version) { await stop(key); p = undefined; }
    }
    if (!p) {
      p = start(key, loc);
      running.set(key, p);
      p.catch(() => { if (running.get(key) === p) running.delete(key); });
    }
    const r = await p;
    if (r.idle) { clearTimeout(r.idle); r.idle = null; }
    return r;
  };

  const release = (key: string, r: Running) => {
    r.busy--;
    if (r.busy > 0) return;
    r.idle = setTimeout(() => void stop(key), idleMs);
    r.idle.unref?.();
  };

  return {
    async tools(key, loc) {
      const r = await get(key, loc);
      r.busy++;
      release(key, r);
      return r.tools;
    },
    async call(key, loc, tool, args, o = {}) {
      const r = await get(key, loc);
      const def = r.tools.find((t) => t.name === tool);
      if (!def) throw new ConductorError('not_found', `the app has no tool "${tool}"; its tools: ${r.tools.map((t) => t.name).join(', ') || 'none'}`);
      if (o.readOnlyOnly && !def.readOnly) throw new ConductorError('forbidden', `${tool} was not run: previews only run read-only tools`);
      r.busy++;
      try {
        const res = await r.client.callTool({ name: tool, arguments: args, _meta: { caller: o.caller ?? { kind: 'system', id: null, name: 'Conductor' } } }, undefined, { timeout: callTimeoutMs });
        const blocks = (res.content ?? []) as Array<{ type: string; text?: string }>;
        const text = blocks.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('\n');
        if (res.isError) throw new ConductorError('validation', `${tool}: ${text || 'failed'}`);
        let value: unknown = text;
        try { value = text ? JSON.parse(text) : null; } catch { /* plain text result */ }
        return { value, readOnly: def.readOnly };
      } catch (e) {
        if (e instanceof ConductorError) throw e;
        throw new ConductorError('unavailable', `${tool} failed: ${errorMessage(e)}${tail(r) ? `\n${tail(r)}` : ''}`);
      } finally {
        release(key, r);
      }
    },
    stop,
    async close() {
      await Promise.all([...running.keys()].map((k) => stop(k)));
    },
  };
}
