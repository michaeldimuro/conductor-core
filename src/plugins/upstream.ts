import type { InstallSpec, PluginDiff, ReleaseNote } from './types.js';

/** Reads releases and diffs from GitHub's public API. Unauthenticated: 60 requests an hour, plenty for daily checks. */
export interface Upstream {
  latestRelease(repo: string): Promise<ReleaseNote>;
  /** One release by tag. */
  release(repo: string, tag: string): Promise<ReleaseNote>;
  /** Latest version a package registry serves (npm, PyPI): it can trail the GitHub release. */
  packageVersion(spec: { type: 'npm' | 'pip'; package: string }): Promise<string | null>;
  /** What changed between two release tags: commits, files and the release notes in between. */
  diff(repo: string, fromTag: string | null, latest: ReleaseNote): Promise<PluginDiff>;
}

const API = 'https://api.github.com';
const MAX_RELEASES = 10;
const MAX_SUBJECTS = 30;
const MAX_NOTE_CHARS = 4000;

/** `v0.10.17` → `0.10.17`; `2026.12.06` stays. */
export const versionOfTag = (tag: string): string => tag.replace(/^v(?=\d)/, '');

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export function assertRepo(repo: string): string {
  if (!REPO_RE.test(repo)) throw new Error(`not a GitHub owner/name: ${repo}`);
  return repo;
}

/** Compare two dotted versions numerically (`0.10.9` < `0.10.17`, `2026.12.06` > `2026.11.30`). */
export function compareVersions(a: string, b: string): number {
  const pa = versionOfTag(a).split(/[.\-+]/);
  const pb = versionOfTag(b).split(/[.\-+]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? '0';
    const y = pb[i] ?? '0';
    const nx = Number(x);
    const ny = Number(y);
    if (Number.isFinite(nx) && Number.isFinite(ny)) {
      if (nx !== ny) return nx < ny ? -1 : 1;
    } else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

interface GhRelease { tag_name: string; name: string | null; html_url: string; published_at: string | null; body: string | null; draft: boolean; prerelease: boolean }

const note = (r: GhRelease): ReleaseNote => ({
  tag: r.tag_name, name: r.name || r.tag_name, url: r.html_url, publishedAt: r.published_at, body: (r.body ?? '').slice(0, MAX_NOTE_CHARS),
});

export function createUpstream(fetchImpl: typeof fetch = (i, init) => fetch(i, init)): Upstream {
  const get = async <T>(path: string): Promise<T> => {
    const res = await fetchImpl(`${API}${path}`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'conductor-plugins', 'x-github-api-version': '2022-11-28' },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`GitHub ${path.split('?')[0]}: HTTP ${res.status}${res.status === 403 ? ' (rate limit: try again within the hour)' : ''}`);
    return (await res.json()) as T;
  };
  return {
    async latestRelease(repo) {
      return note(await get<GhRelease>(`/repos/${assertRepo(repo)}/releases/latest`));
    },
    async release(repo, tag) {
      return note(await get<GhRelease>(`/repos/${assertRepo(repo)}/releases/tags/${encodeURIComponent(tag)}`));
    },
    async packageVersion(spec) {
      const url = spec.type === 'npm' ? `https://registry.npmjs.org/${spec.package.replace('/', '%2F')}/latest` : `https://pypi.org/pypi/${encodeURIComponent(spec.package)}/json`;
      const res = await fetchImpl(url, { headers: { accept: 'application/json', 'user-agent': 'conductor-plugins' }, signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`${spec.type === 'npm' ? 'npm' : 'PyPI'} ${spec.package}: HTTP ${res.status}`);
      const body = (await res.json()) as { version?: string; info?: { version?: string } };
      return (spec.type === 'npm' ? body.version : body.info?.version) ?? null;
    },
    async diff(repo, fromTag, latest) {
      assertRepo(repo);
      const releases = (await get<GhRelease[]>(`/repos/${repo}/releases?per_page=30`))
        .filter((r) => !r.draft && !r.prerelease && (!fromTag || compareVersions(r.tag_name, fromTag) > 0) && compareVersions(r.tag_name, latest.tag) <= 0)
        .slice(0, MAX_RELEASES)
        .map(note);
      if (!fromTag || fromTag === latest.tag) {
        return { from: fromTag, to: latest.tag, compareUrl: null, commits: fromTag ? 0 : null, filesChanged: fromTag ? 0 : null, releases: fromTag ? [] : [latest], commitSubjects: [] };
      }
      type Compare = { html_url: string; ahead_by: number; files?: unknown[]; commits: Array<{ commit: { message: string } }> };
      // An installed tag the repo no longer has: the release notes still tell the story.
      const compare = await get<Compare>(`/repos/${repo}/compare/${encodeURIComponent(fromTag)}...${encodeURIComponent(latest.tag)}`).catch(() => null);
      return {
        from: fromTag,
        to: latest.tag,
        compareUrl: compare?.html_url ?? `https://github.com/${repo}/compare/${fromTag}...${latest.tag}`,
        commits: compare?.ahead_by ?? null,
        filesChanged: compare?.files ? compare.files.length : null,
        releases: releases.length > 0 ? releases : [latest],
        commitSubjects: (compare?.commits ?? []).map((c) => c.commit.message.split('\n')[0]!.slice(0, 200)).reverse().slice(0, MAX_SUBJECTS),
      };
    },
  };
}

/** What "latest" means for a plugin: the registry's version for packages (GitHub can be ahead), else the latest release. */
export async function installTarget(up: Upstream, repo: string, spec: InstallSpec | undefined): Promise<{ version: string; tag: string; note: ReleaseNote }> {
  const latest = await up.latestRelease(repo);
  const pkg = spec && (spec.type === 'npm' || spec.type === 'pip') ? await up.packageVersion(spec) : null;
  if (!pkg) return { version: versionOfTag(latest.tag), tag: latest.tag, note: latest };
  const tag = latest.tag.startsWith('v') && !pkg.startsWith('v') ? `v${pkg}` : pkg;
  if (tag === latest.tag) return { version: pkg, tag, note: latest };
  const note = await up.release(repo, tag).catch(() => ({ ...latest, tag, name: tag, body: '' }));
  return { version: pkg, tag, note };
}
