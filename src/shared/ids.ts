import { monotonicFactory } from 'ulid';

/**
 * Monotonic: two ids minted in the same millisecond still sort in creation order, so `ORDER BY createdAt, id`
 * is a true creation order (chat history, timelines) instead of a coin flip on ties.
 */
const ulid = monotonicFactory();

/** Entity id prefixes. Every id is `<prefix>_<ulid>` so logs are self-describing. */
export const ID_PREFIX = {
  org: 'org',
  dept: 'dept',
  agent: 'agt',
  goal: 'goal',
  project: 'proj',
  issue: 'iss',
  comment: 'cmt',
  run: 'run',
  runEvent: 'rev',
  job: 'job',
  skill: 'skl',
  skillVersion: 'skv',
  evalCase: 'evc',
  connector: 'con',
  grant: 'grt',
  toolCall: 'tc',
  memory: 'mem',
  approval: 'apr',
  browserProfile: 'bp',
  browserSession: 'bs',
  ledger: 'led',
  activity: 'act',
  revision: 'rvn',
  token: 'tok',
  gateway: 'gw',
  webhook: 'wh',
  playbook: 'pb',
  scorecard: 'sc',
  loginSession: 'lgn',
  chatMessage: 'chm',
  meeting: 'mtg',
  meetingTurn: 'mtt',
  actionItem: 'mai',
  routine: 'rtn',
  tracker: 'trk',
  trackerRecord: 'trr',
  trackerEvent: 'tre',
  memoryEdge: 'mge',
  notification: 'ntf',
} as const;

export type IdKind = keyof typeof ID_PREFIX;

export function newId(kind: IdKind): string {
  return `${ID_PREFIX[kind]}_${ulid()}`;
}

/** URL/filesystem-safe slug. Never returns an empty string or a path-traversal segment. */
export function slugify(input: string): string {
  const s = input
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return s.length > 0 ? s : 'unnamed';
}

/** A name says what the workflow is: words, not an id ("procedure-9jqak9fc", "issue-1234-fix" are not). */
export function isMeaningfulSkillName(name: string): boolean {
  if (name.length < 3 || name.length > 48) return false;
  if (/^procedure(-|$)/.test(name)) return false;
  const parts = name.split('-');
  if (parts.length > 6) return false;
  // Id-like segments: letters and digits mixed (9jqak9fc), or long numbers.
  if (parts.some((p) => (/\d/.test(p) && /[a-z]/.test(p) && p.length >= 5) || /^\d{3,}$/.test(p))) return false;
  return parts.some((p) => /^[a-z]{3,}$/.test(p));
}
