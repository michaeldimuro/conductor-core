import type { Agent } from '../../contracts/rows.js';
import type { Actor } from '../../contracts/types.js';
import { ConductorError, forbidden, invalid } from '../../shared/errors.js';
import { actorOf, resolveAgent, type Handlers, type ToolEnv } from './support.js';
import type { ToolCallContext } from '../../contracts/tools.js';

type EvolveTools = 'update_instructions' | 'save_playbook';

/** The agent may change its own instructions, and its manager or department lead may change them. */
function mayInstruct(env: ToolEnv, ctx: ToolCallContext, target: Agent): void {
  if (target.id === ctx.agentId) return;
  if (env.org.managerOf(ctx.orgId, target.id)?.id === ctx.agentId) return;
  if (env.org.leadOf(ctx.orgId, target.deptId)?.id === ctx.agentId) return;
  throw forbidden(`only ${target.slug} itself, its manager or its department lead may change its instructions`);
}

/** Agent configuration is a board action; an evolution an agent is entitled to is applied on its behalf and attributed to it. */
const onBehalfOf = (ctx: ToolCallContext): Actor => ({ kind: 'system', id: `agent:${ctx.agentId}` });

export const evolveHandlers: Handlers<EvolveTools> = {
  update_instructions(env, ctx, a) {
    const target = a.agent ? resolveAgent(env, ctx, a.agent) : env.org.getAgent(ctx.orgId, ctx.agentId);
    mayInstruct(env, ctx, target);
    const current = target.backstory ?? '';
    let backstory: string | undefined = a.instructions;
    if (a.addRule !== undefined) {
      if (current.toLowerCase().includes(a.addRule.toLowerCase())) return { agent: target.slug, changed: false, note: 'That rule is already in the instructions.' };
      backstory = `${current.trimEnd()}${current.trim() ? '\n' : ''}- ${a.addRule}`;
      if (backstory.length > 8000) throw invalid('the instructions would exceed 8000 characters: rewrite them with `instructions` (merge rules) instead of adding one');
    }
    const next = env.org.updateAgent(ctx.orgId, target.id, { ...(backstory !== undefined ? { backstory } : {}), ...(a.goal !== undefined ? { goal: a.goal } : {}) }, onBehalfOf(ctx));
    env.kernel.audit.record({
      orgId: ctx.orgId, actor: actorOf(ctx), action: 'agent.instructions_evolved', entityKind: 'agent', entityId: target.id,
      data: { by: ctx.agentId, self: target.id === ctx.agentId, reason: a.reason, addRule: a.addRule ?? null, rewrote: a.instructions !== undefined, goal: a.goal !== undefined },
    });
    return { agent: next.slug, changed: true, note: 'Saved as a new revision; it applies from the next run. The owner can roll it back.' };
  },

  save_playbook(env, ctx, a) {
    const actor = actorOf(ctx);
    const steps = a.steps?.map((s) => ({
      title: s.title, description: s.description, expectedOutput: s.expectedOutput,
      ...(s.agentRole ? { agentRole: s.agentRole } : {}),
      ...(s.agent ? { agentId: resolveAgent(env, ctx, s.agent).id } : {}),
    }));
    const existing = env.work.listPlaybooks(ctx.orgId).find((p) => p.name.toLowerCase() === a.name.toLowerCase());
    if (existing) {
      if (!env.work.updatePlaybook) throw new ConductorError('unavailable', 'playbooks cannot be edited in this daemon');
      const p = env.work.updatePlaybook(ctx.orgId, existing.id, {
        ...(a.description !== undefined ? { description: a.description } : {}), ...(a.process ? { process: a.process } : {}), ...(steps ? { steps } : {}),
      }, actor);
      env.kernel.audit.record({ orgId: ctx.orgId, actor, action: 'playbook.evolved', entityKind: 'playbook', entityId: p.id, data: { reason: a.reason } });
      return { id: p.id, name: p.name, steps: p.steps.length, created: false };
    }
    if (!steps) throw invalid('a new playbook needs its steps');
    const p = env.work.createPlaybook(ctx.orgId, { name: a.name, description: a.description, process: a.process, steps }, actor);
    env.kernel.audit.record({ orgId: ctx.orgId, actor, action: 'playbook.evolved', entityKind: 'playbook', entityId: p.id, data: { reason: a.reason, created: true } });
    return { id: p.id, name: p.name, steps: p.steps.length, created: true };
  },
};
