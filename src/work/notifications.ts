import { and, desc, eq, inArray, isNull, isNotNull, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Kernel } from '../contracts/kernel.js';
import { notifications } from '../db/schema/index.js';
import { newId } from '../shared/ids.js';
import { parse } from './context.js';

/**
 * The dashboard's notification feed. Workspace apps push into it (from their
 * backend module, their pages, or an agent acting for them); Conductor's own
 * notifications (approvals, takeovers, goals…) land in it too. Urgent ones
 * are also handed to the owner's messaging gateways.
 */

export type Notice = typeof notifications.$inferSelect;
export type NoticeSource = { kind: 'app' | 'agent' | 'conductor'; id: string | null };

const link = z.string().trim().max(2000).refine((v) => /^\/(?!\/)/.test(v) || /^https?:\/\//i.test(v), 'link must be a dashboard path ("/apps/…") or an http(s) URL');
export const noticeInput = z.strictObject({
  title: z.string().trim().min(1).max(200),
  body: z.string().trim().max(4000).optional(),
  link: link.nullish(),
  level: z.enum(['info', 'success', 'warning', 'urgent']).optional(),
  /** A notification with the same source and tag replaces the earlier unread one. */
  tag: z.string().trim().min(1).max(100).optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});
export type NoticeInput = z.input<typeof noticeInput>;

export interface NotificationService {
  push(orgId: string, input: NoticeInput, source: NoticeSource): Notice;
  list(orgId: string, opts?: { unread?: boolean; limit?: number; before?: number }): Notice[];
  unread(orgId: string): number;
  /** Mark the given notifications read (all of the org's when ids is absent). Returns how many changed. */
  markRead(orgId: string, ids?: string[]): number;
  /** Delete read notifications (all read ones, or those older than `olderThan`). */
  clear(orgId: string, olderThan?: number): number;
  stop(): void;
}

export interface NotificationOptions {
  /** Absolute dashboard URL of an org-relative route, for messages sent to the owner's phone. */
  dashboardUrl?: (orgId: string, route: string) => string | null;
  /** Urgent notifications one source may send to gateways per hour (the feed itself is not limited). */
  gatewayPerHour?: number;
}

export function createNotificationService(kernel: Kernel, opts: NotificationOptions = {}): NotificationService {
  const db = kernel.db;
  const perHour = opts.gatewayPerHour ?? 30;
  const sent = new Map<string, number[]>();
  const emit = (orgId: string, id: string | null, change: 'created' | 'read' | 'cleared') => kernel.bus.emit('notice.changed', { orgId, id, change });

  const mayDeliver = (key: string): boolean => {
    const now = kernel.clock.now();
    const recent = (sent.get(key) ?? []).filter((t) => now - t < 3600_000);
    if (recent.length >= perHour) { sent.set(key, recent); return false; }
    recent.push(now);
    sent.set(key, recent);
    return true;
  };

  const insert = (orgId: string, input: z.output<typeof noticeInput>, source: NoticeSource): Notice => {
    const row: Notice = {
      id: newId('notification'), orgId, sourceKind: source.kind, source: source.id, level: input.level ?? 'info',
      title: input.title, body: input.body ?? '', link: input.link ?? null, tag: input.tag ?? null, data: input.data ?? null,
      readAt: null, createdAt: kernel.clock.now(),
    };
    db.transaction((tx) => {
      if (row.tag) {
        tx.delete(notifications).where(and(
          eq(notifications.orgId, orgId), eq(notifications.sourceKind, source.kind),
          source.id === null ? isNull(notifications.source) : eq(notifications.source, source.id),
          eq(notifications.tag, row.tag), isNull(notifications.readAt),
        )).run();
      }
      tx.insert(notifications).values(row).run();
    });
    emit(orgId, row.id, 'created');
    return row;
  };

  const service: NotificationService = {
    push(orgId, raw, source) {
      const input = parse(noticeInput, raw);
      const row = insert(orgId, input, source);
      if (row.level === 'urgent' && source.kind !== 'conductor' && mayDeliver(`${orgId}/${source.kind}/${source.id}`)) {
        const route = row.link && row.link.startsWith('/') ? opts.dashboardUrl?.(orgId, row.link) ?? undefined : row.link ?? undefined;
        kernel.bus.emit('notification', {
          orgId, kind: source.kind === 'app' ? 'app' : 'agent', title: row.title, body: row.body,
          ...(route ? { link: route } : {}), data: { feedId: row.id, source: source.id },
        });
      }
      return row;
    },
    list(orgId, o = {}) {
      const where = [eq(notifications.orgId, orgId)];
      if (o.unread) where.push(isNull(notifications.readAt));
      if (o.before) where.push(lt(notifications.createdAt, o.before));
      return db.select().from(notifications).where(and(...where)).orderBy(desc(notifications.createdAt)).limit(Math.min(o.limit ?? 50, 500)).all();
    },
    unread(orgId) {
      return db.select({ n: sql<number>`count(*)` }).from(notifications).where(and(eq(notifications.orgId, orgId), isNull(notifications.readAt))).get()?.n ?? 0;
    },
    markRead(orgId, ids) {
      const where = [eq(notifications.orgId, orgId), isNull(notifications.readAt)];
      if (ids) { if (!ids.length) return 0; where.push(inArray(notifications.id, ids)); }
      const r = db.update(notifications).set({ readAt: kernel.clock.now() }).where(and(...where)).run();
      if (r.changes) emit(orgId, ids?.length === 1 ? ids[0]! : null, 'read');
      return r.changes;
    },
    clear(orgId, olderThan) {
      const where = [eq(notifications.orgId, orgId), isNotNull(notifications.readAt)];
      if (olderThan) where.push(lt(notifications.createdAt, olderThan));
      const r = db.delete(notifications).where(and(...where)).run();
      if (r.changes) emit(orgId, null, 'cleared');
      return r.changes;
    },
    stop: () => off(),
  };

  // Conductor's own notifications (approvals, takeovers, goal updates…) are part of the feed too.
  const off = kernel.bus.on('notification', (n) => {
    if (!n.orgId || (n.data && 'feedId' in n.data)) return;
    try {
      insert(n.orgId, {
        title: n.title.slice(0, 200), body: (n.body ?? '').slice(0, 4000),
        link: n.link && /^https?:\/\//i.test(n.link) ? n.link.slice(0, 2000) : null,
        level: /approval|budget|takeover/.test(n.kind) ? 'warning' : 'info', data: { kind: n.kind },
      }, { kind: 'conductor', id: n.kind });
    } catch (err) {
      kernel.log.warn({ err, kind: n.kind }, 'could not record a notification in the feed');
    }
  });

  return service;
}
