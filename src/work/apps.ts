import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import type { Kernel } from '../contracts/kernel.js';
import type { OrgService } from '../contracts/org-work.js';
import { AUTONOMY, type Actor } from '../contracts/types.js';
import { ConductorError, forbidden, invalid, notFound } from '../shared/errors.js';
import { resolveInside } from '../shared/paths.js';
import { createWorkCtx, parse, requireOrg, type WorkCtx } from './context.js';
import { actingAgent } from './permissions.js';
import { createAppBackends, type BackendOptions, type BackendSignal, type BackendTool, type Caller } from './app-backends.js';
import type { NoticeInput, NotificationService, Notice } from './notifications.js';
import {
  APP_LIMITS, appDefinition, appFilePath, appPatch, dataKey, fileWrite, toBadge, type AppBadge,
  type AppChange, type AppDefinition, type AppFile, type AppManifest, type AppPatch, type FileWrite,
} from './app-schemas.js';

export type { AppChange, AppDefinition, AppFile, AppManifest, AppPatch, FileWrite };
export { APP_LIMITS };

export interface AppFileContent {
  path: string;
  bytes: number;
  /** The file as text when it is text and small enough to read (else null: binary or large). */
  text: string | null;
}

export interface WriteFilesResult {
  app: AppManifest;
  written: Array<{ path: string; bytes: number }>;
  deleted: string[];
}

export interface WorkspaceAppService {
  list(orgId: string, opts?: { includeArchived?: boolean }): AppManifest[];
  get(orgId: string, slug: string): AppManifest;
  find(orgId: string, slug: string): AppManifest | null;
  /** Create the app, or change its definition when it exists (only the given properties). */
  define(orgId: string, input: AppDefinition, actor: Actor): { app: AppManifest; created: boolean };
  update(orgId: string, slug: string, patch: AppPatch, actor: Actor): AppManifest;
  /** Write (create or replace) and delete files in one versioned change. */
  writeFiles(orgId: string, slug: string, writes: FileWrite[], deletes: string[], actor: Actor, note?: string): Promise<WriteFilesResult>;
  files(orgId: string, slug: string): AppFile[];
  readFile(orgId: string, slug: string, path: string, maxText?: number): AppFileContent;
  /** Absolute path of an existing file of the app (for serving), or null. */
  resolveFile(orgId: string, slug: string, path: string): string | null;
  history(orgId: string, slug: string, limit?: number): AppChange[];
  /** Remove the app with its files and data. */
  remove(orgId: string, slug: string, actor: Actor): void;
  dataList(orgId: string, slug: string): Array<{ key: string; bytes: number }>;
  dataGet(orgId: string, slug: string, key: string): unknown;
  dataAll(orgId: string, slug: string): Record<string, unknown>;
  dataSet(orgId: string, slug: string, key: string, value: unknown, actor: Actor): void;
  dataDelete(orgId: string, slug: string, key: string, actor: Actor): boolean;
  /** Render the app the way the owner sees it (screenshot, text, errors). Read-only. */
  preview(orgId: string, slug: string, opts?: AppPreviewOptions): Promise<AppPreview>;
  /** Installed by the API server, which owns the frames the preview loads. */
  setPreviewer(fn: AppPreviewer | null): void;
  /** The tools the app's backend module exposes (starting it if needed); [] for a frontend-only app. */
  backendTools(orgId: string, slug: string): Promise<BackendTool[]>;
  /** Run one tool of the app's backend. `readOnlyOnly` refuses tools not marked read-only (previews). */
  callTool(orgId: string, slug: string, tool: string, args: Record<string, unknown>, opts?: { readOnlyOnly?: boolean; actor?: Actor }): Promise<unknown>;
  /** Stop every backend process. */
  close(): Promise<void>;
  /** Push a notification into the feed on behalf of the app. */
  notify(orgId: string, slug: string, input: NoticeInput, actor?: Actor): Notice;
  /** Set (or clear with null) the app's sidebar badge. */
  setBadge(orgId: string, slug: string, badge: unknown): AppBadge | null;
  /** Give the app a new slug; the old one keeps resolving to it. Owner only. */
  rename(orgId: string, slug: string, to: string, actor: Actor): AppManifest;
}

export interface WorkspaceAppOptions {
  backends?: BackendOptions;
  notices?: NotificationService;
}

export interface AppPreviewOptions {
  mount?: 'page' | 'record' | 'overview';
  tracker?: string;
  recordId?: string;
  /** A page of the app other than its entry, e.g. "settings.html". */
  path?: string;
  width?: number;
  fullPage?: boolean;
  theme?: 'dark' | 'light';
  waitMs?: number;
}

export interface AppPreview {
  image: Buffer;
  mimeType: string;
  mount: Record<string, unknown>;
  width: number;
  title: string;
  text: string;
  contentHeight: number;
  images: { total: number; broken: string[] };
  errors: string[];
  calls: Array<{ call: string; ok: boolean; note?: string }>;
  notes: string[];
}

export type AppPreviewer = (orgId: string, slug: string, opts?: AppPreviewOptions) => Promise<AppPreview>;

const MANIFEST = 'manifest.json';
const BADGE = 'badge.json';
const FILES = 'files';
const DATA = 'data.json';
const HISTORY = 'history.jsonl';
const TEXT_EXT = /\.(html?|m?js|cjs|jsx|ts|tsx|css|json|jsonl|map|svg|md|txt|csv|tsv|xml|ya?ml|webmanifest)$/i;
const DEFAULT_TEXT_READ = 400 * 1024;

const kindOf = (a: Actor): 'human' | 'agent' | 'system' => a.kind;

function atomicWrite(file: string, data: string | Buffer): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, data);
  renameSync(tmp, file);
}

function walk(root: string): AppFile[] {
  const out: AppFile[] = [];
  if (!existsSync(root)) return out;
  const visit = (dir: string) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) visit(full);
      else if (ent.isFile() && !ent.name.endsWith('.tmp')) {
        const st = statSync(full);
        out.push({ path: relative(root, full).split(sep).join('/'), bytes: st.size, modifiedAt: Math.round(st.mtimeMs) });
      }
    }
  };
  visit(root);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** Download one file for an app (`fromUrl`), capped at the per-file limit. */
async function download(url: string): Promise<Buffer> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 30_000);
  try {
    const res = await fetch(url, { signal: ctl.signal, redirect: 'follow', headers: { 'user-agent': 'Mozilla/5.0 (Macintosh) Conductor workspace app' } });
    if (!res.ok) throw invalid(`downloading ${url} failed: HTTP ${res.status}`);
    const len = Number(res.headers.get('content-length') ?? 0);
    if (len > APP_LIMITS.fileBytes) throw invalid(`${url} is larger than ${APP_LIMITS.fileBytes} bytes`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > APP_LIMITS.fileBytes) throw invalid(`${url} is larger than ${APP_LIMITS.fileBytes} bytes`);
    return buf;
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') throw invalid(`downloading ${url} timed out`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Workspace apps on disk: `orgs/<org>/apps/<slug>/` holds `manifest.json`,
 * the app's web files under `files/`, its data store `data.json` and an
 * append-only `history.jsonl` of every change (who, what, which files).
 */
export function createWorkspaceAppService(kernel: Kernel, org: OrgService, options: WorkspaceAppOptions = {}): WorkspaceAppService {
  // Backends report notify/badge signals keyed "<orgId>/<slug>"; they are routed once the service exists.
  let onSignal: (key: string, sig: BackendSignal) => void = () => {};
  const backends = createAppBackends({ ...options.backends, onSignal: (key, sig) => onSignal(key, sig) });
  const ctx: WorkCtx = createWorkCtx(kernel, org);
  const orgSlug = (orgId: string): string => requireOrg(ctx, orgId).slug;
  const appsRoot = (orgId: string): string => kernel.paths.apps(orgSlug(orgId));
  const dirOf = (orgId: string, slug: string): string => kernel.paths.appDir(orgSlug(orgId), parse(appDefinition.shape.slug, slug));
  const filesDir = (orgId: string, slug: string): string => join(dirOf(orgId, slug), FILES);

  const readManifest = (dir: string): AppManifest | null => {
    try {
      const m = JSON.parse(readFileSync(join(dir, MANIFEST), 'utf8')) as AppManifest;
      let badge: AppBadge | null = null;
      try { badge = toBadge(JSON.parse(readFileSync(join(dir, BADGE), 'utf8'))); } catch { /* none */ }
      return { ...m, pinned: m.pinned ?? m.mounts.page, server: m.server ?? null, badge };
    } catch {
      return null;
    }
  };
  const find = (orgId: string, slug: string): AppManifest | null => {
    if (!/^[a-z][a-z0-9-]{0,59}$/.test(slug)) return null;
    return readManifest(dirOf(orgId, slug));
  };
  const get = (orgId: string, slug: string): AppManifest => {
    const m = find(orgId, slug);
    if (!m) throw notFound('workspace app', slug);
    return m;
  };
  const save = (orgId: string, m: AppManifest) => {
    const { badge: _badge, ...stored } = m;
    atomicWrite(join(dirOf(orgId, m.slug), MANIFEST), `${JSON.stringify(stored, null, 2)}\n`);
  };
  const log = (orgId: string, m: AppManifest, actor: Actor, change: AppChange['change'], summary: string, paths?: string[]) => {
    const line: AppChange = { at: m.updatedAt, version: m.version, actorKind: kindOf(actor), actorId: actor.id ?? null, change, summary, ...(paths?.length ? { paths } : {}) };
    try {
      appendFileSync(join(dirOf(orgId, m.slug), HISTORY), `${JSON.stringify(line)}\n`);
    } catch (err) {
      kernel.log.warn({ err, orgId, app: m.slug }, 'app history append failed');
    }
    kernel.audit.record({ orgId, actor, action: `app.${change}`, entityKind: 'app', entityId: m.slug, data: { version: m.version, summary, ...(paths?.length ? { paths: paths.slice(0, 50) } : {}) } });
  };
  const touch = (m: AppManifest, actor: Actor): AppManifest => ({ ...m, version: m.version + 1, updatedAt: kernel.clock.now(), updatedByKind: kindOf(actor), updatedById: actor.id ?? null });

  /** Building the workspace is structural: agents need autonomy 1+. Removing needs the creator or a lead. */
  function assertMayBuild(orgId: string, actor: Actor): void {
    const by = actingAgent(ctx, orgId, actor);
    if (by && by.autonomyLevel < AUTONOMY.SUPERVISED) throw forbidden('building workspace apps requires autonomy 1');
  }
  function assertMayRemove(orgId: string, actor: Actor, m: AppManifest): void {
    const by = actingAgent(ctx, orgId, actor);
    if (by && by.autonomyLevel < AUTONOMY.LEAD && !(m.creatorKind === 'agent' && m.creatorId === by.id)) {
      throw forbidden('only the app\'s creator or a lead may delete it; archive it instead');
    }
  }

  const readData = (orgId: string, slug: string): Record<string, unknown> => {
    get(orgId, slug);
    try {
      return JSON.parse(readFileSync(join(dirOf(orgId, slug), DATA), 'utf8')) as Record<string, unknown>;
    } catch {
      return {};
    }
  };
  const writeData = (orgId: string, slug: string, data: Record<string, unknown>) => {
    const text = JSON.stringify(data);
    atomicWrite(join(dirOf(orgId, slug), DATA), text);
  };

  const apply = (m: AppManifest, input: AppPatch): AppManifest => {
    const p = parse(appPatch, input);
    const next = { ...m, mounts: { ...m.mounts } };
    if (p.name !== undefined) next.name = p.name;
    if (p.description !== undefined) next.description = p.description;
    if (p.icon !== undefined) next.icon = p.icon;
    if (p.entry !== undefined) next.entry = appFilePath(p.entry);
    if (p.height !== undefined) next.height = p.height;
    if (p.position !== undefined) next.position = p.position;
    if (p.status !== undefined) next.status = p.status;
    if (p.pinned !== undefined) next.pinned = p.pinned;
    if (p.server !== undefined) next.server = p.server === null ? null : appFilePath(p.server);
    if (p.mounts?.page !== undefined) next.mounts.page = p.mounts.page;
    if (p.mounts?.record !== undefined) next.mounts.record = [...new Set(p.mounts.record)];
    if (p.mounts?.overview !== undefined) next.mounts.overview = p.mounts.overview;
    return next;
  };

  let previewer: AppPreviewer | null = null;
  const agentName = (orgId: string, id: string | undefined | null): string => {
    if (!id) return 'agent';
    try { return org.getAgent(orgId, id).name; } catch { return 'agent'; }
  };
  const rememberTools = (orgId: string, m: AppManifest, tools: BackendTool[]) => {
    const names = tools.map((t) => t.name);
    const current = find(orgId, m.slug);
    if (current && current.version === m.version && JSON.stringify(current.toolNames ?? []) !== JSON.stringify(names)) save(orgId, { ...current, toolNames: names });
  };
  const locate = (orgId: string, m: AppManifest) => {
    if (!m.server) throw invalid(`app "${m.slug}" has no backend; give it one with define_app \`server\` (e.g. "server/index.js")`);
    if (m.status !== 'active') throw invalid(`app "${m.slug}" is archived`);
    const dir = dirOf(orgId, m.slug);
    return { files: join(dir, FILES), store: join(dir, 'store'), entry: m.server, version: m.version, slug: m.slug, orgSlug: orgSlug(orgId) };
  };
  const service: WorkspaceAppService = {
    async backendTools(orgId, slug) {
      const m = get(orgId, slug);
      if (!m.server || m.status !== 'active') return [];
      const tools = await backends.tools(`${orgId}/${m.slug}`, locate(orgId, m));
      rememberTools(orgId, m, tools);
      return tools;
    },
    async callTool(orgId, slug, tool, args, opts) {
      const m = get(orgId, slug);
      rememberTools(orgId, m, await backends.tools(`${orgId}/${m.slug}`, locate(orgId, m)));
      const a = opts?.actor;
      const caller: Caller = !a ? { kind: 'system', id: null, name: 'Conductor' }
        : a.kind === 'agent' ? { kind: 'agent', id: a.id ?? null, name: agentName(orgId, a.id) }
        : a.kind === 'human' ? { kind: 'owner', id: null, name: 'Owner' } : { kind: 'system', id: null, name: 'Conductor' };
      const { value, readOnly } = await backends.call(`${orgId}/${m.slug}`, locate(orgId, m), tool, args, { readOnlyOnly: opts?.readOnlyOnly, caller });
      if (!readOnly) ctx.emit('app.data', { orgId, app: m.slug, key: `tool:${tool}`, change: 'set' });
      return value;
    },
    close: () => backends.close(),
    notify(orgId, slug, input, actor) {
      const m = get(orgId, slug);
      if (!options.notices) throw new ConductorError('unavailable', 'notifications are not available in this daemon');
      const data = { ...(input.data ?? {}), app: m.slug, appName: m.name, ...(actor?.kind === 'agent' ? { agentId: actor.id } : {}) };
      return options.notices.push(orgId, { ...input, data, link: input.link === undefined ? `/apps/${m.slug}` : input.link }, { kind: 'app', id: m.slug });
    },
    setBadge(orgId, slug, raw) {
      const m = get(orgId, slug);
      const badge = toBadge(raw);
      const file = join(dirOf(orgId, m.slug), BADGE);
      if (badge) atomicWrite(file, JSON.stringify(badge)); else rmSync(file, { force: true });
      ctx.emit('app.badge', { orgId, app: m.slug });
      return badge;
    },
    rename(orgId, slug, to, actor) {
      if (actor.kind !== 'human') throw forbidden('renaming an app is the owner\'s choice');
      const m = get(orgId, slug);
      const next = parse(appDefinition.shape.slug, to);
      if (next === m.slug) return m;
      if (find(orgId, next)) throw invalid(`an app called "${next}" already exists`);
      const from = dirOf(orgId, m.slug);
      const target = dirOf(orgId, next);
      void backends.stop(`${orgId}/${m.slug}`);
      renameSync(from, target);
      // The old slug keeps working (links, agents' notes): a link beside the folder points to it.
      symlinkSync(next, from);
      const renamed = touch({ ...m, slug: next, aliases: [...new Set([...(m.aliases ?? []), m.slug])] }, actor);
      save(orgId, renamed);
      log(orgId, renamed, actor, 'updated', `renamed from "${m.slug}" to "${next}"`);
      ctx.emit('app.changed', { orgId, app: next, change: 'updated', version: renamed.version });
      return renamed;
    },
    setPreviewer(fn) { previewer = fn; },
    async preview(orgId, slug, opts) {
      const a = service.get(orgId, slug);
      if (!previewer) throw new ConductorError('unavailable', 'app previews are not available in this daemon (no API server)');
      if (!service.files(orgId, a.slug).length) throw invalid(`app "${a.slug}" has no files yet: write them with write_app_files first`);
      return previewer(orgId, a.slug, opts);
    },
    find,
    get,
    list(orgId, opts = {}) {
      const root = appsRoot(orgId);
      if (!existsSync(root)) return [];
      return readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => readManifest(join(root, d.name)))
        .filter((m): m is AppManifest => !!m && (opts.includeArchived || m.status === 'active'))
        .sort((a, b) => a.position - b.position || a.createdAt - b.createdAt);
    },

    define(orgId, raw, actor) {
      const input = parse(appDefinition, raw);
      if (input.pinned !== undefined && actor.kind !== 'human') throw forbidden('pinning an app to the sidebar is the owner\'s choice');
      assertMayBuild(orgId, actor);
      const current = find(orgId, input.slug);
      if (current) {
        const { slug: _slug, ...patch } = input;
        const next = touch(apply(current, patch), actor);
        save(orgId, next);
        const change = current.status !== next.status ? (next.status === 'archived' ? 'archived' : 'restored') : 'updated';
        log(orgId, next, actor, change, `definition: ${Object.keys(patch).join(', ') || 'no change'}`);
        ctx.emit('app.changed', { orgId, app: next.slug, change: change === 'archived' ? 'archived' : 'updated', version: next.version });
        return { app: next, created: false };
      }
      if (!input.name) throw invalid('creating an app needs a `name`');
      const active = service.list(orgId).length;
      const now = kernel.clock.now();
      const base: AppManifest = {
        slug: input.slug, name: input.name, description: '', icon: null, entry: 'index.html',
        mounts: { page: true, record: [], overview: false }, height: null, pinned: true, server: null, position: active, status: 'active', version: 1,
        creatorKind: kindOf(actor), creatorId: actor.id ?? null, updatedByKind: kindOf(actor), updatedById: actor.id ?? null, createdAt: now, updatedAt: now,
      };
      const { slug: _slug, ...patch } = input;
      const m = apply(base, patch);
      mkdirSync(join(dirOf(orgId, m.slug), FILES), { recursive: true });
      save(orgId, m);
      log(orgId, m, actor, 'created', `created "${m.name}"`);
      ctx.emit('app.changed', { orgId, app: m.slug, change: 'created', version: m.version });
      return { app: m, created: true };
    },

    update(orgId, slug, patch, actor) {
      return service.define(orgId, { ...parse(appPatch, patch), slug }, actor).app;
    },

    async writeFiles(orgId, slug, rawWrites, rawDeletes, actor, note) {
      assertMayBuild(orgId, actor);
      const m = get(orgId, slug);
      if (rawWrites.length + rawDeletes.length === 0) throw invalid('give `files` to write and/or `delete`');
      const writes = rawWrites.map((w) => parse(fileWrite, w));
      const root = filesDir(orgId, slug);
      // Resolve every payload before touching the disk, so a failed download changes nothing.
      const payloads: Array<{ path: string; data: Buffer }> = [];
      for (const w of writes) {
        const path = appFilePath(w.path);
        const given = [w.content !== undefined, w.base64 !== undefined, w.fromUrl !== undefined].filter(Boolean).length;
        if (given !== 1) throw invalid(`file "${path}": give exactly one of content, base64 or fromUrl`);
        const data = w.content !== undefined ? Buffer.from(w.content, 'utf8') : w.base64 !== undefined ? Buffer.from(w.base64, 'base64') : await download(w.fromUrl!);
        if (data.length > APP_LIMITS.fileBytes) throw invalid(`file "${path}" is larger than ${APP_LIMITS.fileBytes} bytes (the limit set by CONDUCTOR_APP_MAX_FILE_MB)`);
        payloads.push({ path, data });
      }
      const deletes = rawDeletes.map(appFilePath);
      const deleted: string[] = [];
      for (const d of deletes) {
        const file = resolveInside(root, d);
        if (existsSync(file) && statSync(file).isFile()) {
          rmSync(file);
          deleted.push(d);
        }
      }
      for (const p of payloads) atomicWrite(resolveInside(root, p.path), p.data);
      const next = touch(m, actor);
      save(orgId, next);
      const paths = [...payloads.map((p) => p.path), ...deleted.map((d) => `-${d}`)];
      log(orgId, next, actor, 'files', note?.trim() || `wrote ${payloads.length}, deleted ${deleted.length}`, paths);
      ctx.emit('app.changed', { orgId, app: slug, change: 'files', version: next.version });
      return { app: next, written: payloads.map((p) => ({ path: p.path, bytes: p.data.length })), deleted };
    },

    files(orgId, slug) {
      get(orgId, slug);
      return walk(filesDir(orgId, slug));
    },

    readFile(orgId, slug, rawPath, maxText = DEFAULT_TEXT_READ) {
      get(orgId, slug);
      const path = appFilePath(rawPath);
      const file = resolveInside(filesDir(orgId, slug), path);
      const st = existsSync(file) ? statSync(file) : null;
      if (!st?.isFile()) throw notFound('app file', path);
      const text = TEXT_EXT.test(path) && st.size <= maxText ? readFileSync(file, 'utf8') : null;
      return { path, bytes: st.size, text };
    },

    resolveFile(orgId, slug, rawPath) {
      if (!find(orgId, slug)) return null;
      let path: string;
      try {
        path = appFilePath(rawPath);
      } catch {
        return null;
      }
      const file = resolveInside(filesDir(orgId, slug), path);
      return existsSync(file) && statSync(file).isFile() ? file : null;
    },

    history(orgId, slug, limit = 50) {
      get(orgId, slug);
      try {
        const lines = readFileSync(join(dirOf(orgId, slug), HISTORY), 'utf8').trim().split('\n').filter(Boolean);
        return lines.slice(-limit).reverse().map((l) => JSON.parse(l) as AppChange);
      } catch {
        return [];
      }
    },

    remove(orgId, slug, actor) {
      const m = get(orgId, slug);
      assertMayRemove(orgId, actor, m);
      const dir = dirOf(orgId, m.slug);
      void backends.stop(`${orgId}/${m.slug}`);
      rmSync(dir, { recursive: true, force: true });
      for (const alias of m.aliases ?? []) rmSync(dirOf(orgId, alias), { force: true });
      kernel.audit.record({ orgId, actor, action: 'app.deleted', entityKind: 'app', entityId: slug, data: { name: m.name, version: m.version } });
      ctx.emit('app.changed', { orgId, app: slug, change: 'deleted', version: m.version });
    },

    dataList(orgId, slug) {
      return Object.entries(readData(orgId, slug)).map(([key, v]) => ({ key, bytes: Buffer.byteLength(JSON.stringify(v)) }));
    },
    dataGet(orgId, slug, key) {
      const data = readData(orgId, slug);
      return Object.hasOwn(data, key) ? data[key] : null;
    },
    dataAll(orgId, slug) {
      return readData(orgId, slug);
    },
    dataSet(orgId, slug, rawKey, value, _actor) {
      const key = parse(dataKey, rawKey);
      const text = JSON.stringify(value ?? null);
      if (text === undefined) throw invalid('the value must be JSON');
      if (Buffer.byteLength(text) > APP_LIMITS.dataValueBytes) throw invalid(`a data value is at most ${APP_LIMITS.dataValueBytes} bytes (the limit set by CONDUCTOR_APP_MAX_DATA_VALUE_MB); keep large content as app files`);
      const data = readData(orgId, slug);
      data[key] = JSON.parse(text) as unknown;
      writeData(orgId, slug, data);
      ctx.emit('app.data', { orgId, app: slug, key, change: 'set' });
    },
    dataDelete(orgId, slug, rawKey, _actor) {
      const key = parse(dataKey, rawKey);
      const data = readData(orgId, slug);
      if (!Object.hasOwn(data, key)) return false;
      delete data[key];
      writeData(orgId, slug, data);
      ctx.emit('app.data', { orgId, app: slug, key, change: 'deleted' });
      return true;
    },
  };
  onSignal = (key, sig) => {
    const cut = key.indexOf('/');
    const orgId = key.slice(0, cut);
    const slug = key.slice(cut + 1);
    try {
      if (sig.type === 'badge') service.setBadge(orgId, slug, sig.badge);
      else service.notify(orgId, slug, sig.notice as NoticeInput);
    } catch (err) {
      kernel.log.warn({ err, orgId, app: slug }, 'an app backend signal was refused');
    }
  };
  return service;
}

/** The org's apps as one line each, for the agent's system prompt (best effort: a failure leaves the section out). */
export function appIndex(k: Kernel, apps: WorkspaceAppService | undefined, orgId: string) {
  if (!apps) return undefined;
  try {
    return apps.list(orgId).slice(0, 25).map((a) => ({
      slug: a.slug, name: a.name, description: a.description.slice(0, 300), version: a.version,
      backend: a.server ? (a.toolNames ?? []) : null,
      mounts: [a.mounts.page ? 'page' : null, ...a.mounts.record.map((t) => `record:${t}`), a.mounts.overview ? 'overview' : null].filter((x): x is string => !!x),
    }));
  } catch (err) {
    k.log.warn({ err, orgId }, 'app index for the prompt failed');
    return undefined;
  }
}
