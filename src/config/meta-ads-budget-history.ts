import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

import { MCP_TOOL_RESULT_MAX_BYTES } from './mcp-tool-result-bound.ts';
import { parseJson, rebuiltMetaAdsAnswer, unsupportedResponse } from './meta-ads-response.ts';

// Room left under the model's per-result bound for the JSON-RPC and transport framing.
const RESULT_BUDGET_BYTES = MCP_TOOL_RESULT_MAX_BYTES - 8 * 1024;

/** What a budget history call sent Meta's activity log. */
export interface MetaAdsBudgetHistoryWindow {
  start_time?: string;
  end_time?: string;
  limit: number;
}

export interface MetaAdsBudgetChange {
  old: number;
  new: number;
  currency: string;
  period: string | null;
  amount_units: 'smallest_currency_unit';
}

export interface MetaAdsBudgetEvent {
  event_key: string;
  event_label: string;
  level: 'campaign' | 'ad_set' | null;
  object_id: string;
  object_name: string;
  time_in_account_timezone: string;
  actor: { id: string; name: string };
  application?: { name: string };
  change: MetaAdsBudgetChange | null;
}

/** Coverage comes first, so a result cut to fit the model's context keeps it. */
export interface MetaAdsBudgetHistory {
  coverage: {
    complete: boolean;
    reasons: Array<'page_full' | 'window_defaulted' | 'unreadable_change' | 'events_trimmed'>;
    entries_read: number;
    entries_left_out: { billing: number; other: number };
    duplicates_removed: number;
    /** The newest changes left out so the result fits what the model reads of one result. */
    events_trimmed?: number;
    oldest_time_in_account_timezone?: string;
    newest_time_in_account_timezone?: string;
    window: MetaAdsBudgetHistoryWindow;
  };
  budget_events: MetaAdsBudgetEvent[];
}

/**
 * Replace Meta's activity log answer to a budget history call with a result
 * Chickpea builds: budget changes only, with what the page covers. No
 * provider content block or field outside the change passes through. An
 * envelope the parser doesn't recognize fails the call. A provider error
 * becomes an error result that names its kind, without Meta's text. A 401
 * goes back as its status alone, so the MCP transport renews the token and
 * retries.
 */
export async function sanitizeMetaAdsBudgetHistoryResponse(
  response: Response,
  sent: MetaAdsBudgetHistoryWindow,
  options: { deadlineMs?: number } = {},
): Promise<Response> {
  // Operators read why a call failed here; the model reads it in the error.
  const logRefusal = (reason: string) =>
    console.info({ event: 'chickpea.meta_ads.budget_history_refused', reason, status: response.status });
  const refuse = (reason: string, value?: unknown) => {
    logRefusal(reason);
    return unsupportedResponse(response, reason, value, 'budget history');
  };
  if (response.status === 401) {
    void response.body?.cancel().catch(() => undefined);
    return new Response(null, { status: 401 });
  }
  if (!response.ok) throw refuse('upstream-status');
  return rebuiltMetaAdsAnswer(response, options.deadlineMs, refuse, (value) => {
    if (!isRecord(value) || value.jsonrpc !== '2.0' || !('id' in value) ||
        !(['string', 'number'].includes(typeof value.id) || value.id === null)) {
      throw refuse('json-rpc', value);
    }
    const answer = (result: Record<string, unknown>) => ({ jsonrpc: '2.0', id: value.id, result });
    const providerError = (reason: string) => {
      logRefusal(reason);
      return answer({
        content: [{ type: 'text', text: `Meta returned an error to Budget history (${reason}), and Chickpea does not ` +
          'pass on its text. Check the ad account ID and the time window, then try again.' }],
        isError: true,
      });
    };
    if ('error' in value) return providerError('provider-error');
    if (!isRecord(value.result)) throw refuse('result', value);
    const result = value.result;
    if (result.isError === true) return providerError('tool-error');
    if (result.isError !== undefined && result.isError !== false) throw refuse('is-error', value);
    // Meta sends the same payload as structured content and as one text block.
    const payloads: unknown[] = [];
    if (result.structuredContent !== undefined) payloads.push(result.structuredContent);
    if (result.content !== undefined) {
      if (!Array.isArray(result.content) || result.content.length !== 1) throw refuse('content', value);
      const [block] = result.content as unknown[];
      if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') {
        throw refuse('content-block', value);
      }
      payloads.push(parseJson(block.text, refuse));
    }
    if (payloads.length === 0) throw refuse('activity-payload', value);
    const entries = payloads.map((payload) => {
      if (!isRecord(payload)) throw refuse('activity-envelope', payload);
      const decoded = typeof payload.result === 'string' ? parseJson(payload.result, refuse) : payload.result;
      if (!Array.isArray(decoded)) throw refuse('activity-entries', decoded);
      return decoded;
    });
    if (entries.some((candidate) => JSON.stringify(candidate) !== JSON.stringify(entries[0]))) {
      throw refuse('conflicting-payloads', value);
    }
    const history = metaAdsBudgetHistory(entries[0]!, sent, refuse);
    // Text only: Flue prints structured content as well, so the model would read it twice.
    return answer({ content: [{ type: 'text', text: fittedHistoryText(history) }], isError: false });
  });
}

/** Meta's English labels name the level; another locale's label leaves it null. */
const LEVELS: Readonly<Record<string, 'campaign' | 'ad_set'>> = {
  'Campaign budget updated': 'campaign',
  'Ad set budget updated': 'ad_set',
};
const TEXT_FIELDS = [
  'event_type', 'actor_id', 'actor_name', 'object_id', 'object_name', 'application_name', 'datetime',
] as const;
const MAX_TEXT = 2_000;

type ActivityEntry = Record<typeof TEXT_FIELDS[number], string> & { extra: unknown };

/**
 * The budget changes in one page of Meta's activity log, oldest first, and
 * what the page covers. An entry is a budget change by its data, so any
 * locale's label works: composite data whose old and new values are both
 * payment amounts, made by a person or app rather than Meta. A billing entry
 * (a transaction ID, or Meta as the actor) and anything else are left out and
 * counted. Nothing else from an entry's extra data is kept. A page is complete
 * only when Meta returned fewer entries than the limit sent; Meta gives no
 * other paging signal.
 */
function metaAdsBudgetHistory(
  entries: readonly unknown[],
  sent: MetaAdsBudgetHistoryWindow,
  refuse: (reason: string) => Error,
): MetaAdsBudgetHistory {
  if (entries.length > sent.limit) throw refuse('entry-count');
  // Meta lists the newest entry first.
  const read = entries.map((entry) => activityEntry(entry, refuse));
  const keys = new Set<string>();
  const events: MetaAdsBudgetEvent[] = [];
  let billing = 0;
  let other = 0;
  let duplicates = 0;
  for (const entry of [...read].reverse()) {
    const key = eventKey(entry);
    if (keys.has(key)) {
      duplicates += 1;
      continue;
    }
    keys.add(key);
    // A transaction ID marks billing even on a budget-shaped entry.
    if (entry.actor_id === '0' || (isRecord(entry.extra) && Object.hasOwn(entry.extra, 'transaction_id'))) {
      billing += 1;
      continue;
    }
    if (!budgetShaped(entry.extra)) {
      other += 1;
      continue;
    }
    events.push({
      event_key: key,
      event_label: entry.event_type,
      level: LEVELS[entry.event_type] ?? null,
      object_id: entry.object_id,
      object_name: entry.object_name,
      time_in_account_timezone: entry.datetime,
      actor: { id: entry.actor_id, name: entry.actor_name },
      ...(entry.application_name ? { application: { name: entry.application_name } } : {}),
      change: budgetChange(entry.extra),
    });
  }
  const complete = entries.length < sent.limit;
  const reasons: MetaAdsBudgetHistory['coverage']['reasons'] = [];
  if (!complete) reasons.push('page_full');
  if (sent.start_time === undefined) reasons.push('window_defaulted');
  if (events.some(({ change }) => change === null)) reasons.push('unreadable_change');
  const newest = read[0]?.datetime;
  const oldest = read.at(-1)?.datetime;
  return {
    coverage: {
      complete,
      reasons,
      entries_read: entries.length,
      entries_left_out: { billing, other },
      duplicates_removed: duplicates,
      ...(oldest ? { oldest_time_in_account_timezone: oldest } : {}),
      ...(newest ? { newest_time_in_account_timezone: newest } : {}),
      window: sent,
    },
    budget_events: events,
  };
}

/**
 * The result as text no larger than the model reads of one result. When it
 * would be, the oldest changes that fit are kept, so a cut never leaves a
 * complete-looking page with its newest changes missing.
 */
function fittedHistoryText(history: MetaAdsBudgetHistory): string {
  const whole = JSON.stringify(history);
  if (utf8Bytes(whole) <= RESULT_BUDGET_BYTES) return whole;
  const events = history.budget_events;
  const coverage = {
    ...history.coverage,
    complete: false,
    reasons: [...history.coverage.reasons, 'events_trimmed' as const],
    events_trimmed: events.length,
  };
  // The full count has the most digits, so the shell's size is an upper bound.
  let bytes = utf8Bytes(JSON.stringify({ coverage, budget_events: [] }));
  let kept = 0;
  for (const event of events) {
    const size = utf8Bytes(JSON.stringify(event)) + 1;
    if (bytes + size > RESULT_BUDGET_BYTES) break;
    bytes += size;
    kept += 1;
  }
  return JSON.stringify({
    coverage: { ...coverage, events_trimmed: events.length - kept },
    budget_events: events.slice(0, kept),
  });
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function activityEntry(value: unknown, refuse: (reason: string) => Error): ActivityEntry {
  if (!isRecord(value)) throw refuse('activity-entry');
  const entry = { extra: decodedExtraData(value.extra_data, refuse) } as ActivityEntry;
  for (const field of TEXT_FIELDS) {
    const text = value[field] ?? '';
    if (typeof text !== 'string' || text.length > MAX_TEXT) throw refuse('activity-field');
    entry[field] = text;
  }
  return entry;
}

/** Meta sends extra data as a JSON string. One that doesn't decode stays a string: never a budget change. */
function decodedExtraData(value: unknown, refuse: (reason: string) => Error): unknown {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw refuse('activity-field');
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

/** The same entry has the same key in every answer, so overlapping windows can be merged. */
function eventKey(entry: ActivityEntry): string {
  const identity = {
    datetime: entry.datetime, event_type: entry.event_type, object_id: entry.object_id,
    actor_id: entry.actor_id, application_name: entry.application_name, extra_data: entry.extra,
  };
  return bytesToHex(sha256(new TextEncoder().encode(canonicalJson(identity))));
}

function budgetShaped(extra: unknown): extra is Record<string, Record<string, unknown>> {
  return isRecord(extra) && extra.type === 'composite_data' &&
    isRecord(extra.old_value) && extra.old_value.type === 'payment_amount' &&
    isRecord(extra.new_value) && extra.new_value.type === 'payment_amount';
}

/** Null when the amounts or currency don't read. */
function budgetChange(extra: Record<string, Record<string, unknown>>): MetaAdsBudgetChange | null {
  const before = extra.old_value!;
  const after = extra.new_value!;
  const old = amount(before.old_value);
  const next = amount(after.new_value);
  const currency = before.currency;
  if (old === undefined || next === undefined || typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency) ||
      after.currency !== currency) return null;
  const period = [after.additional_value, before.additional_value]
    .find((value): value is string => typeof value === 'string' && value.length > 0 && value.length <= 120);
  return { old, new: next, currency, period: period ?? null, amount_units: 'smallest_currency_unit' };
}

function amount(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  return typeof value === 'string' && /^[0-9]{1,15}$/.test(value) ? Number(value) : undefined;
}

function canonicalJson(value: unknown): string {
  const sorted = (current: unknown): unknown => {
    if (Array.isArray(current)) return current.map(sorted);
    if (!isRecord(current)) return current;
    return Object.fromEntries(Object.keys(current).sort().map((key) => [key, sorted(current[key])]));
  };
  return JSON.stringify(sorted(value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
