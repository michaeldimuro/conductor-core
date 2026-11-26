import type { Routine } from '../../contracts/rows.js';
import { ConductorError, invalid } from '../../shared/errors.js';
import { actorOf, resolveAgent, resolveIssue, type Handlers, type ToolEnv } from './support.js';

type ScheduleTools = 'schedule_run' | 'list_schedules' | 'cancel_schedule';

const routinesOf = (env: ToolEnv) => {
  if (!env.routines) throw new ConductorError('unavailable', 'scheduling is not available in this daemon');
  return env.routines;
};

const view = (r: Routine) => ({
  id: r.id,
  kind: r.kind,
  title: r.title,
  agentId: r.agentId,
  issueId: r.issueId,
  cron: r.cron,
  nextRunAt: r.nextRunAt === null ? null : new Date(r.nextRunAt).toISOString(),
  status: r.status,
  instructions: r.prompt,
});

/** schedule_run / list_schedules / cancel_schedule: agents scheduling future runs for themselves or a teammate. */
export const scheduleHandlers: Handlers<ScheduleTools> = {
  schedule_run(env, ctx, args) {
    if (!!args.at === !!args.cron) throw invalid('give exactly one of `at` (a one-off) or `cron` (a recurring routine)');
    const target = args.agent ? resolveAgent(env, ctx, args.agent) : null;
    const issue = args.issue !== undefined ? resolveIssue(env, ctx, args.issue) : null;
    const routine = routinesOf(env).create(ctx.orgId, {
      agentId: target?.id ?? ctx.agentId,
      kind: args.at ? 'once' : 'recurring',
      title: args.title,
      prompt: args.instructions,
      issueId: issue?.id ?? null,
      ...(args.at ? { runAt: Date.parse(args.at) } : { cron: args.cron }),
    }, actorOf(ctx));
    return { scheduled: view(routine) };
  },

  list_schedules(env, ctx) {
    const mine = routinesOf(env).list(ctx.orgId).filter((r) => r.agentId === ctx.agentId || (r.creatorKind === 'agent' && r.creatorId === ctx.agentId));
    return { schedules: mine.map(view) };
  },

  cancel_schedule(env, ctx, args) {
    routinesOf(env).remove(ctx.orgId, args.id, actorOf(ctx));
    return { cancelled: args.id };
  },
};
