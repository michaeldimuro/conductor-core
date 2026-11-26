import { and, eq, inArray, or } from 'drizzle-orm';
import { basename } from 'node:path';
import type { Kernel } from '../contracts/kernel.js';
import type { WorkService } from '../contracts/org-work.js';
import type { Issue } from '../contracts/rows.js';
import { SYSTEM, type Actor } from '../contracts/types.js';
import { trackerRecords, trackers } from '../db/schema/index.js';
import { MAX_GATE_FAILURES, evaluateChecks, redVerdict, type CheckResult } from './checks.js';

export const GATE_FAILED = 'issue.gate_failed';

export interface GateOutcome {
  green: boolean;
  results: CheckResult[];
  /** The scoped return posted on the issue when red. */
  verdict: string | null;
  /** Red gates on this issue so far, this one included. */
  attempt: number;
  /** True when this red gate was the last allowed and the issue went up the reporting line. */
  escalated: boolean;
}

/**
 * Run an issue's acceptance checks. Green (or no checks) lets the report
 * through. Red records the failure, posts the scoped verdict on the thread
 * and — at the `MAX_GATE_FAILURES`th red gate — escalates the issue: a unit
 * that keeps failing its own checks has a planning problem the loop cannot see.
 */
export function runGate(
  k: Kernel,
  work: WorkService,
  issue: Issue,
  opts: { actor: Actor; extraFiles?: string[]; evidence?: Record<string, string> },
): GateOutcome {
  if (!issue.checks?.length) return { green: true, results: [], verdict: null, attempt: 0, escalated: false };
  const files = [
    ...(work.listIssueArtifacts?.(issue.orgId, issue.id) ?? []).map((a) => a.name),
    ...(work.listIssueFiles?.(issue.orgId, issue.id) ?? []).map((f) => f.name),
    ...(opts.extraFiles ?? []).map((f) => basename(f)),
  ];
  const children = work.listIssues(issue.orgId, { parentIssueId: issue.id, limit: 500 });
  const trackerCount = (ref: string, stages?: string[]): number | null => {
    const t = k.db.select({ id: trackers.id }).from(trackers).where(and(eq(trackers.orgId, issue.orgId), or(eq(trackers.id, ref), eq(trackers.slug, ref)))).get();
    if (!t) return null;
    const where = [eq(trackerRecords.trackerId, t.id), eq(trackerRecords.issueId, issue.id)];
    if (stages?.length) where.push(inArray(trackerRecords.stage, stages));
    return k.db.select({ id: trackerRecords.id }).from(trackerRecords).where(and(...where)).all().length;
  };
  const results = evaluateChecks({ checks: issue.checks, files, children, trackerCount, ...(opts.evidence ? { evidence: opts.evidence } : {}) });
  if (results.every((r) => r.ok)) {
    k.audit.record({ orgId: issue.orgId, actor: opts.actor, action: 'issue.gate_passed', entityKind: 'issue', entityId: issue.id, issueId: issue.id, data: { checks: results.length } });
    return { green: true, results, verdict: null, attempt: 0, escalated: false };
  }
  const attempt = k.audit.query({ orgId: issue.orgId, issueId: issue.id, action: GATE_FAILED, limit: 100 }).length + 1;
  k.audit.record({
    orgId: issue.orgId, actor: opts.actor, action: GATE_FAILED, entityKind: 'issue', entityId: issue.id, issueId: issue.id,
    data: { attempt, failed: results.filter((r) => !r.ok).map((r) => ({ check: r.index, label: r.label, detail: r.detail })) },
  });
  const verdict = redVerdict(issue, results, attempt);
  work.addComment(issue.orgId, issue.id, { body: `**Acceptance checks: red**\n\n\`\`\`\n${verdict}\n\`\`\`` }, SYSTEM);
  let escalated = false;
  if (attempt >= MAX_GATE_FAILURES) {
    try {
      work.escalate(issue.orgId, issue.id, `Failed its acceptance checks ${attempt} times; the plan behind it needs another look.\n\n${verdict}`, SYSTEM);
      escalated = true;
    } catch (err) {
      k.log.warn({ err, issueId: issue.id }, 'escalating a repeatedly red issue failed');
    }
  }
  return { green: false, results, verdict, attempt, escalated };
}

/** Of an agent's last closed issues of one kind, how many came back (rework or a rejected review). */
export const TRACK_RECORD_WINDOW = 10;
const TRACK_RECORD_MIN = 3;
const TRACK_RECORD_MAX_RETURN_RATE = 0.4;

/**
 * Evidence after the deterministic checks, in the article's order: the trajectory of this unit
 * (how many red gates it took) and then this node's history (how often its work of this kind
 * came back). The agent's own confidence is never an input. Returns why the work should be
 * reviewed before it counts as done, or null when it may close.
 */
export function needsSecondLook(k: Kernel, work: WorkService, issue: Issue, agentId: string): string | null {
  const reds = k.audit.query({ orgId: issue.orgId, issueId: issue.id, action: GATE_FAILED, limit: 100 }).length;
  if (reds >= 2) return `it needed ${reds} corrections to pass its checks`;
  if (!issue.taskType) return null;
  const past = work.listIssues(issue.orgId, { assigneeAgentId: agentId, status: ['done'], limit: 200 })
    .filter((i) => i.id !== issue.id && i.taskType === issue.taskType)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, TRACK_RECORD_WINDOW);
  if (past.length < TRACK_RECORD_MIN) return null;
  const returned = past.filter((i) => i.reworkCount > 0 || i.reviewOutcome === 'rejected').length;
  return returned / past.length >= TRACK_RECORD_MAX_RETURN_RATE
    ? `${returned} of your last ${past.length} "${issue.taskType}" issues came back for rework`
    : null;
}
