import { useState } from 'react';
import { Link } from 'react-router-dom';
import { RoutineForm } from '../components/RoutineForm.js';
import { Button, Chip, ConfirmButton, Empty, ErrorNote, Loading, Modal, PageHead, Panel } from '../components/ui.js';
import { api } from '../lib/api.js';
import type { Routine, ScheduleOverview } from '../lib/api.js';
import { ago, dateTime, describeCron } from '../lib/format.js';
import { k, useDirectory, useOrg, type Directory } from '../lib/org.js';
import { useAction, useQuery } from '../lib/query.js';

/** "in 3 hours", "in 2 days", or "due now" for a time that has passed (it fires on the next tick). */
function inFuture(ts: number | null, now = Date.now()): string {
  if (ts === null) return 'not scheduled';
  const ms = ts - now;
  if (ms <= 60_000) return 'due now';
  const min = Math.round(ms / 60_000);
  if (min < 60) return `in ${min} min`;
  const h = Math.round(min / 60);
  if (h < 48) return `in ${h} ${h === 1 ? 'hour' : 'hours'}`;
  return `in ${Math.round(h / 24)} days`;
}

const when = (ts: number | null) => (ts === null ? 'Paused' : `${dateTime(ts)} · ${inFuture(ts)}`);

function RoutineRow({ r, dir, onEdit }: { r: Routine; dir: Directory; onEdit: () => void }) {
  const { org } = useOrg();
  const inv = { invalidate: [k(org.id, 'schedule')] };
  const toggle = useAction(() => api.updateRoutine(org.id, r.id, { status: r.status === 'active' ? 'paused' : 'active' }), { ...inv, success: r.status === 'active' ? 'Paused' : 'Resumed' });
  const run = useAction(() => api.runRoutine(org.id, r.id), { ...inv, success: (res) => (res.skipped ? `Queued: ${res.skipped.reason}` : `${dir.agentName(r.agentId)} is on it`) });
  const remove = useAction(() => api.deleteRoutine(org.id, r.id), { ...inv, success: r.kind === 'once' ? 'Cancelled' : 'Routine deleted' });
  const by = r.creatorKind === 'agent' ? `Scheduled by ${dir.agentName(r.creatorId)}` : r.creatorKind === 'human' ? 'Set up by you' : 'Set up by Conductor';
  return (
    <li className="connector">
      <div className="stack">
        <div className="spread">
          <div className="row">
            <strong>{r.title}</strong>
            <Chip>{dir.agentName(r.agentId)}</Chip>
            {r.status === 'paused' ? <Chip tone="warn">Paused</Chip> : null}
          </div>
          <div className="row row-tight">
            <Button icon="play" small busy={run.busy} onClick={() => void run.run()}>Run now</Button>
            <Button icon={r.status === 'active' ? 'pause' : 'play'} small busy={toggle.busy} onClick={() => void toggle.run()}>{r.status === 'active' ? 'Pause' : 'Resume'}</Button>
            <Button icon="edit" small onClick={onEdit}>Edit</Button>
            <ConfirmButton icon="remove" small variant="quiet" danger label={r.kind === 'once' ? 'Cancel' : 'Delete'} title={r.kind === 'once' ? `Cancel ${r.title}` : `Delete ${r.title}`}
              confirmLabel={r.kind === 'once' ? 'Cancel run' : 'Delete routine'} message={`${dir.agentName(r.agentId)} will no longer be woken for this.`} onConfirm={() => remove.run()} />
          </div>
        </div>
        <p className="dim">
          {r.kind === 'recurring' ? `${describeCron(r.cron ?? '').text}. ` : ''}
          Next: {when(r.nextRunAt)}
          {r.kind === 'recurring' && r.lastRunAt ? ` · last ran ${ago(r.lastRunAt)}` : ''}
          {' · '}{by}
          {r.issueId ? <> · <IssueLink issueId={r.issueId} /></> : null}
        </p>
        {r.prompt ? <p className="muted routine-prompt">{r.prompt}</p> : null}
      </div>
    </li>
  );
}

function IssueLink({ issueId }: { issueId: string }) {
  const { org, base } = useOrg();
  const q = useQuery(k(org.id, 'issue', issueId), () => api.getIssue(org.id, issueId), { orgId: org.id, events: ['issue.'] });
  return q.data ? <Link to={`${base}/issues/${q.data.number}`}>#{q.data.number} {q.data.title}</Link> : <span>an issue</span>;
}

function WaitingIssueRow({ w, dir }: { w: ScheduleOverview['waitingIssues'][number]; dir: Directory }) {
  const { org, base } = useOrg();
  const resume = useAction(() => api.updateIssue(org.id, w.issueId, { status: 'todo' }), { invalidate: [k(org.id, 'schedule'), k(org.id, 'issues'), k(org.id, 'issue')], success: `#${w.number} is back in the queue` });
  return (
    <li className="connector">
      <div className="stack">
        <div className="spread">
          <div className="row"><Link to={`${base}/issues/${w.number}`}><strong>#{w.number} {w.title}</strong></Link><Chip>{dir.agentName(w.assigneeAgentId)}</Chip></div>
          <Button icon="play" small busy={resume.busy} onClick={() => void resume.run()}>Resume now</Button>
        </div>
        <p className="dim">Reopens {dateTime(w.until)} · {inFuture(w.until)}, and {dir.agentName(w.assigneeAgentId, 'its assignee')} is woken on it.</p>
        {w.note ? <p className="muted routine-prompt">{w.note}</p> : null}
      </div>
    </li>
  );
}

function HeartbeatRow({ h, dir }: { h: ScheduleOverview['heartbeats'][number]; dir: Directory }) {
  const { org, base } = useOrg();
  const agent = dir.agent(h.agentId);
  const off = useAction(() => api.updateAgent(org.id, h.agentId, { heartbeatCron: null }), { invalidate: [k(org.id, 'schedule'), k(org.id, 'agents')], success: 'Heartbeat turned off' });
  return (
    <li className="connector">
      <div className="spread">
        <div className="routine-meta">
          <div className="row"><Link to={`${base}/agents/${agent?.slug ?? h.agentId}`}><strong>{dir.agentName(h.agentId)}</strong></Link>{h.status !== 'active' ? <Chip tone="warn">{h.status}</Chip> : null}</div>
          <span className="dim">{describeCron(h.cron).text} <code className="mono">{h.cron}</code> · Next: {h.nextRunAt === null ? 'not while paused' : `${dateTime(h.nextRunAt)} · ${inFuture(h.nextRunAt)}`}</span>
        </div>
        <div className="row row-tight">
          <Link className="btn btn-default btn-sm" to={`${base}/agents/${agent?.slug ?? h.agentId}/config`}>Change</Link>
          <ConfirmButton small variant="quiet" label="Turn off" title={`Turn off ${dir.agentName(h.agentId)}'s heartbeat`} confirmLabel="Turn off"
            message="It will still wake when it is assigned work, mentioned, or a routine is due." onConfirm={() => off.run()} />
        </div>
      </div>
    </li>
  );
}

/** Everything that runs on its own: routines, one-offs (agent- or owner-scheduled), date-parked issues, heartbeats and maintenance. */
export function Routines() {
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const q = useQuery(k(org.id, 'schedule'), () => api.schedule(org.id), { orgId: org.id, events: ['routine.', 'issue.', 'agent.'], pollMs: 60_000 });
  const [form, setForm] = useState<{ routine?: Routine } | null>(null);
  const data = q.data;
  const recurring = data?.routines.filter((r) => r.kind === 'recurring') ?? [];
  const once = data?.routines.filter((r) => r.kind === 'once') ?? [];
  const oneOffCount = once.length + (data?.waitingIssues.length ?? 0);

  return (
    <div className="page">
      <PageHead icon="calendar" eyebrow="Work" title="Routines" sub="Work that runs on its own schedule, without you."
        actions={<Button variant="primary" icon="add" onClick={() => setForm({})}>New routine</Button>} />
      {!data ? (q.error ? <ErrorNote error={q.error} retry={q.reload} /> : <Loading lines={4} />) : (
        <div className="stack-lg">
          <Panel icon="refresh" title={`Routines${recurring.length ? ` · ${recurring.length}` : ''}`} flush>
            {recurring.length ? <ul className="connectors">{recurring.map((r) => <RoutineRow key={r.id} r={r} dir={dir} onEdit={() => setForm({ routine: r })} />)}</ul> : (
              <Empty icon="calendar" title="No routines yet"><p>A routine wakes an agent on a schedule with the same instructions every time, like a Monday metrics report.</p></Empty>
            )}
          </Panel>
          <Panel icon="time" title={`One-offs${oneOffCount ? ` · ${oneOffCount}` : ''}`} flush>
            {oneOffCount ? (
              <ul className="connectors">
                {once.map((r) => <RoutineRow key={r.id} r={r} dir={dir} onEdit={() => setForm({ routine: r })} />)}
                {data.waitingIssues.map((w) => <WaitingIssueRow key={w.issueId} w={w} dir={dir} />)}
              </ul>
            ) : <Empty icon="time" title="Nothing scheduled"><p>Runs that you or an agent schedule for a later date, and issues parked until a date, show here until they run.</p></Empty>}
          </Panel>
          <Panel icon="agents" title="Agent heartbeats" flush>
            {data.heartbeats.length ? <ul className="connectors">{data.heartbeats.map((h) => <HeartbeatRow key={h.agentId} h={h} dir={dir} />)}</ul> : (
              <Empty icon="agents" title="No heartbeats"><p>No agent wakes on a timer. They still wake when assigned work or mentioned.</p></Empty>
            )}
          </Panel>
          <Panel icon="server" title="Maintenance" flush>
            <ul className="connectors">
              {data.system.map((j) => (
                <li key={j.key} className="connector">
                  <div className="routine-meta">
                    <strong>{j.name}</strong>
                    <span className="dim">{j.description}</span>
                    <span className="muted">{describeCron(j.cron).text} · Next: {j.nextRunAt === null ? 'not scheduled' : `${dateTime(j.nextRunAt)} · ${inFuture(j.nextRunAt)}`}</span>
                  </div>
                </li>
              ))}
            </ul>
          </Panel>
        </div>
      )}
      <Modal open={form !== null} onClose={() => setForm(null)} title={form?.routine ? `Edit ${form.routine.title}` : 'New routine'} wide>
        {form ? <RoutineForm key={form.routine?.id ?? 'new'} routine={form.routine} dir={dir} onClose={() => setForm(null)} /> : null}
      </Modal>
    </div>
  );
}
