import { and, asc, desc, eq } from 'drizzle-orm';
import type { Kernel, UtilityModel } from '../contracts/kernel.js';
import type { OrgService, WorkService } from '../contracts/org-work.js';
import type { MemoryService } from '../contracts/services.js';
import type { Agent } from '../contracts/rows.js';
import { OWNER } from '../contracts/types.js';
import { meetingTurns, meetings } from '../db/schema/index.js';
import { conflict, errorMessage, invalid, notFound } from '../shared/errors.js';
import { newId } from '../shared/ids.js';
import { truncate } from '../shared/util.js';
import {
  addressed, handoffPrompt, livePrompt, liveSystemPrompt, parseLivePlan, summaryPrompt, type LivePlan, type Participant, type TranscriptLine,
} from './meeting-prompt.js';
import type { CreateMeetingInput, MeetingActionItem, MeetingDetail, MeetingDto, MeetingTurnDto, MeetingTurnResult } from './types.js';

type MeetingRow = typeof meetings.$inferSelect;
type TurnRow = typeof meetingTurns.$inferSelect;

export const MAX_MEETING_AGENTS = 6;
const OPEN_STATUSES = ['todo', 'in_progress', 'in_review', 'blocked', 'scheduled'] as const;
const MAX_UTTERANCE_CHARS = 4_000;

/** The slice of the runtime a meeting needs: hand a question to a real agent run. */
export interface MeetingRuntime {
  chat(orgId: string, agentId: string, message: string, opts?: { issueId?: string | null; history?: boolean }): Promise<{ reply: string; runId: string }>;
}

export interface MeetingService {
  list(orgId: string, opts?: { limit?: number }): MeetingDto[];
  create(orgId: string, input: CreateMeetingInput): MeetingDto;
  get(orgId: string, meetingId: string): MeetingDetail;
  /** One owner utterance: transcript line, the agents' spoken replies, handoffs to real runs, new action items. */
  say(orgId: string, meetingId: string, text: string): Promise<MeetingTurnResult>;
  setActionStatus(orgId: string, meetingId: string, actionId: string, status: 'proposed' | 'dropped'): MeetingDto;
  /** Summarize, file the kept action items as issues, and close the meeting. */
  end(orgId: string, meetingId: string): Promise<MeetingDetail>;
  remove(orgId: string, meetingId: string): void;
  /** Wait for handoff runs still in flight (tests, shutdown). */
  settle(): Promise<void>;
}

const toMeeting = (r: MeetingRow): MeetingDto => ({
  id: r.id, orgId: r.orgId, title: r.title, agentIds: r.agentIds, status: r.status, summary: r.summary, actionItems: r.actionItems,
  costUsd: r.costMicroUsd / 1_000_000, startedAt: r.startedAt, endedAt: r.endedAt, updatedAt: r.updatedAt,
});
const toTurn = (r: TurnRow): MeetingTurnDto => ({
  id: r.id, meetingId: r.meetingId, speaker: r.speaker, source: r.source, text: r.text, status: r.status, runId: r.runId, error: r.error, createdAt: r.createdAt,
});

export function createMeetingService(k: Kernel, deps: { org: OrgService; work: WorkService; memory: MemoryService; utility: UtilityModel; runtime: MeetingRuntime }): MeetingService {
  const inflight = new Set<Promise<void>>();

  const row = (orgId: string, meetingId: string): MeetingRow => {
    const r = k.db.select().from(meetings).where(and(eq(meetings.id, meetingId), eq(meetings.orgId, orgId))).get();
    if (!r) throw notFound('meeting', meetingId);
    return r;
  };
  const turnsOf = (meetingId: string): TurnRow[] =>
    k.db.select().from(meetingTurns).where(eq(meetingTurns.meetingId, meetingId)).orderBy(asc(meetingTurns.createdAt), asc(meetingTurns.id)).all();

  const patch = (m: MeetingRow, set: Partial<MeetingRow>): MeetingRow => {
    const next = { ...m, ...set, updatedAt: k.clock.now() };
    k.db.update(meetings).set({ ...set, updatedAt: next.updatedAt }).where(eq(meetings.id, m.id)).run();
    return next;
  };
  const addCost = (meetingId: string, usd: number): void => {
    if (!(usd > 0)) return;
    const m = k.db.select().from(meetings).where(eq(meetings.id, meetingId)).get();
    if (m) k.db.update(meetings).set({ costMicroUsd: m.costMicroUsd + Math.round(usd * 1_000_000) }).where(eq(meetings.id, meetingId)).run();
  };

  const insertTurn = (m: MeetingRow, t: Pick<TurnRow, 'speaker' | 'source' | 'text'> & Partial<Pick<TurnRow, 'status' | 'runId' | 'error'>>): TurnRow => {
    const r: TurnRow = {
      id: newId('meetingTurn'), meetingId: m.id, orgId: m.orgId, speaker: t.speaker, source: t.source, text: t.text,
      status: t.status ?? 'done', runId: t.runId ?? null, error: t.error ?? null, createdAt: k.clock.now(),
    };
    k.db.insert(meetingTurns).values(r).run();
    k.bus.emit('meeting.turn', { orgId: m.orgId, meetingId: m.id, turnId: r.id, speaker: r.speaker, status: r.status });
    return r;
  };

  const agentsOf = (m: MeetingRow): Agent[] => m.agentIds.map((id) => {
    try {
      return deps.org.getAgent(m.orgId, id);
    } catch {
      return null;
    }
  }).filter((a): a is Agent => a !== null);

  const transcript = (m: MeetingRow, agents: Agent[], turns = turnsOf(m.id)): TranscriptLine[] => {
    const name = new Map(agents.map((a) => [a.id, a.name]));
    return turns.filter((t) => t.status === 'done' && t.text.trim()).map((t) => ({ speaker: t.speaker === 'owner' ? 'Owner' : (name.get(t.speaker) ?? 'Agent'), text: t.text }));
  };

  const participant = (orgId: string, agent: Agent): Participant => {
    let memory = '';
    try {
      memory = deps.memory.getProfileDoc(orgId, agent.id);
    } catch {
      /* no memory yet */
    }
    const openIssues = deps.work.listIssues(orgId, { assigneeAgentId: agent.id, status: [...OPEN_STATUSES] });
    return { agent, memory, openIssues };
  };

  /** The fast path: one utility-model call speaks for whoever was addressed. */
  async function plan(m: MeetingRow, agents: Agent[], ownerText: string, prior: TranscriptLine[]): Promise<LivePlan> {
    const org = deps.org.getOrg(m.orgId);
    const named = addressed(ownerText, agents);
    const fallbackAgent = named[0] ?? agents[0]!;
    try {
      const res = await deps.utility.complete({
        orgId: m.orgId, purpose: 'chat', json: true, maxTokens: 1_200,
        system: liveSystemPrompt(org),
        prompt: livePrompt(agents.map((a) => participant(m.orgId, a)), prior, ownerText)
          + (named.length ? `\n\n(The owner addressed: ${named.map((a) => a.name).join(', ')}.)` : ''),
      });
      addCost(m.id, res.costUsd);
      const p = parseLivePlan(res.json, agents);
      if (p.replies.length || p.handoffs.length) return p;
    } catch (err) {
      k.log.warn({ err, meetingId: m.id }, 'live meeting reply failed; handing the question to the agent');
    }
    // No usable live reply (offline utility model, refusal, error): the real agent takes the question.
    return {
      replies: [{ agentId: fallbackAgent.id, text: 'Let me look into that and get right back to you.' }],
      handoffs: [{ agentId: fallbackAgent.id, request: ownerText }],
      actions: [],
    };
  }

  function startHandoff(m: MeetingRow, agent: Agent, request: string, prior: TranscriptLine[]): TurnRow {
    const turn = insertTurn(m, { speaker: agent.id, source: 'run', text: '', status: 'working' });
    const job = (async () => {
      let set: Partial<TurnRow>;
      try {
        const res = await deps.runtime.chat(m.orgId, agent.id, handoffPrompt(m.title, prior, request), { history: false });
        set = { text: res.reply.trim() || '(no reply)', status: 'done', runId: res.runId };
      } catch (err) {
        set = { status: 'failed', error: truncate(errorMessage(err), 500) };
      }
      k.db.update(meetingTurns).set(set).where(eq(meetingTurns.id, turn.id)).run();
      k.bus.emit('meeting.turn', { orgId: m.orgId, meetingId: m.id, turnId: turn.id, speaker: agent.id, status: set.status! });
    })();
    inflight.add(job);
    void job.finally(() => inflight.delete(job));
    return turn;
  }

  const detail = (orgId: string, meetingId: string): MeetingDetail => {
    const m = row(orgId, meetingId);
    return { meeting: toMeeting(m), turns: turnsOf(m.id).map(toTurn) };
  };

  return {
    list(orgId, opts = {}) {
      const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
      return k.db.select().from(meetings).where(eq(meetings.orgId, orgId)).orderBy(desc(meetings.startedAt)).limit(limit).all().map(toMeeting);
    },

    create(orgId, input) {
      const ids = [...new Set(input.agentIds)];
      if (ids.length === 0) throw invalid('invite at least one agent');
      if (ids.length > MAX_MEETING_AGENTS) throw invalid(`a meeting holds at most ${MAX_MEETING_AGENTS} agents`);
      const agents = ids.map((id) => deps.org.getAgent(orgId, id));
      const off = agents.find((a) => a.status !== 'active');
      if (off) throw conflict(`${off.name} is ${off.status} and cannot join a meeting`);
      const now = k.clock.now();
      const title = input.title?.trim() || `Meeting with ${agents.map((a) => a.name).join(', ')}`;
      const r: MeetingRow = {
        id: newId('meeting'), orgId, title: truncate(title, 200), agentIds: agents.map((a) => a.id), status: 'live', summary: null, actionItems: [],
        costMicroUsd: 0, startedAt: now, endedAt: null, updatedAt: now,
      };
      k.db.insert(meetings).values(r).run();
      k.audit.record({ orgId, actor: OWNER, action: 'meeting.started', entityKind: 'meeting', entityId: r.id, data: { agentIds: r.agentIds } });
      k.bus.emit('meeting.updated', { orgId, meetingId: r.id, status: 'live' });
      return toMeeting(r);
    },

    get: detail,

    async say(orgId, meetingId, raw) {
      const text = raw.trim();
      if (!text) throw invalid('nothing was said');
      if (text.length > MAX_UTTERANCE_CHARS) throw invalid(`keep each turn under ${MAX_UTTERANCE_CHARS} characters`);
      let m = row(orgId, meetingId);
      if (m.status !== 'live') throw conflict('this meeting has ended');
      const agents = agentsOf(m).filter((a) => a.status === 'active');
      if (!agents.length) throw conflict('no agent in this meeting is available');
      const prior = transcript(m, agents);
      const owner = insertTurn(m, { speaker: 'owner', source: 'owner', text });

      const p = await plan(m, agents, text, prior);
      const byId = new Map(agents.map((a) => [a.id, a]));
      const replies = p.replies.map((r) => insertTurn(m, { speaker: r.agentId, source: 'live', text: r.text }));
      const withReplies = [...prior, { speaker: 'Owner', text }, ...p.replies.map((r) => ({ speaker: byId.get(r.agentId)!.name, text: r.text }))];
      const handoffs = p.handoffs.slice(0, agents.length).map((h) => startHandoff(m, byId.get(h.agentId)!, h.request, withReplies));

      const items: MeetingActionItem[] = p.actions.map((a) => ({
        id: newId('actionItem'), agentId: a.agentId, title: a.title, detail: a.detail, status: 'proposed', issueId: null, createdAt: k.clock.now(),
      }));
      if (items.length) {
        m = row(orgId, meetingId);
        m = patch(m, { actionItems: [...m.actionItems, ...items] });
        k.bus.emit('meeting.updated', { orgId, meetingId, status: m.status });
      }
      return { owner: toTurn(owner), replies: replies.map(toTurn), handoffs: handoffs.map(toTurn), actionItems: items };
    },

    setActionStatus(orgId, meetingId, actionId, status) {
      const m = row(orgId, meetingId);
      if (m.status !== 'live') throw conflict('this meeting has ended');
      if (!m.actionItems.some((a) => a.id === actionId)) throw notFound('action item', actionId);
      const next = patch(m, { actionItems: m.actionItems.map((a) => (a.id === actionId ? { ...a, status } : a)) });
      k.bus.emit('meeting.updated', { orgId, meetingId, status: next.status });
      return toMeeting(next);
    },

    async end(orgId, meetingId) {
      let m = row(orgId, meetingId);
      if (m.status !== 'live') throw conflict('this meeting has already ended');
      const agents = agentsOf(m);
      const lines = transcript(m, agents);
      let summary = lines.length ? '' : 'Nothing was said in this meeting.';
      if (lines.length) {
        try {
          const res = await deps.utility.complete({ orgId, purpose: 'summarize', maxTokens: 1_500, prompt: summaryPrompt(m.title, agents.map((a) => a.name), lines) });
          addCost(m.id, res.costUsd);
          summary = res.text.trim();
        } catch (err) {
          k.log.warn({ err, meetingId }, 'meeting summary failed');
        }
        if (!summary) summary = `${lines.length} lines were exchanged. See the transcript.`;
      }
      const when = new Date(m.startedAt).toISOString().slice(0, 10);
      const items = m.actionItems.map((a) => {
        if (a.status !== 'proposed' || !agents.some((x) => x.id === a.agentId)) return a;
        try {
          const issue = deps.work.createIssue(orgId, {
            title: a.title,
            body: `${a.detail ? `${a.detail}\n\n` : ''}Agreed in the voice meeting "${m.title}" on ${when}.`,
            assigneeAgentId: a.agentId,
            status: 'todo',
          }, OWNER);
          return { ...a, status: 'created' as const, issueId: issue.id };
        } catch (err) {
          k.log.warn({ err, meetingId, actionId: a.id }, 'could not file a meeting action item');
          return a;
        }
      });
      m = row(orgId, meetingId);
      patch(m, { status: 'ended', summary, actionItems: items, endedAt: k.clock.now() });
      k.audit.record({ orgId, actor: OWNER, action: 'meeting.ended', entityKind: 'meeting', entityId: meetingId, data: { issues: items.filter((a) => a.issueId).map((a) => a.issueId) } });
      k.bus.emit('meeting.updated', { orgId, meetingId, status: 'ended' });
      return detail(orgId, meetingId);
    },

    remove(orgId, meetingId) {
      const m = row(orgId, meetingId);
      k.db.delete(meetingTurns).where(eq(meetingTurns.meetingId, m.id)).run();
      k.db.delete(meetings).where(eq(meetings.id, m.id)).run();
      k.bus.emit('meeting.updated', { orgId, meetingId, status: 'ended' });
    },

    async settle() {
      while (inflight.size) await Promise.allSettled([...inflight]);
    },
  };
}
