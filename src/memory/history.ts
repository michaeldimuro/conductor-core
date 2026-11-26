import { and, asc, desc, eq } from 'drizzle-orm';
import type { Kernel } from '../contracts/kernel.js';
import type { SessionTranscript } from '../contracts/services.js';
import { issues, runEvents, runs, sessionSummaries } from '../db/schema/index.js';
import { invalid, notFound } from '../shared/errors.js';
import { redact } from '../shared/util.js';

/**
 * An agent's long-term reference memory: the full record of every run it did. Typed memories and
 * MEMORY.md are the distilled view; this is the raw past it can zoom back into — what it was asked,
 * every step it took, every tool result, and how it ended. Run events are never pruned.
 */

const MAX_STEP_CHARS = 4_000;
const DEFAULT_STEPS = 60;
const MAX_STEPS = 200;

const clip = (s: string, max: number): string => (s.length <= max ? s : `${s.slice(0, max)}… [${s.length - max} more chars]`);

function asText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/** One readable line per meaningful event (thinking, usage and status noise is skipped). */
function renderEvent(type: string, payload: Record<string, unknown>): string | null {
  switch (type) {
    case 'text':
      return typeof payload.text === 'string' && payload.text.trim() ? `[assistant] ${payload.text.trim()}` : null;
    case 'tool_call':
      return `[tool_call] ${asText(payload.name)}: ${asText(payload.input)}`;
    case 'tool_result':
      return `[tool_result ${payload.isError ? 'error' : 'ok'}] ${asText(payload.name)}: ${asText(payload.output)}`;
    case 'error':
      return `[error] ${asText(payload.message)}`;
    default:
      return null;
  }
}

export class History {
  constructor(private readonly kernel: Kernel) {}

  /**
   * A page of one of the agent's own past runs. `offset` counts readable steps, so an agent can
   * read a long run in pages (`nextOffset`) or jump to the part it remembers.
   */
  read(orgId: string, agentId: string, runId: string, opts: { offset?: number; limit?: number } = {}): SessionTranscript {
    const { db } = this.kernel;
    const run = db.select().from(runs).where(and(eq(runs.orgId, orgId), eq(runs.id, runId))).get();
    // Another agent's run is not this agent's memory: answer as if it did not exist.
    if (!run || run.agentId !== agentId) throw notFound('run', runId);
    const offset = opts.offset ?? 0;
    const limit = opts.limit ?? DEFAULT_STEPS;
    if (!Number.isInteger(offset) || offset < 0) throw invalid('offset must be a non-negative integer');
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_STEPS) throw invalid(`limit must be 1–${MAX_STEPS}`);

    const issue = run.issueId ? db.select({ title: issues.title, number: issues.number, body: issues.body }).from(issues).where(and(eq(issues.orgId, orgId), eq(issues.id, run.issueId))).get() : undefined;
    const summary = db.select({ summary: sessionSummaries.summary }).from(sessionSummaries).where(eq(sessionSummaries.runId, runId)).get()?.summary ?? null;
    const lines: string[] = [];
    for (const e of db.select().from(runEvents).where(and(eq(runEvents.orgId, orgId), eq(runEvents.runId, runId))).orderBy(asc(runEvents.seq)).all()) {
      const payload = e.payload !== null && typeof e.payload === 'object' ? (e.payload as Record<string, unknown>) : {};
      const line = renderEvent(e.type, payload);
      if (line) lines.push(redact(clip(line, MAX_STEP_CHARS)));
    }
    const page = lines.slice(offset, offset + limit).map((text, i) => ({ step: offset + i, text }));
    const next = offset + page.length;
    return {
      runId: run.id,
      issueId: run.issueId,
      task: issue ? `#${issue.number} ${issue.title}` : null,
      request: issue?.body ? redact(clip(issue.body, MAX_STEP_CHARS)) : null,
      startedAt: run.startedAt ?? run.createdAt,
      endedAt: run.endedAt ?? null,
      status: run.status,
      outcome: run.outcome ?? null,
      summary,
      totalSteps: lines.length,
      steps: page,
      nextOffset: next < lines.length ? next : null,
    };
  }

  /** The agent's most recent runs, newest first — a timeline to pick a past scenario from. */
  timeline(orgId: string, agentId: string, limit = 20): Array<{ runId: string; issueId: string | null; summary: string | null; createdAt: number; status: string; outcome: string | null }> {
    const n = Math.min(Math.max(Math.trunc(limit) || 20, 1), 100);
    return this.kernel.db
      .select({ runId: runs.id, issueId: runs.issueId, summary: sessionSummaries.summary, createdAt: runs.createdAt, status: runs.status, outcome: runs.outcome })
      .from(runs)
      .leftJoin(sessionSummaries, eq(sessionSummaries.runId, runs.id))
      .where(and(eq(runs.orgId, orgId), eq(runs.agentId, agentId)))
      .orderBy(desc(runs.createdAt))
      .limit(n)
      .all();
  }
}
