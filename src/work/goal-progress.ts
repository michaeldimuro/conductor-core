import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import type { Goal } from '../contracts/rows.js';
import { AUTONOMY, SYSTEM, type Actor } from '../contracts/types.js';
import { goals, issues, trackerRecords, trackers } from '../db/schema/index.js';
import { forbidden, invalid, notFound } from '../shared/errors.js';
import { parse, type WorkCtx } from './context.js';
import { actingAgent } from './permissions.js';

/**
 * Goal progress: a goal with a numeric target is measured, not just counted
 * in closed issues. Its pace compares how far it has come with how far it
 * should be by now (linear from creation to the due date), so "behind" is a
 * fact agents and the owner both see. A goal can be measured from a tracker
 * (e.g. capital = $1,000 start + profit of sold deals), which keeps it
 * current without anyone reporting it, and it is marked achieved the moment
 * the target is reached.
 */

export type PaceStatus = 'no_target' | 'achieved' | 'on_track' | 'behind' | 'at_risk' | 'overdue';

export interface GoalPace {
  status: PaceStatus;
  /** 0…1 (can exceed 1) of the way from start to target; null without a numeric target. */
  progress: number | null;
  /** Where it should be by now if progress were linear to the due date; null without a due date. */
  expected: number | null;
  /** Whole days until due (negative once overdue); null without a due date. */
  daysLeft: number | null;
}

const DAY = 86_400_000;

export function goalPace(g: Goal, now: number): GoalPace {
  const daysLeft = g.due === null ? null : Math.ceil((g.due - now) / DAY);
  const expected = g.due === null || g.due <= g.createdAt ? null : Math.max(0, Math.min(1, (now - g.createdAt) / (g.due - g.createdAt)));
  if (g.targetValue === null) return { status: g.status === 'achieved' ? 'achieved' : 'no_target', progress: null, expected, daysLeft };
  const start = g.startValue ?? 0;
  const span = g.targetValue - start;
  const current = g.currentValue ?? start;
  const progress = span === 0 ? 1 : (current - start) / span;
  if (g.status === 'achieved' || progress >= 1) return { status: 'achieved', progress, expected, daysLeft };
  if (daysLeft !== null && daysLeft < 0) return { status: 'overdue', progress, expected, daysLeft };
  if (expected === null) return { status: 'on_track', progress, expected, daysLeft };
  const gap = expected - progress;
  return { status: gap <= 0.1 ? 'on_track' : gap <= 0.25 ? 'behind' : 'at_risk', progress, expected, daysLeft };
}

const fmtNum = (n: number, unit: string): string => {
  const v = Math.abs(n) >= 100 ? Math.round(n).toLocaleString('en-US') : String(Math.round(n * 100) / 100);
  return unit === '$' || unit.toLowerCase() === 'usd' ? `$${v}` : unit ? `${v} ${unit}` : v;
};

/** One line for prompts: "$3,200 of $10,000 (24%) · should be at 41% · 52 days left · BEHIND". */
export function paceLine(g: Goal, now: number): string {
  const p = goalPace(g, now);
  const parts: string[] = [];
  if (g.targetValue !== null) {
    const cur = g.currentValue ?? g.startValue ?? 0;
    parts.push(`${fmtNum(cur, g.unit)} of ${fmtNum(g.targetValue, g.unit)}${p.progress !== null ? ` (${Math.round(p.progress * 100)}% of the way from ${fmtNum(g.startValue ?? 0, g.unit)})` : ''}`);
    if (p.expected !== null && p.status !== 'achieved') parts.push(`should be at ${Math.round(p.expected * 100)}% by now`);
  } else if (g.successMetric) {
    parts.push(`metric: ${g.successMetric}${g.target ? ` → ${g.target}` : ''} (no numeric target set)`);
  }
  if (p.daysLeft !== null) parts.push(p.daysLeft >= 0 ? `${p.daysLeft} days left (due ${new Date(g.due!).toISOString().slice(0, 10)})` : `${-p.daysLeft} days OVERDUE`);
  parts.push(p.status.replace('_', ' ').toUpperCase());
  return parts.join(' · ');
}

export const progressInput = z.strictObject({
  currentValue: z.number().finite().optional(),
  note: z.string().trim().min(1).max(5000).optional(),
  status: z.enum(['achieved']).optional(),
});
export type ProgressInput = z.input<typeof progressInput>;

/** Value of a tracker-measured goal right now (start + roll-up), or null when the source is gone. */
export function measureFromTracker(ctx: WorkCtx, g: Goal): number | null {
  const src = g.metricSource;
  if (!src) return null;
  const t = ctx.kernel.db.select().from(trackers).where(and(eq(trackers.orgId, g.orgId), eq(trackers.id, src.trackerId))).get();
  if (!t) return null;
  const where = [eq(trackerRecords.trackerId, t.id)];
  if (src.stages?.length) where.push(inArray(trackerRecords.stage, src.stages));
  const rows = ctx.kernel.db.select({ values: trackerRecords.values }).from(trackerRecords).where(and(...where)).all();
  const agg = src.field ? rows.reduce((n, r) => n + (typeof r.values[src.field!] === 'number' ? (r.values[src.field!] as number) : 0), 0) : rows.length;
  return (g.startValue ?? 0) + agg;
}

function store(ctx: WorkCtx, g: Goal, value: number, actor: Actor, note?: string): Goal {
  const now = ctx.now();
  const reached = g.targetValue !== null && goalPace({ ...g, currentValue: value }, now).status === 'achieved';
  const status = reached && g.status === 'active' ? 'achieved' as const : g.status;
  ctx.kernel.db.update(goals).set({ currentValue: value, metricUpdatedAt: now, status, updatedAt: now }).where(eq(goals.id, g.id)).run();
  ctx.kernel.audit.record({
    orgId: g.orgId, actor, action: 'goal.progress', entityKind: 'goal', entityId: g.id,
    data: { from: g.currentValue, to: value, ...(note ? { note } : {}), ...(status !== g.status ? { status } : {}) },
  });
  ctx.emit('goal.updated', { orgId: g.orgId, goalId: g.id });
  if (status === 'achieved' && g.status !== 'achieved') {
    ctx.kernel.audit.record({ orgId: g.orgId, actor: SYSTEM, action: 'goal.achieved', entityKind: 'goal', entityId: g.id, data: { value, target: g.targetValue } });
    ctx.emit('notification', {
      orgId: g.orgId, kind: 'goal', title: `Goal achieved: ${g.title}`,
      body: `"${g.title}" reached its target (${value} of ${g.targetValue}${g.unit ? ` ${g.unit}` : ''}).`, data: { goalId: g.id },
    });
  }
  return { ...g, currentValue: value, metricUpdatedAt: now, status, updatedAt: now };
}

/** Recompute every active goal measured from this tracker (called after its records change). */
export function refreshTrackerGoals(ctx: WorkCtx, orgId: string, trackerId: string): void {
  const linked = ctx.kernel.db.select().from(goals).where(and(eq(goals.orgId, orgId), eq(goals.status, 'active'))).all()
    .filter((g) => g.metricSource?.trackerId === trackerId);
  for (const g of linked) {
    const v = measureFromTracker(ctx, g);
    if (v !== null && v !== g.currentValue) store(ctx, g, v, SYSTEM);
  }
}

/**
 * An agent (or the owner) reports where a goal stands. Agents may report on a
 * goal they own, one they have work under, or any goal at autonomy 2+; only
 * the owner, the goal's owner agent or a lead may declare it achieved, and a
 * numeric goal is achieved by reaching its target, not by declaration.
 */
export function reportGoalProgress(ctx: WorkCtx, orgId: string, goalId: string, raw: ProgressInput, actor: Actor): Goal {
  const input = parse(progressInput, raw);
  return ctx.tx(() => {
    const g = ctx.kernel.db.select().from(goals).where(and(eq(goals.orgId, orgId), eq(goals.id, goalId))).get();
    if (!g) throw notFound('goal', goalId);
    const agent = actingAgent(ctx, orgId, actor);
    if (agent) {
      const hasWork = !!ctx.kernel.db.select({ id: issues.id }).from(issues)
        .where(and(eq(issues.orgId, orgId), eq(issues.goalId, g.id), eq(issues.assigneeAgentId, agent.id))).get();
      if (g.ownerAgentId !== agent.id && !hasWork && agent.autonomyLevel < AUTONOMY.AUTONOMOUS) {
        throw forbidden('you may report progress only on goals you own or have work under');
      }
    }
    if (input.currentValue !== undefined && g.metricSource) {
      throw invalid('this goal is measured from a tracker; keep the tracker current instead of reporting a value');
    }
    if (input.status === 'achieved') {
      if (agent && g.ownerAgentId !== agent.id && agent.autonomyLevel < AUTONOMY.LEAD) throw forbidden('only the goal\'s owner or a lead may mark it achieved');
      if (g.targetValue !== null) {
        const value = input.currentValue ?? g.currentValue;
        if (value === null || goalPace({ ...g, currentValue: value }, ctx.now()).status !== 'achieved') {
          throw invalid('this goal has a numeric target that is not reached yet; report the current value instead');
        }
      }
    }
    let next = g;
    if (input.currentValue !== undefined) next = store(ctx, g, input.currentValue, actor, input.note);
    if (input.status === 'achieved' && next.status !== 'achieved') {
      ctx.kernel.db.update(goals).set({ status: 'achieved', updatedAt: ctx.now() }).where(eq(goals.id, g.id)).run();
      ctx.kernel.audit.record({ orgId, actor, action: 'goal.achieved', entityKind: 'goal', entityId: g.id, data: { note: input.note ?? null } });
      ctx.emit('goal.updated', { orgId, goalId: g.id });
      next = { ...next, status: 'achieved' };
    } else if (input.currentValue === undefined && input.note) {
      ctx.kernel.audit.record({ orgId, actor, action: 'goal.progress', entityKind: 'goal', entityId: g.id, data: { note: input.note } });
    }
    return next;
  });
}
