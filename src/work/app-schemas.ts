import { z } from 'zod';
import { invalid } from '../shared/errors.js';

/**
 * Workspace apps: micro apps an organization's agents build into the dashboard.
 *
 * An app is a folder of ordinary web files (HTML, JS, CSS, images, JSON, fonts…)
 * that the dashboard runs in a sandboxed frame — as its own page in the
 * navigation, as a panel on the records of chosen trackers, and/or as a widget
 * on the Today page. Inside the frame `window.conductor` reaches the org's data
 * (trackers, issues, goals, agents…) and the app's own persistent data store.
 * Nothing about the layout or the rendering is prescribed: what the files do is
 * what the owner sees.
 */

const mb = (env: string): number => {
  const v = Number(process.env[env]);
  return Number.isFinite(v) && v > 0 ? v * 1024 * 1024 : Number.POSITIVE_INFINITY;
};

/**
 * No limits on what an app is, how big it is or how many there are. An owner
 * who wants a guard can set one (`CONDUCTOR_APP_MAX_FILE_MB`, `CONDUCTOR_APP_MAX_DATA_VALUE_MB`).
 */
export const APP_LIMITS = {
  fileBytes: mb('CONDUCTOR_APP_MAX_FILE_MB'),
  dataValueBytes: mb('CONDUCTOR_APP_MAX_DATA_VALUE_MB'),
} as const;

/** The app's handle in URLs and tools: lower-kebab, starting with a letter. */
export const appSlug = z.string().trim().min(1).max(60).regex(/^[a-z][a-z0-9-]*$/, 'use lower-kebab-case, starting with a letter');

const trackerSlug = z.string().trim().min(1).max(60);

/** A sidebar badge: a count and/or a short text, with a tone. */
export interface AppBadge { count?: number; text?: string; tone?: 'info' | 'good' | 'warn' | 'bad' }

/** Normalise what an app passes as a badge: 3, "new", { count, tone }, or null/0 to clear. */
export function toBadge(v: unknown): AppBadge | null {
  if (v === null || v === undefined || v === false || v === 0 || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? { count: Math.max(0, Math.round(v)) } : null;
  if (typeof v === 'string') return { text: v.trim().slice(0, 8) };
  if (typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    const out: AppBadge = {};
    if (typeof o.count === 'number' && Number.isFinite(o.count)) out.count = Math.max(0, Math.round(o.count));
    if (typeof o.text === 'string' && o.text.trim()) out.text = o.text.trim().slice(0, 8);
    if (o.tone === 'info' || o.tone === 'good' || o.tone === 'warn' || o.tone === 'bad') out.tone = o.tone;
    return out.count || out.text ? out : null;
  }
  return null;
}

export const appMounts = z.strictObject({
  /** Shown as its own page, with an entry in the dashboard navigation. Default true. */
  page: z.boolean().optional(),
  /** Tracker slugs: the app renders as a panel inside each record of these trackers (it gets the record as context). */
  record: z.array(trackerSlug).max(30).optional(),
  /** A widget on the Today page. */
  overview: z.boolean().optional(),
});
export type AppMounts = z.output<typeof appMounts>;

export const appDefinition = z.strictObject({
  slug: appSlug,
  name: z.string().trim().min(1).max(100).optional(),
  description: z.string().trim().max(4000).optional(),
  /** An icon name from the dashboard's set (grid, chart, image, calendar…) or a short emoji. */
  icon: z.string().trim().min(1).max(40).nullable().optional(),
  /** The page the frame opens (default `index.html`). */
  entry: z.string().trim().min(1).max(200).optional(),
  mounts: appMounts.optional(),
  /** Height in pixels for record panels and Today widgets (the app can also resize itself at run time). */
  height: z.number().int().min(60).max(4000).optional(),
  position: z.number().int().min(0).max(1000).optional(),
  status: z.enum(['active', 'archived']).optional(),
  /** Listed in the sidebar (page apps). The owner's choice: agents cannot set it. */
  pinned: z.boolean().optional(),
  /**
   * The app's backend module (a file of the app, e.g. "server/index.js"): its tools run in a sandboxed
   * process with a private SQLite database, reachable by agents (call_app) and by the app's pages. null removes it.
   */
  server: z.string().trim().min(1).max(200).nullable().optional(),
});
export type AppDefinition = z.input<typeof appDefinition>;

/** Edits: everything but the slug. */
export const appPatch = appDefinition.omit({ slug: true });
export type AppPatch = z.input<typeof appPatch>;

export const fileWrite = z.strictObject({
  path: z.string().trim().min(1).max(200),
  /** Text content (HTML, JS, CSS, JSON, SVG, Markdown…). */
  content: z.string().optional(),
  /** Binary content as base64 (images, fonts, audio). */
  base64: z.string().optional(),
  /** Download the file from this https URL into the app (e.g. keep a photo that would otherwise expire). */
  fromUrl: z.url({ protocol: /^https?$/ }).max(4000).optional(),
});
export type FileWrite = z.input<typeof fileWrite>;

export interface AppManifest {
  slug: string;
  name: string;
  description: string;
  icon: string | null;
  entry: string;
  mounts: { page: boolean; record: string[]; overview: boolean };
  height: number | null;
  /** Listed in the sidebar (when it has a page). */
  pinned: boolean;
  /** Backend module path inside the app's files, or null for a frontend-only app. */
  server: string | null;
  /** Names of the backend's tools, as last seen (for agents' prompts). */
  toolNames?: string[];
  /** Former slugs that still resolve to this app (after a rename). */
  aliases?: string[];
  /** The sidebar badge the app shows (kept beside the manifest, not versioned). */
  badge?: AppBadge | null;
  position: number;
  status: 'active' | 'archived';
  /** Bumped on every change to the definition or the files: frames reload on a new version. */
  version: number;
  creatorKind: 'human' | 'agent' | 'system';
  creatorId: string | null;
  updatedByKind: 'human' | 'agent' | 'system';
  updatedById: string | null;
  createdAt: number;
  updatedAt: number;
}

/** One line of an app's history (`history.jsonl`): who changed what, and when. */
export interface AppChange {
  at: number;
  version: number;
  actorKind: 'human' | 'agent' | 'system';
  actorId: string | null;
  change: 'created' | 'updated' | 'files' | 'archived' | 'restored';
  summary: string;
  paths?: string[];
}

export interface AppFile {
  path: string;
  bytes: number;
  modifiedAt: number;
}

/** Folder names the dashboard reserves inside an app's URL space. */
export const RESERVED_PREFIX = '_conductor';

/**
 * A file path inside an app: relative, `/`-separated, plain segments (no dot
 * files, no `..`), at most 8 deep. Returned normalised.
 */
export function appFilePath(raw: string): string {
  const p = raw.trim().replace(/^\.\/+/, '').replace(/^\/+/, '');
  const segs = p.split('/');
  if (!p || segs.length > 8 || segs.some((s) => !/^[A-Za-z0-9_][A-Za-z0-9._@+-]*$/.test(s) || s.includes('..'))) {
    throw invalid(`invalid app file path "${raw}": use relative paths like "index.html" or "assets/app.js" (letters, digits, . _ - @ +; no dot files or "..")`);
  }
  if (segs[0] === RESERVED_PREFIX) throw invalid(`"${RESERVED_PREFIX}/" is reserved for the dashboard`);
  return segs.join('/');
}

/** A data store key: printable, no slashes needed to be escaped by callers. */
export const dataKey = z.string().trim().min(1).max(200).regex(/^[A-Za-z0-9_.:@-]+$/, 'use letters, digits and . _ : @ -');
