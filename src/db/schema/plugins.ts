import { sqliteTable, text, integer, primaryKey } from 'drizzle-orm/sqlite-core';
import { organizations } from './org.js';

/**
 * Plugins installed on this machine (shared by every organization): the catalog's external and system
 * plugins once installed or checked, and the owner's own additions (`manifest` set).
 */
export const plugins = sqliteTable('plugins', {
  id: text('id').primaryKey(),
  /** The owner's own plugin definition; NULL for a catalog plugin. */
  manifest: text('manifest', { mode: 'json' }).$type<Record<string, unknown>>(),
  status: text('status', { enum: ['not_installed', 'installing', 'installed', 'failed'] }).notNull().default('not_installed'),
  installedVersion: text('installed_version'),
  latestVersion: text('latest_version'),
  checkedAt: integer('checked_at'),
  /** What changed upstream since the installed release (release notes, commits). */
  diff: text('diff', { mode: 'json' }).$type<Record<string, unknown>>(),
  /** Skills registered from the plugin at the installed release. */
  skillNames: text('skill_names', { mode: 'json' }).$type<string[]>().notNull().default([]),
  error: text('error'),
  installedAt: integer('installed_at'),
  updatedAt: integer('updated_at').notNull(),
});

/** Which agents of an organization may use a plugin. No row: the plugin's default (built-in: all agents; others: none). */
export const pluginAccess = sqliteTable(
  'plugin_access',
  {
    orgId: text('org_id').notNull().references(() => organizations.id),
    pluginId: text('plugin_id').notNull(),
    mode: text('mode', { enum: ['all', 'agents', 'off'] }).notNull(),
    agentIds: text('agent_ids', { mode: 'json' }).$type<string[]>().notNull().default([]),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.orgId, t.pluginId] })],
);
