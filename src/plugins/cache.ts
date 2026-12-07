import { execFileSync } from 'node:child_process';
import { mkdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** True when no folder from `dir` up to the root can be written by another account (sticky shared folders such as /tmp excepted only when not owned by us). */
export function isPrivatePath(dir: string): boolean {
  for (let d = dir; ; d = dirname(d)) {
    try {
      const st = statSync(d);
      if ((st.mode & 0o022) !== 0) return false;
    } catch {
      // Not created yet: its parent decides.
    }
    if (dirname(d) === d) return true;
  }
}

let userCache: string | null = null;
/** The per-user cache folder (macOS: /var/folders/…/C, private to this account), else the temp folder. */
function userCacheRoot(): string {
  if (userCache) return userCache;
  try {
    if (process.platform === 'darwin') userCache = execFileSync('getconf', ['DARWIN_USER_CACHE_DIR'], { encoding: 'utf8' }).trim();
  } catch {
    userCache = null;
  }
  userCache ||= tmpdir();
  return userCache;
}

/**
 * A plugin's cache folder that tools which refuse shared folders (HyperFrames will not run its browser from a path another
 * account could change) accept: the preferred folder when its whole path is private, otherwise one in the user's own cache.
 */
export function privateCacheDir(id: string, preferred: string): string {
  const dir = isPrivatePath(preferred) ? preferred : join(userCacheRoot(), 'conductor-plugins', id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
