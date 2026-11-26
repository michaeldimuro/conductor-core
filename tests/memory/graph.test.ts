import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestKernel, seedAgent, seedDept, seedOrg, type TestKernel } from '../helpers/kernel.js';
import type { Agent, Organization } from '../../src/contracts/rows.js';
import type { ToolCallContext } from '../../src/contracts/tools.js';
import type { BindableMemoryService } from '../../src/memory/index.js';
import { makeService } from './helpers.js';

const payload = (r: { content: Array<{ type: string; text?: string }> }) => JSON.parse(r.content[0]!.text!) as Record<string, unknown>;

/** The memory graph: relations agents record, reinforced or superseded, walked by recall. */
describe('memory graph', () => {
  let k: TestKernel;
  let mem: BindableMemoryService;
  let org: Organization;
  let ada: Agent;
  let ctx: ToolCallContext;

  beforeEach(() => {
    k = createTestKernel();
    mem = makeService(k);
    org = seedOrg(k);
    ada = seedAgent(k, org.id, seedDept(k, org.id).id, 'Ada');
    ctx = { orgId: org.id, agentId: ada.id, runId: 'run_1', deptId: ada.deptId, autonomyLevel: 2, issueId: null } as unknown as ToolCallContext;
  });
  afterEach(() => k.dispose());

  const tools = () => mem.toolProvider();
  const link = (args: Record<string, unknown>) => tools().call(ctx, 'memory_link', args);

  it('records, reinforces and supersedes relations; walks one or two hops', async () => {
    expect((await tools().tools(ctx)).map((t) => t.name)).toEqual(expect.arrayContaining(['memory_link', 'memory_graph']));
    await link({ subject: 'Jane Doe', relation: 'sells', object: '2015 Honda Civic' });
    const again = payload(await link({ subject: 'jane doe', relation: 'Sells', object: '2015 honda civic', note: 'Marketplace listing' }));
    expect(again.mentions).toBe(2);
    await link({ subject: '2015 Honda Civic', relation: 'asking price', object: '$9,000', replaces: true });
    await link({ subject: '2015 Honda Civic', relation: 'asking price', object: '$8,500', replaces: true, note: 'dropped after our offer' });

    const one = payload(await tools().call(ctx, 'memory_graph', { entity: 'Jane Doe' }));
    expect(one.relations).toEqual([expect.objectContaining({ line: 'Jane Doe —sells→ 2015 Honda Civic (Marketplace listing)' })]);
    const two = payload(await tools().call(ctx, 'memory_graph', { entity: 'Jane Doe', depth: 2 })) as { relations: Array<{ line: string }> };
    expect(two.relations.map((r) => r.line)).toEqual(expect.arrayContaining(['2015 Honda Civic —asking price→ $8,500 (dropped after our offer)']));
    expect(two.relations.map((r) => r.line).join('\n')).not.toContain('$9,000');
    const history = payload(await tools().call(ctx, 'memory_graph', { entity: '2015 Honda Civic', history: true })) as { relations: Array<{ line: string; status: string }> };
    expect(history.relations.find((r) => r.line.includes('$9,000'))?.status).toBe('superseded');

    await expect(tools().call(ctx, 'memory_link', { subject: 'A', relation: 'is', object: 'a' })).rejects.toThrow(/same entity/);
  });

  it('recall brings in what the graph knows about entities the task mentions, and stays inside the org', async () => {
    await link({ subject: 'Jane Doe', relation: 'sells', object: '2015 Honda Civic' });
    await link({ subject: 'Jane Doe', relation: 'prefers pickup', object: 'weekday evenings' });
    const bundle = await mem.recall(org.id, ada.id, { title: 'Follow up with Jane Doe about the car', body: 'Schedule pickup.' });
    expect(bundle.graph).toEqual(expect.arrayContaining(['Jane Doe —sells→ 2015 Honda Civic', 'Jane Doe —prefers pickup→ weekday evenings']));

    const other = seedOrg(k, 'Other');
    const elsewhere = await mem.recall(other.id, seedAgent(k, other.id, seedDept(k, other.id).id, 'Bo').id, { title: 'Follow up with Jane Doe', body: '' });
    expect(elsewhere.graph).toBeUndefined();
  });
});
