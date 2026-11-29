import { useMemo, useState } from 'react';
import type { DragEvent } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { Icon } from '../components/icons.js';
import { RecordModal } from '../components/tracker-record.js';
import { Button, Chip, Empty, ErrorNote, Field, Loading, Modal, PageHead, Segmented } from '../components/ui.js';
import { api, isNotFound } from '../lib/api.js';
import type { Tracker, TrackerRecord, TrackerSummary } from '../lib/api.js';
import { ago, dateTime } from '../lib/format.js';
import { k, useDirectory, useOrg, type Directory } from '../lib/org.js';
import { invalidate, useAction, useQuery } from '../lib/query.js';
import { toast } from '../lib/toast.js';
import { errorText } from '../lib/api.js';
import { NUMERIC_TYPES, fieldText, listFields, recordImages, recordSearchText, rollupText, stageTone, visibleFields } from '../lib/trackers.js';
import { Picture } from '../components/picture.js';
import { PinButton } from '../components/pin.js';

type View = 'pipeline' | 'table';

/** Stat tiles: open items, per rolled-up field the open and closed totals, overdue follow-ups. */
function Tiles({ t, s }: { t: Tracker; s: TrackerSummary }) {
  const rolled = visibleFields(t).filter((f) => NUMERIC_TYPES.has(f.type) && f.rollup && f.rollup !== 'none');
  const closedStages = t.stages.filter((x) => x.closed);
  return (
    <div className="tiles">
      <div className="tile"><span className="tile-label"><Icon name="list" size={14} />Open</span><span className="tile-value">{s.open}</span><span className="tile-sub">{s.total} {t.itemLabel}s in all</span></div>
      {rolled.slice(0, 3).map((f) => (
        <div key={f.key} className="tile">
          <span className="tile-label"><Icon name={f.type === 'money' ? 'costs' : 'trend'} size={14} />{f.label}</span>
          <span className="tile-value">{rollupText(f, s.openRollup.values[f.key] ?? 0)}</span>
          <span className="tile-sub">{f.rollup === 'avg' ? 'average, open' : 'open'}{closedStages.map((c) => {
            const b = s.byStage.find((x) => x.stage === c.key);
            return b && b.count ? ` · ${c.label} ${rollupText(f, b.values[f.key] ?? 0)}` : '';
          }).join('')}</span>
        </div>
      ))}
      <div className="tile"><span className="tile-label"><Icon name="calendar" size={14} />Needs attention</span><span className="tile-value">{s.overdue}</span><span className="tile-sub">{s.lastActivityAt ? `last activity ${ago(s.lastActivityAt)}` : 'no activity yet'}</span></div>
    </div>
  );
}

function RecordCard({ t, r, dir, onOpen }: { t: Tracker; r: TrackerRecord; dir: Directory; onOpen: () => void }) {
  const onDragStart = (e: DragEvent) => {
    e.dataTransfer.setData('application/x-conductor-record', JSON.stringify({ id: r.id, stage: r.stage }));
    e.dataTransfer.effectAllowed = 'move';
  };
  const lines = listFields(t).map((f) => [f, fieldText(f, r.values[f.key], (id) => dir.agentName(id))] as const).filter(([, v]) => v);
  const pics = recordImages(t, r);
  return (
    <li className="card trk-card" draggable onDragStart={onDragStart}>
      {pics.length ? (
        <button type="button" className="trk-card-cover" onClick={onOpen} aria-label={`Open ${r.title}`}>
          <Picture src={pics[0]!} alt="" />
          {pics.length > 1 ? <span className="trk-card-count">{pics.length}</span> : null}
        </button>
      ) : null}
      <button type="button" className="card-title trk-card-title" onClick={onOpen}>{r.title}</button>
      {lines.length ? <dl className="trk-card-values">{lines.map(([f, v]) => <div key={f.key}><dt>{f.label}</dt><dd>{v}</dd></div>)}</dl> : null}
      <div className="row row-tight">
        {r.nextAt ? <Chip tone={r.nextAt < Date.now() ? 'stop' : 'info'}><Icon name="calendar" size={12} />{dateTime(r.nextAt)}</Chip> : null}
        {r.ownerAgentId ? <Chip><Icon name="agent" size={12} />{dir.agentName(r.ownerAgentId)}</Chip> : null}
        <span className="feed-time">{ago(r.updatedAt)}</span>
      </div>
    </li>
  );
}

function Pipeline({ t, s, records, dir, onOpen }: { t: Tracker; s: TrackerSummary; records: TrackerRecord[]; dir: Directory; onOpen: (id: string) => void }) {
  const { org } = useOrg();
  const [over, setOver] = useState<string | null>(null);
  const money = visibleFields(t).find((f) => f.type === 'money' && f.rollup !== 'none');
  const drop = async (e: DragEvent, stage: string) => {
    e.preventDefault();
    setOver(null);
    const raw = e.dataTransfer.getData('application/x-conductor-record');
    if (!raw) return;
    const { id, stage: from } = JSON.parse(raw) as { id: string; stage: string };
    if (from === stage) return;
    try {
      await api.updateTrackerRecord(org.id, id, { stage });
      invalidate(k(org.id, 'tracker'));
    } catch (err) {
      toast(errorText(err), 'error');
    }
  };
  return (
    <div className="board trk-board">
      {t.stages.map((st) => {
        const items = records.filter((r) => r.stage === st.key);
        const roll = s.byStage.find((b) => b.stage === st.key);
        return (
          <section key={st.key} className={`column trk-col trk-tone-${st.tone ?? 'neutral'}${over === st.key ? ' column-over' : ''}`}
            onDragOver={(e) => { e.preventDefault(); setOver(st.key); }} onDragLeave={() => setOver(null)} onDrop={(e) => void drop(e, st.key)}>
            <header className="column-head">
              <h2>{st.label}</h2>
              <span className="muted">{roll?.count ?? items.length}{money && roll?.values[money.key] ? ` · ${rollupText(money, roll.values[money.key]!)}` : ''}</span>
            </header>
            <div className="column-body">
              {items.length === 0 ? <p className="column-empty">Nothing here</p> : <ul className="cards">{items.map((r) => <RecordCard key={r.id} t={t} r={r} dir={dir} onOpen={() => onOpen(r.id)} />)}</ul>}
            </div>
          </section>
        );
      })}
    </div>
  );
}

function Table({ t, records, dir, onOpen }: { t: Tracker; records: TrackerRecord[]; dir: Directory; onOpen: (id: string) => void }) {
  const cols = listFields(t);
  const withPics = useMemo(() => records.some((r) => recordImages(t, r).length > 0), [records, t]);
  const [sort, setSort] = useState<{ key: string; dir: 1 | -1 }>({ key: 'updatedAt', dir: -1 });
  const sorted = useMemo(() => {
    const val = (r: TrackerRecord): string | number => (sort.key === 'updatedAt' ? r.updatedAt : sort.key === 'title' ? r.title.toLowerCase() : sort.key === 'stage' ? t.stages.findIndex((x) => x.key === r.stage) : ((r.values[sort.key] as string | number | undefined) ?? ''));
    return [...records].sort((a, b) => (val(a) < val(b) ? -sort.dir : val(a) > val(b) ? sort.dir : 0));
  }, [records, sort, t.stages]);
  const th = (key: string, label: string, num = false) => (
    <th className={num ? 'num' : undefined} aria-sort={sort.key === key ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'}>
      <button type="button" className="trk-sort" onClick={() => setSort((p) => ({ key, dir: p.key === key ? (p.dir === 1 ? -1 : 1) : 1 }))}>{label}</button>
    </th>
  );
  return (
    <div className="panel panel-flush trk-table-wrap">
      <table className="table">
        <thead><tr>{withPics ? <th aria-label="Photo" /> : null}{th('title', t.itemLabel[0]!.toUpperCase() + t.itemLabel.slice(1))}{th('stage', 'Stage')}{cols.map((f) => th(f.key, f.label, NUMERIC_TYPES.has(f.type)))}{th('updatedAt', 'Updated')}</tr></thead>
        <tbody>
          {sorted.map((r) => (
            <tr key={r.id} className="trk-row" onClick={() => onOpen(r.id)}>
              {withPics ? <td className="trk-thumb-cell">{(() => { const p = recordImages(t, r)[0]; return p ? <Picture src={p} alt="" className="trk-thumb" /> : null; })()}</td> : null}
              <td><button type="button" className="trk-link" onClick={(e) => { e.stopPropagation(); onOpen(r.id); }}>{r.title}</button></td>
              <td data-label="Stage"><Chip tone={stageTone(t, r.stage)}>{t.stages.find((x) => x.key === r.stage)?.label ?? r.stage}</Chip></td>
              {cols.map((f) => <td key={f.key} data-label={f.label} className={NUMERIC_TYPES.has(f.type) ? 'num' : undefined}>{fieldText(f, r.values[f.key], (id) => dir.agentName(id))}</td>)}
              <td className="feed-time" data-label="Updated">{ago(r.updatedAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function NewRecord({ t, open, onClose, onCreated }: { t: Tracker; open: boolean; onClose: () => void; onCreated: (id: string) => void }) {
  const { org } = useOrg();
  const [title, setTitle] = useState('');
  const [stage, setStage] = useState(t.stages.find((s) => !s.closed)?.key ?? t.stages[0]!.key);
  const create = useAction(() => api.upsertTrackerRecord(org.id, t.id, { title, stage }), { invalidate: [k(org.id, 'tracker')], success: 'Added' });
  return (
    <Modal open={open} onClose={onClose} title={`New ${t.itemLabel}`}>
      <form className="stack" onSubmit={(e) => { e.preventDefault(); void create.run().then((res) => { if (res) { setTitle(''); onClose(); onCreated(res.record.id); } }); }}>
        <Field label="Title"><input value={title} onChange={(e) => setTitle(e.target.value)} required autoFocus /></Field>
        <Field label="Stage"><select value={stage} onChange={(e) => setStage(e.target.value)}>{t.stages.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}</select></Field>
        <div className="row"><Button type="submit" variant="primary" busy={create.busy}>Add</Button><Button onClick={onClose}>Cancel</Button></div>
      </form>
    </Modal>
  );
}

/** One tracker: the page an org's agents built for one kind of item, with its pipeline, table and record timelines. */
export function TrackerPage() {
  const { tracker: slug = '' } = useParams();
  const { org, base } = useOrg();
  const dir = useDirectory(org.id);
  const [params, setParams] = useSearchParams();
  const [adding, setAdding] = useState(false);
  const [search, setSearch] = useState('');
  const view: View = params.get('view') === 'table' ? 'table' : 'pipeline';
  const openId = params.get('record');
  const setParam = (key: string, value: string | null) => setParams((p) => { const n = new URLSearchParams(p); if (value) n.set(key, value); else n.delete(key); return n; }, { replace: key === 'view' });

  const detail = useQuery(k(org.id, 'tracker', slug), () => api.getTracker(org.id, slug), { orgId: org.id, events: ['tracker.'] });
  const recs = useQuery(detail.data ? k(org.id, 'tracker', slug, 'records') : null, () => api.listTrackerRecords(org.id, slug, { limit: 2000 }), { orgId: org.id, events: ['tracker.record'] });

  if (!detail.data) {
    if (detail.error && isNotFound(detail.error)) return <div className="page page-narrow"><Empty icon="search" title="Tracker not found"><Link to={`${base}/apps`}>All apps</Link></Empty></div>;
    return <div className="page">{detail.error ? <ErrorNote error={detail.error} retry={detail.reload} /> : <Loading />}</div>;
  }
  const { tracker: t, summary: s } = detail.data;
  const q = search.trim().toLowerCase();
  const records = (recs.data ?? []).filter((r) => !q || recordSearchText(r).includes(q));
  const creator = t.creatorKind === 'agent' ? `Built by ${dir.agentName(t.creatorId)}` : t.creatorKind === 'human' ? 'Set up by you' : 'Set up by Conductor';

  return (
    <div className={`page${view === 'pipeline' ? ' board-page' : ''}`}>
      <PageHead eyebrow={<Link to={`${base}/apps`}>Apps</Link>} title={t.name} sub={<>{t.description || `Every ${t.itemLabel} your agents are working.`} <span className="muted">· {creator}</span></>}
        actions={<><PinButton kind="tracker" slug={t.slug} pinned={t.pinned} /><Button icon="add" variant="primary" onClick={() => setAdding(true)}>New {t.itemLabel}</Button></>} />
      <Tiles t={t} s={s} />
      <div className="toolbar spread">
        <Segmented label="View" value={view} onChange={(v) => setParam('view', v === 'pipeline' ? null : v)} options={[{ value: 'pipeline', label: 'Pipeline' }, { value: 'table', label: 'Table' }]} />
        <input type="search" className="trk-search" placeholder={`Search ${t.itemLabel}s`} value={search} onChange={(e) => setSearch(e.target.value)} aria-label={`Search ${t.itemLabel}s`} />
      </div>
      {recs.error ? <ErrorNote error={recs.error} retry={recs.reload} /> : !recs.data ? <Loading /> : s.total === 0 ? (
        <Empty icon="empty" title={`No ${t.itemLabel}s yet`}><p>Agents add them as they work; you can add one too.</p></Empty>
      ) : view === 'pipeline' ? <Pipeline t={t} s={s} records={records} dir={dir} onOpen={(id) => setParam('record', id)} /> : <Table t={t} records={records} dir={dir} onOpen={(id) => setParam('record', id)} />}
      <RecordModal t={t} recordId={openId} onClose={() => setParam('record', null)} />
      <NewRecord t={t} open={adding} onClose={() => setAdding(false)} onCreated={(id) => setParam('record', id)} />
    </div>
  );
}
