import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { minimalEnv } from '../adapters/shared/proc.js';
import type { PluginManifest } from './types.js';
import { assertRepo } from './upstream.js';

/**
 * Puts a plugin release on disk. Layout under `<home>/plugins/<id>/`:
 *   versions/<version>/   one folder per release: bin/ (commands), skills/ (skill pack), venv/ or node_modules/
 *   current → versions/<version>   swapped only once the new release installed cleanly
 *   cache/                 model downloads and tool config (agents may write here)
 */
export interface Installer {
  install(manifest: PluginManifest, version: string, tag: string): Promise<{ version: string; dir: string }>;
  /** Version of a system plugin found on this Mac, or null. */
  detect(manifest: PluginManifest): Promise<string | null>;
  /** Latest version Homebrew offers for a system plugin. */
  brewLatest(formula: string): Promise<string | null>;
  remove(id: string): void;
  currentDir(id: string): string | null;
  cacheDir(id: string): string;
}

export type Exec = (cmd: string, args: string[], opts?: { cwd?: string; timeoutMs?: number; env?: Record<string, string> }) => Promise<{ stdout: string; stderr: string }>;

const execReal: Exec = (cmd, args, opts = {}) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd: opts.cwd, timeout: opts.timeoutMs ?? 15 * 60_000, maxBuffer: 32 * 1024 * 1024, env: minimalEnv(opts.env ?? {}) }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} ${args.slice(0, 3).join(' ')} failed: ${(stderr || err.message).trim().split('\n').slice(-6).join('\n')}`));
      else resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });

const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;
const NAME_RE = /^[A-Za-z0-9@][A-Za-z0-9@._/-]{0,213}$/;

export function createInstaller(root: string, exec: Exec = execReal, fetchImpl: typeof fetch = (i, init) => fetch(i, init)): Installer {
  const pluginDir = (id: string): string => join(root, id);

  async function installNpm(pkg: string, version: string, dir: string, bins: string[]): Promise<void> {
    if (!NAME_RE.test(pkg)) throw new Error(`bad npm package name: ${pkg}`);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'conductor-plugin', private: true }));
    await exec('npm', ['install', '--prefix', dir, '--no-audit', '--no-fund', '--omit=dev', '--ignore-scripts=false', `${pkg}@${version}`]);
    for (const b of bins) link(join('..', 'node_modules', '.bin', b), join(dir, 'bin', b), join(dir, 'node_modules', '.bin', b));
  }

  async function installPip(pkg: string, version: string, dir: string, bins: string[], python = '3.12'): Promise<void> {
    if (!NAME_RE.test(pkg)) throw new Error(`bad PyPI package name: ${pkg}`);
    const venv = join(dir, 'venv');
    await exec('uv', ['venv', '--python', python, venv]);
    await exec('uv', ['pip', 'install', '--python', join(venv, 'bin', 'python'), `${pkg}==${version}`], { timeoutMs: 40 * 60_000 });
    for (const b of bins) link(join('..', 'venv', 'bin', b), join(dir, 'bin', b), join(venv, 'bin', b));
  }

  async function download(url: string): Promise<Buffer> {
    const res = await fetchImpl(url, { redirect: 'follow', signal: AbortSignal.timeout(10 * 60_000), headers: { 'user-agent': 'conductor-plugins' } });
    if (!res.ok) throw new Error(`download ${url}: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }

  async function installBinary(repo: string, tag: string, asset: string, bin: string, dir: string): Promise<void> {
    const base = `https://github.com/${assertRepo(repo)}/releases/download/${encodeURIComponent(tag)}`;
    const bytes = await download(`${base}/${encodeURIComponent(asset)}`);
    // Releases that publish checksums are verified against them.
    const sums = await download(`${base}/SHA2-256SUMS`).then((b) => b.toString('utf8')).catch(() => null);
    if (sums) {
      const want = sums.split('\n').map((l) => l.trim().split(/\s+/)).find((p) => p[1]?.replace(/^\*/, '') === asset)?.[0];
      const got = createHash('sha256').update(bytes).digest('hex');
      if (want && want.toLowerCase() !== got) throw new Error(`${asset}: checksum mismatch (expected ${want}, got ${got})`);
    }
    const target = join(dir, 'bin', bin);
    writeFileSync(target, bytes);
    chmodSync(target, 0o755);
  }

  async function fetchSkills(repo: string, tag: string, repoDir: string, include: string[] | undefined, dir: string): Promise<void> {
    const tmp = join(tmpdir(), `conductor-plugin-src-${process.pid}-${Date.now()}`);
    try {
      await exec('git', ['clone', '--depth', '1', '--branch', tag, '--filter=blob:none', '--sparse', `https://github.com/${assertRepo(repo)}.git`, tmp], { timeoutMs: 10 * 60_000 });
      await exec('git', ['-C', tmp, 'sparse-checkout', 'set', repoDir], { timeoutMs: 10 * 60_000 });
      const src = join(tmp, repoDir);
      if (!existsSync(src)) throw new Error(`${repo}@${tag} has no ${repoDir}/ folder`);
      const names = readdirSync(src).filter((n) => statSync(join(src, n)).isDirectory() && existsSync(join(src, n, 'SKILL.md')) && (!include || include.includes(n)));
      for (const n of names) cpSync(join(src, n), join(dir, 'skills', n), { recursive: true, dereference: false, filter: (p) => !p.split('/').includes('.git') });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  function link(rel: string, at: string, mustExist: string): void {
    if (!existsSync(mustExist)) throw new Error(`the package installed no ${mustExist.split('/').pop()} command`);
    symlinkSync(rel, at);
  }

  return {
    async install(m, version, tag) {
      if (!VERSION_RE.test(version)) throw new Error(`bad version: ${version}`);
      const spec = m.install;
      if (!spec || spec.type === 'brew') throw new Error(`${m.name} is not installed by Conductor`);
      const base = pluginDir(m.id);
      const dir = join(base, 'versions', version);
      // Install straight into the release's own folder (venvs record absolute paths); `current` moves only on success.
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(join(dir, 'bin'), { recursive: true });
      mkdirSync(join(dir, 'skills'), { recursive: true });
      mkdirSync(join(base, 'cache'), { recursive: true });
      try {
        if (spec.type === 'npm') await installNpm(spec.package, version, dir, m.bins ?? []);
        else if (spec.type === 'pip') await installPip(spec.package, version, dir, m.bins ?? [], spec.python);
        else {
          const asset = spec.assets[process.platform as 'darwin' | 'linux'];
          if (!asset) throw new Error(`${m.name} publishes no build for ${process.platform}`);
          await installBinary(m.repo!, tag, asset, spec.bin, dir);
        }
        if (m.skills?.repoDir && m.repo) await fetchSkills(m.repo, tag, m.skills.repoDir, m.skills.include, dir);
      } catch (e) {
        rmSync(dir, { recursive: true, force: true });
        throw e;
      }
      const current = join(base, 'current');
      const previous = existsSync(current) ? readlinkSync(current) : null;
      const next = `${current}.next`;
      rmSync(next, { force: true });
      symlinkSync(join('versions', version), next);
      renameSync(next, current);
      if (previous && previous !== join('versions', version)) rmSync(join(base, previous), { recursive: true, force: true });
      return { version, dir };
    },
    async detect(m) {
      const bin = m.bins?.[0];
      if (!bin) return null;
      try {
        const { stdout, stderr } = await exec(bin, [bin === 'ffmpeg' || bin === 'ffprobe' ? '-version' : '--version'], { timeoutMs: 15_000 });
        const line = (stdout || stderr).split('\n')[0] ?? '';
        return /(\d+(?:\.\d+)+)/.exec(line)?.[1] ?? (line.trim() || null);
      } catch {
        return null;
      }
    },
    async brewLatest(formula) {
      try {
        const { stdout } = await exec('brew', ['info', '--json=v2', formula], { timeoutMs: 60_000 });
        const info = JSON.parse(stdout) as { formulae?: Array<{ versions?: { stable?: string } }> };
        return info.formulae?.[0]?.versions?.stable ?? null;
      } catch {
        return null;
      }
    },
    remove(id) {
      rmSync(pluginDir(id), { recursive: true, force: true });
    },
    currentDir(id) {
      const current = join(pluginDir(id), 'current');
      return existsSync(current) ? current : null;
    },
    cacheDir(id) {
      return join(pluginDir(id), 'cache');
    },
  };
}

/** Run a Homebrew install or upgrade for a system plugin. */
export async function brewInstall(formula: string, upgrade: boolean, exec: Exec = execReal): Promise<void> {
  if (!/^[a-z0-9@+._-]+$/.test(formula)) throw new Error(`bad formula: ${formula}`);
  await exec('brew', [upgrade ? 'upgrade' : 'install', formula], { timeoutMs: 40 * 60_000, env: { HOMEBREW_NO_AUTO_UPDATE: '1' } });
}
