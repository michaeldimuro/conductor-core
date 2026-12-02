import { z } from 'zod';
import type { MemoryService } from '../contracts/services.js';
import { jsonResult, type BuiltinToolProvider, type ToolCallContext, type ToolDef, type ToolResult } from '../contracts/tools.js';
import { AUTONOMY, type Actor } from '../contracts/types.js';
import { MEMORY_KINDS } from '../db/schema/index.js';
import { forbidden, invalid } from '../shared/errors.js';
import type { MemoryStore } from './store.js';
import { edgeLine, type MemoryGraph } from './graph.js';
import type { MemoryOutcomes } from './outcomes.js';

const WRITABLE_KINDS = ['procedural', 'semantic', 'episodic', 'lesson', 'profile', 'owner_model'] as const;

const searchArgs = z.object({
  query: z.string().trim().min(1).max(4000),
  kinds: z.array(z.enum(MEMORY_KINDS)).max(6).optional(),
  entity: z.string().max(200).optional(),
  task_type: z.string().max(120).optional(),
  limit: z.number().int().min(1).max(25).optional(),
}).strict();

const writeArgs = z.object({
  content: z.string().trim().min(1).max(4000),
  kind: z.enum(WRITABLE_KINDS),
  scope: z.enum(['agent', 'dept', 'org']).optional(),
  entity: z.string().max(200).optional(),
  task_type: z.string().max(120).optional(),
  importance: z.number().min(0).max(1).optional(),
  confidence: z.number().min(0).max(1).optional(),
}).strict();

const forgetArgs = z.object({ memory_id: z.string().min(1) }).strict();
const sessionArgs = z.object({ query: z.string().trim().min(1).max(2000).optional(), limit: z.number().int().min(1).max(25).optional() }).strict();
const readArgs = z.object({ run_id: z.string().min(1).max(200), offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(200).optional() }).strict();

const unitSchema = (description: string) => ({ type: 'number', minimum: 0, maximum: 1, description });

const graphArgs = z.object({ entity: z.string().trim().min(1).max(200), depth: z.number().int().min(1).max(2).optional(), history: z.boolean().optional() }).strict();

const GRAPH_TOOLS: ToolDef[] = [
  {
    name: 'memory_link',
    description:
      'Record a relation between two entities in the organization\'s knowledge graph: "Jane Doe" —sells→ "2015 Honda Civic", "Acme Corp" —decision maker→ "Raj Patel", "2015 Honda Civic" —asking price→ "$8,500". ' +
      'Restating a relation reinforces it. For a single-valued relation (a price, a status, an employer) set `replaces: true` so the new value supersedes the old. Shared with the whole organization.',
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        subject: { type: 'string', minLength: 1, maxLength: 200 },
        relation: { type: 'string', minLength: 1, maxLength: 80, description: 'A short verb phrase.' },
        object: { type: 'string', minLength: 1, maxLength: 200 },
        note: { type: 'string', maxLength: 1000, description: 'Why you believe it (a quote, a source).' },
        confidence: unitSchema('How sure you are (default 0.7).'),
        replaces: { type: 'boolean', description: 'Single-valued relation: supersede earlier objects for this subject and relation.' },
      },
      required: ['subject', 'relation', 'object'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_graph',
    description: 'Everything the knowledge graph knows around an entity (one or two hops): who and what it is connected to, and how. Use before contacting someone or valuing something.',
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        entity: { type: 'string', minLength: 1, maxLength: 200 },
        depth: { type: 'integer', minimum: 1, maximum: 2, default: 1 },
        history: { type: 'boolean', description: 'Include superseded relations (old prices, past statuses).' },
      },
      required: ['entity'],
      additionalProperties: false,
    },
  },
];

const TOOLS: ToolDef[] = [
  {
    name: 'memory_search',
    description:
      'Search long-term memory visible to you (your own, your department\'s and the organization\'s) with hybrid keyword + semantic ranking. ' +
      'Use before starting work to recall procedures, facts about an entity, past runs and lessons.',
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 4000, description: 'What you want to recall, in natural language.' },
        kinds: { type: 'array', maxItems: 6, items: { type: 'string', enum: [...MEMORY_KINDS] }, description: 'Restrict to these memory kinds.' },
        entity: { type: 'string', maxLength: 200, description: 'Only facts about this entity (customer, vendor, system, repo).' },
        task_type: { type: 'string', maxLength: 120, description: 'Only memories recorded for this task type.' },
        limit: { type: 'integer', minimum: 1, maximum: 25, default: 8 },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_write',
    description:
      'Save something worth remembering for future runs. Kinds: procedural (small how-to), semantic (fact about an entity — set `entity`), ' +
      'lesson (mistake/correction — set `task_type`), episodic (what happened), profile (a standing rule for yourself), owner_model (owner preference; org scope). ' +
      'Your memory is yours: every write is live at once and nobody approves it. Set confidence to how sure you are; it weighs recall, it is not a gate. ' +
      'Writes go to your own scope by default. Sharing with your department or organization needs autonomy; below that the memory is kept as your own. ' +
      'Never store secrets or credentials.',
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', minLength: 1, maxLength: 4000, description: 'The memory, as one self-contained statement.' },
        kind: { type: 'string', enum: [...WRITABLE_KINDS] },
        scope: { type: 'string', enum: ['agent', 'dept', 'org'], default: 'agent', description: 'Who should see it: you, your department, or the whole organization.' },
        entity: { type: 'string', maxLength: 200, description: 'Entity the fact is about (semantic memories).' },
        task_type: { type: 'string', maxLength: 120, description: 'Task type this applies to (procedural / lesson).' },
        importance: unitSchema('How much this matters for doing the job right (default 0.5).'),
        confidence: unitSchema('How sure you are (default 0.7). Less certain memories rank lower in recall.'),
      },
      required: ['content', 'kind'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_forget',
    description: 'Retire one of YOUR OWN memories (agent scope) that proved wrong or obsolete, so it stops being recalled. The record of the runs it came from stays readable with session_read. Department and organization memories can only be removed by the owner.',
    risk: 'write',
    inputSchema: {
      type: 'object',
      properties: { memory_id: { type: 'string', minLength: 1, description: 'Id of the memory (from memory_search).' } },
      required: ['memory_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_search',
    description:
      'Find your past runs: full-text search over their summaries, or (without a query) your most recent runs. ' +
      'Use to find how a similar task went before, then open the one you need with session_read.',
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 2000, description: 'Keywords to look for in past run summaries. Omit for your latest runs.' },
        limit: { type: 'integer', minimum: 1, maximum: 25, default: 5 },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: 'session_read',
    description:
      'Re-read one of your own past runs in full: what you were asked, every step and tool result, and how it ended. ' +
      'Your long-term reference memory — use it to zoom in on a past scenario (a run id from session_search, or a memory\'s source_run_id). Long runs come in pages: pass next_offset back as offset.',
    risk: 'read',
    inputSchema: {
      type: 'object',
      properties: {
        run_id: { type: 'string', minLength: 1, maxLength: 200, description: 'The past run to open.' },
        offset: { type: 'integer', minimum: 0, default: 0, description: 'Step to start from.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 60, description: 'Steps per page.' },
      },
      required: ['run_id'],
      additionalProperties: false,
    },
  },
];

function parse<T>(schema: z.ZodType<T>, args: unknown): T {
  const r = schema.safeParse(args);
  if (!r.success) throw invalid(`invalid arguments: ${r.error.issues.map((i) => `${i.path.join('.') || 'input'} ${i.message}`).join('; ')}`);
  return r.data;
}

/** The builtin `conductor-memory` tool server. Identity always comes from ctx, never from args. */
export function createMemoryToolProvider(
  service: Pick<MemoryService, 'search' | 'searchSessions' | 'readSession' | 'sessionTimeline' | 'get' | 'forget'>,
  store: MemoryStore,
  graph?: MemoryGraph,
  outcomes?: MemoryOutcomes,
): BuiltinToolProvider {
  const call = async (ctx: ToolCallContext, tool: string, args: Record<string, unknown>): Promise<ToolResult> => {
    const actor: Actor = { kind: 'agent', id: ctx.agentId, runId: ctx.runId };
    switch (tool) {
      case 'memory_search': {
        const a = parse(searchArgs, args);
        const hits = await service.search(ctx.orgId, { agentId: ctx.agentId, text: a.query, kinds: a.kinds, entity: a.entity, taskType: a.task_type, limit: a.limit ?? 8 });
        // What the agent looked up shaped its run: the run's outcome confirms or weakens it too.
        outcomes?.record(ctx.orgId, ctx.runId, hits.map((h) => h.memory.id), 'search');
        return jsonResult(
          hits.map((h) => ({
            id: h.memory.id, kind: h.memory.kind, scope: h.memory.scope, content: h.memory.content, entity: h.memory.entity, task_type: h.memory.taskType,
            confidence: h.memory.confidence, source_run_id: h.memory.sourceRunId, score: Number(h.score.toFixed(4)),
          })),
        );
      }
      case 'memory_write': {
        const a = parse(writeArgs, args);
        const wanted = a.scope ?? (a.kind === 'owner_model' ? 'org' : 'agent');
        if (a.kind === 'owner_model' && wanted !== 'org') throw invalid('owner_model memories are organization-scoped');
        if (a.kind === 'profile' && wanted !== 'agent') throw invalid('profile memories are agent-scoped');
        // Sharing beyond yourself needs autonomy ≥ 2. Below that the agent still remembers it — as its own
        // memory (an owner preference becomes its own belief about the owner), so nothing waits on anyone.
        const shared = wanted === 'agent' || ctx.autonomyLevel >= AUTONOMY.AUTONOMOUS;
        const scope = shared ? wanted : 'agent';
        const kind = !shared && a.kind === 'owner_model' ? 'semantic' : a.kind;
        const entity = !shared && a.kind === 'owner_model' ? (a.entity ?? 'owner') : a.entity;
        const scopeId = scope === 'agent' ? ctx.agentId : scope === 'dept' ? ctx.deptId : ctx.orgId;
        const m = await store.write(
          ctx.orgId,
          { scope, scopeId, kind, content: a.content, entity, taskType: a.task_type, importance: a.importance, confidence: a.confidence, sourceRunId: ctx.runId },
          actor,
        );
        return jsonResult({
          id: m.id,
          status: m.status,
          scope: m.scope,
          note: shared ? 'Saved.' : `Saved to your own memory (sharing with the ${wanted === 'dept' ? 'department' : 'organization'} needs more autonomy).`,
        });
      }
      case 'memory_forget': {
        const a = parse(forgetArgs, args);
        const m = service.get(ctx.orgId, a.memory_id);
        if (m.scope !== 'agent' || m.scopeId !== ctx.agentId) throw forbidden('you can only forget memories in your own scope');
        service.forget(ctx.orgId, m.id, actor);
        return jsonResult({ id: m.id, status: 'forgotten' });
      }
      case 'session_search': {
        const a = parse(sessionArgs, args);
        return jsonResult(a.query ? service.searchSessions(ctx.orgId, ctx.agentId, a.query, a.limit ?? 5) : service.sessionTimeline(ctx.orgId, ctx.agentId, a.limit ?? 5));
      }
      case 'session_read': {
        const a = parse(readArgs, args);
        return jsonResult(service.readSession(ctx.orgId, ctx.agentId, a.run_id, { offset: a.offset, limit: a.limit }));
      }
      case 'memory_link': {
        if (!graph) throw invalid('the memory graph is not available');
        const e = graph.link(ctx.orgId, args, actor, ctx.runId);
        return jsonResult({ id: e.id, relation: edgeLine(e), mentions: e.mentions, confidence: Number(e.confidence.toFixed(2)) });
      }
      case 'memory_graph': {
        if (!graph) throw invalid('the memory graph is not available');
        const a = parse(graphArgs, args);
        const edges = graph.neighbors(ctx.orgId, a.entity, { depth: a.depth, includeSuperseded: a.history });
        return jsonResult({ entity: a.entity, count: edges.length, relations: edges.map((e) => ({ id: e.id, line: edgeLine(e), status: e.status, confidence: Number(e.confidence.toFixed(2)), mentions: e.mentions, updatedAt: new Date(e.updatedAt).toISOString() })) });
      }
      default:
        throw invalid(`unknown tool: ${tool}`);
    }
  };

  return {
    id: 'conductor-memory',
    description: 'Long-term memory: search, write and retire typed memories; find and re-read past runs in full.',
    tools: () => (graph ? [...TOOLS, ...GRAPH_TOOLS] : TOOLS),
    call: (ctx, tool, args) => call(ctx, tool, args ?? {}),
  };
}
