/**
 * Plugins: tools that live outside Conductor's own code (CLIs, skill packs, built-in tool servers),
 * listed in one place, installed and updated from their upstream source, and attached to the agents
 * that may use them.
 */

/** builtin: part of Conductor (a tool server). system: a program on this Mac Conductor detects. external: downloaded from upstream and kept under Conductor's home. */
export type PluginKind = 'builtin' | 'system' | 'external';

export type InstallSpec =
  /** An npm package installed under the plugin's folder; its `bin` entries become commands. */
  | { type: 'npm'; package: string }
  /** A PyPI package in its own virtualenv (made with uv, Python pinned). */
  | { type: 'pip'; package: string; python?: string }
  /** A self-contained executable attached to each GitHub release. */
  | { type: 'github-binary'; assets: Partial<Record<'darwin' | 'linux', string>>; bin: string }
  /** A Homebrew formula (system plugins). */
  | { type: 'brew'; formula: string };

export interface PluginManifest {
  id: string;
  name: string;
  /** One line for the list. */
  summary: string;
  kind: PluginKind;
  homepage: string;
  license?: string;
  /** `owner/name` on GitHub: where version checks and release notes come from. */
  repo?: string;
  install?: InstallSpec;
  /** Commands the plugin puts on an attached agent's PATH. */
  bins?: string[];
  /** Skill packs: folders of the upstream repo at the installed release, and skills that ship with Conductor for this plugin. */
  skills?: { repoDir?: string; include?: string[]; bundled?: string[] };
  /** Built-in tool servers (or single tools of one) the plugin stands for; agents without the plugin lose them. */
  tools?: Array<{ server: string; tools?: string[] }>;
  /** How agents run the CLI through the conductor-plugins `run` tool. */
  runner?: {
    /** Run outside the agent sandbox (Chrome cannot start inside macOS seatbelt sandboxes). */
    outsideSandbox?: boolean;
    /** First arguments (subcommands) the tool refuses: servers that never exit, publishing, self-updates. */
    deny?: string[];
    env?: Record<string, string>;
    /** Variables the tool points at the plugin's private cache folder (browser downloads, model weights). */
    cacheEnv?: string[];
    timeoutSec?: number;
  };
  /** Other plugins this one needs on the PATH (e.g. ffmpeg). */
  requires?: string[];
  /** What an attached agent is told, in its system prompt. */
  usage: string;
}

export type PluginStatus = 'not_installed' | 'installing' | 'installed' | 'failed';

export interface ReleaseNote {
  tag: string;
  name: string;
  url: string;
  publishedAt: string | null;
  body: string;
}

/** What changed upstream between the installed release and the latest one. */
export interface PluginDiff {
  from: string | null;
  to: string;
  compareUrl: string | null;
  commits: number | null;
  filesChanged: number | null;
  /** Newest first, capped. */
  releases: ReleaseNote[];
  /** Recent commit subjects, newest first, capped. */
  commitSubjects: string[];
}

export interface PluginState {
  id: string;
  /** A plugin the owner added (not in Conductor's catalog). */
  custom: boolean;
  manifest: PluginManifest;
  status: PluginStatus;
  installedVersion: string | null;
  latestVersion: string | null;
  checkedAt: number | null;
  diff: PluginDiff | null;
  error: string | null;
  installedAt: number | null;
  updatedAt: number;
}

export type AccessMode = 'all' | 'agents' | 'off';

export interface PluginAccess {
  mode: AccessMode;
  agentIds: string[];
}

export interface PluginDto extends PluginState {
  access: PluginAccess;
  updateAvailable: boolean;
  /** Skills the plugin provides, as installed. */
  skillNames: string[];
  /** Where the plugin lives on disk (external plugins). */
  path: string | null;
}

/** What one agent's run gets from its plugins: commands on PATH, folders the sandbox opens, environment. */
export interface PluginRunEnv {
  ids: string[];
  binDirs: string[];
  readPaths: string[];
  writePaths: string[];
  env: Record<string, string>;
}

export interface PluginPromptEntry {
  id: string;
  name: string;
  version: string | null;
  usage: string;
  viaRunTool: boolean;
}
