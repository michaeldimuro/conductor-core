import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, Navigate, useParams } from 'react-router-dom';
import { AgentProfile } from '../components/agent-profile.js';
import { ChatThread } from '../components/chat-thread.js';
import type { ProfileTab } from '../components/chat-commands.js';
import { Icon } from '../components/icons.js';
import { IssueForm } from '../components/IssueForm.js';
import { Empty, ErrorNote, Lamp, Loading, Modal, toneOf } from '../components/ui.js';
import { api } from '../lib/api.js';
import type { Agent, ConversationDto, Run } from '../lib/api.js';
import { buildAgentGroups, type AgentNode } from '../lib/agent-groups.js';
import { ago } from '../lib/format.js';
import { k, useDirectory, useOrg } from '../lib/org.js';
import { useQuery } from '../lib/query.js';
import { describeAgent, useLiveRuns, useOpenIssues, useRecentlyDone, type AgentState } from '../lib/work.js';
import { AgentTasks } from './agent/RunsChat.js';

/** The org's conversations, kept fresh by chat messages and the task changes agents speak up about. */
export function useConversations(orgId: string) {
  return useQuery(k(orgId, 'conversations'), () => api.listConversations(orgId), { events: ['chat.message'], orgId });
}

/** One line of a message, for the conversation list. */
const preview = (c: ConversationDto | undefined): string | null => {
  const m = c?.last;
  if (!m) return null;
  if (m.error) return 'No reply';
  const text = (m.kind === 'work' && m.role === 'agent' ? m.links.map((l) => (l.number != null ? `#${l.number} ${l.title}` : l.title)).join(', ') : m.body)
    .replace(/^#{1,6}\s+|[*_`>[\]]/gm, '').replace(/\s+/g, ' ').trim();
  return `${m.role === 'user' ? 'You: ' : ''}${text || 'Sent a file'}`;
};

const initials = (name: string) => name.split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();

/** One agent in the list: who they are and what they do, then the last word between you. */
function AgentRow({ agent, c, active, now, depth }: { agent: Agent; c: ConversationDto | undefined; active: boolean; now: Standing | undefined; depth: number }) {
  const { base } = useOrg();
  const working = now?.state === 'working';
  // What they are doing beats the last message while it is happening; otherwise the last word, else when they last worked.
  const live = now && (now.state === 'working' || now.state === 'queued' || now.state === 'paused');
  const line = live ? null : preview(c);
  return (
    <Link to={`${base}/agents/${agent.slug}`} style={{ paddingLeft: 10 + depth * 14 }}
      className={`convo-item${active ? ' is-active' : ''}${c?.unread ? ' is-unread' : ''}`} aria-current={active ? 'page' : undefined}
      title={`${agent.name}, ${agent.role}${agent.goal ? `\n${agent.goal}` : ''}`}>
      <span className={`convo-avatar${agent.status !== 'active' ? ' is-idle' : ''}${working ? ' is-working' : ''}`} aria-hidden="true">{initials(agent.name)}</span>
      <span className="convo-text">
        <span className="convo-line">
          <strong className="truncate">{agent.name}</strong>
          {agent.status !== 'active' ? <Lamp tone={toneOf(agent.status)} /> : null}
          <span className="grow" />
          {c?.last ? <span className="muted convo-time">{ago(c.last.createdAt)}</span> : null}
        </span>
        <span className="convo-role truncate">{agent.role}</span>
        {live || (!line && now) ? (
          <span className="convo-line">
            <span className={`grow convo-state is-${now!.state} truncate`}>{now!.line}</span>
            {c?.asks ? <span className="badge badge-ask" title="Waiting on you">{c.asks}</span> : null}
          </span>
        ) : null}
        {line ? (
          <span className="convo-line">
            <span className="grow truncate muted convo-preview">{line}</span>
            {c?.asks ? <span className="badge badge-ask" title="Waiting on you">{c.asks}</span> : c?.unread ? <span className="badge" aria-label={`${c.unread} unread`}>{c.unread}</span> : null}
          </span>
        ) : null}
      </span>
    </Link>
  );
}

type Standing = { state: AgentState; line: string };

/**
 * Agents: the owner's home. Every agent is a conversation, listed by
 * department and reporting line with what each one does, so the right person
 * for a job is easy to pick. Direction, ideas and questions go in the chat;
 * agents answer, capture the work on the board, report back when it is done
 * and ask when they are stuck. Their profile and the board are one click away.
 */
export function Chat() {
  const { org, base } = useOrg();
  const { agent: slug } = useParams();
  const dir = useDirectory(org.id);
  const conversations = useConversations(org.id);
  const liveRuns = useLiveRuns(org.id);
  const open = useOpenIssues(org.id);
  const done = useRecentlyDone(org.id, 7);
  const recentRuns = useQuery(k(org.id, 'runs', 'recent'), () => api.listRuns(org.id, { limit: 100 }), { orgId: org.id, events: ['run.finished'] });
  const [assigning, setAssigning] = useState(false);
  // The work beside the conversation: shown by default where three columns fit, one click away elsewhere.
  const [showWork, setShowWork] = useState(() => window.matchMedia?.('(min-width: 1500px)').matches ?? true);
  const [profile, setProfile] = useState<ProfileTab | null>(null);
  // Phones: the agent's tasks open as a sheet over the conversation.
  const [tasksOpen, setTasksOpen] = useState(false);
  useEffect(() => { setProfile(null); setTasksOpen(false); }, [slug]);

  const byAgent = useMemo(() => new Map((conversations.data?.conversations ?? []).map((c) => [c.agentId, c])), [conversations.data]);
  const groups = useMemo(() => buildAgentGroups(dir.staff, dir.departments), [dir.staff, dir.departments]);
  const working = useMemo(() => new Set((liveRuns.data ?? []).filter((r) => r.status === 'running').map((r) => r.agentId)), [liveRuns.data]);
  // Where each agent stands: working, waiting on you, queued, idle or paused (what the Team page used to show).
  const standing = useMemo(() => {
    const lastRun = new Map<string, Run>();
    for (const r of recentRuns.data ?? []) if (r.status !== 'running' && !lastRun.has(r.agentId)) lastRun.set(r.agentId, r);
    return new Map(dir.staff.map((a) => [a.id, describeAgent(a, liveRuns.data ?? [], open.data ?? [], lastRun.get(a.id), base)]));
  }, [dir.staff, liveRuns.data, open.data, recentRuns.data, base]);

  if (dir.loading && !dir.agents.length) return <div className="page"><Loading label="Loading your team" /></div>;
  if (dir.error) return <div className="page"><ErrorNote error={dir.error} /></div>;
  if (!dir.staff.length) {
    return (
      <div className="page page-narrow">
        <Empty icon="agents" title="Build your team">
          <p>Hire agents into departments, or let guided setup start you from a template. Then direct the work by talking to them here.</p>
          <div className="row"><Link className="btn btn-primary" to={`${base}/setup/team`}>Guided setup</Link><Link className="btn" to={`${base}/chart?hire=1`}>Hire an agent</Link></div>
        </Empty>
      </div>
    );
  }

  const lastAt = (a: Agent) => byAgent.get(a.id)?.last?.createdAt ?? 0;
  const waitingOn = dir.staff.filter((a) => byAgent.get(a.id)?.asks).sort((a, b) => lastAt(b) - lastAt(a));
  const recent = dir.staff.filter((a) => lastAt(a) > 0).sort((a, b) => lastAt(b) - lastAt(a));
  const agent = slug ? dir.staff.find((a) => a.slug === slug || a.id === slug) : undefined;
  // With no one chosen, open whoever needs the owner, else the latest conversation, else the most senior agent (on a phone, show the list).
  if (!slug && window.matchMedia?.('(min-width: 900px)').matches) {
    const first = waitingOn[0] ?? recent[0] ?? groups[0]?.roots[0]?.agent ?? dir.staff[0]!;
    return <Navigate to={`${base}/agents/${first.slug}`} replace />;
  }
  if (slug && !agent) return <Navigate to={`${base}/agents`} replace />;
  const asks = waitingOn.reduce((n, a) => n + (byAgent.get(a.id)?.asks ?? 0), 0);
  const dept = agent ? dir.dept(agent.deptId) : undefined;
  const count = (s: AgentState) => [...standing.values()].filter((d) => d.state === s).length;
  const summary = [count('working') ? `${count('working')} working` : null, count('paused') ? `${count('paused')} paused` : null].filter(Boolean).join(' · ');
  const stats = agent ? {
    done: (done.data ?? []).filter((i) => i.assigneeAgentId === agent.id).length,
    open: (open.data ?? []).filter((i) => i.assigneeAgentId === agent.id).length,
  } : null;

  const branch = (node: AgentNode, depth: number): ReactNode => (
    <li key={node.agent.id}>
      <AgentRow agent={node.agent} c={byAgent.get(node.agent.id)} active={node.agent.id === agent?.id} now={standing.get(node.agent.id)} depth={depth} />
      {node.children.length ? <ul>{node.children.map((c) => branch(c, depth + 1))}</ul> : null}
    </li>
  );

  return (
    <div className={`convo${agent ? ' has-thread' : ''}${showWork ? '' : ' no-work'}`}>
      <aside className="convo-list" aria-label="Agents">
        <div className="convo-list-head">
          <span className="convo-list-title">
            {agent ? <h2>Agents</h2> : <h1>Agents</h1>}
            <span className="muted">{[`${dir.staff.length} agent${dir.staff.length === 1 ? '' : 's'}`, summary].filter(Boolean).join(' · ')}</span>
          </span>
          {asks ? <span className="chat-kind-label is-open">{asks} waiting on you</span> : null}
          <Link className="btn btn-quiet btn-sm" to={`${base}/chart?hire=1`} title="Hire an agent" aria-label="Hire an agent"><Icon name="add" size={14} /></Link>
        </div>
        <div className="convo-scroll">
          {waitingOn.length ? (
            <section className="convo-group convo-waiting" aria-label="Waiting on you">
              <h3>Waiting on you</h3>
              <div className="convo-chips">
                {waitingOn.map((a) => (
                  <Link key={a.id} to={`${base}/agents/${a.slug}`} className={`convo-chip${a.id === agent?.id ? ' is-active' : ''}`} title={`${a.name}, ${a.role}`}>
                    <span className="convo-avatar" aria-hidden="true">{initials(a.name)}</span>{a.name}<span className="badge badge-ask">{byAgent.get(a.id)?.asks}</span>
                  </Link>
                ))}
              </div>
            </section>
          ) : null}
          {groups.map((g) => (
            <section key={g.id} className="convo-group" aria-label={g.name}>
              <h3>{g.name}<span className="muted">{g.size}</span></h3>
              <ul>{g.roots.map((n) => branch(n, 0))}</ul>
            </section>
          ))}
          <p className="muted convo-foot"><Link to={`${base}/chart`}>Org chart</Link> · <Link to={`${base}/chart?hire=1`}>Hire an agent</Link></p>
        </div>
      </aside>

      {agent ? (
        <section className="convo-thread" aria-label={`Conversation with ${agent.name}`}>
          <header className="convo-head">
            <Link to={`${base}/agents`} className="btn btn-quiet btn-sm convo-back" aria-label="All agents"><Icon name="left" size={16} /></Link>
            <button type="button" className="convo-who" onClick={() => setProfile('about')} title={`${agent.goal ? `${agent.goal}\n\n` : ''}Open ${agent.name}'s profile`}>
              <span className={`convo-avatar${working.has(agent.id) ? ' is-working' : ''}`} aria-hidden="true">{initials(agent.name)}</span>
              <span className="convo-who-text">
                <h1 className="convo-who-name"><span className="truncate">{agent.name}</span><span className="convo-role-inline">{agent.role}</span></h1>
                <span className="muted truncate convo-who-sub">{[dept?.name, `${stats!.done} done this week`, `${stats!.open} open`].filter(Boolean).join(' · ')}</span>
                <span className="muted truncate convo-who-role">{working.has(agent.id) ? 'Working now · ' : ''}{agent.role}</span>
              </span>
            </button>
            <span className="grow" />
            <button type="button" className="btn btn-quiet btn-sm convo-tasks-btn" onClick={() => setTasksOpen(true)} aria-label={`${agent.name}'s tasks`} title="Tasks">
              <Icon name="tasks" size={18} />{stats!.open ? <span className="badge">{stats!.open}</span> : null}
            </button>
            <button type="button" className="btn btn-quiet btn-sm convo-profile-btn" onClick={() => setProfile('about')} aria-label="Profile" title="Profile"><Icon name="persona" size={14} /><span>Profile</span></button>
            <button type="button" className="btn btn-quiet btn-sm convo-work-toggle" onClick={() => setShowWork((v) => !v)} aria-pressed={showWork}>
              <Icon name="tasks" size={14} />{showWork ? 'Hide work' : 'Show work'}
            </button>
          </header>
          <ChatThread key={agent.id} agent={agent} onProfile={setProfile} />
          <AgentProfile agent={agent} tab={profile} onTab={setProfile} onClose={() => setProfile(null)} />
          <Modal open={tasksOpen} onClose={() => setTasksOpen(false)} title={`${agent.name}'s work`} className="modal-tasks">
            {tasksOpen ? <AgentTasks agent={agent} onAssign={() => { setTasksOpen(false); setAssigning(true); }} /> : null}
          </Modal>
        </section>
      ) : null}

      {agent && showWork ? (
        <aside className="convo-work" aria-label={`${agent.name}'s work`}>
          <AgentTasks agent={agent} onAssign={() => setAssigning(true)} />
        </aside>
      ) : null}
      {agent ? <IssueForm open={assigning} onClose={() => setAssigning(false)} defaults={{ assigneeAgentId: agent.id, status: 'todo' }} /> : null}
    </div>
  );
}

/** Sidebar badge: questions agents are waiting on the owner for, else unread messages. */
export function ChatBadge({ orgId }: { orgId: string }) {
  const q = useConversations(orgId);
  const list = q.data?.conversations ?? [];
  const asks = list.reduce((n, c) => n + c.asks, 0);
  const unread = list.reduce((n, c) => n + c.unread, 0);
  if (asks) return <span className="badge badge-ask" aria-label={`${asks} waiting on you`}>{asks}</span>;
  return unread ? <span className="badge" aria-label={`${unread} unread`}>{unread}</span> : null;
}
