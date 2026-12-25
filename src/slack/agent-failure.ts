/**
 * What a failed agent run failed of, read from its error and the causes
 * beneath it: a host refusal (a daily limit, or out of usage), an OpenAI
 * subscription problem, the provider, or the Agent itself.
 */
import { CoreError } from '../core-error.ts';
import { dailyLimitOf, outOfUsageOf, type DailyLimitAdmission, type OutOfUsage } from '../config/platform-funding.ts';

// These fixed markers survive Flue's conversion of an engine failure to text.
export const SUBSCRIPTION_BUSY_MARKER = 'Slack worker failed (subscription_busy).';

export class SubscriptionPlanLimit extends CoreError {
  static readonly marker = 'Slack worker failed (plan_limit).';
}

export class WebAccessUnavailable extends CoreError {
  static readonly marker = 'Slack worker failed (web_access_unavailable).';
  constructor() { super(WebAccessUnavailable.marker); }
}

// Flue can retry an error containing an HTTP status. Separate the digits
// so a deployment setting such as 503 cannot look like one.
export function monthlyHoursMarker(hours: number) {
  return `Slack worker failed (monthly_hours=${String(hours).split('').join('_')}).`;
}

export function monthlyHoursFromMessage(message: string) {
  const digits = /Slack worker failed \(monthly_hours=([1-9](?:_\d){0,15})\)\.$/.exec(message)?.[1];
  const hours = Number(digits?.replaceAll('_', ''));
  return Number.isSafeInteger(hours) ? hours : undefined;
}

export function monthlyHoursText(hours: number, action: 'answer' | 'run') {
  return `This workspace has used its ${hours} hours of subscription time this month. Subscription Agents ${action} again on the 1st at 00:00 UTC. An Agent on an API key works now.`;
}

export type AgentPromptFailureKind =
  | 'agent'
  | 'provider'
  | 'invalid-output'
  | 'openai-subscription-reconnect'
  | 'openai-subscription-quota'
  | 'openai-subscription-policy'
  | 'credits-exhausted'
  | 'daily-limit';

/**
 * A failure's kind, the daily limit that is a `daily-limit` failure, or the
 * refusal with a cause that is a `credits-exhausted` failure.
 */
export type AgentFailure = Exclude<AgentPromptFailureKind, 'daily-limit'> | DailyLimitAdmission | OutOfUsage;

/** A settled run's failure, by its error and every cause beneath it. */
export function classifyFlueRunFailure(error: unknown): AgentFailure {
  const seen = new Set<unknown>();
  let current: unknown = error;
  let type = '';
  let message = '';
  for (let depth = 0; current && depth < 5 && !seen.has(current); depth += 1) {
    seen.add(current);
    const record = asRecord(current);
    if (!record) break;
    type += ` ${typeof record.type === 'string' ? record.type : ''}`;
    message += ` ${typeof record.message === 'string' ? record.message : ''}`;
    current = record.cause;
  }
  return classifyFailureText(type, message);
}

export function classifyFailureText(typeValue: string, messageValue: string): AgentFailure {
  const type = typeValue.toLowerCase();
  const message = messageValue.toLowerCase();
  const searchable = `${type} ${message}`;
  const dailyLimit = dailyLimitOf({ message: messageValue });
  if (dailyLimit) return dailyLimit;
  const outOfUsage = outOfUsageOf({ message: messageValue });
  if (outOfUsage) return outOfUsage.cause ? outOfUsage : 'credits-exhausted';
  if (
    message.includes('openai subscription operation failed (auth_reconnect_required)') ||
    message.includes('openai subscription operation failed (authorization_missing)') ||
    message.includes('openai subscription operation failed (storage_invalid)')
  ) return 'openai-subscription-reconnect';
  if (message.includes('openai subscription operation failed (subscription_quota_exhausted)')) {
    return 'openai-subscription-quota';
  }
  if (
    message.includes('openai subscription operation failed (entitlement_denied)') ||
    message.includes('openai subscription operation failed (client_rejected)') ||
    message.includes('openai subscription operation failed (originator_rejected)')
  ) return 'openai-subscription-policy';
  // A coding workspace never fails the turn: its tools report failures to
  // the model as tool results. Anything sandbox-shaped here is the Agent's.
  if (
    type.includes('sandbox_session_cap_reached') ||
    type.includes('sandbox_unavailable') ||
    type.includes('sandbox_connection_dropped')
  ) return 'agent';
  if (
    type.includes('cloudflare_ai_binding_error') ||
    type.includes('invalid_provider_registration') ||
    /\b(model|provider|llm|workers ai)\b/.test(searchable)
  ) return 'provider';
  return 'agent';
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' ? value as Record<string, unknown> : null;
}
