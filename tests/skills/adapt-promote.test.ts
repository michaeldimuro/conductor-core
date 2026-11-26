import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { evalCases, skills, skillUsages, skillVersions } from '../../src/db/schema/index.js';
import { createTestKernel, seedAgent, seedDept, seedOrg, type TestKernel } from '../helpers/kernel.js';
import { OWNER } from '../../src/contracts/types.js';
import type { Agent, Department, Organization, Skill } from '../../src/contracts/rows.js';
import { BODY, WIN, createHarness, fakeRunner, git, seedIssue, setLead, setPolicies, type Harness } from './helpers.js';

const DAY = 24 * 60 * 60 * 1000;

describe('skills: adapt, retire and promote', () => {
  let k: TestKernel;
  let h: Harness;
  let org: Organization;
  let eng: Department;
  let ops: Department;
  let ada: Agent;
  let lena: Agent;
  let omar: Agent;

  const agentActor = (a: Agent, runId?: string) => ({ kind: 'agent' as const, id: a.id, runId });
  const activeOwn = (name = 'stripe-export', owner = ada): Promise<Skill> =>
    h.svc.manage({ orgId: org.id, agentId: owner.id, runId: 'run_c' }, { action: 'create', name, description: `${name} skill`, body: BODY }).then((s) => h.svc.activate(s.id, OWNER, { force: true }));
  /** An agent patch of a live skill is a candidate; the owner force-activates it so the new version is in use. */
  const patchLive = async (name: string, body: string, runId?: string, owner = ada): Promise<Skill> => {
    const live = await h.svc.manage({ orgId: org.id, agentId: owner.id, runId }, { action: 'patch', name, body });
    return h.svc.activate(live.id, OWNER, { force: true });
  };
  const use = (skill: Skill, n: number, outcome: { success: boolean | null; humanEdited?: boolean }) =>
    Array.from({ length: n }).reduce<Promise<void>>(
      (p, _x, i) => p.then(() => h.svc.recordUsage({ orgId: org.id, runId: `run_${k.clock.now()}_${i}`, agentId: ada.id, skillIds: [skill.id], costUsd: 0.01, steps: 3, ...outcome })),
      Promise.resolve(),
    );
  const names = (a: Agent) => h.svc.resolveForAgent(org.id, a.id).map((s) => `${s.name}@${s.scope}`);

  beforeEach(() => {
    k = createTestKernel();
    org = seedOrg(k);
    eng = seedDept(k, org.id, 'Engineering');
    ops = seedDept(k, org.id, 'Operations');
    ada = seedAgent(k, org.id, eng.id, 'Ada');
    lena = seedAgent(k, org.id, eng.id, 'Lena', { autonomyLevel: 3 });
    omar = seedAgent(k, org.id, ops.id, 'Omar');
    setLead(k, eng.id, lena.id);
    h = createHarness(k);
  });
  afterEach(() => k.dispose());

  it('auto-reverts a version whose success rate regressed by ≥ 20 points after 5 uses', async () => {
    const v1 = await activeOwn();
    await use(v1, 5, { success: true });
    expect(h.svc.get(v1.id)).toMatchObject({ useCount: 5, successCount: 5, lastUsedAt: k.clock.now() });
    const v2 = await patchLive(v1.name, 'A worse procedure.', 'run_p');
    expect(v2).toMatchObject({ version: 2, status: 'active' });

    await use(v2, 3, { success: true });
    await use(v2, 1, { success: false });
    await use(v2, 3, { success: null }); // ungraded runs do not count toward the 5
    expect(h.svc.get(v1.id).version).toBe(2);

    const changed = k.bus.once('skill.changed', (e) => e.skillId === v1.id);
    await use(v2, 1, { success: false }); // 5 graded uses at 60% vs 100% before
    expect(await changed).toMatchObject({ skillId: v1.id, status: 'active' });
    const reverted = h.svc.get(v1.id);
    expect(reverted).toMatchObject({ version: 3, status: 'active', contentHash: v1.contentHash, useCount: 13, successCount: 8 });
    expect(h.svc.read(v1.id).body).toBe(BODY);
    expect(h.svc.history(v1.id)[0]).toMatchObject({ version: 3, author: 'system', message: 'auto-revert stripe-export v2 → v1 (success_rate_regressed)' });
    expect(git(k, 'log', '-1', '--format=%an|%s')).toBe('system|skill(agent/stripe-export): revert v3\n');
    const [audit] = k.audit.query({ orgId: org.id, action: 'skill.reverted', entityId: v1.id });
    expect(audit).toMatchObject({ actor: { kind: 'system' }, data: { fromVersion: 2, restoredVersion: 1, newVersion: 3, reason: 'success_rate_regressed', currentRate: 60, previousRate: 100 } });
    expect(k.audit.query({ action: 'skill.changed', entityId: v1.id })[0]?.data).toMatchObject({ change: 'revert', restoredVersion: 1 });

    // the restored version starts with a clean slate: it is not reverted again
    await use(reverted, 6, { success: false });
    expect(h.svc.get(v1.id).version).toBe(3);
  });

  it('does not revert on a small dip, but does when humans keep editing the output', async () => {
    const v1 = await activeOwn();
    await use(v1, 4, { success: true });
    await use(v1, 1, { success: false }); // 80%
    const v2 = await patchLive(v1.name, 'Slightly different.');
    await use(v2, 3, { success: true });
    await use(v2, 1, { success: false });
    await use(v2, 1, { success: true }); // 4/5 = 80% vs 80% before
    await use(v2, 1, { success: false }); // 4/6 = 67%: a 13-point dip is tolerated
    expect(h.svc.get(v1.id).version).toBe(2);
    await use(v2, 1, { success: false }); // 4/7 = 57%: 23 points down → reverted
    expect(h.svc.get(v1.id).version).toBe(3);

    const other = await activeOwn('weekly-report');
    await use(other, 5, { success: true, humanEdited: true }); // version 1 has nothing to fall back to
    expect(h.svc.get(other.id).version).toBe(1);
    const o2 = await patchLive('weekly-report', 'New template.');
    await use(o2, 4, { success: true }); // 100% success, 80% before → no regression
    expect(h.svc.get(other.id).version).toBe(2);
    await use(o2, 2, { success: true, humanEdited: true });
    expect(h.svc.get(other.id).version).toBe(2);
    await use(o2, 1, { success: true, humanEdited: true }); // 3 of the last 5 outcomes were human-edited
    expect(h.svc.get(other.id)).toMatchObject({ version: 3, status: 'active', contentHash: other.contentHash });
    expect(k.audit.query({ action: 'skill.reverted', entityId: other.id })[0]?.data).toMatchObject({ reason: 'human_edited_outcomes', edited: 3 });
  });

  it('deletes skills unused for 60 days; deleted skills leave the index, disk and database', async () => {
    const used = await activeOwn('used');
    const idle = await activeOwn('idle');
    const draft = await h.svc.manage({ orgId: org.id, agentId: ada.id }, { action: 'create', name: 'old-draft', description: 'never finished', body: BODY });
    const quarantined = await h.svc.manage({ orgId: org.id, agentId: ada.id }, { action: 'create', name: 'bad', description: 'bad', body: 'sudo make install' });
    expect(quarantined.status).toBe('quarantined');

    // An agent's draft that never went live is retired after two weeks; live skills get 60 days.
    k.clock.advance(13 * DAY);
    expect(await h.svc.retireStale()).toEqual([]);
    k.clock.advance(1 * DAY);
    expect(await h.svc.retireStale()).toEqual([draft.id]);
    expect(k.audit.query({ action: 'skill.deleted', entityId: draft.id })[0]).toMatchObject({ data: { reason: 'unproven_draft', previousStatus: 'draft' } });
    expect(() => h.svc.get(draft.id)).toThrow(expect.objectContaining({ code: 'not_found' }));
    expect(existsSync(draft.path)).toBe(false);

    k.clock.advance(45 * DAY);
    expect(await h.svc.retireStale()).toEqual([]);
    await use(used, 1, { success: true });
    k.clock.advance(2 * DAY);
    expect(names(ada)).toEqual(['idle@agent', 'used@agent']);

    const events: string[] = [];
    k.bus.on('skill.changed', (e) => void events.push(`${e.skillId}:${e.status}`));
    const retired = await h.svc.retireStale();
    expect(retired).toEqual([idle.id]);
    expect(events).toEqual([`${idle.id}:deleted`]);
    expect(() => h.svc.get(idle.id)).toThrow(expect.objectContaining({ code: 'not_found' }));
    expect(existsSync(idle.path)).toBe(false);
    expect(k.db.select().from(skillVersions).where(eq(skillVersions.skillId, idle.id)).all()).toEqual([]);
    expect(k.db.select().from(skillUsages).where(eq(skillUsages.skillId, idle.id)).all()).toEqual([]);
    expect(h.svc.get(quarantined.id).status).toBe('quarantined');
    expect(names(ada)).toEqual(['used@agent']);
    expect(k.audit.query({ action: 'skill.deleted', entityId: idle.id })[0]).toMatchObject({ actor: { kind: 'system' }, data: { reason: 'unused_60_days', previousStatus: 'active' } });

    // the deletion is one git commit, so the content stays recoverable from history
    expect(git(k, 'log', '--format=%s', '--all')).toContain(`skill(agent/idle): delete`);

    // last_used_at wins over updated_at; an explicit `now` is honoured
    expect(await h.svc.retireStale(k.clock.now() + 57 * DAY)).toEqual([]);
    expect(await h.svc.retireStale(k.clock.now() + 58 * DAY)).toEqual([used.id]);
  });

  it('deletes skills left in the old deprecated status the next time retirement runs', async () => {
    const old = await activeOwn('old-procedure');
    await h.svc.addEvalCase?.(old.id, { prompt: 'do the thing', criteria: 'it was done' }, OWNER);
    k.db.update(skills).set({ status: 'deprecated' as never }).where(eq(skills.id, old.id)).run();

    expect(await h.svc.retireStale()).toEqual([old.id]);
    expect(() => h.svc.get(old.id)).toThrow(expect.objectContaining({ code: 'not_found' }));
    expect(existsSync(old.path)).toBe(false);
    expect(k.db.select().from(evalCases).where(eq(evalCases.skillId, old.id)).all()).toEqual([]);
    expect(k.audit.query({ action: 'skill.deleted', entityId: old.id })[0]).toMatchObject({ data: { reason: 'deprecated status removed', previousStatus: 'deprecated' } });
  });

  it('deletes a skill on request: only those who may edit it, and it is gone for good', async () => {
    const own = await activeOwn('to-remove');
    await expect(h.svc.delete(own.id, agentActor(omar))).rejects.toMatchObject({ code: 'forbidden' });
    expect(h.svc.get(own.id).status).toBe('active');
    expect(await h.svc.delete(own.id, agentActor(ada), 'obsolete')).toMatchObject({ id: own.id, name: 'to-remove' });
    expect(() => h.svc.get(own.id)).toThrow(expect.objectContaining({ code: 'not_found' }));
    expect(existsSync(own.path)).toBe(false);
    expect(names(ada)).not.toContain('to-remove@agent');
    // the name is free again
    expect(await activeOwn('to-remove')).toMatchObject({ name: 'to-remove', version: 1 });
  });

  it('promotes to the department: humans, the department lead and the owning agent directly, other agents not', async () => {
    const skill = await activeOwn();
    await expect(h.svc.promote(skill.id, 'dept', agentActor(omar))).rejects.toMatchObject({ code: 'forbidden' });
    await expect(h.svc.promote(skill.id, 'agent', OWNER)).rejects.toMatchObject({ code: 'validation' });
    const draft = await h.svc.manage({ orgId: org.id, agentId: ada.id }, { action: 'create', name: 'wip', description: 'wip', body: BODY });
    await expect(h.svc.promote(draft.id, 'dept', OWNER)).rejects.toMatchObject({ code: 'conflict' });

    const { skill: dept, approval } = await h.svc.promote(skill.id, 'dept', agentActor(lena, 'run_lead'));
    expect(approval).toBeUndefined();
    expect(dept).toMatchObject({ scope: 'dept', scopeId: eng.id, orgId: org.id, name: 'stripe-export', status: 'active', version: 1, author: `agent:${ada.id}`, source: `promoted:${skill.id}`, contentHash: skill.contentHash });
    expect(dept?.id).not.toBe(skill.id); // its own row and folder
    expect(dept?.path).toBe(join(k.paths.deptSkills(org.slug, eng.slug), 'stripe-export'));
    expect(git(k, 'log', '-1', '--format=%an|%s|%(trailers:key=Conductor-Run,valueonly,separator=)')).toBe(`agent:${lena.id}|skill(dept/stripe-export): promote v1|run_lead\n`);
    expect(names(lena)).toEqual(['stripe-export@dept']);
    expect(names(ada)).toEqual(['stripe-export@agent']); // narrowest wins
    expect(names(omar)).toEqual([]);
    expect(k.audit.query({ action: 'skill.promoted', entityId: skill.id })[0]?.data).toMatchObject({ fromScope: 'agent', toScope: 'dept', toSkillId: dept?.id });

    // the owning agent spreads its own improvement itself: a new version of the department copy
    await patchLive('stripe-export', 'Improved.');
    const again = await h.svc.promote(skill.id, 'dept', agentActor(ada));
    expect(again.approval).toBeUndefined();
    expect(again.skill).toMatchObject({ id: dept?.id, version: 2, status: 'active' });
    expect(h.svc.loadBody(org.id, lena.id, 'stripe-export')).toBe('Improved.\n');

    // the agent's byte-identical copy is now superseded by the department one
    expect(await h.svc.retireStale()).toEqual([skill.id]);
    expect(names(ada)).toEqual(['stripe-export@dept']);
  });

  it('org promotion by the owning agent is direct; global stays the owner\'s library', async () => {
    const skill = await activeOwn();
    await expect(h.svc.promote(skill.id, 'org', agentActor(omar))).rejects.toMatchObject({ code: 'forbidden' });

    const direct = await h.svc.promote(skill.id, 'org', agentActor(ada, 'run_9'));
    expect(direct.approval).toBeUndefined();
    expect(direct.skill).toMatchObject({ scope: 'org', scopeId: org.id, name: 'stripe-export', status: 'active', author: `agent:${ada.id}` });
    expect(h.approvals.all).toHaveLength(0);
    expect(names(omar)).toEqual(['stripe-export@org']);
    expect(k.audit.query({ action: 'skill.promoted', entityId: skill.id })[0]?.data).toMatchObject({ toScope: 'org' });

    // global is shared by every org: agents never write into it, and no approval is filed for them
    await expect(h.svc.promote(skill.id, 'global', agentActor(ada))).rejects.toMatchObject({ code: 'forbidden' });
    expect(h.approvals.all).toHaveLength(0);
    const owner = await h.svc.promote(skill.id, 'global', OWNER);
    expect(owner.skill).toMatchObject({ scope: 'global', orgId: null, scopeId: null, status: 'active' });
    expect(owner.skill?.path).toBe(join(k.paths.globalSkills, 'stripe-export'));
  });

  it('an owner who re-gates promote_skill (extraGated) gets an approval, executed on approval.decided and bound to the reviewed content', async () => {
    setPolicies(k, org.id, { extraGated: ['promote_skill'] });
    const skill = await activeOwn();
    const first = await h.svc.promote(skill.id, 'org', agentActor(ada, 'run_9'));
    expect(first.skill).toBeUndefined();
    expect(first.approval).toMatchObject({ orgId: org.id, kind: 'promote_skill', status: 'pending', requesterAgentId: ada.id, runId: 'run_9', payload: { skillId: skill.id, toScope: 'org', contentHash: skill.contentHash } });
    expect((await h.svc.promote(skill.id, 'org', agentActor(ada))).approval?.id).toBe(first.approval?.id); // no duplicate request

    const promoted = k.bus.once('skill.changed', (e) => e.skillId !== skill.id, 5000);
    h.approvals.decide(org.id, first.approval!.id, 'approved', OWNER);
    const event = await promoted;
    await h.svc.diff(skill.id, 0, 1); // drains the serialized queue
    expect(h.svc.get(event.skillId)).toMatchObject({ scope: 'org', status: 'active' });
    expect(k.audit.query({ action: 'skill.promoted', entityId: skill.id })[0]?.data).toMatchObject({ toScope: 'org', approvalId: first.approval?.id, approvedBy: 'owner' });

    // bound to the content that was reviewed
    const dept = await h.svc.promote(skill.id, 'dept', agentActor(ada));
    await patchLive('stripe-export', 'Changed after the request.');
    h.approvals.decide(org.id, dept.approval!.id, 'approved', OWNER);
    await h.svc.diff(skill.id, 0, 1);
    expect(h.svc.list({ orgId: org.id, scope: 'dept' })).toEqual([]);
    expect(k.audit.query({ action: 'skill.promotion_skipped', entityId: skill.id })[0]?.data).toMatchObject({ reason: 'skill changed after the approval was requested' });
  });

  it('honours the org policy: department promotion can be automatic on an eval win', async () => {
    // deptSkillPromotion: 'auto' → an eval win that activates the skill also lands it in the department
    setPolicies(k, org.id, { deptSkillPromotion: 'auto' });
    h.svc.setEvalRunner(fakeRunner('triage', WIN));
    const issueId = seedIssue(k, org.id, 'Triage the bug queue');
    const mine = await h.svc.manage({ orgId: org.id, agentId: ada.id, runId: 'run_t', issueId }, { action: 'create', name: 'triage', description: 'Triage bugs', body: BODY });
    expect(h.svc.list({ orgId: org.id, scope: 'dept' })).toEqual([]);
    await h.svc.evaluate(mine.id);
    await h.svc.activate(mine.id, agentActor(ada));
    const [auto] = h.svc.list({ orgId: org.id, scope: 'dept' });
    expect(auto).toMatchObject({ name: 'triage', scopeId: eng.id, status: 'active', source: `promoted:${mine.id}`, evalScore: h.svc.get(mine.id).evalScore });
    expect(h.svc.history(auto!.id)[0]).toMatchObject({ author: 'system', eval: { passed: true } });
    expect(names(lena)).toContain('triage@dept');

    // under the default ('lead') policy nothing is promoted automatically
    setPolicies(k, org.id, {});
    h.svc.setEvalRunner(fakeRunner('notes', WIN));
    const notes = await h.svc.manage({ orgId: org.id, agentId: ada.id, issueId }, { action: 'create', name: 'notes', description: 'Take notes', body: BODY });
    await h.svc.evaluate(notes.id);
    await h.svc.activate(notes.id, agentActor(ada));
    expect(h.svc.list({ orgId: org.id, scope: 'dept' }).map((s) => s.name)).toEqual(['triage']);
  });

  it('enforces who may edit each scope', async () => {
    const input = (scope: 'global' | 'org' | 'dept' | 'agent', scopeId: string | null) => ({ scope, scopeId, name: 'guide', description: 'Guide', body: BODY, status: 'active' as const });
    await expect(h.svc.upsert(null, input('global', null), agentActor(lena))).rejects.toMatchObject({ code: 'forbidden' });
    await expect(h.svc.upsert(org.id, input('org', null), agentActor(ada))).rejects.toMatchObject({ code: 'forbidden' });
    await expect(h.svc.upsert(org.id, input('dept', eng.id), agentActor(ada))).rejects.toMatchObject({ code: 'forbidden' });
    await expect(h.svc.upsert(org.id, input('dept', ops.id), agentActor(lena))).rejects.toMatchObject({ code: 'forbidden' });
    await expect(h.svc.upsert(org.id, input('agent', ada.id), agentActor(omar))).rejects.toMatchObject({ code: 'forbidden' });
    // the lead may write department and org skills, but an agent write never lands active
    expect(await h.svc.upsert(org.id, input('dept', eng.id), agentActor(lena))).toMatchObject({ status: 'draft', author: `agent:${lena.id}` });
    expect(await h.svc.upsert(org.id, input('org', null), agentActor(lena))).toMatchObject({ status: 'draft', scopeId: org.id });
    const own = await h.svc.upsert(org.id, input('agent', ada.id), OWNER);
    expect(own).toMatchObject({ status: 'active', author: 'human' });
    await expect(h.svc.setStatus(own.id, 'quarantined', agentActor(omar))).rejects.toMatchObject({ code: 'forbidden' });
    expect((await h.svc.setStatus(own.id, 'quarantined', agentActor(ada))).status).toBe('quarantined');
    await expect(h.svc.setStatus(own.id, 'active', agentActor(ada))).rejects.toMatchObject({ code: 'policy_denied' }); // eval gate
    expect((await h.svc.setStatus(own.id, 'draft', OWNER)).status).toBe('draft');
    expect(() => h.svc.get('skl_missing')).toThrow(expect.objectContaining({ code: 'not_found' }));
    await expect(h.svc.rollback(own.id, 7, OWNER)).rejects.toMatchObject({ code: 'not_found' });
    await expect(h.svc.diff(own.id, 1, 9)).rejects.toMatchObject({ code: 'not_found' });
  });
});
