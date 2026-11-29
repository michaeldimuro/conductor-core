import { ConductorError, invalid } from '../../shared/errors.js';
import type { AppManifest, WorkspaceAppService } from '../apps.js';
import { APP_GUIDE } from './app-defs.js';
import { actorOf, rawResult, type Handlers, type ToolEnv } from './support.js';

type AppTools = 'list_apps' | 'define_app' | 'write_app_files' | 'preview_app' | 'read_app_file' | 'app_data';

const svc = (env: ToolEnv): WorkspaceAppService => {
  if (!env.apps) throw new ConductorError('unavailable', 'workspace apps are not available in this daemon');
  return env.apps;
};

const iso = (t: number): string => new Date(t).toISOString();

const appView = (a: AppManifest) => ({
  slug: a.slug, name: a.name, description: a.description, icon: a.icon, entry: a.entry, mounts: a.mounts, height: a.height,
  status: a.status, version: a.version, page: `/apps/${a.slug}`,
  createdBy: `${a.creatorKind}:${a.creatorId ?? ''}`, updatedBy: `${a.updatedByKind}:${a.updatedById ?? ''}`, updatedAt: iso(a.updatedAt),
});

/** list_apps / define_app / write_app_files / read_app_file / app_data. */
export const appHandlers: Handlers<AppTools> = {
  list_apps(env, ctx, args) {
    const s = svc(env);
    if (args.app) {
      const a = s.get(ctx.orgId, args.app);
      return {
        app: appView(a),
        files: s.files(ctx.orgId, a.slug).map((f) => ({ path: f.path, bytes: f.bytes })),
        dataKeys: s.dataList(ctx.orgId, a.slug),
        history: s.history(ctx.orgId, a.slug, 15).map((h) => ({ ...h, at: iso(h.at) })),
      };
    }
    return { apps: s.list(ctx.orgId, { includeArchived: true }).map(appView), guide: APP_GUIDE };
  },

  define_app(env, ctx, args) {
    const { app, created } = svc(env).define(ctx.orgId, args, actorOf(ctx));
    return {
      [created ? 'created' : 'updated']: appView(app),
      ...(created ? { next: 'Write its files with write_app_files (index.html first). list_apps has the full guide to window.conductor.' } : {}),
    };
  },

  async write_app_files(env, ctx, args) {
    const r = await svc(env).writeFiles(ctx.orgId, args.app, args.files ?? [], args.delete ?? [], actorOf(ctx), args.note);
    return { app: appView(r.app), written: r.written, deleted: r.deleted };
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
