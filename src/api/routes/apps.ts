import { readFileSync, statSync, createReadStream } from 'node:fs';
import { extname } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Services } from '../../daemon/container.js';
import { OWNER } from '../../contracts/types.js';
import { ConductorError } from '../../shared/errors.js';
import { appDefinition, appPatch, fileWrite } from '../../work/app-schemas.js';
import { noticeInput } from '../../work/notifications.js';
import type { WorkspaceAppService } from '../../work/apps.js';
import { APP_SDK_JS, FrameTokens, appContentType, framePolicy, injectSdk } from '../app-frame.js';
import { body, errorBody, orgOf, param, query } from '../http.js';
import { API_PREFIX, type AppDetail, type AppFrameResponse, type Ok } from '../types.js';

const listQ = z.strictObject({ archived: z.enum(['true', 'false']).optional() });
const filesBody = z.strictObject({
  files: z.array(fileWrite).optional(),
  delete: z.array(z.string().min(1).max(200)).optional(),
  note: z.string().trim().max(500).optional(),
});
const dataBody = z.strictObject({ value: z.unknown() });
const badgeBody = z.strictObject({ badge: z.unknown() });
const renameBody = z.strictObject({ slug: z.string().trim().min(1).max(60) });
const noticesQ = z.strictObject({ unread: z.enum(['true', 'false']).optional(), limit: z.coerce.number().int().min(1).max(500).optional(), before: z.coerce.number().int().optional() });
const readBody = z.strictObject({ ids: z.array(z.string().min(1).max(64)).max(500).optional() });
const callBody = z.strictObject({ tool: z.string().trim().min(1).max(64), args: z.record(z.string(), z.unknown()).optional() });

/** Workspace apps: the micro apps an org's agents build into the dashboard, and the frames that run them. */
export function appRoutes(app: FastifyInstance, s: Services, tokens = new FrameTokens(() => s.kernel.clock.now())): void {
  const svc = (): WorkspaceAppService => {
    if (!s.apps) throw new ConductorError('unavailable', 'workspace apps are not available in this daemon');
    return s.apps;
  };
  const oid = (req: FastifyRequest): string => orgOf(s, req).id;
  const slugOf = (req: FastifyRequest): string => param(req, 'app');

  app.get('/orgs/:orgId/apps', async (req) => {
    const { archived } = query(req, listQ);
    return svc().list(oid(req), { includeArchived: archived === 'true' });
  });
  app.post('/orgs/:orgId/apps', async (req) => svc().define(oid(req), body(req, appDefinition), OWNER));
  app.get('/orgs/:orgId/apps/:app', async (req): Promise<AppDetail> => {
    const orgId = oid(req);
    const a = svc().get(orgId, slugOf(req));
    return { app: a, files: svc().files(orgId, a.slug), history: svc().history(orgId, a.slug, 30) };
  });
  app.patch('/orgs/:orgId/apps/:app', async (req) => svc().update(oid(req), slugOf(req), body(req, appPatch), OWNER));
  app.delete('/orgs/:orgId/apps/:app', async (req): Promise<Ok> => {
    svc().remove(oid(req), slugOf(req), OWNER);
    return { ok: true };
  });
  app.put('/orgs/:orgId/apps/:app/files', async (req) => {
    const b = body(req, filesBody);
    return svc().writeFiles(oid(req), slugOf(req), b.files ?? [], b.delete ?? [], OWNER, b.note);
  });
  /** One file's source, for the dashboard's "view source". */
  app.get('/orgs/:orgId/apps/:app/source/*', async (req) => {
    const rest = (req.params as { '*': string })['*'] ?? '';
    return svc().readFile(oid(req), slugOf(req), rest);
  });

  /** A capability URL for one frame of the app (the frame itself never sees the session). */
  app.post('/orgs/:orgId/apps/:app/rename', async (req) => svc().rename(oid(req), slugOf(req), body(req, renameBody).slug, OWNER));
  app.post('/orgs/:orgId/apps/:app/notify', async (req) => svc().notify(oid(req), slugOf(req), body(req, noticeInput), OWNER));
  app.put('/orgs/:orgId/apps/:app/badge', async (req) => ({ badge: svc().setBadge(oid(req), slugOf(req), body(req, badgeBody).badge) }));

  // The notification feed (apps and Conductor push into it).
  const notices = () => {
    if (!s.notices) throw new ConductorError('unavailable', 'notifications are not available in this daemon');
    return s.notices;
  };
  app.get('/orgs/:orgId/notifications', async (req) => {
    const orgId = oid(req);
    const q = query(req, noticesQ);
    return { items: notices().list(orgId, { unread: q.unread === 'true', limit: q.limit, before: q.before }), unread: notices().unread(orgId) };
  });
  app.post('/orgs/:orgId/notifications/read', async (req) => ({ changed: notices().markRead(oid(req), body(req, readBody).ids) }));
  app.post('/orgs/:orgId/notifications/clear', async (req) => ({ removed: notices().clear(oid(req)) }));

  app.get('/orgs/:orgId/apps/:app/tools', async (req) => svc().backendTools(oid(req), slugOf(req)));
  app.post('/orgs/:orgId/apps/:app/call', async (req) => {
    const b = body(req, callBody);
    return { result: await svc().callTool(oid(req), slugOf(req), b.tool, b.args ?? {}, { actor: OWNER }) };
  });
  app.post('/orgs/:orgId/apps/:app/frame', async (req): Promise<AppFrameResponse> => {
    const orgId = oid(req);
    const a = svc().get(orgId, slugOf(req));
    const { token, expiresAt } = tokens.mint(orgId, a.slug);
    return { url: `${API_PREFIX}/app-frames/${token}/${a.entry.split('/').map(encodeURIComponent).join('/')}`, base: `${API_PREFIX}/app-frames/${token}/`, expiresAt, version: a.version };
  });

  app.get('/orgs/:orgId/apps/:app/data', async (req) => svc().dataAll(oid(req), slugOf(req)));
  app.get('/orgs/:orgId/apps/:app/data/:key', async (req) => ({ key: param(req, 'key'), value: svc().dataGet(oid(req), slugOf(req), param(req, 'key')) }));
  app.put('/orgs/:orgId/apps/:app/data/:key', async (req): Promise<Ok> => {
    svc().dataSet(oid(req), slugOf(req), param(req, 'key'), body(req, dataBody).value, OWNER);
    return { ok: true };
  });
  app.delete('/orgs/:orgId/apps/:app/data/:key', async (req) => ({ ok: svc().dataDelete(oid(req), slugOf(req), param(req, 'key'), OWNER) }));

  /**
   * The app's files, for its frame. Public: the token in the path is the
   * credential (minted above, scoped to one app of one org, short-lived).
   */
  app.get('/app-frames/:token/*', { config: { auth: 'public' } }, async (req, reply) => {
    const claims = tokens.verify(param(req, 'token'));
    if (!claims) return reply.code(403).type('text/html; charset=utf-8').send('<!doctype html><p style="font:14px system-ui;padding:1rem">This app frame has expired. Reload the page.</p>');
    const apps = svc();
    const a = apps.find(claims.orgId, claims.app);
    if (!a) return reply.code(404).send(errorBody('not_found', 'app not found'));
    let rest = decodeURIComponent((req.params as { '*': string })['*'] ?? '');
    frameHeaders(req, reply);
    if (rest === '_conductor/sdk.js') return reply.type('text/javascript; charset=utf-8').send(APP_SDK_JS);
    if (rest === '' || rest.endsWith('/')) rest += rest === '' ? a.entry : 'index.html';
    let file = apps.resolveFile(claims.orgId, a.slug, rest);
    // Client-side routers: an extension-less path falls back to `<path>.html`, then to the entry page.
    if (!file && extname(rest) === '') file = apps.resolveFile(claims.orgId, a.slug, `${rest}.html`) ?? apps.resolveFile(claims.orgId, a.slug, a.entry);
    if (!file) return reply.code(404).type('text/plain; charset=utf-8').send(`not found: ${rest}`);
    const type = appContentType(file);
    reply.header('content-type', type);
    if (type.startsWith('text/html')) return reply.send(injectSdk(readFileSync(file, 'utf8')));
    reply.header('content-length', statSync(file).size);
    return reply.send(createReadStream(file));
  });
}

function frameHeaders(req: FastifyRequest, reply: FastifyReply): void {
  reply.header('content-security-policy', framePolicy(req));
  reply.header('x-frame-options', 'SAMEORIGIN');
  // The frame is an opaque origin: its own sub-resources (scripts, modules, pictures, fetches) are cross-origin to it.
  reply.header('cross-origin-resource-policy', 'cross-origin');
  reply.header('access-control-allow-origin', '*');
  reply.header('cache-control', 'private, no-store');
}
