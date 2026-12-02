import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core';
import { organizations } from './org.js';

/**
 * The dashboard's notification feed: what the owner should know about,
 * pushed by workspace apps (their backend, their pages, or agents acting for
 * them) and by Conductor itself. Urgent ones are also delivered through the
 * owner's messaging gateways.
 */
export const notifications = sqliteTable(
  'notifications',
  {
    id: text('id').primaryKey(),
    orgId: text('org_id').notNull().references(() => organizations.id),
    /** Who raised it: an app (slug in `source`), an agent (agent id) or Conductor. */
    sourceKind: text('source_kind', { enum: ['app', 'agent', 'conductor'] }).notNull(),
    source: text('source'),
    level: text('level', { enum: ['info', 'success', 'warning', 'urgent'] }).notNull().default('info'),
    title: text('title').notNull(),
    body: text('body').notNull().default(''),
    /** An org-relative dashboard route ("/apps/deal-pipeline?deal=…") or an http(s) URL. */
    link: text('link'),
    /** Same source + tag replaces the earlier unread one instead of piling up. */
    tag: text('tag'),
    data: text('data', { mode: 'json' }).$type<Record<string, unknown>>(),
    readAt: integer('read_at'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('notifications_org_created').on(t.orgId, t.createdAt), index('notifications_org_unread').on(t.orgId, t.readAt)],
);
