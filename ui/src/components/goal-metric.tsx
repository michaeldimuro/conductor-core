import type { Goal, GoalNode } from '../lib/api.js';
import { useTrackers } from '../lib/trackers.js';
import { Chip, Field } from './ui.js';

type Pace = NonNullable<GoalNode['pace']>;

const PACE: Record<Pace['status'], { tone: 'go' | 'warn' | 'stop' | 'info' | 'idle'; label: string }> = {
  achieved: { tone: 'go', label: 'Achieved' },
  on_track: { tone: 'go', label: 'On pace' },
  behind: { tone: 'warn', label: 'Behind pace' },
  at_risk: { tone: 'stop', label: 'At risk' },
  overdue: { tone: 'stop', label: 'Overdue' },
  no_target: { tone: 'idle', label: 'No target' },
};

const num = (v: number, unit: string) => {
  const text = Math.abs(v) >= 1000 ? Math.round(v).toLocaleString() : String(Math.round(v * 100) / 100);
  return unit === '$' ? `$${text}` : unit ? `${text} ${unit}` : text;
};

/** A measured goal's number, its meter and how it is pacing against the due date. Nothing for a goal without a numeric target. */
export function GoalProgress({ goal, pace }: { goal: Goal; pace?: GoalNode['pace'] }) {
  if (goal.targetValue === null || goal.targetValue === undefined) return null;
  const p = pace ?? null;
  const progress = Math.max(0, Math.min(1, p?.progress ?? 0));
  const expected = p?.expected === null || p?.expected === undefined ? null : Math.max(0, Math.min(1, p.expected));
  const look = p ? PACE[p.status] : null;
  return (
    <div className="goal-metric">
      <div className="row row-tight">
        <strong>{num(goal.currentValue ?? goal.startValue ?? 0, goal.unit)}</strong>
        <span className="muted">of {num(goal.targetValue, goal.unit)}</span>
        {look ? <Chip tone={look.tone}>{look.label}</Chip> : null}
        {p?.daysLeft !== null && p?.daysLeft !== undefined && p.status !== 'achieved' ? (
          <span className="muted">{p.daysLeft >= 0 ? `${p.daysLeft} days left` : `${-p.daysLeft} days over`}</span>
        ) : null}
        {goal.metricSource ? <span className="muted">· measured from a tracker</span> : null}
      </div>
      <div className={`meter meter-${look?.tone === 'stop' ? 'stop' : look?.tone === 'warn' ? 'warn' : 'go'} goal-metric-meter`} role="meter"
        aria-label="Progress to target" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(progress * 100)}>
        <span className="meter-fill" style={{ width: `${progress * 100}%` }} />
        {expected !== null ? <span className="goal-metric-expected" style={{ left: `${expected * 100}%` }} title={`Expected by now: ${Math.round(expected * 100)}%`} /> : null}
      </div>
    </div>
  );
}

export interface MetricDraft {
  unit: string;
  start: string;
  target: string;
  current: string;
  tracker: string;
  field: string;
  stages: string[];
}

export const metricDraft = (g?: Goal): MetricDraft => ({
  unit: g?.unit ?? '',
  start: g?.startValue === null || g?.startValue === undefined ? '' : String(g.startValue),
  target: g?.targetValue === null || g?.targetValue === undefined ? '' : String(g.targetValue),
  current: g?.currentValue === null || g?.currentValue === undefined ? '' : String(g.currentValue),
  tracker: g?.metricSource?.trackerId ?? '',
  field: g?.metricSource?.field ?? '',
  stages: g?.metricSource?.stages ?? [],
});

const toNum = (s: string): number | null => {
  const v = Number(s.replace(/[$,%\s]/g, ''));
  return s.trim() === '' || !Number.isFinite(v) ? null : v;
};

/** The draft as goal input fields. */
export function metricInput(m: MetricDraft) {
  const source = m.tracker ? { trackerId: m.tracker, ...(m.field ? { field: m.field } : {}), ...(m.stages.length ? { stages: m.stages } : {}) } : null;
  return {
    unit: m.unit.trim(), startValue: toNum(m.start), targetValue: toNum(m.target), metricSource: source,
    ...(source ? {} : { currentValue: toNum(m.current) }),
  };
}

/** Numeric target fields for the goal form; the number can be read live from a tracker. */
export function MetricFields({ orgId, value, onChange }: { orgId: string; value: MetricDraft; onChange: (m: MetricDraft) => void }) {
  const trackers = (useTrackers(orgId).data ?? []).map((d) => d.tracker);
  const t = trackers.find((x) => x.id === value.tracker || x.slug === value.tracker);
  const set = (patch: Partial<MetricDraft>) => onChange({ ...value, ...patch });
  const numeric = (t?.fields ?? []).filter((f) => ['number', 'money', 'percent'].includes(f.type) && !f.hidden);
  return (
    <>
      <Field label="Unit" hint="$, customers, signups…"><input value={value.unit} onChange={(e) => set({ unit: e.target.value })} maxLength={30} placeholder="$" /></Field>
      <Field label="Start value"><input inputMode="decimal" value={value.start} onChange={(e) => set({ start: e.target.value })} placeholder="1,000" /></Field>
      <Field label="Target value" hint="A number lets Conductor track pace and re-plan until it is reached."><input inputMode="decimal" value={value.target} onChange={(e) => set({ target: e.target.value })} placeholder="10,000" /></Field>
      <Field label="Measured from">
        <select value={value.tracker} onChange={(e) => set({ tracker: e.target.value, field: '', stages: [] })}>
          <option value="">Reported by agents</option>
          {trackers.map((x) => <option key={x.id} value={x.id}>{x.name} tracker</option>)}
        </select>
      </Field>
      {t ? (
        <>
          <Field label="Sum of">
            <select value={value.field} onChange={(e) => set({ field: e.target.value })}>
              <option value="">Record count</option>
              {numeric.map((f) => <option key={f.key} value={f.key}>{f.label}</option>)}
            </select>
          </Field>
          <Field label="Counting stages" hint="None selected counts every stage." wide>
            <div className="row row-tight">
              {t.stages.map((s) => (
                <label key={s.key} className="row row-tight">
                  <input type="checkbox" checked={value.stages.includes(s.key)}
                    onChange={(e) => set({ stages: e.target.checked ? [...value.stages, s.key] : value.stages.filter((k) => k !== s.key) })} />
                  {s.label}
                </label>
              ))}
            </div>
          </Field>
        </>
      ) : (
        <Field label="Current value"><input inputMode="decimal" value={value.current} onChange={(e) => set({ current: e.target.value })} /></Field>
      )}
    </>
  );
}
