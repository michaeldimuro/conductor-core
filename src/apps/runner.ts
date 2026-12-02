/**
 * Runs one workspace app's backend as an MCP server over stdio.
 *
 * Started by the daemon (see work/app-backends.ts) as
 *   node --permission … runner.js <filesDir> <storeDir> <entry> <slug> <orgSlug>
 * The Node permission model confines it: it reads its own files and store,
 * writes only its store, may use the network, and cannot spawn processes or
 * read anything else (the daemon's database, tokens, other apps).
 *
 * The app's backend module (written by agents) exports its tools:
 *   export default function setup(ctx) { return { tools: { name: { description, input, readOnly, run(args, ctx) } } } }
 * or `export const tools = {…}`. `ctx.db` is a SQLite database private to the app.
 *
 * Only packages and node: built-ins are imported here, so Node can run this
 * file directly (type stripping) as well as compiled.
 */
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

interface ToolDef {
  description?: string;
  input?: Record<string, unknown>;
  readOnly?: boolean;
  run: (args: Record<string, unknown>, ctx: AppContext) => unknown;
}
interface AppContext {
  app: { slug: string; org: string };
  /** The app's private SQLite database (node:sqlite DatabaseSync), opened on first use. */
  readonly db: DatabaseSync;
  /** Folder the app may write files to. */
  store: string;
  log: (...args: unknown[]) => void;
  /** Who is calling: { kind: 'agent' | 'owner' | 'system', id, name }. */
  caller?: { kind: string; id: string | null; name: string };
  /** Push a notification into Conductor's feed: { title, body?, link?, level?: info|success|warning|urgent, tag? }. Urgent ones also reach the owner's phone. */
  notify: (n: Record<string, unknown>) => void;
  /** The app's badge in the sidebar: a count, a short text, { count | text, tone }, or null to clear. */
  badge: (b: unknown) => void;
}

const [filesDir, storeDir, entry, slug, orgSlug] = process.argv.slice(2) as [string, string, string, string, string];

// stdout carries the protocol: everything the module prints goes to stderr.
const toErr = (...a: unknown[]) => process.stderr.write(`${a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}\n`);
console.log = toErr;
console.info = toErr;
console.debug = toErr;

let db: DatabaseSync | null = null;
let server: Server | null = null;
const signal = (params: Record<string, unknown>) => {
  if (!server) throw new Error('not connected yet: notify and badge work from tools (and after setup returns)');
  // A custom MCP notification: the daemon's client routes it to the notification feed / the sidebar.
  void (server as unknown as { notification(n: { method: string; params: Record<string, unknown> }): Promise<void> })
    .notification({ method: 'notifications/conductor/signal', params }).catch((e: unknown) => toErr('signal failed', String(e)));
};
const ctx: AppContext = {
  app: { slug, org: orgSlug },
  get db() {
    db ??= new DatabaseSync(join(storeDir, 'app.db'));
    return db;
  },
  store: storeDir,
  log: toErr,
  notify: (n) => signal({ type: 'notify', notice: n }),
  badge: (b) => signal({ type: 'badge', badge: b === undefined ? null : b }),
};

const mod = (await import(pathToFileURL(join(filesDir, entry)).href)) as { default?: unknown; tools?: Record<string, ToolDef> };
const setup = typeof mod.default === 'function' ? await (mod.default as (c: AppContext) => unknown)(ctx) : mod.default;
const tools: Record<string, ToolDef> = ((setup as { tools?: Record<string, ToolDef> } | undefined)?.tools ?? mod.tools ?? {}) as Record<string, ToolDef>;
for (const [name, t] of Object.entries(tools)) {
  if (!/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(name)) throw new Error(`tool name "${name}" must be letters, digits and _`);
  if (typeof t?.run !== 'function') throw new Error(`tool "${name}" has no run(args, ctx) function`);
}

server = new Server({ name: `app-${slug}`, version: '1' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: Object.entries(tools).map(([name, t]) => ({
    name,
    description: t.description ?? '',
    inputSchema: { type: 'object', ...(t.input ?? {}) } as { type: 'object' },
    annotations: { readOnlyHint: t.readOnly === true },
  })),
}));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const t = tools[req.params.name];
  if (!t) return { isError: true, content: [{ type: 'text' as const, text: `no tool "${req.params.name}"; tools: ${Object.keys(tools).join(', ')}` }] };
  try {
    const caller = (req.params._meta as { caller?: AppContext['caller'] } | undefined)?.caller;
    const out = await t.run((req.params.arguments ?? {}) as Record<string, unknown>, Object.assign(Object.create(ctx) as AppContext, { caller }));
    const text = typeof out === 'string' ? out : JSON.stringify(out ?? null);
    return { content: [{ type: 'text' as const, text }] };
  } catch (e) {
    return { isError: true, content: [{ type: 'text' as const, text: e instanceof Error ? e.message : String(e) }] };
  }
});

const transport = new StdioServerTransport();
transport.onclose = () => process.exit(0);
process.stdin.on('end', () => process.exit(0));
await server.connect(transport);
