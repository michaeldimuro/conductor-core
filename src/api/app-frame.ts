import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { extname } from 'node:path';
import type { FastifyRequest } from 'fastify';
import { APP_SDK_JS } from './app-sdk.js';

/**
 * Serving workspace apps. A frame is opened with a short-lived capability
 * token minted for the signed-in owner (`POST /orgs/:org/apps/:app/frame`);
 * every file of the app is then served under `/api/v1/app-frames/<token>/…`,
 * so relative URLs inside the app just work without cookies. The frame runs
 * as an opaque sandboxed origin: it cannot read the session, the API or the
 * console. It reaches Conductor only through the dashboard's postMessage
 * bridge (`window.conductor`), which checks every call.
 */

export const FRAME_TTL_MS = 12 * 60 * 60 * 1000;

export interface FrameClaims { orgId: string; app: string; exp: number }

export class FrameTokens {
  private readonly key = randomBytes(32);

  constructor(private readonly now: () => number = Date.now) {}

  mint(orgId: string, app: string, ttlMs = FRAME_TTL_MS): { token: string; expiresAt: number } {
    const exp = this.now() + ttlMs;
    const body = Buffer.from(JSON.stringify({ o: orgId, a: app, e: exp })).toString('base64url');
    return { token: `${body}.${this.sign(body)}`, expiresAt: exp };
  }

  verify(token: string): FrameClaims | null {
    const [body, sig, extra] = token.split('.');
    if (!body || !sig || extra !== undefined) return null;
    const want = Buffer.from(this.sign(body));
    const got = Buffer.from(sig);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
    try {
      const c = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as { o?: unknown; a?: unknown; e?: unknown };
      if (typeof c.o !== 'string' || typeof c.a !== 'string' || typeof c.e !== 'number' || c.e < this.now()) return null;
      return { orgId: c.o, app: c.a, exp: c.e };
    } catch {
      return null;
    }
  }

  private sign(body: string): string {
    return createHmac('sha256', this.key).update(body).digest('base64url');
  }
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8', '.tsv': 'text/tab-separated-values; charset=utf-8', '.xml': 'application/xml', '.yaml': 'application/yaml', '.yml': 'application/yaml',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.avif': 'image/avif', '.ico': 'image/x-icon', '.bmp': 'image/bmp',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.pdf': 'application/pdf', '.wasm': 'application/wasm', '.zip': 'application/zip',
};

export const appContentType = (path: string): string => MIME[extname(path).toLowerCase()] ?? 'application/octet-stream';

/** The origin the browser sees (behind Tailscale Serve or a tunnel the request arrives as plain http). */
function originsOf(req: FastifyRequest): string[] {
  const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '').split(',')[0]!.trim();
  if (!host || !/^[A-Za-z0-9.:[\]-]+$/.test(host)) return [];
  return [`http://${host}`, `https://${host}`];
}

/**
 * The policy of a frame document: sandboxed (no same-origin, so no cookies,
 * storage or API of the console), free to load scripts, styles, pictures,
 * fonts, media and data from anywhere on the web, to embed other pages and to
 * call public APIs. Only the console may frame it.
 */
export function framePolicy(req: FastifyRequest): string {
  const self = ["'self'", ...originsOf(req)].join(' ');
  return [
    'sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads',
    `default-src ${self} https: data: blob:`,
    `script-src ${self} 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' https: data: blob:`,
    `style-src ${self} 'unsafe-inline' https: data:`,
    `img-src ${self} data: blob: https: http:`,
    `font-src ${self} data: https:`,
    `media-src ${self} data: blob: https:`,
    `connect-src ${self} https: wss: data: blob:`,
    'frame-src https: data: blob:',
    `worker-src ${self} blob: data:`,
    'form-action https:',
    `base-uri ${self}`,
    "frame-ancestors 'self'",
  ].join('; ');
}

const SDK_TAG = `<script data-conductor-sdk>${APP_SDK_JS}</script>`;

/** Put the SDK first in the document, so `window.conductor` exists before the app's own scripts run. */
export function injectSdk(html: string): string {
  const head = /<head(\s[^>]*)?>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + SDK_TAG + html.slice(head.index + head[0].length);
  const root = /<html(\s[^>]*)?>/i.exec(html);
  if (root) return html.slice(0, root.index + root[0].length) + SDK_TAG + html.slice(root.index + root[0].length);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  if (doctype) return doctype[0] + SDK_TAG + html.slice(doctype[0].length);
  return SDK_TAG + html;
}

export { APP_SDK_JS };
