import type { Tone } from '../components/ui.js';
import { api } from './api.js';
import type { StageTone, Tracker, TrackerField, TrackerListItem, TrackerRecord } from './api.js';
import { dateOnly, dateTime } from './format.js';
import { k } from './org.js';
import { useQuery, type QueryResult } from './query.js';

/** Live list of the org's active trackers with their summaries (drives the nav and the Today page). */
export const useTrackers = (orgId: string): QueryResult<TrackerListItem[]> =>
  useQuery(k(orgId, 'trackers'), () => api.listTrackers(orgId), { orgId, events: ['tracker.'] });

const STAGE_TONE: Record<StageTone, Tone> = { neutral: 'idle', info: 'info', good: 'go', warn: 'warn', bad: 'stop' };
export const stageTone = (t: Tracker, stage: string): Tone => STAGE_TONE[t.stages.find((s) => s.key === stage)?.tone ?? 'neutral'];
export const stageLabel = (t: Tracker, stage: string): string => t.stages.find((s) => s.key === stage)?.label ?? stage;

export const visibleFields = (t: Tracker): TrackerField[] => t.fields.filter((f) => !f.hidden);
/** Columns of the table and lines on a pipeline card: the fields marked showInList, else the first four. Pictures show as pictures, not lines. */
export function listFields(t: Tracker): TrackerField[] {
  const fields = visibleFields(t).filter((f) => !isPictureField(f));
  const shown = fields.filter((f) => f.showInList);
  return shown.length ? shown : fields.filter((f) => f.type !== 'longtext').slice(0, 4);
}
export const NUMERIC_TYPES = new Set(['number', 'money', 'percent']);
export const IMAGE_TYPES = new Set(['image', 'images']);

const IMAGE_URL = /^(https?:\/\/|data:image\/[a-z0-9.+-]+;base64,)/i;
const PICTURE_NAME = /photo|image|picture|pic|thumb|gallery/i;

/** Picture URLs out of a stored value: an array, URLs split by whitespace or commas, or Markdown images. */
export function imageUrls(v: unknown): string[] {
  const parts: string[] = [];
  const take = (s: string) => {
    const md = [...s.matchAll(/!\[[^\]]*\]\(\s*([^)\s]+)[^)]*\)/g)].map((m) => m[1]!);
    parts.push(...(md.length ? md : s.split(/[\s,]+/)));
  };
  if (Array.isArray(v)) for (const x of v) take(String(x));
  else if (typeof v === 'string') take(v);
  return [...new Set(parts.map((u) => u.trim()).filter((u) => IMAGE_URL.test(u)))];
}

/** A field whose values are pictures: an image type, or a URL / text field named like one (photo_url, photos). */
export const isPictureField = (f: TrackerField): boolean => IMAGE_TYPES.has(f.type) || ((f.type === 'url' || f.type === 'longtext' || f.type === 'text') && PICTURE_NAME.test(`${f.key} ${f.label}`));

/** Every picture of a record, in field order (the first is its cover). */
export function recordImages(t: Tracker, r: TrackerRecord): string[] {
  const out: string[] = [];
  for (const f of visibleFields(t)) if (isPictureField(f)) for (const u of imageUrls(r.values[f.key])) if (!out.includes(u)) out.push(u);
  return out;
}

const usd = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 2 });
const usd0 = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
const num = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });

export function moneyText(n: number): string {
  return Math.abs(n) >= 1000 ? usd0.format(n) : usd.format(n);
}

/** One value as text, by field type. */
export function fieldText(f: TrackerField, v: unknown, dirName?: (id: string) => string): string {
  if (v === null || v === undefined || v === '') return '';
  switch (f.type) {
    case 'money': return typeof v === 'number' ? moneyText(v) : String(v);
    case 'number': return typeof v === 'number' ? num.format(v) : String(v);
    case 'percent': return typeof v === 'number' ? `${num.format(v)}%` : String(v);
    case 'date': return typeof v === 'number' ? (v % 86_400_000 === 0 ? dateOnly(v) : dateTime(v)) : String(v);
    case 'boolean': return v ? 'Yes' : 'No';
    case 'agent': return dirName ? dirName(String(v)) : String(v);
    case 'image': return imageUrls(v).length ? 'Photo' : String(v);
    case 'images': { const n = imageUrls(v).length; return n === 1 ? '1 photo' : `${n} photos`; }
    default: return Array.isArray(v) ? v.join(', ') : String(v);
  }
}

export function rollupText(f: TrackerField, n: number): string {
  return f.type === 'money' ? moneyText(n) : f.type === 'percent' ? `${num.format(n)}%` : num.format(n);
}

/** The value a form input shows for a stored value. */
export function inputValue(f: TrackerField, v: unknown): string {
  if (v === null || v === undefined) return '';
  if (Array.isArray(v)) return v.map(String).join('\n');
  if (f.type === 'date' && typeof v === 'number') {
    const d = new Date(v);
    const pad = (x: number) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  return String(v);
}

/** Form text back to an API value (the daemon validates and coerces). */
export function fromInput(f: TrackerField, s: string): string | number | boolean | string[] | null {
  if (s.trim() === '') return null;
  if (f.type === 'images') return imageUrls(s);
  if (NUMERIC_TYPES.has(f.type)) return Number(s);
  if (f.type === 'boolean') return s === 'true';
  if (f.type === 'date') return new Date(s).toISOString();
  return s;
}

export const recordSearchText = (r: TrackerRecord): string => `${r.title} ${Object.values(r.values).map((v) => (Array.isArray(v) ? '' : String(v))).join(' ')} ${r.externalRef ?? ''}`.toLowerCase();
