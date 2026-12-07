import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WorkService } from '../../src/contracts/org-work.js';
import { OWNER } from '../../src/contracts/types.js';
import type { RuntimeDeps } from '../../src/runtime/types.js';
import type { RunJournal } from '../../src/runtime/journal.js';
import { settleIssue } from '../../src/runtime/settle.js';
import { GATE_FAILED } from '../../src/work/gate.js';
import { createTestKernel, type TestKernel } from '../helpers/kernel.js';
import { as, recordEvents, setup, type Fixture } from './helpers.js';

describe('waking the holder of reopened or re-sent work, and settling a run that gave its issue away', () => {
  let k: TestKernel;
  let work: WorkService;
  let f: Fixture;

  beforeEach(() => {
    k = createTestKernel();
    ({ work, f } = setup(k));
  });
  afterEach(() => k.dispose());

  it('reopening a done issue wakes its assignee; other status changes do not', () => {
    const issue = work.createIssue(f.org.id, { title: 'Script', assigneeAgentId: f.dev.id }, OWNER);
    work.updateIssue(f.org.id, issue.id, { status: 'done' }, OWNER);
    const events = recordEvents(k);
    work.updateIssue(f.org.id, issue.id, { status: 'todo' }, OWNER);
    expect(events.of('issue.reopened')).toEqual([{ orgId: f.org.id, issueId: issue.id, agentId: f.dev.id }]);
    work.updateIssue(f.org.id, issue.id, { status: 'blocked', blockedReason: 'x' }, OWNER);
    work.updateIssue(f.org.id, issue.id, { status: 'todo' }, OWNER);
    expect(events.of('issue.reopened')).toHaveLength(1);
  });

  it('assigning an open issue to the agent that holds it re-sends the assignment, unless a run is on it', () => {
    const issue = work.createIssue(f.org.id, { title: 'Script', assigneeAgentId: f.dev.id }, OWNER);
    const events = recordEvents(k);
    work.assign(f.org.id, issue.id, f.dev.id, OWNER);
    expect(events.of('issue.assigned')).toEqual([{ orgId: f.org.id, issueId: issue.id, agentId: f.dev.id }]);
    expect(work.checkout(f.org.id, issue.id, 'run_dev')).toBe(true);
    work.assign(f.org.id, issue.id, f.dev.id, OWNER);
    expect(events.of('issue.assigned')).toHaveLength(1);
  });

  it('a run that handed its issue off does not run the acceptance gate on the new holder\'s work', () => {
    const issue = work.createIssue(f.org.id, {
      title: 'Video', assigneeAgentId: f.dev.id, checks: [{ kind: 'artifact', label: 'MP4', pattern: '*.mp4' }],
    }, OWNER);
    expect(work.checkout(f.org.id, issue.id, 'run_dev')).toBe(true);
    work.handOff(f.org.id, issue.id, f.lead.id, 'Need the sign-in link.', as(f.dev, 'run_dev'));
    expect(work.checkout(f.org.id, issue.id, 'run_lead')).toBe(true); // the new holder starts at once

    const deps = { work } as unknown as RuntimeDeps;
    const journal = { recentFailures: () => 0 } as unknown as RunJournal;
    settleIssue(k, deps, journal, { orgId: f.org.id, issueId: issue.id, runId: 'run_dev', agent: f.dev, outcome: 'completed', finalText: 'Handed off.', errorMessage: null });

    expect(k.audit.query({ orgId: f.org.id, issueId: issue.id, action: GATE_FAILED })).toHaveLength(0);
    expect(work.getIssue(f.org.id, issue.id)).toMatchObject({ assigneeAgentId: f.lead.id, status: 'in_progress', checkoutLock: 'run_lead' });
  });
});
