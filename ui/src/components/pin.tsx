import { api } from '../lib/api.js';
import { k, useOrg } from '../lib/org.js';
import { useAction } from '../lib/query.js';
import { Icon } from './icons.js';

/** Pin / unpin an app or tracker: pinned ones are listed in the sidebar. */
export function PinButton({ kind, slug, pinned, compact = false }: { kind: 'app' | 'tracker'; slug: string; pinned: boolean; compact?: boolean }) {
  const { org } = useOrg();
  const act = useAction(
    async (next: boolean): Promise<boolean> => { await (kind === 'app' ? api.updateApp(org.id, slug, { pinned: next }) : api.updateTracker(org.id, slug, { pinned: next })); return next; },
    { invalidate: [k(org.id, 'apps'), k(org.id, 'app'), k(org.id, 'trackers'), k(org.id, 'tracker')], success: pinned ? 'Removed from the sidebar' : 'Pinned to the sidebar' },
  );
  const label = pinned ? 'Unpin from sidebar' : 'Pin to sidebar';
  return (
    <button
      type="button"
      className={`btn btn-sm pin-btn${pinned ? ' on' : ''}${compact ? ' pin-compact' : ''}`}
      aria-pressed={pinned}
      aria-label={label}
      title={label}
      disabled={act.busy}
      onClick={(e) => { e.preventDefault(); e.stopPropagation(); void act.run(!pinned); }}
    >
      <Icon name="pin" size={14} />
      {compact ? null : <span>{pinned ? 'Pinned' : 'Pin'}</span>}
    </button>
  );
}
