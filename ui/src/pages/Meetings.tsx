import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Button, Empty, ErrorNote, Field, Load, PageHead, Panel, Status } from '../components/ui.js';
import { Icon } from '../components/icons.js';
import { AgentSplat } from '../components/splat.js';
import { api } from '../lib/api.js';
import type { MeetingDto } from '../lib/api.js';
import { dateTime, duration, money } from '../lib/format.js';
import { k, useAgents, useOrg } from '../lib/org.js';
import { useAction, useQuery } from '../lib/query.js';
import { useVoiceReady } from '../lib/voice.js';

const MAX_AGENTS = 6;

/** Start a meeting: pick who joins. */
function NewMeeting() {
  const { org, base } = useOrg();
  const nav = useNavigate();
  const agents = useAgents(org.id);
  const [picked, setPicked] = useState<string[]>([]);
  const [title, setTitle] = useState('');
  const start = useAction(async () => {
    const m = await api.createMeeting(org.id, { agentIds: picked, ...(title.trim() ? { title: title.trim() } : {}) });
    nav(`${base}/meetings/${m.id}`);
  }, { invalidate: [k(org.id, 'meetings')], quiet: true });
  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : p.length >= MAX_AGENTS ? p : [...p, id]));
  return (
    <Panel icon="meetings" title="Start a meeting">
      <form className="stack" onSubmit={(e) => { e.preventDefault(); if (picked.length) void start.run(); }}>
        <Load q={agents} lines={2}>
          {(list) => {
            const active = list.filter((a) => a.status === 'active');
            if (!active.length) return <p className="muted">No active agents to meet with.</p>;
            return (
              <div className="meet-pick" role="group" aria-label="Who joins">
                {active.map((a) => (
                  <label key={a.id} className={`meet-pick-item${picked.includes(a.id) ? ' is-on' : ''}`}>
                    <input type="checkbox" checked={picked.includes(a.id)} onChange={() => toggle(a.id)} />
                    <AgentSplat agent={a} className="splat-sm" />
                    <span className="grow"><strong>{a.name}</strong><span className="muted">{a.role}</span></span>
                  </label>
                ))}
              </div>
            );
          }}
        </Load>
        <Field label="Topic (optional)">
          <input value={title} maxLength={200} placeholder="Weekly sync, launch plan, hiring…" onChange={(e) => setTitle(e.target.value)} />
        </Field>
        <ErrorNote error={start.error} />
        <div className="spread">
          <span className="muted">{picked.length ? `${picked.length} of up to ${MAX_AGENTS} invited` : `Invite up to ${MAX_AGENTS} agents`}</span>
          <Button type="submit" variant="primary" icon="meetings" busy={start.busy} disabled={!picked.length}>Start meeting</Button>
        </div>
      </form>
    </Panel>
  );
}

function MeetingRows({ list }: { list: MeetingDto[] }) {
  const { base, org } = useOrg();
  const agents = useAgents(org.id);
  const name = new Map((agents.data ?? []).map((a) => [a.id, a.name]));
  return (
    <table className="table">
      <thead><tr><th>Meeting</th><th>With</th><th>Started</th><th className="num">Length</th><th className="num">Cost</th><th>Status</th></tr></thead>
      <tbody>
        {list.map((m) => (
          <tr key={m.id}>
            <td data-label="Meeting"><Link to={`${base}/meetings/${m.id}`}>{m.title}</Link></td>
            <td data-label="With">{m.agentIds.map((id) => name.get(id) ?? 'Removed agent').join(', ')}</td>
            <td data-label="Started">{dateTime(m.startedAt)}</td>
            <td data-label="Length" className="num">{duration((m.endedAt ?? Date.now()) - m.startedAt)}</td>
            <td data-label="Cost" className="num">{money(m.costUsd)}</td>
            <td data-label="Status"><Status value={m.status === 'live' ? 'running' : 'done'} label={m.status === 'live' ? 'Live' : 'Ended'} /></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function Meetings() {
  const { org, base } = useOrg();
  const voice = useVoiceReady();
  const list = useQuery(k(org.id, 'meetings'), () => api.listMeetings(org.id, { limit: 100 }), { events: ['meeting.updated'], orgId: org.id });
  return (
    <div className="page">
      <PageHead icon="meetings" eyebrow="Team" title="Meetings" sub="Talk with your agents out loud. They answer at once from what they know, and go do the work when a question needs it. Action items become tracked issues when the meeting ends." />
      {!voice.loading && !voice.ready ? (
        <p className="note note-warn">Voice is not set up, so meetings run typed only. <Link to={`${base}/settings/voice`}>Add an ElevenLabs key</Link> to talk and listen.</p>
      ) : null}
      <div className="stack-lg">
        <NewMeeting />
        <Panel icon="runs" title="Past and live meetings" flush>
          <Load q={list} empty={<Empty icon="meetings" title="No meetings yet"><p>Start one to talk with one agent or a whole team.</p></Empty>}>
            {(rows) => <MeetingRows list={rows} />}
          </Load>
        </Panel>
      </div>
    </div>
  );
}
