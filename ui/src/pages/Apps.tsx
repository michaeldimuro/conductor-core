import { Link } from 'react-router-dom';
import { useApps } from '../components/app-frame.js';
import { Icon } from '../components/icons.js';
import { Chip, Empty, ErrorNote, Loading, PageHead } from '../components/ui.js';
import type { AppManifest } from '../lib/api.js';
import { ago } from '../lib/format.js';
import { useDirectory, useOrg, type Directory } from '../lib/org.js';

const isEmoji = (s: string | null): s is string => !!s && !/^[a-z][a-zA-Z0-9-]*$/.test(s);

export function AppGlyph({ app, size = 16 }: { app: AppManifest; size?: number }) {
  return isEmoji(app.icon) ? <span className="app-glyph" style={{ fontSize: size }} aria-hidden="true">{app.icon}</span> : <Icon name="app" size={size} className="nav-icon" />;
}

export function builtBy(a: AppManifest, dir: Directory): string {
  return a.creatorKind === 'agent' ? `Built by ${dir.agentName(a.creatorId)}` : a.creatorKind === 'human' ? 'Set up by you' : 'Set up by Conductor';
}

function where(a: AppManifest): string[] {
  return [a.mounts.page ? 'Page' : null, ...a.mounts.record.map((t) => `On ${t} records`), a.mounts.overview ? 'On Today' : null].filter((x): x is string => !!x);
}

/** Every workspace app of the organization: the pages and tools its agents built into the dashboard. */
export function Apps() {
  const { org, base } = useOrg();
  const dir = useDirectory(org.id);
  const q = useApps(org.id);
  return (
    <div className="page">
      <PageHead title="Apps" sub="Pages and tools your agents build into this dashboard: galleries, maps, charts, calculators, boards. Anything they can build as a web page, with live access to your trackers, issues and goals." />
      {q.error ? <ErrorNote error={q.error} retry={q.reload} /> : !q.data ? <Loading /> : q.data.length === 0 ? (
        <Empty icon="apps" title="No apps yet">
          <p>Agents build an app when the standard pages can&apos;t show something the way you need it, like a photo gallery of deals, a pickup map or a profit chart. They keep improving the apps as they work.</p>
          <p className="muted">You can also ask one in a chat: “Build me a gallery page of every open deal with its photos and profit.”</p>
        </Empty>
      ) : (
        <ul className="trk-tiles app-tiles">
          {q.data.map((a) => (
            <li key={a.slug}>
              <Link className="trk-tile" to={a.mounts.page ? `${base}/apps/${a.slug}` : `${base}/apps/${a.slug}?details=1`}>
                <span className="trk-tile-head"><strong className="row row-tight"><AppGlyph app={a} />{a.name}</strong><Chip>v{a.version}</Chip></span>
                {a.description ? <span className="dim app-tile-desc">{a.description}</span> : null}
                <span className="row row-tight">{where(a).map((w) => <Chip key={w} tone="info">{w}</Chip>)}</span>
                <span className="feed-time">{builtBy(a, dir)} · updated {ago(a.updatedAt)}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
