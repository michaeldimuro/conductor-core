import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Kernel } from '../contracts/kernel.js';
import type { Memory, Run } from '../contracts/rows.js';
import type { RunGrade } from '../contracts/types.js';
import { memories, memoryUses, type MemoryUseOutcome } from '../db/schema/index.js';
import { CONFIDENCE_CEILING, CONFIDENCE_FLOOR } from './ranking.js';

/**
 * Outcome feedback: a memory's confidence follows how the runs that relied on it turned out.
 *
 * Every run records which memories it saw (recalled into its prompt, or returned by its own
 * search). When the run is graded — and again whenever a review re-grades it — each of those
 * memories gets a small confidence change for the outcome, and a success counts as a confirmation.
 * The change applied is stored per (run, memory), so grading twice is a no-op and a re-grade swaps
 * the old change for the new one instead of stacking them.
 */

/** Kinds whose confidence responds to outcomes. Episodes are history; profile/owner docs are standing. */
const RESPONSIVE_KINDS: ReadonlySet<Memory['kind']> = new Set(['lesson', 'procedural', 'semantic']);

/** Confidence change per outcome. Guidance (lessons, procedures) answers for corrected work more than facts do. */
export const OUTCOME_DELTA: Record<MemoryUseOutcome, { guidance: number; fact: number }> = {
  success: { guidance: 0.04, fact: 0.02 },
  corrected: { guidance: -0.1, fact: -0.04 },
  failed: { guidance: -0.03, fact: -0.01 },
  none: { guidance: 0, fact: 0 },
};

/** What a grade says about the memories the run relied on. */
export function outcomeOf(run: Pick<Run, 'status'>, grade: RunGrade): MemoryUseOutcome {
  if (grade.reviewOutcome === 'edited' || grade.reviewOutcome === 'rejected') return 'corrected';
  if (grade.reviewOutcome === 'pending') return 'none';
  if (grade.success) return 'success';
  return run.status === 'failed' ? 'failed' : 'none';
}

export function deltaFor(kind: Memory['kind'], outcome: MemoryUseOutcome): number {
  const d = OUTCOME_DELTA[outcome];
  return kind === 'semantic' ? d.fact : d.guidance;
}

/**
 * Move a confidence by `d` within [floor, ceiling]. A rise never pulls a value that already sits
 * above the ceiling (an owner's 1.0) down, and a fall never lifts one that is below the floor.
 */
export function shift(base: number, d: number): number {
  if (d >= 0) return Math.max(base, Math.min(CONFIDENCE_CEILING, base + d));
  return Math.min(base, Math.max(CONFIDENCE_FLOOR, base + d));
}

export class MemoryOutcomes {
  constructor(private readonly kernel: Kernel) {}

  /** Note that a run saw these memories. Repeats are ignored (a recalled memory the agent also searched counts once). */
  record(orgId: string, runId: string | null | undefined, memoryIds: string[], via: 'recall' | 'search'): void {
    if (!runId || memoryIds.length === 0) return;
    const now = this.kernel.clock.now();
    const values = [...new Set(memoryIds)].map((memoryId) => ({ orgId, runId, memoryId, via, createdAt: now }));
    this.kernel.db.insert(memoryUses).values(values).onConflictDoNothing().run();
  }

  /** Memory ids a run saw. */
  usedBy(orgId: string, runId: string): string[] {
    return this.kernel.db.select({ id: memoryUses.memoryId }).from(memoryUses).where(and(eq(memoryUses.orgId, orgId), eq(memoryUses.runId, runId))).all().map((r) => r.id);
  }

  /**
   * Apply (or re-apply) a run's outcome to the memories it saw. Returns how many memories changed.
   * Pinned memories are the owner's word and never move.
   */
  apply(orgId: string, run: Pick<Run, 'id' | 'status'>, grade: RunGrade): number {
    const { db, sqlite, clock } = this.kernel;
    const outcome = outcomeOf(run, grade);
    const uses = db.select().from(memoryUses).where(and(eq(memoryUses.orgId, orgId), eq(memoryUses.runId, run.id))).all();
    if (uses.length === 0) return 0;
    const rows = db.select().from(memories).where(and(eq(memories.orgId, orgId), inArray(memories.id, uses.map((u) => u.memoryId)))).all();
    const byId = new Map(rows.map((m) => [m.id, m]));
    const now = clock.now();
    let changed = 0;
    sqlite.transaction(() => {
      for (const use of uses) {
        if (use.outcome === outcome) continue;
        const m = byId.get(use.memoryId);
        if (!m || m.pinned || !RESPONSIVE_KINDS.has(m.kind)) {
          db.update(memoryUses).set({ outcome }).where(eq(memoryUses.rowid, use.rowid)).run();
          continue;
        }
        // Undo what the previous grade applied, then apply this one, clamped.
        const base = m.confidence - use.appliedDelta;
        const next = shift(base, deltaFor(m.kind, outcome));
        const delta = next - base;
        const confirm = outcome === 'success' ? 1 : 0;
        const confirmChange = confirm - use.appliedConfirm;
        db.update(memories)
          .set({ confidence: next, confirmCount: sql`max(0, ${memories.confirmCount} + ${confirmChange})`, updatedAt: now })
          .where(eq(memories.rowid, m.rowid))
          .run();
        db.update(memoryUses).set({ outcome, appliedDelta: delta, appliedConfirm: confirm }).where(eq(memoryUses.rowid, use.rowid)).run();
        changed += 1;
      }
    })();
    return changed;
  }
}
