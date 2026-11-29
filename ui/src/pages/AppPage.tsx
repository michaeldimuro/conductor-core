import { useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { AppFrame } from '../components/app-frame.js';
import { PinButton } from '../components/pin.js';
import { Button, Chip, ConfirmButton, Empty, ErrorNote, Loading, Modal, PageHead } from '../components/ui.js';
import { api, isNotFound } from '../lib/api.js';
import type { AppDetail } from '../lib/api.js';
import { ago, dateTime } from '../lib/format.js';
import { k, useDirectory, useOrg } from '../lib/org.js';
import { useAction, useQuery } from '../lib/query.js';
import { AppGlyph, builtBy } from './Apps.js';

const bytes = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

function Source({ slug, path }: { slug: string; path: string }) {
  const { org } = useOrg();
  const q = useQuery(k(org.id, 'app', slug, 'source', path), () => api.appSource(org.id, slug, path));
  if (q.error) return <ErrorNote error={q.error} />;
  if (!q.data) return <Loading lines={4} />;
  return q.data.text === null ? <p className="muted">Binary or large file ({bytes(q.data.bytes)}).</p> : <pre className="code app-source">{q.data.text}</pre>;
}

/** How the app is built: its files (with source), where it is mounted, and who changed what. */
function Details({ d, onClose }: { d: AppDetail; onClose: () => void }) {
  const { org, base } = useOrg();
  const dir = useDirectory(org.id);
  const nav = useNavigate();
  const [file, setFile] = useState<string | null>(null);
  const a = d.app;
  const setStatus = useAction((status: 'active' | 'archived') => api.updateApp(org.id, a.slug, { status }), { invalidate: [k(org.id, 'app'), k(org.id, 'apps')], success: 'Saved' });
  const toggle = useAction((mounts: { page?: boolean; overview?: boolean }) => api.updateApp(org.id, a.slug, { mounts }), { invalidate: [k(org.id, 'app'), k(org.id, 'apps')], success: 'Saved' });
  const remove = useAction(() => api.deleteApp(org.id, a.slug), { invalidate: [k(org.id, 'app'), k(org.id, 'apps')], success: 'Deleted' });
  const who = (kind: string, id: string | null) => (kind === 'agent' ? dir.agentName(id) : kind === 'human' ? 'You' : 'Conductor');
  return (
    <Modal open onClose={onClose} title={`${a.name}: how it's built`} wide>
      <div className="stack">
        <p className="dim">{a.description || 'No description.'}</p>
        <div className="row">
          <Chip>v{a.version}</Chip>
          <Chip>{builtBy(a, dir)}</Chip>
          {a.mounts.record.map((t) => <Chip key={t} tone="info">On {t} records</Chip>)}
        </div>
        <div className="row">
          <Button small icon={a.mounts.page ? 'close' : 'add'} busy={toggle.busy} onClick={() => void toggle.run({ page: !a.mounts.page })}>{a.mounts.page ? 'Hide its page' : 'Show as a page'}</Button>
          <Button small icon={a.mounts.overview ? 'close' : 'add'} busy={toggle.busy} onClick={() => void toggle.run({ overview: !a.mounts.overview })}>{a.mounts.overview ? 'Remove from Today' : 'Show on Today'}</Button>
          <Button small icon="archive" busy={setStatus.busy} onClick={() => void setStatus.run(a.status === 'active' ? 'archived' : 'active')}>{a.status === 'active' ? 'Archive' : 'Restore'}</Button>
          <ConfirmButton small danger variant="quiet" icon="remove" label="Delete" title={`Delete ${a.name}`} confirmLabel="Delete" message="The app, its files and its data are removed for good." onConfirm={() => remove.run().then((r) => { if (r) nav(`${base}/apps`); })} />
        </div>
        <h3 className="trk-subhead">Files</h3>
        <ul className="app-files">
          {d.files.map((f) => (
            <li key={f.path}>
              <button type="button" className={`trk-link${file === f.path ? ' on' : ''}`} onClick={() => setFile(file === f.path ? null : f.path)}>{f.path}</button>
              <span className="muted">{bytes(f.bytes)} · {ago(f.modifiedAt)}</span>
              {file === f.path ? <Source slug={a.slug} path={f.path} /> : null}
            </li>
          ))}
          {d.files.length === 0 ? <li className="muted">No files yet.</li> : null}
        </ul>
        <h3 className="trk-subhead">Changes</h3>
        <ul className="trk-timeline">
          {d.history.map((h, i) => (
            <li key={i} className="trk-event">
              <div className="trk-event-main">
                <div className="trk-event-head"><strong>v{h.version}</strong><span className="muted">{who(h.actorKind, h.actorId)}</span><span className="feed-time" title={dateTime(h.at)}>{ago(h.at)}</span></div>
                <p className="dim">{h.summary}{h.paths?.length ? ` (${h.paths.slice(0, 8).join(', ')}${h.paths.length > 8 ? '…' : ''})` : ''}</p>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </Modal>
  );
}

/** One workspace app, full page. */
export function AppPage() {
  const { app: slug = '' } = useParams();
  const { org, base } = useOrg();
  const dir = useDirectory(org.id);
  const [params, setParams] = useSearchParams();
  const q = useQuery(k(org.id, 'app', slug), () => api.getApp(org.id, slug), { orgId: org.id, events: ['app.changed'] });
  const [reload, setReload] = useState(0);
  if (!q.data) {
    if (q.error && isNotFound(q.error)) return <div className="page page-narrow"><Empty icon="search" title="App not found"><Link to={`${base}/apps`}>All apps</Link></Empty></div>;
    return <div className="page">{q.error ? <ErrorNote error={q.error} retry={q.reload} /> : <Loading />}</div>;
  }
  const a = q.data.app;
  const details = params.get('details') === '1';
  return (
    <div className="page app-page">
      <PageHead
        eyebrow={<Link to={`${base}/apps`}>Apps</Link>}
        title={<span className="row row-tight"><AppGlyph app={a} size={20} />{a.name}</span>}
        sub={<>{builtBy(a, dir)} · v{a.version} · updated {ago(a.updatedAt)}{a.status === 'archived' ? ' · archived' : ''}</>}
        actions={<>
          {a.mounts.page ? <PinButton kind="app" slug={a.slug} pinned={a.pinned} /> : null}
          <Button small icon="refresh" onClick={() => setReload((n) => n + 1)}>Reload</Button>
          <Button small icon="description" onClick={() => setParams({ details: '1' })}>How it&apos;s built</Button>
        </>}
      />
      {q.data.files.length === 0 ? (
        <Empty icon="app" title="Nothing built yet"><p>The agent that defined this app has not written its files yet.</p></Empty>
      ) : <AppFrame key={reload} app={a} mount={{ kind: 'page' }} />}
      {details ? <Details d={q.data} onClose={() => setParams({})} /> : null}
    </div>
  );
}
