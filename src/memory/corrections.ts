/**
 * Does an operator's chat message correct the agent or set a standing rule?
 *
 * A short chat turn is usually a question, not worth a reflection pass — except when the owner is
 * telling the agent it got something wrong ("No, put the photos in the card itself", "Why are you
 * using the sandbox? Work off local clones") or how to work from now on. Those are the most direct
 * evidence of what the owner wants, so they are learned however short the turn was.
 *
 * Cheap and deterministic on purpose: it decides whether to spend a reflection, nothing more.
 */

/** How the message opens: a refusal, a "why did you…", or a restatement of what was asked. */
const OPENERS = [
  /^(?:no|nope|nah|wrong|stop|wait)\b[\s,.!:;—-]/,
  /^(?:don'?t|do not|never|please (?:don'?t|do not|stop|never))\b/,
  /^(?:actually|instead)\b/,
  /^that(?:'s| is| was)? (?:not|wrong|incorrect)\b/,
  /^not (?:what|like|quite|that)\b/,
  /^why (?:are|did|do|would|is|were|does|have|has) (?:you|it|this|that|they)\b/,
  /^i (?:said|told you|asked(?: you)?|meant|already|don'?t want|didn'?t (?:ask|want|say))\b/,
  /^you (?:should(?:n'?t| not)?|need(?:ed)? to|keep|didn'?t|forgot|missed|were supposed to|can'?t|must)\b/,
  /^(?:from now on|going forward|in (?:the )?future|next time)\b/,
];

/** Phrases that signal a correction or a standing rule anywhere in the message. */
const ANYWHERE = [
  /\byou keep\b/,
  /\bi (?:keep|already) (?:telling|told|asking|asked|approving)\b/,
  /\bi told you\b/,
  /\bnot what i (?:asked|wanted|meant|said)\b/,
  /\b(?:from now on|going forward)\b/,
  /\bstop (?:doing|using|sending|creating|asking)\b/,
  /\bshould(?:n'?t| not)? have\b/,
  /\b(?:don'?t|do not) ever\b/,
  /\bnever again\b/,
  /\bthat'?s (?:not right|wrong|incorrect)\b/,
  /\bi want (?:it|them|this|the \w+) to be\b.*\bnot\b/,
];

/** The first sentence-ish chunks are where a correction lives; quoted logs further down are not the owner speaking. */
const HEAD_CHARS = 600;

export function isCorrection(message: string | null | undefined): boolean {
  if (typeof message !== 'string') return false;
  const text = message.trim().toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ');
  if (text.length < 4) return false;
  const head = text.slice(0, HEAD_CHARS);
  if (OPENERS.some((re) => re.test(head))) return true;
  // Each sentence may open a correction too ("Great. You should also re-check …").
  for (const sentence of head.split(/(?<=[.!?])\s+/).slice(1, 6)) {
    if (OPENERS.some((re) => re.test(sentence))) return true;
  }
  return ANYWHERE.some((re) => re.test(head));
}
