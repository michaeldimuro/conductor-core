import { useMemo } from 'react';
import { fallbackAgentColor, hash } from '../../../src/org/agent-colors.js';

export interface SplatAgent { id?: string; name: string; color?: string | null }

/** A small seeded random stream, so an agent's outline is the same on every render and device. */
function rng(seed: number): () => number {
  let s = seed || 1;
  return () => {
    s = Math.imul(s ^ (s >>> 15), 1 | s);
    s ^= s + Math.imul(s ^ (s >>> 7), 61 | s);
    return ((s ^ (s >>> 14)) >>> 0) / 4294967296;
  };
}

/** A closed, smooth blob through jittered points around (50, 50), plus a couple of droplets thrown off its edge. */
function splatShape(seed: string): { body: string; drops: Array<{ x: number; y: number; r: number }> } {
  const rand = rng(hash(seed));
  const n = 9;
  const pts = Array.from({ length: n }, (_, i) => {
    const a = (i / n) * Math.PI * 2 + (rand() - 0.5) * 0.35;
    const r = 31 + rand() * 6;
    return [50 + Math.cos(a) * r, 50 + Math.sin(a) * r] as const;
  });
  // Catmull-Rom through the points, written as cubic Béziers.
  let body = `M${pts[0]![0].toFixed(1)},${pts[0]![1].toFixed(1)}`;
  for (let i = 0; i < n; i++) {
    const p0 = pts[(i - 1 + n) % n]!, p1 = pts[i]!, p2 = pts[(i + 1) % n]!, p3 = pts[(i + 2) % n]!;
    const c1 = [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6];
    const c2 = [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6];
    body += `C${c1[0]!.toFixed(1)},${c1[1]!.toFixed(1)} ${c2[0]!.toFixed(1)},${c2[1]!.toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
  }
  // Two droplets, thrown at least a third of a turn apart so they never clump.
  const first = rand() * Math.PI * 2;
  const drops = [first, first + Math.PI * (0.7 + rand() * 0.6)].map((a) => {
    const d = 41 + rand() * 2;
    return { x: 50 + Math.cos(a) * d, y: 50 + Math.sin(a) * d, r: 2.5 + rand() * 2 };
  });
  return { body, drops };
}

/** Dark features on light fills, light features on dark ones. */
function inkFor(hex: string): string {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  const lum = 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  return lum > 0.3 ? '#1c1b22' : '#ffffff';
}

/** An agent drawn as a little coloured splat with a face. */
export function AgentSplat({ agent, size, working, className, title }: {
  agent: SplatAgent;
  size?: number;
  working?: boolean;
  className?: string;
  title?: string;
}) {
  const seed = agent.id ?? agent.name;
  const color = agent.color ?? fallbackAgentColor(seed);
  const shape = useMemo(() => splatShape(seed), [seed]);
  const ink = inkFor(color);
  const style = size ? { width: size, height: size } : undefined;
  return (
    <span className={`splat${working ? ' is-working' : ''}${className ? ` ${className}` : ''}`} style={style}
      role={title ? 'img' : undefined} aria-label={title} aria-hidden={title ? undefined : true} title={title}>
      <svg viewBox="0 0 100 100" width="100%" height="100%">
        <g className="splat-body" fill={color}>
          <path d={shape.body} />
          {shape.drops.map((d, i) => <circle key={i} cx={d.x} cy={d.y} r={d.r} />)}
        </g>
        <g className="splat-face" fill={ink}>
          <ellipse className="splat-eye" cx="40" cy="45" rx="4.6" ry="6" />
          <ellipse className="splat-eye" cx="60" cy="45" rx="4.6" ry="6" />
          <path d="M42 58 Q50 65 58 58" fill="none" stroke={ink} strokeWidth="4" strokeLinecap="round" />
        </g>
      </svg>
    </span>
  );
}
