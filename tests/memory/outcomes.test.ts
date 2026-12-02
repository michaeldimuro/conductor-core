import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestKernel, seedAgent, seedDept, seedOrg, type TestKernel } from '../helpers/kernel.js';
import { OWNER } from '../../src/contracts/types.js';
import type { ToolCallContext } from '../../src/contracts/tools.js';
import type { Agent, Issue, Organization } from '../../src/contracts/rows.js';
import { issues, memories, memoryUses } from '../../src/db/schema/index.js';
import { confidenceTier, outcomeOf, type BindableMemoryService } from '../../src/memory/index.js';
import { shift } from '../../src/memory/outcomes.js';
import { EXTRACTED_MAX_CONFIDENCE } from '../../src/memory/reflect.js';
import { buildSystemPrompt } from '../../src/runtime/prompt.js';
import { call, DAY, makeService, result, say, seedIssue, seedRun } from './helpers.js';

describe('outcome feedback: confidence follows how the work that relied on a memory turned out', () => {
  let k: TestKernel;
  let mem: BindableMemoryService;
  let org: Organization;
  let ada: Agent;

  beforeEach(() => {
    k = createTestKernel();
    mem = makeService(k);
    org = seedOrg(k);
    ada = seedAgent(k, org.id, seedDept(k, org.id).id, 'Ada');
  });
  afterEach(() => k.dispose());

  const lesson = (content: string, confidence: number, extra: { pinned?: boolean; kind?: 'lesson' | 'semantic' | 'episodic' } = {}) =>
    mem.write(org.id, { scope: 'agent', scopeId: ada.id, kind: extra.kind ?? 'lesson', content, taskType: 'ledger', confidence, pinned: extra.pinned }, OWNER);
  const conf = (id: string) => mem.get(org.id, id).confidence;
  const confirms = (id: string) => mem.get(org.id, id).confirmCount;
  const task = { title: 'Reconcile the ledger against the bank statement', body: 'Monthly close.', taskType: 'ledger' };
  const work = [say('Reconciling.'), call('1', 'sheets__read', { range: 'A1:F90' }), result('1', 'sheets__read', 'ok'), say('Done.')];
  const review = (issue: Issue, outcome: 'accepted' | 'edited' | 'rejected') => {
    k.db.update(issues).set(outcome === 'rejected' ? { status: 'todo', reviewOutcome: outcome } : { status: 'done', reviewOutcome: outcome }).where(eq(issues.id, issue.id)).run();
    k.audit.record({ orgId: org.id, actor: OWNER, action: 'issue.reviewed', entityKind: 'issue', entityId: issue.id, issueId: issue.id, data: { outcome } });
  };

  it('maps grades to outcomes', () => {
    const g = { issueClosed: true, costVsMedian: null, notes: '' };
    expect(outcomeOf({ status: 'succeeded' }, { ...g, reviewOutcome: 'accepted', success: true })).toBe('success');
    expect(outcomeOf({ status: 'succeeded' }, { ...g, reviewOutcome: 'edited', success: true })).toBe('corrected');
    expect(outcomeOf({ status: 'succeeded' }, { ...g, reviewOutcome: 'rejected', success: false })).toBe('corrected');
    expect(outcomeOf({ status: 'succeeded' }, { ...g, reviewOutcome: 'pending', success: true })).toBe('none');
    expect(outcomeOf({ status: 'failed' }, { ...g, reviewOutcome: null, success: false })).toBe('failed');
    expect(outcomeOf({ status: 'succeeded' }, { ...g, reviewOutcome: null, success: true })).toBe('success');
  });

  it('shift stays inside [floor, ceiling] without ever pulling an owner 1.0 down on a success', () => {
    expect(shift(0.94, 0.04)).toBeCloseTo(0.95, 5);
    expect(shift(1, 0.04)).toBe(1);
    expect(shift(1, -0.1)).toBeCloseTo(0.9, 5);
    expect(shift(0.12, -0.1)).toBeCloseTo(0.1, 5);
    expect(shift(0.05, -0.1)).toBe(0.05);
  });

  it('recall leaves doubtful memories out (search still finds them) and records what the run saw', async () => {
    const firm = await lesson('Match ledger totals to the bank statement before closing the month.', 0.8);
    const doubtful = await lesson('Ledger reconciliation should skip the bank statement totals.', 0.3);
    const pinned = await lesson('Ledger reconciliation must use the owner-approved bank export.', 0.3, { pinned: true });
    const run = seedRun(k, org.id, ada.id);
    const ids = (await mem.recall(org.id, ada.id, task, { runId: run.id })).memories.map((m) => m.memory.id);
    expect(ids).toContain(firm.id);
    expect(ids).toContain(pinned.id);
    expect(ids).not.toContain(doubtful.id);
    expect((await mem.search(org.id, { agentId: ada.id, text: 'skip the bank statement totals' })).map((h) => h.memory.id)).toContain(doubtful.id);
    const seen = k.db.select().from(memoryUses).where(eq(memoryUses.runId, run.id)).all();
    expect(seen.map((u) => u.memoryId).sort()).toEqual(ids.slice().sort());
    expect(seen.every((u) => u.via === 'recall' && u.outcome === null)).toBe(true);
  });

  it('a successful run confirms what it relied on; grading again changes nothing', async () => {
    const m = await lesson('Match ledger totals to the bank statement before closing the month.', 0.7);
    const issue = seedIssue(k, org.id, { title: task.title, taskType: 'ledger', status: 'done', reviewOutcome: 'accepted', assigneeAgentId: ada.id });
    const run = seedRun(k, org.id, ada.id, { issueId: issue.id }, work);
    await mem.recall(org.id, ada.id, task, { runId: run.id });
    await mem.reflect(org.id, run.id);
    expect(conf(m.id)).toBeCloseTo(0.74, 5);
    expect(confirms(m.id)).toBe(1);
    await mem.reflect(org.id, run.id);
    expect(conf(m.id)).toBeCloseTo(0.74, 5);
    expect(confirms(m.id)).toBe(1);
    expect(k.audit.query({ orgId: org.id, action: 'run.reflected' })[0]?.data).toMatchObject({ memoriesReweighed: 0 });
  });

  it('a later review verdict replaces the earlier effect instead of stacking on it', async () => {
    const guide = await lesson('Match ledger totals to the bank statement before closing the month.', 0.7);
    const fact = await lesson('Ledger exports from the bank come as CSV with 90 rows max.', 0.7, { kind: 'semantic' });
    const issue = seedIssue(k, org.id, { title: task.title, taskType: 'ledger', status: 'in_review', assigneeAgentId: ada.id });
    const run = seedRun(k, org.id, ada.id, { issueId: issue.id }, work);
    k.db.insert(memoryUses).values([guide.id, fact.id].map((memoryId) => ({ orgId: org.id, runId: run.id, memoryId, via: 'recall' as const, createdAt: k.clock.now() }))).run();

    await mem.reflect(org.id, run.id); // review pending: no change yet
    expect(conf(guide.id)).toBe(0.7);

    k.clock.advance(60_000);
    review(issue, 'accepted');
    await mem.applyReview(org.id, issue.id);
    expect(conf(guide.id)).toBeCloseTo(0.74, 5);
    expect(conf(fact.id)).toBeCloseTo(0.72, 5);
    expect(confirms(guide.id)).toBe(1);

    // The verdict is revised to a rejection: the success is undone and the correction applied.
    k.clock.advance(60_000);
    review(issue, 'rejected');
    await mem.applyReview(org.id, issue.id);
    expect(conf(guide.id)).toBeCloseTo(0.6, 5); // guidance answers for corrected work
    expect(conf(fact.id)).toBeCloseTo(0.66, 5); // a fact less so
    expect(confirms(guide.id)).toBe(0);
    expect(confidenceTier(conf(guide.id))).toBe('tentative');
  });

  it('pinned memories and episodes never move', async () => {
    const pinned = await lesson('Always use the owner-approved bank export for the ledger.', 0.9, { pinned: true });
    const episode = await lesson('Run run_x on the ledger: reconciled, accepted.', 0.9, { kind: 'episodic' });
    const issue = seedIssue(k, org.id, { title: task.title, taskType: 'ledger', status: 'todo', reviewOutcome: 'rejected', assigneeAgentId: ada.id });
    const run = seedRun(k, org.id, ada.id, { issueId: issue.id }, work);
    k.db.insert(memoryUses).values([pinned.id, episode.id].map((memoryId) => ({ orgId: org.id, runId: run.id, memoryId, via: 'recall' as const, createdAt: k.clock.now() }))).run();
    await mem.reflect(org.id, run.id);
    expect(conf(pinned.id)).toBe(0.9);
    expect(conf(episode.id)).toBe(0.9);
  });

  it('memory_search records what the agent looked up, so its run answers for it too', async () => {
    const m = await lesson('The staging database resets every Sunday night.', 0.7, { kind: 'semantic' });
    const ctx: ToolCallContext = { orgId: org.id, agentId: ada.id, deptId: ada.deptId, runId: 'run_tool', issueId: null, workspacePath: '/tmp', autonomyLevel: 1 };
    await mem.toolProvider().call(ctx, 'memory_search', { query: 'when does the staging database reset' });
    expect(k.db.select().from(memoryUses).where(eq(memoryUses.runId, 'run_tool')).all()).toEqual([expect.objectContaining({ memoryId: m.id, via: 'search' })]);
  });

  it('reflection never starts a memory above the extraction cap, whatever the model claims', async () => {
    const run = seedRun(k, org.id, ada.id, {}, [say('Lesson: next time open the Balance report URL directly. Remember: Stripe exports are capped at 90 days per file.')]);
    const r = await mem.reflect(org.id, run.id);
    const learned = r.memoriesWritten.map((id) => mem.get(org.id, id)).filter((m) => m.kind !== 'episodic');
    expect(learned.length).toBeGreaterThan(0);
    expect(learned.every((m) => m.confidence <= EXTRACTED_MAX_CONFIDENCE)).toBe(true);
  });

  it('a restatement by another run reinforces and confirms; the same run restating itself does not', async () => {
    const first = await mem.write(org.id, { scope: 'agent', scopeId: ada.id, kind: 'lesson', content: 'Open the Balance report URL directly.', confidence: 0.6, sourceRunId: 'run_a' }, OWNER);
    const self = await mem.write(org.id, { scope: 'agent', scopeId: ada.id, kind: 'lesson', content: 'Open the Balance report URL directly.', confidence: 0.6, sourceRunId: 'run_a' }, OWNER);
    expect(self.id).toBe(first.id);
    expect([self.confidence, self.confirmCount]).toEqual([0.6, 0]);
    const other = await mem.write(org.id, { scope: 'agent', scopeId: ada.id, kind: 'lesson', content: 'Open the Balance report URL directly.', confidence: 0.6, sourceRunId: 'run_b' }, OWNER);
    expect(other.confidence).toBeCloseTo(0.63, 5);
    expect(other.confirmCount).toBe(1);
  });

  it('a contradiction weakens a firmly held fact instead of replacing it; a weak one is replaced', async () => {
    const firm = await mem.write(org.id, { scope: 'agent', scopeId: ada.id, kind: 'semantic', entity: 'Acme', content: 'Acme renewal is due 2027-03.', confidence: 0.9 }, OWNER);
    const doubter = await mem.write(org.id, { scope: 'agent', scopeId: ada.id, kind: 'semantic', entity: 'Acme', content: 'Acme renewal is due 2028-01.', confidence: 0.5 }, OWNER);
    expect(mem.get(org.id, firm.id)).toMatchObject({ status: 'active' });
    expect(conf(firm.id)).toBeCloseTo(0.75, 5);
    expect(mem.get(org.id, doubter.id).status).toBe('active');

    const weak = await mem.write(org.id, { scope: 'agent', scopeId: ada.id, kind: 'semantic', entity: 'Initech', content: 'Initech renewal is due 2027-05.', confidence: 0.6 }, OWNER);
    await mem.write(org.id, { scope: 'agent', scopeId: ada.id, kind: 'semantic', entity: 'Initech', content: 'Initech renewal is due 2027-09.', confidence: 0.7 }, OWNER);
    expect(mem.get(org.id, weak.id).status).toBe('superseded');
  });

  it('long disuse lowers confidence a little each night, but never out of recall', async () => {
    const m = await lesson('Close the ledger with the bank statement attached.', 0.8);
    k.db.update(memories).set({ confidence: 0.51 }).where(eq(memories.id, m.id)).run();
    const twin = await lesson('Unrelated: the office printer is on floor two.', 0.8, { kind: 'semantic' });
    k.clock.advance(100 * DAY);
    await mem.consolidate(org.id, ada.id);
    expect(conf(twin.id)).toBeCloseTo(0.784, 5);
    expect(conf(m.id)).toBe(0.5);
    k.clock.advance(DAY);
    await mem.consolidate(org.id, ada.id);
    expect(conf(m.id)).toBe(0.5);
  });

  it('the prompt shows each recalled memory with its tier', async () => {
    const firm = await lesson('Match ledger totals to the bank statement before closing the month.', 0.8);
    const unsure = await lesson('Ledger close might need the CFO sign-off.', 0.55);
    const bundle = await mem.recall(org.id, ada.id, task);
    const prompt = buildSystemPrompt({
      org: { name: 'Org', mission: null } as never, dept: { name: 'Ops', charter: null } as never, agent: { ...ada, goal: null, backstory: null } as never,
      manager: null, reports: [], recall: bundle, skills: [], nativeSkills: false, budgetRemainingUsd: 10,
    } as never);
    expect(prompt).toContain(`[lesson, firm] ${firm.content}`);
    expect(prompt).toContain(`[lesson, tentative] ${unsure.content}`);
  });
});
