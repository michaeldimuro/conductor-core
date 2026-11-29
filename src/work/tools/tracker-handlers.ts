import type { Tracker, TrackerEvent, TrackerRecord } from '../../contracts/rows.js';
import type { ToolCallContext } from '../../contracts/tools.js';
import { ConductorError, invalid } from '../../shared/errors.js';
import type { TrackerService } from '../trackers.js';
import { actorOf, resolveAgent, resolveIssue, type Handlers, type ToolEnv } from './support.js';

type TrackerTools = 'list_trackers' | 'define_tracker' | 'upsert_record' | 'log_record_event' | 'find_records';

const svc = (env: ToolEnv): TrackerService => {
  if (!env.trackers) throw new ConductorError('unavailable', 'trackers are not available in this daemon');
  return env.trackers;
};

const iso = (t: number | null): string | null => (t === null ? null : new Date(t).toISOString());

const trackerView = (t: Tracker) => ({
  slug: t.slug, id: t.id, name: t.name, description: t.description, itemLabel: t.itemLabel, goalId: t.goalId,
  fields: t.fields.filter((f) => !f.hidden), stages: t.stages,
});

export const recordView = (r: TrackerRecord) => ({
  id: r.id, title: r.title, stage: r.stage, values: r.values, externalRef: r.externalRef, issueId: r.issueId,
  ownerAgentId: r.ownerAgentId, nextAt: iso(r.nextAt), updatedAt: iso(r.updatedAt),
});

const eventView = (e: TrackerEvent) => ({
  kind: e.kind, body: e.body, data: e.data, at: iso(e.at), by: `${e.actorKind}:${e.actorId ?? ''}`,
});

const when = (s: string | null | undefined): number | null | undefined => (s === undefined ? undefined : s === null ? null : Date.parse(s));

/**
 * Agents work only active trackers: an archived one (e.g. one whose records moved
 * into an app) is refused with its description, which says where the work lives now.
 */
const activeTracker = (env: ToolEnv, ctx: ToolCallContext, ref: string) => {
  const t = svc(env).get(ctx.orgId, ref);
  if (t.status !== 'active') throw invalid(`tracker "${t.slug}" is archived${t.description ? `: ${t.description}` : ''}`);
  return t;
};

/** list_trackers / define_tracker / upsert_record / log_record_event / find_records. */
export const trackerHandlers: Handlers<TrackerTools> = {
  list_trackers(env, ctx) {
    const s = svc(env);
    return {
      trackers: s.list(ctx.orgId).map((t) => {
        const sum = s.summary(t);
        return { ...trackerView(t), total: sum.total, open: sum.open, byStage: Object.fromEntries(sum.byStage.map((b) => [b.stage, b.count])), overdue: sum.overdue };
      }),
    };
  },

  define_tracker(env, ctx, args) {
    const s = svc(env);
    const actor = actorOf(ctx);
    const existing = s.find(ctx.orgId, args.slug);
    if (!existing) {
      if (!args.name || !args.stages) throw invalid('creating a tracker needs `name` and `stages`');
      if (args.hideFields?.length) throw invalid('`hideFields` only applies to an existing tracker');
      const t = s.create(ctx.orgId, {
        slug: args.slug, name: args.name, stages: args.stages,
        ...(args.description !== undefined ? { description: args.description } : {}),
        ...(args.itemLabel !== undefined ? { itemLabel: args.itemLabel } : {}),
        ...(args.icon !== undefined ? { icon: args.icon } : {}),
        ...(args.fields !== undefined ? { fields: args.fields } : {}),
        ...(args.goalId !== undefined ? { goalId: args.goalId } : {}),
      }, actor);
      return { created: trackerView(t), page: `/trackers/${t.slug}` };
    }
    const t = s.update(ctx.orgId, existing.id, {
      ...(args.name !== undefined ? { name: args.name } : {}),
      ...(args.description !== undefined ? { description: args.description } : {}),
      ...(args.itemLabel !== undefined ? { itemLabel: args.itemLabel } : {}),
      ...(args.icon !== undefined ? { icon: args.icon } : {}),
      ...(args.fields !== undefined ? { fields: args.fields } : {}),
      ...(args.hideFields !== undefined ? { hideFields: args.hideFields } : {}),
      ...(args.stages !== undefined ? { stages: args.stages } : {}),
      ...(args.goalId !== undefined ? { goalId: args.goalId } : {}),
      ...(existing.status === 'archived' ? { status: 'active' as const } : {}),
    }, actor);
    return { updated: trackerView(t) };
  },

  upsert_record(env, ctx, args) {
    activeTracker(env, ctx, args.tracker);
    const owner = args.owner === undefined ? undefined : args.owner === null ? null : resolveAgent(env, ctx, args.owner).id;
    const issueId = args.issue === undefined ? undefined : args.issue === null ? null : resolveIssue(env, ctx, args.issue).id;
    const { record, created } = svc(env).upsertRecord(ctx.orgId, args.tracker, {
      ...(args.id !== undefined ? { id: args.id } : {}),
      ...(args.externalRef !== undefined ? { externalRef: args.externalRef } : {}),
      ...(args.title !== undefined ? { title: args.title } : {}),
      ...(args.stage !== undefined ? { stage: args.stage } : {}),
      ...(args.values !== undefined ? { values: args.values } : {}),
      ...(args.note !== undefined ? { note: args.note } : {}),
      ...(owner !== undefined ? { ownerAgentId: owner } : {}),
      ...(issueId !== undefined ? { issueId } : {}),
      ...(args.nextAt !== undefined ? { nextAt: when(args.nextAt) ?? null } : {}),
    }, actorOf(ctx));
    return { [created ? 'created' : 'updated']: recordView(record) };
  },

  log_record_event(env, ctx, args) {
    activeTracker(env, ctx, svc(env).record(ctx.orgId, args.record).trackerId);
    const ev = svc(env).addEvent(ctx.orgId, args.record, {
      kind: args.kind, body: args.body,
      ...(args.data !== undefined ? { data: args.data } : {}),
      ...(args.at !== undefined ? { at: Date.parse(args.at) } : {}),
    }, actorOf(ctx));
    return { logged: eventView(ev) };
  },

  find_records(env, ctx, args) {
    const s = svc(env);
    if (args.record) {
      const r = s.record(ctx.orgId, args.record);
      activeTracker(env, ctx, r.trackerId);
      return { record: recordView(r), timeline: s.events(ctx.orgId, r.id, 100).reverse().map(eventView) };
    }
    if (!args.tracker) throw invalid('give `tracker` (or `record` for one record)');
    activeTracker(env, ctx, args.tracker);
    const rows = s.records(ctx.orgId, args.tracker, {
      ...(args.query ? { query: args.query } : {}),
      ...(args.stage ? { stage: args.stage } : {}),
      ...(args.open ? { open: true } : {}),
      limit: args.limit ?? 50,
    });
    return { records: rows.map(recordView) };
  },
};
