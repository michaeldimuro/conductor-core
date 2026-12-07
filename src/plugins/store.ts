import { and, eq } from 'drizzle-orm';
import type { Kernel } from '../contracts/kernel.js';
import { pluginAccess, plugins } from '../db/schema/index.js';
import type { AccessMode, PluginAccess, PluginDiff, PluginManifest, PluginStatus } from './types.js';

export type PluginRow = typeof plugins.$inferSelect;

export interface PluginPatch {
  manifest?: PluginManifest | null;
  status?: PluginStatus;
  installedVersion?: string | null;
  latestVersion?: string | null;
  checkedAt?: number | null;
  diff?: PluginDiff | null;
  skillNames?: string[];
  error?: string | null;
  installedAt?: number | null;
}

/** Rows of the two plugin tables: install state (machine-wide) and access (per organization). */
export class PluginStore {
  constructor(private readonly k: Kernel) {}

  rows(): PluginRow[] {
    return this.k.db.select().from(plugins).all();
  }

  row(id: string): PluginRow | null {
    return this.k.db.select().from(plugins).where(eq(plugins.id, id)).get() ?? null;
  }

  upsert(id: string, patch: PluginPatch): PluginRow {
    const now = this.k.clock.now();
    const values = { ...patch, manifest: patch.manifest as Record<string, unknown> | null | undefined, diff: patch.diff as Record<string, unknown> | null | undefined, updatedAt: now };
    const existing = this.row(id);
    if (existing) this.k.db.update(plugins).set(values).where(eq(plugins.id, id)).run();
    else this.k.db.insert(plugins).values({ id, ...values }).run();
    return this.row(id)!;
  }

  delete(id: string): void {
    this.k.db.delete(plugins).where(eq(plugins.id, id)).run();
    this.k.db.delete(pluginAccess).where(eq(pluginAccess.pluginId, id)).run();
  }

  access(orgId: string, pluginId: string): PluginAccess | null {
    const r = this.k.db.select().from(pluginAccess).where(and(eq(pluginAccess.orgId, orgId), eq(pluginAccess.pluginId, pluginId))).get();
    return r ? { mode: r.mode, agentIds: r.agentIds } : null;
  }

  accessForOrg(orgId: string): Map<string, PluginAccess> {
    const rows = this.k.db.select().from(pluginAccess).where(eq(pluginAccess.orgId, orgId)).all();
    return new Map(rows.map((r) => [r.pluginId, { mode: r.mode, agentIds: r.agentIds }]));
  }

  setAccess(orgId: string, pluginId: string, mode: AccessMode, agentIds: string[]): void {
    const values = { mode, agentIds: [...new Set(agentIds)], updatedAt: this.k.clock.now() };
    if (this.access(orgId, pluginId)) {
      this.k.db.update(pluginAccess).set(values).where(and(eq(pluginAccess.orgId, orgId), eq(pluginAccess.pluginId, pluginId))).run();
    } else {
      this.k.db.insert(pluginAccess).values({ orgId, pluginId, ...values }).run();
    }
  }
}
