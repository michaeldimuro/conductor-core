import { index, integer, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

/**
 * The memory graph: typed relations between entities the org deals with
 * (people, companies, listings, vendors, systems). One row per
 * subject —relation→ object; restating a relation reinforces it, and a
 * superseded one is kept with `status = 'superseded'` for the history.
 * Entity names are stored lowercased (`*_key`) for matching, as given for display.
 */
export const memoryEdges = sqliteTable(
  'memory_edges',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull(),
    subject: text('subject').notNull(),
    subjectKey: text('subject_key').notNull(),
    relation: text('relation').notNull(),
    object: text('object').notNull(),
    objectKey: text('object_key').notNull(),
    /** Why it is believed: a short note or quote. */
    note: text('note').notNull().default(''),
    confidence: real('confidence').notNull().default(0.7),
    /** Times it was stated again (reinforcement). */
    mentions: integer('mentions').notNull().default(1),
    status: text('status', { enum: ['active', 'superseded'] }).notNull().default('active'),
    sourceRunId: text('source_run_id'),
    authorKind: text('author_kind').notNull(),
    authorId: text('author_id').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('memory_edges_triple').on(t.orgId, t.subjectKey, t.relation, t.objectKey),
    index('memory_edges_subject').on(t.orgId, t.subjectKey, t.status),
    index('memory_edges_object').on(t.orgId, t.objectKey, t.status),
  ],
);
