import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Button, ConfirmButton, ErrorNote, Load, PageHead, Panel, Status } from '../components/ui.js';
import { Icon } from '../components/icons.js';
import { AgentSplat } from '../components/splat.js';
import { Markdown } from '../components/markdown.js';
import { api, errorText } from '../lib/api.js';
import type { Agent, MeetingActionItem, MeetingDetail, MeetingTurnDto, MeetingTurnResult } from '../lib/api.js';
import { ago, dateTime, duration, money } from '../lib/format.js';
import { k, useAgents, useOrg } from '../lib/org.js';
import { invalidate, useAction, useQuery } from '../lib/query.js';
import { toast } from '../lib/toast.js';
import { Mic, micSupported, speaker, useSpeaker, useVoiceReady, type MicPhase } from '../lib/voice.js';

type Who = Map<string, Agent>;

function Participants({ agentIds, who, working, speakingId }: { agentIds: string[]; who: Who; working: Set<string>; speakingId: string | null }) {
  return (
    <ul className="meet-people">
      {agentIds.map((id) => {
        const a = who.get(id);
        const talking = speakingId === id;
        return (
          <li key={id} className={`meet-person${talking ? ' is-talking' : ''}`}>
            <span className="meet-avatar"><AgentSplat agent={a ?? { id, name: 'Removed agent' }} working={talking || working.has(id)} className="splat-lg" />{talking ? <span className="meet-wave" aria-hidden><i /><i /><i /></span> : null}</span>
            <strong>{a?.name ?? 'Removed agent'}</strong>
            <span className="muted">{talking ? 'Speaking' : working.has(id) ? 'Working on it…' : (a?.role ?? '')}</span>
          </li>
        );
      })}
    </ul>
  );
}

function Transcript({ turns, who, pending }: { turns: MeetingTurnDto[]; who: Who; pending: string | null }) {
  const ref = useRef<HTMLOListElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [turns.length, pending]);
  return (
    <ol className="chat-log meet-log" aria-live="polite" ref={ref}>
      {turns.length === 0 && !pending ? <li className="chat-empty muted">Say hello, or ask for a status update. Name an agent to talk to them directly.</li> : null}
      {turns.map((t) => {
        const owner = t.speaker === 'owner';
        const name = owner ? 'You' : (who.get(t.speaker)?.name ?? 'Agent');
        return (
          <li key={t.id} className={`chat-turn ${owner ? 'chat-you' : 'chat-agent'}${t.status === 'failed' ? ' chat-failed' : ''}`}>
            <span className="chat-meta">
              {owner ? <span className="avatar avatar-human"><Icon name="user" size={13} /></span> : <AgentSplat agent={who.get(t.speaker) ?? { id: t.speaker, name }} className="splat-xs" />}
              <strong>{name}</strong>
              {t.source === 'run' ? <span className="chip">Followed up</span> : null}
              <span className="muted" title={dateTime(t.createdAt)}>{ago(t.createdAt)}</span>
            </span>
            {t.status === 'working' ? <div className="muted chat-working"><Icon name="spinner" size={14} className="spin" />Working on it…</div>
              : t.status === 'failed' ? <p className="muted">Could not follow up: {t.error}</p>
                : <p>{t.text}</p>}
          </li>
        );
      })}
      {pending ? <li className="chat-turn chat-you"><span className="chat-meta"><strong>You</strong></span><p className="muted">{pending}</p></li> : null}
    </ol>
  );
}

function ActionItems({ items, who, live, onToggle }: { items: MeetingActionItem[]; who: Who; live: boolean; onToggle: (id: string, status: 'proposed' | 'dropped') => void }) {
  const { base } = useOrg();
  if (!items.length) return <p className="panel-body muted">Commitments the agents make show up here. When the meeting ends, each kept one becomes an issue assigned to that agent.</p>;
  return (
    <ul className="tool-list">
      {items.map((a) => (
        <li key={a.id} className={a.status === 'dropped' ? 'is-dropped' : undefined}>
          <span className="grow meet-item">
            <strong>{a.title}</strong>
            <span className="muted">{who.get(a.agentId)?.name ?? 'Agent'}{a.detail ? `: ${a.detail}` : ''}</span>
          </span>
          {a.issueId ? <Link to={`${base}/issues/${a.issueId}`}>Open issue</Link> : null}
          {live ? <Button small icon={a.status === 'dropped' ? 'add' : 'close'} onClick={() => onToggle(a.id, a.status === 'dropped' ? 'proposed' : 'dropped')}>{a.status === 'dropped' ? 'Keep' : 'Drop'}</Button>
            : <Status value={a.status === 'created' ? 'done' : 'cancelled'} label={a.status === 'created' ? 'Filed' : 'Dropped'} />}
        </li>
      ))}
    </ul>
  );
}

export function MeetingRoom() {
  const { org, base } = useOrg();
  const { meetingId = '' } = useParams();
  const nav = useNavigate();
  const key = k(org.id, 'meeting', meetingId);
  const q = useQuery(key, () => api.getMeeting(org.id, meetingId), { events: ['meeting.'], orgId: org.id });
  const agents = useAgents(org.id);
  const who: Who = new Map((agents.data ?? []).map((a) => [a.id, a]));
  const voice = useVoiceReady();
  const s = useSpeaker();
  const [phase, setPhase] = useState<MicPhase>('off');
  const [pending, setPending] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState<unknown>(undefined);
  const mic = useRef<Mic | null>(null);
  const chain = useRef<Promise<void>>(Promise.resolve());
  /** Agent lines already spoken (or present before we joined): never read twice. */
  const spoken = useRef<Set<string> | null>(null);
  const live = q.data?.meeting.status === 'live';

  const speak = useCallback((turns: MeetingTurnDto[]) => {
    for (const t of turns) {
      if (spoken.current?.has(t.id) || t.status !== 'done' || t.speaker === 'owner' || !t.text.trim()) continue;
      spoken.current?.add(t.id);
      if (voice.ready) void speaker.say(t.text, t.speaker);
    }
  }, [voice.ready]);

  // First load: everything already there counts as heard. Later loads: speak follow-ups that just came back.
  useEffect(() => {
    const d = q.data;
    if (!d) return;
    if (spoken.current === null) {
      spoken.current = new Set(d.turns.filter((t) => t.status === 'done').map((t) => t.id));
      return;
    }
    speak(d.turns.filter((t) => t.source === 'run'));
  }, [q.data, speak]);

  useEffect(() => {
    mic.current?.setGuard(s.speaking);
  }, [s.speaking]);
  useEffect(() => () => {
    mic.current?.stop(false);
    speaker.stop();
  }, []);

  const handle = useCallback((r: MeetingTurnResult | null) => {
    if (r) speak(r.replies);
    invalidate(key);
  }, [key, speak]);

  /** Turns go out one at a time, in the order they were said. */
  const enqueue = useCallback((job: () => Promise<MeetingTurnResult | null>, label: string) => {
    chain.current = chain.current.then(async () => {
      setPending(label);
      setError(undefined);
      try {
        handle(await job());
      } catch (e) {
        setError(e);
      } finally {
        setPending(null);
      }
    });
  }, [handle]);

  const joinAudio = async () => {
    speaker.unlock();
    if (mic.current?.active) {
      mic.current.stop(true);
      return;
    }
    mic.current ??= new Mic();
    try {
      await mic.current.start({
        continuous: true,
        silenceMs: 800,
        onPhase: setPhase,
        onSpeechStart: () => speaker.stop(), // barge-in: talking over an agent cuts it off
        onUtterance: (audio) => enqueue(async () => {
          const res = await api.meetingAudio(org.id, meetingId, audio);
          if (!res.transcript) return null;
          return res.result;
        }, 'Transcribing…'),
      });
    } catch (e) {
      toast(e instanceof DOMException && e.name === 'NotAllowedError' ? 'Microphone access was blocked. Allow it in the browser\'s site settings.' : errorText(e), 'error');
    }
  };

  const sendText = () => {
    const text = draft.trim();
    if (!text) return;
    speaker.unlock();
    speaker.stop();
    setDraft('');
    enqueue(() => api.meetingSay(org.id, meetingId, text), text);
  };

  const toggleAction = useAction((id: string, status: 'proposed' | 'dropped') => api.setMeetingAction(org.id, meetingId, id, status), { invalidate: [key], quiet: true });
  const end = useAction(async () => {
    mic.current?.stop(false);
    speaker.stop();
    await chain.current;
    return api.endMeeting(org.id, meetingId);
  }, { invalidate: [key, k(org.id, 'meetings'), k(org.id, 'issues')], success: 'Meeting ended. Action items were filed as issues.' });
  const remove = useAction(async () => {
    await api.deleteMeeting(org.id, meetingId);
    nav(`${base}/meetings`);
  }, { invalidate: [k(org.id, 'meetings')], success: 'Meeting deleted' });

  return (
    <div className="page">
      <Link className="back-link" to={`${base}/meetings`}><Icon name="left" size={16} />Meetings</Link>
      <Load q={q} lines={6}>
        {(d: MeetingDetail) => {
          const m = d.meeting;
          const working = new Set(d.turns.filter((t) => t.status === 'working').map((t) => t.speaker));
          const listening = phase !== 'off';
          return (
            <>
              <PageHead icon="meetings" eyebrow={live ? 'Live meeting' : `Ended ${ago(m.endedAt)}`} title={m.title}
                sub={`${duration((m.endedAt ?? Date.now()) - m.startedAt)} · ${money(m.costUsd)} on the conversation model${working.size ? ' · agents are following up' : ''}`}
                actions={live
                  ? <ConfirmButton icon="hangUp" label="End meeting" title="End the meeting" confirmLabel="End meeting" message="Writes a summary and files the kept action items as issues for the agents." onConfirm={() => end.run()} />
                  : <ConfirmButton icon="remove" label="Delete" title="Delete this meeting" confirmLabel="Delete" danger message="Deletes the transcript and summary. Issues it filed stay." onConfirm={() => remove.run()} />} />
              <div className="split meet-split">
                <div className="stack-lg">
                  <Panel className="meet-stage">
                    <Participants agentIds={m.agentIds} who={who} working={working} speakingId={s.speaking ? s.speaker : null} />
                    {live ? (
                      <div className="meet-controls">
                        {voice.ready && micSupported() ? (
                          <Button variant={listening ? 'primary' : 'default'} icon={listening ? 'mic' : 'micOff'} className={`meet-mic${listening ? ` mic-live mic-${phase}` : ''}`}
                            aria-pressed={listening} onClick={() => void joinAudio()}>
                            {phase === 'hearing' ? 'Listening…' : listening ? 'Mic on: just talk' : 'Turn on mic'}
                          </Button>
                        ) : null}
                        {s.speaking ? <Button icon="mute" onClick={() => speaker.stop()}>Interrupt</Button> : null}
                        <span className="muted">{pending ? <><Icon name="spinner" size={13} className="spin" /> {pending === 'Transcribing…' ? 'Thinking…' : 'Sending…'}</> : listening ? 'Talk over an agent to interrupt it.' : voice.ready ? 'Hands-free: turn on the mic and talk.' : 'Voice is not set up; type below.'}</span>
                      </div>
                    ) : null}
                  </Panel>
                  <Panel icon="conversation" title="Transcript" className="chat-panel">
                    <div className="chat">
                      <Transcript turns={d.turns} who={who} pending={pending && pending !== 'Transcribing…' ? pending : null} />
                      <ErrorNote error={error ?? end.error} />
                      {live ? (
                        <form className="comment-box" onSubmit={(e) => { e.preventDefault(); sendText(); }}>
                          <div className="row">
                            <input className="grow" aria-label="Say something" placeholder="Type instead of talking" value={draft} onChange={(e) => setDraft(e.target.value)} />
                            <Button icon="send" type="submit" disabled={!draft.trim()}>Send</Button>
                          </div>
                        </form>
                      ) : null}
                    </div>
                  </Panel>
                </div>
                <div className="stack-lg">
                  {m.summary ? <Panel icon="description" title="Summary"><Markdown text={m.summary} /></Panel> : null}
                  <Panel icon="tasks" title="Action items" flush>
                    <ActionItems items={m.actionItems} who={who} live={live} onToggle={(id, st) => void toggleAction.run(id, st)} />
                  </Panel>
                </div>
              </div>
            </>
          );
        }}
      </Load>
    </div>
  );
}
