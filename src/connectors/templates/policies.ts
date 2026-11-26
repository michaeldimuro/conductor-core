import type { ToolPolicy } from '../../contracts/types.js';

/**
 * Delete-style actions ask first by default (glob keys, matched case-insensitively).
 *
 * Sends, publishes and payments are deliberately NOT name-globbed here: the
 * default gates (`gates.ts`) already catch them with better judgement — a send
 * asks only the first time a recipient is addressed, a payment asks always,
 * spend over the threshold asks always, publishing asks always. A blanket
 * `*send*` / `*post*` glob would ask on every message to a known contact and on
 * reads such as `list_posts`, which is exactly the approval noise that stops the
 * platform from running on its own.
 */
const GUARDED: Record<string, ToolPolicy> = {
  '*delete*': 'ask',
  '*remove*': 'ask',
  '*destroy*': 'ask',
};

export const guarded = (extra: Record<string, ToolPolicy> = {}): Record<string, ToolPolicy> => ({ ...GUARDED, ...extra });

/** Money moves: creating, changing, cancelling or refunding billing objects asks first. */
export const MONEY: Record<string, ToolPolicy> = {
  '*pay*': 'ask', '*refund*': 'ask', '*charge*': 'ask', '*create*': 'ask', '*update*': 'ask', '*cancel*': 'ask', '*finalize*': 'ask',
};

/** Schema changes and raw SQL can drop data; reads and ordinary queries through typed tools run. */
export const DATABASE: Record<string, ToolPolicy> = {
  '*drop*': 'ask', '*truncate*': 'ask', '*migration*': 'ask', '*execute_sql*': 'ask', '*run_sql*': 'ask', '*reset*': 'ask',
};

/** Shipping to production asks; reading logs and statuses runs. */
export const DEPLOY: Record<string, ToolPolicy> = { '*deploy*': 'ask', '*rollback*': 'ask', '*scale*': 'ask', '*promote*': 'ask' };
