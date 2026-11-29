import { execFile } from 'node:child_process';

/**
 * Chrome processes still running on a profile folder. A browser whose run is
 * over (its close hung, or the daemon restarted under it) keeps the folder
 * locked, and the next launch on that profile fails or hangs.
 */
export interface ProfileProcesses {
  /** Pids whose command line names this profile folder as `--user-data-dir`. */
  find(profileDir: string): Promise<number[]>;
  /** SIGKILL every such process. Returns the pids it signalled. */
  kill(profileDir: string): Promise<number[]>;
}

/** Matches `--user-data-dir=<dir>` as a whole argument, so `.../ada` never matches `.../ada-2`. */
export function commandUsesProfile(command: string, profileDir: string): boolean {
  const flag = `--user-data-dir=${profileDir}`;
  let at = command.indexOf(flag);
  while (at !== -1) {
    const next = command.charAt(at + flag.length);
    if (next === '' || next === ' ') return true;
    at = command.indexOf(flag, at + 1);
  }
  return false;
}

function listProcesses(): Promise<Array<{ pid: number; command: string }>> {
  return new Promise((resolve) => {
    execFile('/bin/ps', ['-axww', '-o', 'pid=,command='], { timeout: 5000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve([]);
      const rows: Array<{ pid: number; command: string }> = [];
      for (const line of stdout.split('\n')) {
        const m = /^\s*(\d+)\s+(.*)$/.exec(line);
        if (m) rows.push({ pid: Number(m[1]), command: m[2]! });
      }
      resolve(rows);
    });
  });
}

export const profileProcesses: ProfileProcesses = {
  async find(profileDir) {
    if (process.platform === 'win32') return [];
    return (await listProcesses())
      .filter((p) => p.pid !== process.pid && commandUsesProfile(p.command, profileDir))
      .map((p) => p.pid);
  },
  async kill(profileDir) {
    const pids = await this.find(profileDir);
    const killed: number[] = [];
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL');
        killed.push(pid);
      } catch {
        /* already gone */
      }
    }
    return killed;
  },
};
