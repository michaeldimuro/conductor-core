import { sqliteTable, text, integer, index, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { organizations } from './org.js';

/**
 * Trackers: the organization's own structured workspace, shaped by its agents.
 *
 * A tracker is a typed collection (deals, pickups, prospects, offers…) with
 * fields, an ordered list of stages, records, and a timeline per record
 * (messages sent and received, offers, notes, stage moves). The dashboard
 * renders every active tracker as its own page — pipeline, table and stat
 * tiles — so the operating model an org settles into becomes visible without
 * anybody hand-building a UI. Agents define and evolve trackers through the
 * `conductor-tasks` tools; the owner can do the same from the dashboard.
 */

/**
 * `image` holds one picture URL and `images` an ordered list of them: the
 * dashboard renders both as pictures (a thumbnail on pipeline cards, a gallery
 * on the record), never as links. `longtext` renders as Markdown, images included.
 */
export const TRACKER_FIELD_TYPES = ['text', 'longtext', 'number', 'money', 'percent', 'date', 'url', 'email', 'phone', 'select', 'boolean', 'agent', 'issue', 'image', 'images'] as const;
export type TrackerFieldType = (typeof TRACKER_FIELD_TYPES)[number];

export interface TrackerField {
  key: string;
  label: string;
  type: TrackerFieldType;
  /** Allowed values of a `select` field. */
  options?: string[];
  /** Shown as a column in the table and on pipeline cards. */
  showInList?: boolean;
  /** Numeric fields: how the stat tiles roll it up. */
  rollup?: 'sum' | 'avg' | 'none';
  description?: string;
  /** Hidden fields keep their data but are not shown or accepted for new writes. */
  hidden?: boolean;
}

export const STAGE_TONES = ['neutral', 'info', 'good', 'warn', 'bad'] as const;
export type StageTone = (typeof STAGE_TONES)[number];

export interface TrackerStage {
  key: string;
  label: string;
  tone?: StageTone;
  /** A closed stage ends a record's journey (won, sold, lost): it leaves the open pipeline. */
  closed?: boolean;
}

export const trackers = sqliteTable(
  'trackers',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull().references(() => organizations.id),
    slug: text('slug').notNull(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    /** What one record is called ("deal", "prospect"). */
    itemLabel: text('item_label').notNull().default('item'),
    icon: text('icon'),
    fields: text('fields', { mode: 'json' }).$type<TrackerField[]>().notNull().default([]),
    stages: text('stages', { mode: 'json' }).$type<TrackerStage[]>().notNull().default([]),
    /** Optional goal this tracker serves; shown on the goal and used for its progress. */
    goalId: text('goal_id'),
    /** Order in the dashboard navigation. */
    position: integer('position').notNull().default(0),
    /** Listed in the sidebar (the owner pins it from Apps or its page). */
    pinned: integer('pinned', { mode: 'boolean' }).notNull().default(false),
    status: text('status', { enum: ['active', 'archived'] }).notNull().default('active'),
    creatorKind: text('creator_kind', { enum: ['human', 'agent', 'system'] }).notNull().default('human'),
    creatorId: text('creator_id'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [uniqueIndex('tracker_org_slug_idx').on(t.orgId, t.slug), index('tracker_org_idx').on(t.orgId)],
);

export const trackerRecords = sqliteTable(
  'tracker_records',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull().references(() => organizations.id),
    trackerId: text('tracker_id').notNull(),
    title: text('title').notNull(),
    stage: text('stage').notNull(),
    values: text('values', { mode: 'json' }).$type<Record<string, unknown>>().notNull().default({}),
    /** Stable key from the outside world (a listing URL, an email address) so repeated scans update instead of duplicating. */
    externalRef: text('external_ref'),
    issueId: text('issue_id'),
    ownerAgentId: text('owner_agent_id'),
    /** When the record next needs attention (a pickup time, a follow-up). */
    nextAt: integer('next_at'),
    creatorKind: text('creator_kind', { enum: ['human', 'agent', 'system'] }).notNull().default('human'),
    creatorId: text('creator_id'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    stageChangedAt: integer('stage_changed_at').notNull(),
  },
  (t) => [
    index('tracker_record_tracker_idx').on(t.trackerId, t.stage),
    uniqueIndex('tracker_record_ref_idx').on(t.trackerId, t.externalRef),
    index('tracker_record_next_idx').on(t.orgId, t.nextAt),
  ],
);

export const TRACKER_EVENT_KINDS = ['note', 'message_out', 'message_in', 'offer', 'call', 'stage', 'update', 'created'] as const;
export type TrackerEventKind = (typeof TRACKER_EVENT_KINDS)[number];

export const trackerEvents = sqliteTable(
  'tracker_events',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull().references(() => organizations.id),
    trackerId: text('tracker_id').notNull(),
    recordId: text('record_id').notNull(),
    kind: text('kind', { enum: TRACKER_EVENT_KINDS }).notNull(),
    body: text('body').notNull().default(''),
    data: text('data', { mode: 'json' }).$type<Record<string, unknown>>().notNull().default({}),
    actorKind: text('actor_kind', { enum: ['human', 'agent', 'system'] }).notNull(),
    actorId: text('actor_id'),
    runId: text('run_id'),
    /** When it happened (a message's send time may predate logging it). */
    at: integer('at').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('tracker_event_record_idx').on(t.recordId, t.at), index('tracker_event_tracker_idx').on(t.trackerId, t.at)],
);
