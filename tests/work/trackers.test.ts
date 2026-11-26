import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { OrgService, WorkService } from '../../src/contracts/org-work.js';
import type { BuiltinToolProvider } from '../../src/contracts/tools.js';
import { OWNER } from '../../src/contracts/types.js';
import { createTasksToolProvider, createTrackerService, createWorkService, type TrackerService } from '../../src/work/index.js';
import { createTestKernel, type TestKernel } from '../helpers/kernel.js';
import { as, codeOf, createFakeOrg, errorOf, mockApprovals, payloadOf, recordEvents, seedCompany, toolCtx, type Fixture } from './helpers.js';

const DEALS = {
  slug: 'deals',
  name: 'Deals',
  itemLabel: 'deal',
  fields: [
    { key: 'ask', label: 'Asking price', type: 'money' as const, showInList: true, rollup: 'sum' as const },
    { key: 'offer', label: 'Our offer', type: 'money' as const, rollup: 'sum' as const },
    { key: 'profit', label: 'Expected profit', type: 'money' as const, rollup: 'sum' as const },
    { key: 'category', label: 'Category', type: 'select' as const, options: ['generator', 'tools', 'furniture'] },
    { key: 'listing', label: 'Listing', type: 'url' as const },
    { key: 'pickup', label: 'Pickup', type: 'date' as const },
  ],
  stages: [
    { key: 'found', label: 'Found' },
    { key: 'offered', label: 'Offer sent', tone: 'info' as const },
    { key: 'pickup', label: 'Pickup scheduled', tone: 'warn' as const },
    { key: 'sold', label: 'Sold', tone: 'good' as const, closed: true },
    { key: 'lost', label: 'Lost', tone: 'bad' as const, closed: true },
  ],
};

describe('trackers: org-defined dashboard pages', () => {
  let k: TestKernel;
  let org: OrgService;
  let work: WorkService;
  let trackers: TrackerService;
  let tools: BuiltinToolProvider;
  let f: Fixture;

  beforeEach(() => {
    k = createTestKernel();
    org = createFakeOrg(k);
    work = createWorkService(k, { org });
    trackers = createTrackerService(k, org);
    tools = createTasksToolProvider(k, { work, org, approvals: mockApprovals(), trackers });
    f = seedCompany(k);
  });
  afterEach(() => k.dispose());

  it('an agent defines a tracker, records deals idempotently by externalRef, and logs the negotiation', async () => {
    const ev = recordEvents(k);
    const defined = payloadOf<{ created: { slug: string } }>(await tools.call(toolCtx(f.dev), 'define_tracker', DEALS));
    expect(defined.created.slug).toBe('deals');
    expect(ev.of('tracker.changed')).toHaveLength(1);

    const url = 'https://facebook.com/marketplace/item/123';
    const first = payloadOf<{ created: { id: string; stage: string; values: Record<string, unknown> } }>(
      await tools.call(toolCtx(f.dev), 'upsert_record', { tracker: 'deals', externalRef: url, title: 'Honda EU2200i', values: { ask: '$650', category: 'generator', listing: url } }),
    );
    expect(first.created.stage).toBe('found');
    expect(first.created.values.ask).toBe(650);

    // A second scan of the same listing updates the record instead of duplicating it.
    const again = payloadOf<{ updated: { id: string; values: Record<string, unknown> } }>(
      await tools.call(toolCtx(f.dev), 'upsert_record', { tracker: 'deals', externalRef: url, values: { ask: 600 } }),
    );
    expect(again.updated.id).toBe(first.created.id);
    expect(trackers.records(f.org.id, 'deals')).toHaveLength(1);

    await tools.call(toolCtx(f.dev), 'log_record_event', { record: first.created.id, kind: 'message_out', body: 'Hi! Would you take $480 cash today?', data: { amount: 480 } });
    await tools.call(toolCtx(f.dev), 'upsert_record', { tracker: 'deals', id: first.created.id, stage: 'offered', values: { offer: 480 }, note: 'Offered $480' });

    const detail = payloadOf<{ record: { stage: string }; timeline: Array<{ kind: string; body: string }> }>(
      await tools.call(toolCtx(f.dev), 'find_records', { record: first.created.id }),
    );
    expect(detail.record.stage).toBe('offered');
    expect(detail.timeline.map((e) => e.kind)).toEqual(['created', 'update', 'message_out', 'stage', 'update']);
    expect(detail.timeline.find((e) => e.kind === 'message_out')?.body).toContain('$480');
  });

  it('summaries roll up money per stage and leave closed stages out of the open pipeline', () => {
    trackers.create(f.org.id, DEALS, OWNER);
    trackers.upsertRecord(f.org.id, 'deals', { title: 'A', values: { profit: 200 } }, OWNER);
    trackers.upsertRecord(f.org.id, 'deals', { title: 'B', stage: 'pickup', values: { profit: 150 }, nextAt: k.clock.now() - 1000 }, OWNER);
    trackers.upsertRecord(f.org.id, 'deals', { title: 'C', stage: 'sold', values: { profit: 300 } }, OWNER);
    const s = trackers.summary(trackers.get(f.org.id, 'deals'));
    expect(s.total).toBe(3);
    expect(s.open).toBe(2);
    expect(s.all.values.profit).toBe(650);
    expect(s.openRollup.values.profit).toBe(350);
    expect(s.byStage.find((b) => b.stage === 'sold')).toMatchObject({ count: 1, values: { profit: 300 } });
    expect(s.overdue).toBe(1);
    expect(trackers.records(f.org.id, 'deals', { open: true }).map((r) => r.title).sort()).toEqual(['A', 'B']);
    expect(trackers.records(f.org.id, 'deals', { query: 'C' }).map((r) => r.title)).toEqual(['C']);
  });

  it('evolving a tracker merges fields, hides retired ones and protects stages that hold records', async () => {
    await tools.call(toolCtx(f.dev), 'define_tracker', DEALS);
    trackers.upsertRecord(f.org.id, 'deals', { title: 'A', stage: 'offered', values: { category: 'tools' } }, OWNER);

    const evolved = payloadOf<{ updated: { fields: Array<{ key: string }> } }>(
      await tools.call(toolCtx(f.dev), 'define_tracker', { slug: 'deals', fields: [{ key: 'seller', label: 'Seller', type: 'text' }], hideFields: ['category'] }),
    );
    expect(evolved.updated.fields.map((x) => x.key)).toContain('seller');
    expect(evolved.updated.fields.map((x) => x.key)).not.toContain('category');
    // The hidden field's data is kept, but new writes to it are refused.
    expect(trackers.records(f.org.id, 'deals')[0]!.values.category).toBe('tools');
    expect(errorOf(await tools.call(toolCtx(f.dev), 'upsert_record', { tracker: 'deals', title: 'B', values: { category: 'tools' } }))).toMatch(/unknown field "category"/);

    const dropStage = await tools.call(toolCtx(f.dev), 'define_tracker', { slug: 'deals', stages: [{ key: 'found', label: 'Found' }, { key: 'sold', label: 'Sold', closed: true }] });
    expect(errorOf(dropStage)).toMatch(/stage "offered" still holds records/);
  });

  it('validates values and permissions', async () => {
    trackers.create(f.org.id, DEALS, OWNER);
    expect(codeOf(() => trackers.upsertRecord(f.org.id, 'deals', { title: 'x', values: { ask: 'lots' } }, OWNER))).toBe('validation');
    expect(codeOf(() => trackers.upsertRecord(f.org.id, 'deals', { title: 'x', values: { category: 'cars' } }, OWNER))).toBe('validation');
    expect(codeOf(() => trackers.upsertRecord(f.org.id, 'deals', { title: 'x', values: { listing: 'javascript:alert(1)' } }, OWNER))).toBe('validation');
    expect(codeOf(() => trackers.upsertRecord(f.org.id, 'deals', { title: 'x', stage: 'nope' }, OWNER))).toBe('validation');
    expect(codeOf(() => trackers.create(f.org.id, DEALS, OWNER))).toBe('conflict');
    expect(codeOf(() => trackers.create(f.org.id, { name: 'All closed', stages: [{ key: 'done', label: 'Done', closed: true }] }, OWNER))).toBe('validation');

    // Autonomy 0 cannot shape the dashboard (and does not even see the tool), but can keep records current.
    expect((await tools.call(toolCtx(f.intern), 'define_tracker', { slug: 'x', name: 'X', stages: [{ key: 'a', label: 'A' }] })).isError).toBe(true);
    expect((await tools.call(toolCtx(f.intern), 'upsert_record', { tracker: 'deals', title: 'From the intern' })).isError).toBeFalsy();

    // Only the creator or a lead archives; only the record's creator or a lead deletes a record.
    const t = trackers.create(f.org.id, { name: 'Pickups', stages: [{ key: 'scheduled', label: 'Scheduled' }] }, as(f.junior));
    expect(codeOf(() => trackers.update(f.org.id, t.id, { status: 'archived' }, as(f.dev)))).toBe('forbidden');
    expect(trackers.update(f.org.id, t.id, { status: 'archived' }, as(f.junior)).status).toBe('archived');
    expect(trackers.list(f.org.id).map((x) => x.slug)).toEqual(['deals']);
    const r = trackers.upsertRecord(f.org.id, 'deals', { title: 'Mine' }, as(f.junior)).record;
    expect(codeOf(() => trackers.removeRecord(f.org.id, r.id, as(f.dev)))).toBe('forbidden');
    trackers.removeRecord(f.org.id, r.id, as(f.lead));
  });

  it('is org-scoped: another organization cannot see or write the tracker', () => {
    trackers.create(f.org.id, DEALS, OWNER);
    const other = seedCompany(k, 'Globex');
    expect(codeOf(() => trackers.get(other.org.id, 'deals'))).toBe('not_found');
    const rec = trackers.upsertRecord(f.org.id, 'deals', { title: 'A' }, OWNER).record;
    expect(codeOf(() => trackers.record(other.org.id, rec.id))).toBe('not_found');
    expect(codeOf(() => trackers.addEvent(other.org.id, rec.id, { kind: 'note', body: 'x' }, OWNER))).toBe('not_found');
  });
});
