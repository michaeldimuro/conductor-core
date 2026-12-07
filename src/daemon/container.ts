import type { KernelHandle } from '../kernel/index.js';
import type { AdapterRegistry, AdapterRescanResult } from '../contracts/adapter.js';
import type { OrgService, WorkService } from '../contracts/org-work.js';
import type { BrowserService, ConnectorGateway, Governance, MemoryService, SkillService } from '../contracts/services.js';
import type { Embedder, UtilityModel } from '../contracts/kernel.js';
import type { ModelCatalogService, ProviderAuthService } from '../contracts/providers.js';
import type { Runtime } from '../runtime/index.js';
import type { RoutineService } from '../work/routines.js';
import type { TrackerService } from '../work/trackers.js';
import type { WorkspaceAppService } from '../work/apps.js';
import type { NotificationService } from '../work/notifications.js';
import type { MeetingService, VoiceService } from '../voice/index.js';
import type { PluginService } from '../plugins/index.js';

/**
 * The composed daemon: every bounded context behind its contract interface.
 * Interfaces (API, CLI-in-process, gateways, webhooks) depend on this, never
 * on concrete context modules.
 */
export interface Services {
  kernel: KernelHandle;
  org: OrgService;
  work: WorkService;
  /** Recurring routines and one-off scheduled runs. */
  routines?: RoutineService;
  /** Org-defined trackers (the dashboard's own pages: deals, prospects, pickups…). */
  trackers?: TrackerService;
  /** Workspace apps: micro apps the org's agents build into the dashboard. */
  apps?: WorkspaceAppService;
  /** The dashboard's notification feed (apps push into it). */
  notices?: NotificationService;
  governance: Governance;
  skills: SkillService;
  memory: MemoryService;
  connectors: ConnectorGateway;
  browser: BrowserService;
  runtime: Runtime;
  registry: AdapterRegistry;
  /**
   * Re-scan the adapter plugin directory now and report what changed
   * (`conductor adapter rescan` / after `conductor adapter install`).
   */
  rescanAdapters?(): Promise<AdapterRescanResult>;
  utility: UtilityModel;
  embedder: Embedder;
  /** Claude Code / Codex CLI logins and stored long-lived credentials. */
  providerAuth?: ProviderAuthService;
  /** Models each adapter can run (model dropdowns). */
  models?: ModelCatalogService;
  /** Speech in and out (ElevenLabs), for voice chat with agents. */
  voice?: VoiceService;
  /** Live voice meetings between the owner and agents. */
  meetings?: MeetingService;
  /** Outside tools (HyperFrames, Whisper, yt-dlp…) installed from upstream and attached per agent. */
  plugins?: PluginService;
  /** Base URL of the local API, e.g. http://127.0.0.1:7420 */
  baseUrl(): string;
  /** Public base URL for links sent to humans (tunnel hostname when configured). */
  publicUrl(): string;
  version: string;
}

export interface DaemonConfig {
  host: string;
  port: number;
  /** Tunnel-reachable origin for share links (Tailscale / Cloudflare Tunnel). */
  publicUrl: string | null;
}

export const DEFAULT_PORT = 7420;
export const VERSION = '0.1.0';
