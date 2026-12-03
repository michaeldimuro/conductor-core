import { z } from 'zod';
import { waitFields } from './waits.js';
import { AUTONOMY } from '../../contracts/types.js';
import type { ToolDef, ToolRisk } from '../../contracts/tools.js';
import { ISSUE_STATUSES } from '../../db/schema/work.js';
import { TRACKER_SPECS } from './tracker-defs.js';
import { APP_SPECS } from './app-defs.js';
import { EVOLVE_SPECS } from './evolve-defs.js';
import { checksInput } from '../checks.js';

/**
 * The `conductor-tasks` tool catalogue. Each tool's zod schema is the single
 * source of truth: it validates the call and is rendered to the JSON Schema
 * agents see. Identity is never an argument — it comes from ToolCallContext.
 */

const issueRef = z
  .union([z.string().min(1).max(200), z.number().int().positive()])
  .describe('Issue id ("iss_…") or per-org number (12, "#12").');
const optionalIssue = issueRef.optional().describe('Issue id or number. Defaults to the issue this run is working on.');
const agentRef = z.string().min(1).max(200).describe('Agent id or slug.');
const priority = z.number().int().min(0).max(3).describe('0 urgent · 1 high · 2 normal · 3 low.');
const labels = z.array(z.string().trim().min(1).max(100)).max(50);
const title = z.string().trim().min(1).max(500);
const body = z.string().max(200_000);
const expectedOutput = z.string().max(20_000).describe('What a finished result looks like (the acceptance bar).');
const checks = checksInput.describe(
  'Acceptance checks a program evaluates before the work can be reported done: `artifact` (a file is attached, optional name glob), `tracker` (records linked to this issue land in a tracker, optionally in given stages), `children_done`, `evidence` (the report must cite a source for the criterion). ' +
  'Prefer these over prose: "the output looks good" is not a check.');
const due = z.union([z.iso.datetime({ offset: true }), z.iso.date()])
  .describe('Deadline: ISO date ("2026-12-01") or time. Overdue and due-soon work is taken first.');

const artifact = z.strictObject({
  name: z.string().trim().min(1).max(255),
  path: z.string().min(1).max(4096).describe('File path, relative to the run workspace (or absolute inside it).'),
  mime: z.string().max(200).optional(),
});

const childIssue = z.strictObject({
  title,
  body: body.optional(),
  expectedOutput: expectedOutput.optional(),
  assignee: agentRef.describe('Who does the work: yourself, one of your reports, or a peer through your lead.'),
  reviewer: agentRef.optional(),
  taskType: z.string().trim().min(1).max(200).optional(),
  priority: priority.optional(),
  labels: labels.optional(),
  due: due.optional(),
  checks: checks.optional(),
});

const empty = z.strictObject({});

export const REQUESTABLE_APPROVAL_KINDS = ['budget_raise', 'payment', 'external_send', 'publish', 'other'] as const;

interface Spec<S extends z.ZodType> {
  description: string;
  risk: ToolRisk;
  /** Lowest autonomy level that sees (and may call) the tool. */
  minAutonomy: number;
  schema: S;
}
const spec = <S extends z.ZodType>(s: Spec<S>): Spec<S> => s;

export const TOOL_SPECS = {
  inbox: spec({
    description:
      'Your work queue: assigned, workable issues (by priority, goal weight, age), issues waiting for your review verdict, plus new comments and @mentions since you last looked.',
    risk: 'read',
    minAutonomy: AUTONOMY.ASSIST,
    schema: empty,
  }),
  get_issue: spec({
    description: 'Read one issue in full, with its comment thread, child issues and blockers.',
    risk: 'read',
    minAutonomy: AUTONOMY.ASSIST,
    schema: z.strictObject({ issue: optionalIssue }),
  }),
  search_issues: spec({
    description: 'Search issues by words in the title or body. Always run this before creating an issue, to avoid duplicates.',
    risk: 'read',
    minAutonomy: AUTONOMY.ASSIST,
    schema: z.strictObject({
      query: z.string().trim().min(1).max(500).describe('Words that must all appear in the title or body.'),
      status: z.array(z.enum(ISSUE_STATUSES)).min(1).optional().describe('Restrict to these statuses (default: all).'),
      limit: z.number().int().min(1).max(100).optional().describe('Default 20.'),
    }),
  }),
  create_issue: spec({
    description:
      'Create an issue. It is linked to a goal automatically (parent issue → project goal → assignee goal → your goal → org goal) unless goalId is given. Assign only to yourself, your reports, or a peer through your lead. At autonomy 1 you may only create sub-issues of your own work: parentIssue defaults to the issue this run is working on.',
    risk: 'write',
    minAutonomy: AUTONOMY.SUPERVISED,
    schema: z.strictObject({
      title,
      body: body.optional(),
      expectedOutput: expectedOutput.optional(),
      taskType: z.string().trim().min(1).max(200).optional().describe('Groups repeated work, e.g. "seo-audit".'),
      goalId: z.string().min(1).max(200).optional(),
      projectId: z.string().min(1).max(200).optional(),
      assignee: agentRef.optional(),
      reviewer: agentRef.optional(),
      priority: priority.optional(),
      parentIssue: issueRef.optional(),
      blockedBy: z.array(issueRef).max(50).optional().describe('Issues whose OUTPUT this one reads before it can start. "And then" is not a dependency: if you cannot name what crosses from that issue to this one, leave it out so both run in parallel.'),
      labels: labels.optional(),
      due: due.optional(),
      checks: checks.optional(),
    }),
  }),
  update_issue: spec({
    description:
      'Edit an issue you are assigned, created, or that belongs to one of your reports. To finish work use report_progress; to give a review verdict use review_issue.',
    risk: 'write',
    minAutonomy: AUTONOMY.ASSIST,
    schema: z.strictObject({
      issue: optionalIssue,
      title: title.optional(),
      body: body.optional(),
      expectedOutput: expectedOutput.optional(),
      priority: priority.optional(),
      labels: labels.optional(),
      goalId: z.string().min(1).max(200).nullable().optional(),
      due: due.nullable().optional(),
      checks: checks.optional(),
      blockedBy: z.array(issueRef).max(50).optional(),
      status: z.enum(['backlog', 'todo', 'in_progress', 'blocked', 'scheduled', 'cancelled']).optional().describe('"blocked" waits on something to happen (waitingOn); "scheduled" waits only for a time (waitUntil) and reopens on its own then.'),
      blockedReason: z.string().trim().min(1).max(2000).optional().describe('With status "blocked" or "scheduled": where things stand and what exactly it waits for (the detail behind waitingOn).'),
      ...waitFields,
    }),
  }),
  comment: spec({
    description: 'Post a comment on an issue. Mention an agent with @agent-slug to wake it.',
    risk: 'write',
    minAutonomy: AUTONOMY.ASSIST,
    schema: z.strictObject({
      issue: optionalIssue,
      body: body.refine((b) => b.trim().length > 0, 'body must not be empty'),
      parentCommentId: z.string().min(1).max(200).optional().describe('Reply to this comment (threading).'),
      attachments: z.array(artifact).max(50).optional(),
    }),
  }),
  delegate: spec({
    description:
      'Split an issue into child issues and delegate them down the reporting line. Children inherit the goal and project; the parent stays open. ' +
      'Split on the dimension that gives each child a view the others lack (by customer, risk or outcome — not by whatever list is at hand), one bounded job and one lens per child, each with its own checks. ' +
      'Add `blockedBy` only where a child reads another child\'s output; everything else runs in parallel. Mechanical steps (merge, dedupe, rank, compare) are a script, not a child for an agent.',
    risk: 'write',
    minAutonomy: AUTONOMY.SUPERVISED,
    schema: z.strictObject({ issue: optionalIssue, children: z.array(childIssue).min(1).max(50) }),
  }),
  hand_off: spec({
    description:
      'Hand an issue to the agent who owns its next step — the reviewer, the agent whose decision or input it now waits on, QA, or the specialist for the rest of the work. ' +
      'The issue is reassigned to them, reopened so they can pick it up, and they are woken on it; your note is posted on the thread. ' +
      'Use this instead of only @mentioning someone you are waiting on: the assignee must always be whoever acts next. Allowed targets: your manager, peers and reports, and the issue\'s reviewer or creator.',
    risk: 'write',
    minAutonomy: AUTONOMY.ASSIST,
    schema: z.strictObject({
      issue: optionalIssue,
      to: agentRef.describe('Agent id or slug of the new holder.'),
      note: z.string().trim().min(1).max(5000).describe('What they need to do next and where things stand.'),
    }),
  }),
  escalate: spec({
    description:
      'Hand an issue up the reporting line with a reason. It goes to the assignee\'s manager; at the top it is blocked and the owner is notified.',
    risk: 'write',
    minAutonomy: AUTONOMY.ASSIST,
    schema: z.strictObject({ issue: optionalIssue, reason: z.string().trim().min(1).max(5000) }),
  }),
  report_progress: spec({
    description:
      'Report the result of your work: posts your summary (and artifacts) as a comment and sets the status. "done" closes the issue only when it has no reviewer and you are autonomy 2+; otherwise it goes to in_review. ' +
      'If the issue has acceptance checks, "done" and "in_review" go through only when every check passes; a red check comes back as a scoped verdict (what failed and why) — fix exactly that and report again.',
    risk: 'write',
    minAutonomy: AUTONOMY.ASSIST,
    schema: z.strictObject({
      issue: optionalIssue,
      status: z.enum(['done', 'in_review', 'blocked', 'scheduled']).describe('"blocked" waits on something to happen (waitingOn); "scheduled" waits only for a time (waitUntil) and reopens on its own then.'),
      summary: z.string().trim().min(1).max(100_000).describe('What was done, the result, and anything the reader must know.'),
      blockedReason: z.string().trim().min(1).max(2000).optional().describe('With status "blocked" or "scheduled": where things stand and what exactly it waits for (the detail behind waitingOn).'),
      ...waitFields,
      artifacts: z.array(artifact).max(50).optional(),
      evidence: z.record(z.string(), z.string().max(5000)).optional().describe('For `evidence` checks: check number (or label) → the source that shows it is met (a URL, a file path, #issue or record id).'),
    }),
  }),
  save_artifact: spec({
    description:
      'Save a file you produced (a report, document, spreadsheet, chart, image, data export, HTML page) to the artifact store, so the operator can open and view it in the dashboard. ' +
      'Works in chats and on issues: in a chat, call this for every file you mention in your reply; on an issue, the saved file also appears with the issue. Returns the stored `path`, which you can pass as an attachment.',
    risk: 'write',
    minAutonomy: AUTONOMY.ASSIST,
    schema: z.strictObject({
      path: z.string().min(1).max(4096).describe('The file, relative to the run workspace (or absolute inside it).'),
      name: z.string().trim().min(1).max(255).optional().describe('File name to show. Default: the file\'s own name.'),
    }),
  }),
  view_attachment: spec({
    description:
      'Look at a file attached to an issue, a comment or a chat message (or any file in the artifact store): images are shown to you, text files are returned as text, other files are described with their path so you can open them with your own tools. ' +
      'Use it for every attachment the owner or another agent points you at before you act on the comment.',
    risk: 'read',
    minAutonomy: AUTONOMY.ASSIST,
    schema: z.strictObject({
      path: z.string().min(1).max(4096).describe('The attachment\'s absolute `path`, exactly as listed on the issue, the comment, the chat message or by get_issue.'),
      offset: z.number().int().min(0).optional().describe('Text files: start reading at this character (for files longer than one read).'),
    }),
  }),
  review_issue: spec({
    description:
      'Give your verdict on an in_review issue you review (or that belongs to one of your reports): accepted → done, edited → done (you fixed it yourself), rejected → back to todo with your note. ' +
      'Judge by evidence (checks, files, records, sources), not by how confident the report sounds. A rejection returns the unit with a scoped verdict: say what failed (`note`), show it (`evidence`) and bound the fix (`scope`). ' +
      'After 3 rejections the issue goes back to whoever planned it instead of round again. When accepting, add a `constraint` if the work taught something every future task of this kind should follow — it becomes a team lesson planners see.',
    risk: 'write',
    minAutonomy: AUTONOMY.SUPERVISED,
    schema: z.strictObject({
      issue: issueRef,
      outcome: z.enum(['accepted', 'edited', 'rejected']),
      note: z.string().trim().max(20_000).optional().describe('The reason; required when rejecting.'),
      evidence: z.string().trim().max(5000).optional().describe('Rejecting: what shows it fails (a quote, a file, a failing check, a URL).'),
      scope: z.string().trim().max(2000).optional().describe('Rejecting: what the fix may touch, e.g. "only the pricing section".'),
      constraint: z.string().trim().min(10).max(1000).optional().describe('Accepting: a rule learned from this work for future tasks of its kind, e.g. "Price checks cite at least 3 sold listings from the last 30 days."'),
    }),
  }),
  list_goals: spec({
    description: 'List the organization\'s goals (org → department → agent).',
    risk: 'read',
    minAutonomy: AUTONOMY.ASSIST,
    schema: z.strictObject({
      status: z.enum(['proposed', 'active', 'achieved', 'abandoned']).optional(),
      mine: z.boolean().optional().describe('Only goals you own.'),
    }),
  }),
  create_goal: spec({
    description: 'Set a goal for yourself (level "agent"), or — leads only — for your department (level "dept").',
    risk: 'write',
    minAutonomy: AUTONOMY.AUTONOMOUS,
    schema: z.strictObject({
      title,
      description: z.string().max(20_000).optional(),
      level: z.enum(['agent', 'dept']).optional().describe('Default "agent". "dept" requires autonomy 3.'),
      parentGoalId: z.string().min(1).max(200).optional(),
      successMetric: z.string().max(2000).optional(),
      target: z.string().max(2000).optional(),
      weight: z.number().min(0).max(1000).optional().describe('Relative weight used to order inboxes (default 1).'),
      due: z.number().int().nonnegative().optional().describe('Due date, epoch milliseconds.'),
      unit: z.string().trim().max(40).optional().describe('Unit of the numeric target, e.g. "$" or "signups".'),
      startValue: z.number().finite().optional().describe('Where the metric stands today.'),
      targetValue: z.number().finite().optional().describe('The number that means the goal is achieved. Set one whenever the goal is measurable: progress and pace are then tracked for you.'),
    }),
  }),
  update_goal: spec({
    description:
      'Report where a goal stands: its current value (for a numeric goal not measured from a tracker), a short progress note, or `achieved` (a numeric goal is achieved automatically when it reaches its target). ' +
      'Report whenever you learn the number changed, so the goal\'s pace — and whether the team is behind — stays true.',
    risk: 'write',
    minAutonomy: AUTONOMY.ASSIST,
    schema: z.strictObject({
      goal: z.string().min(1).max(200).describe('Goal id.'),
      currentValue: z.number().finite().optional(),
      note: z.string().trim().min(1).max(5000).optional().describe('What changed and why, in one or two sentences.'),
      status: z.enum(['achieved']).optional(),
    }),
  }),
  list_team: spec({
    description: 'Your place in the org chart: your manager, your peers and your direct reports.',
    risk: 'read',
    minAutonomy: AUTONOMY.ASSIST,
    schema: empty,
  }),
  propose_hire: spec({
    description: 'Propose hiring a new agent. Creates a board approval; the hire happens only if the owner approves.',
    risk: 'write',
    minAutonomy: AUTONOMY.LEAD,
    schema: z.strictObject({
      name: z.string().trim().min(1).max(200),
      role: z.string().trim().min(1).max(200),
      goal: z.string().max(5000).optional(),
      backstory: z.string().max(20_000).optional(),
      deptId: z.string().min(1).max(200).optional().describe('Default: your department.'),
      reportsTo: agentRef.optional().describe('Default: you.'),
      model: z.string().min(1).max(200).optional(),
      skills: z.array(z.string().min(1).max(200)).max(100).optional(),
      connectors: z.array(z.string().min(1).max(200)).max(100).optional(),
      heartbeatCron: z.string().min(1).max(200).optional(),
      budgetUsd: z.number().nonnegative().optional(),
      autonomyLevel: z.number().int().min(0).max(3).optional(),
    }),
  }),
  propose_termination: spec({
    description:
      'Propose terminating an agent. Creates a board approval; the agent is terminated only if the owner approves (its reports then move up to its manager).',
    risk: 'write',
    minAutonomy: AUTONOMY.LEAD,
    schema: z.strictObject({
      agent: agentRef,
      reason: z.string().trim().min(1).max(2000).describe('Why — the owner reads this when deciding.'),
    }),
  }),
  propose_budget_change: spec({
    description:
      'Propose a new monthly budget for yourself, one of your reports, or a department in your reporting line. Creates a board approval; the budget changes only if the owner approves.',
    risk: 'write',
    minAutonomy: AUTONOMY.LEAD,
    schema: z.strictObject({
      scope: z.enum(['agent', 'dept']).describe('Whose budget: an agent or a department.'),
      target: z.string().min(1).max(200).optional().describe('Agent id/slug or department id. Default: you (agent) or your department (dept).'),
      budgetUsd: z.number().finite().nonnegative().nullable().describe('New monthly cap in USD; null removes the cap.'),
      reason: z.string().trim().min(1).max(2000).describe('Why — the owner reads this when deciding.'),
    }),
  }),
  propose_skill_grant: spec({
    description:
      'Propose giving a skill to yourself, one of your reports, a department in your reporting line (shared by its agents) or the whole organization. While the organization gates skill grants this creates a board approval; the skill is granted only if the owner approves.',
    risk: 'write',
    minAutonomy: AUTONOMY.LEAD,
    schema: z.strictObject({
      skill: z.string().trim().min(1).max(300).describe('Skill name.'),
      scope: z.enum(['agent', 'dept', 'org']).default('agent').describe('Who gets it: one agent, a department (shared skills) or every agent (org default skills).'),
      target: z.string().min(1).max(200).optional().describe('Agent id/slug or department id. Default: you (agent) or your department (dept). Not used for org.'),
      reason: z.string().trim().min(1).max(2000).describe('Why — the owner reads this when deciding.'),
    }),
  }),
  reassign: spec({
    description: 'Move an issue to another agent (or unassign it), within your reporting line.',
    risk: 'write',
    minAutonomy: AUTONOMY.LEAD,
    schema: z.strictObject({ issue: issueRef, assignee: agentRef.nullable().describe('Agent id or slug; null unassigns.') }),
  }),
  request_approval: spec({
    description:
      'Ask the board (owner) for a decision only it can make: a directional choice (strategy, which path to take), spending money or a budget raise, publishing publicly, or a destructive / irreversible action. ' +
      'Do NOT use it for routine work or to confirm a plan you can carry out — the gateway already asks automatically for the tool calls that need it (payments, first sends to new recipients, destructive commands, account logins).',
    risk: 'write',
    minAutonomy: AUTONOMY.ASSIST,
    schema: z.strictObject({
      kind: z.enum(REQUESTABLE_APPROVAL_KINDS),
      title: z.string().trim().min(1).max(500),
      payload: z.record(z.string(), z.unknown()).optional().describe('Details the owner needs to decide. Never include secrets.'),
    }),
  }),
  schedule_run: spec({
    description:
      'Schedule a future run: wake yourself or another agent at a set time (`at`, a one-off) or on a recurring cron (`cron`, a routine). ' +
      'When it is due the agent is woken with your instructions (pinned to `issue` if given). A one-off disappears once it has run. ' +
      'To park an issue until a date, block it with waitingOn "date" instead: it reopens and wakes its assignee on its own. ' +
      'Use this for a follow-up check, a reminder for another agent, or a recurring report. Recurring routines need autonomy 2 and run at most every 15 minutes.',
    risk: 'write',
    minAutonomy: AUTONOMY.ASSIST,
    schema: z.strictObject({
      title: z.string().trim().min(1).max(200).describe('Short name the owner sees on the Routines page, e.g. "Check launch metrics".'),
      instructions: z.string().trim().min(1).max(20_000).describe('What the agent should do when woken. Self-contained: the run will not remember this conversation.'),
      at: z.iso.datetime({ offset: true }).optional().describe('One-off: ISO time it runs (e.g. "2026-12-01T09:00:00Z"). Give exactly one of at / cron.'),
      cron: z.string().trim().min(9).max(200).optional().describe('Recurring: 5-field cron in the daemon\'s local time, e.g. "0 9 * * 1" (Mondays 09:00).'),
      agent: agentRef.optional().describe('Who is woken. Default: you.'),
      issue: issueRef.optional().describe('Pin the run to this issue.'),
    }),
  }),
  list_schedules: spec({
    description: 'Upcoming scheduled runs and routines that wake you or that you created, with their ids (for cancel_schedule).',
    risk: 'read',
    minAutonomy: AUTONOMY.ASSIST,
    schema: empty,
  }),
  cancel_schedule: spec({
    description: 'Cancel a scheduled run or routine that wakes you or that you created.',
    risk: 'write',
    minAutonomy: AUTONOMY.ASSIST,
    schema: z.strictObject({ id: z.string().min(1).max(200).describe('Routine id ("rtn_…") from schedule_run or list_schedules.') }),
  }),
  list_playbooks: spec({
    description: 'List the reusable playbooks (sequential or hierarchical step lists) of this organization.',
    risk: 'read',
    minAutonomy: AUTONOMY.ASSIST,
    schema: empty,
  }),
  run_playbook: spec({
    description:
      'Run a playbook inside an issue: creates one child issue per step (sequential steps unblock one after another; hierarchical steps are reviewed by the manager).',
    risk: 'write',
    minAutonomy: AUTONOMY.SUPERVISED,
    schema: z.strictObject({ playbook: z.string().min(1).max(200).describe('Playbook id or name.'), issue: optionalIssue }),
  }),
  ...TRACKER_SPECS,
  ...APP_SPECS,
  ...EVOLVE_SPECS,
} as const;

export type ToolName = keyof typeof TOOL_SPECS;
export type ToolArgs<K extends ToolName> = z.output<(typeof TOOL_SPECS)[K]['schema']>;

export const isToolName = (name: string): name is ToolName => Object.hasOwn(TOOL_SPECS, name);

function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _draft, ...rest } = z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>;
  return rest;
}

const DEFS: Array<ToolDef & { minAutonomy: number }> = (Object.keys(TOOL_SPECS) as ToolName[]).map((name) => ({
  name,
  description: TOOL_SPECS[name].description,
  inputSchema: toJsonSchema(TOOL_SPECS[name].schema),
  risk: TOOL_SPECS[name].risk,
  minAutonomy: TOOL_SPECS[name].minAutonomy,
}));

/** Tool definitions visible at an autonomy level. */
export function toolDefsFor(autonomyLevel: number): ToolDef[] {
  return DEFS.filter((d) => autonomyLevel >= d.minAutonomy).map(({ minAutonomy: _min, ...def }) => def);
}
