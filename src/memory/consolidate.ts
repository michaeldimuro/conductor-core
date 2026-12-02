import { and, eq, ne, sql, type SQL } from 'drizzle-orm';
import type { Kernel, UtilityModel } from '../contracts/kernel.js';
import type { Memory } from '../contracts/rows.js';
import type { Actor } from '../contracts/types.js';
import { memories, runs } from '../db/schema/index.js';
import { errorMessage } from '../shared/errors.js';
import { slugify } from '../shared/ids.js';
import { estimateTokens } from '../shared/util.js';
import { cosine } from './embedder.js';
import { mergeable } from './heuristics.js';
import { PROFILE_TOKEN_BUDGET, RECALL_MIN_CONFIDENCE } from './ranking.js';
import { roleCard, type Recall } from './recall.js';
import { curateSkill, type SkillDeps } from './skill-curator.js';
import type { MemoryStore } from './store.js';
import { buildSnapshot } from './snapshot.js';

const DAY = 86_400_000;
/** Nightly dedupe threshold (a little looser than the write path's). */
export const DREAM_MERGE_THRESHOLD = 0.86;
/** A procedure used / restated this often is a skill candidate. */
export const PROMOTE_THRESHOLD = 3;
/** Memories idle this long start losing importance. */
export const DECAY_AFTER_MS = 30 * DAY;
export const DECAY_FACTOR = 0.85;
/** Idle memories sink no lower than this: they rank last in recall but are never forgotten. */
export const IMPORTANCE_FLOOR = 0.08;
const MIN_DOC_BUDGET = 400;
/** A lesson an agent has relearned or relied on this often is shared with its department. */
export const SHARE_LESSON_RECURRENCE = 2;
const SHARE_MIN_CONFIDENCE = 0.6;

/** After this long unused, a memory also slowly loses confidence (CLv2: "not observed for a long time")… */
export const CONFIDENCE_IDLE_AFTER_MS = 90 * DAY;
export const CONFIDENCE_IDLE_FACTOR = 0.98;
/** …but disuse alone never pushes it out of recall: only evidence against it does. */
export const CONFIDENCE_IDLE_FLOOR = RECALL_MIN_CONFIDENCE;

/**
 * How many times a memory has been borne out: itself plus each independent confirmation
 * (restated by another run, or relied on in a run that succeeded). Being retrieved is not evidence.
 */
const evidence = (m: Memory): number => 1 + m.confirmCount;

const DREAM: Actor = { kind: 'system', id: 'dream' };
const DEDUPE_KINDS: Memory['kind'][] = ['procedural', 'semantic', 'lesson', 'episodic'];
const SNAPSHOT_KINDS: Memory['kind'][] = ['lesson', 'procedural', 'semantic', 'episodic'];

/** The nightly "dream" for one agent. */
export class Consolidator {
  constructor(
    private readonly kernel: Kernel,
    private readonly store: MemoryStore,
    private readonly recall: Recall,
    private readonly utility: UtilityModel,
    private readonly skills: () => SkillDeps | undefined,
  ) {}

  async consolidate(orgId: string, agentId: string): Promise<{ merged: number; decayed: number; promotedToSkillDrafts: number; profileTokens: number; sharedLessons: number }> {
    const agent = this.store.agent(orgId, agentId);
    await this.store.index.ready();
    const { merged, clusterSize } = this.dedupe(orgId, agentId);
    const promotedToSkillDrafts = await this.promote(orgId, agentId, clusterSize);
    const sharedLessons = await this.share(orgId, agent.deptId, agentId, clusterSize);
    const decayed = this.decay(orgId, agentId);
    const profileTokens = await this.rebuildSnapshot(orgId, agentId);
    this.kernel.audit.record({ orgId, actor: DREAM, action: 'memory.consolidated', entityKind: 'agent', entityId: agentId, data: { merged, decayed, promotedToSkillDrafts, profileTokens, sharedLessons } });
    return { merged, decayed, promotedToSkillDrafts, profileTokens, sharedLessons };
  }

  /**
   * Lessons one agent keeps relearning or relying on successfully are copied to its department, so teammates get
   * them in recall without making the same mistake first. The department write path merges a lesson
   * that is already shared, so sharing again only reinforces it.
   */
  private async share(orgId: string, deptId: string | null, agentId: string, clusterSize: Map<string, number>): Promise<number> {
    if (!deptId) return 0;
    let shared = 0;
    for (const m of this.recall.inScope(orgId, 'agent', agentId, ['lesson'])) {
      const recurrence = Math.max(evidence(m), clusterSize.get(m.id) ?? 1);
      if (recurrence < SHARE_LESSON_RECURRENCE || m.confidence < SHARE_MIN_CONFIDENCE) continue;
      try {
        await this.store.write(orgId, {
          scope: 'dept', scopeId: deptId, kind: 'lesson', content: m.content, entity: m.entity ?? undefined, taskType: m.taskType ?? undefined,
          confidence: m.confidence, importance: Math.max(m.importance, 0.6), sourceRunId: m.sourceRunId ?? undefined, author: 'dream',
        }, DREAM);
        shared += 1;
      } catch (e) {
        this.kernel.log.warn({ orgId, agentId, memoryId: m.id, err: errorMessage(e) }, 'could not share a lesson with the department');
      }
    }
    return shared;
  }

  /** Dedupe/compress: near-duplicates of the same kind (and entity) collapse into the richest one. */
  private dedupe(orgId: string, agentId: string): { merged: number; clusterSize: Map<string, number> } {
    const { db, clock } = this.kernel;
    const all = this.recall.inScope(orgId, 'agent', agentId, DEDUPE_KINDS);
    const vectors = this.store.index.vectors(all.map((m) => m.rowid));
    const clusterSize = new Map<string, number>();
    let merged = 0;
    const now = clock.now();
    for (const kind of DEDUPE_KINDS) {
      // Richest first so the survivor of each cluster is the best text.
      const group = all.filter((m) => m.kind === kind).sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.content.length - a.content.length || a.createdAt - b.createdAt);
      const gone = new Set<number>();
      for (const [i, keep] of group.entries()) {
        if (gone.has(keep.rowid)) continue;
        const kv = vectors.get(keep.rowid);
        if (!kv) continue;
        const dupes = group.slice(i + 1).filter((m) => {
          if (gone.has(m.rowid) || (m.entity ?? null) !== (keep.entity ?? null)) return false;
          // Episodes of different runs are history, not duplicates, unless they are the same text.
          const threshold = kind === 'episodic' ? 0.97 : DREAM_MERGE_THRESHOLD;
          const mv = vectors.get(m.rowid);
          return mv !== undefined && cosine(kv, mv) >= threshold && mergeable(keep.content, m.content);
        });
        clusterSize.set(keep.id, 1 + dupes.length);
        if (dupes.length === 0) continue;
        this.kernel.sqlite.transaction(() => {
          db.update(memories)
            .set({
              confidence: Math.max(keep.confidence, ...dupes.map((d) => d.confidence)),
              importance: Math.max(keep.importance, ...dupes.map((d) => d.importance)),
              useCount: keep.useCount + dupes.reduce((s, d) => s + d.useCount, 0),
              // Each collapsed duplicate was the same thing learned again.
              confirmCount: keep.confirmCount + dupes.reduce((s, d) => s + d.confirmCount + 1, 0),
              lastUsedAt: Math.max(keep.lastUsedAt ?? 0, ...dupes.map((d) => d.lastUsedAt ?? 0)) || null,
              taskType: keep.taskType ?? dupes.find((d) => d.taskType)?.taskType ?? null,
              updatedAt: now,
            })
            .where(eq(memories.rowid, keep.rowid))
            .run();
          for (const d of dupes) {
            db.update(memories).set({ status: 'superseded', supersededBy: keep.id, updatedAt: now }).where(eq(memories.rowid, d.rowid)).run();
            gone.add(d.rowid);
          }
        })();
        merged += dupes.length;
        this.kernel.audit.record({ orgId, actor: DREAM, action: 'memory.updated', entityKind: 'memory', entityId: keep.id, data: { mergedDuplicates: dupes.map((d) => d.id) } });
      }
    }
    return { merged, clusterSize };
  }

  /**
   * Recurring procedural memories (borne out ≥ 3 times: restated, or relied on in successful runs) go to the skill curator,
   * which turns one into a skill only when it is a real multi-step procedure for a recurring kind of
   * task — or folds it into the skill that already covers it. A one-line rule stays a memory.
   */
  private async promote(orgId: string, agentId: string, clusterSize: Map<string, number>): Promise<number> {
    const skills = this.skills();
    if (!skills) return 0;
    let promoted = 0;
    const seen = new Set<string>();
    for (const m of this.recall.inScope(orgId, 'agent', agentId, ['procedural'])) {
      const recurrence = Math.max(evidence(m), clusterSize.get(m.id) ?? 1);
      // Without a task type there is no "kind of work" to name the procedure after.
      if (recurrence < PROMOTE_THRESHOLD || !m.taskType) continue;
      const key = slugify(m.taskType);
      if (seen.has(key)) continue;
      seen.add(key);
      const decision = await curateSkill(this.kernel, this.utility, skills, {
        orgId,
        agentId,
        runId: m.sourceRunId ?? undefined,
        title: m.taskType,
        taskType: m.taskType,
        steps: [{ kind: 'assistant', text: m.content }],
        succeeded: true,
        signals: ['recurring_memory'],
        recurrence,
        usedSkillIds: [],
        history: [],
        lessons: [m.content],
      });
      if (decision.applied) promoted += 1;
    }
    return promoted;
  }

  /**
   * Idle memories lose importance so fresher, more useful ones rank first, and after a long idle spell
   * a little confidence too — but an agent remembers everything: nothing is ever forgotten by disuse,
   * and disuse alone never drops a memory out of recall. Pinned and always-on kinds are exempt.
   */
  private decay(orgId: string, agentId: string): number {
    const { db, clock } = this.kernel;
    const now = clock.now();
    let decayed = 0;
    for (const m of this.recall.inScope(orgId, 'agent', agentId, DEDUPE_KINDS)) {
      if (m.pinned) continue;
      const idle = now - (m.lastUsedAt ?? m.createdAt);
      if (idle < DECAY_AFTER_MS) continue;
      // At most one decay step per night, even if the job runs twice.
      if (now - m.updatedAt < 20 * 3_600_000) continue;
      const importance = m.importance <= IMPORTANCE_FLOOR ? m.importance : Math.max(IMPORTANCE_FLOOR, m.importance * DECAY_FACTOR);
      const confidence = m.kind !== 'episodic' && idle >= CONFIDENCE_IDLE_AFTER_MS && m.confidence > CONFIDENCE_IDLE_FLOOR
        ? Math.max(CONFIDENCE_IDLE_FLOOR, m.confidence * CONFIDENCE_IDLE_FACTOR)
        : m.confidence;
      if (importance === m.importance && confidence === m.confidence) continue;
      db.update(memories).set({ importance, confidence, updatedAt: now }).where(eq(memories.rowid, m.rowid)).run();
      decayed += 1;
    }
    return decayed;
  }

  /**
   * Rebuild MEMORY.md as the agent's snapshot of what it knows. Standing rules carry over (what no
   * longer fits is archived as procedural memories, so nothing is lost); the rest is distilled from
   * the agent's own memories. Returns the size of the always-on profile.
   */
  private async rebuildSnapshot(orgId: string, agentId: string): Promise<number> {
    const { db, clock } = this.kernel;
    const agent = this.store.agent(orgId, agentId);
    const doc = this.recall.getProfileDoc(orgId, agentId);
    const header = estimateTokens('\n\n## Who you are and what you know (your MEMORY.md)\n');
    const budget = Math.max(MIN_DOC_BUDGET, PROFILE_TOKEN_BUDGET - estimateTokens(roleCard(agent)) - header - 8);
    const mine = this.recall.inScope(orgId, 'agent', agentId, SNAPSHOT_KINDS);
    const count = (table: typeof memories | typeof runs, where: SQL | undefined): number => db.select({ n: sql<number>`count(*)` }).from(table).where(where).get()?.n ?? 0;
    const counts = {
      memories: count(memories, and(eq(memories.orgId, orgId), eq(memories.scope, 'agent'), eq(memories.scopeId, agentId), ne(memories.status, 'forgotten'))),
      runs: count(runs, and(eq(runs.orgId, orgId), eq(runs.agentId, agentId))),
    };
    const snap = await buildSnapshot(this.kernel, this.utility, { orgId, agentName: agent.name, doc, memories: mine, counts, budgetTokens: budget, now: clock.now() });
    for (const line of snap.dropped.filter((l) => l.length >= 3)) {
      try {
        await this.store.write(orgId, { scope: 'agent', scopeId: agentId, kind: 'procedural', content: line.slice(0, 7900), confidence: 0.8, importance: 0.6, author: 'dream' }, DREAM);
      } catch (e) {
        this.kernel.log.warn({ orgId, agentId, err: errorMessage(e) }, 'could not archive a standing rule dropped from MEMORY.md');
      }
    }
    // Nothing learned and nothing to carry over: leave an empty file empty.
    if ((mine.length > 0 || doc.trim()) && snap.doc !== doc) this.recall.setProfileDoc(orgId, agentId, snap.doc, DREAM);
    return estimateTokens(this.recall.profile(orgId, agentId));
  }
}
