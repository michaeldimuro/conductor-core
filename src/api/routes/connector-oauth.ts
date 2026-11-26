import { randomBytes } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Services } from '../../daemon/container.js';
import { OWNER } from '../../contracts/types.js';
import { errorMessage } from '../../shared/errors.js';
import { orgOf, param, query } from '../http.js';
import { API_PREFIX, type Ok } from '../types.js';

/** Where vendors send the browser back. Public: the redirect carries no Conductor session, only the one-time `state`. */
export const OAUTH_CALLBACK_PATH = '/connectors/oauth/callback';

const callbackQ = z.object({
  state: z.string().min(1).max(200).optional(),
  code: z.string().min(1).max(4096).optional(),
  error: z.string().max(200).optional(),
  error_description: z.string().max(1000).optional(),
});

const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Channel the console listens on. The opener link is gone by now (COOP), but same-origin tabs share this. */
export const OAUTH_CHANNEL = 'conductor-oauth';

/** A tiny page for the sign-in window: tells the console the outcome, then closes itself. */
function resultPage(ok: boolean, message: string, nonce: string): string {
  const payload = JSON.stringify({ type: 'conductor-oauth', ok, message }).replace(/</g, '\\u003c');
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${ok ? 'Signed in' : 'Sign-in failed'}</title>`
    + '<style>body{font:15px system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#0b0a1a;color:#eef3fb}main{max-width:420px;padding:24px;text-align:center}'
    + '@media (prefers-color-scheme:light){body{background:#fff;color:#120e2e}}</style></head>'
    + `<body><main><h1>${ok ? 'Signed in' : 'Sign-in failed'}</h1><p>${escape(message)}</p><p>You can close this window.</p></main>`
    + `<script nonce="${nonce}">try{new BroadcastChannel(${JSON.stringify(OAUTH_CHANNEL)}).postMessage(${payload})}catch(e){}${ok ? 'setTimeout(function(){window.close()},1200)' : ''}</script></body></html>`;
}

export function connectorOAuthRoutes(app: FastifyInstance, s: Services): void {
  const { connectors } = s;
  const oid = (req: FastifyRequest): string => orgOf(s, req).id;

  app.post('/orgs/:orgId/connectors/:connectorId/oauth/start', async (req) => {
    // The browser that started sign-in is the one the vendor returns to, so the redirect uses its origin.
    const redirectUri = `${req.protocol}://${req.host}${API_PREFIX}${OAUTH_CALLBACK_PATH}`;
    return connectors.oauthStart(oid(req), param(req, 'connectorId'), redirectUri, OWNER);
  });
  app.get('/orgs/:orgId/connectors/:connectorId/oauth', async (req) => connectors.oauthStatus(oid(req), param(req, 'connectorId')));
  app.delete('/orgs/:orgId/connectors/:connectorId/oauth', async (req): Promise<Ok> => {
    await connectors.oauthSignOut(oid(req), param(req, 'connectorId'), OWNER);
    return { ok: true };
  });

  app.get(OAUTH_CALLBACK_PATH, { config: { auth: 'public' } }, async (req, reply) => {
    // Only this response's own script may run: the console's CSP otherwise forbids inline scripts.
    const nonce = randomBytes(16).toString('base64');
    reply.header('content-type', 'text/html; charset=utf-8').header('cache-control', 'no-store')
      .header('content-security-policy', `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
    const q = query(req, callbackQ);
    if (q.error) return resultPage(false, q.error_description ?? `The vendor declined: ${q.error}.`, nonce);
    if (!q.state || !q.code) return resultPage(false, 'The sign-in response was incomplete. Start again from Connectors.', nonce);
    try {
      const done = await connectors.oauthFinish(q.state, q.code);
      return resultPage(true, `${done.name} is connected. Agents you grant it to can use it now.`, nonce);
    } catch (e) {
      return resultPage(false, errorMessage(e), nonce);
    }
  });
}
