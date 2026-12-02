import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { api, errorText, ConductorApiError } from '../lib/api.js';
import type { AppManifest } from '../lib/api.js';
import { BridgeError, bridgeFilePath, bridgePath, bridgeQuery, bridgeRoute } from '../lib/app-bridge.js';
import { live } from '../lib/live.js';
import { useOrg } from '../lib/org.js';
import { useQuery } from '../lib/query.js';
import { k } from '../lib/org.js';
import { toast } from '../lib/toast.js';
import { ErrorNote, Loading } from './ui.js';

export type AppMount = { kind: 'page' } | { kind: 'record'; tracker: string; recordId: string } | { kind: 'overview' };

const FILE_LIMIT = 15 * 1024 * 1024;
const THEME_VARS: Record<string, string> = {
  '--c-bg': '--bg', '--c-surface': '--surface', '--c-raised': '--raised', '--c-text': '--ink', '--c-text-2': '--ink-2', '--c-muted': '--ink-3',
  '--c-border': '--line', '--c-accent': '--accent', '--c-good': '--go', '--c-warn': '--warn', '--c-bad': '--stop', '--c-info': '--info', '--c-font': '--font-ui',
};

function theme() {
  const css = getComputedStyle(document.documentElement);
  const set = document.documentElement.dataset.theme;
  const mode = set === 'light' || set === 'dark' ? set : window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  return { mode, vars: Object.fromEntries(Object.entries(THEME_VARS).map(([to, from]) => [to, css.getPropertyValue(from).trim()])) };
}

async function dataUrl(path: string): Promise<string> {
  const res = await fetch(`/api/v1${path}${path.includes('?') ? '&' : '?'}inline=1`, { credentials: 'same-origin' });
  if (!res.ok) throw new BridgeError(`could not load ${path} (HTTP ${res.status})`, res.status === 404 ? 'not_found' : 'unavailable');
  const blob = await res.blob();
  if (blob.size > FILE_LIMIT) throw new BridgeError('file is larger than 15 MB', 'validation');
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new BridgeError('could not read the file', 'unavailable'));
    r.readAsDataURL(blob);
  });
}

/**
 * One frame of a workspace app, with the bridge that serves its
 * `window.conductor` calls. The frame is sandboxed without same-origin access;
 * every request is confined to this organization here and then performed with
 * the owner's session; only this org's events it subscribed to are forwarded.
 */
export function AppFrame({ app, mount, className = '' }: { app: AppManifest; mount: AppMount; className?: string }) {
  const { org, base } = useOrg();
  const nav = useNavigate();
  const ref = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState<number>(app.height ?? (mount.kind === 'page' ? 0 : 320));
  // One capability URL per app version: refetching on every cache refresh would reload the app and lose its state.
  const [frame, setFrame] = useState<{ url: string; error?: undefined } | { url?: undefined; error: unknown } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true;
    setFrame(null);
    api.appFrame(org.id, app.slug).then((f) => { if (live) setFrame({ url: f.url }); }, (error: unknown) => { if (live) setFrame({ error }); });
    return () => { live = false; };
  }, [org.id, app.slug, app.version, attempt]);
  const mountKey = JSON.stringify(mount);
  // The page's query string (e.g. ?deal=… from a notification link), for page mounts.
  // Kept in a ref so a new query re-sends the context without resetting the bridge (and the frame's subscriptions).
  const search = useLocation().search;
  const queryRef = useRef<Record<string, string>>({});
  queryRef.current = mount.kind === 'page' ? Object.fromEntries(new URLSearchParams(search)) : {};
  const context = useMemo(() => ({
    org: { id: org.id, slug: org.slug, name: org.name },
    app: { slug: app.slug, name: app.name, version: app.version },
    mount, base,
  }), [org.id, org.slug, org.name, app.slug, app.name, app.version, mountKey, base]);
  useEffect(() => {
    ref.current?.contentWindow?.postMessage({ __conductor: 1, type: 'context', context: { ...context, query: queryRef.current, theme: theme() } }, '*');
  }, [search]);

  useEffect(() => {
    const win = () => ref.current?.contentWindow ?? null;
    const subs = new Set<string>();
    const send = (msg: Record<string, unknown>) => win()?.postMessage({ __conductor: 1, ...msg }, '*');
    const sendContext = () => send({ type: 'context', context: { ...context, query: queryRef.current, theme: theme() } });
    const orgPath = (p: string) => `/api/v1/orgs/${encodeURIComponent(org.id)}${p}`;

    const handle = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
      switch (method) {
        case 'context': return { ...context, theme: theme() };
        case 'api': {
          const m = String(params.method ?? 'GET').toUpperCase();
          const path = bridgePath(m, params.path);
          const q = bridgeQuery(params.query);
          const out = await api.request(m, orgPath(path), { ...(q ? { query: q } : {}), ...(m !== 'GET' && m !== 'DELETE' ? { body: params.body ?? {} } : {}) });
          return out;
        }
        case 'data': {
          const key = params.key === undefined ? undefined : String(params.key);
          switch (params.op) {
            case 'all': return api.appData(org.id, app.slug);
            case 'list': return Object.keys(await api.appData(org.id, app.slug));
            case 'get': return (await api.appData(org.id, app.slug))[key ?? ''] ?? null;
            case 'set': if (!key) throw new BridgeError('set needs a key', 'validation'); await api.setAppData(org.id, app.slug, key, params.value ?? null); return true;
            case 'delete': if (!key) throw new BridgeError('delete needs a key', 'validation'); return (await api.deleteAppData(org.id, app.slug, key)).ok;
            default: throw new BridgeError('unknown data op', 'validation');
          }
        }
        case 'appcall': {
          const target = params.app === undefined ? app.slug : String(params.app);
          if (!/^[a-z][a-z0-9-]{0,59}$/.test(target)) throw new BridgeError('invalid app slug', 'validation');
          const args = params.args && typeof params.args === 'object' && !Array.isArray(params.args) ? params.args as Record<string, unknown> : {};
          return api.callApp(org.id, target, String(params.tool ?? ''), args);
        }
        case 'notify': return api.notifyFromApp(org.id, app.slug, params);
        case 'badge': return api.setAppBadge(org.id, app.slug, params.badge ?? null);
        case 'file': return dataUrl(`/orgs/${encodeURIComponent(org.id)}${bridgeFilePath(params.path)}`);
        case 'subscribe': subs.add(String(params.prefix ?? '*')); return true;
        case 'navigate': nav(`${base}${bridgeRoute(params.path)}`); return true;
        case 'toast': {
          const tone = params.tone === 'bad' || params.tone === 'error' ? 'error' : params.tone === 'good' || params.tone === 'ok' ? 'ok' : 'info';
          toast(`${app.name}: ${String(params.message ?? '').slice(0, 300)}`, tone);
          return true;
        }
        case 'resize': {
          const h = Number(params.height);
          if (mount.kind !== 'page' && Number.isFinite(h)) setHeight(Math.max(40, Math.min(4000, Math.round(h))));
          return true;
        }
        case 'log': console.warn(`[app ${app.slug}]`, params.message); return true;
        default: throw new BridgeError(`unknown method ${method}`, 'validation');
      }
    };

    const onMessage = (e: MessageEvent) => {
      if (!ref.current || e.source !== ref.current.contentWindow) return;
      const m = e.data as { __conductor?: number; type?: string; id?: number; method?: string; params?: Record<string, unknown> } | null;
      if (!m || m.__conductor !== 1) return;
      if (m.type === 'hello') return sendContext();
      if (m.type !== 'call' || typeof m.method !== 'string') return;
      const id = typeof m.id === 'number' ? m.id : 0;
      handle(m.method, m.params ?? {}).then(
        (value) => { if (id) send({ type: 'result', id, ok: true, value: value ?? null }); },
        (err: unknown) => {
          if (!id) return;
          const code = err instanceof BridgeError ? err.code : err instanceof ConductorApiError ? err.code : 'error';
          send({ type: 'result', id, ok: false, error: err instanceof BridgeError ? err.message : errorText(err), code });
        },
      );
    };
    window.addEventListener('message', onMessage);
    const offLive = live.on((msg) => {
      if (!subs.size) return;
      const p = msg.payload as { orgId?: string | null };
      if (typeof p.orgId === 'string' && p.orgId !== org.id) return;
      if (![...subs].some((s) => s === '*' || msg.name.startsWith(s))) return;
      send({ type: 'event', name: msg.name, payload: msg.payload });
    });
    const themeWatch = new MutationObserver(sendContext);
    themeWatch.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => {
      window.removeEventListener('message', onMessage);
      offLive();
      themeWatch.disconnect();
    };
  }, [context, app.slug, app.name, org.id, base, nav, mount.kind]);

  if (frame?.error) return <ErrorNote error={frame.error} retry={() => setAttempt((n) => n + 1)} />;
  if (!frame?.url) return <div className="app-frame-loading"><Loading lines={3} label={`Opening ${app.name}`} /></div>;
  return (
    <iframe
      ref={ref}
      key={`${frame.url}|${mountKey}`}
      className={`app-frame app-frame-${mount.kind} ${className}`.trim()}
      style={mount.kind === 'page' ? undefined : { height }}
      title={app.name}
      src={frame.url}
      sandbox="allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads"
      allow="fullscreen; clipboard-write; geolocation; camera; microphone"
      referrerPolicy="no-referrer"
    />
  );
}

/** Live list of the org's active workspace apps. */
export const useApps = (orgId: string) => useQuery(k(orgId, 'apps'), () => api.listApps(orgId), { orgId, events: ['app.changed', 'app.badge'] });
