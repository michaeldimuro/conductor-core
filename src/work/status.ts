import type { IssueStatus } from '../db/schema/work.js';
import { conflict, invalid } from '../shared/errors.js';
import { parseWait } from './waits.js';

/**
 * Issue status machine: backlog → todo → in_progress → in_review → done, plus
 * blocked (waiting on something to happen), scheduled (waiting for a time) and cancelled. Closed issues only come back through an explicit
 * reopen (done → todo, cancelled → backlog/todo); a rejected review is
 * in_review → todo.
 */
const TRANSITIONS: Record<IssueStatus, readonly IssueStatus[]> = {
  backlog: ['todo', 'in_progress', 'blocked', 'scheduled', 'cancelled'],
  todo: ['backlog', 'in_progress', 'in_review', 'done', 'blocked', 'scheduled', 'cancelled'],
  in_progress: ['todo', 'in_review', 'done', 'blocked', 'scheduled', 'cancelled'],
  in_review: ['todo', 'in_progress', 'done', 'blocked', 'scheduled', 'cancelled'],
  blocked: ['backlog', 'todo', 'in_progress', 'scheduled', 'cancelled'],
  scheduled: ['backlog', 'todo', 'in_progress', 'blocked', 'cancelled'],
  done: ['todo'],
  cancelled: ['backlog', 'todo'],
};

/** Statuses an agent run may check out. */
export const WORKABLE_STATUSES = ['todo', 'in_progress'] as const satisfies readonly IssueStatus[];
/** Statuses an issue may be created in. */
export const CREATABLE_STATUSES = ['backlog', 'todo', 'in_progress', 'blocked', 'scheduled'] as const satisfies readonly IssueStatus[];

export const isClosed = (s: IssueStatus): boolean => s === 'done' || s === 'cancelled';

/**
 * Blocks the runtime parks an issue on and lifts by itself (children finishing, a budget reset,
 * a board decision — `awaiting_approval` is the runtime's AWAITING_APPROVAL). A new holder cannot clear them.
 */
const SYSTEM_PARKS = new Set(['waiting_on_children', 'budget', 'awaiting_approval']);

/**
 * The status an issue moves to when it changes hands, so its new assignee can act on it as soon as it is
 * woken: work waiting for review stays in review when it goes to its reviewer and is reopened for anyone
 * else; backlog, and any block the new holder is meant to clear, become ready work. Undefined: unchanged.
 */
export function statusForNewHolder(
  issue: { status: IssueStatus; blockedReason: string | null; reviewerAgentId: string | null },
  toAgentId: string,
): IssueStatus | undefined {
  switch (issue.status) {
    case 'backlog':
      return 'todo';
    case 'in_review':
      return issue.reviewerAgentId === toAgentId ? undefined : 'todo';
    case 'blocked':
      return issue.blockedReason !== null && SYSTEM_PARKS.has(issue.blockedReason) ? undefined : 'todo';
    default:
      return undefined;
  }
}

/** Statuses that park an issue with a `blockedReason`: dropped when the issue moves on without a new one. */
export const isParked = (s: IssueStatus): boolean => s === 'blocked' || s === 'scheduled';

/**
 * The status an issue really has given what it waits on: a wait on a date is Scheduled, never Blocked
 * (nothing anyone does clears it sooner), and Scheduled needs that date. Throws when it is missing.
 */
export function settleWaitStatus(status: IssueStatus, blockedReason: string | null | undefined): IssueStatus {
  const until = parseWait(blockedReason).kind === 'until';
  if (status === 'blocked' && until) return 'scheduled';
  if (status === 'scheduled' && !until) {
    throw invalid('a scheduled issue needs the time it resumes: blockedReason "waiting_until:<ISO time, UTC>: <note>"');
  }
  return status;
}

export function canTransition(from: IssueStatus, to: IssueStatus): boolean {
  return from === to || TRANSITIONS[from].includes(to);
}

export function assertTransition(from: IssueStatus, to: IssueStatus): void {
  if (!canTransition(from, to)) {
    throw conflict(`invalid status transition ${from} → ${to}`, { from, to, allowed: TRANSITIONS[from] });
  }
}
