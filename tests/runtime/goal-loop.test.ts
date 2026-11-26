import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './harness.js';
import { OWNER, SYSTEM } from '../../src/contracts/types.js';
import { createTrackerService, goalPace } from '../../src/work/index.js';
import type { Goal } from '../../src/contracts/rows.js';

const MIN = 60_000;
const DAY = 86_400_000;

/** Goals are measured and kept moving: pace, tracker-driven progress, re-planning, deadlines and dependencies. */
describe('goal loop', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await createHarness();
  });
  afterEach(() => h.dispose());

  it('computes pace against the due date', () => {
    const now = h.k.clock.now();
    const base = { createdAt: now - 45 * DAY, due: now + 45 * DAY, startValue: 1000, targetValue: 10_000, status: 'active' } as Goal;
    expect(goalPace({ ...base, currentValue: 5600 }, now).status).toBe('on_track'); // 51% of the way at the halfway mark
    expect(goalPace({ ...base, currentValue: 3700 }, now).status).toBe('behind'); // 30%
    expect(goalPace({ ...base, currentValue: 1500 }, now).status).toBe('at_risk'); // 6%
    expect(goalPace({ ...base, currentValue: 10_000 }, now).status).toBe('achieved');
    expect(goalPace({ ...base, currentValue: 9000, due: now - DAY }, now).status).toBe('overdue');
    expect(goalPace({ ...base, targetValue: null, currentValue: null }, now).status).toBe('no_target');
  });

  it('a goal measured from a tracker follows its records and is achieved when the target is reached', () => {
    const trackers = createTrackerService(h.k, h.org);
    const deals = trackers.create(h.acme.id, {
      name: 'Deals',
      fields: [{ key: 'profit', label: 'Profit', type: 'money', rollup: 'sum' }],
      stages: [{ key: 'open', label: 'Open' }, { key: 'sold', label: 'Sold', closed: true }],
    }, OWNER);
    const goal = h.work.createGoal(h.acme.id, {
      title: 'Grow $1k to $10k', unit: '$', startValue: 1000, targetValue: 1500,
      metricSource: { trackerId: deals.slug, field: 'profit', stages: ['sold'] }, due: h.k.clock.now() + 90 * DAY,
    }, OWNER);
    expect(goal.currentValue).toBe(1000);

    const r = trackers.upsertRecord(h.acme.id, 'deals', { title: 'Generator', values: { profit: 300 } }, OWNER).record;
    expect(h.work.getGoal(h.acme.id, goal.id).currentValue).toBe(1000); // not sold yet
    trackers.upsertRecord(h.acme.id, 'deals', { id: r.id, stage: 'sold' }, OWNER);
    expect(h.work.getGoal(h.acme.id, goal.id).currentValue).toBe(1300);
    trackers.upsertRecord(h.acme.id, 'deals', { title: 'Mower', stage: 'sold', values: { profit: 250 } }, OWNER);
    const done = h.work.getGoal(h.acme.id, goal.id);
    expect(done.currentValue).toBe(1550);
    expect(done.status).toBe('achieved');
    expect(h.k.audit.query({ orgId: h.acme.id, action: 'goal.achieved' })).toHaveLength(1);

    // A tracker-measured goal refuses hand-reported values.
    expect(() => h.work.reportGoalProgress!(h.acme.id, goal.id, { currentValue: 9999 }, OWNER)).toThrow(/measured from a tracker/);
  });

  it('agents report progress on goals they own or work under; only owners and leads declare achievement', () => {
    const goal = h.work.createGoal(h.acme.id, { title: 'Signups', targetValue: 100, startValue: 0 }, OWNER);
    const ada = { kind: 'agent' as const, id: h.ada.id };
    expect(() => h.work.reportGoalProgress!(h.acme.id, goal.id, { currentValue: 10 }, ada)).toThrow(/forbidden|only on goals/);
    h.work.createIssue(h.acme.id, { title: 'Launch post', goalId: goal.id, assigneeAgentId: h.ada.id }, OWNER);
    expect(h.work.reportGoalProgress!(h.acme.id, goal.id, { currentValue: 40, note: 'Launch post brought 40' }, ada).currentValue).toBe(40);
    expect(() => h.work.reportGoalProgress!(h.acme.id, goal.id, { status: 'achieved' }, { kind: 'agent', id: h.lead.id })).toThrow(/not reached/);
    expect(h.work.reportGoalProgress!(h.acme.id, goal.id, { currentValue: 120 }, ada).status).toBe('achieved');
  });

  it('re-plans a goal whose planned work all closed without achieving it, and stops when rounds move nothing', async () => {
    const goal = h.work.createGoal(h.acme.id, { title: 'Reach 50 customers', ownerAgentId: h.lead.id, level: 'agent', startValue: 0, targetValue: 50, currentValue: 5 }, OWNER);
    const issue = h.work.createIssue(h.acme.id, { title: 'Cold outreach batch 1', goalId: goal.id, assigneeAgentId: h.lead.id }, OWNER);
    await h.drain(); // the lead works it to done; the number did not move
    expect(h.work.getIssue(h.acme.id, issue.id).status).toBe('done');
    h.calls.length = 0;

    h.k.clock.advance(31 * MIN); // the lead's heartbeat runs the goal sweep
    await h.drain();
    const replans = () => h.calls.filter((c) => c.prompt.includes('planned work is all finished'));
    expect(replans()).toHaveLength(1);
    expect(replans()[0]!.prompt).toContain('5 of 50');

    // Rounds that close without moving the number: after three, the owner is told instead.
    for (let round = 0; round < 4; round++) {
      h.k.clock.advance(13 * 60 * MIN);
      const next = h.work.createIssue(h.acme.id, { title: `Batch ${round + 2}`, goalId: goal.id }, SYSTEM);
      h.work.updateIssue(h.acme.id, next.id, { status: 'cancelled' }, OWNER);
      h.k.clock.advance(31 * MIN);
      await h.drain();
    }
    expect(h.k.audit.query({ orgId: h.acme.id, action: 'goal.replanning_requested' }).length).toBe(3);
    expect(h.k.audit.query({ orgId: h.acme.id, action: 'goal.replanning_stalled' })).toHaveLength(1);
  });

  it('takes due-soon work before higher-priority work without a deadline', () => {
    const later = h.work.createIssue(h.acme.id, { title: 'High, no deadline', assigneeAgentId: h.ada.id, priority: 1 }, OWNER);
    const soon = h.work.createIssue(h.acme.id, { title: 'Normal, due tomorrow morning', assigneeAgentId: h.ada.id, priority: 2, due: h.k.clock.now() + 12 * 3_600_000 }, OWNER);
    const order = h.work.inbox(h.acme.id, h.ada.id).issues.map((i) => i.id);
    expect(order.indexOf(soon.id)).toBeLessThan(order.indexOf(later.id));
  });

  it('a cancelled blocker releases its dependents and wakes their assignee', async () => {
    const a = h.work.createIssue(h.acme.id, { title: 'Blocker A' }, OWNER); // unassigned: nobody works it
    const b = h.work.createIssue(h.acme.id, { title: 'Dependent B', assigneeAgentId: h.ada.id, blockedBy: [a.id] }, OWNER);
    expect(h.work.inbox(h.acme.id, h.ada.id).issues.map((i) => i.id)).not.toContain(b.id);
    await h.drain();
    expect(h.calls.some((c) => c.issueId === b.id)).toBe(false);
    h.work.updateIssue(h.acme.id, a.id, { status: 'cancelled' }, OWNER);
    expect(h.work.inbox(h.acme.id, h.ada.id).issues.map((i) => i.id)).toContain(b.id);
    await h.drain();
    expect(h.calls.some((c) => c.agentId === h.ada.id && c.issueId === b.id)).toBe(true);
  });

  it('a finished blocker wakes the dependent\'s assignee right away, not at its next heartbeat', async () => {
    const a = h.work.createIssue(h.acme.id, { title: 'Blocker A', assigneeAgentId: h.lead.id }, OWNER);
    const b = h.work.createIssue(h.acme.id, { title: 'Dependent B', assigneeAgentId: h.ada.id, blockedBy: [a.id] }, OWNER);
    await h.drain(); // Lena finishes A; Ada is woken on B without any clock advance
    expect(h.work.getIssue(h.acme.id, a.id).status).toBe('done');
    expect(h.calls.some((c) => c.agentId === h.ada.id && c.issueId === b.id)).toBe(true);
  });
});
