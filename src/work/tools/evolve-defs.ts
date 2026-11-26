import { z } from 'zod';
import { AUTONOMY } from '../../contracts/types.js';
import type { Spec } from './tracker-defs.js';

/**
 * Self-evolution tools: how agents adapt the operating model itself — their own
 * standing instructions (or a report's, for its manager or department lead) and
 * the organization's playbooks. Every change is a revision the owner can see and
 * roll back (`conductor revisions`), so evolving needs no approval.
 */
const spec = <S extends z.ZodType>(s: Spec<S>): Spec<S> => s;

const step = z.strictObject({
  title: z.string().trim().min(1).max(500),
  description: z.string().max(20_000),
  expectedOutput: z.string().max(20_000),
  agentRole: z.string().max(300).optional(),
  agent: z.string().trim().min(1).max(200).optional().describe('Agent slug or id that always takes this step.'),
});

export const EVOLVE_SPECS = {
  update_instructions: spec({
    description:
      'Improve the standing instructions an agent works by — your own, or (as its manager or department lead) a report\'s — when results show a better way: a rule reviewers keep enforcing, a step that is always needed, a goal that drifted. ' +
      'Add one rule with `addRule`, or rewrite `instructions` / `goal` in full. Keep it short and concrete; a multi-step procedure belongs in a skill. Every change is recorded and can be rolled back by the owner.',
    risk: 'write',
    minAutonomy: AUTONOMY.AUTONOMOUS,
    schema: z.strictObject({
      agent: z.string().trim().min(1).max(200).optional().describe('Agent slug or id. Default: yourself.'),
      addRule: z.string().trim().min(3).max(1000).optional().describe('One standing rule appended to the instructions.'),
      instructions: z.string().trim().min(1).max(8000).optional().describe('Full replacement of the standing instructions (backstory).'),
      goal: z.string().trim().min(1).max(4000).optional().describe('Full replacement of the agent\'s goal line.'),
      reason: z.string().trim().min(3).max(1000).describe('What result showed this change is needed.'),
    }).refine((v) => v.addRule !== undefined || v.instructions !== undefined || v.goal !== undefined, 'give addRule, instructions or goal')
      .refine((v) => !(v.addRule !== undefined && v.instructions !== undefined), 'use addRule or instructions, not both'),
  }),
  save_playbook: spec({
    description:
      'Create a playbook, or improve one (`name` of an existing playbook): the ordered, repeatable steps the organization runs for a recurring kind of work. ' +
      'Use it when the team keeps doing the same multi-agent sequence by hand, or when a run showed a step is missing or wrong. Every change is recorded and can be rolled back.',
    risk: 'write',
    minAutonomy: AUTONOMY.AUTONOMOUS,
    schema: z.strictObject({
      name: z.string().trim().min(1).max(200),
      description: z.string().max(8000).optional(),
      process: z.enum(['sequential', 'hierarchical']).optional(),
      steps: z.array(step).min(1).max(100).optional().describe('The full, ordered step list (required to create).'),
      reason: z.string().trim().min(3).max(1000).describe('Why this playbook is created or changed.'),
    }),
  }),
} as const;
