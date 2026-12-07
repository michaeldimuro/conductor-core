import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OWNER } from '../../src/contracts/types.js';
import type { Installer } from '../../src/plugins/installer.js';
import { createPluginService, type PluginService, type PluginSkillSync } from '../../src/plugins/service.js';
import { deniedArg, outsidePath } from '../../src/plugins/tools.js';
import { catalogEntry } from '../../src/plugins/catalog.js';
import type { Upstream } from '../../src/plugins/upstream.js';
import { compareVersions, versionOfTag } from '../../src/plugins/upstream.js';
import { createTestKernel, seedAgent, seedDept, seedOrg, type TestKernel } from '../helpers/kernel.js';

/** An installer that writes a fake release (a bin and a two-skill pack) instead of downloading one. */
function fakeInstaller(root: string): Installer & { installs: string[] } {
  const installs: string[] = [];
  const current = (id: string): string => join(root, id, 'current');
  return {
    installs,
    async install(m, version) {
      installs.push(`${m.id}@${version}`);
      const dir = join(root, m.id, 'versions', version);
      mkdirSync(join(dir, 'bin'), { recursive: true });
      for (const b of m.bins ?? []) writeFileSync(join(dir, 'bin', b), '#!/bin/sh\necho ok\n', { mode: 0o755 });
      if (m.skills?.repoDir) for (const s of m.skills.include ?? ['pack-skill']) mkdirSync(join(dir, 'skills', s), { recursive: true });
      rmSync(current(m.id), { force: true });
      symlinkSync(join('versions', version), current(m.id));
      return { version, dir };
    },
    detect: async (m) => (m.id === 'ffmpeg' ? '7.1.1' : null),
    brewLatest: async () => '7.1.2',
    remove: (id) => rmSync(join(root, id), { recursive: true, force: true }),
    currentDir: (id) => {
      try {
        return existsSync(current(id)) ? current(id) : null;
      } catch {
        return null;
      }
    },
    cacheDir: (id) => join(root, id, 'cache'),
  };
}

function fakeUpstream(tag: string): Upstream & { setLatest(t: string): void } {
  let latest = tag;
  return {
    setLatest: (t) => void (latest = t),
    latestRelease: async () => ({ tag: latest, name: latest, url: `https://example.test/${latest}`, publishedAt: null, body: `notes for ${latest}` }),
    release: async (_repo, tag) => ({ tag, name: tag, url: `https://example.test/${tag}`, publishedAt: null, body: '' }),
    packageVersion: async () => latest.replace(/^v/, ''),
    diff: async (_repo, from, l) => ({ from, to: l.tag, compareUrl: 'https://example.test/compare', commits: 3, filesChanged: 7, releases: [l], commitSubjects: ['fix: faster renders'] }),
  };
}

const settled = async (p: PluginService, orgId: string, id: string): Promise<void> => {
  await vi.waitFor(() => expect(p.get(orgId, id).status).not.toBe('installing'));
};

describe('plugins: install from upstream, check for updates, attach to agents', () => {
  let k: TestKernel;
  let root: string;
  let installer: ReturnType<typeof fakeInstaller>;
  let upstream: ReturnType<typeof fakeUpstream>;
  let skills: { syncPluginSkills: ReturnType<typeof vi.fn<PluginSkillSync['syncPluginSkills']>>; removePluginSkills: ReturnType<typeof vi.fn<PluginSkillSync['removePluginSkills']>> };
  let plugins: PluginService;
  let orgId: string;
  let rowan: string;
  let jordan: string;

  beforeEach(() => {
    k = createTestKernel();
    root = mkdtempSync(join(tmpdir(), 'plugins-'));
    installer = fakeInstaller(root);
    upstream = fakeUpstream('v0.10.17');
    skills = {
      syncPluginSkills: vi.fn<PluginSkillSync['syncPluginSkills']>(async () => ({ created: ['hyperframes'], updated: [], skipped: [], failed: [] })),
      removePluginSkills: vi.fn<PluginSkillSync['removePluginSkills']>(async () => []),
    };
    plugins = createPluginService(k, { skills, installer, upstream, dailyChecks: false });
    const org = seedOrg(k);
    const dept = seedDept(k, org.id, 'Marketing');
    orgId = org.id;
    rowan = seedAgent(k, org.id, dept.id, 'Rowan').id;
    jordan = seedAgent(k, org.id, dept.id, 'Jordan').id;
  });
  afterEach(() => {
    k.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  it('lists built-in, system and external plugins; built-ins reach every agent, external ones nobody until attached', () => {
    const list = plugins.list(orgId);
    const ids = list.map((p) => p.id);
    expect(ids).toEqual(expect.arrayContaining(['playwright', 'chrome-devtools', 'elevenlabs', 'ffmpeg', 'hyperframes', 'whisper', 'yt-dlp']));
    expect(list.find((p) => p.id === 'playwright')).toMatchObject({ status: 'installed', access: { mode: 'all' } });
    expect(list.find((p) => p.id === 'hyperframes')).toMatchObject({ status: 'not_installed', access: { mode: 'agents', agentIds: [] } });
  });

  it('installs the latest release with its skill pack, then gives commands, skills and a prompt line only to attached agents', async () => {
    plugins.install(orgId, 'hyperframes', OWNER);
    await settled(plugins, orgId, 'hyperframes');
    const hf = plugins.get(orgId, 'hyperframes');
    expect(hf).toMatchObject({ status: 'installed', installedVersion: '0.10.17', latestVersion: '0.10.17', updateAvailable: false });
    expect(installer.installs).toEqual(['hyperframes@0.10.17']);
    expect(skills.syncPluginSkills).toHaveBeenCalledWith('hyperframes', expect.stringContaining(join('versions', '0.10.17', 'skills')));
    expect(hf.skillNames).toEqual(expect.arrayContaining(['hyperframes', 'hyperframes-cli', 'media-use']));

    // Installed but not attached: nobody gets it.
    expect(plugins.skillNamesFor(orgId, rowan)).not.toContain('hyperframes');
    expect(plugins.runEnv(orgId, rowan).ids).not.toContain('hyperframes');

    plugins.setAccess(orgId, 'hyperframes', 'agents', [rowan], OWNER);
    expect(plugins.skillNamesFor(orgId, rowan)).toEqual(expect.arrayContaining(['hyperframes', 'hyperframes-cli']));
    expect(plugins.skillNamesFor(orgId, jordan)).not.toContain('hyperframes');
    const env = plugins.runEnv(orgId, rowan);
    expect(env.binDirs).toEqual([join(root, 'hyperframes', 'current', 'bin')]);
    expect(env.writePaths).toEqual([join(root, 'hyperframes', 'cache')]);
    expect(plugins.promptEntries(orgId, rowan).map((e) => e.id)).toEqual(expect.arrayContaining(['hyperframes']));
    expect(plugins.runnableIds(orgId, rowan).map((m) => m.id)).toEqual(['hyperframes']);
    expect(plugins.runnableIds(orgId, jordan)).toEqual([]);
    expect(plugins.runnable(orgId, rowan, 'hyperframes').exe).toBe(join(root, 'hyperframes', 'current', 'bin', 'hyperframes'));
    expect(() => plugins.runnable(orgId, jordan, 'hyperframes')).toThrow(/not found/);
  });

  it('a version check records the newer release and what changed; updating moves to it', async () => {
    plugins.install(orgId, 'yt-dlp', OWNER);
    await settled(plugins, orgId, 'yt-dlp');
    upstream.setLatest('v0.10.18');
    await plugins.checkUpdates(orgId, ['yt-dlp']);
    const before = plugins.get(orgId, 'yt-dlp');
    expect(before).toMatchObject({ installedVersion: '0.10.17', latestVersion: '0.10.18', updateAvailable: true });
    expect(before.diff).toMatchObject({ from: 'v0.10.17', to: 'v0.10.18', commits: 3, commitSubjects: ['fix: faster renders'] });

    plugins.install(orgId, 'yt-dlp', OWNER);
    await settled(plugins, orgId, 'yt-dlp');
    expect(plugins.get(orgId, 'yt-dlp')).toMatchObject({ installedVersion: '0.10.18', updateAvailable: false, diff: null });
  });

  it('a failed update keeps the working release', async () => {
    plugins.install(orgId, 'whisper', OWNER);
    await settled(plugins, orgId, 'whisper');
    upstream.setLatest('v20260101');
    installer.install = async () => {
      throw new Error('network down');
    };
    plugins.install(orgId, 'whisper', OWNER);
    await settled(plugins, orgId, 'whisper');
    expect(plugins.get(orgId, 'whisper')).toMatchObject({ status: 'installed', installedVersion: '0.10.17', error: 'network down' });
  });

  it('detects system plugins and their Homebrew update', async () => {
    await plugins.checkUpdates(orgId, ['ffmpeg']);
    expect(plugins.get(orgId, 'ffmpeg')).toMatchObject({ status: 'installed', installedVersion: '7.1.1', latestVersion: '7.1.2', updateAvailable: true });
  });

  it('turning a built-in plugin off for an agent holds back its tool server or single tool', () => {
    expect(plugins.toolGate(orgId, rowan).deniedServers.size).toBe(0);
    plugins.setAccess(orgId, 'chrome-devtools', 'agents', [jordan], OWNER);
    plugins.setAccess(orgId, 'elevenlabs', 'off', [], OWNER);
    const gate = plugins.toolGate(orgId, rowan);
    expect([...gate.deniedServers]).toEqual(['conductor-voice']);
    expect([...(gate.deniedTools.get('conductor-browser') ?? [])]).toEqual(['devtools']);
    expect(plugins.toolGate(orgId, jordan).deniedTools.get('conductor-browser')).toBeUndefined();
  });

  it('built-in skills come only with an explicit attachment', () => {
    expect(plugins.skillNamesFor(orgId, rowan)).not.toContain('browser-video-capture');
    plugins.setAccess(orgId, 'playwright', 'agents', [rowan], OWNER);
    expect(plugins.skillNamesFor(orgId, rowan)).toContain('browser-video-capture');
  });

  it('adds and removes the owner\'s own plugin', async () => {
    const m = { id: 'gifski', name: 'gifski', summary: 'GIF encoder', kind: 'external' as const, homepage: 'https://gif.ski', repo: 'ImageOptim/gifski', install: { type: 'github-binary' as const, assets: { darwin: 'gifski-macos' }, bin: 'gifski' }, bins: ['gifski'], runner: {}, usage: 'Make GIFs.' };
    plugins.addCustom(orgId, m, OWNER);
    expect(() => plugins.addCustom(orgId, m, OWNER)).toThrow(/already exists/);
    expect(plugins.get(orgId, 'gifski')).toMatchObject({ custom: true, status: 'not_installed' });
    await plugins.remove(orgId, 'gifski', OWNER);
    expect(plugins.list(orgId).map((p) => p.id)).not.toContain('gifski');
    await expect(plugins.remove(orgId, 'playwright', OWNER)).rejects.toThrow(/cannot be removed/);
  });
});

describe('the plugin runner\'s guards', () => {
  it('refuses denied subcommands and flags', () => {
    const hf = catalogEntry('hyperframes')!;
    expect(deniedArg(hf, ['preview', '--background'])).toBe('preview');
    expect(deniedArg(hf, ['--quiet', 'publish'])).toBe('publish');
    expect(deniedArg(hf, ['render', '-o', 'out.mp4'])).toBeNull();
    expect(deniedArg(catalogEntry('yt-dlp')!, ['-U'])).toBe('-U');
    expect(deniedArg(catalogEntry('yt-dlp')!, ['--update-to=nightly'])).toBe('--update-to=nightly');
  });

  it('keeps paths in the arguments inside the workspace', () => {
    const ws = mkdtempSync(join(tmpdir(), 'ws-'));
    try {
      expect(outsidePath(['render', '-o', 'out/video.mp4', 'https://example.com/a/../b'], ws, ws)).toBeNull();
      expect(outsidePath(['-o', join(ws, 'x.mp4')], ws, ws)).toBeNull();
      expect(outsidePath(['-o', '/etc/passwd'], ws, ws)).toBe('/etc/passwd');
      expect(outsidePath(['--output=../../escape.mp4'], ws, ws)).toBe('--output=../../escape.mp4');
      expect(outsidePath(['~/.ssh/id_rsa'], ws, ws)).toBe('~/.ssh/id_rsa');
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it('compares release versions numerically', () => {
    expect(compareVersions('0.10.9', '0.10.17')).toBe(-1);
    expect(compareVersions('v2026.12.06', '2026.11.30')).toBe(1);
    expect(compareVersions('20250625', 'v20250625')).toBe(0);
    expect(versionOfTag('v0.10.17')).toBe('0.10.17');
  });
});
