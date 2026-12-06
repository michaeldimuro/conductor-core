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
}

/**
 * Install the skills that ship with Conductor as GLOBAL skills, and update them when a new
 * Conductor version changes them. Agents get one when their capability refs name it (templates
 * do this for the roles that need it), like any global skill. An unchanged skill is left alone;
 * an owner's own global skill with the same name wins; a bundled skill the owner set back to
 * draft is updated but stays a draft. To customise one, copy it into an org, department or agent
 * scope: the narrower scope wins on a name collision.
 */
export async function syncBundledSkills(ctx: SkillCtx, root = bundledSkillsDir()): Promise<BundledSyncResult> {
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
        if (existing && !isBundled(existing)) {
          result.skipped.push(name);
          return;
        }
        if (existing && existing.contentHash === wanted && existing.status !== 'quarantined') return;
        await ctx.writer.commit({
          existing,
          target: ctx.store.target(null, 'global', null, name),
          mutate: (dir) => copySkillDir(source, dir, LIMITS),
          actor: SYSTEM,
          change: existing ? 'edit' : 'create',
          message: `${existing ? 'update' : 'install'} bundled skill ${name}`,
          decideStatus: ({ prev, blocked }) => (blocked ? 'quarantined' : prev === 'draft' ? 'draft' : 'active'),
          create: { author: 'conductor', source: BUNDLED_SOURCE },
        });
        (existing ? result.updated : result.created).push(name);
      });
    } catch (e) {
      result.failed.push({ name: entry, error: errorMessage(e) });
      ctx.kernel.log.warn({ skill: entry, err: errorMessage(e) }, 'could not install a bundled skill');
    }
  }
  return result;
}
