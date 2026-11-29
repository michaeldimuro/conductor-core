import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { Icon } from '../components/icons.js';
import { Chip, Empty, ErrorNote, Loading, PageHead } from '../components/ui.js';
import type { TrackerListItem } from '../lib/api.js';
import { ago } from '../lib/format.js';
import { useDirectory, useOrg } from '../lib/org.js';
import { NUMERIC_TYPES, rollupText, stageTone, useTrackers, visibleFields } from '../lib/trackers.js';

/** A tracker at a glance: open count, the main money roll-up and the count per stage. */
export function TrackerCard({ item, base, pin }: { item: TrackerListItem; base: string; pin?: ReactNode }) {
  const { tracker: t, summary: s } = item;
  const money = visibleFields(t).find((f) => NUMERIC_TYPES.has(f.type) && f.rollup && f.rollup !== 'none');
  return (
    <li className={pin ? 'tile-pinnable' : undefined}>
      {pin}
      <Link className="trk-tile" to={`${base}/trackers/${t.slug}`}>
        <span className="trk-tile-head"><strong>{t.name}</strong>{s.overdue ? <Chip tone="stop">{s.overdue} overdue</Chip> : null}</span>
        <span className="trk-tile-value">{s.open}<span className="muted"> open {t.itemLabel}s</span></span>
        {money ? <span className="dim">{money.label}: {rollupText(money, s.openRollup.values[money.key] ?? 0)} open</span> : null}
        <span className="trk-stage-bar" aria-label="Records per stage">
          {s.byStage.filter((b) => b.count > 0).map((b) => (
            <span key={b.stage} className={`trk-seg chip-${stageTone(t, b.stage)}`} style={{ flexGrow: b.count }} title={`${t.stages.find((x) => x.key === b.stage)?.label}: ${b.count}`} />
          ))}
        </span>
        <span className="feed-time">{s.lastActivityAt ? `updated ${ago(s.lastActivityAt)}` : 'no activity yet'}</span>
      </Link>
    </li>
  );
}

/** Every tracker of the organization: the dashboard pages its agents built for the way it operates. */
export function Trackers() {
  const { org, base } = useOrg();
  const dir = useDirectory(org.id);
  const q = useTrackers(org.id);
  return (
    <div className="page">
      <PageHead title="Trackers" sub="Pages your agents build for the things they work on: deals, pickups, prospects, outreach. They keep them current as they go." />
      {q.error ? <ErrorNote error={q.error} retry={q.reload} /> : !q.data ? <Loading /> : q.data.length === 0 ? (
        <Empty icon="grid" title="No trackers yet">
          <p>When an agent starts following several of the same thing — offers, pickups, prospects — it creates a tracker here instead of a spreadsheet, and keeps every item and conversation on it.</p>
          <p className="muted">You can also ask one in a chat: “Set up a tracker for open offers and scheduled pickups.”</p>
        </Empty>
      ) : (
        <>
          <ul className="trk-tiles">{q.data.map((item) => <TrackerCard key={item.tracker.id} item={item} base={base} />)}</ul>
          <p className="muted trk-foot"><Icon name="agent" size={12} /> {q.data.filter((i) => i.tracker.creatorKind === 'agent').map((i) => `${i.tracker.name} by ${dir.agentName(i.tracker.creatorId)}`).join(' · ') || 'Set up by you'}</p>
        </>
      )}
    </div>
  );
}
