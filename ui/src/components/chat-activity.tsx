import { useEffect, useState } from 'react';
import { Icon, type IconName } from './icons.js';
import { AgentSplat } from './splat.js';
import { Markdown } from './markdown.js';
import { api } from '../lib/api.js';
import type { Agent } from '../lib/api.js';
import { live } from '../lib/live.js';
import { useOrg } from '../lib/org.js';
import { toRows, useTranscript, type Row } from '../lib/transcript.js';

const clip = (s: unknown, n = 80): string => {
  const t = typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '';
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const field = (input: unknown, ...keys: string[]): string => {
  const o = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  for (const key of keys) if (typeof o[key] === 'string' && o[key]) return o[key] as string;
  return '';
};
const baseName = (p: string) => p.split('/').filter(Boolean).at(-1) ?? p;

/** A tool call in words: what the agent is doing, not which function it called. */
/** Plumbing the runtime does on the agent's behalf: not worth a line in the conversation. */
const QUIET = new Set(['ToolSearch', 'tool_search']);

/** `mcp__conductor__conductor-tasks__inbox` → tool `inbox` from source `conductor-tasks`. */
function splitName(name: string): { tool: string; source: string | null } {
  const parts = name.split('__').filter((p) => p && p !== 'mcp');
  return { tool: parts.at(-1) ?? name, source: parts.length > 1 ? parts.at(-2)! : null };
}

export function describeStep(name: string, input: unknown): { icon: IconName; label: string } {
  const { tool, source } = splitName(name);
  if (/skill/i.test(name)) {
    const skill = field(input, 'skill', 'name', 'command');
    return { icon: 'skills', label: skill ? `Using the ${skill} skill` : 'Looking through skills' };
  }
  switch (tool) {
    case 'create_issue': return { icon: 'task', label: `Filing a task: ${clip(field(input, 'title'))}` };
    case 'delegate': return { icon: 'agents', label: `Delegating: ${clip(field(input, 'title'))}` };
    case 'hand_off': return { icon: 'agents', label: 'Handing work to a teammate' };
    case 'create_goal': return { icon: 'goals', label: `Setting a goal: ${clip(field(input, 'title'))}` };
    case 'update_goal': return { icon: 'goals', label: 'Updating a goal' };
    case 'report_progress': return { icon: 'check', label: 'Reporting progress on a task' };
    case 'list_issues': case 'get_issue': case 'search_issues': return { icon: 'issues', label: 'Checking the board' };
    case 'inbox': return { icon: 'notify', label: 'Checking its inbox' };
    case 'list_goals': case 'get_goal': return { icon: 'goals', label: 'Reviewing goals' };
    case 'list_agents': case 'org_chart': return { icon: 'agents', label: 'Looking at the team' };
    case 'update_issue': return { icon: 'issues', label: 'Updating a task' };
    case 'add_comment': case 'comment': return { icon: 'chat', label: 'Commenting on a task' };
    case 'TodoWrite': return { icon: 'tasks', label: 'Planning its steps' };
    case 'save_artifact': return { icon: 'attachment', label: `Saving ${baseName(field(input, 'path', 'name')) || 'a file'}` };
    case 'view_attachment': return { icon: 'view', label: `Looking at ${baseName(field(input, 'path')) || 'an attachment'}` };
    case 'schedule_run': return { icon: 'calendar', label: 'Scheduling a follow-up' };
    case 'request_approval': return { icon: 'approvals', label: 'Asking for approval' };
    case 'memory_search': case 'session_search': return { icon: 'memory', label: `Recalling ${clip(field(input, 'query'), 60) || 'past work'}` };
    case 'memory_write': case 'memory_link': return { icon: 'memory', label: 'Remembering something' };
    case 'navigate': return { icon: 'browser', label: `Opening ${clip(field(input, 'url'), 60)}` };
    case 'Bash': case 'bash': case 'shell': return { icon: 'tool', label: `Running ${clip(field(input, 'command', 'cmd'), 60)}` };
    case 'Read': case 'read_file': return { icon: 'docs', label: `Reading ${baseName(field(input, 'file_path', 'path'))}` };
    case 'Edit': case 'Write': case 'MultiEdit': case 'write_file': return { icon: 'edit', label: `Editing ${baseName(field(input, 'file_path', 'path'))}` };
    case 'Grep': case 'Glob': return { icon: 'search', label: `Searching files for ${clip(field(input, 'pattern'), 50)}` };
    case 'WebSearch': case 'web_search': return { icon: 'search', label: `Searching the web for ${clip(field(input, 'query'), 60)}` };
    case 'WebFetch': case 'web_fetch': return { icon: 'browser', label: `Reading ${clip(field(input, 'url'), 60)}` };
    default: {
      const words = tool.replace(/[_-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
      if (source === 'conductor-browser') return { icon: 'browser', label: `Using the browser (${words})` };
      // A connector says where the work happens (Gmail, Calendar…); Conductor's own tools need no source.
      const from = source && !source.startsWith('conductor') ? ` in ${source.replace(/[_-]+/g, ' ')}` : '';
      return { icon: source && !source.startsWith('conductor') ? 'connectors' : 'tool', label: `${words.charAt(0).toUpperCase()}${words.slice(1)}${from}` };
    }
  }
}

/** The steps of a run, in words. `live` also shows what the agent has written so far. */
function Steps({ rows, live: isLive }: { rows: Row[]; live: boolean }) {
  const steps = rows.filter((r) => (r.kind === 'tool'
    ? !QUIET.has(splitName(r.name).tool)
    : (r.event.type === 'thinking' || (isLive && r.event.type === 'text')) && !!r.event.text.trim()));
  if (!steps.length) return null;
  return (
    <ol className="chat-steps">
      {steps.map((r, i) => {
        if (r.kind === 'tool') {
          const d = describeStep(r.name, r.input);
          const state = !r.result ? 'running' : r.result.isError ? 'failed' : 'done';
          return (
            <li key={r.seq} className={`chat-step is-${state}`}>
              <Icon name={state === 'running' ? 'spinner' : d.icon} size={13} className={state === 'running' ? 'spin' : undefined} />
              <span className="grow truncate" title={r.name}>{d.label}</span>
              {state === 'failed' ? <span className="chat-step-note">failed, trying another way</span> : null}
            </li>
          );
        }
        const e = r.event as { type: 'text' | 'thinking'; text: string };
        if (e.type === 'thinking') {
          return (
            <li key={r.seq} className="chat-step is-thinking">
              <details><summary><Icon name="spark" size={13} />Thought it through</summary><Markdown text={e.text} /></details>
            </li>
          );
        }
        // Text written mid-run: the last piece is where the reply is heading.
        return i === steps.length - 1 ? <li key={r.seq} className="chat-step-text"><Markdown text={e.text} /></li> : null;
      })}
    </ol>
  );
}

/**
 * The reply being written, live: every tool call, skill and thought as it
 * happens, then the text so far. Follows the agent's chat run as soon as it starts.
 */
export function LiveTurn({ agent }: { agent: Agent }) {
  const { org } = useOrg();
  const [runId, setRunId] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    const off = live.on((msg) => {
      if (msg.name !== 'run.started') return;
      const p = msg.payload as { agentId: string; runId: string; trigger?: string };
      if (p.agentId === agent.id && p.trigger === 'chat') setRunId(p.runId);
    });
    // Opened mid-reply (another tab, or after navigating back): find the chat run already going.
    void api.listRuns(org.id, { agentId: agent.id, status: 'running', limit: 10 }).then((runs) => {
      const r = runs.find((x) => x.trigger === 'chat');
      if (alive && r) setRunId((cur) => cur ?? r.id);
    }).catch(() => {});
    return () => {
      alive = false;
      off();
    };
  }, [org.id, agent.id]);
  return (
    <li className="chat-turn chat-agent chat-live" aria-busy="true">
      <span className="chat-meta"><AgentSplat agent={agent} working className="splat-xs" /><strong>{agent.name}</strong><span className="muted">working…</span></span>
      {runId ? <LiveSteps orgId={org.id} runId={runId} /> : <div className="muted chat-working"><Icon name="spinner" size={14} className="spin" />Thinking…</div>}
    </li>
  );
}

function LiveSteps({ orgId, runId }: { orgId: string; runId: string }) {
  const t = useTranscript(orgId, runId, true);
  const rows = toRows(t.entries);
  const busy = !rows.some((r) => r.kind === 'tool' && !r.result);
  return (
    <>
      <Steps rows={rows} live />
      {busy ? <div className="muted chat-working"><Icon name="spinner" size={14} className="spin" />Thinking…</div> : null}
    </>
  );
}

/** Under a finished reply: what the agent did to get there, loaded when opened. */
export function RunSteps({ runId }: { runId: string }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="chat-did" onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary><Icon name="steps" size={12} />What I did</summary>
      {open ? <DidSteps runId={runId} /> : null}
    </details>
  );
}

function DidSteps({ runId }: { runId: string }) {
  const { org } = useOrg();
  const t = useTranscript(org.id, runId, false);
  const rows = toRows(t.entries);
  if (!t.loaded) return <p className="muted">Loading…</p>;
  return rows.some((r) => (r.kind === 'tool' && !QUIET.has(splitName(r.name).tool)) || (r.kind === 'event' && r.event.type === 'thinking')) ? <Steps rows={rows} live={false} /> : <p className="muted">Answered directly, without tools.</p>;
}
