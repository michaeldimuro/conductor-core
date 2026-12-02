import { sqliteTable, text, integer, real, index, uniqueIndex } from 'drizzle-orm/sqlite-core';

export const MEMORY_KINDS = ['profile', 'owner_model', 'procedural', 'semantic', 'episodic', 'lesson'] as const;
export type MemoryKind = (typeof MEMORY_KINDS)[number];

export const MEMORY_SCOPES = ['org', 'dept', 'agent'] as const;
export type MemoryScope = (typeof MEMORY_SCOPES)[number];

/**
 * Typed long-term memory. Companion virtual tables (created in db/virtual.ts):
 *   memories_fts(content, entity)        — FTS5, rowid = memories.rowid
 *   memories_vec(embedding float[N])     — sqlite-vec, rowid = memories.rowid
 */
export const memories = sqliteTable(
  'memories',
  {
    rowid: integer('rowid').primaryKey({ autoIncrement: true }),
    id: text('id').notNull().unique(),
    orgId: text('org_id').notNull(),
    scope: text('scope', { enum: MEMORY_SCOPES }).notNull(),
    /** org id / dept id / agent id. */
    scopeId: text('scope_id').notNull(),
    kind: text('kind', { enum: MEMORY_KINDS }).notNull(),
    content: text('content').notNull(),
    /** Entity this fact is about (semantic memories), lowercased. */
    entity: text('entity'),
    /** Task type this applies to (procedural/lesson retrieval). */
    taskType: text('task_type'),
    importance: real('importance').notNull().default(0.5),
    confidence: real('confidence').notNull().default(0.7),
    /** Why the agent believes this. */
    sourceRunId: text('source_run_id'),
    author: text('author').notNull().default('agent'),
    /** active | review (low-confidence queue) | superseded | forgotten */
    status: text('status', { enum: ['active', 'review', 'superseded', 'forgotten'] }).notNull().default('active'),
    supersededBy: text('superseded_by'),
    /** Id of this memory in an optional external backend (Honcho, Mem0, Zep, Supermemory). */
    externalRef: text('external_ref'),
    pinned: integer('pinned', { mode: 'boolean' }).notNull().default(false),
    /** Times this memory was retrieved into a run or a search (relevance, not proof it helped). */
    useCount: integer('use_count').notNull().default(0),
    /** Independent confirmations: restated by a later run, or relied on in a run that succeeded. */
    confirmCount: integer('confirm_count').notNull().default(0),
    lastUsedAt: integer('last_used_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('memory_scope_idx').on(t.orgId, t.scope, t.scopeId, t.status),
    index('memory_kind_idx').on(t.orgId, t.kind, t.status),
    index('memory_entity_idx').on(t.orgId, t.entity),
  ],
);

export const MEMORY_USE_VIA = ['recall', 'search'] as const;
export const MEMORY_USE_OUTCOMES = ['success', 'corrected', 'failed', 'none'] as const;
export type MemoryUseOutcome = (typeof MEMORY_USE_OUTCOMES)[number];

/**
 * Which memories a run saw (recalled into its prompt, or returned by its own search), and the
 * confidence change its outcome applied to each. Storing the applied change makes outcome feedback
 * idempotent and reversible: a later review re-grade swaps the old change for the new one.
 */
export const memoryUses = sqliteTable(
  'memory_uses',
  {
    rowid: integer('rowid').primaryKey({ autoIncrement: true }),
    orgId: text('org_id').notNull(),
    runId: text('run_id').notNull(),
    memoryId: text('memory_id').notNull(),
    via: text('via', { enum: MEMORY_USE_VIA }).notNull(),
    /** Outcome last applied (null until the run is graded). */
    outcome: text('outcome', { enum: MEMORY_USE_OUTCOMES }),
    /** Confidence change last applied (after clamping), so it can be reversed exactly. */
    appliedDelta: real('applied_delta').notNull().default(0),
    /** 1 when this use counted as a confirmation. */
    appliedConfirm: integer('applied_confirm').notNull().default(0),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('memory_uses_run_memory').on(t.runId, t.memoryId),
    index('memory_uses_memory_idx').on(t.memoryId),
  ],
);

/** FTS5-searchable run summaries (Hermes-style session search). */
export const sessionSummaries = sqliteTable(
  'session_summaries',
  {
    rowid: integer('rowid').primaryKey({ autoIncrement: true }),
    runId: text('run_id').notNull().unique(),
    orgId: text('org_id').notNull(),
    agentId: text('agent_id').notNull(),
    issueId: text('issue_id'),
    summary: text('summary').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('session_summary_agent_idx').on(t.orgId, t.agentId)],
);
