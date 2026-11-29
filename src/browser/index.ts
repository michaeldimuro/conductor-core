import type { Kernel } from '../contracts/kernel.js';
import type { OrgService } from '../contracts/org-work.js';
import type { RevisionedConfig } from '../contracts/revisions.js';
import type { ApprovalService, BrowserService, RunControl } from '../contracts/services.js';
import type { BuiltinToolProvider } from '../contracts/tools.js';
import { invalid } from '../shared/errors.js';
import { withTimeout } from '../shared/util.js';
import { BrowserEngine } from './engine.js';
import type { OnePasswordOptions } from './onepassword.js';
import { profileProcesses, type ProfileProcesses } from './processes.js';
import { ProfileStore, type CreateProfileInput, type UpdateProfileInput } from './profiles.js';
import { BROWSER_PROFILE_KIND } from './revisions.js';
import { ActionGate } from './sensitive.js';
import { TakeoverManager } from './takeover.js';
import { createToolProvider } from './tools.js';
import { liveBrowsers, watchRun } from './live.js';

export interface BrowserServiceDeps {
  approvals: ApprovalService;
  runControl: RunControl;
  org: Pick<OrgService, 'getAgent' | 'getOrg' | 'getDept'>;
  /** Base URL the owner reaches the daemon on (tunnel address); share links are `<base>/takeover/<token>`. */
  shareBaseUrl: () => string;
  /** Headless by default; takeover works headless via CDP screencast. */
  headless?: boolean;
  /** 1Password CLI used for `op://` secret references (default: `op` on PATH, or `$CONDUCTOR_OP_BIN`). */
  onePassword?: OnePasswordOptions;
  /** Ceiling on each browser teardown step before it is forced (default 10s). */
  closeStepTimeoutMs?: number;
  /** Ceiling on one browser tool call before its tab is recovered (default 120s; evaluate 90s). */
  toolTimeoutMs?: number;
  /** Stray-process finder/killer (tests substitute it). */
  processes?: ProfileProcesses;
}

/**
 * Browser Service: persistent per-agent (or department-shared) Chromium
 * profiles leased to one run at a time, the `conductor-browser` tool server,
 * and human takeover over one-time signed share links.
 */
export function createBrowserService(kernel: Kernel, deps: BrowserServiceDeps): BrowserService & RevisionedConfig {
  const profiles = new ProfileStore(kernel, deps.org);
  const processes = deps.processes ?? profileProcesses;
  const engine = new BrowserEngine(kernel, profiles, {
    headless: deps.headless ?? true,
    // A lease held by a run that already ended is taken over on the next launch instead of blocking it.
    isRunAlive: (runId) => deps.runControl.isAlive(runId),
    ...(deps.closeStepTimeoutMs ? { closeStepTimeoutMs: deps.closeStepTimeoutMs } : {}),
    processes,
  });
  const takeover = new TakeoverManager(kernel, engine, { runControl: deps.runControl, org: deps.org, shareBaseUrl: deps.shareBaseUrl });
  const provider: BuiltinToolProvider = createToolProvider(
    {
      kernel, engine, gate: new ActionGate(kernel, deps.approvals), org: deps.org, onePassword: deps.onePassword,
      ...(deps.toolTimeoutMs ? { toolTimeoutMs: deps.toolTimeoutMs } : {}),
    },
    takeover,
  );

  const endRun = async (runId: string): Promise<void> => {
    // Bounded like every teardown step: a takeover that will not finish must not keep the browser (and its lease) alive.
    await withTimeout(takeover.cancelForRun(runId), 10_000, 'cancelling the takeover')
      .catch((e) => kernel.log.warn({ err: String(e), runId }, 'takeover did not cancel cleanly'));
    await engine.close(runId);
  };

  return {
    ensureProfile: (orgId, agentId) => profiles.ensure(orgId, agentId),
    createProfile: (orgId, input, actor) => profiles.create(orgId, input as CreateProfileInput, actor),
    updateProfile: (orgId, profileId, patch, actor) => profiles.update(orgId, profileId, patch as UpdateProfileInput, actor),
    listProfiles: (orgId) => profiles.list(orgId),
    profileSettings: (orgId, profileId) => profiles.settings(profiles.get(orgId, profileId)),
    toolProvider: () => provider,

    revisionKinds: [BROWSER_PROFILE_KIND],
    async rollbackRevision(orgId, entityKind, entityId, revision, actor) {
      if (entityKind !== BROWSER_PROFILE_KIND) throw invalid(`unsupported entity kind "${entityKind}" (expected ${BROWSER_PROFILE_KIND})`);
      profiles.rollback(orgId, entityId, revision, actor);
    },

    listSessions: (orgId, filter) => takeover.list(orgId, filter),
    createTakeover: (input) => takeover.create(input),
    reissueShare: (orgId, sessionId, actor) => takeover.reissue(orgId, sessionId, actor),
    claimShare: (token, viewerId) => takeover.claim(token, viewerId),
    attachViewer: (sessionId, viewerId, io) => takeover.attach(sessionId, viewerId, io),
    handBack: (sessionId, viewerId) => takeover.handBack(sessionId, viewerId),
    liveBrowsers: (orgId) => liveBrowsers(engine, orgId).map((b) => ({ ...b, takeover: takeover.lockReason(b.runId) })),
    watch: (orgId, runId, io) => watchRun(engine, kernel.log, orgId, runId, io.sendFrame),
    ownerTakeover: (orgId, runId, actor) => takeover.ownerTakeover(orgId, runId, actor),

    endRun,
    recoverLeases(liveRunIds) {
      const live = new Set(liveRunIds);
      // Contexts this process still holds for runs that are gone: close them (which also releases their lease).
      for (const runId of engine.liveRunIds()) {
        if (!live.has(runId)) void endRun(runId).catch((e) => kernel.log.warn({ err: String(e), runId }, 'could not close browser of dead run'));
      }
      const freed = profiles.recoverLeases(liveRunIds);
      // A browser left running by a freed lease would hold its profile folder: stop it now rather than at the next launch.
      for (const { runId, profile } of freed) {
        let dir: string;
        try {
          if (profiles.engine(profile).kind === 'cdp') continue; // the owner's own Chrome: never killed
          dir = profiles.dir(profile);
        } catch {
          continue;
        }
        void processes.kill(dir).then((pids) => {
          if (pids.length > 0) kernel.log.warn({ runId, profileId: profile.id, pids }, 'killed a browser left running by an ended run');
        }).catch(() => {});
      }
      takeover.cancelOrphans(liveRunIds);
    },
    async shutdown() {
      await takeover.cancelAll();
      await engine.closeAll();
    },
  };
}

export type { EngineConfig } from './profiles.js';
