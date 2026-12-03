import type { FastifyInstance, FastifyRequest } from 'fastify';
import { and, eq, inArray } from 'drizzle-orm';
import type { Services } from '../../daemon/container.js';
import { OWNER } from '../../contracts/types.js';
import { issues, jobs } from '../../db/schema/index.js';
import { ConductorError } from '../../shared/errors.js';
import { SYSTEM_SCHEDULE } from '../../runtime/system-jobs.js';
import { nextCronRun, routineInput, routinePatch, type RoutineService } from '../../work/routines.js';
import { parseWait } from '../../work/waits.js';
import { body, orgOf, param } from '../http.js';
import type { Ok, RunRoutineResponse, ScheduleOverview } from '../types.js';

/** Routines (recurring) and one-off scheduled runs, plus the combined view of everything that runs on its own. */
export function routineRoutes(app: FastifyInstance, s: Services): void {
  const svc = (): RoutineService => {
    if (!s.routines) throw new ConductorError('unavailable', 'routines are not available in this daemon');
    return s.routines;
  };
  const oid = (req: FastifyRequest): string => orgOf(s, req).id;

  /** When the queued job for `key` will run, falling back to the cron's next time. */
  const pendingRunAt = (keys: string[]): Map<string, number> => {
    if (keys.length === 0) return new Map();
    const rows = s.kernel.db.select({ key: jobs.dedupeKey, runAt: jobs.runAt }).from(jobs)
      .where(and(eq(jobs.status, 'pending'), inArray(jobs.dedupeKey, keys))).all();
    return new Map(rows.flatMap((r) => (r.key ? [[r.key, r.runAt] as const] : [])));
  };

  app.get('/orgs/:orgId/schedule', async (req): Promise<ScheduleOverview> => {
    const orgId = oid(req);
    const now = s.kernel.clock.now();
    const agents = s.org.listAgents(orgId).filter((a) => a.status !== 'terminated' && !!a.heartbeatCron);
    const queued = pendingRunAt([...agents.map((a) => `hb:${a.id}`), ...SYSTEM_SCHEDULE.map((j) => `sys:${j.key}`)]);
    const scheduled = s.kernel.db.select().from(issues).where(and(eq(issues.orgId, orgId), eq(issues.status, 'scheduled'))).all();
    const waitingIssues: ScheduleOverview['waitingIssues'] = [];
    for (const i of scheduled) {
      const w = parseWait(i.blockedReason);
      if (w.kind === 'until') waitingIssues.push({ issueId: i.id, number: i.number, title: i.title, assigneeAgentId: i.assigneeAgentId, until: w.until, note: w.note });
    }
    waitingIssues.sort((a, b) => a.until - b.until);
    return {
      routines: svc().list(orgId),
      heartbeats: agents.map((a) => ({
        agentId: a.id, cron: a.heartbeatCron!, status: a.status,
        nextRunAt: a.status === 'active' ? (queued.get(`hb:${a.id}`) ?? nextCronRun(a.heartbeatCron!, now)) : null,
      })),
      system: SYSTEM_SCHEDULE.map((j) => ({ ...j, nextRunAt: queued.get(`sys:${j.key}`) ?? null })),
      waitingIssues,
    };
  });

  app.get('/orgs/:orgId/routines', async (req) => svc().list(oid(req)));
  app.post('/orgs/:orgId/routines', async (req) => svc().create(oid(req), body(req, routineInput), OWNER));
  app.get('/orgs/:orgId/routines/:routineId', async (req) => svc().get(oid(req), param(req, 'routineId')));
  app.patch('/orgs/:orgId/routines/:routineId', async (req) => svc().update(oid(req), param(req, 'routineId'), body(req, routinePatch), OWNER));
  app.delete('/orgs/:orgId/routines/:routineId', async (req): Promise<Ok> => {
    svc().remove(oid(req), param(req, 'routineId'), OWNER);
    return { ok: true };
  });
  /** Run it now. A one-off is used up by this (it is removed); a recurring routine keeps its schedule. */
  app.post('/orgs/:orgId/routines/:routineId/run', async (req): Promise<RunRoutineResponse> => {
    const orgId = oid(req);
    const r = svc().get(orgId, param(req, 'routineId'));
    const res = await s.runtime.runNow(orgId, r.agentId, {
      issueId: r.issueId, trigger: 'schedule',
      prompt: `The owner ran "${r.title}" now. Do this:\n${r.prompt.trim() || r.title}`,
    });
    const removed = r.kind === 'once' && !(res.skipped && !res.skipped.temporary);
    if (removed) svc().remove(orgId, r.id, OWNER);
    return { jobId: res.jobId, ...(res.skipped ? { skipped: res.skipped } : {}), removed };
  });
}
