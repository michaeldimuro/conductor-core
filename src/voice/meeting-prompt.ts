import type { Agent, Issue, Organization } from '../contracts/rows.js';
import { truncate } from '../shared/util.js';

/** What the live model sees about one participant. */
export interface Participant {
  agent: Agent;
  memory: string;
  openIssues: Issue[];
}

export interface TranscriptLine {
  speaker: string;
  text: string;
}

export interface LivePlan {
  replies: Array<{ agentId: string; text: string }>;
  handoffs: Array<{ agentId: string; request: string }>;
  actions: Array<{ agentId: string; title: string; detail: string }>;
}

const TRANSCRIPT_TURNS = 40;
const MAX_REPLY_CHARS = 900;

export function liveSystemPrompt(org: Organization): string {
  return [
    `You voice the AI agents of "${org.name}" in a live voice meeting with the owner, who is their boss.`,
    org.mission ? `The organization's mission: ${truncate(org.mission, 600)}` : '',
    '',
    'Rules:',
    '- Speak as the agent(s) the owner is addressing, in first person, in that agent\'s voice and role.',
    '- This is spoken aloud: one to three short, natural sentences. No markdown, lists, headings, emoji, URLs or code.',
    '- Usually exactly one agent answers. If the owner speaks to everyone, each agent may answer in one sentence. Another agent may chime in only when it really adds something.',
    '- If nobody is named, the agent whose role fits the question best answers; in a one-agent meeting, that agent always answers.',
    '- Only state facts found in the context below. Never invent numbers, results or progress.',
    '- If answering needs real work (checking data, looking something up, using tools, drafting something now), say briefly that you will check and add a handoff with a self-contained request. The real agent will run it and report back in the meeting.',
    '- When an agent commits to a task for later, add an action item with a short imperative title.',
    '',
    'Respond with JSON only:',
    '{"replies":[{"agent":"<slug>","text":"<spoken words>"}],"handoffs":[{"agent":"<slug>","request":"<what to do or find out>"}],"actions":[{"agent":"<slug>","title":"<task title>","detail":"<what done looks like>"}]}',
    'Use [] for handoffs and actions when there are none.',
  ].filter((l) => l !== '').join('\n');
}

function describe(p: Participant): string {
  const a = p.agent;
  const issues = p.openIssues.slice(0, 8).map((i) => `  - #${i.number} ${truncate(i.title, 120)} [${i.status}]`).join('\n');
  return [
    `### ${a.name} (slug: ${a.slug})`,
    `Role: ${a.role}`,
    a.goal ? `Goal: ${truncate(a.goal, 400)}` : '',
    a.backstory ? `Backstory: ${truncate(a.backstory, 600)}` : '',
    p.memory.trim() ? `What ${a.name} knows (memory):\n${truncate(p.memory.trim(), 1_500)}` : '',
    issues ? `Open work:\n${issues}` : 'Open work: none assigned.',
  ].filter(Boolean).join('\n');
}

export function livePrompt(participants: Participant[], transcript: TranscriptLine[], ownerText: string): string {
  const lines = transcript.slice(-TRANSCRIPT_TURNS).map((t) => `${t.speaker}: ${truncate(t.text, 600)}`);
  return [
    '## Participants',
    ...participants.map(describe),
    '',
    '## Meeting so far',
    lines.length ? lines.join('\n') : '(the meeting just started)',
    '',
    '## The owner just said',
    ownerText,
  ].join('\n');
}

/** The prompt a real agent run gets when the live model hands a question off. */
export function handoffPrompt(meetingTitle: string, transcript: TranscriptLine[], request: string): string {
  const recent = transcript.slice(-12).map((t) => `${t.speaker}: ${truncate(t.text, 400)}`).join('\n');
  return [
    `You are in a live voice meeting with the owner ("${meetingTitle}"). Recent conversation:`,
    '',
    recent,
    '',
    `You said you would follow up on this: ${request}`,
    '',
    'Do the work now with your tools. Then reply with what you found or did, as you would say it out loud in the meeting:',
    'two to five plain sentences, no markdown, no lists. Put long material in a file or an issue and mention it briefly.',
    'Start directly with the substance: no name prefix, no "Short answer" or similar preamble.',
  ].join('\n');
}

export function summaryPrompt(title: string, names: string[], transcript: TranscriptLine[]): string {
  return [
    `Summarize the meeting "${title}" between the owner and ${names.join(', ')}.`,
    'Write Markdown: a two-sentence overview, then "Decisions" and "Open questions" sections as bullet lists (omit an empty section).',
    'Be factual and brief. Do not list action items; they are tracked separately.',
    '',
    transcript.map((t) => `${t.speaker}: ${truncate(t.text, 800)}`).join('\n'),
  ].join('\n');
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** Map the model's JSON onto known participants; anything unrecognized is dropped. */
export function parseLivePlan(json: unknown, participants: Agent[]): LivePlan {
  const plan: LivePlan = { replies: [], handoffs: [], actions: [] };
  if (typeof json !== 'object' || json === null) return plan;
  const o = json as Record<string, unknown>;
  const find = (ref: unknown): Agent | undefined => {
    const r = str(ref).toLowerCase();
    if (!r) return undefined;
    return participants.find((a) => a.slug.toLowerCase() === r || a.id.toLowerCase() === r || a.name.toLowerCase() === r)
      ?? participants.find((a) => a.name.toLowerCase().split(/\s+/)[0] === r.split(/\s+/)[0]);
  };
  const list = (k: string): Array<Record<string, unknown>> => (Array.isArray(o[k]) ? (o[k] as unknown[]).filter((x): x is Record<string, unknown> => typeof x === 'object' && x !== null) : []);
  for (const r of list('replies')) {
    const a = find(r.agent);
    const text = str(r.text);
    if (a && text) plan.replies.push({ agentId: a.id, text: truncate(text, MAX_REPLY_CHARS) });
  }
  for (const h of list('handoffs')) {
    const a = find(h.agent);
    const request = str(h.request);
    if (a && request) plan.handoffs.push({ agentId: a.id, request: truncate(request, 2_000) });
  }
  for (const x of list('actions')) {
    const a = find(x.agent);
    const title = str(x.title);
    if (a && title) plan.actions.push({ agentId: a.id, title: truncate(title, 200), detail: truncate(str(x.detail), 2_000) });
  }
  return plan;
}

/** Who the owner named: agents whose full name, first name or slug appears as a word. */
export function addressed(text: string, participants: Agent[]): Agent[] {
  const t = ` ${text.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, ' ')} `;
  return participants.filter((a) => [a.name, a.name.split(/\s+/)[0] ?? '', a.slug].some((n) => n.length > 1 && t.includes(` ${n.toLowerCase()} `)));
}
