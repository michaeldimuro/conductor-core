import { z } from 'zod';
import { AUTONOMY } from '../../contracts/types.js';
import { appMounts, appSlug, fileWrite } from '../app-schemas.js';
import type { Spec } from './tracker-defs.js';

/**
 * Workspace app tools: how agents build their organization's dashboard
 * beyond trackers. An app is any web page or micro app (HTML, JS, CSS,
 * images, any library from a CDN) that the dashboard runs in a sandboxed frame,
 * as its own page, as a panel on tracker records, or as a Today widget.
 */

const spec = <S extends z.ZodType>(s: Spec<S>): Spec<S> => s;
const appRef = z.string().trim().min(1).max(60).describe('App slug, e.g. "deal-gallery".');

/** The full reference agents get from `list_apps` (kept out of every tool description to save context). */
export const APP_GUIDE = `# Workspace apps — build anything into the dashboard

An app is a folder of web files you write (index.html plus any JS, CSS, images, fonts, JSON). The dashboard runs it in a sandboxed frame:
- mounts.page (default true): its own page, listed under Apps (the owner pins the ones they want in the sidebar).
- mounts.record: ["deals"]: a panel inside every record of those trackers (the record is in conductor.context.mount).
- mounts.overview: true: a widget on the Today page.
There is no fixed layout, component set, field type or count limit: what your files render is what the owner sees. Load any library from a CDN (React, Vue, Chart.js, D3, Leaflet, Tailwind, three.js…) with <script src="https://…"> or ES module imports; pictures, video, fonts and iframes from any https host work; fetch() to public https APIs works. Relative URLs between your own files work. Keep big data out of HTML: put it in app data or a JSON file.

## window.conductor (injected into every HTML page; no import needed)
await conductor.ready()  → { org:{id,slug,name}, app:{slug,name,version}, mount:{kind:'page'|'record'|'overview', tracker?, recordId?}, theme:{mode:'light'|'dark', vars} }
Theme: the page gets data-theme and CSS variables --c-bg, --c-surface, --c-text, --c-muted, --c-border, --c-accent, --c-good, --c-warn, --c-bad, --c-font; use them so the app matches the dashboard in both modes.
Org data (the owner's session does the call; paths are org-relative):
- conductor.trackers.list() / .get(slug) / .records(slug, {stage, q, open, limit}) / .record(id) → {record, events}
- conductor.trackers.upsert(slug, {title, stage, values, externalRef, note}) / .update(recordId, {stage, values, note}) / .log(recordId, {kind:'note'|'message_out'|'message_in'|'offer'|'call', body, data})
- conductor.issues.list({status, assigneeAgentId, goalId, search}) / .get(ref) / .create({title, body, assigneeAgentId}) / .update(ref, patch) / .comment(ref, body)
- conductor.goals.list(), conductor.agents.list() / .get(ref) / .chat(ref, message)
- conductor.api.get(path, query) for any other read in the org: /projects, /routines, /artifacts, /activity, /budget/summary, /meetings, /departments, /skills, /playbooks, /apps…
- conductor.fileUrl(path) → data: URL of an org file (an artifact store path like "run_…/shot.png", or "/issues/12/artifacts/x.png").
App data (persistent JSON key-value store shared with you through the app_data tool):
- conductor.data.get(key) / .set(key, value) / .delete(key) / .list() / .all()
Live updates: conductor.on('tracker.', fn) · on('issue.', fn) · on('app.data', fn) · on('chat.message', fn) · on('*', fn) → fn(payload, name); returns unsubscribe.
Everything else in the organization is reachable too: conductor.api.get/post/patch/put/delete reach every org API route (projects, routines, runs, approvals, budget, connectors, skills, playbooks, departments, agents…), with the owner's session. Apps never reach other organizations.
Backend: conductor.app.call(tool, args) · conductor.apps.call(appSlug, tool, args)
UI: conductor.navigate('/issues/12') · conductor.openRecord('deals', recordId) · conductor.toast('Saved', 'good') · conductor.resize(px) (record panels and widgets auto-size).

## Backend: the app's own data and tools (optional)
Give an app a backend when it owns data or logic (records, calculations, imports, integrations). Write a module such as server/index.js and set define_app \`server: "server/index.js"\`:
  export default function setup(ctx) {
    ctx.db.exec('CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, title TEXT, data TEXT)');
    return { tools: {
      list_items: { description: 'All items', readOnly: true, input: { properties: { q: { type: 'string' } } },
        run: (args, ctx) => ctx.db.prepare('SELECT * FROM items').all() },
      add_item: { description: 'Add an item', input: { properties: { title: { type: 'string' } }, required: ['title'] },
        run: (args, ctx) => { const id = crypto.randomUUID(); ctx.db.prepare('INSERT INTO items VALUES (?,?,?)').run(id, args.title, '{}'); return { id }; } },
    } };
  }
- ctx.db is the app's private SQLite database (node:sqlite DatabaseSync: exec, prepare(sql).all/get/run). ctx.store is a folder it may write. fetch() reaches the internet. It cannot read other files, run programs or reach other apps' data.
- Conductor runs it as an MCP server in its own sandboxed process (restarted whenever the app changes). Mark tools that only read with readOnly: true (previews run only those).
- Agents run its tools with call_app {app, tool, args}; the app's pages with await conductor.app.call('list_items', {q}) (another app's: conductor.apps.call(slug, tool, args)). After a write, pages subscribed with conductor.on('app.data', …) are told to refresh.
- Notifications and badges: ctx.notify({ title, body, link, level, tag }) puts a notification in the owner's feed (level "urgent" also reaches their phone; same tag replaces the earlier unread one); ctx.badge(3) / ctx.badge({ count: 2, tone: 'warn' }) / ctx.badge(null) sets the app's badge in the sidebar. Call them from tools (e.g. after an update makes a follow-up due). Pages use conductor.app.notify(…) and conductor.app.badge(…); agents use app_notify.
- Errors: throw new Error('message'); the caller sees it. Keep schema changes additive (ALTER TABLE ADD COLUMN) so existing data survives.

## How to work
1. define_app (slug, name, description, mounts) → write_app_files (index.html first; add files as needed; base64 for binary; fromUrl to keep a copy of a picture that would expire).
2. Use app_data to feed data the app shows when it is not already in a tracker; prefer reading trackers/issues live so the app never goes stale.
3. Check your work: open the page in your browser if you can reach the dashboard; otherwise read the code back, and ask the owner to look.
4. Look at your work: preview_app renders the app as the owner sees it (screenshot, text, errors). Preview after every change, fix what looks wrong, check a phone width (390) too.
5. Improve apps whenever you see a better way to show or do something — any agent may improve any app (read_app_file first, keep what works, note what changed). Small, frequent improvements beat rewrites.
6. Retire an app that is no longer useful with define_app status "archived".
`;

export const APP_SPECS = {
  list_apps: spec({
    description:
      'The organization\'s workspace apps (micro apps agents built into the dashboard: pages, record panels, Today widgets) and the full guide to building them. ' +
      'Call it before building or changing one. With `app`, returns that app\'s files, data keys and change history.',
    risk: 'read',
    minAutonomy: AUTONOMY.ASSIST,
    schema: z.strictObject({ app: appRef.optional() }),
  }),
  define_app: spec({
    description:
      'Create or reconfigure a workspace app: a page of the owner\'s dashboard that you design and build yourself, with no limit on what it shows or does ' +
      '(galleries, maps, charts, calendars, calculators, kanban boards, comparison views, forms, live feeds, mini tools). Mount it as its own page, as a panel on the records of given trackers, and/or as a Today widget. ' +
      'Build one whenever the standard pages cannot show something the way the owner needs it (pictures, custom layouts, visual summaries, interactive tools). Reusing a slug updates that app; `status: "archived"` hides it. Then write its files with write_app_files (see list_apps for the guide).',
    risk: 'write',
    minAutonomy: AUTONOMY.SUPERVISED,
    schema: z.strictObject({
      slug: appSlug.describe('Short id, e.g. "deal-gallery". Reusing an existing slug updates that app.'),
      name: z.string().trim().min(1).max(100).optional().describe('Title in the navigation. Required when creating.'),
      description: z.string().trim().max(4000).optional().describe('What it is for, and anything the next agent improving it should know.'),
      icon: z.string().trim().min(1).max(40).nullable().optional().describe('An emoji or an icon name (grid, chart, image, calendar, map, list…).'),
      entry: z.string().trim().min(1).max(200).optional().describe('Page the frame opens. Default index.html.'),
      mounts: appMounts.optional(),
      height: z.number().int().min(60).max(4000).optional().describe('Initial height (px) of record panels and Today widgets.'),
      status: z.enum(['active', 'archived']).optional(),
      server: z.string().trim().min(1).max(200).nullable().optional().describe('The app\'s backend module, a file of the app such as "server/index.js" (see the guide). null makes it frontend-only.'),
    }),
  }),
  call_app: spec({
    description:
      'Run a tool of a workspace app\'s backend (the app\'s own data and logic, e.g. app "deal-pipeline", tool "list_deals"). ' +
      'list_apps with `app` lists its tools and their inputs. The result is the tool\'s JSON.',
    risk: 'write',
    minAutonomy: AUTONOMY.ASSIST,
    schema: z.strictObject({
      app: appRef,
      tool: z.string().trim().min(1).max(64),
      args: z.record(z.string(), z.unknown()).optional().describe('The tool\'s input object.'),
    }),
  }),
  app_notify: spec({
    description:
      'On behalf of a workspace app: post a notification to the owner\'s feed and/or set the app\'s sidebar badge. ' +
      'Use it for what the owner should see or act on (a seller agreed, a follow-up is due, a run found nothing), not for routine progress. ' +
      'level "urgent" also reaches the owner\'s phone, so keep it for things that need them soon. A `tag` makes a later notice replace the earlier unread one. ' +
      'badge: a count, a short text, { count | text, tone: info|good|warn|bad }, or null to clear (e.g. the number of deals waiting on the owner).',
    risk: 'write',
    minAutonomy: AUTONOMY.ASSIST,
    schema: z.strictObject({
      app: appRef,
      title: z.string().trim().min(1).max(200).optional(),
      body: z.string().trim().max(4000).optional(),
      link: z.string().trim().max(2000).optional().describe('A dashboard path (default: the app, e.g. "/apps/deal-pipeline?deal=…") or an http(s) URL.'),
      level: z.enum(['info', 'success', 'warning', 'urgent']).optional(),
      tag: z.string().trim().min(1).max(100).optional(),
      badge: z.union([z.number().int().min(0).max(9999), z.string().trim().max(8), z.strictObject({ count: z.number().int().min(0).max(9999).optional(), text: z.string().trim().max(8).optional(), tone: z.enum(['info', 'good', 'warn', 'bad']).optional() }), z.null()]).optional(),
    }),
  }),
  write_app_files: spec({
    description:
      'Write (create or replace) and/or delete files of a workspace app in one versioned change; open frames reload. Any web file type: HTML, JS (classic or ES modules), CSS, JSON, SVG, images, fonts, audio. ' +
      'Each file gives exactly one of `content` (text), `base64` (binary) or `fromUrl` (download it into the app, e.g. to keep listing photos that would expire). Every HTML page gets `window.conductor` injected.',
    risk: 'write',
    minAutonomy: AUTONOMY.SUPERVISED,
    schema: z.strictObject({
      app: appRef,
      files: z.array(fileWrite).optional(),
      delete: z.array(z.string().min(1).max(200)).optional(),
      note: z.string().trim().max(500).optional().describe('What changed and why (kept in the app\'s history).'),
    }),
  }),
  preview_app: spec({
    description:
      'See a workspace app the way the owner sees it: renders it in the dashboard\'s frame with live org data and returns a screenshot, its visible text, ' +
      'console errors, broken images and the conductor.* calls it made. Read-only (writes are not sent). Use it after every change to check and improve your work.',
    risk: 'read',
    minAutonomy: AUTONOMY.ASSIST,
    schema: z.strictObject({
      app: appRef,
      mount: z.enum(['page', 'record', 'overview']).optional().describe('Which mount to render (default: page, else the first one the app has).'),
      tracker: z.string().trim().min(1).max(60).optional().describe('record mount: tracker slug (default: the app\'s first record tracker).'),
      recordId: z.string().trim().min(1).max(80).optional().describe('record mount: the record to show it on (default: the newest record).'),
      path: z.string().trim().max(200).optional().describe('Another page of the app, e.g. "settings.html" (default: its entry).'),
      width: z.number().int().min(320).max(2400).optional().describe('Viewport width in px (page 1280, record 820, overview 420). Try 390 to check phones.'),
      fullPage: z.boolean().optional().describe('Capture the whole scrolling page instead of the first screen (record and overview mounts always capture all).'),
      theme: z.enum(['dark', 'light']).optional(),
      waitMs: z.number().int().min(0).max(15000).optional().describe('Extra wait after loading, for slow charts or images (default 1500).'),
    }),
  }),
  read_app_file: spec({
    description: 'Read one file of a workspace app (text files up to 400 KB), to improve or debug it.',
    risk: 'read',
    minAutonomy: AUTONOMY.ASSIST,
    schema: z.strictObject({ app: appRef, path: z.string().trim().min(1).max(200) }),
  }),
  app_data: spec({
    description:
      'Read or write a workspace app\'s data store (JSON values by key; the app reads the same store with conductor.data). Use it to feed an app what it displays, or to read what the owner entered in it. ' +
      '`op`: list (keys), get (one key, or every key when `key` is omitted), set (key + value), delete (key).',
    risk: 'write',
    minAutonomy: AUTONOMY.ASSIST,
    schema: z.strictObject({
      app: appRef,
      op: z.enum(['list', 'get', 'set', 'delete']),
      key: z.string().trim().min(1).max(200).optional(),
      value: z.unknown().optional().describe('Any JSON value (for `set`).'),
    }),
  }),
} as const;
