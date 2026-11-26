import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Services } from '../../daemon/container.js';
import { OWNER } from '../../contracts/types.js';
import { ConductorError } from '../../shared/errors.js';
import { eventInput, recordInput, trackerInput, trackerPatch } from '../../work/tracker-schemas.js';
import type { TrackerService } from '../../work/trackers.js';
import { body, orgOf, param, query } from '../http.js';
import type { Ok, TrackerDetail, TrackerListItem, TrackerRecordDetail, UpsertTrackerRecordResponse } from '../types.js';

const listQ = z.strictObject({ archived: z.enum(['true', 'false']).optional() });
const recordsQ = z.strictObject({
  stage: z.string().max(60).optional(),
  q: z.string().max(500).optional(),
  open: z.enum(['true', 'false']).optional(),
  limit: z.coerce.number().int().min(1).max(2000).optional(),
});

/** Trackers: the organization's own dashboard pages, defined by its agents (or the owner). */
export function trackerRoutes(app: FastifyInstance, s: Services): void {
  const svc = (): TrackerService => {
    if (!s.trackers) throw new ConductorError('unavailable', 'trackers are not available in this daemon');
    return s.trackers;
  };
  const oid = (req: FastifyRequest): string => orgOf(s, req).id;

  app.get('/orgs/:orgId/trackers', async (req): Promise<TrackerListItem[]> => {
    const { archived } = query(req, listQ);
    const t = svc();
    return t.list(oid(req), { includeArchived: archived === 'true' }).map((tr) => ({ tracker: tr, summary: t.summary(tr) }));
  });
  app.post('/orgs/:orgId/trackers', async (req) => svc().create(oid(req), body(req, trackerInput), OWNER));
  app.get('/orgs/:orgId/trackers/:tracker', async (req): Promise<TrackerDetail> => {
    const t = svc();
    const tr = t.get(oid(req), param(req, 'tracker'));
    return { tracker: tr, summary: t.summary(tr) };
  });
  app.patch('/orgs/:orgId/trackers/:tracker', async (req) => svc().update(oid(req), param(req, 'tracker'), body(req, trackerPatch), OWNER));

  app.get('/orgs/:orgId/trackers/:tracker/records', async (req) => {
    const { stage, q, open, limit } = query(req, recordsQ);
    return svc().records(oid(req), param(req, 'tracker'), {
      ...(stage ? { stage: stage.split(',') } : {}), ...(q ? { query: q } : {}), ...(open === 'true' ? { open: true } : {}), ...(limit ? { limit } : {}),
    });
  });
  app.post('/orgs/:orgId/trackers/:tracker/records', async (req): Promise<UpsertTrackerRecordResponse> =>
    svc().upsertRecord(oid(req), param(req, 'tracker'), body(req, recordInput), OWNER));

  app.get('/orgs/:orgId/tracker-records/:recordId', async (req): Promise<TrackerRecordDetail> => {
    const orgId = oid(req);
    const record = svc().record(orgId, param(req, 'recordId'));
    return { record, events: svc().events(orgId, record.id) };
  });
  app.patch('/orgs/:orgId/tracker-records/:recordId', async (req): Promise<UpsertTrackerRecordResponse> => {
    const orgId = oid(req);
    const record = svc().record(orgId, param(req, 'recordId'));
    const patch = body(req, recordInput.omit({ id: true }));
    return svc().upsertRecord(orgId, record.trackerId, { ...patch, id: record.id }, OWNER);
  });
  app.delete('/orgs/:orgId/tracker-records/:recordId', async (req): Promise<Ok> => {
    svc().removeRecord(oid(req), param(req, 'recordId'), OWNER);
    return { ok: true };
  });
  app.post('/orgs/:orgId/tracker-records/:recordId/events', async (req) =>
    svc().addEvent(oid(req), param(req, 'recordId'), body(req, eventInput), OWNER));
}
