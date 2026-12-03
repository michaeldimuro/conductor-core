import { spawn, type ChildProcess } from 'node:child_process';
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { and, eq, gte, inArray, sql } from 'drizzle-orm';
import { browserSessions, issues, runs, type JobKind } from '../db/schema/index.js';
import { vacuumInto } from '../db/client.js';
import type { Kernel } from '../contracts/kernel.js';
import { blockedOnOwner } from '../work/owner-blocks.js';
import { sweepStaleWork } from './stale-work.js';
import { isImported } from '../skills/store.js';
import { SYSTEM } from '../contracts/types.js';
import type { Scheduler } from './scheduler.js';
import { nextCron } from './scheduler.js';
import type { RuntimeDeps } from './types.js';

/** Recurring install-level jobs: kind → cron (local time). */
const SYSTEM_CRONS: Partial<Record<JobKind, string>> = {
  dream: '0 3 * * *', // nightly consolidation
  backup: '30 3 * * *', // nightly VACUUM INTO snapshot
  skill_retire: '0 4 * * *',
  digest: '30 7 * * *', // morning digest
  weekly_review: '0 8 * * 1',
};

/** The install-level schedule as the owner sees it on the Routines page. `key` is the job's dedupe key suffix (`sys:<key>`). */
export const SYSTEM_SCHEDULE: ReadonlyArray<{ key: string; name: string; description: string; cron: string }> = [
  { key: 'governance_sweep', name: 'Governance sweep', description: 'Expires stale approvals, resumes budget-paused agents, reopens work whose wait date has passed and chases idle work.', cron: '*/15 * * * *' },
  { key: 'dream', name: 'Memory consolidation', description: 'Each agent consolidates what it learned; scorecards are snapshotted.', cron: SYSTEM_CRONS.dream! },
  { key: 'backup', name: 'Backup', description: `Snapshot of the database; the last ${7} are kept.`, cron: SYSTEM_CRONS.backup! },
  { key: 'skill_retire', name: 'Skill upkeep', description: 'Retires stale skills and merges overlapping ones.', cron: SYSTEM_CRONS.skill_retire! },
  { key: 'digest', name: 'Morning digest', description: 'Sends the morning summary of what needs you and what moved.', cron: SYSTEM_CRONS.digest! },
  { key: 'weekly_review', name: 'Weekly review', description: 'Each organization reviews the week and what its agents learned.', cron: SYSTEM_CRONS.weekly_review! },
];

const BACKUPS_KEPT = 7;

/**
 * Governance sweep (budget auto-resume, approval expiry, stale work). There is no dedicated job kind for it,
 * so it rides on the `dream` (maintenance) kind, told apart by `payload.task`.
 */
const GOVERNANCE_TASK = 'governance_sweep';
const GOVERNANCE_CRON = '*/15 * * * *';
export const SKILL_ADAPT_TASK_TYPE = 'skill-adapt';

/** Scheduler hooks the governance context exposes beyond the `Governance` contract. */
interface GovernanceMaintenance {
  resumeBudgetPaused?(orgId: string): string[];
  expireApprovals?(now?: number): unknown[];
}

export interface SystemJobs {
  /** Resolves once every review verdict seen so far has been fed to the learning loop. */
  idle(): Promise<void>;
  /** Detach the bus subscriptions. */
  dispose(): void;
}

/**
 * `liveRunIds` lists the runs in flight right now. With it, the governance sweep also frees
 * browser leases held by runs that ended without releasing them (and stops their browsers),
 * so a wedged teardown blocks an agent for at most one sweep instead of until a restart.
 */
export function registerSystemJobs(k: Kernel, d: RuntimeDeps, scheduler: Scheduler, liveRunIds?: () => string[]): SystemJobs {
  const unsubs: Array<() => void> = [];
  const maintenance = d.governance as typeof d.governance & GovernanceMaintenance;
  const again = (kind: JobKind) => {
    const cron = SYSTEM_CRONS[kind];
    const runAt = cron ? nextCron(cron, k.clock.now()) : null;
    if (runAt !== null) scheduler.queue.enqueue({ kind, runAt, dedupeKey: `sys:${kind}`, maxAttempts: 1 });
  };
  const recurring = (kind: JobKind, fn: () => Promise<void>) =>
    scheduler.registerHandler(kind, async () => {
      try {
        await fn();
      } finally {
        again(kind);
      }
    });
  const eachAgent = async (fn: (orgId: string, agentId: string) => Promise<unknown>) => {
    for (const org of d.org.listOrgs()) {
      if (d.governance.killSwitch.isEngaged(org.id)) continue;
      for (const agent of d.org.listAgents(org.id, { status: 'active' })) {
        await fn(org.id, agent.id).catch((err) => k.log.warn({ err, agentId: agent.id }, 'system job step failed'));
      }
    }
  };

  /** Agents paused at 100% of a cap go back to work once every cap that applies to them has room again. */
  const resumeBudgetPaused = (orgId?: string): string[] => {
    const resumed: string[] = [];
    if (!maintenance.resumeBudgetPaused) return resumed;
    for (const org of d.org.listOrgs()) {
      if (orgId && org.id !== orgId) continue;
      try {
        resumed.push(...maintenance.resumeBudgetPaused(org.id));
      } catch (err) {
        k.log.warn({ err, orgId: org.id }, 'budget auto-resume failed');
      }
    }
    if (resumed.length) k.log.info({ resumed: resumed.length }, 'resumed budget-paused agents');
    return resumed;
  };
  const governanceSweep = (): void => {
    try {
      maintenance.expireApprovals?.(k.clock.now());
    } catch (err) {
      k.log.warn({ err }, 'approval expiry failed');
    }
    resumeBudgetPaused();
    if (d.browser && liveRunIds) {
      try {
        d.browser.recoverLeases(liveRunIds());
      } catch (err) {
        k.log.warn({ err }, 'browser lease recovery failed');
      }
    }
    try {
      // Work idle past its priority's window: its agent is nudged, then it moves up the reporting line.
      sweepStaleWork(k, d, (orgId, agentId, wake) => scheduler.wake(orgId, agentId, wake));
    } catch (err) {
      k.log.warn({ err }, 'stale-work sweep failed');
    }
  };
  const scheduleGovernance = (): void => {
    const runAt = nextCron(GOVERNANCE_CRON, k.clock.now());
    if (runAt !== null) scheduler.queue.enqueue({ kind: 'dream', runAt, payload: { task: GOVERNANCE_TASK }, dedupeKey: `sys:${GOVERNANCE_TASK}`, maxAttempts: 1 });
  };

  scheduler.registerHandler('dream', async (job) => {
    if (job.payload.task === GOVERNANCE_TASK) {
      // Month rollover (the budget window is a UTC month) and expired approvals: checked on the clock.
      try {
        governanceSweep();
      } finally {
        scheduleGovernance();
      }
      return;
    }
    try {
      await eachAgent((orgId, agentId) => d.memory.consolidate(orgId, agentId));
      for (const org of d.org.listOrgs()) d.memory.snapshotScorecards(org.id);
      scheduler.queue.prune();
    } finally {
      again('dream');
    }
  });
  // A cap edit (org / dept / agent / project, or an approved budget raise) can make room at once.
  unsubs.push(k.bus.on('org.updated', (e) => void resumeBudgetPaused(e.orgId)));
  unsubs.push(k.bus.on('agent.updated', (e) => void resumeBudgetPaused(e.orgId)));
  unsubs.push(k.bus.on('budget.updated', (e) => void resumeBudgetPaused(e.orgId)));
  unsubs.push(k.bus.on('approval.decided', (e) => void (e.status === 'approved' && resumeBudgetPaused(e.orgId))));

  recurring('backup', async () => {
    const dir = k.paths.ensure(k.paths.backups);
    const stamp = new Date(k.clock.now()).toISOString().slice(0, 10);
    const dest = join(dir, `conductor-${stamp}.db`);
    rmSync(dest, { force: true });
    vacuumInto(k.sqlite, dest);
    const old = readdirSync(dir).filter((f) => /^conductor-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort().reverse().slice(BACKUPS_KEPT);
    for (const f of old) rmSync(join(dir, f), { force: true });
    k.audit.record({ orgId: null, actor: SYSTEM, action: 'backup.created', data: { file: dest } });
  });

  recurring('skill_retire', async () => {
    const retired = await d.skills.retireStale(k.clock.now());
    if (retired.length) k.log.info({ retired: retired.length }, 'retired stale skills');
    // Keep each agent's library to the procedures worth having (merge overlaps, drop one-offs).
    if (d.skills.consolidate) {
      for (const org of d.org.listOrgs()) {
        await d.skills.consolidate({ orgId: org.id, onlyChanged: true }).catch((err) => k.log.warn({ err, orgId: org.id }, 'skill consolidation failed'));
      }
    }
  });

  recurring('weekly_review', async () => {
    for (const org of d.org.listOrgs()) {
      await d.memory.weeklyReview(org.id).catch((err) => k.log.warn({ err, orgId: org.id }, 'weekly review failed'));
    }
  });

  recurring('digest', async () => {
    for (const org of d.org.listOrgs()) {
      const text = buildDigest(k, d, org.id, org.name);
      k.bus.emit('notification', { orgId: org.id, kind: 'digest', title: `Morning digest — ${org.name}`, body: text });
    }
  });

  // Post-run reflection (step 8) runs off the run slot so the agent frees up immediately.
  scheduler.registerHandler('reflect', async (job) => {
    const runId = job.payload.runId as string;
    const orgId = job.orgId!;
    const skillIds = (job.payload.skillIds as string[] | undefined) ?? [];
    const operatorMessage = typeof job.payload.operatorMessage === 'string' ? job.payload.operatorMessage : undefined;
    const correction = job.payload.correction === true;
    const reflection = await d.memory.reflect(orgId, runId, { skillIds, ...(operatorMessage ? { operatorMessage, correction } : {}) });
    const run = k.db.select().from(runs).where(and(eq(runs.id, runId), eq(runs.orgId, orgId))).get();
    if (run && skillIds.length) {
      await d.skills.recordUsage({
        orgId, runId, agentId: run.agentId, skillIds, success: reflection.grade.success,
        humanEdited: reflection.grade.reviewOutcome === 'edited', costUsd: run.costUsd, steps: run.steps,
      });
    }
  });

  // ── Review verdicts → learning ─────────────────────────────────────────
  // Reflection runs right after the run, before anyone reviewed the work. When the verdict lands the
  // run is re-graded (scorecards read the grade), the usages of the skills it loaded are corrected
  // (which can auto-revert a regressed version), and then the agent revises the skills a human had to
  // correct — on its own, against its memory of the work, with no issue or approval in between.
  const reviews = new Map<string, Promise<void>>();
  const onReview = (orgId: string, issueId: string): void => {
    if (!d.memory.applyReview) return;
    const key = `${orgId}:${issueId}`;
    const next: Promise<void> = (reviews.get(key) ?? Promise.resolve())
      .then(() => applyReview(orgId, issueId))
      .catch((err) => k.log.warn({ err, orgId, issueId }, 'could not feed the review verdict to the learning loop'))
      .finally(() => {
        if (reviews.get(key) === next) reviews.delete(key);
      });
    reviews.set(key, next);
  };
  const applyReview = async (orgId: string, issueId: string): Promise<void> => {
    const regrade = await d.memory.applyReview?.(orgId, issueId);
    if (!regrade) return;
    const outcome = regrade.grade.reviewOutcome;
    const res = (await d.skills.recordReview?.({ orgId, runId: regrade.runId, success: regrade.grade.success, humanEdited: outcome === 'edited' })) ?? { updated: [], reverted: [] };
    if (outcome !== 'edited' && outcome !== 'rejected') return;
    if (res.updated.length === 0 || !d.memory.curateAfterReview) return;
    await d.memory.curateAfterReview(orgId, regrade.runId);
  };
  unsubs.push(k.bus.on('issue.reviewed', (e) => onReview(e.orgId, e.issueId)));
  // The work context reports a verdict as a status change (accepted/edited → done, rejected → todo);
  // `applyReview` is idempotent and ignores issues without a verdict.
  unsubs.push(k.bus.on('issue.updated', (e) => void ((e.status === 'done' || e.status === 'todo') && onReview(e.orgId, e.issueId))));

  // The eval gate: a new draft skill, and a patch to a live skill (a pending candidate version), are
  // replayed in the sandbox. Nothing here waits for the owner: a win goes live; when the replay cannot
  // run or cannot decide, the agent's own evaluation that produced the change stands (usage-based
  // auto-revert is the safety net); only a clear loss keeps a change out.
  /** Version of the patch waiting behind a live skill, if any (the newest version is ahead of the live one). */
  const pendingCandidate = (skill: { id: string; status: string; version: number }): number | null => {
    if (skill.status !== 'active' || typeof d.skills.history !== 'function') return null;
    const newest = d.skills.history(skill.id)[0];
    return newest && newest.version > skill.version && !newest.eval ? newest.version : null;
  };
  const settle = async (skill: { id: string; orgId: string | null; name: string; source?: string | null }, candidate: number | null, verdict: 'won' | 'self_evaluated' | 'imported' | 'lost', why: string): Promise<void> => {
    const data = { name: skill.name, candidateVersion: candidate, verdict, why, ...(verdict === 'imported' ? { source: skill.source } : {}) };
    if (verdict === 'lost') {
      // A draft that lost to "no skill" is deleted; a losing patch simply never replaces the live version.
      if (candidate === null) await d.skills.delete(skill.id, SYSTEM, `lost its evaluation (${why})`);
      k.audit.record({ orgId: skill.orgId, actor: SYSTEM, action: 'skill.change_rejected', entityKind: 'skill', entityId: skill.id, data });
      return;
    }
    await d.skills.activate(skill.id, SYSTEM, verdict === 'imported' ? { imported: true } : { selfEvaluated: verdict === 'self_evaluated' });
    if (verdict === 'self_evaluated') k.audit.record({ orgId: skill.orgId, actor: SYSTEM, action: 'skill.self_activated', entityKind: 'skill', entityId: skill.id, data });
    if (verdict === 'imported') k.audit.record({ orgId: skill.orgId, actor: SYSTEM, action: 'skill.import_accepted', entityKind: 'skill', entityId: skill.id, data });
  };
  /**
   * A skill only its author loads may go live on the author's own evaluation (usage-based auto-revert
   * backs it). A shared skill — department, organization, global — changes how others work, so it must
   * win its replay: an undecidable replay is retried, and after `SHARED_EVAL_TRIES` the owner is asked once.
   */
  const SHARED_EVAL_TRIES = 3;
  const SHARED_EVAL_RETRY_MS = 6 * 3_600_000;
  const holdShared = (skill: { id: string; orgId: string | null; name: string; scope: string }, candidate: number | null, why: string, tries: number): void => {
    const data = { name: skill.name, scope: skill.scope, candidateVersion: candidate, why, tries };
    k.audit.record({ orgId: skill.orgId, actor: SYSTEM, action: 'skill.held_for_evidence', entityKind: 'skill', entityId: skill.id, data });
    if (tries < SHARED_EVAL_TRIES) {
      scheduler.queue.enqueue({
        kind: 'skill_eval', orgId: skill.orgId, payload: { skillId: skill.id, tries: tries + 1 },
        dedupeKey: `skilleval:${skill.id}:${candidate ?? 'draft'}:try${tries + 1}`, runAt: k.clock.now() + SHARED_EVAL_RETRY_MS, maxAttempts: 1,
      });
      return;
    }
    if (skill.orgId) {
      k.bus.emit('notification', {
        orgId: skill.orgId, kind: 'skill', title: `Shared skill change needs a look: ${skill.name}`,
        body: `A change to the ${skill.scope} skill "${skill.name}" could not be verified by replay after ${tries} tries (${why}). It is not live. Activate it from the Skills page if it looks right, or leave it.`,
        data: { skillId: skill.id, candidateVersion: candidate },
      });
    }
  };
  scheduler.registerHandler('skill_eval', async (job) => {
    const skillId = job.payload.skillId as string;
    const tries = typeof job.payload.tries === 'number' ? job.payload.tries : 1;
    const skill = d.skills.get(skillId);
    const candidate = pendingCandidate(skill);
    if (skill.status !== 'draft' && candidate === null) return;
    // A third-party import is accepted on its safety scan (a blocked one is quarantined, never a draft):
    // there is no issue to replay, and it is judged in use. Its later patches (upstream updates) are
    // still replayed when they can be; when they cannot, they go live with usage-based auto-revert behind them.
    const imported = isImported(skill);
    if (imported && candidate === null) return settle(skill, null, 'imported', 'third-party import: accepted on the safety scan');
    const shared = skill.scope === 'dept' || skill.scope === 'org' || skill.scope === 'global';
    const unverified = (why: string) =>
      imported ? settle(skill, candidate, 'imported', why) : shared ? holdShared(skill, candidate, why, tries) : settle(skill, candidate, 'self_evaluated', why);
    let result: Awaited<ReturnType<typeof d.skills.evaluate>>;
    try {
      result = await d.skills.evaluate(skillId);
    } catch (err) {
      return unverified(`not replayable: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (result.passed) return settle(skill, candidate, 'won', `score ${result.score}`);
    if (result.needsReview) return unverified('replay inconclusive');
    return settle(skill, candidate, 'lost', `score ${result.score}`);
  });
  unsubs.push(k.bus.on('skill.changed', (e) => {
    if (e.status !== 'draft' && e.status !== 'active') return;
    try {
      const skill = d.skills.get(e.skillId);
      const candidate = pendingCandidate(skill);
      // Agent-authored drafts and imports are settled automatically; so is every pending patch of a live skill.
      if (candidate !== null || (skill.status === 'draft' && (skill.author.startsWith('agent:') || isImported(skill)))) {
        const dedupeKey = candidate === null ? `skilleval:${e.skillId}` : `skilleval:${e.skillId}:v${candidate}`;
        scheduler.queue.enqueue({ kind: 'skill_eval', orgId: e.orgId, payload: { skillId: e.skillId }, dedupeKey, runAt: k.clock.now() + 5_000, maxAttempts: 1 });
      }
    } catch {
      /* skill vanished */
    }
  }));

  if (d.options?.systemJobs !== false) {
    for (const kind of Object.keys(SYSTEM_CRONS) as JobKind[]) again(kind);
    scheduleGovernance();
  }

  return {
    async idle() {
      while (reviews.size > 0) await Promise.allSettled([...reviews.values()]);
    },
    dispose() {
      for (const off of unsubs.splice(0)) off();
    },
  };
}

/** The morning digest: what happened overnight, what it cost, what needs the owner. */
export function buildDigest(k: Kernel, d: RuntimeDeps, orgId: string, orgName: string): string {
  const since = k.clock.now() - 24 * 3_600_000;
  const closed = k.db.select({ title: issues.title, number: issues.number }).from(issues)
    .where(and(eq(issues.orgId, orgId), eq(issues.status, 'done'), gte(issues.closedAt, since))).all();
  const open = k.db.select({ id: issues.id, parentIssueId: issues.parentIssueId, title: issues.title, status: issues.status, blockedReason: issues.blockedReason, blockedBy: issues.blockedBy, reviewerAgentId: issues.reviewerAgentId })
    .from(issues).where(and(eq(issues.orgId, orgId), inArray(issues.status, ['backlog', 'todo', 'in_progress', 'in_review', 'blocked', 'scheduled']))).all();
  const runStats = k.db.select({ n: sql<number>`count(*)`, failed: sql<number>`sum(case when ${runs.status} = 'failed' then 1 else 0 end)` })
    .from(runs).where(and(eq(runs.orgId, orgId), gte(runs.createdAt, since), sql`${runs.outcome} is not 'no_work'`)).get();
  const spend = d.governance.budgets.summary(orgId, { since });
  const pending = d.governance.approvals.list(orgId, { status: 'pending' });

  const lines = [
    `${orgName} — last 24 hours`,
    `Runs: ${runStats?.n ?? 0} (${runStats?.failed ?? 0} failed) · Spend: $${spend.totalUsd.toFixed(2)}${spend.seatSeconds ? ` + ${Math.round(spend.seatSeconds / 60)} min seat time` : ''}`,
    `Issues closed: ${closed.length}`,
    ...closed.slice(0, 10).map((c) => `  ✓ #${c.number} ${c.title}`),
  ];
  if (pending.length) lines.push(`Approvals waiting on you: ${pending.length}`, ...pending.slice(0, 5).map((a) => `  • ${a.title}`));
  // Blocked work and reviews are listed only when the next step is the owner's, the same rule as the Needs-you inbox.
  const signIns = k.db.select({ issueId: browserSessions.issueId, expiresAt: browserSessions.expiresAt }).from(browserSessions)
    .where(and(eq(browserSessions.orgId, orgId), inArray(browserSessions.status, ['pending', 'active']))).all();
  const decided = {
    approvalIssues: new Set(pending.flatMap((a) => (a.issueId ? [a.issueId] : []))),
    takeoverIssues: new Set(signIns.flatMap((t) => (t.issueId && t.expiresAt > k.clock.now() ? [t.issueId] : []))),
  };
  // Reviews an agent reviewer owns are not the owner's to do; only the ones waiting on the owner are listed.
  const review = open.filter((w) => w.status === 'in_review' && !w.reviewerAgentId);
  const blocked = open.filter((w) => w.status === 'blocked' && blockedOnOwner(w, open, decided)).map((w) => ({ title: w.title, reason: w.blockedReason }));
  const waiting = [...review, ...blocked];
  if (review.length) lines.push(`Ready for your review: ${review.length}`, ...review.slice(0, 5).map((w) => `  • ${w.title}`));
  if (blocked.length) lines.push(`Blocked: ${blocked.length}`, ...blocked.slice(0, 5).map((w) => `  • ${w.title}${w.reason ? ` (${w.reason})` : ''}`));
  if (!closed.length && !pending.length && !waiting.length && !(runStats?.n ?? 0)) lines.push('Quiet night — nothing to report.');
  return lines.join('\n');
}

/** `caffeinate`-style power assertion held only while runs are active (macOS). */
export class PowerAssertion {
  private child: ChildProcess | null = null;

  constructor(private readonly enabled: boolean) {}

  set(active: boolean): void {
    if (!this.enabled || process.platform !== 'darwin') return;
    if (active && !this.child) {
      try {
        // -i: prevent idle sleep; -w: release automatically if the daemon dies.
        this.child = spawn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
        this.child.on('exit', () => (this.child = null));
        this.child.on('error', () => (this.child = null));
        this.child.unref();
      } catch {
        this.child = null;
      }
    } else if (!active && this.child) {
      this.child.kill('SIGTERM');
      this.child = null;
    }
  }
}
