/**
 * What a workspace app frame may ask the dashboard to do on the owner's
 * behalf: anything in its own organization, and nothing outside it. Every
 * path is org-relative and the dashboard prefixes it with the app's org, so
 * an app can call any route of that org (read, write, run, approve…) but can
 * never reach another organization or the install-wide routes.
 */

export type BridgeMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
const METHODS: ReadonlySet<string> = new Set(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']);

export class BridgeError extends Error {
  constructor(message: string, readonly code = 'forbidden') {
    super(message);
  }
}

/**
 * Check an org-relative path (`/trackers/deals/records`) and return it
 * normalised. Traversal and encoded separators are refused, so the path can
 * never climb out of `/orgs/<this org>/`.
 */
export function bridgePath(method: string, raw: unknown): string {
  if (!METHODS.has(method.toUpperCase())) throw new BridgeError(`unsupported method ${method}`, 'validation');
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.length > 2000) throw new BridgeError('path must be an org-relative string starting with "/"', 'validation');
  if (/[?#\\]/.test(raw)) throw new BridgeError('pass query parameters separately, not in the path', 'validation');
  const segs = raw.split('/').slice(1);
  if (segs.at(-1) === '') segs.pop();
  if (segs.some((s) => s === '' || s === '.' || s === '..' || /%2f|%5c|%2e/i.test(s))) throw new BridgeError('invalid path: apps stay inside their own organization', 'validation');
  return segs.length ? `/${segs.join('/')}` : '';
}

/** A file an app may show: an artifact-store path, or any org-relative file URL. Returns the org-relative API path. */
export function bridgeFilePath(raw: unknown): string {
  if (typeof raw !== 'string' || !raw || raw.length > 2000) throw new BridgeError('give a file path', 'validation');
  const rel = raw.startsWith('/') ? raw : `/artifacts/files/${raw}`;
  const path = bridgePath('GET', rel.split('?')[0]);
  if (!path) throw new BridgeError('give a file path', 'validation');
  return path;
}

/** Query values the API accepts (strings), from whatever the app passed. */
export function bridgeQuery(q: unknown): Record<string, string> | undefined {
  if (q === null || q === undefined) return undefined;
  if (typeof q !== 'object' || Array.isArray(q)) throw new BridgeError('query must be an object', 'validation');
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(q as Record<string, unknown>)) {
    if (v === undefined || v === null) continue;
    out[k] = Array.isArray(v) ? v.map(String).join(',') : String(v);
  }
  return out;
}

/** In-dashboard navigation target: an org-relative route. */
export function bridgeRoute(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//') || raw.length > 2000 || /[\\\s]/.test(raw)) throw new BridgeError('navigate to an org-relative path like "/issues/12"', 'validation');
  if (raw.split(/[/?#]/).some((s) => s === '..')) throw new BridgeError('navigate within this organization', 'validation');
  return raw;
}
