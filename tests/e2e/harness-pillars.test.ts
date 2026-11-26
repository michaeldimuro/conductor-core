import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServices } from '../../src/daemon/compose.js';
import { MemorySecretStore } from '../../src/kernel/index.js';
import { OWNER } from '../../src/contracts/types.js';
import type { ToolCallContext, ToolResult } from '../../src/contracts/tools.js';
import type { Agent } from '../../src/contracts/rows.js';

const text = (r: ToolResult): string => r.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
const json = (r: ToolResult): Record<string, unknown> => {
  if (r.isError) throw new Error(text(r));
  return JSON.parse(text(r)) as Record<string, unknown>;
};

/**
 * The harness end to end on the real daemon services (no fakes): a department and its agents work a
 * measured goal through a dashboard tracker, gated tasks, the memory graph, skills and self-evolution.
 * Each step goes through the same tool calls a live agent makes.
 */
describe('harness end to end: an org works a measured goal', () => {
  let home: string;
  let s: Awaited<ReturnType<typeof createServices>>;
  let orgId: string;
  let lead: Agent;
  let buyer: Agent;
  const ctx = (a: Agent, issueId: string | null = null): ToolCallContext => ({
    orgId, agentId: a.id, deptId: a.deptId, runId: `run_e2e_${a.slug}`, issueId, workspacePath: home, autonomyLevel: a.autonomyLevel,
  });
  const call = async (a: Agent, tool: string, args: Record<string, unknown>, issueId: string | null = null) =>
    s.connectors.callTool(ctx(a, issueId), tool, args);

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'conductor-pillars-'));
    s = await createServices({ home, secrets: new MemorySecretStore(), config: { port: 0 }, runtime: { powerAssertion: false } });
    // 1 / 1a. Departments and agents with a reporting line.
    const org = s.org.createOrg({ name: 'Flip Co', mission: 'Grow $1,000 to $10,000 flipping Marketplace deals' }, OWNER);
    orgId = org.id;
    const dept = s.org.createDept(orgId, { name: 'Deals', charter: 'Find, buy and resell underpriced items' }, OWNER);
    lead = s.org.hireAgent(orgId, { deptId: dept.id, name: 'Lena Lead', role: 'Deals lead', isLead: true, autonomyLevel: 3 }, OWNER).agent!;
    buyer = s.org.hireAgent(orgId, { deptId: dept.id, name: 'Marlow Buyer', role: 'Buyer', reportsTo: lead.id, autonomyLevel: 2 }, OWNER).agent!;
  });
  afterAll(async () => {
    await s?.close?.();
    rmSync(home, { recursive: true, force: true });
  });

  it('runs every pillar through the agents\' own tools', async () => {
    // 5. A measured goal with a deadline.
    const goal = s.work.createGoal(orgId, { title: 'Grow $1,000 to $10,000 in 90 days', level: 'org', unit: '$', startValue: 1000, targetValue: 10000, due: Date.now() + 90 * 86_400_000 } as never, OWNER);

    // 9. The agent shapes the dashboard for its operating model, and the goal is measured from it.
    json(await call(lead, 'conductor-tasks__define_tracker', {
      slug: 'deals', name: 'Deals', itemLabel: 'Deal', goalId: goal.id,
      fields: [{ key: 'seller', label: 'Seller', type: 'text' }, { key: 'profit', label: 'Profit', type: 'money', rollup: 'sum' }],
      stages: [{ key: 'messaged', label: 'Messaged' }, { key: 'pickup', label: 'Pickup scheduled' }, { key: 'sold', label: 'Sold', closed: true, tone: 'good' }],
    }));
    s.work.updateGoal(orgId, goal.id, { metricSource: { trackerId: 'deals', field: 'profit', stages: ['sold'] } } as never, OWNER);

    // 5. A task toward it, with a deadline and an acceptance check written first.
    const issue = s.work.createIssue(orgId, {
      title: 'Flip the Honda generator', goalId: goal.id, assigneeAgentId: buyer.id, status: 'todo', due: Date.now() + 7 * 86_400_000,
      checks: [{ kind: 'tracker', label: 'The deal is on the Deals tracker as Sold', tracker: 'deals', stages: ['sold'] }],
    } as never, as(lead));

    // The check is red until the work really exists: a scoped verdict, not a pass.
    const early = await call(buyer, 'conductor-tasks__report_progress', { issue: issue.number, status: 'done', summary: 'Done!' }, issue.id);
    expect(text(early)).toMatch(/VERDICT|check/i);
    expect(s.work.getIssue(orgId, issue.id).status).not.toBe('done');

    // The agent does the work in the tracker, with the conversation on the record.
    const deal = json(await call(buyer, 'conductor-tasks__upsert_record', { tracker: 'deals', externalRef: 'fb:918898', title: 'Honda EU2200i', values: { seller: 'Jacub' }, issue: issue.number }, issue.id));
    const recordId = (deal.created as { id: string }).id;
    json(await call(buyer, 'conductor-tasks__log_record_event', { record: recordId, kind: 'message_out', body: 'Would you take $250 cash today?' }, issue.id));
    json(await call(buyer, 'conductor-tasks__upsert_record', { tracker: 'deals', id: recordId, stage: 'sold', values: { profit: 400 } }, issue.id));

    // 7. The memory graph records what was learned, and recall brings it back on a related task.
    json(await call(buyer, 'conductor-memory__memory_link', { subject: 'Jacub', relation: 'sells', object: 'Honda EU2200i', note: 'accepts cash, Tuckerton NJ' }));
    const bundle = await s.memory.recall(orgId, buyer.id, { title: 'Ask Jacub whether he has another generator', body: '' });
    expect(bundle.graph?.join('\n')).toContain('Jacub —sells→ Honda EU2200i');

    // The check now passes and the goal moves from the tracker by itself.
    const done = await call(buyer, 'conductor-tasks__report_progress', { issue: issue.number, status: 'done', summary: 'Bought for $250, sold for $650; profit $400 on the Deals tracker.' }, issue.id);
    expect(done.isError ?? false).toBe(false);
    expect(['done', 'in_review']).toContain(s.work.getIssue(orgId, issue.id).status);
    const node = s.work.goalTree(orgId).find((n) => n.goal.id === goal.id)!;
    expect(node.goal.currentValue).toBe(1400);
    expect(node.pace?.status).toBeDefined();

    // The learning edge: a reviewer's constraint on accepted work reaches the next task of that kind.
    const next = s.work.createIssue(orgId, { title: 'Flip a second generator', goalId: goal.id, taskType: 'generator-flip', assigneeAgentId: buyer.id, reviewerAgentId: lead.id, status: 'todo' } as never, as(lead));
    json(await call(buyer, 'conductor-tasks__report_progress', { issue: next.number, status: 'in_review', summary: 'Bought at $240 after checking it starts; resold for $600.' }, next.id));
    json(await call(lead, 'conductor-tasks__review_issue', { issue: next.number, outcome: 'accepted', note: 'Good.', constraint: 'Start the engine before paying; never buy a generator that does not run.' }));
    const later = await s.memory.recall(orgId, buyer.id, { title: 'Buy a used generator', body: 'Before paying for the generator', taskType: 'generator-flip' });
    expect(JSON.stringify(later)).toContain('Start the engine before paying');

    // 2. Skills: the agent saves the procedure; the lead turns it into the department's shared skill.
    json(await call(buyer, 'conductor-skills__skill_manage', { action: 'create', name: 'flip-a-generator', description: 'Buy and resell a used generator for profit', body: '# Flip a generator\n\n1. Check sold comps.\n2. Offer 70% of ask in cash.\n3. Pick up, test, relist.\n' }));
    json(await call(lead, 'conductor-skills__skill_manage', { action: 'create', scope: 'dept', name: 'deal-negotiation', description: 'Negotiate Marketplace deals', body: '# Negotiate\n\n1. Anchor at 70% of ask.\n2. Walk away above the cap.\n' }));
    const blocked = await call(buyer, 'conductor-skills__skill_manage', { action: 'patch', scope: 'dept', name: 'deal-negotiation', find: '1.', replace: '1. Lowball.' });
    expect(blocked.isError ?? false).toBe(true);

    // 4 / 8 / 9. Instructions evolve from results (own, and a report's as lead), and so do playbooks.
    json(await call(buyer, 'conductor-tasks__update_instructions', { addRule: 'Confirm the pickup address the day before.', reason: 'one no-show pickup' }));
    json(await call(lead, 'conductor-tasks__update_instructions', { agent: buyer.slug, addRule: 'Never offer above the walk-away price.', reason: 'reviewed two overpays' }));
    expect(s.org.getAgent(orgId, buyer.id).backstory).toMatch(/pickup address[\s\S]*walk-away/);
    json(await call(lead, 'conductor-tasks__save_playbook', { name: 'Flip a deal', reason: 'we run this sequence by hand every week', steps: [
      { title: 'Source', description: 'Find underpriced listings', expectedOutput: 'Three candidates on the Deals tracker' },
      { title: 'Buy', description: 'Negotiate and pick up', expectedOutput: 'A deal at Pickup scheduled', agent: buyer.slug },
    ] }));
    expect(s.work.listPlaybooks(orgId).map((p) => p.name)).toContain('Flip a deal');

    // Every evolution is attributable and auditable.
    const actions = new Set(s.kernel.audit.query({ orgId }).map((e) => e.action));
    for (const a of ['agent.instructions_evolved', 'playbook.evolved', 'issue.gate_failed']) expect(actions, a).toContain(a);
  }, 60_000);
});

const as = (a: Agent) => ({ kind: 'agent' as const, id: a.id });
