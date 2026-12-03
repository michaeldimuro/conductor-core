import { and, eq, inArray } from 'drizzle-orm';
import type { Kernel } from '../contracts/kernel.js';
import type { ChatMessage, Issue } from '../contracts/rows.js';
import { OWNER } from '../contracts/types.js';
import { activityLog } from '../db/schema/index.js';
import { truncate } from '../shared/util.js';
import { parseWait } from '../work/waits.js';
import type { ChatHistory, ChatRef } from './chat-history.js';
import type { RuntimeDeps } from './types.js';

/** How much of an agent's closing comment is quoted into the conversation. */
const SUMMARY_CHARS = 700;

/**
 * Agents speak up in the owner's conversation instead of leaving things to be
 * found on the board:
 *
 * - a task blocked on the owner becomes a question from its assignee, in the
 *   owner's chat with that agent, which the owner can answer right there;
 * - the tasks and goals a chat turn captured are listed under the reply;
 * - a task a conversation started (or asked about) reports back into that
 *   conversation when it is finished, ready for review, or cancelled.
 *
 * The board stays the record: every message names the tasks it is about.
 */
export class ChatHerald {
  private readonly unsubs: Array<() => void> = [];

  constructor(
    private readonly k: Kernel,
    private readonly d: Pick<RuntimeDeps, 'org' | 'work'>,
    private readonly history: ChatHistory,
  ) {}

  start(): void {
    this.unsubs.push(this.k.bus.on('issue.updated', ({ orgId, issueId, status }) => {
      try {
        this.onIssue(orgId, issueId, status);
      } catch (err) {
        this.k.log.warn({ err, orgId, issueId }, 'chat herald could not post about an issue');
      }
    }));
  }

  stop(): void {
    for (const off of this.unsubs.splice(0)) off();
  }

  /** After a chat turn: list the tasks and goals it filed, under the reply. */
  captureWork(orgId: string, agentId: string, runId: string): ChatMessage | null {
    const rows = this.k.db.select().from(activityLog)
      .where(and(eq(activityLog.orgId, orgId), eq(activityLog.runId, runId), inArray(activityLog.action, ['issue.created', 'goal.created'])))
      .all();
    if (!rows.length) return null;
    const refs: ChatRef[] = [];
    const lines: string[] = [];
    for (const r of rows) {
      if (!r.entityId) continue;
      if (r.action === 'goal.created') {
        refs.push({ kind: 'goal', id: r.entityId });
        lines.push(`- Goal: ${String(r.data.title ?? 'untitled')}`);
        continue;
      }
      const issue = this.d.work.findIssue(orgId, r.entityId);
      if (!issue) continue;
      refs.push({ kind: 'issue', id: issue.id });
      const who = issue.assigneeAgentId && issue.assigneeAgentId !== agentId ? ` → ${this.agentName(orgId, issue.assigneeAgentId)}` : '';
      lines.push(`- #${issue.number} ${issue.title}${who}`);
    }
    if (!refs.length) return null;
    return this.post(orgId, agentId, 'work', [refs.length === 1 ? 'Captured on the board:' : `Captured ${refs.length} items on the board:`, ...lines].join('\n'), refs, runId);
  }

  /**
   * The owner answered an agent's question in the chat: the answer goes on the
   * task as their comment and the task reopens, so its assignee picks it up.
   * Returns the task when it was still waiting on the owner.
   */
  answerAsk(orgId: string, ask: ChatMessage, answer: string): Issue | null {
    if (ask.kind !== 'ask') return null;
    const ref = ask.refs.find((r) => r.kind === 'issue');
    const issue = ref ? this.d.work.findIssue(orgId, ref.id) : null;
    if (!issue || issue.status !== 'blocked') return null;
    this.d.work.addComment(orgId, issue.id, { body: answer }, OWNER);
    return this.d.work.updateIssue(orgId, issue.id, { status: 'todo', blockedReason: null }, OWNER);
  }

  /** Per conversation: the agent's questions whose task still waits on the owner (read or not). */
  openAsks(orgId: string): Map<string, number> {
    const out = new Map<string, number>();
    const seen = new Set<string>();
    for (const m of this.history.ofKind(orgId, 'ask', 500)) {
      const ref = m.refs.find((r) => r.kind === 'issue');
      if (!ref || seen.has(ref.id)) continue;
      seen.add(ref.id);
      const issue = this.d.work.findIssue(orgId, ref.id);
      if (issue?.status !== 'blocked' || parseWait(issue.blockedReason).kind !== 'owner') continue;
      out.set(m.agentId, (out.get(m.agentId) ?? 0) + 1);
    }
    return out;
  }

  /** Asks that are still waiting on the owner and tasks the conversation is following, as one-line context for the agent. */
  openThreads(orgId: string, agentId: string): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const m of this.history.list(orgId, agentId, { limit: 200 }).reverse()) {
      if (m.kind !== 'ask' && m.kind !== 'work') continue;
      for (const ref of m.refs) {
        if (ref.kind !== 'issue' || seen.has(ref.id)) continue;
        seen.add(ref.id);
        const issue = this.d.work.findIssue(orgId, ref.id);
        if (!issue || issue.status === 'done' || issue.status === 'cancelled') continue;
        const wait = issue.status === 'blocked' ? parseWait(issue.blockedReason) : null;
        out.push(wait?.kind === 'owner'
          ? `#${issue.number} "${issue.title}" is waiting on the owner: ${wait.ask}`
          : `#${issue.number} "${issue.title}" [${issue.status.replace('_', ' ')}]${issue.assigneeAgentId && issue.assigneeAgentId !== agentId ? ` with ${this.agentName(orgId, issue.assigneeAgentId)}` : ''}`);
        if (out.length >= 12) return out;
      }
    }
    return out;
  }

  private onIssue(orgId: string, issueId: string, status: string): void {
    if (!['blocked', 'in_review', 'done', 'cancelled'].includes(status)) return;
    const issue = this.d.work.findIssue(orgId, issueId);
    if (!issue || issue.status !== status) return;
    if (status === 'blocked') {
      this.ask(orgId, issue);
      return;
    }
    this.report(orgId, issue);
  }

  /** A task blocked on the owner: its assignee asks for what it needs, once per distinct ask. */
  private ask(orgId: string, issue: Issue): void {
    const wait = parseWait(issue.blockedReason);
    if (wait.kind !== 'owner' || !issue.assigneeAgentId || !this.isAgent(orgId, issue.assigneeAgentId)) return;
    const body = [
      `I need you on #${issue.number} ${issue.title}: ${wait.ask}`,
      wait.detail ? `\n\n${truncate(wait.detail, SUMMARY_CHARS)}` : '',
      '\n\nReply here and I\'ll pick it back up.',
    ].join('');
    const last = this.history.referencing(orgId, issue.id, 'ask')[0];
    if (last && last.agentId === issue.assigneeAgentId && last.body === body) return;
    this.post(orgId, issue.assigneeAgentId, 'ask', body, [{ kind: 'issue', id: issue.id }]);
  }

  /** A task a conversation started or asked about reports back to that conversation. */
  private report(orgId: string, issue: Issue): void {
    const conversations = new Set(this.history.referencing(orgId, issue.id)
      .filter((m) => m.kind === 'work' || m.kind === 'ask')
      .map((m) => m.agentId));
    if (!conversations.size) return;
    const outcome = issue.status === 'done' ? 'is done' : issue.status === 'in_review' ? 'is ready for review' : 'was cancelled';
    const closing = this.d.work.listComments(orgId, issue.id).filter((c) => c.authorKind === 'agent').at(-1);
    for (const agentId of conversations) {
      if (!this.isAgent(orgId, agentId)) continue;
      const doer = issue.assigneeAgentId && issue.assigneeAgentId !== agentId ? `${this.agentName(orgId, issue.assigneeAgentId)} says ` : '';
      const body = [
        `${doer}#${issue.number} ${issue.title} ${outcome}.`,
        closing?.body.trim() ? `\n\n${truncate(closing.body.trim(), SUMMARY_CHARS)}` : '',
      ].join('');
      const last = this.history.referencing(orgId, issue.id, 'update').find((m) => m.agentId === agentId);
      if (last?.body === body) continue;
      this.post(orgId, agentId, 'update', body, [{ kind: 'issue', id: issue.id }]);
    }
  }

  private post(orgId: string, agentId: string, kind: ChatMessage['kind'], body: string, refs: ChatRef[], runId: string | null = null): ChatMessage {
    const m = this.history.append(orgId, agentId, { role: 'agent', body, kind, refs, runId });
    this.k.bus.emit('chat.message', { orgId, agentId, messageId: m.id, role: 'agent' });
    return m;
  }

  private isAgent(orgId: string, agentId: string): boolean {
    try {
      this.d.org.getAgent(orgId, agentId);
      return true;
    } catch {
      return false;
    }
  }

  private agentName(orgId: string, agentId: string): string {
    try {
      return this.d.org.getAgent(orgId, agentId).name;
    } catch {
      return 'another agent';
    }
  }
}
