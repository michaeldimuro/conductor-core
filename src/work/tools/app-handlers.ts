import { ConductorError, invalid } from '../../shared/errors.js';
import type { AppManifest, WorkspaceAppService } from '../apps.js';
import { APP_GUIDE } from './app-defs.js';
import { actorOf, rawResult, type Handlers, type ToolEnv } from './support.js';

type AppTools = 'list_apps' | 'define_app' | 'call_app' | 'app_notify' | 'write_app_files' | 'preview_app' | 'read_app_file' | 'app_data';

const svc = (env: ToolEnv): WorkspaceAppService => {
  if (!env.apps) throw new ConductorError('unavailable', 'workspace apps are not available in this daemon');
  return env.apps;
};

const iso = (t: number): string => new Date(t).toISOString();

/** Start the app's backend to check it: the agent learns at once when the module is broken. */
async function backendCheck(s: WorkspaceAppService, orgId: string, a: AppManifest): Promise<Record<string, unknown>> {
  if (!a.server) return {};
  try {
    return { backend: { ok: true, tools: (await s.backendTools(orgId, a.slug)).map((t) => t.name) } };
  } catch (e) {
    return { backend: { ok: false, error: e instanceof Error ? e.message : String(e), fix: 'Fix the server module and write it again.' } };
  }
}

const appView = (a: AppManifest) => ({
  slug: a.slug, name: a.name, description: a.description, icon: a.icon, entry: a.entry, mounts: a.mounts, height: a.height, server: a.server,
  status: a.status, version: a.version, page: `/apps/${a.slug}`,
  createdBy: `${a.creatorKind}:${a.creatorId ?? ''}`, updatedBy: `${a.updatedByKind}:${a.updatedById ?? ''}`, updatedAt: iso(a.updatedAt),
});

/** list_apps / define_app / write_app_files / read_app_file / app_data. */
export const appHandlers: Handlers<AppTools> = {
  async list_apps(env, ctx, args) {
    const s = svc(env);
    if (args.app) {
      const a = s.get(ctx.orgId, args.app);
      let tools: unknown = null;
      if (a.server) {
        try {
          tools = (await s.backendTools(ctx.orgId, a.slug)).map((t) => ({ name: t.name, description: t.description, readOnly: t.readOnly, input: t.inputSchema }));
        } catch (e) {
          tools = { error: e instanceof Error ? e.message : String(e) };
        }
      }
      return {
        app: appView(a),
        tools,
        files: s.files(ctx.orgId, a.slug).map((f) => ({ path: f.path, bytes: f.bytes })),
        dataKeys: s.dataList(ctx.orgId, a.slug),
        history: s.history(ctx.orgId, a.slug, 15).map((h) => ({ ...h, at: iso(h.at) })),
      };
    }
    return { apps: s.list(ctx.orgId, { includeArchived: true }).map(appView), guide: APP_GUIDE };
  },

  async define_app(env, ctx, args) {
    const { app, created } = svc(env).define(ctx.orgId, args, actorOf(ctx));
    return {
      [created ? 'created' : 'updated']: appView(app),
      ...(args.server ? await backendCheck(svc(env), ctx.orgId, app) : {}),
      ...(created ? { next: 'Write its files with write_app_files (index.html first). list_apps has the full guide to window.conductor.' } : {}),
    };
  },

  async call_app(env, ctx, args) {
    return { result: await svc(env).callTool(ctx.orgId, args.app, args.tool, args.args ?? {}, { actor: actorOf(ctx) }) };
  },

  async app_notify(env, ctx, args) {
    const { app, badge, ...n } = args;
    if (!n.title && badge === undefined) throw new ConductorError('validation', 'give a title (to notify) and/or a badge');
    const out: Record<string, unknown> = {};
    if (n.title) {
      const row = svc(env).notify(ctx.orgId, app, { ...n, title: n.title }, actorOf(ctx));
      out.notification = { id: row.id, level: row.level, sentToPhone: row.level === 'urgent' };
    }
    if (badge !== undefined) out.badge = svc(env).setBadge(ctx.orgId, app, badge);
    return out;
  },

  async write_app_files(env, ctx, args) {
    const r = await svc(env).writeFiles(ctx.orgId, args.app, args.files ?? [], args.delete ?? [], actorOf(ctx), args.note);
    return { app: appView(r.app), written: r.written, deleted: r.deleted, ...(await backendCheck(svc(env), ctx.orgId, r.app)) };
  },

  async preview_app(env, ctx, args) {
    const { app, ...opts } = args;
    const p = await svc(env).preview(ctx.orgId, app, opts);
    const report = {
      app, mount: p.mount, width: p.width, title: p.title, contentHeight: p.contentHeight,
      errors: p.errors, brokenImages: p.images.broken, imageCount: p.images.total, calls: p.calls, notes: p.notes,
      visibleText: p.text,
      next: p.errors.length || p.images.broken.length ? 'Fix the errors above, write the files, then preview again.' : 'Looks clean. Check it against what the owner needs; try width 390 for phones.',
    };
    return rawResult({ content: [{ type: 'text', text: JSON.stringify(report, null, 2) }, { type: 'image', data: p.image.toString('base64'), mimeType: p.mimeType }] });
  },

  read_app_file(env, ctx, args) {
    const f = svc(env).readFile(ctx.orgId, args.app, args.path);
    return f.text === null ? { path: f.path, bytes: f.bytes, note: 'binary or larger than 400 KB: not shown' } : f;
  },

  app_data(env, ctx, args) {
    const s = svc(env);
    switch (args.op) {
      case 'list': return { keys: s.dataList(ctx.orgId, args.app) };
      case 'get': return args.key ? { key: args.key, value: s.dataGet(ctx.orgId, args.app, args.key) } : { data: s.dataAll(ctx.orgId, args.app) };
      case 'set':
        if (!args.key) throw invalid('`set` needs a `key`');
        if (args.value === undefined) throw invalid('`set` needs a `value`');
        s.dataSet(ctx.orgId, args.app, args.key, args.value, actorOf(ctx));
        return { set: args.key };
      case 'delete':
        if (!args.key) throw invalid('`delete` needs a `key`');
        return { deleted: s.dataDelete(ctx.orgId, args.app, args.key, actorOf(ctx)) };
    }
  },
};
