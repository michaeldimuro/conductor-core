import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Kernel } from '../contracts/kernel.js';
import type { Agent, Department, Goal, Issue, Organization, Run } from '../contracts/rows.js';
import type { RunContext, RunEvent } from '../contracts/adapter.js';
import type { ToolCallContext } from '../contracts/tools.js';
import type { BudgetStatus, WorkerJob, RecallBundle, RunSkip } from '../contracts/services.js';
import type { CapabilitySnapshot } from '../contracts/types.js';
import { errorMessage } from '../shared/errors.js';
import { RESUMED_FROM, RunJournal } from './journal.js';
import { buildSystemPrompt, buildTaskPrompt, type TaskPromptInput } from './prompt.js';
import { trackerIndex } from '../work/trackers.js';
import { appIndex } from '../work/apps.js';
import { effectiveBinding, resolveChain, NATIVE_SKILL_ADAPTERS } from './binding.js';
import { settleIssue } from './settle.js';
import { approvalBrief, unparkForApproval } from './approval-wake.js';
import { EvalGateway } from './eval-gateway.js';
import { runTokenTtl } from './pause.js';
import { budgetBlock, overCap, preflight, skipOf } from './preflight.js';
import { skillContentHash } from './snapshot.js';
import { SpendMeter, type SpendDelta } from './spend.js';
import type { RunHandle, SupervisedResult, Supervisor } from './supervisor.js';
import type { RunRequest, RunSummary, RuntimeDeps } from './types.js';

export interface ActiveRun {
  run: Run;
  org: Organization;
  agent: Agent;
  dept: Department;
  issueId: string | null;
  checkedOut: boolean;
  workspacePath: string;
  provider: string;
  handle: RunHandle | null;
  secrets: string[];
  cancelReason: string | null;
  paused: boolean;
  mode: NonNullable<RunRequest['mode']>;
  /** Real time the adapter started; with `pausedAt` / `pausedMs` it gives the wall time actually used. */
  execStartedAt: number | null;
  pausedAt: number | null;
  pausedMs: number;
  /** Project the run's spend is booked to (the checked-out issue's project). */
  projectId: string | null;
  /** Records metered spend while the run is in flight. */
  spend: SpendMeter | null;
  /** Set when in-run spend hit a cap shared with other runs. */
  budgetStop: boolean;
}

const EMPTY_RECALL: RecallBundle = { profile: '', ownerModel: '', memories: [] };

/**
 * Executes ONE run of the heartbeat loop (PRD "The heartbeat loop"):
 * wake+resolve → recall → inbox → checkout → plan/execute → report → (reflect is queued).
 */
export class RunExecutor {
  readonly active = new Map<string, ActiveRun>();
  /** Hook the scheduler sets to queue the post-run reflection. */
  onFinished: (run: Run, mode: ActiveRun['mode']) => void = () => {};
  readonly evalGateway: EvalGateway;

  constructor(
    private readonly k: Kernel,
    private readonly d: RuntimeDeps,
    readonly journal: RunJournal,
    private readonly supervisor: Supervisor,
  ) {
    this.evalGateway = new EvalGateway(d.governance.tokens, k.log, k);
  }

  /** Agents currently mid-run (per-agent concurrency is 1). */
  busyAgents(): Set<string> {
    return new Set([...this.active.values()].filter((a) => a.mode !== 'eval').map((a) => a.agent.id));
  }

  toolContext(runId: string): ToolCallContext | null {
    const a = this.active.get(runId);
    // Eval runs are sandboxed: their token must not open the real gateway (connectors, tasks, memory).
    if (!a || a.mode === 'eval') return null;
    return {
      orgId: a.org.id, agentId: a.agent.id, deptId: a.dept.id, runId, issueId: a.issueId,
      workspacePath: a.workspacePath, autonomyLevel: a.agent.autonomyLevel,
    };
  }

  async execute(req: RunRequest): Promise<RunSummary> {
    const mode = req.mode ?? 'loop';
    const started = this.k.clock.now();
    const skip = (s: RunSkip): RunSummary => ({
      runId: null, outcome: 'skipped', finalText: '', provider: null, costUsd: 0, steps: 0, tokens: 0, wallMs: 0, skipped: s.reason, skip: s,
    });
    const noWork = (reason = 'no work'): RunSummary => skip(skipOf('no_work', reason, false));

    // ── 1. Wake and resolve ────────────────────────────────────────────────
    const pinned = req.issueId ? this.d.work.findIssue(req.orgId, req.issueId) : null;
    const pre = preflight(this.k, this.d, this.journal, { orgId: req.orgId, agentId: req.agentId, mode, projectId: pinned?.projectId ?? null });
    if (!pre.ok) return skip(pre.skip);
    const { org, agent, dept } = pre;
    let budget: BudgetStatus = pre.budget;

    // A planning wake decomposes one goal; it is void once the goal is gone or already has open issues.
    // A goal whose planned work all closed without achieving it is planned again (with what was done so far).
    let planGoal: Goal | null = null;
    let planHistory: TaskPromptInput['planHistory'];
    if (mode === 'loop' && req.goalId) {
      planGoal = this.d.work.listGoals(org.id, { status: 'active' }).find((g) => g.id === req.goalId) ?? null;
      const under = planGoal ? this.d.work.listIssues(org.id, { goalId: planGoal.id, limit: 500 }) : [];
      if (!planGoal || under.some((x) => x.status !== 'done' && x.status !== 'cancelled')) return noWork('goal already planned');
      if (under.length > 0) {
        const done = under.filter((x) => x.status === 'done');
        planHistory = {
          done: done.length, cancelled: under.length - done.length,
          recent: done.sort((a, b) => (b.closedAt ?? 0) - (a.closedAt ?? 0)).slice(0, 8).map((x) => `#${x.number} ${x.title}`),
        };
      }
    }

    // Woken because approvals it asked for were decided or expired: say which and how, and put the parked issue back in play.
    const approvalNote = mode === 'loop' && req.approvalIds?.length ? approvalBrief(this.k, this.d, org.id, agent.id, req.approvalIds, pinned) : null;
    if (approvalNote && pinned) unparkForApproval(this.d, org.id, agent.id, pinned);

    // ── 3–4. Inbox and atomic checkout ─────────────────────────────────────
    // (Done before the run row exists so an idle heartbeat costs nothing.)
    const inbox = mode === 'loop' ? this.d.work.inbox(org.id, agent.id) : null;
    // Reviews waiting for this agent's verdict. A wake pinned to one runs that review (nothing is checked out).
    const reviews = !planGoal ? (inbox?.reviews ?? []) : [];
    const pinnedReview = pinned ? (reviews.find((r) => r.id === pinned.id) ?? null) : null;
    const candidates: Issue[] = [];
    if (mode === 'loop' && !planGoal && !pinnedReview) {
      if (pinned && pinned.assigneeAgentId === agent.id) candidates.push(pinned);
      for (const i of inbox?.issues ?? []) if (i.id !== pinned?.id) candidates.push(i);
    }
    const goals = mode === 'loop' ? this.d.work.listGoals(org.id, { ownerAgentId: agent.id, status: 'active' }) : [];
    const hasReplies = !planGoal && !!inbox && (inbox.mentions.length > 0 || inbox.newComments.length > 0);
    const proactive = agent.autonomyLevel >= 2 && goals.length > 0 && req.trigger === 'heartbeat';
    const hasOtherWork = hasReplies || proactive || !!req.prompt || !!planGoal || !!approvalNote || reviews.length > 0;
    if (mode === 'loop' && candidates.length === 0 && !hasOtherWork) return noWork();

    // Checkout first (it only needs a run id) so losing every race leaves no trace.
    const runId = this.journal.newRunId();
    let issue: Issue | null = null;
    let checkedOut = false;
    if (mode === 'loop') {
      let overProject: RunSkip | null = null;
      for (const c of candidates) {
        if (!this.d.work.checkout(org.id, c.id, runId)) continue;
        // The wake-time budget check only knew the pinned issue's project: re-check for the issue actually taken.
        if (c.projectId && c.projectId !== (pinned?.projectId ?? null)) {
          const projectBudget = this.d.governance.budgets.check(org.id, agent.id, c.projectId);
          const blocked = budgetBlock(projectBudget, agent, org);
          if (blocked) {
            this.d.work.release(org.id, c.id, runId, { status: 'todo' });
            overProject = blocked;
            continue;
          }
          budget = projectBudget;
        }
        issue = this.d.work.getIssue(org.id, c.id);
        checkedOut = true;
        break;
      }
      if (!issue && !hasOtherWork) return overProject ? skip(overProject) : noWork('no work (nothing could be checked out)');
    } else if (pinned) {
      issue = pinned;
    }
    // Nothing checked out: review instead (the pinned review, else the oldest waiting). Not linked to the
    // run row — a review run is not work on the issue, and must not be graded as such.
    const reviewing = mode === 'loop' && !issue ? (pinnedReview ?? reviews[0] ?? null) : null;

    const run = this.journal.create({ id: runId, orgId: org.id, orgSlug: org.slug, agentId: agent.id, issueId: issue?.id ?? null, trigger: req.trigger });
    const entry: ActiveRun = {
      run, org, agent, dept, issueId: issue?.id ?? null, checkedOut, workspacePath: '', provider: '',
      handle: null, secrets: [], cancelReason: null, paused: false, mode,
      execStartedAt: null, pausedAt: null, pausedMs: 0, projectId: issue?.projectId ?? null, spend: null, budgetStop: false,
    };
    this.active.set(run.id, entry);

    let result: SupervisedResult;
    let evalDir: string | null = null;
    try {
      // Playbook issues expand into their steps instead of being worked directly.
      if (issue && entry.checkedOut && issue.playbookId && this.d.work.listIssues(org.id, { parentIssueId: issue.id, limit: 1 }).length === 0) {
        const children = this.d.work.runPlaybook(org.id, issue.playbookId, issue.id, { kind: 'system', id: 'runtime' });
        this.d.work.addComment(org.id, issue.id, { body: `Playbook started: ${children.length} step issue(s) created.`, runId: run.id }, { kind: 'system', id: 'runtime' });
        this.d.work.release(org.id, issue.id, run.id, { status: 'blocked', blockedReason: 'waiting_on_children' });
        entry.checkedOut = false;
        this.finishRun(entry, null, 'completed', started);
        return { runId: run.id, outcome: 'completed', finalText: 'playbook expanded', provider: null, costUsd: 0, steps: 0, tokens: 0, wallMs: 0 };
      }

      // ── Capability snapshot (skills, connectors, budget) ─────────────────
      const binding = effectiveBinding(agent, org);
      const { chain, skipped } = await resolveChain(this.k, this.d.registry, binding, org.slug);
      if (chain.length === 0) throw new Error(`no usable provider for ${agent.name}: ${skipped.join('; ') || 'empty binding'}`);
      const primary = chain[0]!;
      entry.provider = primary.adapterId;
      entry.secrets = chain.flatMap((c) => Object.values(c.secrets));

      const skills = mode === 'eval' ? (req.evalSkills ?? []) : this.d.skills.resolveForAgent(org.id, agent.id);
      const connectors = mode === 'eval' ? [] : await this.d.connectors.snapshot(org.id, agent.id);
      const snapshot: CapabilitySnapshot = {
        resolvedAt: this.k.clock.now(),
        skills: skills.map((s) => ({ id: s.id, name: s.name, scope: s.scope, version: s.version, contentHash: skillContentHash(this.d.skills, s) })),
        connectors,
        budget: { remainingUsd: budget.remainingUsd, capUsd: budget.tightest?.capUsd ?? null, tightestScope: budget.tightest?.scope ?? null },
        autonomyLevel: agent.autonomyLevel,
        provider: { adapter: primary.adapterId, model: primary.model },
      };
      this.journal.snapshot(run.id, snapshot);
      this.journal.update(run.id, { provider: primary.adapterId, model: primary.model });

      // ── 2. Recall ────────────────────────────────────────────────────────
      this.journal.setPhase(run.id, 'recall');
      const recall =
        mode === 'eval'
          ? EMPTY_RECALL
          : await this.d.memory
              // A planning run recalls by the goal, so lessons learned from accepted work shape the next plan.
              .recall(org.id, agent.id, { title: (issue ?? reviewing)?.title ?? planGoal?.title ?? req.recallHint ?? req.prompt ?? agent.goal, body: (issue ?? reviewing)?.body ?? planGoal?.description ?? '', taskType: (issue ?? reviewing)?.taskType ?? null }, { runId: run.id })
              .catch((err) => {
                this.k.log.warn({ err, runId: run.id }, 'memory recall failed; continuing without it');
                return EMPTY_RECALL;
              });

      // ── Workspace ────────────────────────────────────────────────────────
      if (mode === 'eval') {
        const root = this.k.paths.ensure(join(this.k.paths.runDir, 'evals'));
        evalDir = mkdtempSync(join(root, 'eval-'));
        entry.workspacePath = evalDir;
      } else {
        const focus = issue ?? reviewing;
        const project = focus?.projectId ? this.d.work.getProject(org.id, focus.projectId) : null;
        entry.workspacePath = project?.workspacePath ?? this.k.paths.agentWorkspace(org.slug, agent.slug);
        mkdirSync(entry.workspacePath, { recursive: true });
      }

      // ── 5–6. Plan + execute ──────────────────────────────────────────────
      const task: TaskPromptInput = { mode: 'proactive', orgSlug: org.slug, triggerNote: req.triggerNote, goals, now: this.k.clock.now() };
      if (planGoal) {
        task.mode = 'plan';
        task.planGoal = planGoal;
        if (planHistory) task.planHistory = planHistory;
      } else if (mode !== 'loop' || ((req.prompt || approvalNote) && !issue)) {
        task.mode = mode === 'chat' ? 'chat' : 'custom';
        task.customPrompt = [approvalNote, req.prompt].filter(Boolean).join('\n\n');
        task.issue = issue;
      } else if (reviewing) {
        task.mode = 'review';
        task.issue = reviewing;
        task.goal = reviewing.goalId ? this.d.work.getGoal(org.id, reviewing.goalId) : null;
        task.comments = this.d.work.listComments(org.id, reviewing.id);
        task.files = this.d.work.listIssueFiles?.(org.id, reviewing.id) ?? [];
        task.inbox = inbox ?? undefined;
      } else if (issue) {
        task.mode = 'issue';
        task.issue = issue;
        task.goal = issue.goalId ? this.d.work.getGoal(org.id, issue.goalId) : null;
        task.parent = issue.parentIssueId ? this.d.work.findIssue(org.id, issue.parentIssueId) : null;
        task.children = this.d.work.listIssues(org.id, { parentIssueId: issue.id });
        task.comments = this.d.work.listComments(org.id, issue.id);
        task.files = this.d.work.listIssueFiles?.(org.id, issue.id) ?? [];
        task.approvalNote = approvalNote;
        if (req.prompt) task.triggerNote = [req.triggerNote, req.prompt].filter(Boolean).join(' — ');
        task.inbox = inbox ?? undefined;
      } else if (hasReplies && inbox) {
        task.mode = 'inbox';
        task.inbox = inbox;
      }

      const runToken = this.d.governance.tokens.issueRunToken(org.id, agent.id, run.id, runTokenTtl(this.d.governance.tokens, agent.maxWallMs));
      entry.secrets.push(runToken);
      // Eval runs get their own gateway: the skills under evaluation (read-only) plus file tools confined
      // to the throwaway eval workspace — never connectors, the browser, tasks or memory.
      const evalGate =
        mode === 'eval'
          ? await this.evalGateway.open(run.id, skills, runToken, { workspacePath: entry.workspacePath, orgId: org.id, agentId: agent.id, deptId: dept.id })
          : null;
      const baseUrl = evalGate?.baseUrl ?? this.d.baseUrl();
      const mainEndpoint = { name: 'conductor', url: `${baseUrl}/mcp`, headers: { Authorization: `Bearer ${runToken}` } };

      // A provider session is only resumed on the issue it belonged to — never attached to other work.
      const resumeSessionId =
        req.resumeSessionId && issue && checkedOut && issue.id === req.issueId && this.journal.sessionBelongsTo(org.id, agent.id, issue.id, req.resumeSessionId)
          ? req.resumeSessionId
          : undefined;
      if (req.resumeSessionId && !resumeSessionId) {
        this.journal.append(run, { type: 'status', status: 'previous provider session not resumed: it belongs to a different issue' });
      }
      // Journal-backed sessions (API adapters) chain: a later resume of THIS run replays the earlier runs too.
      const journalSession = resumeSessionId?.startsWith('conductor-run:') ? resumeSessionId.slice('conductor-run:'.length) : null;
      if (journalSession) this.journal.append(run, { type: 'status', status: `${RESUMED_FROM}${journalSession}` });

      const ctx: RunContext = {
        runId: run.id, orgId: org.id, agentId: agent.id, issueId: issue?.id ?? null,
        systemPrompt: buildSystemPrompt({
          org, dept, agent, recall, skills,
          manager: this.d.org.managerOf(org.id, agent.id),
          reports: this.d.org.reportsOf(org.id, agent.id),
          budgetRemainingUsd: budget.remainingUsd,
          nativeSkills: NATIVE_SKILL_ADAPTERS.has(primary.adapterId),
          trackers: trackerIndex(this.k, this.d.trackers, org.id),
          apps: appIndex(this.k, this.d.apps, org.id),
          plugins: this.d.plugins?.promptEntries(org.id, agent.id) ?? [],
        }),
        prompt: buildTaskPrompt(task),
        model: primary.model, config: primary.config, secrets: primary.secrets,
        skills,
        mcpEndpoints: [evalGate?.endpoint ?? mainEndpoint],
        workspacePath: entry.workspacePath,
        budgetCapUsd: budget.remainingUsd,
        maxSteps: agent.maxSteps, maxWallMs: agent.maxWallMs,
        runToken, apiBaseUrl: baseUrl,
        resumeSessionId,
        sandbox: { conductorHome: this.k.paths.home },
        ...(this.d.plugins ? { plugins: this.d.plugins.runEnv(org.id, agent.id) } : {}),
        // API adapters have no provider-side session: the journal of the interrupted run is the session.
        ...(journalSession ? { priorEvents: this.priorEvents(org.id, journalSession) } : {}),
      };
      const job: WorkerJob = { adapterId: primary.adapterId, ctx, chain };

      this.journal.setPhase(run.id, 'execute');
      this.k.bus.emit('run.started', { orgId: org.id, runId: run.id, agentId: agent.id, issueId: entry.issueId, trigger: req.trigger });
      this.k.audit.record({
        orgId: org.id, actor: { kind: 'agent', id: agent.id, runId: run.id }, action: 'run.started', entityKind: 'run', entityId: run.id,
        runId: run.id, issueId: entry.issueId ?? undefined, data: { trigger: req.trigger, provider: primary.adapterId, model: primary.model, mode, skippedProviders: skipped },
      });
      for (const s of skipped) this.journal.append(run, { type: 'status', status: `provider skipped — ${s}` });

      if (entry.cancelReason) {
        result = cancelledBeforeStart(job);
      } else {
        entry.spend = new SpendMeter((delta) => this.recordSpend(entry, delta, primary.adapterId, primary.model));
        const handle = this.supervisor.start(job, (e) => this.onEvent(entry, e));
        entry.handle = handle;
        entry.execStartedAt = Date.now();
        // Paused while still preparing: the clocks start stopped.
        if (entry.pausedAt !== null) {
          entry.pausedAt = entry.execStartedAt;
          handle.pause?.();
        }
        // A cancel can land between the decision to start and the handle existing.
        if (entry.cancelReason) void handle.cancel(entry.cancelReason);
        if (handle.pid) this.journal.update(run.id, { pid: handle.pid });
        result = await handle.done;
        if (entry.cancelReason && result.outcome === 'completed') result = { ...result, outcome: entry.budgetStop ? 'budget' : 'cancelled' };
      }
    } catch (err) {
      this.k.log.error({ err, runId: run.id }, 'run failed before/while executing');
      result = {
        outcome: 'failed', finalText: '', steps: 0, adapterId: entry.provider, model: null,
        usage: { tokensIn: 0, tokensOut: 0, costUsd: 0, subscription: false, seatSeconds: 0 },
        error: { kind: 'other', message: errorMessage(err) },
      };
    }

    // ── 7. Report ──────────────────────────────────────────────────────────
    const summary = await this.report(entry, result, started);
    if (mode === 'eval') this.evalGateway.closeRun(run.id);
    if (evalDir) {
      // Eval checks may assert on files the skill produced; list them before the sandbox is removed.
      try {
        summary.files = (readdirSync(evalDir, { recursive: true, withFileTypes: true }) as import('node:fs').Dirent[])
          .filter((e) => e.isFile()).map((e) => relative(evalDir, join(e.parentPath, e.name))).slice(0, 2000);
      } catch { /* listing is best-effort */ }
      rmSync(evalDir, { recursive: true, force: true });
    }
    return summary;
  }

  private onEvent(entry: ActiveRun, e: RunEvent): void {
    this.journal.append(entry.run, e, entry.secrets);
    if (e.type === 'session') this.journal.update(entry.run.id, { sessionId: e.sessionId });
    if (e.type === 'usage' && entry.spend && !entry.budgetStop) {
      try {
        if (entry.spend.add(e)) this.enforceSharedCaps(entry);
      } catch (err) {
        this.k.log.error({ err, runId: entry.run.id }, 'in-run cost recording failed');
      }
    }
  }

  private recordSpend(entry: ActiveRun, delta: SpendDelta, provider: string, model: string | null, extra: { subscription?: boolean; seatSeconds?: number } = {}): void {
    this.d.governance.budgets.record({
      orgId: entry.org.id, agentId: entry.agent.id, projectId: entry.projectId, runId: entry.run.id,
      category: entry.mode === 'eval' ? 'eval' : 'run', provider, model,
      tokensIn: delta.tokensIn, tokensOut: delta.tokensOut, costUsd: delta.costUsd,
      subscription: extra.subscription ?? false, seatSeconds: extra.seatSeconds ?? 0,
    });
  }

  /** After spend lands in the ledger: if any cap this run shares is now spent, end the run cleanly. */
  private enforceSharedCaps(entry: ActiveRun): void {
    const status = this.d.governance.budgets.check(entry.org.id, entry.agent.id, entry.projectId);
    if (!overCap(status)) return;
    entry.budgetStop = true;
    this.journal.append(entry.run, { type: 'status', status: `budget cap reached during the run — stopping (${status.reason ?? 'cap reached'})` });
    void this.cancel(entry.run.id, `budget cap reached: ${status.reason ?? 'cap reached'}`);
  }

  /** The org's active trackers for the system prompt (best effort: a failure never blocks a run). */
  private priorEvents(orgId: string, runId: string): RunEvent[] {
    try {
      return this.journal.sessionEvents(orgId, runId);
    } catch {
      return [];
    }
  }

  private async report(entry: ActiveRun, result: SupervisedResult, started: number): Promise<RunSummary> {
    const { run, org, agent } = entry;
    this.journal.setPhase(run.id, 'report');
    const outcome = entry.budgetStop ? 'budget' : entry.cancelReason && result.outcome !== 'completed' ? 'cancelled' : result.outcome;
    const u = result.usage;

    try {
      // Spend recorded during the run is not booked twice: only the remainder goes in now.
      const left = entry.spend ? entry.spend.remainder(u) : { tokensIn: u.tokensIn, tokensOut: u.tokensOut, costUsd: u.costUsd };
      if (left.costUsd > 0 || left.tokensIn > 0 || left.tokensOut > 0 || u.seatSeconds > 0) {
        this.recordSpend(entry, left, result.adapterId, result.model, { subscription: u.subscription, seatSeconds: u.seatSeconds });
      }
    } catch (err) {
      this.k.log.error({ err, runId: run.id }, 'cost recording failed');
    }

    if (entry.issueId && entry.checkedOut) {
      try {
        settleIssue(this.k, this.d, this.journal, {
          orgId: org.id, issueId: entry.issueId, runId: run.id, agent, outcome, finalText: result.finalText,
          errorMessage: entry.cancelReason ?? result.error?.message ?? null,
        });
      } catch (err) {
        this.k.log.error({ err, runId: run.id }, 'issue settlement failed; releasing lock');
        this.d.work.releaseAllForRun(org.id, run.id, 'todo');
      }
    }
    if (entry.mode === 'loop') this.d.work.markInboxSeen(org.id, agent.id);

    this.finishRun(entry, result, outcome, started);
    return {
      runId: run.id, outcome, finalText: result.finalText, provider: result.adapterId || null,
      costUsd: u.costUsd, steps: result.steps, tokens: u.tokensIn + u.tokensOut, wallMs: this.k.clock.now() - started,
    };
  }

  private finishRun(entry: ActiveRun, result: SupervisedResult | null, outcome: string, _started: number): void {
    const { run, org, agent } = entry;
    const ok = outcome === 'completed' || outcome === 'no_work';
    this.journal.finish(run.id, {
      status: outcome === 'cancelled' ? 'cancelled' : ok ? 'succeeded' : 'failed',
      outcome, phase: 'done',
      provider: result?.adapterId || entry.provider || null,
      model: result?.model ?? null,
      tokensIn: result?.usage.tokensIn ?? 0, tokensOut: result?.usage.tokensOut ?? 0,
      costUsd: result?.usage.costUsd ?? 0, subscription: result?.usage.subscription ?? false, seatSeconds: result?.usage.seatSeconds ?? 0,
      steps: result?.steps ?? 0,
      error: entry.cancelReason ?? result?.error?.message ?? null,
      ...(result?.sessionId ? { sessionId: result.sessionId } : {}),
    });
    this.active.delete(run.id);
    this.d.governance.tokens.revokeRunTokens(run.id);
    void this.d.connectors.endRun(run.id).catch((err) => this.k.log.warn({ err }, 'connector endRun failed'));
    void this.d.browser?.endRun(run.id).catch((err) => this.k.log.warn({ err }, 'browser endRun failed'));

    if (outcome !== 'no_work') {
      this.k.audit.record({
        orgId: org.id, actor: { kind: 'agent', id: agent.id, runId: run.id }, action: 'run.finished', entityKind: 'run', entityId: run.id,
        runId: run.id, issueId: entry.issueId ?? undefined,
        data: { outcome, costUsd: result?.usage.costUsd ?? 0, steps: result?.steps ?? 0, provider: result?.adapterId ?? null },
      });
    }
    this.k.bus.emit('run.finished', { orgId: org.id, runId: run.id, agentId: agent.id, issueId: entry.issueId, outcome });
    const finished = this.journal.find(run.id);
    if (finished) this.onFinished(finished, entry.mode);
  }

  async cancel(runId: string, reason: string): Promise<boolean> {
    const a = this.active.get(runId);
    if (!a) return false;
    a.cancelReason = reason;
    await a.handle?.cancel(reason);
    return true;
  }

  async cancelWhere(pred: (a: ActiveRun) => boolean, reason: string): Promise<number> {
    const targets = [...this.active.values()].filter(pred);
    await Promise.all(targets.map((a) => this.cancel(a.run.id, reason)));
    return targets.length;
  }
}

function cancelledBeforeStart(job: WorkerJob): SupervisedResult {
  return {
    outcome: 'cancelled', finalText: '', steps: 0, adapterId: job.adapterId, model: job.ctx.model,
    usage: { tokensIn: 0, tokensOut: 0, costUsd: 0, subscription: false, seatSeconds: 0 },
  };
}
