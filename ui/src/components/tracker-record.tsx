import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Icon, type IconName } from './icons.js';
import { Button, Chip, ConfirmButton, ErrorNote, Field, Loading, Modal, Segmented } from './ui.js';
import { Markdown } from './markdown.js';
import { api } from '../lib/api.js';
import type { Tracker, TrackerEvent, TrackerField, TrackerRecord } from '../lib/api.js';
import { ago, dateTime } from '../lib/format.js';
import { k, useDirectory, useOrg, type Directory } from '../lib/org.js';
import { useAction, useQuery } from '../lib/query.js';
import { fieldText, fromInput, imageUrls, inputValue, isPictureField, recordImages, stageLabel, stageTone, visibleFields } from '../lib/trackers.js';
import { Gallery } from './picture.js';
import { AppFrame, useApps } from './app-frame.js';

const EVENT_META: Record<TrackerEvent['kind'], { icon: IconName; label: string }> = {
  note: { icon: 'description', label: 'Note' },
  message_out: { icon: 'send', label: 'Message sent' },
  message_in: { icon: 'mail', label: 'Message received' },
  offer: { icon: 'costs', label: 'Offer' },
  call: { icon: 'phone', label: 'Call' },
  stage: { icon: 'right', label: 'Moved' },
  update: { icon: 'edit', label: 'Updated' },
  created: { icon: 'add', label: 'Added' },
};

function who(e: TrackerEvent, dir: Directory): string {
  if (e.actorKind === 'human') return 'You';
  if (e.actorKind === 'agent') return dir.agentName(e.actorId);
  return 'Conductor';
}

function EventLine({ e, t, dir }: { e: TrackerEvent; t: Tracker; dir: Directory }) {
  const meta = EVENT_META[e.kind];
  const message = e.kind === 'message_out' || e.kind === 'message_in';
  let summary = '';
  if (e.kind === 'stage') summary = `${stageLabel(t, String(e.data.from ?? ''))} → ${stageLabel(t, String(e.data.to ?? ''))}`;
  if (e.kind === 'update') {
    const changed = (e.data.changed ?? {}) as Record<string, { from: unknown; to: unknown }>;
    summary = Object.entries(changed).map(([key, c]) => {
      const f = t.fields.find((x) => x.key === key);
      return f ? `${f.label}: ${fieldText(f, c.from) || '—'} → ${fieldText(f, c.to) || '—'}` : key;
    }).join(' · ');
  }
  if (e.kind === 'created') summary = `in ${stageLabel(t, String(e.data.stage ?? ''))}`;
  if (e.kind === 'offer' && typeof e.data.amount === 'number') summary = fieldText({ key: 'amount', label: '', type: 'money' }, e.data.amount);
  return (
    <li className={`trk-event trk-event-${e.kind}`}>
      <span className="trk-event-icon" aria-hidden="true"><Icon name={meta.icon} size={13} /></span>
      <div className="trk-event-main">
        <div className="trk-event-head">
          <strong>{meta.label}</strong>
          <span className="muted">{who(e, dir)}</span>
          <span className="feed-time" title={dateTime(e.at)}>{ago(e.at)}</span>
        </div>
        {summary ? <p className="dim">{summary}</p> : null}
        {e.body ? <div className={message ? 'trk-bubble' : 'trk-note'}><Markdown text={e.body} /></div> : null}
      </div>
    </li>
  );
}

function FieldInput({ f, value, onChange }: { f: TrackerField; value: string; onChange: (v: string) => void }) {
  if (f.type === 'select') {
    return (
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">—</option>
        {(f.options ?? []).map((o) => <option key={o} value={o}>{o}</option>)}
      </select>
    );
  }
  if (f.type === 'boolean') {
    return (
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">—</option><option value="true">Yes</option><option value="false">No</option>
      </select>
    );
  }
  if (f.type === 'longtext' || f.type === 'images') return <textarea rows={3} value={value} placeholder={f.type === 'images' ? 'One picture URL per line' : undefined} onChange={(e) => onChange(e.target.value)} />;
  const type = f.type === 'date' ? 'datetime-local' : f.type === 'url' || f.type === 'image' ? 'url' : f.type === 'email' ? 'email' : ['number', 'money', 'percent'].includes(f.type) ? 'number' : 'text';
  return <input type={type} step="any" value={value} onChange={(e) => onChange(e.target.value)} />;
}

function EditValues({ t, r, onDone }: { t: Tracker; r: TrackerRecord; onDone: () => void }) {
  const { org } = useOrg();
  const fields = visibleFields(t);
  const [title, setTitle] = useState(r.title);
  const [vals, setVals] = useState<Record<string, string>>(() => Object.fromEntries(fields.map((f) => [f.key, inputValue(f, r.values[f.key])])));
  const save = useAction(() => {
    const values: Record<string, string | number | boolean | string[] | null> = {};
    for (const f of fields) {
      const next = fromInput(f, vals[f.key] ?? '');
      if (inputValue(f, r.values[f.key]) !== (vals[f.key] ?? '')) values[f.key] = next;
    }
    return api.updateTrackerRecord(org.id, r.id, { ...(title !== r.title ? { title } : {}), values });
  }, { invalidate: [k(org.id, 'tracker')], success: 'Saved' });
  return (
    <form className="stack" onSubmit={(e) => { e.preventDefault(); void save.run().then((res) => { if (res) onDone(); }); }}>
      <Field label="Title"><input value={title} onChange={(e) => setTitle(e.target.value)} required /></Field>
      <div className="trk-form-grid">
        {fields.map((f) => <Field key={f.key} label={f.label} hint={f.description}><FieldInput f={f} value={vals[f.key] ?? ''} onChange={(v) => setVals((p) => ({ ...p, [f.key]: v }))} /></Field>)}
      </div>
      {save.error ? <ErrorNote error={save.error} /> : null}
      <div className="row"><Button type="submit" variant="primary" busy={save.busy}>Save</Button><Button onClick={onDone}>Cancel</Button></div>
    </form>
  );
}

function AddEntry({ r }: { r: TrackerRecord }) {
  const { org } = useOrg();
  const [kind, setKind] = useState<'note' | 'message_out' | 'message_in'>('note');
  const [body, setBody] = useState('');
  const add = useAction(() => api.addTrackerEvent(org.id, r.id, { kind, body }), { invalidate: [k(org.id, 'tracker')], success: 'Added' });
  return (
    <form className="stack trk-add" onSubmit={(e) => { e.preventDefault(); if (body.trim()) void add.run().then((res) => { if (res) setBody(''); }); }}>
      <Segmented small label="Entry type" value={kind} onChange={setKind} options={[{ value: 'note', label: 'Note' }, { value: 'message_out', label: 'Message sent' }, { value: 'message_in', label: 'Message received' }]} />
      <textarea rows={2} placeholder="Add to the timeline… agents read this too." value={body} onChange={(e) => setBody(e.target.value)} />
      <div className="row"><Button type="submit" icon="add" small busy={add.busy} disabled={!body.trim()}>Add</Button></div>
    </form>
  );
}

/** One record: its values, stage, links and full timeline (messages, offers, moves). */
export function RecordModal({ t, recordId, onClose }: { t: Tracker; recordId: string | null; onClose: () => void }) {
  const { org, base } = useOrg();
  const dir = useDirectory(org.id);
  const [editing, setEditing] = useState(false);
  const q = useQuery(recordId ? k(org.id, 'tracker', t.id, 'record', recordId) : null, () => api.getTrackerRecord(org.id, recordId!), { orgId: org.id, events: ['tracker.record'] });
  const move = useAction((stage: string) => api.updateTrackerRecord(org.id, recordId!, { stage }), { invalidate: [k(org.id, 'tracker')], success: 'Moved' });
  const remove = useAction(() => api.deleteTrackerRecord(org.id, recordId!), { invalidate: [k(org.id, 'tracker')], success: 'Deleted' });
  const r = q.data?.record;
  return (
    <Modal open={!!recordId} onClose={() => { setEditing(false); onClose(); }} title={r?.title ?? t.itemLabel} wide>
      {!r ? (q.error ? <ErrorNote error={q.error} retry={q.reload} /> : <Loading />) : (
        <div className="trk-record">
          <div className="spread">
            <div className="row">
              <Chip tone={stageTone(t, r.stage)}>{stageLabel(t, r.stage)}</Chip>
              {r.ownerAgentId ? <Chip><Icon name="agent" size={12} />{dir.agentName(r.ownerAgentId)}</Chip> : null}
              {r.nextAt ? <Chip tone={r.nextAt < Date.now() ? 'stop' : 'info'}><Icon name="calendar" size={12} />{dateTime(r.nextAt)}</Chip> : null}
              {r.issueId ? <IssueChip issueId={r.issueId} base={base} /> : null}
            </div>
            <div className="row row-tight">
              <select aria-label="Move to stage" value={r.stage} disabled={move.busy} onChange={(e) => void move.run(e.target.value)}>
                {t.stages.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
              </select>
              {!editing ? <Button icon="edit" small onClick={() => setEditing(true)}>Edit</Button> : null}
              <ConfirmButton icon="remove" small variant="quiet" danger label="Delete" title={`Delete ${r.title}`} confirmLabel="Delete" message="The record and its timeline are removed." onConfirm={() => remove.run().then((res) => { if (res) onClose(); })} />
            </div>
          </div>
          {!editing ? <Gallery urls={recordImages(t, r)} label={`Photos of ${r.title}`} /> : null}
          {editing ? <EditValues t={t} r={r} onDone={() => setEditing(false)} /> : (
            <dl className="trk-values">
              {visibleFields(t).map((f) => {
                if (isPictureField(f) && imageUrls(r.values[f.key]).length) return null;
                const text = fieldText(f, r.values[f.key], (id) => dir.agentName(id));
                if (!text) return null;
                return (
                  <div key={f.key} className={f.type === 'longtext' ? 'trk-value-wide' : undefined}>
                    <dt>{f.label}</dt>
                    <dd>{f.type === 'url' ? <a href={text} target="_blank" rel="noreferrer noopener">{text}<Icon name="external" size={12} /></a> : f.type === 'longtext' ? <Markdown text={text} /> : text}</dd>
                  </div>
                );
              })}
              {r.externalRef && !visibleFields(t).some((f) => r.values[f.key] === r.externalRef) ? <div><dt>Reference</dt><dd className="truncate">{r.externalRef}</dd></div> : null}
            </dl>
          )}
          <RecordApps t={t} recordId={r.id} />
          <h3 className="trk-subhead">Timeline</h3>
          <AddEntry r={r} />
          <ul className="trk-timeline">{q.data!.events.map((e) => <EventLine key={e.id} e={e} t={t} dir={dir} />)}</ul>
        </div>
      )}
    </Modal>
  );
}

function IssueChip({ issueId, base }: { issueId: string; base: string }) {
  const { org } = useOrg();
  const q = useQuery(k(org.id, 'issue', issueId), () => api.getIssue(org.id, issueId), { orgId: org.id, events: ['issue.'] });
  return q.data ? <Link className="chip" to={`${base}/issues/${q.data.number}`}><Icon name="issues" size={12} />#{q.data.number}</Link> : null;
}

/** Workspace apps their agents mounted on this tracker's records: each gets the record as its context. */
function RecordApps({ t, recordId }: { t: Tracker; recordId: string }) {
  const { org } = useOrg();
  const apps = (useApps(org.id).data ?? []).filter((a) => a.mounts.record.includes(t.slug) || a.mounts.record.includes(t.id));
  if (!apps.length) return null;
  return (
    <>
      {apps.map((a) => (
        <section key={a.slug} className="trk-app">
          <h3 className="trk-subhead">{a.name}</h3>
          <AppFrame app={a} mount={{ kind: 'record', tracker: t.slug, recordId }} />
        </section>
      ))}
    </>
  );
}
