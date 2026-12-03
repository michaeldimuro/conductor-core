import { sqliteTable, text, integer, real, index, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { organizations } from './org.js';

/** A machine-checkable acceptance check on an issue (see work/checks). */
export type IssueCheck =
  | { kind: 'artifact'; label: string; pattern?: string }
  | { kind: 'tracker'; label: string; tracker: string; stages?: string[]; min?: number }
  | { kind: 'children_done'; label: string }
  | { kind: 'evidence'; label: string };

/** A goal measured from a tracker: the sum of a numeric field (or the record count) over some stages. */
export interface GoalMetricSource {
  trackerId: string;
  /** Numeric field to sum; omit to count records. */
  field?: string;
  /** Only records in these stages (default: all). */
  stages?: string[];
}

export const goals = sqliteTable(
  'goals',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull().references(() => organizations.id),
    parentGoalId: text('parent_goal_id'),
    /** org | dept | agent — the level of the tree this goal sits at. */
    level: text('level', { enum: ['org', 'dept', 'agent'] }).notNull().default('org'),
    deptId: text('dept_id'),
    ownerAgentId: text('owner_agent_id'),
    title: text('title').notNull(),
    description: text('description').notNull().default(''),
    successMetric: text('success_metric').notNull().default(''),
    target: text('target').notNull().default(''),
    /** Relative weight used to order agent inboxes. */
    weight: real('weight').notNull().default(1),
    due: integer('due'),
    /** Measurable target: progress runs from `startValue` to `targetValue` (either direction), in `unit`. */
    unit: text('unit').notNull().default(''),
    startValue: real('start_value'),
    targetValue: real('target_value'),
    currentValue: real('current_value'),
    metricUpdatedAt: integer('metric_updated_at'),
    /** When set, `currentValue` = `startValue` + this roll-up of a tracker, kept current as records change. */
    metricSource: text('metric_source', { mode: 'json' }).$type<GoalMetricSource | null>(),
    status: text('status', { enum: ['proposed', 'active', 'achieved', 'abandoned'] }).notNull().default('active'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [index('goal_org_idx').on(t.orgId), index('goal_parent_idx').on(t.parentGoalId)],
);

export const projects = sqliteTable(
  'projects',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull().references(() => organizations.id),
    goalId: text('goal_id'),
    name: text('name').notNull(),
    workspacePath: text('workspace_path'),
    budgetUsd: real('budget_usd'),
    status: text('status', { enum: ['active', 'archived'] }).notNull().default('active'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [index('project_org_idx').on(t.orgId)],
);

/**
 * `blocked` waits on something that has to happen (the owner, an agent, an approval, the outside world);
 * `scheduled` waits only for a time to come: `blocked_reason` holds its `waiting_until:` date and the
 * runtime reopens it then. Nobody can move it sooner except by rescheduling or reopening it by hand.
 */
export const ISSUE_STATUSES = ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'blocked', 'scheduled', 'cancelled'] as const;
export type IssueStatus = (typeof ISSUE_STATUSES)[number];

export const issues = sqliteTable(
  'issues',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull().references(() => organizations.id),
    /** Human-friendly per-org sequence number (ACME-12). */
    number: integer('number').notNull(),
    goalId: text('goal_id'),
    projectId: text('project_id'),
    title: text('title').notNull(),
    body: text('body').notNull().default(''),
    /** CrewAI task `expected_output`. */
    expectedOutput: text('expected_output').notNull().default(''),
    /** Free-form task type used to group repeated work for scorecards/skills. */
    taskType: text('task_type'),
    assigneeAgentId: text('assignee_agent_id'),
    /** Who reviews work moved to in_review (agent id) — null means the owner. */
    reviewerAgentId: text('reviewer_agent_id'),
    creatorKind: text('creator_kind', { enum: ['human', 'agent', 'system'] }).notNull().default('human'),
    creatorId: text('creator_id'),
    status: text('status', { enum: ISSUE_STATUSES }).notNull().default('backlog'),
    blockedReason: text('blocked_reason'),
    /** 0 urgent · 1 high · 2 normal · 3 low */
    priority: integer('priority').notNull().default(2),
    parentIssueId: text('parent_issue_id'),
    /** Issue ids that must be done before this one can start. */
    blockedBy: text('blocked_by', { mode: 'json' }).$type<string[]>().notNull().default([]),
    /** run id holding the atomic checkout, or NULL. */
    checkoutLock: text('checkout_lock'),
    checkoutAt: integer('checkout_at'),
    labels: text('labels', { mode: 'json' }).$type<string[]>().notNull().default([]),
    playbookId: text('playbook_id'),
    /** Deadline (epoch ms). Overdue and due-soon work is taken first. */
    due: integer('due'),
    /** Acceptance checks that must pass before the issue can be reported done. */
    checks: text('checks', { mode: 'json' }).$type<IssueCheck[]>().notNull().default([]),
    /** Reviewer verdict used by outcome grading: accepted | edited | rejected. */
    reviewOutcome: text('review_outcome', { enum: ['accepted', 'edited', 'rejected'] }),
    reworkCount: integer('rework_count').notNull().default(0),
    closedAt: integer('closed_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('issue_org_status_idx').on(t.orgId, t.status),
    index('issue_assignee_idx').on(t.assigneeAgentId, t.status),
    index('issue_parent_idx').on(t.parentIssueId),
    index('issue_goal_idx').on(t.goalId),
    /** Per-org issue numbers are unique (ACME-12 names exactly one issue). */
    uniqueIndex('issue_org_number_uq').on(t.orgId, t.number),
  ],
);

export const comments = sqliteTable(
  'comments',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull().references(() => organizations.id),
    issueId: text('issue_id').notNull().references(() => issues.id),
    parentCommentId: text('parent_comment_id'),
    authorKind: text('author_kind', { enum: ['human', 'agent', 'system'] }).notNull(),
    authorId: text('author_id'),
    runId: text('run_id'),
    body: text('body').notNull(),
    /** Agent ids @mentioned in the body. */
    mentions: text('mentions', { mode: 'json' }).$type<string[]>().notNull().default([]),
    attachments: text('attachments', { mode: 'json' })
      .$type<Array<{ name: string; path: string; mime?: string }>>()
      .notNull()
      .default([]),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('comment_issue_idx').on(t.issueId, t.createdAt), index('comment_org_idx').on(t.orgId)],
);

/** Per-agent read cursor so the inbox only surfaces new comments/mentions. */
export const inboxCursors = sqliteTable('inbox_cursors', {
  agentId: text('agent_id').primaryKey(),
  orgId: text('org_id').notNull(),
  lastSeenAt: integer('last_seen_at').notNull().default(0),
});

export const ROUTINE_KINDS = ['recurring', 'once'] as const;
export type RoutineKind = (typeof ROUTINE_KINDS)[number];

/**
 * Scheduled work for an agent: a recurring routine (cron, daemon local time) or a
 * one-off run at a future instant. When it is due the agent is woken with `prompt`
 * (pinned to `issueId` if set). A one-off is deleted once it has fired.
 */
export const routines = sqliteTable(
  'routines',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull().references(() => organizations.id),
    agentId: text('agent_id').notNull(),
    kind: text('kind', { enum: ROUTINE_KINDS }).notNull(),
    title: text('title').notNull(),
    /** What the agent is asked to do when woken. */
    prompt: text('prompt').notNull().default(''),
    issueId: text('issue_id'),
    /** Recurring only: 5-field cron, daemon local time. */
    cron: text('cron'),
    /** One-off only: when it runs (epoch ms). */
    runAt: integer('run_at'),
    status: text('status', { enum: ['active', 'paused'] }).notNull().default('active'),
    /** Next fire time; null while paused. */
    nextRunAt: integer('next_run_at'),
    lastRunAt: integer('last_run_at'),
    runCount: integer('run_count').notNull().default(0),
    creatorKind: text('creator_kind', { enum: ['human', 'agent', 'system'] }).notNull().default('human'),
    creatorId: text('creator_id'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [index('routine_org_idx').on(t.orgId), index('routine_due_idx').on(t.status, t.nextRunAt)],
);
