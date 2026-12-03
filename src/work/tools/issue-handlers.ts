import { basename } from 'node:path';
import type { CreateIssueInput } from '../../contracts/org-work.js';
import { AUTONOMY, SYSTEM } from '../../contracts/types.js';
import { invalid } from '../../shared/errors.js';
import { MAX_REWORK } from '../checks.js';
import type { IssueStatus } from '../../db/schema/work.js';
import { truncate } from '../../shared/util.js';
import { publishRunArtifact } from '../artifacts.js';
import { blockedReasonFor, isHold, type WaitArgs } from './waits.js';
import {
  actorOf, commentView, issueBrief, issueFull, rawResult, resolveAgent, resolveIssue, sanitizeArtifacts,
  type Handlers,
} from './support.js';
import { needsSecondLook, runGate } from '../gate.js';
import { textResult } from '../../contracts/tools.js';

type IssueTools =
  | 'inbox' | 'get_issue' | 'search_issues' | 'create_issue' | 'update_issue' | 'comment'
  | 'delegate' | 'escalate' | 'report_progress' | 'save_artifact' | 'review_issue' | 'reassign' | 'hand_off';

/** A date-only deadline means the end of that day (UTC); a time is taken as given. */
const dueAt = (v: string): number => (/^\d{4}-\d{2}-\d{2}$/.test(v) ? Date.parse(`${v}T23:59:59Z`) : Date.parse(v));

export const issueHandlers: Handlers<IssueTools> = {
  inbox(env, ctx) {
    const box = env.work.inbox(ctx.orgId, ctx.agentId);
    return {
      issues: box.issues.map((i) => ({ ...issueBrief(i), expectedOutput: i.expectedOutput })),
      newComments: box.newComments.map(commentView),
      mentions: box.mentions.map(commentView),
      reviews: box.reviews.map(issueBrief),
    };
  },

  get_issue(env, ctx, args) {
    const issue = resolveIssue(env, ctx, args.issue);
    const blockers = issue.blockedBy.flatMap((id) => {
      const b = env.work.findIssue(ctx.orgId, id);
      return b ? [{ id: b.id, number: b.number, title: b.title, status: b.status }] : [];
    });
    return {
      issue: issueFull(issue),
      blockers,
      children: env.work.listIssues(ctx.orgId, { parentIssueId: issue.id, limit: 200 }).map(issueBrief),
      files: (env.work.listIssueFiles?.(ctx.orgId, issue.id) ?? []).map((f) => ({ name: f.name, path: f.file, bytes: f.bytes })),
      comments: env.work.listComments(ctx.orgId, issue.id).map(commentView),
    };
  },

  search_issues(env, ctx, args) {
    const matches = env.work.listIssues(ctx.orgId, {
      search: args.query,
      status: args.status,
      limit: args.limit ?? 20,
    });
    return { count: matches.length, issues: matches.map(issueBrief) };
  },

  create_issue(env, ctx, args) {
    // Autonomy 1 "creates its own sub-issues": without an explicit parent the new issue hangs off the current one.
    const parentRef = args.parentIssue ?? (ctx.autonomyLevel === AUTONOMY.SUPERVISED ? (ctx.issueId ?? undefined) : undefined);
    const input: CreateIssueInput = {
      title: args.title,
      body: args.body,
      expectedOutput: args.expectedOutput,
      taskType: args.taskType,
      goalId: args.goalId,
      projectId: args.projectId,
      priority: args.priority,
      labels: args.labels,
      assigneeAgentId: args.assignee ? resolveAgent(env, ctx, args.assignee).id : undefined,
      reviewerAgentId: args.reviewer ? resolveAgent(env, ctx, args.reviewer).id : undefined,
      parentIssueId: parentRef !== undefined ? resolveIssue(env, ctx, parentRef).id : undefined,
      blockedBy: args.blockedBy?.map((ref) => resolveIssue(env, ctx, ref).id),
      ...(args.due ? { due: dueAt(args.due) } : {}),
      ...(args.checks ? { checks: args.checks } : {}),
    };
    return { issue: issueFull(env.work.createIssue(ctx.orgId, input, actorOf(ctx))) };
  },

  update_issue(env, ctx, args) {
    const issue = resolveIssue(env, ctx, args.issue);
    const updated = env.work.updateIssue(
      ctx.orgId,
      issue.id,
      {
        title: args.title,
        body: args.body,
        expectedOutput: args.expectedOutput,
        priority: args.priority,
        labels: args.labels,
        goalId: args.goalId,
        status: args.status,
        blockedReason: isHold(args.status) ? blockedReasonFor(env, ctx, args, args.blockedReason ?? '') : undefined,
        blockedBy: args.blockedBy?.map((ref) => resolveIssue(env, ctx, ref).id),
        ...(args.due !== undefined ? { due: args.due === null ? null : dueAt(args.due) } : {}),
        ...(args.checks !== undefined ? { checks: args.checks } : {}),
      },
      actorOf(ctx),
    );
    return { issue: issueFull(updated) };
  },

  comment(env, ctx, args) {
    const issue = resolveIssue(env, ctx, args.issue);
    const comment = env.work.addComment(
      ctx.orgId,
      issue.id,
      {
        body: args.body,
        parentCommentId: args.parentCommentId,
        attachments: sanitizeArtifacts(env, ctx, args.attachments),
        runId: ctx.runId,
      },
      actorOf(ctx),
    );
    return { comment: commentView(comment) };
  },

  delegate(env, ctx, args) {
    const parent = resolveIssue(env, ctx, args.issue);
    const children: CreateIssueInput[] = args.children.map((c) => ({
      title: c.title,
      body: c.body,
      expectedOutput: c.expectedOutput,
      taskType: c.taskType,
      priority: c.priority,
      labels: c.labels,
      assigneeAgentId: resolveAgent(env, ctx, c.assignee).id,
      reviewerAgentId: c.reviewer ? resolveAgent(env, ctx, c.reviewer).id : undefined,
      ...(c.due ? { due: dueAt(c.due) } : {}),
      ...(c.checks ? { checks: c.checks } : {}),
    }));
    const created = env.work.delegate(ctx.orgId, parent.id, children, actorOf(ctx));
    return { parent: issueBrief(parent), children: created.map(issueBrief) };
  },

  escalate(env, ctx, args) {
    const issue = resolveIssue(env, ctx, args.issue);
    const updated = env.work.escalate(ctx.orgId, issue.id, args.reason, actorOf(ctx));
    return {
      issue: issueBrief(updated),
      escalatedTo: updated.blockedReason === 'escalated_to_owner' ? 'owner' : updated.assigneeAgentId,
    };
  },

  /** PRD heartbeat step 7: comment with results and artifacts, then done / in_review / blocked. */
  report_progress(env, ctx, args) {
    const issue = resolveIssue(env, ctx, args.issue);
    const attachments = sanitizeArtifacts(env, ctx, args.artifacts);

    let status: IssueStatus = args.status;
    let note: string | undefined;
    if (status === 'done' && (issue.reviewerAgentId !== null || ctx.autonomyLevel < AUTONOMY.AUTONOMOUS)) {
      status = 'in_review';
      note = issue.reviewerAgentId
        ? 'The issue has a reviewer, so it was moved to in_review instead of done.'
        : 'Closing work directly needs autonomy 2+, so it was moved to in_review for the owner.';
    }

    // The gate: acceptance checks must pass before the work counts as finished.
    if (status === 'done' || status === 'in_review') {
      const gate = runGate(env.kernel, env.work, issue, { actor: actorOf(ctx), extraFiles: attachments.map((a) => a.name), ...(args.evidence ? { evidence: args.evidence } : {}) });
      if (!gate.green) {
        if (args.summary.trim()) env.work.addComment(ctx.orgId, issue.id, { body: args.summary, attachments, runId: ctx.runId }, actorOf(ctx));
        return rawResult(textResult(
          gate.escalated
            ? `${gate.verdict}\n\nThis issue failed its checks ${gate.attempt} times and went up the reporting line. Stop working on it in this run.`
            : `${gate.verdict}\n\nThe issue stays in progress. Fix exactly what the checks name (attach the file, update the tracker, give evidence) and call report_progress again.`,
          { isError: true },
        ));
      }
      // Green checks, then the unit's trajectory and the node's track record: a shaky one gets a reviewer.
      const why = status === 'done' && !issue.reviewerAgentId ? needsSecondLook(env.kernel, env.work, issue, ctx.agentId) : null;
      const reviewer = why ? env.org.managerOf(ctx.orgId, ctx.agentId) : null;
      if (why && reviewer) {
        env.work.updateIssue(ctx.orgId, issue.id, { reviewerAgentId: reviewer.id }, SYSTEM);
        issue.reviewerAgentId = reviewer.id;
        status = 'in_review';
        note = `The checks are green, but ${why}, so ${reviewer.name} reviews it before it counts as done.`;
      }
    }

    let body = args.summary;
    const hold = isHold(status);
    const blockedReason = hold ? blockedReasonFor(env, ctx, args, truncate(args.blockedReason ?? args.summary, 1800)) : null;
    if (hold) body = `${waitLine({ ...args, ...(status === 'scheduled' ? { waitingOn: 'date' } : {}) })}${args.blockedReason ? `: ${args.blockedReason}` : ''}\n\n${args.summary}`;
    if (status === 'in_review' && issue.reviewerAgentId && issue.reviewerAgentId !== ctx.agentId) {
      const reviewer = env.org.findAgent(ctx.orgId, issue.reviewerAgentId);
      if (reviewer && reviewer.orgId === ctx.orgId) body += `\n\nReview requested: @${reviewer.slug}`;
    }

    // Status first: an illegal transition or a permission failure must not leave a stray comment.
    const actor = actorOf(ctx);
    const updated = env.work.updateIssue(
      ctx.orgId,
      issue.id,
      hold
        ? { status, blockedReason }
        : { status },
      actor,
    );
    const comment = env.work.addComment(ctx.orgId, issue.id, { body, attachments, runId: ctx.runId }, actor);
    return { issue: issueBrief(updated), status: updated.status, commentId: comment.id, ...(note ? { note } : {}), ...(issue.checks.length && !hold ? { checks: 'all green' } : {}) };
  },

  /** Put a workspace file in the org's artifact store, where the dashboard can show it. */
  save_artifact(env, ctx, args) {
    const [checked] = sanitizeArtifacts(env, ctx, [{ name: args.name ?? basename(args.path), path: args.path }]);
    const org = env.org.getOrg(ctx.orgId);
    const issueId = ctx.issueId ?? null;
    const saved = publishRunArtifact(env.kernel.paths, org.slug, { issueId, runId: ctx.runId }, checked!.path, checked!.name);
    env.kernel.audit.record({
      orgId: ctx.orgId, actor: actorOf(ctx), action: 'artifact.saved', entityKind: 'issue', entityId: issueId ?? ctx.runId,
      runId: ctx.runId, issueId: issueId ?? undefined, data: { name: saved.name, bytes: saved.bytes, source: 'save_artifact' },
    });
    env.kernel.bus.emit('artifact.saved', { orgId: ctx.orgId, path: saved.path, issueId, runId: ctx.runId });
    return {
      saved: saved.name, path: saved.file, bytes: saved.bytes,
      note: issueId ? 'Visible on the issue and in the dashboard\'s Artifacts. Attach it to your report with this path.' : 'The operator can open it from this chat and the dashboard\'s Artifacts page.',
    };
  },

  async review_issue(env, ctx, args) {
    const issue = resolveIssue(env, ctx, args.issue);
    const rejected = args.outcome === 'rejected';
    if (rejected && !args.note) throw invalid('rejecting needs a `note` saying what failed');
    const note = rejected
      ? [
          `UNIT      #${issue.number} ${issue.title}`,
          `VERDICT   rejected (round ${issue.reworkCount + 1} of ${MAX_REWORK})`,
          `REASON    ${args.note}`,
          ...(args.evidence ? [`EVIDENCE  ${args.evidence}`] : []),
          `SCOPE     ${args.scope ?? 'fix only what the reason names; keep the rest as it is'}`,
        ].join('\n')
      : args.note || undefined;
    const updated = env.work.review(ctx.orgId, issue.id, args.outcome, note, actorOf(ctx));
    const out: Record<string, unknown> = { issue: issueBrief(updated), reviewOutcome: updated.reviewOutcome, reworkCount: updated.reworkCount };

    // Correction edge, capped: repeated rejections mean the plan is wrong, not the last attempt.
    if (rejected && updated.reworkCount >= MAX_REWORK) {
      try {
        const up = env.work.escalate(ctx.orgId, issue.id, `Rejected ${updated.reworkCount} times in review; the task itself may need re-planning.\n\n${note}`, SYSTEM);
        out.escalated = { to: up.assigneeAgentId, status: up.status };
      } catch (err) {
        env.kernel.log.warn({ err, issueId: issue.id }, 'escalating a repeatedly rejected issue failed');
      }
    }

    // Learning edge: an accepted result's constraint becomes a team lesson for this kind of work.
    if (!rejected && args.constraint && env.memory) {
      const reviewer = env.org.findAgent(ctx.orgId, ctx.agentId);
      const scope = reviewer?.deptId ? { scope: 'dept' as const, scopeId: reviewer.deptId } : { scope: 'org' as const, scopeId: ctx.orgId };
      const lesson = await env.memory.write(ctx.orgId, {
        ...scope, kind: 'lesson', content: args.constraint, taskType: issue.taskType ?? null,
        importance: 0.8, confidence: 0.8, sourceRunId: ctx.runId, author: `agent:${ctx.agentId}`,
      }, actorOf(ctx));
      env.kernel.audit.record({ orgId: ctx.orgId, actor: actorOf(ctx), action: 'review.constraint_learned', entityKind: 'issue', entityId: issue.id, issueId: issue.id, data: { memoryId: lesson.id, taskType: issue.taskType ?? null } });
      out.constraint = { saved: lesson.id, scope: scope.scope };
    }
    return out;
  },

  hand_off(env, ctx, args) {
    const issue = resolveIssue(env, ctx, args.issue);
    const to = resolveAgent(env, ctx, args.to);
    const updated = env.work.handOff(ctx.orgId, issue.id, to.id, args.note, actorOf(ctx));
    return { issue: issueBrief(updated), handedTo: to.slug, status: updated.status };
  },

  reassign(env, ctx, args) {
    const issue = resolveIssue(env, ctx, args.issue);
    const assigneeId = args.assignee === null ? null : resolveAgent(env, ctx, args.assignee).id;
    return { issue: issueBrief(env.work.assign(ctx.orgId, issue.id, assigneeId, actorOf(ctx))) };
  },
};

/** The first line of a blocked report on the thread: what it waits on, in words. */
function waitLine(args: WaitArgs): string {
  switch (args.waitingOn) {
    case 'owner': return `Needs the owner: ${args.ownerAsk}`;
    case 'agent': return `Waiting on @${args.waitingForAgent}`;
    case 'date': return `Scheduled for ${args.waitUntil}`;
    case 'approval': return `Waiting on approval ${args.waitingForApprovals?.join(', ')}`;
    default: return 'Waiting on something outside the company';
  }
}
