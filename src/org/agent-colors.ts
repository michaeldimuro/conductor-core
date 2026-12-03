/** Colours an agent's splat can be: solid, saturated enough to read on light and dark pages. */
export const AGENT_COLORS: readonly string[] = [
  '#ef6351', // tomato
  '#f4a259', // apricot
  '#f2c14e', // mustard
  '#8cc084', // sage
  '#4cb18f', // jade
  '#3fa7c4', // lagoon
  '#5b8def', // cornflower
  '#8b6fe8', // iris
  '#c86fd6', // orchid
  '#ec6fa6', // bubblegum
  '#a47551', // cocoa
  '#6b7a8f', // slate
];

export const AGENT_COLOR_RE = /^#[0-9a-f]{6}$/i;

export function randomAgentColor(random: () => number = Math.random): string {
  return AGENT_COLORS[Math.floor(random() * AGENT_COLORS.length)]!;
}

/** A stable colour for an agent without one (or a name-only template agent). */
export function fallbackAgentColor(seed: string): string {
  return AGENT_COLORS[hash(seed) % AGENT_COLORS.length]!;
}

export function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}
