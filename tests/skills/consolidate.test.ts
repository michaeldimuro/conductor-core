import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestKernel, seedAgent, seedDept, seedOrg, type TestKernel } from '../helpers/kernel.js';
import type { UtilityModel } from '../../src/contracts/kernel.js';
import type { Agent, Organization, Skill } from '../../src/contracts/rows.js';
import { OWNER } from '../../src/contracts/types.js';
import { offlineComplete } from '../../src/memory/offline.js';
import { BODY, createHarness, type Harness } from './helpers.js';

/** A utility model that answers the consolidation plan and merge prompts; everything else offline. */
function planner(plan: unknown, merged: { description: string; body: string } = { description: 'Release a build end to end.', body: '## Steps\n1. Build.\n2. Smoke-test.\n3. Ship.\n\n## Verify\n- The smoke test is green.' }) {
  const prompts: string[] = [];
  const model: UtilityModel = {
    async complete(req) {
      prompts.push(req.prompt);
      if (req.prompt.includes('<task>skill_consolidate</task>')) return { text: '', json: plan, tokensIn: 1, tokensOut: 1, costUsd: 0, offline: false };
      if (req.prompt.includes('<task>skill_merge</task>')) return { text: '', json: merged, tokensIn: 1, tokensOut: 1, costUsd: 0, offline: false };
      return offlineComplete(req);
    },
  };
  return { model, prompts };
}

describe('skills: consolidation into meaningful, repeatable procedures', () => {
  let k: TestKernel;
  let org: Organization;
  let ada: Agent;

  beforeEach(() => {
    k = createTestKernel();
    org = seedOrg(k);
    ada = seedAgent(k, org.id, seedDept(k, org.id).id, 'Ada');
  });
  afterEach(() => k.dispose());

  const own = (h: Harness, name: string, body = `${BODY}\n<!-- ${name} -->\n`, active = false): Promise<Skill> =>
    h.svc.manage({ orgId: org.id, agentId: ada.id }, { action: 'create', name, description: `${name} skill`, body }).then((s) => (active ? h.svc.activate(s.id, OWNER, { force: true }) : s));
  const live = (h: Harness) => h.svc.list({ orgId: org.id, scope: 'agent', scopeId: ada.id }).map((s) => `${s.name}:${s.status}`).sort();

  it('merges overlapping skills, renames id-named ones and retires one-off write-ups, as the agent', async () => {
    const { model, prompts } = planner({
      procedures: [
        { name: 'release-build', from: ['release-run-build-lint', 'release-one-step-deploy'], reason: 'both are the release workflow' },
        { name: 'qa-smoke-test', from: ['procedure-9jqak9fc'], reason: 'it is the post-deploy smoke test' },
        { name: 'triage-bug', from: ['triage-bug'], reason: 'unchanged' },
      ],
      retire: [{ name: 'landing-footer-linkedin-link', reason: 'a write-up of one ticket' }],
    });
    const h = createHarness(k, { utility: model });
    const deploy = await own(h, 'release-one-step-deploy', undefined, true);
    await own(h, 'release-run-build-lint');
    await own(h, 'procedure-9jqak9fc');
    await own(h, 'triage-bug', undefined, true);
    await own(h, 'landing-footer-linkedin-link');

    const plan = await h.svc.consolidate({ orgId: org.id, dryRun: true });
    expect(plan).toMatchObject({ dryRun: true, offline: false });
    expect(plan.agents[0]).toMatchObject({
      agentId: ada.id, before: 5, after: 3, kept: ['triage-bug'],
      merged: [{ into: 'release-build', from: ['release-run-build-lint', 'release-one-step-deploy'] }],
      renamed: [{ from: 'procedure-9jqak9fc', to: 'qa-smoke-test' }],
      retired: [{ name: 'landing-footer-linkedin-link', reason: 'a write-up of one ticket' }],
    });
    expect(live(h)).toHaveLength(5); // a dry run changes nothing

    const done = await h.svc.consolidate({ orgId: org.id });
    expect(done.agents[0]?.errors).toEqual([]);
    // The merge of a live skill is live at once (proven content); the renamed draft stays a draft for its eval.
    expect(live(h)).toEqual(['qa-smoke-test:draft', 'release-build:active', 'triage-bug:active']);
    const merged = h.svc.list({ orgId: org.id, scope: 'agent', scopeId: ada.id }).find((s) => s.name === 'release-build')!;
    expect(merged.author).toBe(`agent:${ada.id}`);
    expect(h.svc.read(merged.id).body).toContain('1. Build.');
    expect(h.svc.read(h.svc.list({ orgId: org.id, scope: 'agent', scopeId: ada.id }).find((s) => s.name === 'qa-smoke-test')!.id).body).toContain('<!-- procedure-9jqak9fc -->');
    expect(() => h.svc.get(deploy.id)).toThrow(expect.objectContaining({ code: 'not_found' }));
    expect(k.audit.query({ action: 'skill.deleted', entityId: deploy.id })[0]?.data).toMatchObject({ reason: 'consolidated into release-build', previousStatus: 'active' });
    expect(k.audit.query({ action: 'skill.consolidated', entityId: ada.id })[0]).toMatchObject({ actor: { kind: 'agent', id: ada.id }, data: { before: 5, after: 3, merged: 1, renamed: 1, retired: 1 } });
    // The merge was written from the full bodies of what it absorbed.
    expect(prompts.find((p) => p.includes('<task>skill_merge</task>'))).toContain('<!-- release-one-step-deploy -->');
  });

  it('never retires a skill in regular successful use, never writes over a skill outside the procedure, and keeps what the plan leaves out', async () => {
    const { model } = planner({
      procedures: [{ name: 'triage-bug', from: ['bugfix'], reason: 'rename onto an existing name' }],
      retire: [{ name: 'release-smoke', reason: 'model thinks it is a one-off' }],
    });
    const h = createHarness(k, { utility: model });
    const smoke = await own(h, 'release-smoke', undefined, true);
    for (let i = 0; i < 4; i++) await h.svc.recordUsage({ orgId: org.id, runId: `run_${i}`, agentId: ada.id, skillIds: [smoke.id], success: true, costUsd: 0, steps: 3 });
    await own(h, 'bugfix');
    const triage = await own(h, 'triage-bug', 'Triage steps that must survive.', true);
    await own(h, 'weekly-digest');

    const r = await h.svc.consolidate({ orgId: org.id });
    expect(r.agents[0]?.retired).toEqual([]);
    expect(live(h)).toEqual(['bugfix:draft', 'release-smoke:active', 'triage-bug:active', 'weekly-digest:draft']);
    expect(h.svc.read(triage.id).body).toBe('Triage steps that must survive.\n');
  });

  it('offline it only applies the deterministic rules: identical copies collapse, unused id-named drafts go', async () => {
    const h = createHarness(k, { utility: { complete: async (req) => offlineComplete(req) } });
    await own(h, 'release-smoke', 'Same steps.', true);
    await own(h, 'smoke-after-release', 'Same steps.');
    await own(h, 'procedure-msmce38j');
    await own(h, 'weekly-digest');

    const r = await h.svc.consolidate({ orgId: org.id });
    expect(r.offline).toBe(true);
    expect(r.agents[0]).toMatchObject({ before: 4, after: 2, retired: [{ name: 'procedure-msmce38j' }], merged: [{ into: 'release-smoke', from: ['release-smoke', 'smoke-after-release'] }] });
    expect(live(h)).toEqual(['release-smoke:active', 'weekly-digest:draft']);
  });

  it('onlyChanged skips agents whose library is unchanged since their last consolidation', async () => {
    const { model, prompts } = planner({ procedures: [], retire: [] });
    const h = createHarness(k, { utility: model });
    await own(h, 'release-smoke');
    await own(h, 'weekly-digest');
    expect((await h.svc.consolidate({ orgId: org.id, onlyChanged: true })).agents).toHaveLength(1);
    k.clock.advance(1000);
    const calls = prompts.length;
    expect((await h.svc.consolidate({ orgId: org.id, onlyChanged: true })).agents).toHaveLength(0);
    expect(prompts).toHaveLength(calls);
    await own(h, 'triage-bug');
    expect((await h.svc.consolidate({ orgId: org.id, onlyChanged: true })).agents).toHaveLength(1);
  });

  it('a department lead evolves the department\'s shared skills through skill_manage; other members cannot', async () => {
    const h = createHarness(k);
    const bo = seedAgent(k, org.id, ada.deptId, 'Bo');
    k.sqlite.prepare('update departments set lead_agent_id = ? where id = ?').run(ada.id, ada.deptId);
    const shared = await h.svc.manage({ orgId: org.id, agentId: ada.id }, { action: 'create', scope: 'dept', name: 'deal-negotiation', description: 'Negotiate a Marketplace deal', body: BODY });
    expect(shared).toMatchObject({ scope: 'dept', scopeId: ada.deptId });
    await expect(h.svc.manage({ orgId: org.id, agentId: bo.id }, { action: 'patch', scope: 'dept', name: 'deal-negotiation', find: '1.', replace: '1. Check comps first.' }))
      .rejects.toMatchObject({ code: 'forbidden' });
    await expect(h.svc.manage({ orgId: org.id, agentId: ada.id }, { action: 'create', scope: 'dept', name: 'deal-negotiation', description: 'd', body: BODY }))
      .rejects.toThrow(/already exists in the dept scope/);
  });
});
