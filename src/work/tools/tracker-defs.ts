import { z } from 'zod';
import { AUTONOMY } from '../../contracts/types.js';
import type { ToolRisk } from '../../contracts/tools.js';
import { TRACKER_EVENT_KINDS } from '../../db/schema/trackers.js';
import { fieldInput, stageInput } from '../tracker-schemas.js';

/**
 * Tracker tools: how agents shape the organization's own dashboard. A tracker
 * is a page of the dashboard (deals, pickups, prospects, outreach) with typed
 * fields, a stage pipeline and a timeline per record; keeping work there
 * instead of in spreadsheets and comment threads is what makes it visible.
 */

export interface Spec<S extends z.ZodType> { description: string; risk: ToolRisk; minAutonomy: number; schema: S }
const spec = <S extends z.ZodType>(s: Spec<S>): Spec<S> => s;

const trackerRef = z.string().trim().min(1).max(200).describe('Tracker slug (e.g. "deals") or id.');
const value = z.union([z.string().max(20_000), z.number(), z.boolean(), z.null(), z.array(z.string().max(20_000))]);

export const TRACKER_SPECS = {
  list_trackers: spec({
    description:
      'The organization\'s trackers — the dashboard pages its agents built (deals, pickups, prospects…) — with their fields, stages and per-stage counts. Check this before keeping a list of repeated items anywhere else.',
    risk: 'read',
    minAutonomy: AUTONOMY.ASSIST,
    schema: z.strictObject({}),
  }),
  define_tracker: spec({
    description:
      'Create or reshape a tracker: a page of the owner\'s dashboard for one kind of repeated item your work produces (deals, offers, pickups, prospects, outreach, listings, vendors). ' +
      'Define one as soon as you find yourself tracking several of the same thing — never keep such a list in a spreadsheet artifact or in comments, where the owner cannot see its state. ' +
      'Give it the fields the owner needs to judge each item at a glance (money for prices and profit, select for categories, url for links, date for pickups, `image` for the main photo shown on the card, `images` for a photo gallery on the record) and the stages an item moves through (mark final ones `closed`). ' +
      'Calling it again with the same `slug` evolves the tracker: listed fields are added or changed by key, others kept; `hideFields` retires fields without losing data; `stages` replaces the ordered stage list.',
    risk: 'write',
    minAutonomy: AUTONOMY.SUPERVISED,
    schema: z.strictObject({
      slug: z.string().trim().min(1).max(60).describe('Short id, e.g. "deals". Reusing an existing slug updates that tracker.'),
      name: z.string().trim().min(1).max(100).optional().describe('Page title, e.g. "Deals". Required when creating.'),
      description: z.string().trim().max(2000).optional().describe('What the tracker is for and how items move through it.'),
      itemLabel: z.string().trim().min(1).max(40).optional().describe('What one record is called, e.g. "deal".'),
      icon: z.string().trim().min(1).max(40).optional(),
      fields: z.array(fieldInput).max(40).optional(),
      hideFields: z.array(z.string().min(1).max(60)).max(40).optional(),
      stages: z.array(stageInput).min(1).max(20).optional().describe('Ordered stages. Required when creating.'),
      goalId: z.string().min(1).max(200).nullable().optional().describe('The goal this tracker serves.'),
    }),
  }),
  upsert_record: spec({
    description:
      'Add or update one item in a tracker. Pass `id` to update, or `externalRef` (the listing URL, the person\'s email) so repeated scans update the same record instead of duplicating it. ' +
      '`values` are merged (null clears one). Moving `stage` and the optional `note` are logged on the record\'s timeline. Set `nextAt` for when it next needs attention (a pickup, a follow-up).',
    risk: 'write',
    minAutonomy: AUTONOMY.ASSIST,
    schema: z.strictObject({
      tracker: trackerRef,
      id: z.string().min(1).max(200).optional(),
      externalRef: z.string().trim().min(1).max(1000).optional(),
      title: z.string().trim().min(1).max(300).optional().describe('Required when creating.'),
      stage: z.string().trim().min(1).max(60).optional().describe('Stage key. Default for a new record: the first open stage.'),
      values: z.record(z.string(), value).optional().describe('Field key → value. Dates as ISO text; money and numbers as numbers; `image` a picture URL; `images` an array of picture URLs.'),
      issue: z.union([z.string().min(1).max(200), z.number().int().positive()]).nullable().optional().describe('Link the issue this item is being worked under.'),
      owner: z.string().min(1).max(200).nullable().optional().describe('Agent id or slug responsible for it. Default for a new record: you.'),
      nextAt: z.iso.datetime({ offset: true }).nullable().optional().describe('ISO time it next needs attention.'),
      note: z.string().trim().min(1).max(20_000).optional(),
    }),
  }),
  log_record_event: spec({
    description:
      'Add an entry to a record\'s timeline: a message you sent (`message_out`) or received (`message_in`), an offer made or received (`offer`, put the amount in data.amount), a call, or a note. ' +
      'Log every message in a negotiation here, verbatim, so the owner sees the whole conversation history on the record.',
    risk: 'write',
    minAutonomy: AUTONOMY.ASSIST,
    schema: z.strictObject({
      record: z.string().min(1).max(200).describe('Record id ("trr_…").'),
      kind: z.enum(TRACKER_EVENT_KINDS).exclude(['stage', 'update', 'created']),
      body: z.string().trim().min(1).max(50_000).describe('The message text or note.'),
      data: z.record(z.string(), z.unknown()).optional().describe('Structured details, e.g. {"amount": 120, "channel": "facebook", "with": "seller"}.'),
      at: z.iso.datetime({ offset: true }).optional().describe('When it happened, if not now.'),
    }),
  }),
  find_records: spec({
    description: 'Search a tracker\'s records (by words in the title, values or external ref, and/or stage). Use it before adding an item, and to pick up open items to follow up on. `record` returns one record with its timeline.',
    risk: 'read',
    minAutonomy: AUTONOMY.ASSIST,
    schema: z.strictObject({
      tracker: trackerRef.optional().describe('Required unless `record` is given.'),
      record: z.string().min(1).max(200).optional().describe('One record id: returned with its full timeline.'),
      query: z.string().trim().min(1).max(500).optional(),
      stage: z.array(z.string().min(1).max(60)).min(1).max(20).optional(),
      open: z.boolean().optional().describe('Only records in open (not closed) stages.'),
      limit: z.number().int().min(1).max(200).optional().describe('Default 50.'),
    }),
  }),
} as const;
