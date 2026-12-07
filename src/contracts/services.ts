import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Actor, CapabilitySnapshot, EvalExpectations, RunGrade, SkillEvalCase, SkillEvalResult, ToolPolicy, ProviderBinding } from './types.js';
import type {
  Approval, Skill, SkillVersion, Memory, Connector, ConnectorGrant, BrowserProfile, BrowserSession, Run, Scorecard, LedgerRow, ChatMessage,
} from './rows.js';
import type { ApprovalKind } from '../db/schema/governance.js';
import type { MemoryKind, MemoryScope } from '../db/schema/memory.js';
import type { Scope, ConnectorKind } from '../db/schema/capabilities.js';
import type { RunTrigger } from '../db/schema/runs.js';
import type { BuiltinToolProvider, ToolCallContext, ToolDef, ToolResult } from './tools.js';
import type { ResolvedSkillRef, RunContext, RunEvent, RunResult } from './adapter.js';

/* ───────────────────────── Governance ───────────────────────── */

export interface ApprovalService {
  /** True when this action kind needs board approval in this org (defaults + org policy). */
  requiresApproval(orgId: string, kind: ApprovalKind | string, ctx?: { amountUsd?: number }): boolean;
  request(input: {
    orgId: string; kind: ApprovalKind; title: string; payload?: Record<string, unknown>;
    requesterAgentId?: string | null; runId?: string | null; issueId?: string | null; expiresAt?: number | null;
  }): Approval;
  /** Emits `approval.decided`. The requesting context executes its own action on that event. */
  decide(orgId: string, approvalId: string, decision: 'approved' | 'denied', by: Actor, note?: string): Approval;
  get(orgId: string, approvalId: string): Approval;
  list(orgId: string | null, filter?: { status?: Approval['status']; kind?: string; issueId?: string; ids?: string[]; limit?: number }): Approval[];
  /**
   * Find an approved, unconsumed approval for (kind, matchKey) and mark it
   * consumed. `payload.matchKey` identifies the exact action (e.g. agent+tool+argsHash).
   */
  consume(orgId: string, kind: ApprovalKind, matchKey: string): Approval | null;
  /** Pending or approved-unconsumed approval for the same action, if any (avoids duplicates). */
  findOpen(orgId: string, kind: ApprovalKind, matchKey: string): Approval | null;
  /** First-send-to-new-recipient gate helpers. */
  isKnownRecipient(orgId: string, address: string): boolean;
  rememberRecipient(orgId: string, address: string): void;
}

export interface BudgetLine {
  scope: 'org' | 'dept' | 'agent' | 'project';
  id: string;
  capUsd: number | null;
  spentUsd: number;
  pct: number | null;
}

export interface BudgetStatus {
  allowed: boolean;
  /** Remaining under the tightest cap; null = uncapped everywhere. */
  remainingUsd: number | null;
  tightest: BudgetLine | null;
  lines: BudgetLine[];
  seat: { capSeconds: number | null; usedSeconds: number; allowed: boolean };
  reason?: string;
}

export interface BudgetService {
  /** Monthly caps at org, department, agent and project level; the tightest applies. */
  check(orgId: string, agentId: string, projectId?: string | null): BudgetStatus;
  /**
   * Record spend. Emits `budget.alert` (soft at 80%, hard at 100%); on hard
   * stop pauses the agent (status=paused, reason=budget) and emits agent.paused.
   */
  record(entry: {
    orgId: string; agentId?: string | null; projectId?: string | null; runId?: string | null;
    category?: string; provider?: string | null; model?: string | null;
    tokensIn?: number; tokensOut?: number; costUsd: number; subscription?: boolean; seatSeconds?: number;
  }): BudgetStatus | null;
  summary(orgId: string, opts?: { since?: number; until?: number }): {
    totalUsd: number; seatSeconds: number; lines: BudgetLine[];
    byAgent: Array<{ agentId: string; costUsd: number; tokensIn: number; tokensOut: number; runs: number }>;
    byDay: Array<{ day: string; costUsd: number }>;
  };
  ledger(orgId: string, opts?: { agentId?: string; limit?: number }): LedgerRow[];
}

export interface KillSwitch {
  /** orgId null = global. Engaging cancels in-flight runs via the `org.kill_switch` event. */
  engage(orgId: string | null, actor: Actor): void;
  release(orgId: string | null, actor: Actor): void;
  /** True when the global switch or this org's switch is engaged. */
  isEngaged(orgId: string): boolean;
  globalEngaged(): boolean;
}

export type Principal =
  | { kind: 'owner'; tokenId: string }
  | { kind: 'device'; tokenId: string }
  | { kind: 'run'; tokenId: string; orgId: string; agentId: string; runId: string };

export interface TokenService {
  issueOwnerToken(label?: string): string;
  issueDeviceToken(label: string, ttlMs: number): string;
  issueRunToken(orgId: string, agentId: string, runId: string, ttlMs: number): string;
  verify(token: string): Principal | null;
  revokeRunTokens(runId: string): void;
  /**
   * Optional: move the expiry of this run's live (unrevoked) run tokens to
   * `now + ttlMs`. The runtime calls it when a run is paused for a human and
   * again when it resumes, so paused time never expires the token. When it is
   * absent the runtime issues run tokens with a pause allowance instead.
   */
  extendRunToken?(runId: string, ttlMs: number): void;
  revoke(tokenId: string): void;
  /** Path of the 0600 file holding the local owner token used by the CLI. */
  ownerTokenFile(): string;
}

export interface Governance {
  approvals: ApprovalService;
  budgets: BudgetService;
  killSwitch: KillSwitch;
  tokens: TokenService;
}

/* ───────────────────────── Skills ───────────────────────── */

export interface SkillManageInput {
  action: 'create' | 'patch' | 'delete';
  name: string;
  description?: string;
  /** SKILL.md body (instructions) for create; full replacement body for patch when given. */
  body?: string;
  /** patch: targeted replacement instead of a full body. */
  find?: string;
  replace?: string;
  /** Extra files, relative path → content (scripts/, references/, assets/). */
  files?: Record<string, string>;
  reason?: string;
  /** agent (default) | dept (department lead) | org (a lead). */
  scope?: 'agent' | 'dept' | 'org';
  /** create: where a third-party skill came from (repo URL). Marks it an import. */
  source?: string;
}

export interface SkillService {
  /** Effective ACTIVE skills: org defaults ∪ dept shared ∪ agent own, minus deny list. */
  resolveForAgent(orgId: string, agentId: string): ResolvedSkillRef[];
  /** Progressive disclosure: full SKILL.md body, only when the agent decides it applies. */
  loadBody(orgId: string, agentId: string, name: string): string;
  /** The built-in `skill_manage` tool: agent writes into its OWN scope (new skills start as draft, patches to live skills as candidates). */
  manage(ctx: { orgId: string; agentId: string; runId?: string; issueId?: string | null }, input: SkillManageInput): Promise<Skill>;
  /** Human/owner authoring into any scope. */
  upsert(orgId: string | null, input: { scope: Scope; scopeId: string | null; name: string; description: string; body: string; files?: Record<string, string>; status?: Skill['status'] }, actor: Actor): Promise<Skill>;
  /** Import a third-party skill folder: pinned by hash, starts as draft. */
  importSkill(orgId: string | null, input: { sourceDir: string; scope: Scope; scopeId: string | null; source?: string }, actor: Actor): Promise<Skill>;
  get(skillId: string): Skill;
  list(filter: { orgId?: string | null; scope?: Scope; scopeId?: string | null; status?: Skill['status']; includeGlobal?: boolean }): Skill[];
  read(skillId: string): { skill: Skill; body: string; files: string[] };
  history(skillId: string): SkillVersion[];
  /** Unified diff between two versions (default: previous → current). */
  diff(skillId: string, fromVersion?: number, toVersion?: number): Promise<string>;
  rollback(skillId: string, toVersion: number, actor: Actor): Promise<Skill>;
  /** Replay with and without the skill in a sandboxed workspace; store result on the version. */
  evaluate(skillId: string): Promise<SkillEvalResult>;
  /**
   * draft → active (after scan + eval gate). `selfEvaluated`: the agent's own evaluation stands when
   * the replay could not run or decide (a clear loss still blocks). `force` lets the owner skip the eval.
   */
  /** `imported`: accept a third-party skill on its scan alone (see `isImported`). */
  activate(skillId: string, actor: Actor, opts?: { force?: boolean; selfEvaluated?: boolean; imported?: boolean }): Promise<Skill>;
  /** Promote to a wider scope. dept/org: the owning agent or its lead, directly; global: the owner. */
  promote(skillId: string, toScope: Scope, actor: Actor): Promise<{ skill?: Skill; approval?: Approval }>;
  setStatus(skillId: string, status: Skill['status'], actor: Actor): Promise<Skill>;
  /** Delete a skill for good: folder removed in one git commit (content stays in history), rows deleted. Returns the row as it was. */
  delete(skillId: string, actor: Actor, reason?: string): Promise<Skill>;
  /** Record run outcome for the skills a run loaded; may trigger auto-revert of a regressed version. */
  recordUsage(input: { orgId: string; runId: string; agentId: string; skillIds: string[]; success: boolean | null; humanEdited?: boolean; costUsd: number; steps: number }): Promise<void>;
  /** Delete skills unused for 60 days, drafts that never went live, and superseded copies. Returns deleted ids. */
  retireStale(now?: number): Promise<string[]>;
  /**
   * Consolidate an agent's own skills into a small set of meaningful, repeatable procedures:
   * overlapping skills are merged, id-named ones renamed, one-off task write-ups and facts retired.
   * Without `agentId`, every agent of the org. `dryRun` returns the plan without changing anything;
   * `onlyChanged` skips agents whose skills did not change since their last consolidation.
   */
  consolidate?(input: { orgId: string; agentId?: string; dryRun?: boolean; onlyChanged?: boolean }): Promise<SkillConsolidationReport>;
  toolProvider(): BuiltinToolProvider;
  /**
   * A review verdict arrived after the run's usage was recorded: correct the outcome of the usages
   * that run recorded (success, human-edited) and re-check the regression rule (may auto-revert).
   */
  recordReview?(input: { orgId: string; runId: string; success: boolean; humanEdited: boolean }): Promise<{ updated: string[]; reverted: string[] }>;
  /** Stored eval cases of a skill (originating issue, `evals/cases.*` in the skill folder, manual). */
  evalCases?(skillId: string): SkillEvalCase[];
  addEvalCase?(skillId: string, input: { prompt: string; criteria?: string; expect?: EvalExpectations; issueId?: string | null }, actor: Actor): SkillEvalCase;
  removeEvalCase?(skillId: string, caseId: string, actor: Actor): void;
}

/** What one skill consolidation decided (and, unless it was a dry run, did) per agent. */
export interface SkillConsolidationReport {
  dryRun: boolean;
  /** True when no utility model answered and only the deterministic rules were applied. */
  offline: boolean;
  agents: Array<{
    agentId: string;
    agentName: string;
    before: number;
    after: number;
    /** Kept as is. */
    kept: string[];
    /** Several skills folded into one procedure (`into` may be one of `from`, or a new name). */
    merged: Array<{ into: string; from: string[]; reason: string }>;
    /** One skill re-filed under a meaningful name. */
    renamed: Array<{ from: string; to: string }>;
    retired: Array<{ name: string; reason: string }>;
    errors: string[];
  }>;
}

/** Runs a prompt in an isolated sandbox workspace for skill evals. Implemented by the runtime. */
export interface EvalRunner {
  /**
   * `files` (optional): workspace-relative paths present in the sandbox when the run ended, so eval
   * cases can assert file outputs. When omitted, file expectations are reported as undecidable.
   */
  run(input: { orgId: string; agentId: string; prompt: string; skills: ResolvedSkillRef[]; label: string }): Promise<{ result: RunResult; wallMs: number; finalText: string; files?: string[] }>;
}

/* ───────────────────────── Memory & learning ───────────────────────── */

export interface MemoryWriteInput {
  scope: MemoryScope;
  scopeId: string;
  kind: MemoryKind;
  content: string;
  entity?: string | null;
  taskType?: string | null;
  importance?: number;
  confidence?: number;
  sourceRunId?: string | null;
  author?: string;
  pinned?: boolean;
}

export interface ScoredMemory {
  memory: Memory;
  /** similarity × recency decay × importance × confidence */
  score: number;
  similarity: number;
}

export interface RecallBundle {
  /** Role card + MEMORY.md standing rules (≤ 2k tokens). Injected every run. */
  profile: string;
  /** Owner model (USER.md) for the org. Injected every run. */
  ownerModel: string;
  /** Retrieved procedural/semantic/episodic memories + high-priority lessons. */
  memories: ScoredMemory[];
  /** Known relations (memory graph) about the entities the task mentions, as `A —relation→ B` lines. */
  graph?: string[];
}

export interface ReflectionResult {
  grade: RunGrade;
  memoriesWritten: string[];
  /** What the skill curator decided for this run (null when nothing about it called for a look). */
  skillCandidate: { decision: 'none' | 'create' | 'revise'; name: string | null; reason: string; signals: string[]; applied: boolean } | null;
  summary: string;
}

export interface AgentScorecard {
  agentId: string;
  days: number;
  runs: number;
  issuesClosed: number;
  successRate: number;
  reworkRate: number;
  costPerIssue: number;
  /** Weekly buckets, oldest first — the "self-improving" trend. */
  trend: Array<{ weekStart: number; runs: number; successRate: number; costPerIssue: number }>;
  byTaskType: Array<{ taskType: string; runs: number; successRate: number; costPerIssue: number }>;
}

/** A page of one past run, as the agent that did it can re-read it (its long-term reference memory). */
export interface SessionTranscript {
  runId: string;
  issueId: string | null;
  /** `#12 Title` of the issue the run worked on. */
  task: string | null;
  /** What the agent was asked (the issue body). */
  request: string | null;
  startedAt: number;
  endedAt: number | null;
  status: string;
  outcome: string | null;
  summary: string | null;
  totalSteps: number;
  steps: Array<{ step: number; text: string }>;
  /** Pass as `offset` to read on; null at the end of the run. */
  nextOffset: number | null;
}

export interface MemoryService {
  /** Write with contradiction handling: near-duplicates merge, conflicting facts supersede (old kept). Live at once — nothing waits for the owner. */
  write(orgId: string, input: MemoryWriteInput, actor: Actor): Promise<Memory>;
  /** Hybrid FTS5 + vector search over scopes visible to the agent (its own ∪ its dept ∪ org). */
  search(orgId: string, query: { agentId?: string; text: string; kinds?: MemoryKind[]; entity?: string; taskType?: string; limit?: number }): Promise<ScoredMemory[]>;
  /** `runId` records what the run saw, so its outcome can confirm or weaken those memories. */
  recall(orgId: string, agentId: string, task: { title: string; body: string; taskType?: string | null }, opts?: { runId?: string }): Promise<RecallBundle>;
  forget(orgId: string, memoryId: string, actor: Actor): void;
  update(orgId: string, memoryId: string, patch: { content?: string; importance?: number; confidence?: number; pinned?: boolean; status?: Memory['status']; kind?: MemoryKind }, actor: Actor): Promise<Memory>;
  get(orgId: string, memoryId: string): Memory;
  list(orgId: string, filter?: { scope?: MemoryScope; scopeId?: string; kind?: MemoryKind; status?: Memory['status']; limit?: number; offset?: number }): Memory[];
  /** Read/replace the agent's MEMORY.md (its consolidated snapshot, rebuilt nightly; standing rules carry over). */
  getProfileDoc(orgId: string, agentId: string): string;
  setProfileDoc(orgId: string, agentId: string, content: string, actor: Actor): void;
  getOwnerModel(orgId: string): string;
  setOwnerModel(orgId: string, content: string, actor: Actor): void;
  /** FTS5 search across past run summaries. */
  searchSessions(orgId: string, agentId: string | null, text: string, limit?: number): Array<{ runId: string; issueId: string | null; summary: string; createdAt: number }>;
  /** Re-read one of the agent's own past runs in full, a page at a time. */
  readSession(orgId: string, agentId: string, runId: string, opts?: { offset?: number; limit?: number }): SessionTranscript;
  /** The agent's most recent runs, newest first. */
  sessionTimeline(orgId: string, agentId: string, limit?: number): Array<{ runId: string; issueId: string | null; summary: string | null; createdAt: number; status: string; outcome: string | null }>;

  /** Post-run reflection on the utility model: grade, extract memories, skill curation (`skillIds`: the skills the run loaded). */
  /**
   * `operatorMessage`: for a chat run, what the operator said (chat transcripts hold only the agent's side).
   * `correction`: that message corrected the agent or set a standing rule, so it is kept as a lesson.
   */
  reflect(orgId: string, runId: string, opts?: { skillIds?: string[]; operatorMessage?: string; correction?: boolean }): Promise<ReflectionResult>;
  /**
   * After a reviewer edited or rejected a run's work (and its skill usages were re-graded): let the
   * agent revise the skills that run used. Null when the run had no correction to learn from.
   */
  curateAfterReview?(orgId: string, runId: string): Promise<ReflectionResult['skillCandidate']>;
  /** Nightly "dream": dedupe, let the curator turn recurring procedures into skills, re-rank idle memories (never forgotten), rebuild the MEMORY.md snapshot. */
  consolidate(orgId: string, agentId: string): Promise<{ merged: number; decayed: number; promotedToSkillDrafts: number; profileTokens: number; sharedLessons?: number }>;
  scorecard(orgId: string, agentId: string, opts?: { days?: number }): AgentScorecard;
  snapshotScorecards(orgId: string): Scorecard[];
  /** Weekly review: each dept lead's scorecards → proposals filed as issues for the owner. Returns created issue ids. */
  weeklyReview(orgId: string): Promise<string[]>;
  toolProvider(): BuiltinToolProvider;
  /**
   * A review verdict landed on an issue: re-grade the run that produced the reviewed work
   * (review outcome, success), refresh its episodic memory, store the reviewer's correction as a
   * lesson. Idempotent — null when nothing changed.
   */
  applyReview?(orgId: string, issueId: string): Promise<ReviewRegrade | null>;
  /** Which embedder backs semantic search right now (and why). */
  embedderStatus?(): Promise<EmbedderStatus>;
  /** The org's optional external memory backend (`settings["memory.backend.<orgId>"]`); never includes the secret. */
  getExternalBackend?(orgId: string): Promise<ExternalBackendStatus | null>;
  /** Set (validated) or clear (`null`) the org's external memory backend. */
  setExternalBackend?(orgId: string, config: ExternalBackendConfig | null, actor: Actor): Promise<ExternalBackendStatus | null>;
}

export interface ReviewRegrade {
  runId: string;
  agentId: string;
  issueId: string;
  grade: RunGrade;
  /** Grade before this review was applied (null when the run had not been reflected yet). */
  previous: RunGrade | null;
}

export interface EmbedderStatus {
  /** `local` = deterministic hash embedder (lexical-ish, offline); `openai` = real embeddings. */
  provider: 'local' | 'openai' | 'custom';
  id: string;
  dims: number;
  /** True when a real embedding model backs semantic search. */
  semantic: boolean;
  /** `auto` (no `embeddings.provider` setting), or the explicit setting. */
  mode: 'auto' | 'local' | 'openai' | 'fixed';
  /** Secret ref of the key in use (never the key). */
  authRef: string | null;
  reason: string;
}

export interface ExternalBackendConfig {
  kind: 'honcho' | 'mem0' | 'zep' | 'supermemory';
  baseUrl?: string;
  /** Secret ref of the backend API key. */
  authRef: string;
  options?: Record<string, string>;
}

export interface ExternalBackendStatus extends ExternalBackendConfig {
  /** False when the secret named by `authRef` is missing (the backend is then skipped). */
  ready: boolean;
}

/* ───────────────────────── Connectors ───────────────────────── */

export interface ConnectorTemplate {
  id: string;
  name: string;
  description: string;
  kind: ConnectorKind;
  category: ConnectorCategory;
  config: Record<string, unknown>;
  /** Names of secrets the user must supply (stored via SecretStore under the connector's authRef). */
  requiredSecrets: string[];
  /** Secrets the owner may add but need not (e.g. an OAuth app's client secret). */
  optionalSecrets?: string[];
  /** Plain-language label, hint and "get one here" link per required or optional secret, keyed by secret name. */
  secretHelp?: Record<string, ConnectorSecretHelp>;
  /** Who maintains the MCP server: the vendor itself, or a widely used community project. */
  maintainer?: 'official' | 'community';
  /** Shown first in the catalog. */
  featured?: boolean;
  /** Suggested per-tool policies (e.g. send → ask). */
  suggestedPolicies?: Record<string, ToolPolicy>;
  docsUrl?: string;
  /** Account-specific, non-secret settings the user supplies at install (and can edit later), e.g. an Arcade gateway slug. */
  configFields?: ConnectorConfigField[];
}

export type ConnectorCategory =
  | 'toolkit' | 'automation' | 'dev' | 'cloud' | 'data' | 'observability' | 'search' | 'ai'
  | 'productivity' | 'design' | 'comms' | 'support' | 'sales' | 'payments' | 'memory' | 'other';

export interface ConnectorSecretHelp {
  label: string;
  help?: string;
  /** Where the owner creates the credential. */
  url?: string;
}

export interface ConnectorConfigField {
  /** Key in the connector's `config`. */
  key: string;
  label: string;
  help: string;
  required: boolean;
  /** Not required when this other config key is set (e.g. a full `mcpUrl` instead of a gateway slug). */
  unless?: string;
  placeholder?: string;
}

export interface InstallConnectorInput {
  name: string;
  kind: ConnectorKind;
  scope?: 'org' | 'dept';
  scopeId?: string | null;
  config: Record<string, unknown>;
  authRef?: string | null;
  toolAllowlist?: string[] | null;
  templateId?: string | null;
}

export interface GrantInput {
  toolAllowlist?: string[] | null;
  toolPolicies?: Record<string, ToolPolicy>;
  defaultPolicy?: ToolPolicy;
  authRef?: string | null;
}

export interface ConnectorGateway {
  catalog(): ConnectorTemplate[];
  install(orgId: string, input: InstallConnectorInput, actor: Actor): Promise<Connector>;
  installFromTemplate(orgId: string, templateId: string, input: { name?: string; scope?: 'org' | 'dept'; scopeId?: string | null; secrets?: Record<string, string>; config?: Record<string, unknown> }, actor: Actor): Promise<Connector>;
  update(orgId: string, connectorId: string, patch: Partial<InstallConnectorInput> & { status?: Connector['status'] }, actor: Actor): Promise<Connector>;
  remove(orgId: string, connectorId: string, actor: Actor): Promise<void>;
  get(orgId: string, connectorId: string): Connector;
  list(orgId: string): Connector[];
  /** Granting a new connector to an agent is approval-gated for non-owner actors. */
  grant(orgId: string, connectorId: string, agentId: string, input: GrantInput, actor: Actor): { grant?: ConnectorGrant; approval?: Approval };
  revokeGrant(orgId: string, connectorId: string, agentId: string, actor: Actor): void;
  listGrants(orgId: string, filter?: { agentId?: string; connectorId?: string }): ConnectorGrant[];
  /** Upstream tool list for a connector (connects if needed); pins schema hashes on first sight. */
  discoverTools(orgId: string, connectorId: string): Promise<Array<ToolDef & { quarantined: boolean }>>;
  /** Re-trust a tool whose upstream schema changed. */
  retrustTool(orgId: string, connectorId: string, toolName: string, actor: Actor): void;
  /** OAuth sign-in for remote MCP servers that use it: start returns the vendor's authorization page. */
  oauthStart(orgId: string, connectorId: string, redirectUri: string, actor: Actor): Promise<{ authorizationUrl: string }>;
  /** Finish a sign-in from the vendor's redirect (`state` identifies it; no owner session is needed). */
  oauthFinish(state: string, code: string): Promise<{ orgId: string; connectorId: string; name: string }>;
  oauthStatus(orgId: string, connectorId: string): Promise<{ signedIn: boolean; expiresAt: number | null; refreshable: boolean }>;
  oauthSignOut(orgId: string, connectorId: string, actor: Actor): Promise<void>;

  registerBuiltin(provider: BuiltinToolProvider): void;
  /** Hold back built-in servers / tools from agents whose plugin for them is not attached. */
  setPluginGate?(gate: (orgId: string, agentId: string) => { deniedServers: Set<string>; deniedTools: Map<string, Set<string>> }): void;
  /**
   * Everything this caller may see, gateway-qualified (`server__tool`), after
   * scoping + policy (Off tools hidden). Connectors with ≥ 20 tools are
   * replaced by the `find_tools` / `call_tool` meta-tools.
   */
  listTools(ctx: ToolCallContext): Promise<ToolDef[]>;
  /**
   * Enforces grant → allowlist → policy (Allowed / Ask first / Off) → schema
   * pin → untrusted-content escalation, injects credentials, logs the call.
   * "Ask first" never blocks: it files an Approval and returns a result telling
   * the agent to continue; after approval the SAME call (same args) succeeds once.
   */
  callTool(ctx: ToolCallContext, qualifiedName: string, args: Record<string, unknown>): Promise<ToolResult>;
  /** Connector part of the capability snapshot. */
  snapshot(orgId: string, agentId: string): Promise<CapabilitySnapshot['connectors']>;
  /**
   * Streamable-HTTP MCP endpoint for one authenticated caller. The API layer
   * authenticates the run token, builds ctx, and delegates the raw req/res.
   */
  handleMcpRequest(ctx: ToolCallContext, req: IncomingMessage, res: ServerResponse, parsedBody?: unknown): Promise<void>;
  /** Drop per-run MCP sessions / upstream state. */
  endRun(runId: string): Promise<void>;
  close(): Promise<void>;
}

/* ───────────────────────── Browser ───────────────────────── */

export interface BrowserService {
  /** The agent's profile (own, else its department's shared one), created on demand. */
  ensureProfile(orgId: string, agentId: string): BrowserProfile;
  createProfile(orgId: string, input: { name: string; agentId?: string | null; deptId?: string | null; domainAllowlist?: string[]; sensitiveDomains?: string[] } & Partial<BrowserProfileSettings>, actor: Actor): BrowserProfile;
  updateProfile(orgId: string, profileId: string, patch: { name?: string; domainAllowlist?: string[]; sensitiveDomains?: string[] } & Partial<BrowserProfileSettings>, actor: Actor): BrowserProfile;
  listProfiles(orgId: string): BrowserProfile[];
  /** Engine, headed mode and 1Password vault allowlist of a profile (settings without a column). */
  profileSettings(orgId: string, profileId: string): BrowserProfileSettings;
  /** `conductor-browser` tools: navigate, snapshot, click, type, select, screenshot, extract, download, upload, tabs, evaluate, fill_secret, restart, request_human. */
  toolProvider(): BuiltinToolProvider;

  listSessions(orgId: string, filter?: { status?: BrowserSession['status'] }): BrowserSession[];
  /** Create a takeover session + one-time signed share link (15-minute TTL, single viewer). */
  createTakeover(input: { orgId: string; agentId: string; runId: string; issueId: string | null; reason: string }): Promise<{ session: BrowserSession; shareUrl: string; token: string }>;
  /**
   * Owner-initiated: mint a fresh single-use share link for a takeover that is still live
   * (pending, or claimed by a device the owner no longer has). The previous token stops
   * working and the expiry does not move. Unknown / other-org session → not_found; ended → conflict.
   */
  reissueShare(orgId: string, sessionId: string, actor: Actor): Promise<{ session: BrowserSession; shareUrl: string; token: string }>;
  /** Validate + claim a share token for one viewer. Subsequent different viewers are rejected. */
  claimShare(token: string, viewerId: string): BrowserSession;
  /** Live view for the claimed session: frames out, input events in. Returns a disposer. */
  attachViewer(sessionId: string, viewerId: string, io: {
    sendFrame: (jpegBase64: string, meta: { width: number; height: number; url: string; title: string }) => void;
    onClose: (fn: () => void) => void;
  }): Promise<{ input: (event: BrowserInputEvent) => Promise<void>; detach: () => Promise<void> }>;
  /** Human clicks "Hand back": cookies persist in the profile, agent input unlocks, run resumes. */
  handBack(sessionId: string, viewerId: string): Promise<void>;
  /** Browsers agents have open right now, for the owner to watch or take over. */
  liveBrowsers?(orgId: string): Array<{ runId: string; agentId: string; url: string; takeover: string | null }>;
  /** Owner-initiated: a view-only live stream of a running agent's browser (any number of watchers). */
  watch?(orgId: string, runId: string, io: { sendFrame: (jpegBase64: string, meta: { width: number; height: number; url: string; title: string }) => void }): Promise<() => Promise<void>>;
  /** Owner-initiated takeover of a running agent's browser: returns a single-use link for the owner's device. */
  ownerTakeover?(orgId: string, runId: string, actor: Actor): Promise<{ session: BrowserSession; shareUrl: string; token: string }>;
  /** Release the run's profile lease and close its context. */
  endRun(runId: string): Promise<void>;
  /** Release leases held by runs that are no longer alive (crash recovery and the periodic sweep), and stop their browsers. */
  recoverLeases(liveRunIds: string[]): void;
  shutdown(): Promise<void>;
}

/** Which browser backs a profile: Playwright's Chromium, the installed Chrome/Edge, or a running Chrome over CDP (loopback only). */
export type BrowserEngineConfig =
  | { kind: 'chromium' }
  | { kind: 'channel'; channel: 'chrome' | 'chrome-beta' | 'chrome-dev' | 'chrome-canary' | 'msedge' }
  | { kind: 'cdp'; endpoint: string };

export interface BrowserProfileSettings {
  engine: BrowserEngineConfig;
  /** true = visible window on the Mac, false = headless, null = the daemon default. */
  headed: boolean | null;
  /** 1Password vaults the profile's agent may reference directly as `op://<vault>/…` in `fill_secret`. */
  onePasswordVaults: string[];
}

/**
 * `mods` is the viewer's actual modifier state at the event (CDP bits: Alt=1, Ctrl=2, Meta/Command=4, Shift=8).
 * When present it replaces the tally kept from key events, so a key-up the viewer never saw (focus moved,
 * Cmd+Tab) cannot leave a modifier held in the remote browser.
 */
export type BrowserInputEvent =
  | { type: 'mouse'; action: 'move' | 'down' | 'up' | 'click'; x: number; y: number; button?: 'left' | 'right' | 'middle'; mods?: number }
  | { type: 'wheel'; x: number; y: number; deltaX: number; deltaY: number; mods?: number }
  | { type: 'key'; action: 'down' | 'up' | 'press'; key: string; mods?: number }
  | { type: 'text'; text: string }
  | { type: 'navigate'; url: string };

/* ───────────────────────── Runtime (scheduler + runs) ───────────────────────── */

/** Lets other contexts pause/resume a live run (human takeover, approvals). */
export interface RunControl {
  /** Marks the run paused and its issue `blocked` with the reason (e.g. "needs_human"). */
  pauseRun(runId: string, reason: string): void;
  /** Marks the run running again and its issue in_progress. */
  resumeRun(runId: string): void;
  isAlive(runId: string): boolean;
}

/** Why a wake produced no run. */
export type RunSkipCode =
  | 'org_archived'
  | 'kill_switch'
  | 'agent_paused'
  | 'agent_terminated'
  | 'over_budget'
  | 'rate_limited'
  | 'capacity'
  | 'no_work';

export interface RunSkip {
  code: RunSkipCode;
  /** Human-readable cause, safe to show the owner. */
  reason: string;
  /** True when the cause can clear by itself (pause, budget, rate limit): the wake is retried, not dropped. */
  temporary: boolean;
}

export interface RuntimeService extends RunControl {
  start(): Promise<void>;
  stop(): Promise<void>;
  /**
   * Enqueue an immediate run for an agent (optionally pinned to an issue).
   * `skipped` is set when the run cannot start right now: for a temporary
   * cause the wake stays queued (`jobId` is real) and runs when the cause
   * clears; for a permanent cause nothing is queued and `jobId` is ''.
   * A wake that is skipped later (e.g. no work) is reported as `run.skipped` on the bus.
   */
  runNow(orgId: string, agentId: string, opts?: { issueId?: string | null; trigger?: RunTrigger; prompt?: string }): Promise<{ jobId: string; skipped?: RunSkip }>;
  cancelRun(orgId: string, runId: string, reason?: string): Promise<void>;
  getRun(orgId: string, runId: string): Run;
  listRuns(orgId: string, filter?: { agentId?: string; issueId?: string; status?: Run['status']; limit?: number }): Run[];
  transcript(orgId: string, runId: string, opts?: { afterSeq?: number }): Array<{ seq: number; ts: number; event: RunEvent }>;
  /** Tool-call identity for a live run (the API layer builds this from a verified run token). */
  toolContext(runId: string): ToolCallContext | null;
  /** Re-sync cron heartbeats after agent config changes. */
  syncSchedules(): void;
  status(): { running: number; queued: number; perOrg: Record<string, number>; perProvider: Record<string, number>; uptimeMs: number };
  /** One-shot chat turn with an agent outside the issue loop (messaging gateways / UI). */
  chat(
    orgId: string, agentId: string, message: string,
    opts?: {
      issueId?: string | null; history?: boolean; attachments?: ChatMessage['attachments'];
      /** A message of this conversation the owner is replying to; replying to an `ask` answers the task it is about. */
      replyTo?: string | null;
    },
  ): Promise<{ reply: string; runId: string; messageId?: string }>;
  /** `history: true` chat turns with an agent, oldest first (the newest `limit`, optionally before a timestamp). */
  chatHistory(orgId: string, agentId: string, opts?: { limit?: number; before?: number }): ChatMessage[];
  clearChat(orgId: string, agentId: string): void;
  /** Every conversation of the org with its last message, what the owner has not seen, and the agent's questions still waiting on them. */
  conversations(orgId: string): Array<{ agentId: string; last: ChatMessage | null; unread: number; asks: number }>;
  /** Record something the owner did from the conversation (a slash command filed a task or goal), with no run. */
  noteChat(orgId: string, agentId: string, note: { body: string; refs: ChatMessage['refs'] }): ChatMessage;
  /** The owner opened the conversation: its agent messages are read. */
  markChatRead(orgId: string, agentId: string): number;
  /** One stored chat message of the organization, or null. */
  findChatMessage?(orgId: string, id: string): ChatMessage | null;
}

/** What a run worker (child process) needs to execute one adapter run. Serializable. */
export interface WorkerJob {
  adapterId: string;
  ctx: RunContext;
  /** Bindings to try in order (primary + fallback chain), already secret-resolved. */
  chain: Array<{ adapterId: string; model: string | null; config: Record<string, unknown>; secrets: Record<string, string> }>;
}

export type { ProviderBinding };
