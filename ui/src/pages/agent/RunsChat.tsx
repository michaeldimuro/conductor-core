import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Button, Empty, Load, Panel, Status } from '../../components/ui.js';
import { IssueForm } from '../../components/IssueForm.js';
import { ChatThread } from '../../components/chat-thread.js';
import { api } from '../../lib/api.js';
import type { Agent, Run } from '../../lib/api.js';
import { dateTime, duration, humanize, money, tokens } from '../../lib/format.js';
import { STATUS_LABEL, k, useOrg } from '../../lib/org.js';
import { useQuery } from '../../lib/query.js';

const RUN_STATUSES = ['queued', 'running', 'paused', 'succeeded', 'failed', 'cancelled', 'released'] as const;

export function RunsTable({ runs, base }: { runs: Run[]; base: string }) {
  return (
    <table className="table">
      <thead><tr><th>Status</th><th>Started</th><th>Trigger</th><th className="num">Duration</th><th className="num">Steps</th><th className="num">Tokens</th><th className="num">Cost</th></tr></thead>
      <tbody>
        {runs.map((r) => (
          <tr key={r.id}>
            <td data-label="Status"><Link to={`${base}/runs/${r.id}`}><Status value={r.status} /></Link></td>
            <td data-label="Started">{dateTime(r.startedAt ?? r.createdAt)}</td>
            <td data-label="Trigger">{humanize(r.trigger)}</td>
            <td data-label="Duration" className="num">{r.startedAt ? duration((r.endedAt ?? Date.now()) - r.startedAt) : 'Queued'}</td>
            <td data-label="Steps" className="num">{r.steps}</td>
            <td data-label="Tokens" className="num">{tokens(r.tokensIn + r.tokensOut)}</td>
            <td data-label="Cost" className="num">{r.subscription ? 'Seat time' : money(r.costUsd)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function RunsTab({ agent }: { agent: Agent }) {
  const { org, base } = useOrg();
  const [status, setStatus] = useState('');
  const [limit, setLimit] = useState(50);
  const runs = useQuery(k(org.id, 'runs', 'agent', agent.id, status, limit), () => api.listRuns(org.id, { agentId: agent.id, status: (status || undefined) as Run['status'] | undefined, limit }),
    { events: ['run.started', 'run.finished', 'run.paused', 'run.resumed'], orgId: org.id });
  return (
    <div className="stack">
      <div className="toolbar">
        <select aria-label="Filter by status" value={status} onChange={(e) => setStatus(e.target.value)}><option value="">Any status</option>{RUN_STATUSES.map((s) => <option key={s} value={s}>{humanize(s)}</option>)}</select>
      </div>
      <Panel flush>
        <Load q={runs} empty={<Empty icon="agent" title={`${agent.name} has not run yet`}><p>Assign it an issue, mention it in a comment, or press Run now.</p></Empty>}>
          {(list) => (
            <>
              <RunsTable runs={list} base={base} />
              {list.length >= limit ? <div className="panel-body"><Button icon="down" small busy={runs.fetching} onClick={() => setLimit((l) => l + 50)}>Show 50 more</Button></div> : null}
            </>
          )}
        </Load>
      </Panel>
    </div>
  );
}

const OPEN_TASK_STATUSES = ['backlog', 'todo', 'in_progress', 'in_review', 'blocked', 'scheduled'] as const;

/** Issues assigned to the agent: the other way to talk to it, for work that should be tracked. */
export function AgentTasks({ agent, all, onAssign }: { agent: Agent; all?: boolean; onAssign: () => void }) {
  const { org, base } = useOrg();
  const tasks = useQuery(k(org.id, 'issues', 'agent', agent.id, all ? 'all' : 'open'),
    () => api.listIssues(org.id, { assigneeAgentId: agent.id, status: all ? undefined : [...OPEN_TASK_STATUSES], limit: all ? 100 : 20 } as Parameters<typeof api.listIssues>[1]),
    { events: ['issue.', 'comment.'], orgId: org.id });
  return (
    <Panel icon="task" title={all ? 'Tasks' : 'Open tasks'} flush actions={<Button icon="task" small onClick={onAssign}>Assign a task</Button>}>
      <Load q={tasks} lines={3} empty={<div className="panel-body"><Empty icon="issues" title={all ? `Nothing assigned to ${agent.name} yet` : 'No open tasks'}><p>Assign a task for work you want tracked on the board, reviewed and reported back.</p></Empty></div>}>
        {(page) => (
          <ul className="lines task-lines">
            {[...page.items].sort((a, b) => a.priority - b.priority || b.updatedAt - a.updatedAt).map((i) => (
              <li key={i.id}>
                <Link to={`${base}/issues/${i.number}`} className="task-line">
                  <span className="grow truncate"><span className="muted">#{i.number}</span> {i.title}</span>
                  <Status value={i.status} label={STATUS_LABEL[i.status]} />
                </Link>
              </li>
            ))}
          </ul>
        )}
      </Load>
      {!all ? <div className="panel-body"><Link to={`${base}/agents/${agent.slug}/tasks`}>All tasks</Link></div> : null}
    </Panel>
  );
}

export function TasksTab({ agent }: { agent: Agent }) {
  const [assigning, setAssigning] = useState(false);
  return (
    <>
      <AgentTasks agent={agent} all onAssign={() => setAssigning(true)} />
      <IssueForm open={assigning} onClose={() => setAssigning(false)} defaults={{ assigneeAgentId: agent.id, status: 'todo' }} />
    </>
  );
}

/** The direct conversation with an agent, with its open tasks alongside. */
export function ChatTab({ agent }: { agent: Agent }) {
  const [assign, setAssign] = useState(false);
  return (
    <div className="split chat-split">
      <Panel icon="chat" title={`Chat with ${agent.name}`} className="chat-panel">
        <ChatThread agent={agent} />
      </Panel>
      <AgentTasks agent={agent} onAssign={() => setAssign(true)} />
      <IssueForm open={assign} onClose={() => setAssign(false)} defaults={{ assigneeAgentId: agent.id, status: 'todo' }} />
    </div>
  );
}
