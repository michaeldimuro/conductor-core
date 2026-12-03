import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Button, ConfirmButton, ErrorNote, Status } from './ui.js';
import { IssueForm } from './IssueForm.js';
import { Markdown } from './markdown.js';
import { ArtifactChips, ArtifactViewer } from './artifacts.js';
import { AttachButton, PendingChips, useFileDrop, useStagedUploads } from './attachments.js';
import { Icon } from './icons.js';
import { LiveTurn, RunSteps } from './chat-activity.js';
import { parseCommand, useChatCommands, type ChatCommand, type ProfileTab } from './chat-commands.js';
import { ChatComposer } from './chat-composer.js';
import { MicButton, SpeakButton } from './voice-controls.js';
import { api } from '../lib/api.js';
import type { Agent, ChatLinkDto, ChatMessageDto } from '../lib/api.js';
import { fromArtifact, type ViewerFile } from '../lib/artifacts.js';
import { ago, dateTime } from '../lib/format.js';
import { toast } from '../lib/toast.js';
import { errorText } from '../lib/api.js';
import { STATUS_LABEL, k, useDirectory, useOrg } from '../lib/org.js';
import { useAction, useQuery } from '../lib/query.js';
import { readAutoplay, speaker, useVoiceReady, writeAutoplay } from '../lib/voice.js';
import { ARTIFACT_EVENTS } from '../pages/Artifacts.js';
import { usePhone } from '../lib/media.js';

/** First-conversation prompts: how an owner usually opens with a new colleague. */
const STARTERS = [
  'What are you working on right now, and what is next?',
  'I have an idea I want to think through with you.',
  'Is anything blocking you that I can help with?',
  'What would you do differently with more budget or tools?',
] as const;

/** The files the operator attached to a chat message, as viewer files. */
const chatFiles = (m: ChatMessageDto): ViewerFile[] => m.attachments.flatMap((a, i) => (a.viewPath && a.downloadPath
  ? [{ key: `chat:${m.id}:${i}`, name: a.name, contentType: a.contentType, viewUrl: a.viewPath, downloadUrl: a.downloadPath }]
  : []));

/** An agent question that is still waiting on the owner. */
const openAsk = (m: ChatMessageDto): ChatLinkDto | null => (m.kind === 'ask' ? m.links.find((l) => l.kind === 'issue' && l.status === 'blocked' && l.ask) ?? null : null);

/** A task or goal a message is about, as a link into the board. */
function WorkLink({ link }: { link: ChatLinkDto }) {
  const { base } = useOrg();
  const to = link.kind === 'issue' ? `${base}/issues/${link.number}` : `${base}/goals`;
  return (
    <Link to={to} className="chat-ref">
      <Icon name={link.kind === 'issue' ? 'task' : 'goals'} size={13} />
      <span className="grow truncate">{link.number != null ? <span className="muted">#{link.number} </span> : null}{link.title}</span>
      <Status value={link.status} label={STATUS_LABEL[link.status as keyof typeof STATUS_LABEL] ?? undefined} />
    </Link>
  );
}

/**
 * On a phone the conversation fills the screen. iOS does not shrink the page
 * when the keyboard opens (it pans it instead), so the visible height is
 * followed and the page pinned to the top: the composer sits on the keyboard
 * and the header stays in view.
 */
function useKeyboardHeight(on: boolean) {
  useEffect(() => {
    const vv = window.visualViewport;
    if (!on || !vv) return;
    const root = document.documentElement;
    const fit = () => {
      root.style.setProperty('--app-h', `${Math.round(vv.height)}px`);
      // With the keyboard up there is no home indicator to clear: the composer sits right on the keyboard.
      root.toggleAttribute('data-keyboard', window.innerHeight - vv.height > 120);
      if (window.scrollY) window.scrollTo(0, 0);
    };
    fit();
    vv.addEventListener('resize', fit);
    vv.addEventListener('scroll', fit);
    return () => {
      vv.removeEventListener('resize', fit);
      vv.removeEventListener('scroll', fit);
      root.style.removeProperty('--app-h');
      root.removeAttribute('data-keyboard');
    };
  }, [on]);
}

/** A small menu behind a "⋯" button, closed by a tap outside it. */
function MoreMenu({ label, children }: { label: string; children: ReactNode }) {
  const ref = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const close = (e: PointerEvent) => {
      if (ref.current?.open && !ref.current.contains(e.target as Node)) ref.current.open = false;
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, []);
  return (
    <details className="chat-more" ref={ref}>
      <summary className="btn btn-quiet btn-sm" aria-label={label} title={label}><Icon name="more" size={18} /></summary>
      <div className="chat-more-menu" role="menu">{children}</div>
    </details>
  );
}

const KIND_LABEL: Record<ChatMessageDto['kind'], string | null> = { message: null, ask: 'Needs you', update: 'Update', work: 'On the board' };

/**
 * The direct conversation with an agent: the owner's main way of working with
 * the team. Both sides are stored by the daemon and the recent turns are
 * replayed to the agent. The agent also speaks up on its own: it asks when a
 * task is blocked on the owner (reply right here to answer it), lists the
 * tasks a turn captured, and reports back when they finish. The board keeps
 * the record behind every message.
 */
export function ChatThread({ agent, onProfile }: { agent: Agent; onProfile?: (tab: ProfileTab) => void }) {
  const { org, base } = useOrg();
  const nav = useNavigate();
  const dir = useDirectory(org.id);
  const teammates = useMemo(() => dir.staff.filter((a) => a.id !== agent.id), [dir.staff, agent.id]);
  const caps = useQuery(k(org.id, 'agent', agent.id, 'capabilities'), () => api.agentCapabilities(org.id, agent.id), { events: ['agent.', 'skill.'], orgId: org.id });
  const [draft, setDraft] = useState('');
  // `after` is the newest stored message when this one was sent: anything newer means the daemon has stored it.
  const [pending, setPending] = useState<{ text: string; files: string[]; after: string | null } | null>(null);
  const uploads = useStagedUploads(org.id);
  const drop = useFileDrop(uploads.add, agent.status !== 'active');
  const [assign, setAssign] = useState<{ title: string; body: string } | null>(null);
  // The agent question the next message answers (null: an ordinary message). `undefined`: follow the thread.
  const [replyChoice, setReplyChoice] = useState<string | null | undefined>(undefined);
  const log = useRef<HTMLOListElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const historyKey = k(org.id, 'chat', agent.id);
  const history = useQuery(historyKey, () => api.chatHistory(org.id, agent.id, { limit: 200 }), { events: ['chat.message', 'issue.'], orgId: org.id });
  const messages = history.data?.messages ?? [];
  // Files the agent saved during its chat turns, shown under the reply of the run that made them.
  const saved = useQuery(k(org.id, 'artifacts', 'chat', agent.id), () => api.listArtifacts(org.id, { agentId: agent.id, source: 'chat', limit: 1000 }),
    { events: [...ARTIFACT_EVENTS, 'chat.message'], orgId: org.id });
  const filesByRun = useMemo(() => {
    const m = new Map<string, ViewerFile[]>();
    for (const a of [...(saved.data ?? [])].reverse()) {
      if (!a.runId) continue;
      m.set(a.runId, [...(m.get(a.runId) ?? []), fromArtifact(a)]);
    }
    return m;
  }, [saved.data]);
  const [viewing, setViewing] = useState<{ file: ViewerFile; list: ViewerFile[] } | null>(null);
  const voice = useVoiceReady();
  const [readAloud, setReadAloud] = useState(readAutoplay);
  const phone = usePhone();
  useKeyboardHeight(phone);

  // Answering follows the conversation: when the agent's latest word is an open question, the reply answers it.
  const lastAgent = [...messages].reverse().find((m) => m.role === 'agent');
  const followed = lastAgent && openAsk(lastAgent) ? lastAgent.id : null;
  const replyTo = replyChoice === undefined ? followed : replyChoice;
  const replying = replyTo ? messages.find((m) => m.id === replyTo) ?? null : null;
  const replyLink = replying ? openAsk(replying) : null;

  // Seeing the conversation reads it.
  const unread = messages.some((m) => m.role === 'agent' && m.readAt == null);
  useEffect(() => {
    if (unread && document.visibilityState === 'visible') void api.markChatRead(org.id, agent.id).catch(() => {});
  }, [unread, org.id, agent.id]);
  useEffect(() => setReplyChoice(undefined), [agent.id]);

  const send = useAction(async (text: string, spoken = false, plain = false) => {
    const attachments = uploads.ready();
    const message = text || `Attached ${attachments.map((a) => a.name).join(', ')}`;
    setPending({ text: message, files: attachments.map((a) => a.name), after: messages.at(-1)?.id ?? null });
    setDraft('');
    uploads.clear();
    // A command's message is never the answer to an open question.
    const answering = replyLink && !plain ? replyTo : null;
    setReplyChoice(undefined);
    try {
      const res = await api.chatWithAgent(org.id, agent.id, { message, ...(attachments.length ? { attachments } : {}), ...(answering ? { replyTo: answering } : {}) });
      // Spoken questions get spoken answers; typed ones only when "Read replies aloud" is on.
      if (voice.ready && (spoken || readAloud) && res.reply.trim()) void speaker.say(res.reply, agent.id);
    } finally {
      setPending(null);
    }
  }, { invalidate: [historyKey, k(org.id, 'runs'), k(org.id, 'conversations')], quiet: true });
  const say = useCallback((text: string) => void send.run(text, false, true), [send]);
  const openProfile = useCallback((tab: ProfileTab) => {
    if (onProfile) onProfile(tab);
    else nav(`${base}/agents/${agent.slug}/${tab === 'about' || tab === 'instructions' ? 'config' : tab}`);
  }, [onProfile, nav, base, agent.slug]);
  const commands = useChatCommands({ agent, say, openProfile });
  const runCommand = useCallback((c: ChatCommand, arg = '') => {
    if (c.needsArgs && !arg) {
      setDraft(`/${c.name} `);
      input.current?.focus();
      return;
    }
    setDraft('');
    Promise.resolve(c.run(arg)).catch((e: unknown) => toast(errorText(e), 'error'));
  }, []);
  const clear = useAction(() => api.clearChat(org.id, agent.id), { invalidate: [historyKey, k(org.id, 'conversations')], success: 'Chat history cleared' });
  // A reply that is still being worked on (sent from another tab, or before you navigated away and back).
  // The daemon stores the message before the agent replies, so the history shows it while the reply is still
  // being written; from then on the optimistic copy would be a duplicate.
  const echoed = !!pending && messages.length > 0 && messages.at(-1)!.id !== pending.after;
  const shown = echoed ? null : pending;
  const lastTurn = [...messages].reverse().find((m) => m.kind === 'message');
  const awaiting = !shown && !!lastTurn && lastTurn.role === 'user';
  useEffect(() => {
    const el = log.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, pending, send.busy]);
  // Live steps grow the last turn: stay pinned to the bottom unless the owner scrolled up to read.
  useEffect(() => {
    const el = log.current;
    if (!el) return;
    const obs = new MutationObserver(() => {
      if (el.scrollHeight - el.scrollTop - el.clientHeight < 160) el.scrollTop = el.scrollHeight;
    });
    obs.observe(el, { childList: true, subtree: true, characterData: true });
    return () => obs.disconnect();
  }, []);
  const hasFiles = uploads.ready().length > 0;
  const canSend = (draft.trim().length > 0 || hasFiles) && !uploads.busy && !send.busy && agent.status === 'active';
  const isCommand = !!parseCommand(draft, commands);
  const submit = () => {
    const cmd = parseCommand(draft, commands);
    if (cmd) return runCommand(cmd.command, cmd.arg);
    if (canSend) void send.run(draft.trim(), false);
  };
  const toTask = () => {
    const text = draft.trim();
    setAssign({ title: text.split('\n')[0]!.slice(0, 120), body: text });
  };
  const answer = (m: ChatMessageDto) => {
    setReplyChoice(m.id);
    input.current?.focus();
  };

  const readAloudToggle = voice.ready ? (
    <label className="check-inline" title="Speak every reply in this agent's voice">
      <input type="checkbox" checked={readAloud} onChange={(e) => { setReadAloud(e.target.checked); writeAutoplay(e.target.checked); if (e.target.checked) speaker.unlock(); else speaker.stop(); }} />
      Read replies aloud
    </label>
  ) : null;
  const clearButton = messages.length ? <ConfirmButton icon="remove" small variant="quiet" label="Clear conversation" title="Clear chat history" confirmLabel="Clear"
    message={`Deletes this conversation with ${agent.name}. The runs and tasks behind it stay.`} onConfirm={() => clear.run()} /> : null;
  const sendLabel = isCommand ? 'Run' : replyLink ? 'Answer' : 'Send';
  // Phones swap the mic for the send button once there is something to send, as messaging apps do.
  const showSend = !voice.ready || !!draft.trim() || hasFiles || send.busy;

  return (
    <div className={`chat${phone ? ' chat-phone' : ''}`}>
      {phone ? (
        <MoreMenu label="Conversation options">
          {readAloudToggle}
          <button type="button" className="btn btn-quiet btn-sm" disabled={!draft.trim()} onClick={toTask}><Icon name="task" size={14} />File my message as a task</button>
          {clearButton}
        </MoreMenu>
      ) : (
        <div className="chat-tools">{readAloudToggle}{clearButton && <ConfirmButton icon="remove" small variant="quiet" label="Clear" title="Clear chat history" confirmLabel="Clear"
          message={`Deletes this conversation with ${agent.name}. The runs and tasks behind it stay.`} onConfirm={() => clear.run()} />}</div>
      )}
      <ol className="chat-log" aria-live="polite" ref={log}>
        {history.loading ? <li className="chat-empty muted">Loading the conversation…</li> : null}
        {!history.loading && messages.length === 0 && !pending ? (
          <li className="chat-empty muted">
            <p>Talk to {agent.name} the way you would a colleague: give direction, think out loud, or ask how things are going. {agent.name} puts work on the board when the conversation calls for it, tells you here when it is done, and asks here when it needs you.</p>
            <div className="chat-starters" role="group" aria-label="Conversation starters">
              {STARTERS.map((q) => <button key={q} type="button" onClick={() => { setDraft(q); input.current?.focus(); }}>{q}</button>)}
            </div>
          </li>
        ) : null}
        {messages.map((m) => {
          const label = KIND_LABEL[m.kind];
          const ask = openAsk(m);
          const files = m.role === 'user' ? chatFiles(m) : [];
          const runFiles = m.runId && m.role === 'agent' && m.kind === 'message' ? filesByRun.get(m.runId) ?? [] : [];
          return (
            <li key={m.id} className={`chat-turn ${m.role === 'user' ? 'chat-you' : 'chat-agent'} chat-kind-${m.kind}${m.error ? ' chat-failed' : ''}${ask ? ' chat-open' : ''}`}>
              <span className="chat-meta">
                <span className={`avatar avatar-${m.role === 'user' ? 'human' : 'agent'}`}><Icon name={m.role === 'user' ? 'user' : 'agent'} size={13} /></span>
                <strong>{m.role === 'user' ? 'You' : agent.name}</strong>
                {label ? <span className={`chat-kind-label${ask ? ' is-open' : ''}`}>{m.kind === 'ask' && !ask ? 'Answered' : label}</span> : null}
                <span className="muted" title={dateTime(m.createdAt)}>{ago(m.createdAt)}</span>
              </span>
              {m.error ? <p className="muted">No reply: {m.error}</p> : m.kind === 'work' ? null : m.body ? <Markdown text={m.body} /> : <p className="muted">(empty reply)</p>}
              {m.links.length && (m.kind !== 'message' || m.role === 'agent') ? <div className="chat-refs">{m.links.map((l) => <WorkLink key={l.id} link={l} />)}</div> : null}
              {files.length ? <ArtifactChips label="Attached files" files={files} onOpen={(file) => setViewing({ file, list: files })} /> : null}
              {runFiles.length ? <ArtifactChips label="Files from this reply" files={runFiles} onOpen={(file) => setViewing({ file, list: runFiles })} /> : null}
              <span className="chat-links">
                {ask ? <Button small icon="reply" variant={replyTo === m.id ? 'primary' : 'default'} onClick={() => answer(m)}>Answer</Button> : null}
                {voice.ready && m.role === 'agent' && m.body.trim() ? <SpeakButton id={m.id} text={m.body} agentId={agent.id} /> : null}
                {m.runId && m.kind === 'message' ? <Link className="chat-run" to={`${base}/runs/${m.runId}`}><Icon name="log" size={12} />Transcript</Link> : null}
              </span>
              {m.runId && m.kind === 'message' && m.role === 'agent' && !m.error ? <RunSteps runId={m.runId} /> : null}
            </li>
          );
        })}
        {shown ? <li className="chat-turn chat-you"><span className="chat-meta"><strong>You</strong><span className="muted">now</span></span><Markdown text={shown.text} />{shown.files.length ? <p className="muted"><Icon name="attachment" size={12} /> {shown.files.join(', ')}</p> : null}</li> : null}
        {shown || awaiting ? <LiveTurn agent={agent} /> : null}
      </ol>
      <ErrorNote error={history.error ?? send.error} />
      {agent.status !== 'active' ? <p className="note note-warn">{agent.name} is {agent.status} and cannot reply.</p> : null}
      <form className={`comment-box file-drop${drop.over ? ' is-over' : ''}`} {...drop.props} onSubmit={(e) => { e.preventDefault(); submit(); }}>
        {replyLink ? (
          <div className="chat-replying">
            <Icon name="reply" size={13} />
            <span className="grow truncate">Answering <strong>#{replyLink.number} {replyLink.title}</strong>{phone ? null : `: your reply goes on the task and ${agent.name} picks it back up.`}</span>
            <button type="button" className="btn btn-quiet btn-sm" onClick={() => setReplyChoice(null)} aria-label="Send as an ordinary message instead" title="Send as an ordinary message instead">
              {phone ? <Icon name="close" size={14} /> : 'Not an answer'}
            </button>
          </div>
        ) : null}
        {phone ? (
          <>
            <PendingChips files={uploads.files} onRemove={uploads.remove} />
            <div className="chat-compose-row">
              <AttachButton onFiles={uploads.add} disabled={agent.status !== 'active'} />
              <ChatComposer compact inputRef={input} value={draft} onChange={setDraft} onSubmit={submit} commands={commands} agents={teammates}
                skills={caps.data?.skillNames ?? []} onRun={(c) => runCommand(c)} label={`Message ${agent.name}`}
                placeholder={replyLink ? `Answer ${agent.name}…` : `Message ${agent.name}`} />
              {showSend ? (
                <Button icon="send" type="submit" variant="primary" className="chat-send" busy={send.busy} disabled={!canSend && !isCommand} aria-label={sendLabel}>{sendLabel}</Button>
              ) : <MicButton disabled={uploads.busy || agent.status !== 'active'} onText={(text) => void send.run(text, true)} />}
            </div>
          </>
        ) : (
        <>
        <ChatComposer inputRef={input} value={draft} onChange={setDraft} onSubmit={submit} commands={commands} agents={teammates}
          skills={caps.data?.skillNames ?? []} onRun={(c) => runCommand(c)} label={`Message ${agent.name}`}
          placeholder={replyLink ? `Your answer for ${agent.name}…` : `Message ${agent.name}: direction, an idea, a question`} />
        <PendingChips files={uploads.files} onRemove={uploads.remove} />
        <div className="spread">
          <span className="row row-tight">
            <AttachButton onFiles={uploads.add} disabled={agent.status !== 'active'} />
            <span className="muted chat-cost">Each message starts a run and counts against the budget.</span>
          </span>
          <span className="row">
            {voice.ready ? <MicButton disabled={send.busy || uploads.busy || agent.status !== 'active'} onText={(text) => void send.run(text, true)} /> : null}
            <Button icon="task" variant="quiet" disabled={!draft.trim()} onClick={toTask} title="File your message as a task yourself instead of letting the agent decide">File as task</Button>
            <Button icon="send" type="submit" variant="primary" busy={send.busy} disabled={!canSend && !isCommand} title={uploads.busy ? 'Waiting for uploads to finish' : undefined}>{sendLabel}</Button>
          </span>
        </div>
        </>
        )}
        {drop.over ? <div className="file-drop-hint" aria-hidden="true"><Icon name="upload" size={18} />Drop to attach to your message</div> : null}
      </form>
      <ArtifactViewer file={viewing?.file ?? null} files={viewing?.list} onOpen={(f) => setViewing((v) => (v ? { ...v, file: f } : v))} onClose={() => setViewing(null)} />
      <IssueForm key={assign ? 'open' : 'closed'} open={!!assign} onClose={() => setAssign(null)}
        defaults={{ assigneeAgentId: agent.id, status: 'todo', title: assign?.title ?? '', body: assign?.body ?? '' }}
        onCreated={() => { if (assign?.body && assign.body === draft.trim()) setDraft(''); }} />
    </div>
  );
}
