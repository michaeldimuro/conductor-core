import { Cron } from 'croner';
import { and, asc, eq, isNotNull, lte } from 'drizzle-orm';
import { z } from 'zod';
import type { Kernel } from '../contracts/kernel.js';
import type { OrgService } from '../contracts/org-work.js';
import type { Agent, Routine } from '../contracts/rows.js';
import { AUTONOMY, type Actor } from '../contracts/types.js';
import { issues, routines, type RoutineKind } from '../db/schema/index.js';
import { forbidden, invalid, notFound } from '../shared/errors.js';
import { newId } from '../shared/ids.js';
import { createWorkCtx, parse, requireAssignable, requireOrg, type WorkCtx } from './context.js';
import { actingAgent } from './permissions.js';

/**
 * Routines: scheduled work for an agent. A recurring routine fires on a cron
 * (daemon local time); a one-off fires once at a future instant and is deleted
 * after it fires, so it does not linger once done. Firing wakes the agent with
 * the routine's prompt (the runtime scheduler does that, see `due` / `markFired`).
 *
 * Agents may schedule one-offs for themselves, and (autonomy 1+) for another
 * agent of the organization. Recurring routines need autonomy 2+ and may not fire
 * more often than every 15 minutes. The owner may do anything.
 */

export type { Routine };

export const ROUTINE_LIMITS = {
  /** Active routines one agent may have created. */
  perAgent: 50,
  /** How far ahead a one-off may be scheduled. */
  maxAheadMs: 366 * 86_400_000,
  /** Shortest interval between two firings of a routine an agent created. */
  agentMinIntervalMs: 15 * 60_000,
} as const;

const title = z.string().trim().min(1).max(200);
const prompt = z.string().trim().max(20_000);
const cron = z.string().trim().min(9).max(200);
const instant = z.number().int().positive();

export const routineInput = z.strictObject({
  agentId: z.string().min(1).max(200),
  kind: z.enum(['recurring', 'once']),
  title,
  prompt: prompt.optional(),
  issueId: z.string().min(1).max(200).nullable().optional(),
  cron: cron.optional(),
  runAt: instant.optional(),
  status: z.enum(['active', 'paused']).optional(),
});
export type RoutineInput = z.input<typeof routineInput>;

export const routinePatch = z.strictObject({
  agentId: z.string().min(1).max(200).optional(),
  title: title.optional(),
  prompt: prompt.optional(),
  issueId: z.string().min(1).max(200).nullable().optional(),
  cron: cron.optional(),
  runAt: instant.optional(),
  status: z.enum(['active', 'paused']).optional(),
});
export type RoutinePatch = z.input<typeof routinePatch>;

export interface RoutineService {
  list(orgId: string, filter?: { agentId?: string; kind?: RoutineKind }): Routine[];
  get(orgId: string, routineId: string): Routine;
  create(orgId: string, input: RoutineInput, actor: Actor): Routine;
  update(orgId: string, routineId: string, patch: RoutinePatch, actor: Actor): Routine;
  remove(orgId: string, routineId: string, actor: Actor): void;
  /** Active routines whose time has come, across every org, oldest first. */
  due(now: number, limit?: number): Routine[];
  /** The routine fired at `now`: a recurring one moves to its next time, a one-off is deleted. */
  markFired(routine: Routine, now: number): void;
}

/** Next fire time of a cron expression strictly after `from`, or null if the expression is invalid. */
export function nextCronRun(expr: string, from: number): number | null {
  try {
    const next = new Cron(expr).nextRun(new Date(from));
    return next ? next.getTime() : null;
  } catch {
    return null;
  }
}

/** Shortest gap between the next few firings of a cron (a cheap guard against "every minute"). */
function minIntervalMs(expr: string, from: number): number {
  let prev = nextCronRun(expr, from);
  let min = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 6 && prev !== null; i++) {
    const next = nextCronRun(expr, prev);
    if (next === null) break;
    min = Math.min(min, next - prev);
    prev = next;
  }
  return min;
}

export function createRoutineService(kernel: Kernel, org: OrgService): RoutineService {
  const ctx: WorkCtx = createWorkCtx(kernel, org);

  const find = (orgId: string, id: string): Routine | undefined =>
    kernel.db.select().from(routines).where(and(eq(routines.orgId, orgId), eq(routines.id, id))).get();
  const get = (orgId: string, id: string): Routine => {
    const row = find(orgId, id);
    if (!row) throw notFound('routine', id);
    return row;
  };

  const checkIssue = (orgId: string, issueId: string | null | undefined): string | null => {
    if (!issueId) return null;
    const row = kernel.db.select({ id: issues.id }).from(issues).where(and(eq(issues.orgId, orgId), eq(issues.id, issueId))).get();
    if (!row) throw notFound('issue', issueId);
    return row.id;
  };

  /** Validate the schedule and compute the next fire time (null while paused). */
  function schedule(kind: RoutineKind, r: { cron?: string | null; runAt?: number | null; status: 'active' | 'paused' }, by: Agent | null): number | null {
    const now = kernel.clock.now();
    if (kind === 'recurring') {
      if (!r.cron) throw invalid('a recurring routine needs `cron` (5-field cron, e.g. "0 9 * * 1-5")');
      const next = nextCronRun(r.cron, now);
      if (next === null) throw invalid(`invalid cron expression: ${r.cron}`);
      if (by && minIntervalMs(r.cron, now) < ROUTINE_LIMITS.agentMinIntervalMs) {
        throw invalid('a routine an agent creates may run at most every 15 minutes');
      }
      return r.status === 'active' ? next : null;
    }
    if (!r.runAt) throw invalid('a one-off needs `runAt` (when it should run)');
    if (r.runAt <= now) throw invalid('a one-off must be scheduled in the future');
    if (r.runAt > now + ROUTINE_LIMITS.maxAheadMs) throw invalid('a one-off can be scheduled at most a year ahead');
    return r.status === 'active' ? r.runAt : null;
  }

  /** May this agent create or change a routine that wakes `target`? */
  function assertMayTarget(agent: Agent, target: Agent, kind: RoutineKind): void {
    if (kind === 'recurring' && agent.autonomyLevel < AUTONOMY.AUTONOMOUS) {
      throw forbidden('recurring routines require autonomy 2; schedule a one-off instead');
    }
    if (target.id !== agent.id && agent.autonomyLevel < AUTONOMY.SUPERVISED) {
      throw forbidden('at autonomy 0 you may only schedule yourself');
    }
  }

  /** An agent may change routines it created or that wake it. */
  function assertMayChange(agent: Agent, r: Routine): void {
    if (r.agentId === agent.id || (r.creatorKind === 'agent' && r.creatorId === agent.id)) return;
    throw forbidden('you may only change routines you created or that wake you');
  }

  const record = (orgId: string, actor: Actor, action: string, r: Routine, data: Record<string, unknown> = {}) =>
    kernel.audit.record({
      orgId, actor, action, entityKind: 'routine', entityId: r.id, ...(r.issueId ? { issueId: r.issueId } : {}),
      data: { title: r.title, kind: r.kind, agentId: r.agentId, cron: r.cron, runAt: r.runAt, ...data },
    });

  return {
    get,
    list(orgId, filter = {}) {
      const where = [eq(routines.orgId, orgId)];
      if (filter.agentId) where.push(eq(routines.agentId, filter.agentId));
      if (filter.kind) where.push(eq(routines.kind, filter.kind));
      return kernel.db.select().from(routines).where(and(...where)).orderBy(asc(routines.nextRunAt), asc(routines.createdAt)).all();
    },

    create(orgId, raw, actor) {
      const input = parse(routineInput, raw);
      return ctx.tx(() => {
        requireOrg(ctx, orgId);
        const by = actingAgent(ctx, orgId, actor);
        const target = requireAssignable(ctx, orgId, input.agentId);
        if (by) {
          assertMayTarget(by, target, input.kind);
          const mine = kernel.db.select({ id: routines.id }).from(routines)
            .where(and(eq(routines.orgId, orgId), eq(routines.creatorKind, 'agent'), eq(routines.creatorId, by.id))).all();
          if (mine.length >= ROUTINE_LIMITS.perAgent) throw invalid(`you already have ${mine.length} routines; cancel some first`);
        }
        const status = input.status ?? 'active';
        const nextRunAt = schedule(input.kind, { cron: input.cron, runAt: input.runAt, status }, by);
        const now = kernel.clock.now();
        const row: Routine = {
          id: newId('routine'), orgId, agentId: target.id, kind: input.kind, title: input.title, prompt: input.prompt ?? '',
          issueId: checkIssue(orgId, input.issueId),
          cron: input.kind === 'recurring' ? input.cron! : null,
          runAt: input.kind === 'once' ? input.runAt! : null,
          status, nextRunAt, lastRunAt: null, runCount: 0,
          creatorKind: actor.kind, creatorId: actor.id ?? null, createdAt: now, updatedAt: now,
        };
        kernel.db.insert(routines).values(row).run();
        record(orgId, actor, 'routine.created', row);
        ctx.emit('routine.changed', { orgId, routineId: row.id, change: 'created' });
        return row;
      });
    },

    update(orgId, routineId, raw, actor) {
      const patch = parse(routinePatch, raw);
      return ctx.tx(() => {
        const current = get(orgId, routineId);
        const by = actingAgent(ctx, orgId, actor);
        if (by) assertMayChange(by, current);
        const target = patch.agentId ? requireAssignable(ctx, orgId, patch.agentId) : null;
        if (by) assertMayTarget(by, target ?? requireAssignable(ctx, orgId, current.agentId), current.kind);
        const status = patch.status ?? current.status;
        const cronExpr = current.kind === 'recurring' ? (patch.cron ?? current.cron) : null;
        const runAt = current.kind === 'once' ? (patch.runAt ?? current.runAt) : null;
        // A schedule that is not touched keeps its time; re-validating an untouched past one-off would refuse a plain pause.
        const rescheduled = patch.cron !== undefined || patch.runAt !== undefined || (patch.status === 'active' && current.status === 'paused');
        const nextRunAt = status === 'paused' ? null : rescheduled || current.nextRunAt === null ? schedule(current.kind, { cron: cronExpr, runAt, status }, by) : current.nextRunAt;
        const next: Partial<Routine> = {
          ...(target ? { agentId: target.id } : {}),
          ...(patch.title !== undefined ? { title: patch.title } : {}),
          ...(patch.prompt !== undefined ? { prompt: patch.prompt } : {}),
          ...(patch.issueId !== undefined ? { issueId: checkIssue(orgId, patch.issueId) } : {}),
          cron: cronExpr, runAt, status, nextRunAt, updatedAt: kernel.clock.now(),
        };
        kernel.db.update(routines).set(next).where(eq(routines.id, current.id)).run();
        const row = get(orgId, routineId);
        record(orgId, actor, 'routine.updated', row, { changed: Object.keys(patch) });
        ctx.emit('routine.changed', { orgId, routineId, change: 'updated' });
        return row;
      });
    },

    remove(orgId, routineId, actor) {
      ctx.tx(() => {
        const current = get(orgId, routineId);
        const by = actingAgent(ctx, orgId, actor);
        if (by) assertMayChange(by, current);
        kernel.db.delete(routines).where(eq(routines.id, current.id)).run();
        record(orgId, actor, 'routine.deleted', current);
        ctx.emit('routine.changed', { orgId, routineId, change: 'deleted' });
      });
    },

    due(now, limit = 50) {
      return kernel.db.select().from(routines)
        .where(and(eq(routines.status, 'active'), isNotNull(routines.nextRunAt), lte(routines.nextRunAt, now)))
        .orderBy(asc(routines.nextRunAt)).limit(limit).all();
    },

    markFired(r, now) {
      ctx.tx(() => {
        if (r.kind === 'once') {
          kernel.db.delete(routines).where(eq(routines.id, r.id)).run();
        } else {
          // Missed firings (the Mac was asleep) collapse into this one: the next time is counted from now.
          const nextRunAt = r.cron ? nextCronRun(r.cron, now) : null;
          kernel.db.update(routines)
            .set({ lastRunAt: now, runCount: r.runCount + 1, nextRunAt, ...(nextRunAt === null ? { status: 'paused' as const } : {}) })
            .where(eq(routines.id, r.id)).run();
        }
        record(r.orgId, { kind: 'system', id: 'scheduler' }, 'routine.fired', r);
        ctx.emit('routine.changed', { orgId: r.orgId, routineId: r.id, change: 'fired' });
      });
    },
  };
}
