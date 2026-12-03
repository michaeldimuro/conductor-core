import { useState } from 'react';
import { formatWait, parseWait } from '../../../src/work/waits.js';
import type { Issue } from '../lib/api.js';
import { toLocalInput } from './RoutineForm.js';
import { Field, FormShell, Modal } from './ui.js';

/**
 * Moving an issue to Scheduled asks when it resumes: a scheduled issue waits only for that time,
 * then reopens and wakes its assignee on its own. `onSave` gets the `blockedReason` to send with it.
 */
export function ScheduleDialog({ issue, onClose, onSave }: {
  issue: Pick<Issue, 'number' | 'title' | 'status' | 'blockedReason'> | null;
  onClose: () => void;
  onSave: (blockedReason: string) => Promise<unknown>;
}) {
  return (
    <Modal open={issue !== null} onClose={onClose} title={issue ? `Schedule #${issue.number}` : 'Schedule'}>
      {issue ? <ScheduleForm key={issue.number} issue={issue} onClose={onClose} onSave={onSave} /> : null}
    </Modal>
  );
}

function ScheduleForm({ issue, onClose, onSave }: {
  issue: Pick<Issue, 'title' | 'status' | 'blockedReason'>;
  onClose: () => void;
  onSave: (blockedReason: string) => Promise<unknown>;
}) {
  const current = issue.status === 'scheduled' ? parseWait(issue.blockedReason) : null;
  const [at, setAt] = useState(() => toLocalInput(current?.kind === 'until' ? current.until : Date.now() + 86_400_000));
  const [note, setNote] = useState(current?.kind === 'until' ? current.note : '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(undefined);
  const submit = () => {
    const until = new Date(at).getTime();
    if (!Number.isFinite(until)) return setError(new Error('Pick the date and time it should resume.'));
    if (until <= Date.now()) return setError(new Error('Pick a time in the future.'));
    setBusy(true);
    setError(undefined);
    onSave(formatWait({ kind: 'until', until, note: note.trim() })).then(onClose, (e: unknown) => {
      setBusy(false);
      setError(e);
    });
  };
  return (
    <FormShell onSubmit={submit} onCancel={onClose} busy={busy} error={error} submitLabel="Schedule">
      <p className="muted">“{issue.title}” waits until then, reopens on its own and wakes its assignee.</p>
      <Field label="Resume at (this Mac's local time)">
        <input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} required />
      </Field>
      <Field label="Note" hint="Optional: why it waits until then.">
        <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Run after the launch on Friday" maxLength={1800} />
      </Field>
    </FormShell>
  );
}
