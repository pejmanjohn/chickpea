import type { BillingFunding, BillingSummary } from '../config/platform-billing.ts';
import { formatFee, type UsageMicros } from '../usage/usage-display.ts';

/** What a task draws: its fee, and with models included, a typical task's tokens. */
export type TaskRates = Pick<BillingSummary['offers'], 'taskFeeMicros' | 'ownKeyTaskFeeMicros' | 'typicalTaskMicros'>;

/** The task fee plan usage pays, and extra usage's where the host prices it apart. */
export type TaskFees = Pick<BillingSummary['offers'], 'taskFeeMicros' | 'extraUsageTaskFeeMicros'>;

/** Which usage pays a task: the plan's, with trial and carried-over usage beside it, or extra usage. */
export type TaskPayer = 'plan' | 'extra';

export function taskFee(fees: TaskFees, payer: TaskPayer): UsageMicros {
  return payer === 'extra' ? fees.extraUsageTaskFeeMicros ?? fees.taskFeeMicros : fees.taskFeeMicros;
}

/** The rates for counting the tasks `payer`'s usage covers. */
export function taskRates(rates: TaskRates & TaskFees, payer: TaskPayer): TaskRates {
  return { taskFeeMicros: taskFee(rates, payer), typicalTaskMicros: rates.typicalTaskMicros };
}

/** Both task fees, formatted, while a task costs less from plan usage than from extra usage; otherwise null. */
export function planTaskSaving(fees: TaskFees): { plan: string; extra: string } | null {
  const plan = taskFee(fees, 'plan');
  const extra = taskFee(fees, 'extra');
  return plan < extra ? { plan: formatFee(plan), extra: formatFee(extra) } : null;
}

export function ownAiTasks({ funding, offers, earlyAccess }: BillingSummary): boolean {
  return funding === 'own_key' && (!!earlyAccess || offers.ownKeyTaskFeeMicros !== undefined ||
    offers.ownKeyPlanRequired === false || offers.platformModelsOffered === false ||
    offers.plans.some(plan => plan.ownKeyName !== undefined));
}

const MICROS_PER_CENT = 10_000;
const TASKS = new Intl.NumberFormat('en-US');

/** Whole cents, so a fee like 30¢ divides usage exactly. */
const cents = (micros: UsageMicros): number => Math.floor(micros / MICROS_PER_CENT);

/**
 * An estimate reads as one and never promises more than the typical mix: down
 * to 10 under 100, to 25 under 500, and to 100 from 500. Chickpea's pricing
 * page rounds the same way, so its task counts and Admin's agree.
 */
function roughly(tasks: number): number {
  const step = tasks < 100 ? 10 : tasks < 500 ? 25 : 100;
  return Math.floor(tasks / step) * step;
}

/**
 * The tasks `usage` covers. On an own key the provider bills the tokens and
 * usage pays only the task fee, so the count is exact: "400". With models
 * included usage also pays each task's tokens, so the count assumes a typical
 * task and reads as an estimate: "about 250", or "under 10" for a little.
 * Null when a task draws nothing, so there is no count to give.
 */
export function formatTasks(usage: UsageMicros, funding: BillingFunding, rates: TaskRates): string | null {
  const perTask = funding === 'own_key'
    ? cents(rates.ownKeyTaskFeeMicros ?? rates.taskFeeMicros)
    : cents(rates.taskFeeMicros) + cents(rates.typicalTaskMicros);
  if (perTask <= 0) return null;
  const tasks = Math.max(0, cents(usage)) / perTask;
  if (funding === 'own_key') return TASKS.format(Math.floor(tasks));
  if (tasks === 0) return '0';
  return tasks < 10 ? 'under 10' : `about ${TASKS.format(roughly(tasks))}`;
}
