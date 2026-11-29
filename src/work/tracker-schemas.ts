import { z } from 'zod';
import { STAGE_TONES, TRACKER_EVENT_KINDS, TRACKER_FIELD_TYPES, type TrackerField, type TrackerStage } from '../db/schema/trackers.js';
import { invalid } from '../shared/errors.js';

/** Validation for trackers: definitions, record values and timeline events. */

export const TRACKER_LIMITS = {
  perOrg: 30,
  fields: 40,
  stages: 20,
  recordsPerTracker: 20_000,
} as const;

const key = z.string().trim().min(1).max(60).regex(/^[a-z][a-z0-9_]*$/, 'use lower_snake_case, starting with a letter');

export const fieldInput = z.strictObject({
  key,
  label: z.string().trim().min(1).max(100),
  type: z.enum(TRACKER_FIELD_TYPES),
  options: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
  showInList: z.boolean().optional(),
  rollup: z.enum(['sum', 'avg', 'none']).optional(),
  description: z.string().trim().max(500).optional(),
  hidden: z.boolean().optional(),
});

export const stageInput = z.strictObject({
  key,
  label: z.string().trim().min(1).max(100),
  tone: z.enum(STAGE_TONES).optional(),
  closed: z.boolean().optional(),
});

const name = z.string().trim().min(1).max(100);
const description = z.string().trim().max(2000);
const itemLabel = z.string().trim().min(1).max(40);
const icon = z.string().trim().min(1).max(40);

export const trackerInput = z.strictObject({
  name,
  slug: z.string().trim().min(1).max(60).optional(),
  description: description.optional(),
  itemLabel: itemLabel.optional(),
  icon: icon.optional(),
  fields: z.array(fieldInput).max(TRACKER_LIMITS.fields).optional(),
  stages: z.array(stageInput).min(1).max(TRACKER_LIMITS.stages),
  goalId: z.string().min(1).max(200).nullable().optional(),
  position: z.number().int().min(0).max(1000).optional(),
});
export type TrackerInput = z.input<typeof trackerInput>;

export const trackerPatch = z.strictObject({
  name: name.optional(),
  description: description.optional(),
  itemLabel: itemLabel.optional(),
  icon: icon.nullable().optional(),
  /** Added or changed by key; fields not listed are kept. */
  fields: z.array(fieldInput).max(TRACKER_LIMITS.fields).optional(),
  /** Hidden from the dashboard and from new writes; existing data is kept. */
  hideFields: z.array(key).max(TRACKER_LIMITS.fields).optional(),
  /** The full, ordered stage list. A stage that still holds records cannot be dropped. */
  stages: z.array(stageInput).min(1).max(TRACKER_LIMITS.stages).optional(),
  goalId: z.string().min(1).max(200).nullable().optional(),
  position: z.number().int().min(0).max(1000).optional(),
  /** Listed in the sidebar. The owner's choice. */
  pinned: z.boolean().optional(),
  status: z.enum(['active', 'archived']).optional(),
});
export type TrackerPatch = z.input<typeof trackerPatch>;

/** A list value is only meaningful for `images` fields (picture URLs). */
const value = z.union([z.string().max(20_000), z.number().finite(), z.boolean(), z.null(), z.array(z.string().max(20_000))]);

export const recordInput = z.strictObject({
  /** Update this record. Omit (and give externalRef or nothing) to create. */
  id: z.string().min(1).max(200).optional(),
  /** Stable outside key (listing URL, email): an existing record with it is updated instead of duplicated. */
  externalRef: z.string().trim().min(1).max(1000).optional(),
  title: z.string().trim().min(1).max(300).optional(),
  stage: key.optional(),
  values: z.record(z.string(), value).optional(),
  issueId: z.string().min(1).max(200).nullable().optional(),
  ownerAgentId: z.string().min(1).max(200).nullable().optional(),
  nextAt: z.number().int().nonnegative().nullable().optional(),
  /** Logged on the record's timeline with this change. */
  note: z.string().trim().min(1).max(20_000).optional(),
});
export type RecordInput = z.input<typeof recordInput>;

export const eventInput = z.strictObject({
  kind: z.enum(TRACKER_EVENT_KINDS).exclude(['stage', 'update', 'created']),
  body: z.string().trim().min(1).max(50_000),
  data: z.record(z.string(), z.unknown()).optional(),
  at: z.number().int().nonnegative().optional(),
});
export type EventInput = z.input<typeof eventInput>;

/** Field definitions merged by key: listed fields are added or replaced, the rest kept in order. */
export function mergeFields(current: TrackerField[], next: TrackerField[] = [], hide: string[] = []): TrackerField[] {
  const out = current.map((f) => ({ ...f }));
  for (const f of next) {
    const i = out.findIndex((o) => o.key === f.key);
    if (i >= 0) out[i] = { ...f };
    else out.push({ ...f });
  }
  for (const k of hide) {
    const f = out.find((o) => o.key === k);
    if (!f) throw invalid(`no field "${k}" to hide`);
    f.hidden = true;
  }
  if (out.length > TRACKER_LIMITS.fields) throw invalid(`a tracker can have at most ${TRACKER_LIMITS.fields} fields`);
  return out;
}

export function checkDefinition(fields: TrackerField[], stages: TrackerStage[]): void {
  const dupe = (keys: string[]) => keys.find((k, i) => keys.indexOf(k) !== i);
  const df = dupe(fields.map((f) => f.key));
  if (df) throw invalid(`field "${df}" is listed twice`);
  const ds = dupe(stages.map((s) => s.key));
  if (ds) throw invalid(`stage "${ds}" is listed twice`);
  for (const f of fields) {
    if (f.type === 'select' && !f.options?.length) throw invalid(`select field "${f.key}" needs options`);
    if (f.rollup && f.rollup !== 'none' && !NUMERIC.has(f.type)) throw invalid(`only number, money and percent fields roll up (field "${f.key}")`);
  }
  if (!stages.some((s) => !s.closed)) throw invalid('at least one stage must be open (not closed)');
}

export const NUMERIC: ReadonlySet<string> = new Set(['number', 'money', 'percent']);

/**
 * Coerce and check record values against the field definitions. Unknown or
 * hidden keys are refused (so a typo does not silently vanish); null clears a value.
 */
export function coerceValues(fields: TrackerField[], raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    const f = fields.find((x) => x.key === k);
    if (!f || f.hidden) {
      const known = fields.filter((x) => !x.hidden).map((x) => x.key).join(', ') || 'none';
      throw invalid(`unknown field "${k}" (fields: ${known}); add it to the tracker first`);
    }
    if (v === null || v === '') {
      out[k] = null;
      continue;
    }
    out[k] = coerceOne(f, v);
  }
  return out;
}

function coerceOne(f: TrackerField, v: unknown): unknown {
  const bad = (what: string) => invalid(`field "${f.key}" must be ${what}`);
  switch (f.type) {
    case 'number':
    case 'money':
    case 'percent': {
      const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v.replace(/[$,%\s]/g, '')) : Number.NaN;
      if (!Number.isFinite(n)) throw bad('a number');
      return n;
    }
    case 'boolean':
      if (typeof v === 'boolean') return v;
      if (v === 'true' || v === 'yes') return true;
      if (v === 'false' || v === 'no') return false;
      throw bad('true or false');
    case 'date': {
      const t = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : Number.NaN;
      if (!Number.isFinite(t)) throw bad('a date (ISO text or epoch milliseconds)');
      return t;
    }
    case 'select': {
      const s = String(v);
      if (!f.options?.includes(s)) throw bad(`one of: ${f.options?.join(', ')}`);
      return s;
    }
    case 'url': {
      const s = String(v);
      if (!/^https?:\/\//i.test(s)) throw bad('an http(s) URL');
      return s;
    }
    case 'image': {
      const [first] = imageUrls(v);
      if (!first) throw bad('a picture URL (http(s), or a data:image URL)');
      return first;
    }
    case 'images': {
      const list = imageUrls(v);
      if (!list.length) throw bad('a list of picture URLs (an array, or URLs separated by spaces, commas or new lines; Markdown images work too)');
      return list;
    }
    default:
      if (Array.isArray(v)) return v.map(String).join('\n');
      if (typeof v !== 'string') return String(v);
      return v;
  }
}

const IMAGE_URL = /^(https?:\/\/|data:image\/[a-z0-9.+-]+;base64,)/i;

/**
 * Picture URLs out of whatever an agent sends: an array, one URL, URLs split by
 * whitespace or commas, or Markdown (`![alt](url)`). Order kept, duplicates
 * dropped, anything that is not an http(s) or data:image URL ignored.
 */
export function imageUrls(v: unknown): string[] {
  const parts: string[] = [];
  const take = (s: string) => {
    const md = [...s.matchAll(/!\[[^\]]*\]\(\s*([^)\s]+)[^)]*\)/g)].map((m) => m[1]!);
    if (md.length) parts.push(...md);
    else parts.push(...s.split(/[\s,]+/));
  };
  if (Array.isArray(v)) for (const x of v) take(String(x));
  else if (typeof v === 'string') take(v);
  const out: string[] = [];
  for (const raw of parts) {
    const u = raw.trim().replace(/^<|>$/g, '');
    if (u && IMAGE_URL.test(u) && !out.includes(u)) out.push(u);
  }
  return out;
}
