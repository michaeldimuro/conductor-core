import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrgService, WorkService } from '../../src/contracts/org-work.js';
import type { BuiltinToolProvider, ToolCallContext } from '../../src/contracts/tools.js';
import type { Agent, Issue } from '../../src/contracts/rows.js';
import { OWNER } from '../../src/contracts/types.js';
import { createTasksToolProvider, createTrackerService, createWorkService } from '../../src/work/index.js';
import { evaluateChecks } from '../../src/work/checks.js';
import { createTestKernel, type TestKernel } from '../helpers/kernel.js';
import { createFakeOrg, errorOf, mockApprovals, payloadOf, seedCompany, toolCtx, type Fixture } from './helpers.js';

/** The article's loop: a programmatic check before done, a scoped and capped correction edge, and a learning edge. */
describe('acceptance gate, capped rework and learning edge', () => {
  let k: TestKernel;
  let org: OrgService;
  let work: WorkService;
  let tools: BuiltinToolProvider;
  let f: Fixture;
  const memory = { write: vi.fn(async (_o: string, input: { content: string }) => ({ id: 'mem_1', ...input })) };

  beforeEach(() => {
    k = createTestKernel();
    org = createFakeOrg(k);
    work = createWorkService(k, { org });
    const trackers = createTrackerService(k, org);
    tools = createTasksToolProvider(k, { work, org, approvals: mockApprovals(), trackers, memory: memory as never });
    f = seedCompany(k);
    memory.write.mockClear();
  });
  afterEach(() => k.dispose());

  const call = (agent: Agent, tool: string, args: Record<string, unknown> = {}, extra: Partial<ToolCallContext> = {}) =>
    tools.call(toolCtx(agent, extra), tool, args);
  const report = (agent: Agent, issue: Issue, args: Record<string, unknown>) =>
    call(agent, 'report_progress', args, { issueId: issue.id, runId: 'run_r' });

  it('evaluates each kind of check', () => {
    const res = evaluateChecks({
      checks: [
        { kind: 'artifact', label: 'CSV export', pattern: '*.csv' },
        { kind: 'tracker', label: '3 listings', tracker: 'deals', min: 3 },
        { kind: 'children_done', label: 'sub-tasks' },
        { kind: 'evidence', label: 'price comps' },
        { kind: 'evidence', label: 'source' },
      ],
      files: ['notes.md', 'deals.CSV'],
      children: [{ number: 4, title: 'Call seller', status: 'in_progress' }],
      trackerCount: () => 2,
      evidence: { 4: 'Three sold comps: https://example.com/sold?q=mower', source: 'I checked it' },
    });
    expect(res.map((r) => r.ok)).toEqual([true, false, false, true, false]);
    expect(res[1]!.detail).toMatch(/2 of 3/);
    expect(res[2]!.detail).toMatch(/#4 Call seller/);
  });

  it('a red gate keeps the issue in progress with a scoped verdict; green lets it close', async () => {
    const issue = work.createIssue(f.org.id, {
      title: 'Price the mower', assigneeAgentId: f.dev.id,
      checks: [{ kind: 'evidence', label: 'Three sold comps' }],
    }, OWNER);
    work.updateIssue(f.org.id, issue.id, { status: 'in_progress' }, OWNER);

    const red = errorOf(await report(f.dev, issue, { status: 'done', summary: 'Worth $300.' }));
    expect(red).toMatch(/UNIT +#\d+ Price the mower/);
    expect(red).toMatch(/EVIDENCE +\[1\] Three sold comps: no evidence given/);
    expect(red).toMatch(/ATTEMPT +1 of 3/);
    expect(work.getIssue(f.org.id, issue.id).status).toBe('in_progress');
    expect(k.audit.query({ issueId: issue.id, action: 'issue.gate_failed' })).toHaveLength(1);

    const green = payloadOf<{ status: string; checks: string }>(
      await report(f.dev, issue, { status: 'done', summary: 'Worth $300.', evidence: { 1: 'https://example.com/sold/1, /sold/2, /sold/3' } }),
    );
    expect(green).toMatchObject({ status: 'done', checks: 'all green' });
  });

  it('three red gates send the issue up the reporting line', async () => {
    const issue = work.createIssue(f.org.id, { title: 'Export', assigneeAgentId: f.dev.id, checks: [{ kind: 'artifact', label: 'CSV', pattern: '*.csv' }] }, OWNER);
    work.updateIssue(f.org.id, issue.id, { status: 'in_progress' }, OWNER);
    for (let i = 0; i < 2; i++) errorOf(await report(f.dev, issue, { status: 'done', summary: 'done' }));
    const last = errorOf(await report(f.dev, issue, { status: 'done', summary: 'done' }));
    expect(last).toMatch(/went up the reporting line/);
    expect(work.getIssue(f.org.id, issue.id).assigneeAgentId).toBe(f.lead.id);
  });

  it('a rejection is scoped; the third one goes back to the planner instead of round again', async () => {
    const issue = work.createIssue(f.org.id, { title: 'Listing copy', assigneeAgentId: f.dev.id, reviewerAgentId: f.lead.id }, OWNER);
    expect(errorOf(await call(f.lead, 'review_issue', { issue: issue.id, outcome: 'rejected' }))).toMatch(/note/);
    for (let round = 1; round <= 3; round++) {
      work.updateIssue(f.org.id, issue.id, { status: 'in_review' }, OWNER);
      const out = payloadOf<{ reworkCount: number; escalated?: { to: string } }>(
        await call(f.lead, 'review_issue', { issue: issue.id, outcome: 'rejected', note: 'Price is missing', evidence: 'Paragraph 2 has no number', scope: 'only the price line' }),
      );
      expect(out.reworkCount).toBe(round);
      expect(!!out.escalated).toBe(round === 3);
    }
    const thread = work.listComments(f.org.id, issue.id).map((c) => c.body).join('\n');
    expect(thread).toMatch(/SCOPE +only the price line/);
    expect(thread).toMatch(/EVIDENCE +Paragraph 2 has no number/);
    expect(work.getIssue(f.org.id, issue.id).assigneeAgentId).toBe(f.lead.id); // up to Dev's manager, who planned it
  });

  it('an accepted review can teach a constraint that becomes a team lesson', async () => {
    const issue = work.createIssue(f.org.id, { title: 'Comps for the bike', assigneeAgentId: f.dev.id, reviewerAgentId: f.lead.id, taskType: 'pricing' }, OWNER);
    work.updateIssue(f.org.id, issue.id, { status: 'in_review' }, OWNER);
    const out = payloadOf<{ constraint: { saved: string; scope: string } }>(
      await call(f.lead, 'review_issue', { issue: issue.id, outcome: 'accepted', constraint: 'Price checks cite at least 3 sold listings from the last 30 days.' }, { runId: 'run_rev' }),
    );
    expect(out.constraint).toEqual({ saved: 'mem_1', scope: 'dept' });
    expect(memory.write).toHaveBeenCalledWith(f.org.id, expect.objectContaining({ kind: 'lesson', scope: 'dept', scopeId: f.lead.deptId, taskType: 'pricing' }), expect.anything());
  });

  it('after green checks the gate reads the unit\'s trajectory, then the agent\'s track record, never its confidence', async () => {
    const mk = (title: string, extra: Record<string, unknown> = {}) =>
      work.createIssue(f.org.id, { title, assigneeAgentId: f.dev.id, status: 'in_progress', taskType: 'listing-research', ...extra } as never, OWNER);
    // A clean record: green checks close the work directly.
    const clean = mk('Clean one');
    expect(payloadOf(await report(f.dev, clean, { status: 'done', summary: 'All done, I am very confident.' }))).toMatchObject({ status: 'done' });

    // Trajectory: two red gates before green → a reviewer looks before it counts.
    const shaky = mk('Shaky one', { checks: [{ kind: 'evidence', label: 'source' }] });
    for (let i = 0; i < 2; i++) await report(f.dev, shaky, { status: 'done', summary: 'done' });
    const r = payloadOf(await report(f.dev, shaky, { status: 'done', summary: 'done', evidence: { 1: 'https://example.com/comps' } }));
    expect(r).toMatchObject({ status: 'in_review', note: expect.stringContaining('needed 2 corrections') });
    expect(work.getIssue(f.org.id, shaky.id).reviewerAgentId).toBe(f.lead.id);

    // Track record: most past work of this kind came back → reviewed, whatever the report says.
    for (let i = 0; i < 3; i++) {
      const past = mk(`Past ${i}`);
      k.sqlite.prepare("update issues set status = 'done', rework_count = 1 where id = ?").run(past.id);
    }
    const next = mk('Next one');
    expect(payloadOf(await report(f.dev, next, { status: 'done', summary: 'Certainly correct.' }))).toMatchObject({ status: 'in_review', note: expect.stringMatching(/came back for rework/) });
  });
});
