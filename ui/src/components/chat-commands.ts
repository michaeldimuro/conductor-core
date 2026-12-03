import { useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../lib/api.js';
import type { Agent } from '../lib/api.js';
import { k, useOrg } from '../lib/org.js';
import { invalidate } from '../lib/query.js';
import { toast } from '../lib/toast.js';

/** Sections of the agent profile a command can open. */
export type ProfileTab = 'about' | 'instructions' | 'skills' | 'connectors' | 'memory' | 'runs' | 'scorecard';

export interface ChatCommand {
  name: string;
  /** Placeholder for the argument, when the command takes one. */
  args?: string;
  /** Whether the argument is required. */
  needsArgs?: boolean;
  hint: string;
  run: (arg: string) => Promise<void> | void;
}

export interface CommandHost {
  agent: Agent;
  /** Send a message in the conversation, as if typed. */
  say: (text: string) => void;
  openProfile: (tab: ProfileTab) => void;
}

/**
 * Slash commands in the agent chat: do something directly (file a task or a
 * goal, run, pause, meet), steer the conversation (use a skill, brainstorm,
 * ask for status), or open a part of the agent's profile without leaving it.
 */
export function useChatCommands({ agent, say, openProfile }: CommandHost): ChatCommand[] {
  const { org, base } = useOrg();
  const nav = useNavigate();
  return useMemo(() => {
    const note = async (body: string, ref: { kind: 'issue' | 'goal'; id: string }) => {
      await api.noteChat(org.id, agent.id, { body, refs: [ref] });
      invalidate(k(org.id, 'chat', agent.id), k(org.id, 'conversations'));
    };
    return [
      {
        name: 'task', args: 'what needs doing', needsArgs: true, hint: `File a task for ${agent.name}`,
        run: async (arg) => {
          const lines = arg.split('\n');
          const issue = await api.createIssue(org.id, { title: lines[0]!.slice(0, 300), body: lines.slice(1).join('\n').trim() || undefined, assigneeAgentId: agent.id, status: 'todo' });
          await note(`Filed #${issue.number} ${issue.title} for ${agent.name}.`, { kind: 'issue', id: issue.id });
        },
      },
      {
        name: 'goal', args: 'the outcome you want', needsArgs: true, hint: `Give ${agent.name} a goal to own`,
        run: async (arg) => {
          const goal = await api.createGoal(org.id, { title: arg.slice(0, 300), level: 'agent', ownerAgentId: agent.id });
          await note(`Set a goal for ${agent.name}: ${goal.title}.`, { kind: 'goal', id: goal.id });
        },
      },
      { name: 'skill', args: 'skill name, then what for', needsArgs: true, hint: 'Ask the agent to use one of its skills', run: (arg) => {
        const [skill, ...rest] = arg.split(/\s+/);
        say(`Use your "${skill}" skill${rest.length ? ` for this: ${rest.join(' ')}` : '.'}`);
      } },
      { name: 'status', hint: 'What it is on, what is next, what is blocked', run: () => say('Quick status, please: what are you working on, what is next, and is anything blocked or at risk?') },
      { name: 'brainstorm', args: 'topic', needsArgs: true, hint: 'Think it through together before filing anything', run: (arg) => say(`Let's brainstorm: ${arg}\n\nThink out loud with me: give me options and a recommendation, push back where you disagree, and don't file anything until we settle on a direction.`) },
      { name: 'plan', args: 'the outcome', needsArgs: true, hint: 'Propose a plan, then file it once you agree', run: (arg) => say(`I want this: ${arg}\n\nPropose a short plan (who does what, in what order, and how we will know it worked). Wait for my go-ahead before filing the tasks.`) },
      { name: 'run', args: 'instructions (optional)', hint: 'Wake the agent to work now, outside the chat', run: async (arg) => {
        const r = await api.runAgent(org.id, agent.id, arg ? { prompt: arg } : {});
        toast(r.skipped ? `${agent.name} cannot run: ${r.skipped.reason}` : `${agent.name} is starting a run`, r.skipped ? 'error' : 'ok');
      } },
      { name: 'meet', hint: `Start a voice meeting with ${agent.name}`, run: async () => {
        const m = await api.createMeeting(org.id, { agentIds: [agent.id] });
        nav(`${base}/meetings/${m.id}`);
      } },
      agent.status === 'paused'
        ? { name: 'resume', hint: `Let ${agent.name} run again`, run: async () => { await api.resumeAgent(org.id, agent.id); invalidate(k(org.id, 'agents')); toast(`${agent.name} resumed`, 'ok'); } }
        : { name: 'pause', args: 'reason (optional)', hint: `Stop ${agent.name} from starting runs`, run: async (arg) => { await api.pauseAgent(org.id, agent.id, arg || undefined); invalidate(k(org.id, 'agents')); toast(`${agent.name} paused`, 'ok'); } },
      { name: 'profile', hint: 'Settings, budget and how it runs', run: () => openProfile('about') },
      { name: 'instructions', hint: 'Edit its goal and standing instructions', run: () => openProfile('instructions') },
      { name: 'skills', hint: 'See and assign its skills', run: () => openProfile('skills') },
      { name: 'memory', hint: 'What it remembers', run: () => openProfile('memory') },
    ];
  }, [org.id, base, agent.id, agent.name, agent.status, say, openProfile, nav]);
}

/** `/name rest` → the command and its argument, or null when the text is not a command. */
export function parseCommand(text: string, commands: ChatCommand[]): { command: ChatCommand; arg: string } | null {
  const m = /^\/([a-z-]+)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!m) return null;
  const command = commands.find((c) => c.name === m[1]!.toLowerCase());
  return command ? { command, arg: (m[2] ?? '').trim() } : null;
}
