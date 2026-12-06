import { and, desc, eq, gte, inArray, isNotNull, notInArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import { runs, skillUsages, skills } from '../db/schema/index.js';
import type { SkillService } from '../contracts/services.js';
import type { Skill } from '../contracts/rows.js';
import { SYSTEM } from '../contracts/types.js';
import { errorMessage } from '../shared/errors.js';
import { parseInput } from './authoring.js';
import { restoreVersion } from './lifecycle.js';
import { authorAgentId, isImported, type SkillCtx } from './store.js';
import { isBundled } from './bundled.js';

export const STALE_AFTER_MS = 60 * 24 * 60 * 60 * 1000;
/** A draft that never went live (it lost its eval, or was never worth one) is retired after this. */
export const UNPROVEN_DRAFT_AFTER_MS = 14 * 24 * 60 * 60 * 1000;
const MIN_USES = 5;
const REGRESSION_POINTS = 20;
const EDITED_WINDOW = 5;
const EDITED_THRESHOLD = 3;
/** How far back the baseline for a first version reaches: the same agents' runs that did not load it. */
const BASELINE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** Runs that are not work: chat turns and sandboxed eval replays. */
const NON_WORK_TRIGGERS = ['chat', 'system'] as const;

const usageSchema = z.object({
  orgId: z.string().min(1),
  runId: z.string().min(1),
  agentId: z.string().min(1),
  skillIds: z.array(z.string().min(1)).max(200),
  success: z.boolean().nullable(),
  humanEdited: z.boolean().optional(),
  costUsd: z.number().min(0),
  steps: z.number().int().min(0),
});

interface VersionStats {
  graded: number;
  successes: number;
}

function versionStats(ctx: SkillCtx, skillId: string): Map<number, VersionStats> {
  const rows = ctx.kernel.db
    .select({
      version: skillUsages.version,
      graded: sql<number>`sum(case when ${skillUsages.success} is not null then 1 else 0 end)`,
      successes: sql<number>`sum(case when ${skillUsages.success} = 1 then 1 else 0 end)`,
    })
    .from(skillUsages)
    .where(eq(skillUsages.skillId, skillId))
    .groupBy(skillUsages.version)
    .all();
  return new Map(rows.map((r) => [r.version, { graded: Number(r.graded), successes: Number(r.successes) }]));
}

const pct = (s: VersionStats): number => Math.round((s.successes / s.graded) * 100);

/**
 * Decide whether the current version regressed:
 *  - ≥ 5 graded uses and a success rate ≥ 20 points below the previous
 *    version's (the nearest earlier version that has graded uses), or
 *  - ≥ 3 of its last 5 uses had their output edited by a human.
 * Restored versions are never auto-reverted again.
 */
function regression(ctx: SkillCtx, skill: Skill): { toVersion: number; reason: string; data: Record<string, unknown> } | null {
  if (skill.version < 2 || skill.status !== 'active') return null;
  // A version that restores earlier content (a rollback or a previous auto-revert) is the known-good
  // fallback: reverting it again would only flap back to the version that was just judged worse.
  if (ctx.store.versions(skill.id).some((v) => v.version < skill.version && v.contentHash === skill.contentHash)) return null;
  const stats = versionStats(ctx, skill.id);
  const cur = stats.get(skill.version);
  if (cur && cur.graded >= MIN_USES) {
    for (let v = skill.version - 1; v >= 1; v--) {
      const prev = stats.get(v);
      if (!prev || prev.graded === 0) continue;
      const drop = pct(prev) - pct(cur);
      if (drop >= REGRESSION_POINTS) {
        return { toVersion: v, reason: 'success_rate_regressed', data: { currentRate: pct(cur), previousRate: pct(prev), uses: cur.graded } };
      }
      break;
    }
  }
  const recent = ctx.kernel.db
    .select({ humanEdited: skillUsages.humanEdited })
    .from(skillUsages)
    .where(and(eq(skillUsages.skillId, skill.id), eq(skillUsages.version, skill.version)))
    .orderBy(desc(skillUsages.id))
    .limit(EDITED_WINDOW)
    .all();
  const edited = recent.filter((r) => r.humanEdited).length;
  if (edited >= EDITED_THRESHOLD) return { toVersion: skill.version - 1, reason: 'human_edited_outcomes', data: { edited, window: recent.length } };
  return null;
}

/** Record a run's outcome for the skills it loaded; auto-revert a version that regressed. */
export async function recordUsage(ctx: SkillCtx, raw: Parameters<SkillService['recordUsage']>[0]): Promise<void> {
  const input = parseInput(usageSchema, raw, 'skill usage');
  const { kernel } = ctx;
  const now = kernel.clock.now();
  const recorded: string[] = [];

  for (const skillId of new Set(input.skillIds)) {
    let skill: Skill;
    try {
      skill = ctx.store.getVisible(input.orgId, skillId);
    } catch {
      kernel.log.warn({ skillId, orgId: input.orgId }, 'skill usage ignored: skill not visible to this org');
      continue;
    }
    kernel.db.transaction((tx) => {
      tx.insert(skillUsages)
        .values({ skillId, orgId: input.orgId, version: skill.version, runId: input.runId, agentId: input.agentId, success: input.success, humanEdited: input.humanEdited ?? false, costUsd: input.costUsd, steps: input.steps, ts: now })
        .run();
      tx.update(skills)
        .set({ useCount: sql`${skills.useCount} + 1`, successCount: sql`${skills.successCount} + ${input.success === true ? 1 : 0}`, lastUsedAt: now })
        .where(eq(skills.id, skillId))
        .run();
    });
    recorded.push(skillId);
  }
  ctx.loaded.delete(input.runId);

  await revertRegressed(ctx, recorded, input.runId);
}

/** The same agents' graded work runs, over the baseline window, that did not load this skill. */
function baselineStats(ctx: SkillCtx, skill: Skill): VersionStats {
  const { db, clock } = ctx.kernel;
  const agents = db.selectDistinct({ agentId: skillUsages.agentId }).from(skillUsages).where(eq(skillUsages.skillId, skill.id)).all().map((r) => r.agentId);
  if (agents.length === 0) return { graded: 0, successes: 0 };
  const loaded = db.select({ runId: skillUsages.runId }).from(skillUsages).where(eq(skillUsages.skillId, skill.id));
  const row = db
    .select({
      graded: sql<number>`count(*)`,
      successes: sql<number>`sum(case when json_extract(${runs.grade}, '$.success') = 1 then 1 else 0 end)`,
    })
    .from(runs)
    .where(and(
      inArray(runs.agentId, agents), isNotNull(runs.grade), gte(runs.createdAt, clock.now() - BASELINE_WINDOW_MS),
      notInArray(runs.trigger, [...NON_WORK_TRIGGERS]), notInArray(runs.id, loaded),
      ...(skill.orgId ? [eq(runs.orgId, skill.orgId)] : []),
    ))
    .get();
  return { graded: Number(row?.graded ?? 0), successes: Number(row?.successes ?? 0) };
}

/**
 * The rule for a skill with no earlier version to fall back to (a first version: new imports, new
 * agent-written skills). It is held to the same agents' own work without it:
 *  - ≥ 5 graded uses and a success rate ≥ 20 points below their runs that did not load it
 *    (over the last 30 days, with ≥ 5 such runs), or
 *  - ≥ 3 of its last 5 uses had their output edited by a human.
 */
export function firstVersionRegression(ctx: SkillCtx, skill: Skill): { reason: string; data: Record<string, unknown> } | null {
  if (skill.version !== 1 || skill.status !== 'active') return null;
  const cur = versionStats(ctx, skill.id).get(1);
  if (cur && cur.graded >= MIN_USES) {
    const base = baselineStats(ctx, skill);
    if (base.graded >= MIN_USES) {
      const drop = pct(base) - pct(cur);
      if (drop >= REGRESSION_POINTS) return { reason: 'below_baseline', data: { currentRate: pct(cur), baselineRate: pct(base), uses: cur.graded, baselineRuns: base.graded } };
    }
  }
  const recent = ctx.kernel.db
    .select({ humanEdited: skillUsages.humanEdited })
    .from(skillUsages)
    .where(and(eq(skillUsages.skillId, skill.id), eq(skillUsages.version, 1)))
    .orderBy(desc(skillUsages.id))
    .limit(EDITED_WINDOW)
    .all();
  const edited = recent.filter((r) => r.humanEdited).length;
  if (edited >= EDITED_THRESHOLD) return { reason: 'human_edited_outcomes', data: { edited, window: recent.length } };
  return null;
}

const SET_ASIDE_WHY: Record<string, string> = {
  below_baseline: 'runs that loaded it did clearly worse than the same agents\' work without it',
  human_edited_outcomes: 'reviewers kept correcting the results of runs that loaded it',
};

/** A first version that regressed has nothing to revert to: it is set aside (quarantined) and the owner is told. */
function setAside(ctx: SkillCtx, skill: Skill, hit: { reason: string; data: Record<string, unknown> }, runId: string): void {
  const { kernel } = ctx;
  ctx.writer.changeStatus(skill, 'quarantined', SYSTEM, hit.reason, hit.data);
  kernel.audit.record({ orgId: skill.orgId, actor: SYSTEM, action: 'skill.set_aside', entityKind: 'skill', entityId: skill.id, runId, data: { name: skill.name, scope: skill.scope, source: skill.source, reason: hit.reason, ...hit.data } });
  kernel.bus.emit('notification', {
    orgId: skill.orgId,
    kind: 'skill',
    title: `Skill set aside: ${skill.name}`,
    body: `The ${skill.scope} skill "${skill.name}"${isImported(skill) ? ` (imported from ${skill.source})` : ''} was taken out of use: ${SET_ASIDE_WHY[hit.reason] ?? hit.reason}. Patching it puts it back; you can also re-activate it from the Skills page.`,
    data: { skillId: skill.id, reason: hit.reason, ...hit.data },
  });
}

/**
 * Re-check the regression rules for each skill: a regressed version is restored to the previous one,
 * and a regressed first version is set aside. Returns the ids taken out of use.
 */
async function revertRegressed(ctx: SkillCtx, skillIds: string[], runId: string): Promise<string[]> {
  const { kernel } = ctx;
  const reverted: string[] = [];
  for (const skillId of skillIds) {
    await ctx.git.exclusive(async () => {
      const skill = ctx.store.get(skillId);
      const first = firstVersionRegression(ctx, skill);
      if (first) {
        try {
          setAside(ctx, skill, first, runId);
          reverted.push(skillId);
        } catch (e) {
          kernel.log.error({ skillId, err: errorMessage(e) }, 'could not set aside a regressed skill');
        }
        return;
      }
      const hit = regression(ctx, skill);
      if (!hit) return;
      try {
        const restored = await restoreVersion(ctx, skill, hit.toVersion, SYSTEM, {
          change: 'revert',
          message: `auto-revert ${skill.name} v${skill.version} → v${hit.toVersion} (${hit.reason})`,
          extraAudit: { reason: hit.reason, ...hit.data },
        });
        kernel.audit.record({
          orgId: skill.orgId,
          actor: SYSTEM,
          action: 'skill.reverted',
          entityKind: 'skill',
          entityId: skill.id,
          runId,
          data: { name: skill.name, fromVersion: skill.version, restoredVersion: hit.toVersion, newVersion: restored.version, reason: hit.reason, ...hit.data },
        });
        reverted.push(skillId);
      } catch (e) {
        kernel.log.error({ skillId, err: errorMessage(e) }, 'skill auto-revert failed');
      }
    });
  }
  return reverted;
}

const reviewSchema = z.object({ orgId: z.string().min(1), runId: z.string().min(1), success: z.boolean(), humanEdited: z.boolean() });

/**
 * The review verdict on a run arrived after its usages were recorded (reflection runs before
 * review): correct their outcome and re-check the regression rule, so "a human edited the result"
 * and a post-review success-rate drop can auto-revert the version.
 */
export async function recordReview(ctx: SkillCtx, raw: Parameters<NonNullable<SkillService['recordReview']>>[0]): Promise<{ updated: string[]; reverted: string[] }> {
  const input = parseInput(reviewSchema, raw, 'skill review outcome');
  const { db } = ctx.kernel;
  const rows = db
    .select()
    .from(skillUsages)
    .where(and(eq(skillUsages.runId, input.runId), eq(skillUsages.orgId, input.orgId)))
    .all();
  const updated = new Set<string>();
  for (const row of rows) {
    if (row.success === input.success && row.humanEdited === input.humanEdited) continue;
    const delta = (input.success ? 1 : 0) - (row.success === true ? 1 : 0);
    db.transaction((tx) => {
      tx.update(skillUsages).set({ success: input.success, humanEdited: input.humanEdited }).where(eq(skillUsages.id, row.id)).run();
      if (delta !== 0) tx.update(skills).set({ successCount: sql`max(0, ${skills.successCount} + ${delta})` }).where(eq(skills.id, row.skillId)).run();
    });
    updated.add(row.skillId);
  }
  const reverted = await revertRegressed(ctx, [...updated], input.runId);
  return { updated: [...updated], reverted };
}

/**
 * Delete: active/draft skills unused for 60 days (by `last_used_at`, falling
 * back to `updated_at`), agent-written drafts that never went live within 14
 * days, and skills superseded by a byte-identical active copy in a wider scope
 * of the same org (a promotion that made the narrower copy redundant).
 * Skills left in the old `deprecated` status are deleted on the way in.
 */
export async function retireStale(ctx: SkillCtx, now?: number): Promise<string[]> {
  const at = now ?? ctx.kernel.clock.now();
  const retired: string[] = [];
  const legacy = ctx.kernel.db.select().from(skills).where(sql`${skills.status} = 'deprecated'`).all() as Skill[];
  for (const skill of legacy) {
    await ctx.git.exclusive(() => ctx.writer.remove(skill, SYSTEM, 'deprecated status removed'));
    retired.push(skill.id);
  }
  const live = ctx.kernel.db
    .select()
    .from(skills)
    .where(inArray(skills.status, ['active', 'draft']))
    .all();
  const wider = (s: Skill): Skill | undefined =>
    live.find(
      (o) =>
        o.id !== s.id && o.status === 'active' && o.name === s.name && o.contentHash === s.contentHash && o.orgId === s.orgId && o.source === `promoted:${s.id}` && (s.scope === 'agent' || (s.scope === 'dept' && o.scope === 'org')),
    );
  for (const skill of live) {
    // Skills that ship with Conductor stay installed however rarely they are used.
    if (isBundled(skill)) continue;
    const idleSince = skill.lastUsedAt ?? skill.updatedAt;
    const unproven = skill.status === 'draft' && authorAgentId(skill.author) !== null && skill.useCount === 0 && at - skill.updatedAt >= UNPROVEN_DRAFT_AFTER_MS;
    const stale = unproven || at - idleSince >= STALE_AFTER_MS;
    const by = stale ? undefined : skill.status === 'active' && skill.scope !== 'org' && skill.scope !== 'global' ? wider(skill) : undefined;
    if (!stale && !by) continue;
    const reason = unproven ? 'unproven_draft' : stale ? 'unused_60_days' : 'superseded';
    await ctx.git.exclusive(() => ctx.writer.remove(ctx.store.get(skill.id), SYSTEM, reason, stale ? { idleSince } : { supersededBy: by?.id }));
    retired.push(skill.id);
  }
  return retired;
}
