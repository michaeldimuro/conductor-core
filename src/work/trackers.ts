import { and, asc, desc, eq, inArray, like, or, sql } from 'drizzle-orm';
import type { Kernel } from '../contracts/kernel.js';
import type { OrgService } from '../contracts/org-work.js';
import type { Tracker, TrackerEvent, TrackerRecord } from '../contracts/rows.js';
import { AUTONOMY, type Actor } from '../contracts/types.js';
import { goals, issues, trackerEvents, trackerRecords, trackers, type TrackerEventKind } from '../db/schema/index.js';
import { conflict, forbidden, invalid, notFound } from '../shared/errors.js';
import { newId, slugify } from '../shared/ids.js';
import { createWorkCtx, parse, requireAssignable, requireOrg, type WorkCtx } from './context.js';
import { actingAgent } from './permissions.js';
import { refreshTrackerGoals } from './goal-progress.js';
import {
  NUMERIC, TRACKER_LIMITS, checkDefinition, coerceValues, eventInput, mergeFields, recordInput, trackerInput, trackerPatch,
  type EventInput, type RecordInput, type TrackerInput, type TrackerPatch,
} from './tracker-schemas.js';

export type { Tracker, TrackerEvent, TrackerRecord };
export { TRACKER_LIMITS, type EventInput, type RecordInput, type TrackerInput, type TrackerPatch };

/** Count and numeric roll-ups for one stage (or the whole tracker). */
export interface TrackerRollup {
  count: number;
  /** Per rolled-up field: the sum, or the average for `rollup: 'avg'`. */
  values: Record<string, number>;
}

export interface TrackerSummary {
  total: number;
  open: number;
  byStage: Array<{ stage: string } & TrackerRollup>;
  /** Roll-ups across every record. */
  all: TrackerRollup;
  /** Roll-ups across open (not closed-stage) records. */
  openRollup: TrackerRollup;
  /** Records whose next attention time has passed. */
  overdue: number;
  lastActivityAt: number | null;
}

export interface RecordFilter {
  stage?: string | string[];
  query?: string;
  open?: boolean;
  limit?: number;
}

export interface TrackerService {
  list(orgId: string, opts?: { includeArchived?: boolean }): Tracker[];
  /** By id or slug. */
  get(orgId: string, ref: string): Tracker;
  find(orgId: string, ref: string): Tracker | null;
  create(orgId: string, input: TrackerInput, actor: Actor): Tracker;
  update(orgId: string, ref: string, patch: TrackerPatch, actor: Actor): Tracker;
  summary(tracker: Tracker): TrackerSummary;
  records(orgId: string, ref: string, filter?: RecordFilter): TrackerRecord[];
  record(orgId: string, recordId: string): TrackerRecord;
  /** Create or update one record (by id, else by externalRef). */
  upsertRecord(orgId: string, ref: string, input: RecordInput, actor: Actor): { record: TrackerRecord; created: boolean };
  removeRecord(orgId: string, recordId: string, actor: Actor): void;
  addEvent(orgId: string, recordId: string, input: EventInput, actor: Actor): TrackerEvent;
  events(orgId: string, recordId: string, limit?: number): TrackerEvent[];
}

const actorKind = (a: Actor): 'human' | 'agent' | 'system' => a.kind;

export function createTrackerService(kernel: Kernel, org: OrgService): TrackerService {
  const ctx: WorkCtx = createWorkCtx(kernel, org);
  const db = kernel.db;

  const find = (orgId: string, ref: string): Tracker | null =>
    db.select().from(trackers).where(and(eq(trackers.orgId, orgId), or(eq(trackers.id, ref), eq(trackers.slug, ref)))).get() ?? null;
  const get = (orgId: string, ref: string): Tracker => {
    const t = find(orgId, ref);
    if (!t) throw notFound('tracker', ref);
    return t;
  };
  const getRecord = (orgId: string, id: string): TrackerRecord => {
    const r = db.select().from(trackerRecords).where(and(eq(trackerRecords.orgId, orgId), eq(trackerRecords.id, id))).get();
    if (!r) throw notFound('tracker record', id);
    return r;
  };

  /** Shaping the dashboard is structural: agents need autonomy 1+; archiving needs the creator or a lead. */
  function assertMayDefine(orgId: string, actor: Actor, current?: Tracker, archiving = false): void {
    const by = actingAgent(ctx, orgId, actor);
    if (!by) return;
    if (by.autonomyLevel < AUTONOMY.SUPERVISED) throw forbidden('defining trackers requires autonomy 1');
    if (archiving && current && by.autonomyLevel < AUTONOMY.LEAD && !(current.creatorKind === 'agent' && current.creatorId === by.id)) {
      throw forbidden('only the tracker\'s creator or a lead may archive it');
    }
  }

  const checkGoal = (orgId: string, goalId: string | null | undefined): string | null => {
    if (!goalId) return null;
    const g = db.select({ id: goals.id }).from(goals).where(and(eq(goals.orgId, orgId), eq(goals.id, goalId))).get();
    if (!g) throw notFound('goal', goalId);
    return g.id;
  };
  const checkIssue = (orgId: string, issueId: string | null | undefined): string | null => {
    if (!issueId) return null;
    const i = db.select({ id: issues.id }).from(issues).where(and(eq(issues.orgId, orgId), or(eq(issues.id, issueId), eq(issues.number, Number(String(issueId).replace(/^#/, '')) || -1)))).get();
    if (!i) throw notFound('issue', issueId);
    return i.id;
  };

  const audit = (orgId: string, actor: Actor, action: string, entityId: string, data: Record<string, unknown>) =>
    kernel.audit.record({ orgId, actor, action, entityKind: 'tracker', entityId, data });

  function logEvent(t: Tracker, r: TrackerRecord, kind: TrackerEventKind, body: string, actor: Actor, data: Record<string, unknown> = {}, at?: number): TrackerEvent {
    const now = kernel.clock.now();
    const row: TrackerEvent = {
      id: newId('trackerEvent'), orgId: t.orgId, trackerId: t.id, recordId: r.id, kind, body, data,
      actorKind: actorKind(actor), actorId: actor.id ?? null, runId: actor.kind === 'agent' ? (actor.runId ?? null) : null,
      at: at ?? now, createdAt: now,
    };
    db.insert(trackerEvents).values(row).run();
    return row;
  }

  function rollup(t: Tracker, rows: TrackerRecord[]): TrackerRollup {
    const values: Record<string, number> = {};
    for (const f of t.fields) {
      if (f.hidden || !NUMERIC.has(f.type) || f.rollup === 'none') continue;
      const nums = rows.map((r) => r.values[f.key]).filter((v): v is number => typeof v === 'number');
      const sum = nums.reduce((a, b) => a + b, 0);
      values[f.key] = f.rollup === 'avg' ? (nums.length ? sum / nums.length : 0) : sum;
    }
    return { count: rows.length, values };
  }

  return {
    find,
    get,
    list(orgId, opts = {}) {
      const where = [eq(trackers.orgId, orgId)];
      if (!opts.includeArchived) where.push(eq(trackers.status, 'active'));
      return db.select().from(trackers).where(and(...where)).orderBy(asc(trackers.position), asc(trackers.createdAt)).all();
    },

    create(orgId, raw, actor) {
      const input = parse(trackerInput, raw);
      return ctx.tx(() => {
        requireOrg(ctx, orgId);
        assertMayDefine(orgId, actor);
        const count = db.select({ n: sql<number>`count(*)` }).from(trackers).where(and(eq(trackers.orgId, orgId), eq(trackers.status, 'active'))).get()?.n ?? 0;
        if (count >= TRACKER_LIMITS.perOrg) throw invalid(`an organization can have at most ${TRACKER_LIMITS.perOrg} active trackers; archive one first`);
        const slug = slugify(input.slug ?? input.name);
        if (find(orgId, slug)) throw conflict(`a tracker "${slug}" already exists; update it instead`);
        const fields = mergeFields([], input.fields);
        checkDefinition(fields, input.stages);
        const now = kernel.clock.now();
        const row: Tracker = {
          id: newId('tracker'), orgId, slug, name: input.name, description: input.description ?? '', itemLabel: input.itemLabel ?? 'item',
          icon: input.icon ?? null, fields, stages: input.stages, goalId: checkGoal(orgId, input.goalId), position: input.position ?? count,
          pinned: false, status: 'active', creatorKind: actorKind(actor), creatorId: actor.id ?? null, createdAt: now, updatedAt: now,
        };
        db.insert(trackers).values(row).run();
        audit(orgId, actor, 'tracker.created', row.id, { name: row.name, slug, fields: fields.map((f) => f.key), stages: input.stages.map((s) => s.key) });
        ctx.emit('tracker.changed', { orgId, trackerId: row.id, change: 'created' });
        return row;
      });
    },

    update(orgId, ref, raw, actor) {
      const patch = parse(trackerPatch, raw);
      return ctx.tx(() => {
        const current = get(orgId, ref);
        assertMayDefine(orgId, actor, current, patch.status === 'archived');
        const fields = patch.fields || patch.hideFields ? mergeFields(current.fields, patch.fields, patch.hideFields) : current.fields;
        const stages = patch.stages ?? current.stages;
        checkDefinition(fields, stages);
        if (patch.stages) {
          const kept = new Set(stages.map((s) => s.key));
          const dropped = current.stages.filter((s) => !kept.has(s.key)).map((s) => s.key);
          if (dropped.length) {
            const used = db.select({ stage: trackerRecords.stage }).from(trackerRecords)
              .where(and(eq(trackerRecords.trackerId, current.id), inArray(trackerRecords.stage, dropped))).get();
            if (used) throw invalid(`stage "${used.stage}" still holds records; move them before removing the stage`);
          }
        }
        const next: Partial<Tracker> = {
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.description !== undefined ? { description: patch.description } : {}),
          ...(patch.itemLabel !== undefined ? { itemLabel: patch.itemLabel } : {}),
          ...(patch.icon !== undefined ? { icon: patch.icon } : {}),
          ...(patch.goalId !== undefined ? { goalId: checkGoal(orgId, patch.goalId) } : {}),
          ...(patch.position !== undefined ? { position: patch.position } : {}),
          ...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
          ...(patch.status !== undefined ? { status: patch.status } : {}),
          fields, stages, updatedAt: kernel.clock.now(),
        };
        db.update(trackers).set(next).where(eq(trackers.id, current.id)).run();
        audit(orgId, actor, patch.status === 'archived' ? 'tracker.archived' : 'tracker.updated', current.id, { changed: Object.keys(patch) });
        ctx.emit('tracker.changed', { orgId, trackerId: current.id, change: patch.status === 'archived' ? 'archived' : 'updated' });
        return get(orgId, current.id);
      });
    },

    summary(t) {
      const rows = db.select().from(trackerRecords).where(eq(trackerRecords.trackerId, t.id)).all();
      const closed = new Set(t.stages.filter((s) => s.closed).map((s) => s.key));
      const open = rows.filter((r) => !closed.has(r.stage));
      const now = kernel.clock.now();
      const last = db.select({ at: sql<number | null>`max(${trackerEvents.at})` }).from(trackerEvents).where(eq(trackerEvents.trackerId, t.id)).get()?.at ?? null;
      return {
        total: rows.length,
        open: open.length,
        byStage: t.stages.map((s) => ({ stage: s.key, ...rollup(t, rows.filter((r) => r.stage === s.key)) })),
        all: rollup(t, rows),
        openRollup: rollup(t, open),
        overdue: open.filter((r) => r.nextAt !== null && r.nextAt < now).length,
        lastActivityAt: last,
      };
    },

    records(orgId, ref, filter = {}) {
      const t = get(orgId, ref);
      const where = [eq(trackerRecords.trackerId, t.id)];
      const stages = filter.stage === undefined ? null : Array.isArray(filter.stage) ? filter.stage : [filter.stage];
      if (stages) where.push(inArray(trackerRecords.stage, stages));
      if (filter.open) {
        const closed = t.stages.filter((s) => s.closed).map((s) => s.key);
        if (closed.length) where.push(sql`${trackerRecords.stage} NOT IN (${sql.join(closed.map((c) => sql`${c}`), sql`, `)})`);
      }
      if (filter.query?.trim()) {
        const q = `%${filter.query.trim().replace(/[%_]/g, (c) => `\\${c}`)}%`;
        const cond = or(like(trackerRecords.title, q), sql`${trackerRecords.values} LIKE ${q} ESCAPE '\\'`, like(trackerRecords.externalRef, q));
        if (cond) where.push(cond);
      }
      return db.select().from(trackerRecords).where(and(...where)).orderBy(desc(trackerRecords.updatedAt)).limit(Math.min(filter.limit ?? 500, 2000)).all();
    },

    record: getRecord,

    upsertRecord(orgId, ref, raw, actor) {
      const input = parse(recordInput, raw);
      return ctx.tx(() => {
        const t = get(orgId, ref);
        if (t.status !== 'active') throw invalid(`tracker "${t.slug}" is archived`);
        const by = actingAgent(ctx, orgId, actor);
        let current: TrackerRecord | null = null;
        if (input.id) {
          current = getRecord(orgId, input.id);
          if (current.trackerId !== t.id) throw invalid(`record ${input.id} belongs to another tracker`);
        } else if (input.externalRef) {
          current = db.select().from(trackerRecords).where(and(eq(trackerRecords.trackerId, t.id), eq(trackerRecords.externalRef, input.externalRef))).get() ?? null;
        }
        if (input.stage && !t.stages.some((s) => s.key === input.stage)) {
          throw invalid(`unknown stage "${input.stage}" (stages: ${t.stages.map((s) => s.key).join(', ')})`);
        }
        const values = input.values ? coerceValues(t.fields, input.values) : {};
        const owner = input.ownerAgentId ? requireAssignable(ctx, orgId, input.ownerAgentId).id : input.ownerAgentId === null ? null : undefined;
        const issueId = input.issueId !== undefined ? checkIssue(orgId, input.issueId) : undefined;
        const now = kernel.clock.now();

        if (!current) {
          if (!input.title) throw invalid('a new record needs a `title`');
          const n = db.select({ n: sql<number>`count(*)` }).from(trackerRecords).where(eq(trackerRecords.trackerId, t.id)).get()?.n ?? 0;
          if (n >= TRACKER_LIMITS.recordsPerTracker) throw invalid(`tracker "${t.slug}" is full (${TRACKER_LIMITS.recordsPerTracker} records)`);
          const stage = input.stage ?? t.stages.find((s) => !s.closed)!.key;
          const row: TrackerRecord = {
            id: newId('trackerRecord'), orgId, trackerId: t.id, title: input.title, stage,
            values: Object.fromEntries(Object.entries(values).filter(([, v]) => v !== null)),
            externalRef: input.externalRef ?? null, issueId: issueId ?? null, ownerAgentId: owner ?? (by?.id ?? null),
            nextAt: input.nextAt ?? null, creatorKind: actorKind(actor), creatorId: actor.id ?? null,
            createdAt: now, updatedAt: now, stageChangedAt: now,
          };
          db.insert(trackerRecords).values(row).run();
          logEvent(t, row, 'created', input.note ?? '', actor, { stage });
          refreshTrackerGoals(ctx, orgId, t.id);
          ctx.emit('tracker.record', { orgId, trackerId: t.id, recordId: row.id, change: 'created' });
          return { record: row, created: true };
        }

        const merged = { ...current.values };
        for (const [k, v] of Object.entries(values)) {
          if (v === null) delete merged[k];
          else merged[k] = v;
        }
        const changed = Object.keys(values).filter((k) => JSON.stringify(current!.values[k] ?? null) !== JSON.stringify(values[k]));
        const stageMoved = input.stage !== undefined && input.stage !== current.stage;
        db.update(trackerRecords).set({
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.externalRef !== undefined ? { externalRef: input.externalRef } : {}),
          ...(issueId !== undefined ? { issueId } : {}),
          ...(owner !== undefined ? { ownerAgentId: owner } : {}),
          ...(input.nextAt !== undefined ? { nextAt: input.nextAt } : {}),
          ...(stageMoved ? { stage: input.stage!, stageChangedAt: now } : {}),
          values: merged, updatedAt: now,
        }).where(eq(trackerRecords.id, current.id)).run();
        if (stageMoved) logEvent(t, current, 'stage', input.note ?? '', actor, { from: current.stage, to: input.stage });
        else if (input.note) logEvent(t, current, 'note', input.note, actor);
        if (changed.length) logEvent(t, current, 'update', '', actor, { changed: Object.fromEntries(changed.map((k) => [k, { from: current!.values[k] ?? null, to: values[k] }])) });
        if (stageMoved || changed.length) refreshTrackerGoals(ctx, orgId, t.id);
        ctx.emit('tracker.record', { orgId, trackerId: t.id, recordId: current.id, change: 'updated' });
        return { record: getRecord(orgId, current.id), created: false };
      });
    },

    removeRecord(orgId, recordId, actor) {
      ctx.tx(() => {
        const r = getRecord(orgId, recordId);
        const by = actingAgent(ctx, orgId, actor);
        if (by && by.autonomyLevel < AUTONOMY.LEAD && !(r.creatorKind === 'agent' && r.creatorId === by.id)) {
          throw forbidden('only the record\'s creator or a lead may delete it; move it to a closed stage instead');
        }
        db.delete(trackerEvents).where(eq(trackerEvents.recordId, r.id)).run();
        db.delete(trackerRecords).where(eq(trackerRecords.id, r.id)).run();
        audit(orgId, actor, 'tracker.record_deleted', r.trackerId, { recordId: r.id, title: r.title });
        refreshTrackerGoals(ctx, orgId, r.trackerId);
        ctx.emit('tracker.record', { orgId, trackerId: r.trackerId, recordId: r.id, change: 'deleted' });
      });
    },

    addEvent(orgId, recordId, raw, actor) {
      const input = parse(eventInput, raw);
      return ctx.tx(() => {
        const r = getRecord(orgId, recordId);
        const t = get(orgId, r.trackerId);
        const ev = logEvent(t, r, input.kind, input.body, actor, input.data ?? {}, input.at);
        db.update(trackerRecords).set({ updatedAt: kernel.clock.now() }).where(eq(trackerRecords.id, r.id)).run();
        ctx.emit('tracker.record', { orgId, trackerId: t.id, recordId: r.id, change: 'event' });
        return ev;
      });
    },

    events(orgId, recordId, limit = 200) {
      const r = getRecord(orgId, recordId);
      return db.select().from(trackerEvents).where(eq(trackerEvents.recordId, r.id))
        .orderBy(desc(trackerEvents.at), desc(trackerEvents.id)).limit(Math.min(limit, 1000)).all();
    },
  };
}

/** The org's trackers as one line each, for the agent's system prompt (best effort: a failure leaves the section out). */
export function trackerIndex(k: Kernel, t: TrackerService | undefined, orgId: string) {
  if (!t) return undefined;
  try {
    return t.list(orgId).slice(0, 15).map((tr) => {
      const s = t.summary(tr);
      return { slug: tr.slug, name: tr.name, itemLabel: tr.itemLabel, open: s.open, total: s.total, stages: tr.stages.map((x) => x.key) };
    });
  } catch (err) {
    k.log.warn({ err, orgId }, 'tracker index for the prompt failed');
    return undefined;
  }
}
