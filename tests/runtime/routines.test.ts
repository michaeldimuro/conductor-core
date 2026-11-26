import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './harness.js';
import { createTasksToolProvider } from '../../src/work/index.js';
import type { ToolCallContext } from '../../src/contracts/tools.js';
import type { Agent } from '../../src/contracts/rows.js';
import { OWNER } from '../../src/contracts/types.js';

const HOUR = 3_600_000;

describe('routines and one-off scheduled runs', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await createHarness();
  });
  afterEach(() => h.dispose());

  const promptsSeen = () => h.calls.map((c) => JSON.stringify(c)).join('\n');

  it('a one-off wakes its agent at the set time with the instructions, then is gone', async () => {
    const r = h.routines.create(h.acme.id, { kind: 'once', agentId: h.ada.id, title: 'Check launch metrics', prompt: 'Compare signups with last week.', runAt: h.k.clock.now() + 2 * HOUR }, OWNER);
    expect(r.nextRunAt).toBe(r.runAt);

    await h.drain();
    expect(h.calls).toHaveLength(0);

    h.k.clock.advance(2 * HOUR + 1000);
    await h.drain();
    expect(h.calls.length).toBeGreaterThan(0);
    expect(promptsSeen()).toContain('Compare signups with last week.');
    expect(h.routines.list(h.acme.id)).toHaveLength(0);
    expect(h.k.audit.query({ orgId: h.acme.id, action: 'routine.fired' })).toHaveLength(1);
  });

  it('a recurring routine fires and moves to its next time; paused it does not fire', async () => {
    const r = h.routines.create(h.acme.id, { kind: 'recurring', agentId: h.lead.id, title: 'Weekly report', prompt: 'Write the weekly report.', cron: '0 * * * *' }, OWNER);
    const first = r.nextRunAt!;
    h.k.clock.set(first + 1000);
    await h.drain();
    const after = h.routines.get(h.acme.id, r.id);
    expect(after.runCount).toBe(1);
    expect(after.lastRunAt).toBe(first + 1000);
    expect(after.nextRunAt).toBeGreaterThan(first + 1000);
    expect(promptsSeen()).toContain('Write the weekly report.');

    const paused = h.routines.update(h.acme.id, r.id, { status: 'paused' }, OWNER);
    expect(paused.nextRunAt).toBeNull();
    h.k.clock.advance(3 * HOUR);
    await h.drain();
    expect(h.routines.get(h.acme.id, r.id).runCount).toBe(1);

    const resumed = h.routines.update(h.acme.id, r.id, { status: 'active' }, OWNER);
    expect(resumed.nextRunAt).toBeGreaterThan(h.k.clock.now());
  });

  it('validates schedules', () => {
    const now = h.k.clock.now();
    expect(() => h.routines.create(h.acme.id, { kind: 'once', agentId: h.ada.id, title: 'x', runAt: now - 1 }, OWNER)).toThrow(/future/);
    expect(() => h.routines.create(h.acme.id, { kind: 'once', agentId: h.ada.id, title: 'x', runAt: now + 400 * 24 * HOUR }, OWNER)).toThrow(/year/);
    expect(() => h.routines.create(h.acme.id, { kind: 'recurring', agentId: h.ada.id, title: 'x', cron: 'not a cron at all' }, OWNER)).toThrow(/cron/);
    expect(() => h.routines.create(h.acme.id, { kind: 'recurring', agentId: h.ada.id, title: 'x' }, OWNER)).toThrow(/cron/);
  });

  describe('agent tools', () => {
    const ctxOf = (a: Agent): ToolCallContext => ({
      orgId: h.acme.id, agentId: a.id, deptId: a.deptId, runId: 'run_test', issueId: null, autonomyLevel: a.autonomyLevel, workspacePath: '/tmp',
    } as ToolCallContext);
    const tools = () => createTasksToolProvider(h.k, { work: h.work, org: h.org, approvals: h.governance.approvals, routines: h.routines });
    const text = (r: { content: Array<{ type: string; text?: string }> }) => r.content.map((c) => c.text ?? '').join('');

    it('an agent schedules itself and a teammate; recurring needs autonomy 2', async () => {
      const t = tools();
      const at = new Date(h.k.clock.now() + 24 * HOUR).toISOString();
      const mine = await t.call(ctxOf(h.ada), 'schedule_run', { title: 'Follow up', instructions: 'Check the reply.', at });
      expect(mine.isError).toBeFalsy();
      const other = await t.call(ctxOf(h.ada), 'schedule_run', { title: 'Remind Lena', instructions: 'Review the draft.', at, agent: h.lead.slug });
      expect(other.isError).toBeFalsy();
      expect(h.routines.list(h.acme.id).map((r) => r.agentId).sort()).toEqual([h.ada.id, h.lead.id].sort());

      const recurring = await t.call(ctxOf(h.ada), 'schedule_run', { title: 'Daily', instructions: 'x', cron: '0 9 * * *' });
      expect(recurring.isError).toBe(true);
      expect(text(recurring)).toMatch(/autonomy 2/);

      const tooOften = await t.call(ctxOf(h.lead), 'schedule_run', { title: 'Spam', instructions: 'x', cron: '*/5 * * * *' });
      expect(tooOften.isError).toBe(true);
      const ok = await t.call(ctxOf(h.lead), 'schedule_run', { title: 'Daily', instructions: 'x', cron: '0 9 * * *' });
      expect(ok.isError).toBeFalsy();

      const listed = JSON.parse(text(await t.call(ctxOf(h.ada), 'list_schedules', {}))) as { schedules: Array<{ id: string }> };
      expect(listed.schedules).toHaveLength(2); // its own one-off and the one it set for Lena
      const cancel = await t.call(ctxOf(h.ada), 'cancel_schedule', { id: listed.schedules[0]!.id });
      expect(cancel.isError).toBeFalsy();
    });

    it('an agent cannot cancel a routine that neither wakes it nor was made by it', async () => {
      const r = h.routines.create(h.acme.id, { kind: 'recurring', agentId: h.lead.id, title: 'Owner routine', cron: '0 9 * * *' }, OWNER);
      const res = await tools().call(ctxOf(h.ada), 'cancel_schedule', { id: r.id });
      expect(res.isError).toBe(true);
      expect(h.routines.list(h.acme.id)).toHaveLength(1);
    });
  });
});
