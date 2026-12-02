import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runs } from '../../src/db/schema/index.js';
import { createTestKernel, seedAgent, seedDept, seedOrg, type TestKernel } from '../helpers/kernel.js';
import { OWNER, type RunGrade } from '../../src/contracts/types.js';
import type { Agent, Department, Organization, Skill } from '../../src/contracts/rows.js';
import type { DomainEvents } from '../../src/shared/events.js';
import { newId } from '../../src/shared/ids.js';
import { isImported } from '../../src/skills/index.js';
import { BODY, createHarness, setLead, toolCtx, type Harness } from './helpers.js';

const SOURCE = 'https://github.com/coreyhaines31/marketingskills';

describe('skills: third-party imports are accepted on the scan and judged in use', () => {
  let k: TestKernel;
  let h: Harness;
  let org: Organization;
  let mkt: Department;
  let avery: Agent;
  let notes: Array<DomainEvents['notification']>;

  beforeEach(() => {
    k = createTestKernel();
    org = seedOrg(k);
    mkt = seedDept(k, org.id, 'Marketing');
    avery = seedAgent(k, org.id, mkt.id, 'Avery', { autonomyLevel: 3 });
    setLead(k, mkt.id, avery.id);
    h = createHarness(k);
    notes = [];
    k.bus.on('notification', (n) => void notes.push(n));
  });
  afterEach(() => k.dispose());

  const caller = { orgId: '', agentId: '', runId: 'run_import', issueId: null as string | null };
  const importSkill = (name = 'cold-email', scope: 'agent' | 'dept' = 'dept') =>
    h.svc.manage({ ...caller, orgId: org.id, agentId: avery.id, issueId: 'iss_install' }, { action: 'create', name, description: `${name} guidance`, body: BODY, scope, source: SOURCE });
  const use = (skill: Skill, n: number, outcome: { success: boolean | null; humanEdited?: boolean }) =>
    Array.from({ length: n }).reduce<Promise<void>>(
      (p, _x, i) => p.then(() => h.svc.recordUsage({ orgId: org.id, runId: `run_use_${k.clock.now()}_${i}`, agentId: avery.id, skillIds: [skill.id], costUsd: 0.01, steps: 3, ...outcome })),
      Promise.resolve(),
    );
  /** Graded work runs by the same agent that did not load the skill: the baseline. */
  const baseline = (n: number, successes: number) => {
    for (let i = 0; i < n; i++) {
      const grade: RunGrade = { issueClosed: true, reviewOutcome: null, costVsMedian: null, success: i < successes, notes: '' };
      k.db.insert(runs).values({ id: newId('run'), orgId: org.id, agentId: avery.id, trigger: 'assignment', status: 'succeeded', grade, createdAt: k.clock.now() }).run();
    }
  };

  it('create with `source` records the import (not hash-pinned, no originating issue) and tells the agent the truth', async () => {
    const skill = await importSkill();
    expect(skill).toMatchObject({ status: 'draft', scope: 'dept', source: SOURCE, pinnedHash: null, originIssueId: null });
    expect(isImported(skill)).toBe(true);
    expect(k.audit.query({ action: 'skill.changed', entityId: skill.id })[0]?.data).toMatchObject({ source: SOURCE });

    const res = await h.svc.toolProvider().call(toolCtx(org.id, avery), 'skill_manage', { action: 'create', name: 'seo-audit', description: 'SEO audit guidance', body: BODY, scope: 'dept', source: SOURCE });
    expect(JSON.parse((res.content[0] as { text: string }).text).note).toMatch(/^Imported: the safety scan passed/);
    await expect(h.svc.manage({ ...caller, orgId: org.id, agentId: avery.id }, { action: 'patch', name: 'cold-email', body: BODY, scope: 'dept', source: SOURCE })).rejects.toMatchObject({ code: 'validation' });
  });

  it('an import\'s own upstream evals (evals/evals.json) become its eval cases; a native cases file still wins', async () => {
    const upstream = JSON.stringify({
      skill_name: 'cold-email',
      evals: [
        { id: 1, prompt: 'Write a cold email to a CFO.', expected_output: 'Should open with a specific trigger.', assertions: ['Under 120 words', 'One clear ask'], files: [] },
        { id: 2, prompt: 'Follow up after no reply.' },
      ],
    });
    const skill = await h.svc.manage({ ...caller, orgId: org.id, agentId: avery.id }, { action: 'create', name: 'cold-email', description: 'cold email guidance', body: BODY, scope: 'dept', source: SOURCE, files: { 'evals/evals.json': upstream } });
    expect(h.svc.evalCases(skill.id)).toMatchObject([
      { source: 'folder', prompt: 'Write a cold email to a CFO.', criteria: 'Should open with a specific trigger.\n\nThe answer must:\n- Under 120 words\n- One clear ask', expect: {} },
      { source: 'folder', prompt: 'Follow up after no reply.', criteria: '' },
    ]);

    await h.svc.manage({ ...caller, orgId: org.id, agentId: avery.id }, { action: 'patch', name: 'cold-email', scope: 'dept', files: { 'evals/cases.json': JSON.stringify([{ prompt: 'Native case', criteria: 'Ours' }]) } });
    await h.svc.activate(skill.id, OWNER, { force: true });
    expect(h.svc.evalCases(skill.id).map((c) => c.prompt)).toEqual(['Native case']);
  });

  it('an import is accepted on its scan alone; a skill without a source cannot use that path', async () => {
    const skill = await importSkill();
    const live = await h.svc.activate(skill.id, { kind: 'system' }, { imported: true });
    expect(live.status).toBe('active');
    expect(k.audit.query({ action: 'skill.changed', entityId: skill.id })[0]?.data).toMatchObject({ change: 'status', reason: 'import_accepted' });

    const own = await h.svc.manage({ ...caller, orgId: org.id, agentId: avery.id }, { action: 'create', name: 'my-procedure', description: 'mine', body: BODY });
    await expect(h.svc.activate(own.id, { kind: 'system' }, { imported: true })).rejects.toMatchObject({ code: 'policy_denied' });
    expect(h.svc.get(own.id).status).toBe('draft');
  });

  it('an agent keeps an import in step with upstream through patches: a candidate version, not a quarantine', async () => {
    const skill = await h.svc.activate((await importSkill()).id, { kind: 'system' }, { imported: true });
    const after = await h.svc.manage({ ...caller, orgId: org.id, agentId: avery.id }, { action: 'patch', name: 'cold-email', body: `${BODY}\n\nUpstream v2 notes.`, scope: 'dept' });
    expect(after).toMatchObject({ id: skill.id, status: 'active', version: 1 });
    expect(h.svc.history(skill.id)[0]).toMatchObject({ version: 2 });
  });

  it('a first version that does clearly worse than the same agents\' work without it is set aside, and the owner is told', async () => {
    const skill = await h.svc.activate((await importSkill()).id, { kind: 'system' }, { imported: true });
    baseline(10, 9); // 90% without it
    await use(skill, 4, { success: false });
    expect(h.svc.get(skill.id).status).toBe('active'); // too few uses to judge
    await use(skill, 1, { success: true }); // 5 graded uses at 20%
    expect(h.svc.get(skill.id).status).toBe('quarantined');
    expect(k.audit.query({ action: 'skill.set_aside', entityId: skill.id })[0]?.data).toMatchObject({ reason: 'below_baseline', currentRate: 20, baselineRate: 90, source: SOURCE });
    expect(notes).toEqual([expect.objectContaining({ kind: 'skill', title: 'Skill set aside: cold-email', body: expect.stringContaining(`imported from ${SOURCE}`) })]);
    // Set aside is not deleted: the owner can bring it back.
    expect((await h.svc.activate(skill.id, OWNER, { force: true })).status).toBe('active');
  });

  it('no baseline, no verdict: a first version is not judged against nothing — but repeated human edits still set it aside', async () => {
    const skill = await h.svc.activate((await importSkill()).id, { kind: 'system' }, { imported: true });
    await use(skill, 6, { success: false });
    expect(h.svc.get(skill.id).status).toBe('active');

    const other = await h.svc.activate((await importSkill('copywriting')).id, { kind: 'system' }, { imported: true });
    await use(other, 2, { success: true, humanEdited: true });
    await use(other, 1, { success: true });
    expect(h.svc.get(other.id).status).toBe('active');
    await use(other, 1, { success: true, humanEdited: true });
    expect(h.svc.get(other.id).status).toBe('quarantined');
    expect(k.audit.query({ action: 'skill.set_aside', entityId: other.id })[0]?.data).toMatchObject({ reason: 'human_edited_outcomes', edited: 3 });
  });

  it('a skill that holds up against the baseline stays live', async () => {
    const skill = await h.svc.activate((await importSkill()).id, { kind: 'system' }, { imported: true });
    baseline(10, 8);
    await use(skill, 5, { success: true });
    await use(skill, 2, { success: false });
    expect(h.svc.get(skill.id).status).toBe('active');
    expect(notes).toHaveLength(0);
  });
});
