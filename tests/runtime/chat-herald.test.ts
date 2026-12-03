import { afterEach, describe, expect, it } from 'vitest';
import { OWNER } from '../../src/contracts/types.js';
import { mentionedAgents } from '../../src/runtime/index.js';
import { createHarness, type Harness } from './harness.js';

const blockOnOwner = (h: Harness, issueId: string, ask: string) =>
  h.work.updateIssue(h.acme.id, issueId, { status: 'blocked', blockedReason: `needs_owner: ${ask}\n\nThe staging key expired.` }, { kind: 'agent', id: h.ada.id });

describe('agents speak up in the conversation', () => {
  let h: Harness;
  afterEach(() => h.dispose());

  it('a task blocked on the owner becomes a question in the chat with its assignee, once', async () => {
    h = await createHarness();
    const issue = h.work.createIssue(h.acme.id, { title: 'Ship the billing page', assigneeAgentId: h.ada.id }, OWNER);
    blockOnOwner(h, issue.id, 'Paste a fresh Stripe test key in Connectors');
    // Unrelated edits to the still-blocked task do not repeat the question.
    h.work.updateIssue(h.acme.id, issue.id, { priority: 1 }, OWNER);

    const log = h.runtime.chatHistory(h.acme.id, h.ada.id);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ role: 'agent', kind: 'ask', refs: [{ kind: 'issue', id: issue.id }], readAt: null });
    expect(log[0]!.body).toContain(`#${issue.number} Ship the billing page: Paste a fresh Stripe test key in Connectors`);
    expect(log[0]!.body).toContain('The staging key expired.');

    const [summary] = h.runtime.conversations(h.acme.id);
    expect(summary).toMatchObject({ agentId: h.ada.id, unread: 1, asks: 1 });
    expect(h.runtime.markChatRead(h.acme.id, h.ada.id)).toBe(1);
    // Read is not answered: the question still waits on the owner.
    expect(h.runtime.conversations(h.acme.id)[0]).toMatchObject({ unread: 0, asks: 1 });

    // Waits that are not the owner's stay off the chat.
    const other = h.work.createIssue(h.acme.id, { title: 'Wait on legal', assigneeAgentId: h.ada.id }, OWNER);
    h.work.updateIssue(h.acme.id, other.id, { status: 'blocked', blockedReason: 'waiting_external: legal review' }, OWNER);
    expect(h.runtime.chatHistory(h.acme.id, h.ada.id)).toHaveLength(1);
  });

  it('answering the question in the chat answers the task and reopens it', async () => {
    h = await createHarness();
    h.script = () => ({ finalText: 'Thanks, picking it back up.' });
    const issue = h.work.createIssue(h.acme.id, { title: 'Ship the billing page', assigneeAgentId: h.ada.id }, OWNER);
    blockOnOwner(h, issue.id, 'Paste a fresh Stripe test key in Connectors');
    const ask = h.runtime.chatHistory(h.acme.id, h.ada.id)[0]!;

    const res = await h.runtime.chat(h.acme.id, h.ada.id, 'Done, the new key is in.', { history: true, replyTo: ask.id });
    expect(res.reply).toBe('Thanks, picking it back up.');
    const after = h.work.getIssue(h.acme.id, issue.id);
    expect(after.status).toBe('todo');
    expect(after.blockedReason).toBeNull();
    expect(h.runtime.conversations(h.acme.id).find((c) => c.agentId === h.ada.id)?.asks).toBe(0);
    expect(h.work.listComments(h.acme.id, issue.id).map((c) => [c.authorKind, c.body])).toContainEqual(['human', 'Done, the new key is in.']);
    const prompt = h.calls.find((c) => c.runId === res.runId)!.prompt;
    expect(prompt).toContain(`answering your question on #${issue.number}`);

    // A reply to a message of another conversation is refused.
    await expect(h.runtime.chat(h.acme.id, h.lead.id, 'hi', { history: true, replyTo: ask.id })).rejects.toThrow(/not found/);
  });

  it('lists the work a chat turn captured and reports back when it is done', async () => {
    h = await createHarness();
    let filed = '';
    h.script = (ctx, _emit, hh) => {
      if (ctx.agentId !== hh.lead.id || filed) return { finalText: 'ok' };
      filed = hh.work.createIssue(hh.acme.id, { title: 'Draft the launch email', assigneeAgentId: hh.ada.id }, { kind: 'agent', id: ctx.agentId, runId: ctx.runId }).id;
      return { finalText: 'I\'ve asked Ada to draft it.' };
    };
    await h.runtime.chat(h.acme.id, h.lead.id, 'We should email customers about the launch.', { history: true });
    const prompt = h.calls.at(-1)!.prompt;
    expect(prompt).toContain('capture it yourself');

    let log = h.runtime.chatHistory(h.acme.id, h.lead.id);
    expect(log.map((m) => m.kind)).toEqual(['message', 'message', 'work']);
    expect(log[2]!.body).toContain(`Draft the launch email → ${h.ada.name}`);
    expect(log[2]!.refs).toEqual([{ kind: 'issue', id: filed }]);

    // The next turn knows what is open between them.
    await h.runtime.chat(h.acme.id, h.lead.id, 'How is it going?', { history: true });
    expect(h.calls.at(-1)!.prompt).toContain('Open between you and the owner:');
    expect(h.calls.at(-1)!.prompt).toContain('Draft the launch email');

    h.work.addComment(h.acme.id, filed, { body: 'Draft is in the artifacts folder.' }, { kind: 'agent', id: h.ada.id });
    h.work.updateIssue(h.acme.id, filed, { status: 'done' }, { kind: 'agent', id: h.ada.id });
    log = h.runtime.chatHistory(h.acme.id, h.lead.id);
    const update = log.at(-1)!;
    expect(update.kind).toBe('update');
    expect(update.body).toContain(`${h.ada.name} says #`);
    expect(update.body).toContain('is done');
    expect(update.body).toContain('Draft is in the artifacts folder.');
  });

  it('an @mention brings another agent in, and slash-command notes follow their task', async () => {
    h = await createHarness();
    h.script = () => ({ finalText: 'ok' });
    await h.runtime.chat(h.acme.id, h.lead.id, `@${h.ada.slug} should take the landing page`, { history: true });
    expect(h.calls.at(-1)!.prompt).toContain(`The owner mentioned @${h.ada.slug} (${h.ada.name}`);
    await h.runtime.chat(h.acme.id, h.lead.id, 'email me at owner@example.com', { history: true });
    expect(h.calls.at(-1)!.prompt).not.toContain('The owner mentioned');

    const issue = h.work.createIssue(h.acme.id, { title: 'Landing page', assigneeAgentId: h.ada.id }, OWNER);
    const note = h.runtime.noteChat(h.acme.id, h.lead.id, { body: 'Filed a task', refs: [{ kind: 'issue', id: issue.id }] });
    expect(note).toMatchObject({ role: 'user', kind: 'work' });
    h.work.updateIssue(h.acme.id, issue.id, { status: 'in_progress' }, OWNER);
    h.work.updateIssue(h.acme.id, issue.id, { status: 'done' }, OWNER);
    expect(h.runtime.chatHistory(h.acme.id, h.lead.id).at(-1)).toMatchObject({ kind: 'update' });
  });
});

describe('mentions', () => {
  const agents = [{ slug: 'sam', name: 'Sam' }, { slug: 'riley-k', name: 'Riley Kim' }];
  it('finds slugs and names, not email addresses', () => {
    expect(mentionedAgents('@sam and @riley-k, please', agents).map((a) => a.slug)).toEqual(['sam', 'riley-k']);
    expect(mentionedAgents('ask @RileyKim.', agents).map((a) => a.slug)).toEqual(['riley-k']);
    expect(mentionedAgents('mail sam@example.com', agents)).toEqual([]);
  });
});
