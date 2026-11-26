import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core';
import { organizations } from './org.js';

export const MEETING_STATUSES = ['live', 'ended'] as const;
export type MeetingStatus = (typeof MEETING_STATUSES)[number];

/** Something an agent agreed to do in a meeting; becomes a tracked issue when the meeting ends (unless dropped). */
export interface MeetingActionItem {
  id: string;
  agentId: string;
  title: string;
  detail: string;
  status: 'proposed' | 'dropped' | 'created';
  issueId: string | null;
  createdAt: number;
}

/** A live voice (or typed) meeting between the owner and one or more agents. */
export const meetings = sqliteTable(
  'meetings',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull().references(() => organizations.id),
    title: text('title').notNull(),
    agentIds: text('agent_ids', { mode: 'json' }).$type<string[]>().notNull(),
    status: text('status', { enum: MEETING_STATUSES }).notNull().default('live'),
    /** Written when the meeting ends. */
    summary: text('summary'),
    actionItems: text('action_items', { mode: 'json' }).$type<MeetingActionItem[]>().notNull().default([]),
    costMicroUsd: integer('cost_micro_usd').notNull().default(0),
    startedAt: integer('started_at').notNull(),
    endedAt: integer('ended_at'),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [index('meeting_org_idx').on(t.orgId, t.startedAt)],
);

export const MEETING_TURN_STATUSES = ['done', 'working', 'failed'] as const;

/**
 * One utterance. `speaker` is `owner` or an agent id. `source` says who wrote an agent line:
 * `live` — the fast conversational model speaking as the agent; `run` — a real agent run that was handed the question.
 */
export const meetingTurns = sqliteTable(
  'meeting_turns',
  {
    id: text('id').primaryKey(),
    meetingId: text('meeting_id').notNull().references(() => meetings.id, { onDelete: 'cascade' }),
    orgId: text('org_id').notNull(),
    speaker: text('speaker').notNull(),
    source: text('source', { enum: ['owner', 'live', 'run'] }).notNull(),
    text: text('text').notNull(),
    status: text('status', { enum: MEETING_TURN_STATUSES }).notNull().default('done'),
    runId: text('run_id'),
    error: text('error'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('meeting_turn_idx').on(t.meetingId, t.createdAt)],
);
