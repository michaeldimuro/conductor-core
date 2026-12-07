import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { Kernel } from '../contracts/kernel.js';
import type { Actor } from '../contracts/types.js';
import { conflict, invalid, notFound } from '../shared/errors.js';
import { errorMessage } from '../shared/errors.js';
import { privateCacheDir } from './cache.js';
import { CATALOG, catalogEntry } from './catalog.js';
import { brewInstall, createInstaller, type Installer } from './installer.js';
import { PluginStore, type PluginRow } from './store.js';
import type { AccessMode, PluginAccess, PluginDiff, PluginDto, PluginManifest, PluginPromptEntry, PluginRunEnv, PluginState } from './types.js';
import { compareVersions, createUpstream, installTarget, versionOfTag, type Upstream } from './upstream.js';

/** What plugins need from the skills context: install / remove a skill pack as global skills. */
export interface PluginSkillSync {
  syncPluginSkills(pluginId: string, root: string): Promise<{ created: string[]; updated: string[]; skipped: string[]; failed: Array<{ name: string; error: string }>; flagged?: string[] }>;
  removePluginSkills(pluginId: string): Promise<string[]>;
}

export interface PluginServiceDeps {
  skills: PluginSkillSync;
  installer?: Installer;
  upstream?: Upstream;
  /** Check every plugin for upstream updates once a day (off in tests). */
  dailyChecks?: boolean;
}

/** Tools an agent may not reach because the built-in plugin that stands for them is not attached to it. */
export interface ToolGate {
  deniedServers: Set<string>;
  deniedTools: Map<string, Set<string>>;
}

const DAY_MS = 24 * 60 * 60_000;
const ID_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;

export type PluginService = ReturnType<typeof createPluginService>;

export function createPluginService(k: Kernel, deps: PluginServiceDeps) {
  const store = new PluginStore(k);
  const root = k.paths.ensure(join(k.paths.home, 'plugins'));
  const installer = deps.installer ?? createInstaller(root);
  const upstream = deps.upstream ?? createUpstream();
  const inFlight = new Map<string, Promise<void>>();
  const timers: NodeJS.Timeout[] = [];

  const custom = (): PluginManifest[] => store.rows().filter((r) => r.manifest).map((r) => r.manifest as unknown as PluginManifest);
  const manifests = (): PluginManifest[] => [...CATALOG, ...custom().filter((m) => !catalogEntry(m.id))];
  const manifest = (id: string): PluginManifest => {
    const m = manifests().find((p) => p.id === id);
    if (!m) throw notFound('plugin', id);
    return m;
  };
  const emit = (orgId: string | null, pluginId: string, status: string): void => k.bus.emit('plugin.changed', { orgId, pluginId, status });

  function builtinVersion(m: PluginManifest): string | null {
    if (m.id !== 'playwright') return null;
    try {
      return (createRequire(import.meta.url)('playwright/package.json') as { version: string }).version;
    } catch {
      return null;
    }
  }

  function state(m: PluginManifest, row: PluginRow | null = store.row(m.id)): PluginState {
    const now = k.clock.now();
    if (m.kind === 'builtin') {
      return { id: m.id, custom: false, manifest: m, status: 'installed', installedVersion: builtinVersion(m), latestVersion: null, checkedAt: null, diff: null, error: null, installedAt: null, updatedAt: now };
    }
    const installedExternal = m.kind === 'external' && row?.status === 'installed' && installer.currentDir(m.id) !== null;
    const status = m.kind === 'system' ? (row?.installedVersion ? 'installed' : row?.status === 'installing' ? 'installing' : row?.status === 'failed' ? 'failed' : 'not_installed') : (row?.status === 'installed' && !installedExternal ? 'not_installed' : (row?.status ?? 'not_installed'));
    return {
      id: m.id, custom: !catalogEntry(m.id), manifest: m, status,
      installedVersion: row?.installedVersion ?? null, latestVersion: row?.latestVersion ?? null, checkedAt: row?.checkedAt ?? null,
      diff: (row?.diff as unknown as PluginDiff | null) ?? null, error: row?.error ?? null, installedAt: row?.installedAt ?? null, updatedAt: row?.updatedAt ?? now,
    };
  }

  const usable = (s: PluginState): boolean => s.status === 'installed' || (s.manifest.kind === 'system' && s.installedVersion !== null);

  function accessOf(orgId: string, m: PluginManifest, saved = store.access(orgId, m.id)): PluginAccess {
    return saved ?? (m.kind === 'external' ? { mode: 'agents', agentIds: [] } : { mode: 'all', agentIds: [] });
  }
  const attached = (a: PluginAccess, agentId: string): boolean => a.mode === 'all' || (a.mode === 'agents' && a.agentIds.includes(agentId));

  /** Plugins this agent may use right now: attached and installed. */
  function forAgent(orgId: string, agentId: string): Array<{ m: PluginManifest; s: PluginState; a: PluginAccess }> {
    const saved = store.accessForOrg(orgId);
    const rows = new Map(store.rows().map((r) => [r.id, r]));
    return manifests()
      .map((m) => ({ m, s: state(m, rows.get(m.id) ?? null), a: accessOf(orgId, m, saved.get(m.id) ?? null) }))
      .filter((p) => usable(p.s) && attached(p.a, agentId));
  }

  const skillNamesOf = (m: PluginManifest, row: PluginRow | null): string[] => [...(row?.skillNames ?? []), ...(m.skills?.bundled ?? [])];

  function dto(orgId: string, m: PluginManifest, row: PluginRow | null, saved: PluginAccess | null): PluginDto {
    const s = state(m, row);
    const current = m.kind === 'external' ? installer.currentDir(m.id) : null;
    return {
      ...s,
      access: accessOf(orgId, m, saved),
      updateAvailable: !!(usable(s) && s.installedVersion && s.latestVersion && compareVersions(s.latestVersion, s.installedVersion) > 0),
      skillNames: skillNamesOf(m, row),
      path: current ? realpathSync(current) : null,
    };
  }

  async function runInstall(m: PluginManifest, orgId: string | null, actor: Actor, version?: string): Promise<void> {
    const before = store.row(m.id);
    try {
      if (m.kind === 'system') {
        if (m.install?.type !== 'brew') throw invalid(`${m.name} is installed outside Conductor`);
        await brewInstall(m.install.formula, !!before?.installedVersion);
        const found = await installer.detect(m);
        if (!found) throw new Error(`${m.name} still not found after brew install`);
        store.upsert(m.id, { status: 'installed', installedVersion: found, latestVersion: found, diff: null, error: null, installedAt: k.clock.now() });
      } else {
        if (!m.repo) throw invalid(`${m.name} names no GitHub repo to install from`);
        const target = await installTarget(upstream, m.repo, m.install);
        const tag = version ? (target.tag.startsWith('v') && !version.startsWith('v') ? `v${version}` : version) : target.tag;
        const ver = versionOfTag(tag);
        const latest = target.note;
        const { dir } = await installer.install(m, ver, tag);
        const skillDir = join(dir, 'skills');
        const hasPack = existsSync(skillDir) && readdirSync(skillDir).length > 0;
        const sync = hasPack ? await deps.skills.syncPluginSkills(m.id, skillDir) : null;
        if (!hasPack && before?.skillNames.length) await deps.skills.removePluginSkills(m.id);
        const skillNames = hasPack && existsSync(skillDir) ? readdirSync(skillDir).filter((n) => !sync?.failed.some((f) => f.name === n) && !sync?.skipped.includes(n)) : [];
        const notes = [
          sync && (sync.failed.length || sync.skipped.length)
            ? `Installed, but some skills were not: ${[...sync.failed.map((f) => `${f.name} (${f.error})`), ...sync.skipped.map((n) => `${n} (a skill of yours has that name)`)].join('; ')}.`
            : null,
          sync?.flagged?.length ? `The safety scan flagged lines in ${sync.flagged.join(', ')}; they are active because you installed this release. Review them on the Skills page.` : null,
        ].filter(Boolean);
        const note = notes.length ? notes.join(' ') : null;
        store.upsert(m.id, { status: 'installed', installedVersion: ver, latestVersion: versionOfTag(latest.tag), diff: null, skillNames, error: note, installedAt: k.clock.now(), checkedAt: k.clock.now() });
      }
      k.audit.record({ orgId, actor, action: before?.installedVersion ? 'plugin.updated' : 'plugin.installed', entityKind: 'plugin', entityId: m.id, data: { version: store.row(m.id)?.installedVersion, from: before?.installedVersion ?? null } });
    } catch (e) {
      // A failed update leaves the working release in place.
      const kept = before?.installedVersion && (m.kind === 'system' || installer.currentDir(m.id));
      store.upsert(m.id, { status: kept ? 'installed' : 'failed', error: errorMessage(e) });
      k.log.warn({ plugin: m.id, err: errorMessage(e) }, 'plugin install failed');
    } finally {
      emit(orgId, m.id, store.row(m.id)?.status ?? 'failed');
    }
  }

  async function check(m: PluginManifest): Promise<void> {
    const row = store.row(m.id);
    try {
      if (m.kind === 'system') {
        const found = await installer.detect(m);
        const latest = m.install?.type === 'brew' ? await installer.brewLatest(m.install.formula) : null;
        store.upsert(m.id, { installedVersion: found, latestVersion: latest ?? found, checkedAt: k.clock.now(), error: null, ...(found && row?.status !== 'installing' ? { status: 'installed' as const } : {}) });
        return;
      }
      if (m.kind !== 'external' || !m.repo) return;
      const { note: latest } = await installTarget(upstream, m.repo, m.install);
      const installed = row?.status === 'installed' ? row.installedVersion : null;
      const fromTag = installed ? (latest.tag.startsWith('v') ? `v${installed}` : installed) : null;
      const newer = !installed || compareVersions(latest.tag, installed) > 0;
      const diff = installed && newer ? await upstream.diff(m.repo, fromTag, latest) : null;
      store.upsert(m.id, { latestVersion: versionOfTag(latest.tag), checkedAt: k.clock.now(), diff, ...(row?.status === 'failed' ? {} : { error: null }) });
    } catch (e) {
      store.upsert(m.id, { checkedAt: k.clock.now(), error: `Update check failed: ${errorMessage(e)}` });
    }
  }

  const service = {
    list(orgId: string): PluginDto[] {
      const saved = store.accessForOrg(orgId);
      const rows = new Map(store.rows().map((r) => [r.id, r]));
      return manifests().map((m) => dto(orgId, m, rows.get(m.id) ?? null, saved.get(m.id) ?? null));
    },
    get(orgId: string, id: string): PluginDto {
      const m = manifest(id);
      return dto(orgId, m, store.row(id), store.access(orgId, id));
    },
    /** Install, or update to the latest release (or `version`). Runs in the background; listen for `plugin.changed`. */
    install(orgId: string, id: string, actor: Actor, version?: string): PluginDto {
      const m = manifest(id);
      if (m.kind === 'builtin') throw invalid(`${m.name} is part of Conductor and updates with it`);
      if (inFlight.has(id)) throw conflict(`${m.name} is already being installed`);
      store.upsert(id, { status: 'installing', error: null });
      emit(orgId, id, 'installing');
      const task = runInstall(m, orgId, actor, version).finally(() => inFlight.delete(id));
      inFlight.set(id, task);
      return service.get(orgId, id);
    },
    /** Compare installed releases with upstream; records the latest release and what changed. */
    async checkUpdates(orgId: string | null, ids?: string[]): Promise<void> {
      const targets = manifests().filter((m) => m.kind !== 'builtin' && (!ids || ids.includes(m.id)));
      for (const m of targets) await check(m);
      for (const m of targets) emit(orgId, m.id, store.row(m.id)?.status ?? 'not_installed');
    },
    setAccess(orgId: string, id: string, mode: AccessMode, agentIds: string[], actor: Actor): PluginDto {
      const m = manifest(id);
      store.setAccess(orgId, id, mode, mode === 'agents' ? agentIds : []);
      k.audit.record({ orgId, actor, action: 'plugin.access_changed', entityKind: 'plugin', entityId: id, data: { mode, agentIds } });
      emit(orgId, id, state(m).status);
      return service.get(orgId, id);
    },
    /** Add the owner's own plugin (an npm / PyPI package or a GitHub release binary, optionally with a skill pack). */
    addCustom(orgId: string, m: PluginManifest, actor: Actor): PluginDto {
      if (!ID_RE.test(m.id)) throw invalid('plugin ids are 2–40 lowercase letters, digits and dashes');
      if (manifests().some((p) => p.id === m.id)) throw conflict(`a plugin named ${m.id} already exists`);
      if (m.kind !== 'external' || !m.install || m.install.type === 'brew' || !m.repo) throw invalid('a custom plugin installs from a GitHub repo (npm, PyPI or a release binary)');
      store.upsert(m.id, { manifest: m, status: 'not_installed' });
      k.audit.record({ orgId, actor, action: 'plugin.added', entityKind: 'plugin', entityId: m.id, data: { repo: m.repo, install: m.install } });
      emit(orgId, m.id, 'not_installed');
      return service.get(orgId, m.id);
    },
    /** Uninstall an external plugin (and delete a custom one's definition); its skills go with it. */
    async remove(orgId: string, id: string, actor: Actor): Promise<void> {
      const m = manifest(id);
      if (m.kind !== 'external') throw invalid(`${m.name} cannot be removed from Conductor`);
      if (inFlight.has(id)) throw conflict(`${m.name} is being installed`);
      await deps.skills.removePluginSkills(id);
      installer.remove(id);
      if (catalogEntry(id)) store.upsert(id, { status: 'not_installed', installedVersion: null, skillNames: [], diff: null, error: null, installedAt: null });
      else store.delete(id);
      k.audit.record({ orgId, actor, action: 'plugin.removed', entityKind: 'plugin', entityId: id, data: {} });
      emit(orgId, id, 'not_installed');
    },

    /* ── What an agent's run gets ── */
    /** Global skill names the agent's attached plugins add to its capability refs. */
    skillNamesFor(orgId: string, agentId: string): string[] {
      const rows = new Map(store.rows().map((r) => [r.id, r]));
      // Built-in and system plugins reach every agent for their tools; their skills come with an explicit attachment.
      return forAgent(orgId, agentId).filter((p) => p.m.kind === 'external' || p.a.mode === 'agents').flatMap((p) => skillNamesOf(p.m, rows.get(p.m.id) ?? null));
    },
    runEnv(orgId: string, agentId: string): PluginRunEnv {
      const env: PluginRunEnv = { ids: [], binDirs: [], readPaths: [], writePaths: [], env: {} };
      for (const { m } of forAgent(orgId, agentId)) {
        env.ids.push(m.id);
        const current = m.kind === 'external' ? installer.currentDir(m.id) : null;
        if (!current) continue;
        env.binDirs.push(join(current, 'bin'));
        env.readPaths.push(realpathSync(current));
        env.writePaths.push(installer.cacheDir(m.id));
      }
      return env;
    },
    promptEntries(orgId: string, agentId: string): PluginPromptEntry[] {
      return forAgent(orgId, agentId)
        .filter((p) => p.m.kind !== 'builtin')
        .map((p) => ({ id: p.m.id, name: p.m.name, version: p.s.installedVersion, usage: p.m.usage, viaRunTool: !!p.m.runner }));
    },
    toolGate(orgId: string, agentId: string): ToolGate {
      const gate: ToolGate = { deniedServers: new Set(), deniedTools: new Map() };
      const saved = store.accessForOrg(orgId);
      for (const m of manifests()) {
        if (m.kind !== 'builtin' || !m.tools) continue;
        if (attached(accessOf(orgId, m, saved.get(m.id) ?? null), agentId)) continue;
        for (const t of m.tools) {
          if (!t.tools) gate.deniedServers.add(t.server);
          else {
            const set = gate.deniedTools.get(t.server) ?? new Set<string>();
            for (const name of t.tools) set.add(name);
            gate.deniedTools.set(t.server, set);
          }
        }
      }
      return gate;
    },
    /** A runnable plugin attached to this agent: its manifest, the command's absolute path and its PATH. */
    runnable(orgId: string, agentId: string, id: string, command?: string): { m: PluginManifest; exe: string; pathDirs: string[]; cacheDir: string } {
      const p = forAgent(orgId, agentId).find((x) => x.m.id === id);
      if (!p) throw notFound('plugin', id);
      const bins = p.m.bins ?? [];
      const bin = command ?? bins[0];
      if (!bin || !bins.includes(bin)) throw invalid(`${p.m.name} has no command ${command ?? ''}`.trim());
      const own = p.m.kind === 'external' ? installer.currentDir(p.m.id) : null;
      const needs = (p.m.requires ?? []).map((r) => installer.currentDir(r)).filter((d): d is string => !!d).map((d) => join(d, 'bin'));
      const pathDirs = [...(own ? [join(own, 'bin')] : []), ...needs];
      return { m: p.m, exe: own ? join(own, 'bin', bin) : bin, pathDirs, cacheDir: privateCacheDir(p.m.id, installer.cacheDir(p.m.id)) };
    },
    runnableIds(orgId: string, agentId: string): PluginManifest[] {
      return forAgent(orgId, agentId).map((p) => p.m).filter((m) => (m.bins?.length ?? 0) > 0 && !!m.runner);
    },

    /** Detect system plugins now, and check upstream daily. */
    start(): void {
      void service.checkUpdates(null, manifests().filter((m) => m.kind === 'system').map((m) => m.id)).catch(() => undefined);
      if (deps.dailyChecks === false) return;
      const first = setTimeout(() => void service.checkUpdates(null).catch(() => undefined), 2 * 60_000);
      const daily = setInterval(() => void service.checkUpdates(null).catch(() => undefined), DAY_MS);
      first.unref();
      daily.unref();
      timers.push(first, daily);
    },
    async stop(): Promise<void> {
      for (const t of timers) clearTimeout(t);
      await Promise.allSettled([...inFlight.values()]);
    },
  };
  return service;
}
