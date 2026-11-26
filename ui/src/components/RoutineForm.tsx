import { useState } from 'react';
import { api } from '../lib/api.js';
import type { Routine } from '../lib/api.js';
import { dateTime, describeCron } from '../lib/format.js';
import { k, useOrg, type Directory } from '../lib/org.js';
import { useAction } from '../lib/query.js';
import { Field, FormShell, Segmented } from './ui.js';

const PRESETS: ReadonlyArray<{ label: string; value: string }> = [
  { label: 'Every hour', value: '0 * * * *' },
  { label: 'Every day at 09:00', value: '0 9 * * *' },
  { label: 'Weekdays at 09:00', value: '0 9 * * 1-5' },
  { label: 'Mondays at 09:00', value: '0 9 * * 1' },
  { label: 'First of the month at 09:00', value: '0 9 1 * *' },
];

/** `<input type="datetime-local">` value in the browser's time zone. */
export function toLocalInput(ts: number): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function ScheduleCron({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const preview = value.trim() ? describeCron(value) : { valid: false, text: 'Pick a schedule', next: [] };
  return (
    <Field
      label="Repeats (cron, this Mac's local time)"
      wide
      hint={<span className={preview.valid ? undefined : 'cron-bad'} aria-live="polite">{preview.text}{preview.next.length ? `. Next: ${preview.next.map((t) => dateTime(t)).join(', ')}` : ''}</span>}
    >
      <div className="row">
        <input className="mono grow" value={value} onChange={(e) => onChange(e.target.value)} placeholder="0 9 * * 1-5" aria-invalid={preview.valid ? undefined : true} autoCapitalize="none" spellCheck={false} style={{ width: 'auto' }} />
        <select aria-label="Schedule presets" value={PRESETS.some((p) => p.value === value) ? value : 'custom'} onChange={(e) => e.target.value !== 'custom' && onChange(e.target.value)} style={{ width: 'auto' }}>
          {PRESETS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
          <option value="custom">Custom</option>
        </select>
      </div>
    </Field>
  );
}

/** Create or edit a routine (recurring) or a one-off scheduled run. */
export function RoutineForm({ routine, dir, onClose }: { routine?: Routine; dir: Directory; onClose: () => void }) {
  const { org } = useOrg();
  const [kind, setKind] = useState<Routine['kind']>(routine?.kind ?? 'recurring');
  const [agentId, setAgentId] = useState(routine?.agentId ?? dir.staff[0]?.id ?? '');
  const [title, setTitle] = useState(routine?.title ?? '');
  const [prompt, setPrompt] = useState(routine?.prompt ?? '');
  const [cron, setCron] = useState(routine?.cron ?? '0 9 * * 1-5');
  const [at, setAt] = useState(toLocalInput(routine?.runAt ?? Date.now() + 3_600_000));
  const [issue, setIssue] = useState('');
  const save = useAction(async () => {
    const runAt = new Date(at).getTime();
    if (kind === 'once' && !(runAt > Date.now())) throw new Error('Pick a time in the future.');
    let issueId: string | null | undefined;
    if (issue.trim()) issueId = (await api.getIssue(org.id, issue.trim().replace(/^#/, ''))).id;
    const schedule = kind === 'recurring' ? { cron: cron.trim() } : { runAt };
    if (routine) await api.updateRoutine(org.id, routine.id, { agentId, title: title.trim(), prompt, ...schedule, ...(issueId ? { issueId } : {}) });
    else await api.createRoutine(org.id, { kind, agentId, title: title.trim(), prompt, ...schedule, ...(issueId ? { issueId } : {}) });
    onClose();
  }, { invalidate: [k(org.id, 'schedule')], success: routine ? 'Saved' : kind === 'once' ? 'Scheduled' : 'Routine created' });

  return (
    <FormShell onSubmit={() => void save.run()} onCancel={onClose} busy={save.busy} error={save.error} submitLabel={routine ? 'Save' : kind === 'once' ? 'Schedule' : 'Create routine'}>
      <div className="form-grid">
        {!routine ? (
          <Field label="Kind" wide>
            <Segmented label="Kind" value={kind} onChange={setKind} options={[{ value: 'recurring', label: 'Recurring routine' }, { value: 'once', label: 'One-off' }]} />
          </Field>
        ) : null}
        <Field label="Name"><input value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={200} placeholder="Weekly metrics report" /></Field>
        <Field label="Agent">
          <select value={agentId} onChange={(e) => setAgentId(e.target.value)} required>
            <option value="" disabled>Choose</option>
            {dir.staff.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </Field>
        <Field label="What to do" wide hint="The agent is woken with these instructions when it is due.">
          <textarea rows={4} value={prompt} onChange={(e) => setPrompt(e.target.value)} maxLength={20_000} placeholder="Pull last week's signups and revenue, compare with the week before, and post the summary on the metrics issue." />
        </Field>
        {kind === 'recurring' ? <ScheduleCron value={cron} onChange={setCron} /> : (
          <Field label="When" hint="Your browser's local time. It runs once, then disappears from this list.">
            <input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} required />
          </Field>
        )}
        <Field label="Issue (optional)" hint={routine?.issueId ? 'Leave empty to keep the current issue.' : 'Pin the run to an issue by number.'}>
          <input value={issue} onChange={(e) => setIssue(e.target.value)} placeholder="#12" inputMode="numeric" />
        </Field>
      </div>
    </FormShell>
  );
}
