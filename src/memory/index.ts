import type { Embedder, Kernel, UtilityModel } from '../contracts/kernel.js';
import type { OrgService, WorkService } from '../contracts/org-work.js';
import type { MemoryService, SkillService } from '../contracts/services.js';
import { Consolidator } from './consolidate.js';
import { embedderStatusOf } from './embedder.js';
import { getBackendConfig, setBackendConfig } from './external.js';
import { History } from './history.js';
import { MemoryIndex } from './indexes.js';
import { Recall } from './recall.js';
import { MemoryGraph } from './graph.js';
import { MemoryOutcomes } from './outcomes.js';
import { Reflector } from './reflect.js';
import { Scorecards } from './scorecard.js';
import { MemoryStore } from './store.js';
import { createMemoryToolProvider } from './tools.js';

export interface MemoryOptionalDeps {
  skills?: Pick<SkillService, 'manage' | 'list' | 'read'>;
  /** `updateIssue` lets reflection store the task type it classified on an untyped issue. */
  work?: Pick<WorkService, 'createIssue' | 'getIssue'> & Partial<Pick<WorkService, 'updateIssue'>>;
  org?: Pick<OrgService, 'listAgents' | 'listDepts' | 'leadOf'>;
}

export interface MemoryDeps extends MemoryOptionalDeps {
  utility: UtilityModel;
  embedder: Embedder;
}

/** MemoryService plus late binding for collaborators that are constructed after it. */
export interface BindableMemoryService extends MemoryService {
  bind(deps: MemoryOptionalDeps): void;
  applyReview: NonNullable<MemoryService['applyReview']>;
  curateAfterReview: NonNullable<MemoryService['curateAfterReview']>;
  embedderStatus: NonNullable<MemoryService['embedderStatus']>;
  getExternalBackend: NonNullable<MemoryService['getExternalBackend']>;
  setExternalBackend: NonNullable<MemoryService['setExternalBackend']>;
}

/**
 * Memory & learning context: typed long-term memory with hybrid retrieval,
 * post-run reflection, nightly consolidation, scorecards and the weekly review.
 */
export function createMemoryService(kernel: Kernel, deps: MemoryDeps): BindableMemoryService {
  const optional: MemoryOptionalDeps = { skills: deps.skills, work: deps.work, org: deps.org };
  const index = new MemoryIndex(kernel, deps.embedder);
  const store = new MemoryStore(kernel, index, deps.utility);
  const graph = new MemoryGraph(kernel);
  const outcomes = new MemoryOutcomes(kernel);
  const recall = new Recall(kernel, store, graph, outcomes);
  const history = new History(kernel);
  const reflector = new Reflector(kernel, store, deps.utility, () => optional.skills, () => optional.work, outcomes);
  const consolidator = new Consolidator(kernel, store, recall, deps.utility, () => optional.skills);
  const cards = new Scorecards(kernel, store, deps.utility, () => optional);

  const service: BindableMemoryService = {
    bind(next) {
      if (next.skills) optional.skills = next.skills;
      if (next.work) optional.work = next.work;
      if (next.org) optional.org = next.org;
    },
    write: (orgId, input, actor) => store.write(orgId, input, actor),
    search: (orgId, query) => store.search(orgId, query),
    recall: (orgId, agentId, task, opts) => recall.recall(orgId, agentId, task, opts),
    forget: (orgId, memoryId, actor) => store.forget(orgId, memoryId, actor),
    update: (orgId, memoryId, patch, actor) => store.update(orgId, memoryId, patch, actor),
    get: (orgId, memoryId) => store.get(orgId, memoryId),
    list: (orgId, filter) => store.list(orgId, filter),
    getProfileDoc: (orgId, agentId) => recall.getProfileDoc(orgId, agentId),
    setProfileDoc: (orgId, agentId, content, actor) => recall.setProfileDoc(orgId, agentId, content, actor),
    getOwnerModel: (orgId) => recall.getOwnerModel(orgId),
    setOwnerModel: (orgId, content, actor) => recall.setOwnerModel(orgId, content, actor),
    searchSessions: (orgId, agentId, text, limit) => recall.searchSessions(orgId, agentId, text, limit),
    readSession: (orgId, agentId, runId, opts) => history.read(orgId, agentId, runId, opts),
    sessionTimeline: (orgId, agentId, limit) => history.timeline(orgId, agentId, limit),
    reflect: (orgId, runId, opts) => reflector.reflect(orgId, runId, opts),
    curateAfterReview: (orgId, runId) => reflector.curateAfterReview(orgId, runId),
    consolidate: (orgId, agentId) => consolidator.consolidate(orgId, agentId),
    scorecard: (orgId, agentId, opts) => cards.scorecard(orgId, agentId, opts),
    snapshotScorecards: (orgId) => cards.snapshotScorecards(orgId),
    weeklyReview: (orgId) => cards.weeklyReview(orgId),
    toolProvider: () => provider,
    applyReview: (orgId, issueId) => reflector.applyReview(orgId, issueId),
    embedderStatus: () => embedderStatusOf(deps.embedder),
    getExternalBackend: async (orgId) => getBackendConfig(kernel, store.org(orgId).id),
    setExternalBackend: async (orgId, config, actor) => setBackendConfig(kernel, store.org(orgId).id, config, actor),
  };
  const provider = createMemoryToolProvider(service, store, graph, outcomes);
  return service;
}

export {
  createUtilityModel, UTILITY_BACKEND_SETTING, UTILITY_LOCAL_SETTING, DEFAULT_LOCAL_DAILY_CALLS, type UtilityModelDeps, type LocalCliOptions,
} from './utility-model.js';
export { heuristicTaskType, normalizeTaskType, sameTaskType } from './tasktype.js';
export { createEmbedder, embedderStatusOf, LocalHashEmbedder, OpenAIEmbedder, cosine } from './embedder.js';
export { ensureMemoryIndexes } from './indexes.js';
export { createExternalBackend, backendSettingKey, backendConfigSchema, type ExternalMemoryBackend, type ExternalHit, type BackendConfig } from './external.js';
export { scoreMemory, recencyDecay, PROFILE_TOKEN_BUDGET, confidenceTier, FIRM_CONFIDENCE, RECALL_MIN_CONFIDENCE, type ConfidenceTier } from './ranking.js';
export { MemoryOutcomes, outcomeOf, OUTCOME_DELTA } from './outcomes.js';
