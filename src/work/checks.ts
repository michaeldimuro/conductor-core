import { z } from 'zod';
import type { IssueCheck } from '../db/schema/work.js';

/**
 * Acceptance checks: the gate in front of "done". An issue can carry checks a
 * program evaluates — a file was produced, records landed in a tracker, the
 * child issues are done, each criterion cites a source — so "finished" means
 * the check passed, not that the agent said so. A red gate returns the unit
 * with a scoped verdict (what failed, the evidence, what to fix) instead of a
 * bare refusal; repeated red gates mean the plan is wrong and go up the line.
 */

export type { IssueCheck };

export const MAX_GATE_FAILURES = 3;
/** Rejections before the issue goes back to whoever planned it instead of round again. */
export const MAX_REWORK = 3;

const label = z.string().trim().min(1).max(300);
export const checkInput = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('artifact'), label, pattern: z.string().trim().min(1).max(200).optional().describe('File-name glob, e.g. "*.csv". Default: any file.') }),
  z.strictObject({
    kind: z.literal('tracker'), label,
    tracker: z.string().trim().min(1).max(200).describe('Tracker slug or id.'),
    stages: z.array(z.string().min(1).max(60)).min(1).max(20).optional(),
    min: z.number().int().min(1).max(10_000).optional().describe('Records linked to this issue (default 1).'),
  }),
  z.strictObject({ kind: z.literal('children_done'), label }),
  z.strictObject({ kind: z.literal('evidence'), label: label.describe('The criterion; the report must cite a source for it (a URL, a file path, #issue or record id).') }),
]);
export const checksInput = z.array(checkInput).max(20);

export interface CheckResult {
  index: number;
  label: string;
  kind: IssueCheck['kind'];
  ok: boolean;
  /** Why it is red (or what made it green). */
  detail: string;
}

export interface GateInput {
  checks: IssueCheck[];
  /** Names of files attached to the issue, including ones attached by this report. */
  files: string[];
  children: Array<{ number: number; title: string; status: string }>;
  /** Records in a tracker linked to this issue, optionally only in some stages. Null when the tracker does not exist. */
  trackerCount: (tracker: string, stages?: string[]) => number | null;
  /** Evidence given with the report, keyed by check number (1-based) or label. */
  evidence?: Record<string, string>;
}

const globToRegExp = (glob: string): RegExp =>
  new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');

/** A source a reader can follow: a URL, a file path, an issue reference or a record id. */
const CITES_SOURCE = /(https?:\/\/\S+|(?:^|\s)[~./]?[\w.-]+\/[\w./-]+|#\d+\b|\b(?:iss|trr|run|cmt)_[0-9A-Z]{10,})/;

export function evaluateChecks(g: GateInput): CheckResult[] {
  return g.checks.map((c, i) => {
    const base = { index: i + 1, label: c.label, kind: c.kind };
    switch (c.kind) {
      case 'artifact': {
        const re = c.pattern ? globToRegExp(c.pattern) : null;
        const hit = g.files.find((f) => !re || re.test(f));
        return { ...base, ok: !!hit, detail: hit ? `file ${hit}` : `no attached file${c.pattern ? ` matching ${c.pattern}` : ''}` };
      }
      case 'tracker': {
        const n = g.trackerCount(c.tracker, c.stages);
        const min = c.min ?? 1;
        if (n === null) return { ...base, ok: false, detail: `tracker "${c.tracker}" does not exist` };
        return { ...base, ok: n >= min, detail: `${n} of ${min} record(s) linked to this issue${c.stages ? ` in ${c.stages.join('/')}` : ''}` };
      }
      case 'children_done': {
        const open = g.children.filter((x) => x.status !== 'done');
        return { ...base, ok: open.length === 0, detail: open.length ? `not done: ${open.map((x) => `#${x.number} ${x.title} [${x.status}]`).join('; ')}` : 'all child issues done' };
      }
      case 'evidence': {
        const ev = (g.evidence?.[String(i + 1)] ?? g.evidence?.[c.label] ?? '').trim();
        if (!ev) return { ...base, ok: false, detail: 'no evidence given' };
        return CITES_SOURCE.test(ev) ? { ...base, ok: true, detail: ev.slice(0, 200) } : { ...base, ok: false, detail: 'evidence cites no source (a URL, a file path, #issue or record id)' };
      }
    }
  });
}

/** The scoped return for a red gate: what failed, the evidence, and how far a fix may reach. */
export function redVerdict(issue: { number: number; title: string }, results: CheckResult[], attempt: number): string {
  const red = results.filter((r) => !r.ok);
  return [
    `UNIT      #${issue.number} ${issue.title}`,
    'VERDICT   red — not done yet',
    `REASON    ${red.length} of ${results.length} acceptance check(s) failed`,
    ...red.map((r) => `EVIDENCE  [${r.index}] ${r.label}: ${r.detail}`),
    'SCOPE     fix only what these checks name, then report again',
    `ATTEMPT   ${attempt} of ${MAX_GATE_FAILURES}${attempt >= MAX_GATE_FAILURES ? ' — the plan behind this issue goes back up the line' : ''}`,
  ].join('\n');
}

export function checksBrief(checks: IssueCheck[]): string[] {
  return checks.map((c, i) => {
    const what = c.kind === 'artifact' ? `attach a file${c.pattern ? ` matching ${c.pattern}` : ''}`
      : c.kind === 'tracker' ? `${c.min ?? 1}+ record(s) in tracker "${c.tracker}" linked to this issue${c.stages ? ` in ${c.stages.join('/')}` : ''}`
      : c.kind === 'children_done' ? 'every child issue done'
      : 'give evidence citing a source in report_progress `evidence`';
    return `${i + 1}. ${c.label} — ${what}`;
  });
}
