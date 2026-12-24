import type { OutOfUsageCauseKind } from '../config/platform-funding.ts';

/** The settlement keeps only publicError. Match its whole sentence to recover the next step. */
export const TASK_LIMITS = [
  {
    kind: 'early_access_used',
    publicError: "This workspace has used this month's free tasks.",
    until: 'once an Owner chooses a plan or when tasks reset.',
  },
  {
    kind: 'own_key_tasks_used',
    publicError: "This workspace has used this month's tasks.",
    until: 'once an Owner upgrades the plan or when tasks reset.',
  },
  {
    kind: 'own_key_no_plan',
    publicError: 'This workspace needs a plan for tasks.',
    until: 'once an Owner chooses a plan.',
  },
] as const satisfies readonly { kind: OutOfUsageCauseKind; publicError: string; until: string }[];
