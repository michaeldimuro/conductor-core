import type { FastifyInstance } from 'fastify';
import type { Browser } from 'playwright';
import { ConductorError, errorMessage } from '../shared/errors.js';
import type { AppPreview, AppPreviewOptions, AppPreviewer, WorkspaceAppService } from '../work/apps.js';
import type { FrameTokens } from './app-frame.js';
import { API_PREFIX } from './types.js';

/**
 * Lets an agent see the workspace app it builds, the way the owner sees it.
 * A headless browser inside the daemon loads a small host page at the
 * daemon's own origin (so the frame's `frame-ancestors 'self'` holds), which
 * frames the app's real capability URL and answers its `window.conductor`
 * calls. The bridge reads the app's own organization only and is read-only:
 * a preview never writes data, sends messages or changes anything.
 */

const HOST_PATH = '/__conductor/app-preview';
const SANDBOX = 'allow-scripts allow-forms allow-popups allow-modals';
const DARK = {
  '--c-bg': 'oklch(19% 0 0)', '--c-surface': 'oklch(21.5% 0 0)', '--c-raised': 'oklch(24% 0 0)', '--c-text': 'oklch(96% 0 0)', '--c-text-2': 'oklch(77% 0 0)',
  '--c-muted': 'oklch(64% 0 0)', '--c-border': 'oklch(29% 0 0)', '--c-accent': 'oklch(96% 0 0)', '--c-good': 'oklch(79% 0.14 162)', '--c-warn': 'oklch(83% 0.12 78)',
  '--c-bad': 'oklch(71% 0.155 8)', '--c-info': 'oklch(79% 0.095 236)', '--c-font': 'Inter, ui-sans-serif, system-ui, sans-serif',
};
const LIGHT = {
  ...DARK,
  '--c-bg': 'oklch(100% 0 0)', '--c-surface': 'oklch(100% 0 0)', '--c-raised': 'oklch(100% 0 0)', '--c-text': 'oklch(20% 0 0)', '--c-text-2': 'oklch(38% 0 0)',
  '--c-muted': 'oklch(50% 0 0)', '--c-border': 'oklch(90% 0 0)', '--c-accent': 'oklch(20% 0 0)',
};
const WIDTH = { page: 1280, record: 820, overview: 420 } as const;
const IDLE_CLOSE_MS = 120_000;

/** Org-relative API path, confined to the org (same rules as the dashboard bridge). */
export function previewPath(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.length > 2000 || /[?#\\]/.test(raw)) throw new Error('path must be an org-relative string starting with "/" (query parameters go separately)');
  const segs = raw.split('/').slice(1);
  if (segs.at(-1) === '') segs.pop();
  if (segs.some((s) => s === '' || s === '.' || s === '..' || /%2f|%5c|%2e/i.test(s))) throw new Error('invalid path: apps stay inside their own organization');
  return segs.length ? `/${segs.join('/')}` : '';
}

const hostHtml = (frameUrl: string, context: unknown, mount: string, bg: string, height: number): string => `<!doctype html><html><head><meta charset="utf-8">
<style>html,body{margin:0;background:${bg}}iframe{border:0;width:100%;display:block;height:${mount === 'page' ? '100vh' : `${height}px`}}</style></head>
<body><iframe id="f" sandbox="${SANDBOX}" src="${frameUrl.replace(/"/g, '&quot;')}"></iframe><script>
const f = document.getElementById('f'), CTX = ${JSON.stringify(context).replace(/</g, '\\u003c')}, PAGE = ${JSON.stringify(mount === 'page')};
const send = (m) => f.contentWindow && f.contentWindow.postMessage(Object.assign({ __conductor: 1 }, m), '*');
addEventListener('message', async (e) => {
  if (e.source !== f.contentWindow) return;
  const m = e.data; if (!m || m.__conductor !== 1) return;
  if (m.type === 'hello') return send({ type: 'context', context: CTX });
  if (m.type !== 'call' || typeof m.method !== 'string') return;
  if (m.method === 'resize' && !PAGE) { const h = Number(m.params && m.params.height); if (h > 0) f.style.height = Math.min(8000, Math.round(h)) + 'px'; }
  try {
    const v = m.method === 'context' ? CTX : await window.__conductorPreview(m.method, m.params || {});
    if (m.id) send({ type: 'result', id: m.id, ok: true, value: v === undefined ? null : v });
  } catch (err) {
    if (m.id) send({ type: 'result', id: m.id, ok: false, error: String((err && err.message) || err).replace(/^Error: /, ''), code: 'preview' });
  }
});
</script></body></html>`;

interface FrameInfo { title: string; text: string; height: number; images: { total: number; broken: string[] } }

export interface PreviewerDeps {
  app: FastifyInstance;
  apps: WorkspaceAppService;
  tokens: FrameTokens;
  /** The daemon's loopback origin (e.g. http://127.0.0.1:7420), or null before it listens. */
  origin: () => string | null;
  /** A bearer token the bridge's reads run with (owner-level; the bridge only ever uses it for GETs of the app's org). */
  bearer: () => string;
  org: (orgId: string) => { id: string; slug: string; name: string };
  launch?: () => Promise<Browser>;
}

export interface Previewer {
  preview: AppPreviewer;
  close(): Promise<void>;
}

export function createAppPreviewer(d: PreviewerDeps): Previewer {
  let browser: Promise<Browser> | null = null;
  let idle: NodeJS.Timeout | null = null;
  let active = 0;
  const launch = d.launch ?? (async () => (await import('playwright')).chromium.launch({ headless: true }));

  const getBrowser = (): Promise<Browser> => {
    if (idle) { clearTimeout(idle); idle = null; }
    browser ??= launch().catch((err: unknown) => {
      browser = null;
      throw new ConductorError('unavailable', `could not start the preview browser: ${errorMessage(err)}`);
    });
    return browser;
  };
  const scheduleClose = () => {
    if (active || idle) return;
    idle = setTimeout(() => { idle = null; void closeBrowser(); }, IDLE_CLOSE_MS);
    idle.unref?.();
  };
  const closeBrowser = async () => {
    const b = browser; browser = null;
    if (b) await (await b.catch(() => null))?.close().catch(() => {});
  };

  const get = async (url: string, query?: Record<string, string>) => {
    const res = await d.app.inject({ method: 'GET', url, query, headers: { authorization: `Bearer ${d.bearer()}` } });
    return res;
  };

  const preview: AppPreviewer = async (orgId, slug, opts: AppPreviewOptions = {}): Promise<AppPreview> => {
    const origin = d.origin();
    if (!origin) throw new ConductorError('unavailable', 'previews need the daemon\'s API server to be listening');
    const app = d.apps.get(orgId, slug);
    const mountKind = opts.mount ?? (app.mounts.page ? 'page' : app.mounts.overview ? 'overview' : app.mounts.record.length ? 'record' : 'page');
    let mount: Record<string, unknown> = { kind: mountKind };
    if (mountKind === 'record') {
      const tracker = opts.tracker ?? app.mounts.record[0];
      if (!tracker) throw new ConductorError('validation', 'a record preview needs `tracker` (the app has no record mount)');
      let recordId = opts.recordId;
      if (!recordId) {
        const res = await get(`${API_PREFIX}/orgs/${encodeURIComponent(orgId)}/trackers/${encodeURIComponent(tracker)}/records`, { limit: '1' });
        const body = res.json() as { records?: { id: string }[] } | { id: string }[];
        const list = Array.isArray(body) ? body : (body.records ?? []);
        recordId = list[0]?.id;
        if (!recordId) throw new ConductorError('validation', `tracker "${tracker}" has no records to preview the panel on; pass \`recordId\``);
      }
      mount = { kind: 'record', tracker, recordId };
    }
    const mode = opts.theme ?? 'dark';
    const vars = mode === 'light' ? LIGHT : DARK;
    const org = d.org(orgId);
    const context = { org, app: { slug: app.slug, name: app.name, version: app.version }, mount, base: `/o/${org.slug}`, theme: { mode, vars } };
    const { token } = d.tokens.mint(orgId, app.slug, 10 * 60_000);
    const sub = (opts.path ?? '').replace(/^\/+/, '');
    if (sub.split('/').some((s) => s === '..')) throw new ConductorError('validation', 'path stays inside the app');
    const frameUrl = `${origin}${API_PREFIX}/app-frames/${token}/${sub}`;

    const calls: AppPreview['calls'] = [];
    const errors: string[] = [];
    const notes: string[] = [];
    const handle = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
      switch (method) {
        case 'api': {
          const m = String(params.method ?? 'GET').toUpperCase();
          const path = previewPath(params.path);
          if (m !== 'GET') {
            calls.push({ call: `${m} ${path}`, ok: false, note: 'not sent: previews are read-only' });
            throw new Error(`${m} ${path} was not sent: previews are read-only (it works in the dashboard)`);
          }
          const q = params.query && typeof params.query === 'object'
            ? Object.fromEntries(Object.entries(params.query as Record<string, unknown>).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, Array.isArray(v) ? v.join(',') : String(v)]))
            : undefined;
          const res = await get(`${API_PREFIX}/orgs/${encodeURIComponent(orgId)}${path}`, q);
          const ok = res.statusCode < 400;
          calls.push({ call: `GET ${path}`, ok, ...(ok ? {} : { note: `HTTP ${res.statusCode}` }) });
          if (!ok) {
            let msg = `HTTP ${res.statusCode}`;
            try { msg = (res.json() as { error?: { message?: string } }).error?.message ?? msg; } catch { /* not JSON */ }
            throw new Error(msg);
          }
          return res.body ? res.json() : null;
        }
        case 'data': {
          const key = params.key === undefined ? undefined : String(params.key);
          switch (params.op) {
            case 'all': return d.apps.dataAll(orgId, app.slug);
            case 'list': return Object.keys(d.apps.dataAll(orgId, app.slug));
            case 'get': return d.apps.dataGet(orgId, app.slug, key ?? '') ?? null;
            default:
              calls.push({ call: `data.${String(params.op)} ${key ?? ''}`.trim(), ok: false, note: 'not saved: previews are read-only' });
              throw new Error('previews are read-only: data was not changed');
          }
        }
        case 'file': {
          const raw = String(params.path ?? '');
          const path = previewPath(raw.startsWith('/') ? raw.split('?')[0] : `/artifacts/files/${raw.split('?')[0]}`);
          const res = await get(`${API_PREFIX}/orgs/${encodeURIComponent(orgId)}${path}`, { inline: '1' });
          calls.push({ call: `file ${path}`, ok: res.statusCode < 400 });
          if (res.statusCode >= 400) throw new Error(`could not load ${path} (HTTP ${res.statusCode})`);
          return `data:${String(res.headers['content-type'] ?? 'application/octet-stream').split(';')[0]};base64,${res.rawPayload.toString('base64')}`;
        }
        case 'appcall': {
          const target = params.app === undefined ? app.slug : String(params.app);
          const tool = String(params.tool ?? '');
          const args = params.args && typeof params.args === 'object' && !Array.isArray(params.args) ? params.args as Record<string, unknown> : {};
          try {
            const v = await d.apps.callTool(orgId, target, tool, args, { readOnlyOnly: true });
            calls.push({ call: `${target}.${tool}`, ok: true });
            return v;
          } catch (e) {
            calls.push({ call: `${target}.${tool}`, ok: false, note: errorMessage(e).slice(0, 300) });
            throw e;
          }
        }
        case 'navigate': notes.push(`navigate → ${String(params.path)}`); return true;
        case 'toast': notes.push(`toast: ${String(params.message ?? '').slice(0, 200)}`); return true;
        case 'log': errors.push(`app error: ${String(params.message ?? '').slice(0, 300)}`); return true;
        case 'notify': notes.push(`notify (not sent in preview): ${String(params.title ?? '').slice(0, 200)}`); return true;
        case 'badge': notes.push(`badge (not set in preview): ${JSON.stringify(params.badge ?? null).slice(0, 60)}`); return true;
        case 'subscribe': case 'resize': return true;
        default: throw new Error(`unknown method ${method}`);
      }
    };

    active++;
    const b = await getBrowser().catch((e: unknown) => { active--; scheduleClose(); throw e; });
    const width = Math.max(320, Math.min(2400, opts.width ?? WIDTH[mountKind as keyof typeof WIDTH] ?? 1280));
    const ctx = await b.newContext({ viewport: { width, height: mountKind === 'page' ? 900 : 600 }, colorScheme: mode, deviceScaleFactor: 1 });
    try {
      const page = await ctx.newPage();
      page.on('pageerror', (e) => errors.push(`uncaught: ${e.message.slice(0, 300)}`));
      page.on('console', (m) => { if (m.type() === 'error') errors.push(`console: ${m.text().slice(0, 300)}`); });
      page.on('requestfailed', (r) => { if (!r.url().startsWith('data:')) errors.push(`request failed: ${r.url().slice(0, 160)} (${r.failure()?.errorText ?? 'error'})`); });
      await page.exposeBinding('__conductorPreview', (_src, method: string, params: Record<string, unknown>) => handle(method, params));
      const hostUrl = `${origin}${HOST_PATH}`;
      await page.route(hostUrl, (route) => route.fulfill({ contentType: 'text/html', body: hostHtml(frameUrl, context, mountKind, vars['--c-bg'], 120) }));
      await page.goto(hostUrl, { waitUntil: 'load', timeout: 30_000 });
      await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => notes.push('the page was still loading after 15s'));
      await page.waitForTimeout(Math.max(0, Math.min(15_000, opts.waitMs ?? 1500)));
      const frame = page.frames().find((f) => f.url().includes('/app-frames/'));
      const info = frame
        ? await frame.evaluate<FrameInfo>(`(() => ({
          title: document.title,
          text: ((document.body && document.body.innerText) || '').replace(/\\n{3,}/g, '\\n\\n').slice(0, 4000),
          height: Math.ceil(Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0)),
          images: { total: document.images.length, broken: Array.from(document.images).filter((i) => i.complete && i.naturalWidth === 0).map((i) => i.currentSrc || i.src).slice(0, 10) },
        }))()`).catch((e: unknown) => ({ title: '', text: '', height: 0, images: { total: 0, broken: [] as string[] }, error: errorMessage(e) }))
        : { title: '', text: '', height: 0, images: { total: 0, broken: [] as string[] } };
      if (!frame) errors.push('the app frame did not load');
      const full = opts.fullPage ?? mountKind !== 'page';
      if (full && info.height > 0) {
        await page.evaluate(`document.getElementById('f').style.height = '${Math.min(8000, info.height)}px'`);
        await page.waitForTimeout(300);
      }
      const png = await page.screenshot({ type: 'jpeg', quality: 72, fullPage: full });
      return { image: png, mimeType: 'image/jpeg', mount, width, title: info.title, text: info.text, contentHeight: info.height, images: info.images, errors: [...new Set(errors)].slice(0, 30), calls: calls.slice(0, 60), notes };
    } finally {
      await ctx.close().catch(() => {});
      active--;
      scheduleClose();
    }
  };

  return {
    preview,
    async close() {
      if (idle) { clearTimeout(idle); idle = null; }
      await closeBrowser();
    },
  };
}
