import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTestKernel, seedAgent, seedDept, seedOrg, type TestKernel } from '../helpers/kernel.js';
import { OWNER } from '../../src/contracts/types.js';
import type { Agent, Organization } from '../../src/contracts/rows.js';
import { BUNDLED_SOURCE, bundledSkillsDir, type SkillsContext } from '../../src/skills/index.js';
import { CONTENT_CREATOR_SKILLS } from '../../src/org/templates/content-creator.js';
import { createHarness } from './helpers.js';

const DAY = 24 * 60 * 60 * 1000;

describe('skills that ship with Conductor', () => {
  let k: TestKernel;
  let svc: SkillsContext;
  let acme: Organization;
  let creator: Agent;
  let other: Agent;
  let src: string;

  beforeEach(() => {
    k = createTestKernel();
    acme = seedOrg(k, 'Acme');
    const dept = seedDept(k, acme.id, 'Marketing');
    creator = seedAgent(k, acme.id, dept.id, 'Rowan', { skills: [...CONTENT_CREATOR_SKILLS] });
    other = seedAgent(k, acme.id, dept.id, 'Jordan');
    svc = createHarness(k).svc;
    // A private copy of the shipped skills, so the test can change them like a new release would.
    src = mkdtempSync(join(tmpdir(), 'conductor-bundled-'));
    cpSync(bundledSkillsDir(), src, { recursive: true });
  });
  afterEach(() => {
    k.dispose();
    rmSync(src, { recursive: true, force: true });
  });

  const globalSkill = (name: string) => svc.list({ scope: 'global' }).find((s) => s.name === name);

  it('ships the content-production skills, each a valid, clean skill folder', async () => {
    const r = await svc.syncBundled(src);
    expect(r.failed).toEqual([]);
    expect(r.created).toEqual(expect.arrayContaining([...CONTENT_CREATOR_SKILLS]));
    for (const name of CONTENT_CREATOR_SKILLS) {
      expect(globalSkill(name)).toMatchObject({ status: 'active', source: BUNDLED_SOURCE, orgId: null, scope: 'global' });
    }
    // Granted by name: the content creator gets them, a colleague without the refs does not.
    expect(svc.resolveForAgent(acme.id, creator.id).map((s) => s.name)).toEqual(expect.arrayContaining([...CONTENT_CREATOR_SKILLS]));
    expect(svc.resolveForAgent(acme.id, other.id).map((s) => s.name)).not.toContain('video-post-production');
    expect(svc.loadBody(acme.id, creator.id, 'browser-video-capture')).toContain('record_start');
    expect(svc.loadBody(acme.id, creator.id, 'video-post-production')).toContain('command -v ffmpeg');
  });

  it('is idempotent, and updates a shipped skill when a new release changes it', async () => {
    await svc.syncBundled(src);
    const before = globalSkill('video-post-production')!;
    expect(await svc.syncBundled(src)).toMatchObject({ created: [], updated: [] });

    const md = join(src, 'video-post-production', 'SKILL.md');
    writeFileSync(md, `${readFileSync(md, 'utf8')}\n- New in this release.\n`);
    expect((await svc.syncBundled(src)).updated).toEqual(['video-post-production']);
    const after = globalSkill('video-post-production')!;
    expect(after.version).toBe(before.version + 1);
    expect(svc.loadBody(acme.id, creator.id, 'video-post-production')).toContain('New in this release.');
  });

  it('deletes a shipped skill a later release retired, and leaves the owner\'s own skills alone', async () => {
    await svc.syncBundled(src);
    await svc.upsert(null, { scope: 'global', scopeId: null, name: 'house-style', description: 'Ours', body: 'House rules.', status: 'active' }, OWNER);
    rmSync(join(src, 'video-analysis'), { recursive: true, force: true });
    await svc.syncBundled(src);
    expect(globalSkill('video-analysis')).toBeUndefined();
    expect(globalSkill('house-style')).toBeDefined();
    expect(globalSkill('video-post-production')).toBeDefined();
  });

  it('installs a plugin\'s skill pack, updates it with the plugin and removes it with the plugin', async () => {
    const pack = mkdtempSync(join(tmpdir(), 'conductor-pack-'));
    try {
      for (const name of ['hyperframes', 'hyperframes-cli']) {
        mkdirSync(join(pack, name), { recursive: true });
        writeFileSync(join(pack, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} skill\n---\n\nUse ${name}.\n`);
      }
      // A line the scan blocks (here a sudo hint) would quarantine an import; in a pack the owner installed it is flagged instead.
      writeFileSync(join(pack, 'hyperframes-cli', 'SKILL.md'), `---\nname: hyperframes-cli\ndescription: cli\n---\n\nIf npm fails: sudo chown -R me ~/.npm\n`);
      const first = await svc.syncPluginSkills('hyperframes', pack);
      expect(first.created).toEqual(['hyperframes', 'hyperframes-cli']);
      expect(first.flagged).toEqual(['hyperframes-cli']);
      expect(globalSkill('hyperframes-cli')).toMatchObject({ status: 'active' });
      expect(globalSkill('hyperframes')).toMatchObject({ status: 'active', source: 'plugin:hyperframes' });
      // Not granted by name: only a plugin attachment adds it to an agent's refs.
      expect(svc.resolveForAgent(acme.id, creator.id).map((s) => s.name)).not.toContain('hyperframes');
      rmSync(join(pack, 'hyperframes-cli'), { recursive: true, force: true });
      await svc.syncPluginSkills('hyperframes', pack);
      expect(globalSkill('hyperframes-cli')).toBeUndefined();
      expect(await svc.removePluginSkills('hyperframes')).toEqual(['hyperframes']);
      expect(globalSkill('hyperframes')).toBeUndefined();
    } finally {
      rmSync(pack, { recursive: true, force: true });
    }
  });

  it('never replaces an owner\'s own global skill of the same name', async () => {
    await svc.upsert(null, { scope: 'global', scopeId: null, name: 'video-post-production', description: 'Our house edit style', body: 'House rules.', status: 'active' }, OWNER);
    const r = await svc.syncBundled(src);
    expect(r.skipped).toEqual(['video-post-production']);
    expect(svc.loadBody(acme.id, creator.id, 'video-post-production')).toContain('House rules.');
  });

  it('keeps shipped skills installed however long they go unused', async () => {
    await svc.syncBundled(src);
    await svc.retireStale(k.clock.now() + 400 * DAY);
    for (const name of CONTENT_CREATOR_SKILLS) expect(globalSkill(name)?.status).toBe('active');
  });
});
