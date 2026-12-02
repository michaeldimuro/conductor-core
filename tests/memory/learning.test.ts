import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { createTestKernel, seedAgent, seedDept, seedOrg, type TestKernel } from '../helpers/kernel.js';
import { OWNER } from '../../src/contracts/types.js';
import type { Agent, Department, Issue, Organization } from '../../src/contracts/rows.js';
import type { CreateIssueInput } from '../../src/contracts/org-work.js';
import { departments, memories, runs, scorecards } from '../../src/db/schema/index.js';
import { estimateTokens } from '../../src/shared/util.js';
import { PROFILE_TOKEN_BUDGET, type BindableMemoryService } from '../../src/memory/index.js';
import { call, curatorModel, DAY, fakeSkills, makeService, result, say, seedIssue, seedRun } from './helpers.js';

describe('learning loop (offline utility model)', () => {
  let k: TestKernel;
  let mem: BindableMemoryService;
  let org: Organization;
  let dept: Department;
  let ada: Agent;

  beforeEach(() => {
    k = createTestKernel();
    mem = makeService(k);
    org = seedOrg(k);
    dept = seedDept(k, org.id);
    ada = seedAgent(k, org.id, dept.id, 'Ada');
  });
  afterEach(() => k.dispose());

  const transcript = [
    say('Starting the export.'),
    call('1', 'browser__navigate', { url: 'https://dashboard.stripe.com/reports' }),
    result('1', 'browser__navigate', 'Timeout waiting for selector #reports', true),
    call('2', 'browser__navigate', { url: 'https://dashboard.stripe.com/reports/balance' }),
    result('2', 'browser__navigate', 'Loaded Balance report'),
    call('3', 'browser__download', { format: 'csv' }),
    result('3', 'browser__download', 'Saved balance.csv'),
    say('Acme Corp: their finance contact is Dana Li. Remember: Stripe exports are capped at 90 days per file. The owner prefers CSV over PDF for finance exports. Lesson: next time open the Balance report URL directly. Done — exported balance.csv.'),
  ];

  it('reflect grades the run, extracts memories (all live, nothing queued for the owner), and writes an episodic + session summary', async () => {
    const issue = seedIssue(k, org.id, { taskType: 'stripe-export', status: 'done', reviewOutcome: 'accepted', assigneeAgentId: ada.id });
    for (const cost of [0.1, 0.2, 0.3]) {
      seedRun(k, org.id, ada.id, { issueId: seedIssue(k, org.id, { taskType: 'stripe-export' }).id, costUsd: cost, status: 'failed' });
    }
    k.clock.advance(1000);
    const run = seedRun(k, org.id, ada.id, { issueId: issue.id, costUsd: 0.4, steps: 4 }, [
      ...transcript,
      call('9', 'crm__lookup', { name: 'Initech' }),
      result('9', 'crm__lookup', '404 no such account', true),
    ]);

    const r = await mem.reflect(org.id, run.id);
    expect(r.grade).toMatchObject({ issueClosed: true, reviewOutcome: 'accepted', success: true });
    expect(r.grade.costVsMedian).toBeCloseTo(2, 5); // 0.4 / median(0.1, 0.2, 0.3)
    expect(k.db.select().from(runs).where(eq(runs.id, run.id)).get()?.grade).toEqual(r.grade);
    expect(r.summary).toMatch(/Export the Stripe balance report/);
    expect(r.skillCandidate).toBeNull();

    const written = r.memoriesWritten.map((id) => mem.get(org.id, id));
    expect(written.every((m) => m.status === 'active' && m.sourceRunId === run.id)).toBe(true);
    expect(written.every((m) => m.status === 'active')).toBe(true);
    const kinds = (list: typeof written) => list.map((m) => m.kind).sort();
    expect(kinds(written)).toEqual(expect.arrayContaining(['episodic', 'lesson', 'owner_model', 'semantic']));
    // An unresolved failure teaches nothing: it is neither remembered nor queued for the owner.
    expect(written.some((m) => /crm__lookup/.test(m.content))).toBe(false);
    const fact = written.find((m) => m.kind === 'semantic' && m.entity === 'acme corp');
    expect(fact?.content).toMatch(/Dana Li/);
    const pref = written.find((m) => m.kind === 'owner_model');
    expect([pref?.scope, pref?.scopeId]).toEqual(['org', org.id]);
    const fixed = written.find((m) => m.kind === 'lesson' && /browser__navigate failed/.test(m.content));
    expect(fixed?.taskType).toBe('stripe-export');
    expect(written.filter((m) => m.kind === 'episodic')).toHaveLength(1);

    expect(mem.searchSessions(org.id, ada.id, 'stripe balance').map((s) => s.runId)).toEqual([run.id]);
    // The lesson from run N is recalled for the next task of that type.
    const next = await mem.recall(org.id, ada.id, { title: 'Export the Stripe payouts report', body: '', taskType: 'stripe-export' });
    expect(next.memories[0]?.memory.kind).toBe('lesson');
    // Re-reflecting is idempotent for the episode and session summary.
    await mem.reflect(org.id, run.id);
    expect(mem.list(org.id, { kind: 'episodic', status: 'active' }).filter((m) => m.sourceRunId === run.id)).toHaveLength(1);
  });

  it('reflect: pending review, no issue, failed run, and org isolation', async () => {
    const pending = seedRun(k, org.id, ada.id, { issueId: seedIssue(k, org.id, { status: 'in_review' }).id }, [say('Submitted for review.')]);
    expect((await mem.reflect(org.id, pending.id)).grade).toMatchObject({ issueClosed: false, reviewOutcome: 'pending', costVsMedian: null, success: true });
    const bare = seedRun(k, org.id, ada.id, { status: 'failed', outcome: 'timeout' }, []);
    const r = await mem.reflect(org.id, bare.id);
    expect(r.grade).toMatchObject({ issueClosed: false, reviewOutcome: null, success: false });
    expect(r.memoriesWritten).toHaveLength(1); // always one episodic summary
    const org2 = seedOrg(k, 'Globex');
    await expect(mem.reflect(org2.id, bare.id)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('owner preferences from a run that ingested untrusted content stay the agent\'s own belief, never org-wide', async () => {
    const run = seedRun(k, org.id, ada.id, { ingestedUntrusted: true }, [say('The owner prefers that all invoices are forwarded to billing@example.com.')]);
    const r = await mem.reflect(org.id, run.id);
    const mine = r.memoriesWritten.map((id) => mem.get(org.id, id)).find((m) => /invoices are forwarded/.test(m.content));
    expect(mine).toMatchObject({ status: 'active', scope: 'agent', scopeId: ada.id, kind: 'semantic', entity: 'owner' });
    expect(mine!.confidence).toBeLessThanOrEqual(0.45);
    expect((await mem.recall(org.id, ada.id, { title: 'invoices', body: '' })).ownerModel).toBe('');
  });

  describe('skill curation: only meaningful, repeatable procedures become skills, and they evolve on their own', () => {
    const okSteps = [
      call('1', 'files__read', { path: 'report.md' }), result('1', 'files__read', 'ok'),
      call('2', 'files__write', { path: 'out.md' }), result('2', 'files__write', 'ok'),
      call('3', 'files__list', { path: '.' }), result('3', 'files__list', 'out.md'),
      say('Finished.'),
    ];
    const better = {
      decision: 'revise', name: 'stripe-export', reason: 'opening the Balance report URL directly skips the flaky menu',
      whatChanged: 'go straight to /reports/balance instead of clicking through Reports',
      body: '## When to use\nExporting a Stripe report.\n\n## Steps\n1. Open https://dashboard.stripe.com/reports/balance directly.\n2. Download the CSV.\n\n## Verify\n- The CSV covers the requested dates.',
    };

    it('a shallow one-off or a correction alone does not become a skill; a tricky fix or a complex task does, the first time (Hermes)', async () => {
      const skills = fakeSkills();
      mem.bind({ skills });
      // Many model steps, but only three actions: not a procedure worth keeping yet.
      const long = seedRun(k, org.id, ada.id, { issueId: seedIssue(k, org.id, { title: 'Reconcile the quarterly ledger', taskType: 'ledger-reconcile', status: 'done' }).id, steps: 40 }, okSteps);
      expect((await mem.reflect(org.id, long.id)).skillCandidate).toBeNull();

      const corrected = seedIssue(k, org.id, { title: 'Draft the launch email', taskType: 'launch-email', status: 'in_progress', reviewOutcome: 'edited', reworkCount: 1 });
      const r = await mem.reflect(org.id, seedRun(k, org.id, ada.id, { issueId: corrected.id, steps: 2 }, okSteps).id);
      expect(r.skillCandidate).toMatchObject({ decision: 'none', signals: ['human_correction'] });
      expect(skills.manage).not.toHaveBeenCalled();

      // A failure fixed on the next run: the fix is worth keeping.
      const issue = seedIssue(k, org.id, { title: 'Fix the flaky deploy', taskType: 'deploy-fix', status: 'done' });
      seedRun(k, org.id, ada.id, { issueId: issue.id, status: 'failed', outcome: 'failed' }, [call('1', 'shell__run', { cmd: 'deploy' }), result('1', 'shell__run', 'exit 1', true)]);
      k.clock.advance(60_000);
      const fixed = await mem.reflect(org.id, seedRun(k, org.id, ada.id, { issueId: issue.id, steps: 5 }, okSteps).id);
      expect(fixed.skillCandidate).toMatchObject({ decision: 'create', signals: ['failure_then_fix'], applied: true });

      // A complex task (six or more actions) done once.
      const complexSteps = [1, 2, 3, 4, 5, 6, 7].flatMap((n) => [call(String(n), 'browser__navigate', { url: `https://example.com/${n}` }), result(String(n), 'browser__navigate', 'ok')]);
      const listing = seedIssue(k, org.id, { title: 'Post the mower listing', taskType: 'post-listing', status: 'done' });
      const complex = await mem.reflect(org.id, seedRun(k, org.id, ada.id, { issueId: listing.id, steps: 9 }, [...complexSteps, say('Posted.')]).id);
      expect(complex.skillCandidate).toMatchObject({ decision: 'create', signals: expect.arrayContaining(['complex_task']), applied: true });
      expect(skills.manage).toHaveBeenCalledTimes(2);
    });

    it('a procedure repeated 3+ times becomes one skill named after the workflow (offline: the distilled steps)', async () => {
      const skills = fakeSkills();
      mem.bind({ skills });
      const results = [];
      for (let i = 0; i < 4; i++) {
        k.clock.advance(1000);
        const run = seedRun(k, org.id, ada.id, { issueId: seedIssue(k, org.id, { taskType: 'Weekly Digest', status: 'done' }).id, steps: 3 }, okSteps);
        results.push(await mem.reflect(org.id, run.id));
      }
      expect(results.map((r) => r.skillCandidate?.decision ?? null)).toEqual([null, null, 'create', 'none']);
      expect(results[2]?.skillCandidate).toMatchObject({ name: 'weekly-digest', signals: ['repeated_procedure'], applied: true });
      expect(skills.manage).toHaveBeenCalledTimes(1); // the 4th run finds the skill already there
      const { ctx, input } = skills.created[0]!;
      expect(ctx).toMatchObject({ orgId: org.id, agentId: ada.id });
      expect(input).toMatchObject({ action: 'create', name: 'weekly-digest' });
      expect(input.body).toMatch(/## Steps\n1\. Call `files__read`/);
      expect(input.reason).toMatch(/^self-evaluation \(repeated_procedure\)/);
    });

    it('a recurring task with only a couple of actions is not a procedure', async () => {
      const skills = fakeSkills();
      mem.bind({ skills });
      const tiny = [call('1', 'files__read', { path: 'a' }), result('1', 'files__read', 'ok'), say('Done.')];
      for (let i = 0; i < 4; i++) {
        k.clock.advance(1000);
        await mem.reflect(org.id, seedRun(k, org.id, ada.id, { issueId: seedIssue(k, org.id, { taskType: 'status-ping', status: 'done' }).id, steps: 1 }, tiny).id);
      }
      expect(skills.manage).not.toHaveBeenCalled();
    });

    it('offline, a skill that was used is never rewritten: revising is a judgement call', async () => {
      const skills = fakeSkills(['deploy-fix']);
      mem.bind({ skills });
      const issue = seedIssue(k, org.id, { title: 'Fix the flaky deploy', taskType: 'deploy-fix', status: 'done' });
      seedRun(k, org.id, ada.id, { issueId: issue.id, status: 'failed', outcome: 'failed' }, []);
      k.clock.advance(60_000);
      const r = await mem.reflect(org.id, seedRun(k, org.id, ada.id, { issueId: issue.id, steps: 5 }, okSteps).id, { skillIds: [skills.skill('deploy-fix').id] });
      expect(r.skillCandidate).toMatchObject({ decision: 'none', signals: ['failure_then_fix'] });
      expect(skills.manage).not.toHaveBeenCalled();
    });

    it('with a model: the agent revises the skill it used when it found a better way, against its memory of earlier runs', async () => {
      const skills = fakeSkills(['stripe-export']);
      const model = curatorModel(better);
      const svc = makeService(k, { skills }, model);
      const issue = seedIssue(k, org.id, { title: 'Export the Stripe balance report', taskType: 'stripe-export', status: 'done' });
      seedRun(k, org.id, ada.id, { issueId: issue.id, status: 'failed', outcome: 'failed' }, transcript.slice(0, 3));
      await svc.write(org.id, { scope: 'agent', scopeId: ada.id, kind: 'episodic', content: 'Last week: clicked through Reports and timed out twice.', taskType: 'stripe-export' }, OWNER);
      k.clock.advance(60_000);
      const run = seedRun(k, org.id, ada.id, { issueId: issue.id, steps: 4 }, transcript);
      const r = await svc.reflect(org.id, run.id, { skillIds: [skills.skill('stripe-export').id] });
      expect(r.skillCandidate).toMatchObject({ decision: 'revise', name: 'stripe-export', signals: ['failure_then_fix'], applied: true });
      expect(skills.created[0]).toMatchObject({ ctx: { agentId: ada.id, runId: run.id }, input: { action: 'patch', name: 'stripe-export', body: better.body } });
      expect(skills.created[0]?.input.reason).toMatch(/go straight to \/reports\/balance/);
      // The curator saw the skill as written, the agent's memory of earlier runs and this transcript.
      expect(model.prompts[0]).toContain('1. Open the report page.');
      expect(model.prompts[0]).toContain('clicked through Reports and timed out twice');
      expect(model.prompts[0]).toContain('"mode":"revise"');
    });

    it('with a model: no change when the skill was simply followed, when the model sees nothing better, or when the "revision" changes nothing', async () => {
      const skills = fakeSkills(['stripe-export']);
      const id = skills.skill('stripe-export').id;
      const issue = () => seedIssue(k, org.id, { title: 'Export the Stripe balance report', taskType: 'stripe-export', status: 'done' }).id;
      // Followed as written, nothing special about the run: the model is not even asked.
      const quiet = curatorModel(better);
      const r1 = await makeService(k, { skills }, quiet).reflect(org.id, seedRun(k, org.id, ada.id, { issueId: issue(), steps: 4 }, transcript).id, { skillIds: [id] });
      expect(r1.skillCandidate).toBeNull();
      expect(quiet.prompts).toHaveLength(0);

      const failing = issue();
      seedRun(k, org.id, ada.id, { issueId: failing, status: 'failed' }, []);
      k.clock.advance(1000);
      const nothing = await makeService(k, { skills }, curatorModel({ decision: 'none', reason: 'the skill already says this' })).reflect(org.id, seedRun(k, org.id, ada.id, { issueId: failing, steps: 4 }, transcript).id, { skillIds: [id] });
      expect(nothing.skillCandidate).toMatchObject({ decision: 'none', reason: 'the skill already says this' });
      const same = { ...better, body: '# stripe-export\n\n## Steps\n1. Open the report page.\n2. Download the CSV.' };
      const r3 = await makeService(k, { skills }, curatorModel(same)).reflect(org.id, seedRun(k, org.id, ada.id, { issueId: failing, steps: 4 }, transcript).id, { skillIds: [id] });
      expect(r3.skillCandidate).toMatchObject({ decision: 'none', reason: 'revision did not change the procedure' });
      expect(skills.manage).not.toHaveBeenCalled();
    });

    it('with a model: a new skill needs a workflow name, and an existing skill that covers the work is revised instead of duplicated', async () => {
      const recur = (svc: BindableMemoryService, taskType: string) => async () => {
        let last;
        for (let i = 0; i < 3; i++) {
          k.clock.advance(1000);
          last = await svc.reflect(org.id, seedRun(k, org.id, ada.id, { issueId: seedIssue(k, org.id, { title: 'Send the weekly digest', taskType, status: 'done' }).id, steps: 3 }, okSteps).id);
        }
        return last!;
      };
      const body = '## When to use\nWeekly digest.\n\n## Steps\n1. Collect the week\'s closed issues.\n2. Write the digest.\n3. Send it.';
      const skills = fakeSkills();
      const idName = await recur(makeService(k, { skills }, curatorModel({ decision: 'create', name: 'procedure-9jqak9fc', reason: 'recurring', description: 'Send the weekly digest.', body })), 'digest')();
      expect(idName.skillCandidate).toMatchObject({ decision: 'create', name: 'digest', applied: true }); // falls back to the task type
      const covered = fakeSkills(['weekly-digest-send']);
      const model = curatorModel({ decision: 'revise', name: 'weekly-digest-send', reason: 'same workflow', whatChanged: 'collect closed issues first', body });
      const r = await recur(makeService(k, { skills: covered }, model), 'weekly-digest')();
      expect(r.skillCandidate).toMatchObject({ decision: 'revise', name: 'weekly-digest-send', applied: true });
      expect(covered.created.map((c) => c.input.action)).toEqual(['patch']);
      expect(model.prompts[0]).toContain('"reviseTargets":["weekly-digest-send"]');
    });

    it('opens nothing when no skills service is bound; a failing skills.manage never breaks reflection', async () => {
      const run = (taskType: string) => seedRun(k, org.id, ada.id, { issueId: seedIssue(k, org.id, { taskType, status: 'done' }).id, steps: 3 }, okSteps);
      for (let i = 0; i < 3; i++) run('big-task');
      expect((await mem.reflect(org.id, run('big-task').id)).skillCandidate).toBeNull();

      const skills = fakeSkills();
      skills.manage.mockRejectedValueOnce(new Error('skills repo locked'));
      mem.bind({ skills });
      const r2 = await mem.reflect(org.id, run('big-task').id);
      expect(r2.skillCandidate).toMatchObject({ decision: 'create', applied: false, reason: expect.stringMatching(/skills repo locked/) });
      expect(r2.memoriesWritten.length).toBeGreaterThan(0);
    });
  });

  describe('consolidate (nightly dream)', () => {
    it('dedupes, lets unused memories sink (never forgets them), and promotes recurring procedures to skill drafts', async () => {
      const skills = fakeSkills();
      mem.bind({ skills });
      const insert = (content: string, extra: Partial<typeof memories.$inferInsert> = {}) => {
        const now = k.clock.now();
        const id = `mem_${Math.random().toString(36).slice(2)}`;
        // Inserted directly so near-duplicates exist that the write path would have merged.
        k.db.insert(memories).values({ id, orgId: org.id, scope: 'agent', scopeId: ada.id, kind: 'procedural', content, createdAt: now, updatedAt: now, ...extra }).run();
        return id;
      };
      const d1 = insert('To export the Stripe balance report open Reports then Balance and download the CSV file.', { taskType: 'stripe-export', confidence: 0.6 });
      const d2 = insert('To export the Stripe balance report open Reports then Balance and download the CSV.', { taskType: 'stripe-export', confidence: 0.9, useCount: 1 });
      const d3 = insert('To export the Stripe balance report, open Reports then Balance, download CSV file.', { taskType: 'stripe-export', importance: 0.8 });
      const used = insert('Rotate the staging API keys from the vault admin page.', { useCount: 3 });
      const stale = insert('The old intranet wiki lives at wiki.internal.', { kind: 'semantic', importance: 0.5 });
      const dying = insert('Legacy FTP credentials rotate monthly.', { kind: 'semantic', importance: 0.09 });
      const pinned = insert('Never deploy on Fridays.', { kind: 'lesson', importance: 0.09, pinned: true });
      const org2 = seedOrg(k, 'Globex');
      const eve = seedAgent(k, org2.id, seedDept(k, org2.id).id, 'Eve');
      const foreign = await mem.write(org2.id, { scope: 'agent', scopeId: eve.id, kind: 'semantic', content: 'The old intranet wiki lives at wiki.internal.' }, OWNER);

      k.clock.advance(45 * DAY);
      const fresh = await mem.write(org.id, { scope: 'agent', scopeId: ada.id, kind: 'semantic', content: 'The new handbook is in Notion.', importance: 0.5 }, OWNER);

      const r = await mem.consolidate(org.id, ada.id);
      expect(r.merged).toBe(2);
      const survivors = [d1, d2, d3].map((id) => mem.get(org.id, id));
      const kept = survivors.filter((m) => m.status === 'active');
      expect(kept).toHaveLength(1);
      expect(kept[0]?.id).toBe(d1); // richest text survives
      expect(kept[0]?.confidence).toBe(0.9);
      expect(kept[0]?.useCount).toBe(1);
      expect(survivors.filter((m) => m.status === 'superseded').every((m) => m.supersededBy === d1)).toBe(true);

      // Recurring procedures go to the curator; offline it cannot judge that a memory is a real procedure, so none become skills.
      expect(r.promotedToSkillDrafts).toBe(0);
      expect(skills.created).toHaveLength(0);

      // Decay.
      expect(mem.get(org.id, stale).importance).toBeCloseTo(0.5 * 0.85, 5);
      expect(mem.get(org.id, stale).status).toBe('active');
      // Nothing is forgotten by disuse: an idle memory only sinks to the floor of the ranking.
      expect(mem.get(org.id, dying)).toMatchObject({ status: 'active', importance: 0.08 });
      expect((await mem.search(org.id, { agentId: ada.id, text: 'Legacy FTP credentials rotate' })).map((h) => h.memory.id)).toContain(dying);
      expect(mem.get(org.id, pinned)).toMatchObject({ status: 'active', importance: 0.09 });
      expect(mem.get(org.id, fresh.id).importance).toBe(0.5);
      expect(mem.get(org2.id, foreign.id).importance).toBe(0.5); // other org untouched
      expect(r.decayed).toBeGreaterThanOrEqual(2);
      expect(mem.get(org.id, used).status).toBe('active');

      // A second pass the same night does not decay again, re-merge, or re-promote.
      const again = await mem.consolidate(org.id, ada.id);
      expect(again).toMatchObject({ merged: 0, decayed: 0, promotedToSkillDrafts: 0 });
      await expect(mem.consolidate(org2.id, ada.id)).rejects.toMatchObject({ code: 'not_found' });
    });

    it('shares a lesson an agent keeps relying on successfully with its department, once — being retrieved is not enough', async () => {
      const bo = seedAgent(k, org.id, dept.id, 'Bo');
      const lesson = await mem.write(org.id, { scope: 'agent', scopeId: ada.id, kind: 'lesson', content: 'Sellers on Marketplace ignore offers below 60% of ask; open at 70%.', confidence: 0.8 }, OWNER);
      await mem.write(org.id, { scope: 'agent', scopeId: ada.id, kind: 'lesson', content: 'A one-time hunch about pricing.', confidence: 0.8 }, OWNER);
      // Retrieved often but never borne out: not shared.
      k.sqlite.prepare('update memories set use_count = 9 where id = ?').run(lesson.id);
      expect((await mem.consolidate(org.id, ada.id)).sharedLessons).toBe(0);
      k.sqlite.prepare('update memories set confirm_count = 2 where id = ?').run(lesson.id);
      k.clock.advance(DAY);
      const r = await mem.consolidate(org.id, ada.id);
      expect(r.sharedLessons).toBe(1);
      const forBo = await mem.search(org.id, { agentId: bo.id, text: 'Marketplace offers below ask', kinds: ['lesson'] });
      expect(forBo.map((h) => h.memory.scope)).toContain('dept');
      expect(forBo.some((h) => h.memory.content.includes('hunch'))).toBe(false);
      await mem.consolidate(org.id, ada.id);
      const dept1 = await mem.search(org.id, { agentId: bo.id, text: 'Marketplace offers below ask', kinds: ['lesson'] });
      expect(dept1.filter((h) => h.memory.scope === 'dept')).toHaveLength(1);
    });

    it('rebuilds MEMORY.md as a snapshot under budget: standing rules carry over, what does not fit is archived, never lost', async () => {
      const lines = Array.from({ length: 400 }, (_, i) => `- Rule ${i}: when handling vendor ${i}, cc the ops alias and log the ticket.`);
      const doc = ['# Standing rules', ...lines, ...lines.slice(0, 50)].join('\n');
      mem.setProfileDoc(org.id, ada.id, doc, OWNER);
      expect(estimateTokens(doc)).toBeGreaterThan(PROFILE_TOKEN_BUDGET * 2);

      const r = await mem.consolidate(org.id, ada.id);
      const next = mem.getProfileDoc(org.id, ada.id);
      expect(estimateTokens(next)).toBeLessThan(PROFILE_TOKEN_BUDGET);
      expect(r.profileTokens).toBeLessThanOrEqual(PROFILE_TOKEN_BUDGET);
      const bundle = await mem.recall(org.id, ada.id, { title: 'x', body: '' });
      expect(estimateTokens(bundle.profile)).toBe(r.profileTokens);
      expect(bundle.profile).not.toMatch(/truncated/);
      // The newest rules stay in the file; the ones that had to go are archived as procedural memories.
      expect(next).toMatch(/Rule 399:/);
      expect(next).not.toMatch(/Rule 0:/);
      const archived = mem.list(org.id, { scope: 'agent', scopeId: ada.id, kind: 'procedural', limit: 500 });
      expect(archived.some((m) => /Rule 0:/.test(m.content))).toBe(true);
      const hits = await mem.search(org.id, { agentId: ada.id, text: 'handling vendor 3 ops alias', kinds: ['procedural'] });
      expect(hits.length).toBeGreaterThan(0);

      // A short file: its rules carry over verbatim (deduped) into the snapshot, beside what the agent learned.
      mem.setProfileDoc(org.id, ada.id, '- Be brief.\n- Be brief.\n- Sign off as Ada.', OWNER);
      await mem.write(org.id, { scope: 'agent', scopeId: ada.id, kind: 'lesson', content: 'Check the invoice currency before exporting.', importance: 0.9 }, OWNER);
      await mem.consolidate(org.id, ada.id);
      const snap = mem.getProfileDoc(org.id, ada.id);
      expect(snap).toContain('## Standing rules\n- Be brief.\n- Sign off as Ada.');
      expect(snap.match(/Be brief/g)).toHaveLength(1);
      expect(snap).toMatch(/## What I have learned[\s\S]*### Lessons[\s\S]*Check the invoice currency/);
      expect(snap).toMatch(/session_read/);
      // Rebuilding again keeps the rules (not nested, not lost), and the prompt never shows the marker.
      await mem.consolidate(org.id, ada.id);
      const again = mem.getProfileDoc(org.id, ada.id);
      expect(again.match(/## Standing rules/g)).toHaveLength(1);
      expect(again).toContain('- Sign off as Ada.');
      const profile = (await mem.recall(org.id, ada.id, { title: 'x', body: '' })).profile;
      expect(profile).toContain('Check the invoice currency');
      expect(profile).not.toContain('<!--');
    });
  });

  describe('scorecards', () => {
    /** Four weeks of "invoice-run" work: success rate rises, cost per issue falls. */
    const seedTrend = (agent: Agent, orgId = org.id) => {
      const start = k.clock.now();
      const plan = [
        { ok: 1, fail: 3, cost: 0.8 },
        { ok: 2, fail: 2, cost: 0.6 },
        { ok: 3, fail: 1, cost: 0.4 },
        { ok: 4, fail: 0, cost: 0.2 },
      ];
      plan.forEach((w, week) => {
        k.clock.set(start + week * 7 * DAY + DAY);
        for (let i = 0; i < w.ok + w.fail; i++) {
          const ok = i < w.ok;
          const issue = seedIssue(k, orgId, { taskType: 'invoice-run', status: ok ? 'done' : 'in_progress', reworkCount: ok ? 0 : 1 });
          seedRun(k, orgId, agent.id, { issueId: issue.id, status: ok ? 'succeeded' : 'failed', costUsd: w.cost, steps: 10 - week });
        }
      });
      k.clock.set(start + 27 * DAY);
    };

    it('FR-15: the weekly trend shows success rate rising and cost per issue falling', () => {
      seedTrend(ada);
      seedRun(k, org.id, ada.id, { status: 'cancelled' });
      seedRun(k, org.id, ada.id, { status: 'succeeded', outcome: 'no_work' });
      const card = mem.scorecard(org.id, ada.id, { days: 30 });
      expect(card).toMatchObject({ agentId: ada.id, days: 30, runs: 16, issuesClosed: 10 });
      expect(card.successRate).toBeCloseTo(10 / 16, 5);
      expect(card.reworkRate).toBeCloseTo(6 / 16, 5);
      expect(card.costPerIssue).toBeCloseTo((4 * 0.8 + 4 * 0.6 + 4 * 0.4 + 4 * 0.2) / 10, 5);
      expect(card.trend).toHaveLength(4);
      for (let i = 1; i < card.trend.length; i++) {
        expect(card.trend[i]!.weekStart).toBeGreaterThan(card.trend[i - 1]!.weekStart);
        expect(card.trend[i]!.successRate).toBeGreaterThan(card.trend[i - 1]!.successRate);
        expect(card.trend[i]!.costPerIssue).toBeLessThan(card.trend[i - 1]!.costPerIssue);
      }
      expect(card.trend.map((t) => t.successRate)).toEqual([0.25, 0.5, 0.75, 1]);
      expect(card.byTaskType).toEqual([expect.objectContaining({ taskType: 'invoice-run', runs: 16 })]);
      // A shorter window only sees recent weeks.
      expect(mem.scorecard(org.id, ada.id, { days: 7 }).successRate).toBe(1);
      expect(() => mem.scorecard(org.id, ada.id, { days: 0 })).toThrow(/days/);
    });

    it('reflection grades override raw run status; scorecards never cross orgs', async () => {
      const org2 = seedOrg(k, 'Globex');
      const eve = seedAgent(k, org2.id, seedDept(k, org2.id).id, 'Eve');
      seedTrend(eve, org2.id);
      expect(mem.scorecard(org.id, ada.id).runs).toBe(0);
      expect(() => mem.scorecard(org.id, eve.id)).toThrow(/not found/);
      const rejected = seedIssue(k, org.id, { status: 'done', reviewOutcome: 'rejected' });
      const run = seedRun(k, org.id, ada.id, { issueId: rejected.id });
      expect(mem.scorecard(org.id, ada.id).successRate).toBe(1);
      await mem.reflect(org.id, run.id);
      expect(mem.scorecard(org.id, ada.id).successRate).toBe(0);
    });

    it('snapshotScorecards writes rows per agent and task type', () => {
      seedTrend(ada);
      seedAgent(k, org.id, dept.id, 'Idle');
      const rows = mem.snapshotScorecards(org.id);
      expect(rows).toHaveLength(2);
      const overall = rows.find((r) => r.taskType === null)!;
      expect(overall).toMatchObject({ orgId: org.id, agentId: ada.id, runs: 4, issuesClosed: 4, successRate: 1, reworkRate: 0, avgSteps: 7 });
      expect(overall.costPerIssue).toBeCloseTo(0.2, 5);
      expect(overall.periodEnd - overall.periodStart).toBe(7 * DAY);
      expect(rows.find((r) => r.taskType === 'invoice-run')?.runs).toBe(4);
      expect(k.db.select().from(scorecards).where(eq(scorecards.orgId, org.id)).all()).toHaveLength(2);
      const org2 = seedOrg(k, 'Globex');
      expect(mem.snapshotScorecards(org2.id)).toEqual([]);
    });

    it('weeklyReview files proposals per department for its lead to apply via work.createIssue', async () => {
      const lead = seedAgent(k, org.id, dept.id, 'Lena', { autonomyLevel: 3 });
      k.db.update(departments).set({ leadAgentId: lead.id }).where(eq(departments.id, dept.id)).run();
      const quiet = seedDept(k, org.id, 'Quiet');
      seedAgent(k, org.id, quiet.id, 'Quinn');
      // Ada struggles: low success, lots of rework.
      for (let i = 0; i < 6; i++) {
        const ok = i === 0;
        const issue = seedIssue(k, org.id, { taskType: 'seo-audit', status: ok ? 'done' : 'in_progress', reworkCount: ok ? 0 : 2 });
        seedRun(k, org.id, ada.id, { issueId: issue.id, status: ok ? 'succeeded' : 'failed', costUsd: 0.5 });
      }
      const created: Array<{ orgId: string; input: CreateIssueInput; actor: unknown }> = [];
      const work = {
        createIssue: vi.fn((orgId: string, input: CreateIssueInput, actor: unknown) => {
          created.push({ orgId, input, actor });
          return { id: `iss_${created.length}` } as Issue;
        }),
        getIssue: vi.fn(),
      };
      await expect(mem.weeklyReview(org.id)).rejects.toMatchObject({ code: 'unavailable' });
      mem.bind({ work });

      const ids = await mem.weeklyReview(org.id);
      expect(ids).toEqual(['iss_1', 'iss_2']);
      expect(created).toHaveLength(2);
      for (const c of created) {
        expect(c.orgId).toBe(org.id);
        expect(c.input.labels).toContain('weekly-review');
        expect(c.input.status).toBe('todo');
        expect(c.input.assigneeAgentId).toBe(lead.id);
        expect(c.input.title).toMatch(/^\[Weekly review\]/);
        expect(c.input.body).toContain(ada.id);
        expect(c.input.body).toMatch(/Apply it:/);
        expect(c.actor).toEqual({ kind: 'agent', id: lead.id });
      }
      expect(created.map((c) => c.input.labels?.find((l) => l.startsWith('proposal:'))).sort()).toEqual(['proposal:prompt', 'proposal:skill']);

      // The org collaborator is used when bound.
      const orgSvc = { listDepts: vi.fn(() => [dept]), listAgents: vi.fn(() => [ada]), leadOf: vi.fn(() => null) };
      mem.bind({ org: orgSvc });
      await mem.weeklyReview(org.id);
      expect(orgSvc.listAgents).toHaveBeenCalledWith(org.id, { deptId: dept.id });
      expect(created[created.length - 1]?.actor).toEqual({ kind: 'system', id: 'conductor' });
      const org2 = seedOrg(k, 'Globex');
      mem.bind({ org: { listDepts: () => [], listAgents: () => [], leadOf: () => null } });
      expect(await mem.weeklyReview(org2.id)).toEqual([]);
    });
  });
});
