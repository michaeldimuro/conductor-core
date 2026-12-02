import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../lib/api.js';
import type { AppBadge, Notice } from '../lib/api.js';
import { ago } from '../lib/format.js';
import { k } from '../lib/org.js';
import { useAction, useQuery } from '../lib/query.js';
import { Icon } from './icons.js';

/** The org's notification feed (apps and Conductor push into it). */
export const useNotices = (orgId: string) =>
  useQuery(k(orgId, 'notices'), () => api.listNotices(orgId, { limit: 60 }), { orgId, events: ['notice.changed'] });

/** An app's badge in the sidebar: a count and/or short text, toned. */
export function AppBadgePill({ badge }: { badge: AppBadge | null | undefined }) {
  if (!badge || (!badge.count && !badge.text)) return null;
  const label = badge.text ?? (badge.count! > 99 ? '99+' : String(badge.count));
  return <span className={`badge app-badge tone-${badge.tone ?? 'warn'}`} aria-label={`${label} waiting`}>{label}</span>;
}

/** Bell in the top strip: unread count, and a panel listing notifications. */
export function NoticeBell({ orgId, base }: { orgId: string; base: string }) {
  const q = useNotices(orgId);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const nav = useNavigate();
  const unread = q.data?.unread ?? 0;
  const items = q.data?.items ?? [];
  const read = useAction((ids?: string[]) => api.readNotices(orgId, ids), { invalidate: [k(orgId, 'notices')] });
  const clear = useAction(() => api.clearNotices(orgId), { invalidate: [k(orgId, 'notices')] });

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', esc); };
  }, [open]);

  const go = (n: Notice) => {
    if (!n.readAt) void read.run([n.id]);
    setOpen(false);
    if (!n.link) return;
    if (/^https?:\/\//i.test(n.link)) window.open(n.link, '_blank', 'noopener');
    else nav(`${base}${n.link}`);
  };

  return (
    <div className="notice-wrap" ref={ref}>
      <button type="button" className="strip-btn notice-btn" aria-label={`Notifications${unread ? `, ${unread} unread` : ''}`} aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <Icon name="notify" size={14} />
        {unread ? <span className="badge">{unread > 99 ? '99+' : unread}</span> : null}
      </button>
      {open ? (
        <div className="notice-panel" role="dialog" aria-label="Notifications">
          <header className="notice-head">
            <strong>Notifications</strong>
            <span className="grow" />
            {unread ? <button type="button" className="link-btn" disabled={read.busy} onClick={() => void read.run(undefined)}>Mark all read</button> : null}
            {items.some((n) => n.readAt) ? <button type="button" className="link-btn" disabled={clear.busy} onClick={() => void clear.run()}>Clear read</button> : null}
          </header>
          {items.length === 0 ? (
            <p className="notice-empty dim">Nothing yet. Apps and agents post here when something needs your eye.</p>
          ) : (
            <ul className="notice-list">
              {items.map((n) => (
                <li key={n.id}>
                  <button type="button" className={`notice-item lvl-${n.level}${n.readAt ? '' : ' unread'}`} onClick={() => go(n)}>
                    <span className="notice-dot" aria-hidden="true" />
                    <span className="notice-text">
                      <span className="notice-title">{n.title}</span>
                      {n.body ? <span className="notice-body">{n.body}</span> : null}
                      <span className="notice-meta">{sourceLabel(n)} · {ago(n.createdAt)}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  );
}

function sourceLabel(n: Notice): string {
  if (n.sourceKind === 'app') return typeof n.data?.appName === 'string' ? n.data.appName : n.source ?? 'App';
  if (n.sourceKind === 'conductor') return 'Conductor';
  return 'Agent';
}
