import { and, desc, eq, isNull, lt, ne, sql } from 'drizzle-orm';
import type { Kernel } from '../contracts/kernel.js';
import type { ChatMessage } from '../contracts/rows.js';
import { chatMessages } from '../db/schema/index.js';
import { newId } from '../shared/ids.js';
import { truncate } from '../shared/util.js';
import { fmtFile } from './prompt.js';

type Attachment = ChatMessage['attachments'][number];
export type ChatKind = ChatMessage['kind'];
export type ChatRef = ChatMessage['refs'][number];

const VIEW_FILES =
  'The operator attached files to this message. They are part of the request: look at each one with `conductor-tasks__view_attachment` (pass its path; images are shown to you) before you reply.';

/**
 * How an agent carries itself in the direct conversation. The chat is the owner's
 * main way of working with the team: it should read like talking to a capable
 * colleague, while the task board keeps the record in the background.
 */
export const CHAT_STANCE = [
  'This is your direct conversation with the owner: their main way of working with you. Talk like a capable colleague, not a ticket system.',
  '- Be conversational and brief. Lead with the answer or what you did; skip boilerplate, headings and status-report formatting unless asked.',
  '- When the owner describes work, an outcome or an idea worth pursuing, capture it yourself: file it with `conductor-tasks__create_issue` (or `delegate` to a report, or `create_goal` for an outcome with a measure), then say in one line what you captured (e.g. "I\'ve opened #42 for that and will start on it"). Do not ask them to fill in a task form, and do not file tasks for small things you can just do now in this reply.',
  '- When their direction is ambiguous in a way that changes the result, ask one short clarifying question instead of guessing. When it is not, pick a sensible default and say which.',
  '- Brainstorming is welcome: think out loud with them, offer options with a recommendation, and only file work once they lean one way.',
  '- Speak up. If you see a risk, a conflict with other work, a cheaper path or a better idea, say so plainly. If you are blocked on something only the owner can do, say exactly what you need.',
].join('\n');

/** A message's text followed by the files attached to it, as the agent sees them. */
const withFiles = (body: string, files: Attachment[]): string =>
  files.length ? `${body}${files.map((a) => `\n  - attachment: ${fmtFile(a.name, a.path)}`).join('')}` : body;

/** How many earlier messages are replayed into the next chat turn, and how much of each. */
const CONTEXT_MESSAGES = 16;
const CONTEXT_CHARS_PER_MESSAGE = 2_000;

/** One conversation, as the conversation list shows it. */
export interface ChatSummary {
  agentId: string;
  last: ChatMessage | null;
  unread: number;
  /** Questions still waiting on the owner (filled in by the herald, which can see the tasks). */
  asks: number;
}

/** The durable operator ↔ agent conversation. */
export class ChatHistory {
  constructor(private readonly k: Kernel) {}

  append(
    orgId: string, agentId: string,
    m: {
      id?: string; role: 'user' | 'agent'; body: string; runId?: string | null; error?: string | null; attachments?: Attachment[];
      kind?: ChatKind; refs?: ChatRef[];
    },
  ): ChatMessage {
    const now = this.k.clock.now();
    const row: ChatMessage = {
      id: m.id ?? newId('chatMessage'), orgId, agentId, role: m.role, body: m.body, runId: m.runId ?? null, error: m.error ?? null,
      attachments: m.attachments ?? [], kind: m.kind ?? 'message', refs: m.refs ?? [],
      // The owner wrote it, so they have seen it.
      readAt: m.role === 'user' ? now : null,
      createdAt: now,
    };
    this.k.db.insert(chatMessages).values(row).run();
    return row;
  }

  /** Newest `limit` messages (optionally before a timestamp), returned oldest first. */
  list(orgId: string, agentId: string, opts: { limit?: number; before?: number } = {}): ChatMessage[] {
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
    const where = [eq(chatMessages.orgId, orgId), eq(chatMessages.agentId, agentId)];
    if (opts.before != null) where.push(lt(chatMessages.createdAt, opts.before));
    return this.k.db.select().from(chatMessages).where(and(...where)).orderBy(desc(chatMessages.createdAt), desc(chatMessages.id)).limit(limit).all().reverse();
  }

  /** Every message of the conversation that carries files. */
  withAttachments(orgId: string, agentId: string): ChatMessage[] {
    return this.k.db.select().from(chatMessages)
      .where(and(eq(chatMessages.orgId, orgId), eq(chatMessages.agentId, agentId), ne(chatMessages.attachments, [])))
      .all();
  }

  get(orgId: string, id: string): ChatMessage | null {
    return this.k.db.select().from(chatMessages).where(and(eq(chatMessages.orgId, orgId), eq(chatMessages.id, id))).get() ?? null;
  }

  clear(orgId: string, agentId: string): void {
    this.k.db.delete(chatMessages).where(and(eq(chatMessages.orgId, orgId), eq(chatMessages.agentId, agentId))).run();
  }

  /** The owner has seen the conversation: its agent messages are read. Returns how many changed. */
  markRead(orgId: string, agentId: string): number {
    return this.k.db.update(chatMessages).set({ readAt: this.k.clock.now() })
      .where(and(eq(chatMessages.orgId, orgId), eq(chatMessages.agentId, agentId), isNull(chatMessages.readAt)))
      .run().changes;
  }

  /** Every conversation of the org that has messages: the last one, and what the owner has not seen. */
  summaries(orgId: string): ChatSummary[] {
    const counts = this.k.db
      .select({
        agentId: chatMessages.agentId,
        unread: sql<number>`sum(case when ${chatMessages.readAt} is null then 1 else 0 end)`,
        lastAt: sql<number>`max(${chatMessages.createdAt})`,
      })
      .from(chatMessages).where(eq(chatMessages.orgId, orgId)).groupBy(chatMessages.agentId).all();
    return counts.map((c) => ({
      agentId: c.agentId,
      unread: Number(c.unread ?? 0),
      asks: 0,
      last: this.k.db.select().from(chatMessages)
        .where(and(eq(chatMessages.orgId, orgId), eq(chatMessages.agentId, c.agentId)))
        .orderBy(desc(chatMessages.createdAt), desc(chatMessages.id)).limit(1).get() ?? null,
    }));
  }

  /** The org's newest messages of one kind, newest first. */
  ofKind(orgId: string, kind: ChatKind, limit = 500): ChatMessage[] {
    return this.k.db.select().from(chatMessages).where(and(eq(chatMessages.orgId, orgId), eq(chatMessages.kind, kind)))
      .orderBy(desc(chatMessages.createdAt), desc(chatMessages.id)).limit(limit).all();
  }

  /** Messages of the org that name the task or goal, newest first. */
  referencing(orgId: string, refId: string, kind?: ChatKind): ChatMessage[] {
    const where = [
      eq(chatMessages.orgId, orgId),
      sql`EXISTS (SELECT 1 FROM json_each(${chatMessages.refs}) WHERE json_extract(value, '$.id') = ${refId})`,
    ];
    if (kind) where.push(eq(chatMessages.kind, kind));
    return this.k.db.select().from(chatMessages).where(and(...where)).orderBy(desc(chatMessages.createdAt), desc(chatMessages.id)).all();
  }

  /**
   * The new message framed with the recent conversation, so the agent picks up
   * where it left off instead of starting from nothing every turn. `context`
   * is what is open between the two (asks waiting on the owner, tasks the
   * conversation started), so the agent can follow up without being asked.
   */
  prompt(prior: ChatMessage[], message: string, agentName: string, files: Attachment[] = [], context: string[] = []): string {
    const turns = prior.filter((m) => m.body.trim() || m.attachments.length).slice(-CONTEXT_MESSAGES);
    const latest = files.length ? `${withFiles(message, files)}\n\n${VIEW_FILES}` : message;
    const out = [CHAT_STANCE, ''];
    if (context.length) out.push('Open between you and the owner:', ...context.map((c) => `- ${c}`), '');
    if (turns.length) {
      // Earlier files stay listed so "the file I sent before" still resolves.
      const speaker = (m: ChatMessage) => (m.role === 'user' ? 'Operator' : m.kind === 'message' ? agentName : `${agentName} (${m.kind === 'ask' ? 'asked on its own' : 'posted on its own'})`);
      out.push(
        'The conversation so far (oldest first):',
        '',
        ...turns.map((m) => `${speaker(m)}: ${withFiles(truncate(m.body.trim(), CONTEXT_CHARS_PER_MESSAGE), m.attachments)}`),
        '',
        'Reply to the operator\'s new message below. Use the earlier turns as context; do not repeat them.',
        '',
      );
    }
    out.push(`Operator: ${latest}`);
    return out.join('\n');
  }
}
