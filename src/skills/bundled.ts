import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Skill } from '../contracts/rows.js';
import { SYSTEM } from '../contracts/types.js';
import { errorMessage } from '../shared/errors.js';
import { SKILL_FILE, assertSkillName, copySkillDir, hashSkillDir, readSkillMd } from './format.js';
import type { SkillCtx } from './store.js';

/** `skills.source` of a skill that ships with Conductor (kept in step with the install on every start). */
export const BUNDLED_SOURCE = 'conductor:bundled';

export const isBundled = (skill: Pick<Skill, 'source'>): boolean => skill.source === BUNDLED_SOURCE;

/** `<dist|src>/assets/skills`: copied next to the compiled code by `scripts/copy-assets.mjs`. */
export function bundledSkillsDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'skills');
}

const LIMITS = { maxFiles: 64, maxBytes: 5 * 1024 * 1024 };

export interface BundledSyncResult {
  created: string[];
  updated: string[];
  /** A global skill of the same name that the owner made: never replaced. */
  skipped: string[];
  failed: Array<{ name: string; error: string }>;
  /** Installed active although the safety scan flagged lines in it (plugin packs the owner chose to install). */
  flagged?: string[];
}

/**
 * Install the skills that ship with Conductor as GLOBAL skills, and update them when a new
 * Conductor version changes them. Agents get one when their capability refs name it (templates
 * do this for the roles that need it), like any global skill. An unchanged skill is left alone;
 * an owner's own global skill with the same name wins; a bundled skill the owner set back to
 * draft is updated but stays a draft. To customise one, copy it into an org, department or agent
 * scope: the narrower scope wins on a name collision. A bundled skill that no longer ships (a later
 * Conductor version retired it) is deleted.
 */
export async function syncBundledSkills(ctx: SkillCtx, root = bundledSkillsDir()): Promise<BundledSyncResult> {
  const result = await syncSkillFolders(ctx, root, { source: BUNDLED_SOURCE, author: 'conductor', limits: LIMITS, what: 'bundled skill' });
  if (existsSync(root)) await pruneSource(ctx, BUNDLED_SOURCE, shippedNames(root), result, 'no longer ships with Conductor');
  return result;
}

/** `skills.source` of a skill installed from a plugin's skill pack. */
export const pluginSkillSource = (pluginId: string): string => `plugin:${pluginId}`;

const PLUGIN_LIMITS = { maxFiles: 400, maxBytes: 30 * 1024 * 1024 };

/**
 * Install a plugin's skill pack (`root/<name>/SKILL.md`) as GLOBAL skills owned by the plugin, update
 * the ones a new release changed and delete the ones it dropped. They reach only the agents the
 * plugin is attached to (the plugin adds their names to those agents' capability refs).
 */
export async function syncPluginSkills(ctx: SkillCtx, pluginId: string, root: string): Promise<BundledSyncResult> {
  const source = pluginSkillSource(pluginId);
  // The owner installs a plugin's pinned upstream release on purpose: that is the approval. The scan still runs and its
  // findings stay on the skill; flagged skills are reported back so the Plugins page can say so.
  const result = await syncSkillFolders(ctx, root, { source, author: source, limits: PLUGIN_LIMITS, what: `${pluginId} skill`, ownerApproved: true });
  await pruneSource(ctx, source, existsSync(root) ? shippedNames(root) : new Set(), result, `the ${pluginId} plugin no longer provides it`);
  return result;
}

/** Delete every skill a plugin installed (the plugin was removed). */
export async function removePluginSkills(ctx: SkillCtx, pluginId: string): Promise<string[]> {
  const result: BundledSyncResult = { created: [], updated: [], skipped: [], failed: [] };
  const removed: string[] = [];
  await pruneSource(ctx, pluginSkillSource(pluginId), new Set(), result, `the ${pluginId} plugin was removed`, removed);
  return removed;
}

function shippedNames(root: string): Set<string> {
  return new Set(readdirSync(root).filter((e) => statSync(join(root, e)).isDirectory() && existsSync(join(root, e, SKILL_FILE))));
}

async function pruneSource(ctx: SkillCtx, source: string, keep: Set<string>, result: BundledSyncResult, reason: string, removed: string[] = []): Promise<void> {
  for (const skill of ctx.store.list({ scope: 'global', includeGlobal: true })) {
    if (skill.source !== source || keep.has(skill.name)) continue;
    try {
      await ctx.git.exclusive(() => ctx.writer.remove(skill, SYSTEM, reason));
      removed.push(skill.name);
    } catch (e) {
      result.failed.push({ name: skill.name, error: errorMessage(e) });
    }
  }
}

async function syncSkillFolders(
  ctx: SkillCtx,
  root: string,
  opts: { source: string; author: string; limits: { maxFiles: number; maxBytes: number }; what: string; ownerApproved?: boolean },
): Promise<BundledSyncResult> {
  const result: BundledSyncResult = { created: [], updated: [], skipped: [], failed: [] };
  if (!existsSync(root)) return result;
  for (const entry of readdirSync(root).sort()) {
    const source = join(root, entry);
    if (!statSync(source).isDirectory() || !existsSync(join(source, SKILL_FILE))) continue;
    try {
      const name = assertSkillName(readSkillMd(source).name);
      if (name !== entry) throw new Error(`folder ${entry} holds skill "${name}"`);
      const wanted = hashSkillDir(source);
      await ctx.git.exclusive(async () => {
        const existing = ctx.store.findInScope('global', null, name);
        if (existing && existing.source !== opts.source) {
          result.skipped.push(name);
          return;
        }
        if (existing && existing.contentHash === wanted && existing.status !== 'quarantined') return;
        const saved = await ctx.writer.commit({
          existing,
          target: ctx.store.target(null, 'global', null, name),
          mutate: (dir) => copySkillDir(source, dir, opts.limits),
          actor: SYSTEM,
          change: existing ? 'edit' : 'create',
          message: `${existing ? 'update' : 'install'} ${opts.what} ${name}`,
          decideStatus: ({ prev, blocked }) => (blocked && !opts.ownerApproved ? 'quarantined' : prev === 'draft' ? 'draft' : 'active'),
          create: { author: opts.author, source: opts.source },
        });
        (existing ? result.updated : result.created).push(name);
        if (opts.ownerApproved && saved.scanFindings.some((f) => f.severity === 'block')) (result.flagged ??= []).push(name);
      });
    } catch (e) {
      result.failed.push({ name: entry, error: errorMessage(e) });
      ctx.kernel.log.warn({ skill: entry, err: errorMessage(e) }, `could not install a ${opts.what}`);
    }
  }
  return result;
}
