import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import type { Agent, Department, OrgChartNode } from '../lib/api.js';
import { describeCron, money } from '../lib/format.js';
import { autonomyName, useOrg } from '../lib/org.js';
import { useLiveRuns } from '../lib/work.js';
import { Icon } from './icons.js';
import { AgentSplat } from './splat.js';
import { Chip, Status } from './ui.js';

/* Geometry, in world pixels. A node is a card (avatar, name, role) with its count badge underneath;
   the connectors leave from the badge and arrive at the top of each report's card. */
const SLOT = 172; // width of a leaf's column
const GAP = 16; // between sibling columns
const LEVEL = 216; // from one row's top to the next
const CARD_H = 128;
const BADGE = 26;
const BADGE_TOP = CARD_H + 6;
const EDGE_FROM = BADGE_TOP + BADGE;
const PAD = 48; // around the whole tree
const MIN_K = 0.25;
const MAX_K = 2;
const ROOT = '__you__';

/** What the map draws under you: agents in reporting lines, or departments with their members. */
export type MapNode =
  | { kind: 'agent'; id: string; agent: Agent; department?: Department; isLead: boolean; reports: MapNode[] }
  | { kind: 'dept'; id: string; dept: Department; reports: MapNode[] };

export const fromChart = (ns: OrgChartNode[]): MapNode[] =>
  ns.map((n) => ({ kind: 'agent', id: n.agent.id, agent: n.agent, department: n.department, isLead: n.isLead, reports: fromChart(n.reports) }));

interface Placed {
  id: string;
  node: MapNode | null; // null for the owner at the top
  parent: string | null;
  x: number; // centre
  y: number; // top
  direct: number;
  total: number;
}

interface Layout { placed: Placed[]; byId: Map<string, Placed>; width: number; height: number }

/** Agents below a node (departments are groupings, not people, so they don't count). */
const countAll = (ns: MapNode[]): number => ns.reduce((s, r) => s + (r.kind === 'agent' ? 1 : 0) + countAll(r.reports), 0);

/** A tidy top-down tree: every leaf gets a column, every parent sits centred over its reports. */
function layout(roots: MapNode[], collapsed: Set<string>): Layout {
  interface T { id: string; node: MapNode | null; reports: MapNode[] }
  const kids = (t: T): T[] => (collapsed.has(t.id) ? [] : t.reports.map((r) => ({ id: r.id, node: r, reports: r.reports })));
  const widths = new Map<string, number>();
  const width = (t: T): number => {
    const ks = kids(t);
    const w = ks.length ? ks.reduce((s, k) => s + width(k), 0) + GAP * (ks.length - 1) : SLOT;
    widths.set(t.id, w);
    return w;
  };
  const root: T = { id: ROOT, node: null, reports: roots };
  const total = width(root);
  const placed: Placed[] = [];
  let depthMax = 0;
  const put = (t: T, depth: number, left: number, parent: string | null): number => {
    depthMax = Math.max(depthMax, depth);
    const ks = kids(t);
    const centres: number[] = [];
    let x = left;
    for (const k of ks) {
      centres.push(put(k, depth + 1, x, t.id));
      x += widths.get(k.id)! + GAP;
    }
    const cx = centres.length ? (centres[0]! + centres[centres.length - 1]!) / 2 : left + SLOT / 2;
    placed.push({ id: t.id, node: t.node, parent, x: cx + PAD, y: depth * LEVEL + PAD, direct: t.reports.length, total: countAll(t.reports) });
    return cx;
  };
  put(root, 0, 0, null);
  placed.reverse(); // parents first, so they paint under nothing and read in order for keyboard users
  return { placed, byId: new Map(placed.map((p) => [p.id, p])), width: total + PAD * 2, height: depthMax * LEVEL + EDGE_FROM + PAD * 2 };
}

function edgePath(from: Placed, to: Placed): string {
  const x1 = from.x, y1 = from.y + EDGE_FROM, x2 = to.x, y2 = to.y + 2;
  const ym = (y1 + y2) / 2;
  return `M${x1},${y1} C${x1},${ym} ${x2},${ym} ${x2},${y2}`;
}

const clampK = (k: number) => Math.min(MAX_K, Math.max(MIN_K, k));

interface View { x: number; y: number; k: number }

/** The org chart as a map: drag or scroll to move, pinch or ⌘/Ctrl-scroll to zoom, badges fold a branch away. */
export function OrgMap({ nodes, actions, deptActions }: { nodes: MapNode[]; actions: (a: Agent) => ReactNode; deptActions?: (d: Department) => ReactNode }) {
  const { org, base } = useOrg();
  const navigate = useNavigate();
  const runs = useLiveRuns(org.id);
  const working = useMemo(() => new Set((runs.data ?? []).filter((r) => r.status === 'running').map((r) => r.agentId)), [runs.data]);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [selected, setSelected] = useState<string | null>(null);
  const [view, setView] = useState<View>({ x: 0, y: 0, k: 1 });
  const [glide, setGlide] = useState(false); // ease programmatic moves; drags and wheels follow the hand directly
  const [panning, setPanning] = useState(false);
  const vp = useRef<HTMLDivElement>(null);
  const lay = useMemo(() => layout(nodes, collapsed), [nodes, collapsed]);
  const sel = selected ? lay.byId.get(selected) ?? null : null;
  // Everyone on the map, and who reports to whom, read from the agents themselves so it holds in either view.
  const full = useMemo(() => layout(nodes, new Set()), [nodes]);
  const people = useMemo(() => {
    const byId = new Map<string, Agent>();
    const walk = (ns: MapNode[]) => ns.forEach((n) => { if (n.kind === 'agent') byId.set(n.id, n.agent); walk(n.reports); });
    walk(nodes);
    const reports = new Map<string, Agent[]>();
    for (const a of byId.values()) if (a.reportsTo) reports.set(a.reportsTo, [...(reports.get(a.reportsTo) ?? []), a]);
    return { byId, reports };
  }, [nodes]);

  // The chain from the owner down to the selected agent, so its reporting line lights up.
  const lit = useMemo(() => {
    const s = new Set<string>();
    for (let p = sel; p; p = p.parent ? lay.byId.get(p.parent) ?? null : null) s.add(p.id);
    return s;
  }, [sel, lay]);

  const move = useCallback((next: View | ((v: View) => View), smooth = false) => {
    setGlide(smooth);
    setView(next);
  }, []);

  const zoomAt = useCallback((factor: number, cx: number, cy: number, smooth = false) => {
    move((v) => {
      const k = clampK(v.k * factor);
      const r = k / v.k;
      return { k, x: cx - (cx - v.x) * r, y: cy - (cy - v.y) * r };
    }, smooth);
  }, [move]);

  const fit = useCallback((smooth = true) => {
    const el = vp.current;
    if (!el) return;
    const w = el.clientWidth, h = el.clientHeight;
    // Never shrink past legible: a big team on a small screen starts at the top, centred on you, and pans from there.
    const k = clampK(Math.max(Math.min(w / lay.width, h / lay.height, 1), Math.min(0.6, w / (SLOT * 2.2))));
    const root = lay.byId.get(ROOT)!;
    move({
      k,
      x: lay.width * k <= w ? (w - lay.width * k) / 2 : w / 2 - root.x * k,
      y: lay.height * k <= h ? (h - lay.height * k) / 2 : 56 - PAD * k,
    }, smooth);
  }, [lay, move]);

  // Frame the whole team once it first arrives.
  const framed = useRef(false);
  useLayoutEffect(() => {
    if (framed.current || nodes.length === 0) return;
    framed.current = true;
    fit(false);
  }, [nodes.length, fit]);

  // Wheel: scroll pans, pinch (ctrlKey on trackpads) or ⌘/Ctrl-scroll zooms about the pointer.
  useEffect(() => {
    const el = vp.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if ((e.target as Element).closest('.orgmap-detail')) return;
      e.preventDefault();
      const unit = e.deltaMode === 1 ? 16 : 1;
      if (e.ctrlKey || e.metaKey) {
        const r = el.getBoundingClientRect();
        zoomAt(Math.exp(-e.deltaY * unit * 0.01), e.clientX - r.left, e.clientY - r.top);
      } else {
        move((v) => ({ ...v, x: v.x - e.deltaX * unit, y: v.y - e.deltaY * unit }));
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [zoomAt, move]);

  // Pointers: one drags, two pinch. Capture only once a drag is real, so a plain tap still clicks what it lands on.
  const ptrs = useRef(new Map<number, { x: number; y: number }>());
  const drag = useRef<{ sx: number; sy: number; moved: boolean } | null>(null);
  const dragged = useRef(false);
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if ((e.target as Element).closest('.orgmap-controls, .orgmap-detail')) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    ptrs.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    dragged.current = false;
    if (ptrs.current.size === 1) drag.current = { sx: e.clientX, sy: e.clientY, moved: false };
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const prev = ptrs.current.get(e.pointerId);
    const d = drag.current;
    if (!prev || !d) return;
    const before = [...ptrs.current.values()];
    ptrs.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (!d.moved && (ptrs.current.size > 1 || Math.hypot(e.clientX - d.sx, e.clientY - d.sy) > 4)) {
      d.moved = true;
      setPanning(true);
      e.currentTarget.setPointerCapture(e.pointerId);
    }
    if (!d.moved) return;
    if (ptrs.current.size === 2) {
      const after = [...ptrs.current.values()];
      const r = e.currentTarget.getBoundingClientRect();
      const dist = (p: typeof after) => Math.hypot(p[0]!.x - p[1]!.x, p[0]!.y - p[1]!.y) || 1;
      const mid = (p: typeof after) => ({ x: (p[0]!.x + p[1]!.x) / 2 - r.left, y: (p[0]!.y + p[1]!.y) / 2 - r.top });
      const m0 = mid(before), m1 = mid(after), f = dist(after) / dist(before);
      move((v) => {
        const k = clampK(v.k * f);
        const s = k / v.k;
        return { k, x: m1.x - (m0.x - v.x) * s, y: m1.y - (m0.y - v.y) * s };
      });
    } else {
      move((v) => ({ ...v, x: v.x + e.clientX - prev.x, y: v.y + e.clientY - prev.y }));
    }
  };
  const onPointerEnd = (e: PointerEvent<HTMLDivElement>) => {
    ptrs.current.delete(e.pointerId);
    if (ptrs.current.size === 0) {
      dragged.current = drag.current?.moved ?? false;
      drag.current = null;
      setPanning(false);
    } else if (drag.current) {
      // One finger lifted mid-pinch: carry on panning with the other from where it is.
      const [rest] = [...ptrs.current.values()];
      drag.current = { sx: rest!.x, sy: rest!.y, moved: true };
    }
  };
  const tap = (fn: () => void) => () => {
    if (dragged.current) { dragged.current = false; return; }
    fn();
  };

  // Folding a branch keeps the badge you pressed under your pointer.
  const toggle = (id: string) => {
    const next = new Set(collapsed);
    if (next.has(id)) next.delete(id); else next.add(id);
    const a = lay.byId.get(id), b = layout(nodes, next).byId.get(id);
    if (a && b) move((v) => ({ ...v, x: v.x + (a.x - b.x) * v.k }));
    setCollapsed(next);
  };
  const setAll = (fold: boolean) => {
    const ids = new Set<string>();
    if (fold) {
      const walk = (ns: MapNode[]) => ns.forEach((n) => { if (n.reports.length) { ids.add(n.id); walk(n.reports); } });
      walk(nodes);
    }
    setCollapsed(ids);
    requestAnimationFrame(() => fit());
  };

  const centre = () => {
    const el = vp.current;
    return el ? { x: el.clientWidth / 2, y: el.clientHeight / 2 } : { x: 0, y: 0 };
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if ((e.target as Element).closest('.orgmap-detail')) return;
    const c = centre();
    const step = 80;
    const keys: Record<string, () => void> = {
      '+': () => zoomAt(1.25, c.x, c.y, true), '=': () => zoomAt(1.25, c.x, c.y, true), '-': () => zoomAt(0.8, c.x, c.y, true),
      '0': () => fit(), Escape: () => setSelected(null),
      ArrowLeft: () => move((v) => ({ ...v, x: v.x + step }), true), ArrowRight: () => move((v) => ({ ...v, x: v.x - step }), true),
      ArrowUp: () => move((v) => ({ ...v, y: v.y + step }), true), ArrowDown: () => move((v) => ({ ...v, y: v.y - step }), true),
    };
    const fn = keys[e.key];
    if (fn && !e.metaKey && !e.ctrlKey && !e.altKey) { e.preventDefault(); fn(); }
  };

  // Choosing someone from the details card unfolds whatever hides them and brings them into view.
  const reveal = useRef<string | null>(null); // the selection last brought into view
  const pick = (id: string) => {
    const up: string[] = [];
    for (let p = full.byId.get(id); p?.parent; p = full.byId.get(p.parent)) up.push(p.parent);
    if (up.some((u) => collapsed.has(u))) setCollapsed((c) => new Set([...c].filter((x) => !up.includes(x))));
    setSelected(id);
  };
  // Whoever is selected stays in sight: clear of the details card (beside it on wide screens, above it on phones).
  useLayoutEffect(() => {
    if (!selected) { reveal.current = null; return; }
    const el = vp.current, p = lay.byId.get(selected);
    if (reveal.current === selected || !p || !el) return;
    reveal.current = selected;
    const w = el.clientWidth, h = el.clientHeight, narrow = window.matchMedia('(max-width: 860px)').matches;
    const box = narrow ? { l: 0, r: w, t: 56, b: h * 0.38 } : { l: 0, r: w - 360, t: 56, b: h };
    const left = view.x + (p.x - SLOT / 2) * view.k, right = view.x + (p.x + SLOT / 2) * view.k;
    const top = view.y + p.y * view.k, bottom = view.y + (p.y + CARD_H) * view.k;
    if (left < box.l || right > box.r || top < box.t || bottom > box.b) {
      move((v) => ({ ...v, x: (box.l + box.r) / 2 - p.x * v.k, y: (box.t + box.b) / 2 - (p.y + CARD_H / 2) * v.k }), true);
    }
  }, [lay, selected, view, move]);

  const close = () => { setSelected(null); vp.current?.focus(); };
  const grid = 24 * view.k;
  const anyFolded = collapsed.size > 0;

  return (
    <div ref={vp} className={`orgmap${panning ? ' is-panning' : ''}`} tabIndex={0} role="region"
      aria-label="Org chart map. Drag or scroll to move, pinch or press plus and minus to zoom, 0 to fit."
      style={{ backgroundSize: `${grid}px ${grid}px`, backgroundPosition: `${view.x}px ${view.y}px` }}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerEnd} onPointerCancel={onPointerEnd}
      onClick={(e) => { if (e.target === e.currentTarget || (e.target as Element).classList.contains('orgmap-world')) tap(() => setSelected(null))(); }}
      onKeyDown={onKeyDown}>
      <div className={`orgmap-world${glide ? ' is-gliding' : ''}`} style={{ width: lay.width, height: lay.height, transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})` }}>
        <svg className="orgmap-edges" width={lay.width} height={lay.height} aria-hidden>
          {lay.placed.filter((p) => p.parent).map((p) => (
            <path key={p.id} d={edgePath(lay.byId.get(p.parent!)!, p)} className={lit.has(p.id) ? 'is-lit' : undefined} />
          ))}
        </svg>
        {lay.placed.map((p) => {
          const folded = collapsed.has(p.id);
          const n = p.node;
          const a = n?.kind === 'agent' ? n.agent : undefined;
          const d = n?.kind === 'dept' ? n.dept : undefined;
          return (
            <div key={p.id} className="orgmap-node" style={{ transform: `translate(${p.x - SLOT / 2}px, ${p.y}px)`, width: SLOT }}>
              {a ? (
                <button type="button" className={`orgmap-card${selected === a.id ? ' is-selected' : ''}${a.status !== 'active' ? ' is-quiet' : ''}`}
                  aria-pressed={selected === a.id} aria-label={`${a.name}, ${a.role}`}
                  onClick={tap(() => setSelected(selected === a.id ? null : a.id))}
                  onDoubleClick={() => navigate(`${base}/agents/${a.slug}`)}>
                  <span className="orgmap-avatar">
                    <AgentSplat agent={a} working={working.has(a.id)} className={a.status !== 'active' ? 'is-idle' : undefined} />
                    {a.status !== 'active' ? <span className="orgmap-flag"><Status value={a.status} label="" /></span> : null}
                  </span>
                  <span className="orgmap-name">{a.name}</span>
                  <span className="orgmap-role">{a.role}</span>
                </button>
              ) : d ? (
                <button type="button" className={`orgmap-card${selected === d.id ? ' is-selected' : ''}${d.status === 'archived' ? ' is-quiet' : ''}`}
                  aria-pressed={selected === d.id} aria-label={`${d.name} department`}
                  onClick={tap(() => setSelected(selected === d.id ? null : d.id))}>
                  <span className="orgmap-avatar"><span className="orgmap-folder"><Icon name="dept" size={22} /></span></span>
                  <span className="orgmap-name">{d.name}</span>
                  <span className="orgmap-role">{d.status === 'archived' ? 'Archived' : p.total === 0 ? 'Nobody yet' : `${p.total} ${p.total === 1 ? 'agent' : 'agents'}`}</span>
                </button>
              ) : (
                <div className="orgmap-card orgmap-owner">
                  <span className="orgmap-avatar"><span className="orgmap-you"><Icon name="user" size={24} /></span></span>
                  <span className="orgmap-name">You</span>
                  <span className="orgmap-role">{org.name}</span>
                </div>
              )}
              {p.direct > 0 ? (
                <button type="button" className={`orgmap-badge${folded ? ' is-folded' : ''}`} style={{ top: BADGE_TOP, width: BADGE, height: BADGE }}
                  aria-expanded={!folded} title={folded ? `Show ${p.total} hidden` : `Hide ${p.total} below`}
                  aria-label={`${folded ? 'Show' : 'Hide'} ${p.total} ${p.total === 1 ? 'agent' : 'agents'} under ${a?.name ?? d?.name ?? 'you'}`}
                  onClick={tap(() => toggle(p.id))}>
                  {p.total}
                </button>
              ) : null}
            </div>
          );
        })}
      </div>

      <div className="orgmap-controls" role="toolbar" aria-label="Map controls">
        <button type="button" className="orgmap-tool" onClick={() => { const c = centre(); zoomAt(0.8, c.x, c.y, true); }} aria-label="Zoom out" title="Zoom out (−)"><Icon name="zoomOut" /></button>
        <button type="button" className="orgmap-tool orgmap-zoom" onClick={() => { const c = centre(); zoomAt(1 / view.k, c.x, c.y, true); }} title="Actual size">{Math.round(view.k * 100)}%</button>
        <button type="button" className="orgmap-tool" onClick={() => { const c = centre(); zoomAt(1.25, c.x, c.y, true); }} aria-label="Zoom in" title="Zoom in (+)"><Icon name="zoomIn" /></button>
        <span className="orgmap-sep" aria-hidden />
        <button type="button" className="orgmap-tool" onClick={() => fit()} aria-label="Fit to screen" title="Fit to screen (0)"><Icon name="fit" /></button>
        <button type="button" className="orgmap-tool" onClick={() => setAll(!anyFolded)} aria-label={anyFolded ? 'Expand all' : 'Collapse all'} title={anyFolded ? 'Expand all' : 'Collapse all'}>
          <Icon name={anyFolded ? 'expand' : 'collapse'} />
        </button>
      </div>
      <p className="orgmap-hint" aria-hidden>Drag to move · pinch or ⌘-scroll to zoom · double-click to open</p>

      {sel?.node?.kind === 'agent' ? (
        <Detail key={sel.id} n={sel.node} people={people} working={working.has(sel.id)} onClose={close} onPick={pick} actions={actions} />
      ) : sel?.node?.kind === 'dept' ? (
        <DeptDetail key={sel.id} d={sel.node.dept} members={sel.node.reports.flatMap((m) => (m.kind === 'agent' ? [m.agent] : []))}
          lead={sel.node.dept.leadAgentId ? people.byId.get(sel.node.dept.leadAgentId) : undefined} onClose={close} onPick={pick} actions={deptActions} />
      ) : null}
    </div>
  );
}

type People = { byId: Map<string, Agent>; reports: Map<string, Agent[]> };

function Detail({ n, people, working, onClose, onPick, actions }: {
  n: Extract<MapNode, { kind: 'agent' }>; people: People; working: boolean;
  onClose: () => void; onPick: (id: string) => void; actions: (a: Agent) => ReactNode;
}) {
  const { base } = useOrg();
  const a = n.agent;
  const parent = a.reportsTo ? people.byId.get(a.reportsTo) ?? null : null;
  const direct = people.reports.get(a.id) ?? [];
  const below = (id: string): number => (people.reports.get(id) ?? []).reduce((s, r) => s + 1 + below(r.id), 0);
  const total = below(a.id);
  return (
    <aside className="orgmap-detail" aria-label={`${a.name} details`} onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }}>
      <header className="orgmap-detail-head">
        <AgentSplat agent={a} working={working} className={`splat-lg${a.status !== 'active' ? ' is-idle' : ''}`} />
        <div className="orgmap-detail-title">
          <Link className="agent-name" to={`${base}/agents/${a.slug}`}>{a.name}</Link>
          <span className="dim">{a.role}</span>
        </div>
        <button type="button" className="orgmap-tool" onClick={onClose} aria-label="Close details"><Icon name="close" /></button>
      </header>
      <div className="row row-tight">
        <Status value={a.status} label={a.status === 'paused' && a.pausedReason ? `Paused: ${a.pausedReason}` : undefined} />
        {working ? <Chip tone="info">Working now</Chip> : null}
        {n.isLead ? <Chip tone="info">Lead</Chip> : null}
        {n.department ? <Chip><Icon name="dept" size={12} />{n.department.name}</Chip> : null}
      </div>
      <dl className="orgmap-facts">
        <div><dt><Icon name="reports" size={13} />Reports to</dt><dd>{parent ? <button type="button" className="link-button" onClick={() => onPick(parent.id)}>{parent.name}</button> : 'You'}</dd></div>
        <div><dt><Icon name="agents" size={13} />Team</dt><dd>{direct.length === 0 ? 'No reports' : `${direct.length} direct${total > direct.length ? `, ${total} in all` : ''}`}</dd></div>
        <div><dt><Icon name="gauge" size={13} />Autonomy</dt><dd>{autonomyName(a.autonomyLevel)}</dd></div>
        <div><dt><Icon name="time" size={13} />Heartbeat</dt><dd>{a.heartbeatCron ? describeCron(a.heartbeatCron).text : 'None'}</dd></div>
        <div><dt><Icon name="budget" size={13} />Budget</dt><dd>{a.budgetUsd == null ? 'No cap' : `${money(a.budgetUsd)} a month`}</dd></div>
      </dl>
      <People list={direct} onPick={onPick} />
      <div className="orgmap-detail-actions">
        {actions(a) ?? null}
        <Link className="btn btn-primary btn-sm" to={`${base}/agents/${a.slug}`}>Open profile<Icon name="right" size={14} /></Link>
      </div>
    </aside>
  );
}

function People({ list, onPick }: { list: Agent[]; onPick: (id: string) => void }) {
  if (list.length === 0) return null;
  return (
    <div className="orgmap-reports">
      {list.map((r) => (
        <button key={r.id} type="button" className="orgmap-report" onClick={() => onPick(r.id)} title={r.role}>
          <AgentSplat agent={r} className="splat-sm" /><span className="truncate">{r.name}</span>
        </button>
      ))}
    </div>
  );
}

function DeptDetail({ d, members, lead, onClose, onPick, actions }: {
  d: Department; members: Agent[]; lead?: Agent; onClose: () => void; onPick: (id: string) => void; actions?: (d: Department) => ReactNode;
}) {
  return (
    <aside className="orgmap-detail" aria-label={`${d.name} details`} onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }}>
      <header className="orgmap-detail-head">
        <span className="orgmap-folder"><Icon name="dept" size={22} /></span>
        <div className="orgmap-detail-title">
          <strong className="agent-name">{d.name}</strong>
          <span className="dim">{members.length === 0 ? 'Nobody works here yet' : `${members.length} ${members.length === 1 ? 'agent' : 'agents'}`}</span>
        </div>
        <button type="button" className="orgmap-tool" onClick={onClose} aria-label="Close details"><Icon name="close" /></button>
      </header>
      {d.status === 'archived' ? <div className="row row-tight"><Chip>Archived</Chip></div> : null}
      <p className="prose dim orgmap-charter">{d.charter || 'No charter written yet.'}</p>
      <dl className="orgmap-facts">
        <div><dt><Icon name="reports" size={13} />Lead</dt><dd>{lead ? <button type="button" className="link-button" onClick={() => onPick(lead.id)}>{lead.name}</button> : 'None'}</dd></div>
        <div><dt><Icon name="budget" size={13} />Budget</dt><dd>{d.budgetUsd == null ? 'No cap' : `${money(d.budgetUsd)} a month`}</dd></div>
        <div><dt><Icon name="skills" size={13} />Shared skills</dt><dd>{d.sharedSkills.length}</dd></div>
        <div><dt><Icon name="connectors" size={13} />Shared connectors</dt><dd>{d.sharedConnectors.length}</dd></div>
      </dl>
      <People list={members} onPick={onPick} />
      {actions ? <div className="orgmap-detail-actions">{actions(d)}</div> : null}
    </aside>
  );
}
