import { isRecord } from '../../../security/content-validation.ts';
import { ManagedProviderRequestError } from '../../managed-errors.ts';
import {
  boundedInteger,
  requiredGoogleAdsDate,
  requiredGoogleAdsId,
  type ComposioCapability,
} from '../composio.ts';

/**
 * `ads.budgets.changes`: one change_event query for budget amount edits and campaign budget
 * reassignments, oldest first. The provider loads it on its first call, out of Worker startup.
 */
export const GOOGLE_ADS_BUDGET_CHANGES: ComposioCapability = {
  toolkit: 'googleads',
  tool: 'GOOGLEADS_SEARCH_STREAM_GAQL',
  arguments: (input) => ({
    customer_id: requiredGoogleAdsId(input.customerId, 'customerId'),
    query: googleAdsBudgetChangesQuery(googleAdsChangeWindow(input)),
    summary_row_setting: 'NO_SUMMARY_ROW',
  }),
  sanitize: projectGoogleAdsBudgetChanges,
};

const DAY_MS = 86_400_000;
const GOOGLE_ADS_CHANGE_FIELDS = [
  'change_event.resource_name', 'change_event.change_date_time', 'change_event.change_resource_type',
  'change_event.change_resource_name', 'change_event.resource_change_operation', 'change_event.changed_fields',
  'change_event.old_resource', 'change_event.new_resource', 'change_event.user_email', 'change_event.client_type',
  'change_event.campaign', 'campaign.id', 'campaign.name', 'campaign.status',
  'customer.time_zone', 'customer.currency_code',
].join(', ');
const GOOGLE_ADS_CHANGE_TIME = /^(\d{4}-\d{2}-\d{2}) (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?$/;
const GOOGLE_ADS_CHANGE_CURSOR_IDS = 50;

interface GoogleAdsChangeWindow {
  startDate: string;
  endDate: string;
  limit: number;
  lookbackLimited: boolean;
  /** `unreadableBefore`: an earlier page of this window left out a change it could not read. */
  after?: { time: string; ids: string[]; unreadableBefore: boolean };
}

interface GoogleAdsExaminedChange {
  id: string;
  time: string;
  /** The reported event; `other` for a campaign change that moved no budget; `unreadable` for a change in a form the report does not read. */
  event: Record<string, unknown> | 'other' | 'unreadable';
}

function utcDate(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10);
}

function googleAdsChangeWindow(input: Record<string, unknown>): GoogleAdsChangeWindow {
  const startDate = requiredGoogleAdsDate(input.startDate, 'startDate');
  const endDate = requiredGoogleAdsDate(input.endDate, 'endDate');
  if (endDate < startDate) throw new Error('endDate is before startDate');
  // Google reads change_event only inside the last 30 days, and a date-only bound is midnight in the
  // account's time zone. Midnight 28 UTC days back stays inside 30 days for UTC-12 to UTC+14 at any hour.
  const earliest = utcDate(Date.now() - 28 * DAY_MS);
  if (endDate < earliest) {
    throw new Error(`Google Ads keeps change history for 30 days; this window ends before ${earliest}, the earliest day it can read`);
  }
  const after = googleAdsChangeCursor(input.after, startDate, endDate);
  return {
    startDate: startDate < earliest ? earliest : startDate,
    endDate,
    limit: boundedInteger(input.limit, 1, 500, 200),
    lookbackLimited: startDate < earliest,
    ...(after ? { after } : {}),
  };
}

function googleAdsChangeCursor(
  value: unknown,
  startDate: string,
  endDate: string,
): GoogleAdsChangeWindow['after'] {
  if (value === undefined) return undefined;
  const match = typeof value === 'string' ? /^v1(!?)\|([^|]*)\|(.*)$/.exec(value) : null;
  const date = match && GOOGLE_ADS_CHANGE_TIME.exec(match[2]!)?.[1];
  const ids = match?.[3] ? match[3].split(',') : [];
  if (!date || requiredGoogleAdsDate(date, 'after') < startDate || date > endDate ||
      ids.length > GOOGLE_ADS_CHANGE_CURSOR_IDS || new Set(ids).size !== ids.length ||
      !ids.every((id) => /^\d{1,20}~\d{1,10}~\d{1,10}$/.test(id))) {
    throw new Error('after is invalid');
  }
  return { time: match[2]!, ids, unreadableBefore: match[1] === '!' };
}

function googleAdsBudgetChangesQuery(window: GoogleAdsChangeWindow): string {
  const from = window.after && window.after.time > window.startDate ? window.after.time : window.startDate;
  return `SELECT ${GOOGLE_ADS_CHANGE_FIELDS} FROM change_event ` +
    "WHERE change_event.change_resource_type IN ('CAMPAIGN_BUDGET', 'CAMPAIGN') " +
    `AND change_event.change_date_time >= '${from}' ` +
    `AND change_event.change_date_time < '${utcDate(Date.parse(`${window.endDate}T00:00:00Z`) + DAY_MS)}' ` +
    `ORDER BY change_event.change_date_time ASC LIMIT ${window.limit}`;
}

function projectGoogleAdsBudgetChanges(
  data: Record<string, unknown>,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const window = googleAdsChangeWindow(input);
  const rows = googleAdsChangeRows(data, 0);
  const lists = googleAdsResultLists(data, 0);
  if (!rows.length && !(lists.length && lists.every((list) => list.length === 0))) {
    throw new ManagedProviderRequestError(
      'validation_failed',
      'Google Ads answered in a form the change report cannot read, so no change in this window was read',
      { providerTool: 'GOOGLEADS_SEARCH_STREAM_GAQL', remoteCallCount: 1, providerToolCallCount: 1, capabilityToolDispatched: true },
    );
  }
  const seen = new Set(window.after?.ids);
  const examined: GoogleAdsExaminedChange[] = [];
  let unreadableRows = 0;
  let customer: Record<string, unknown> | undefined;
  for (const row of rows) {
    customer ??= googleAdsRecord(row, 'customer');
    const change = googleAdsRecord(row, 'changeEvent')!;
    const id = /^customers\/\d{1,20}\/changeEvents\/(\d{1,20}~\d{1,10}~\d{1,10})$/
      .exec(googleAdsString(change, 'resourceName') ?? '')?.[1];
    const time = googleAdsString(change, 'changeDateTime');
    if (!id || !time || !GOOGLE_ADS_CHANGE_TIME.test(time)) {
      unreadableRows += 1;
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    examined.push({ id, time, event: googleAdsBudgetChange(row, change, id, time) });
  }
  const full = rows.length >= window.limit;
  const { page, resume, stalledAt } = googleAdsChangePage(examined, window, full);
  const events = page.flatMap(({ event }) => typeof event === 'string' ? [] : [event]);
  const unreadable = unreadableRows + page.filter(({ event }) => event === 'unreadable').length;
  const unreadableSoFar = unreadable > 0 || window.after?.unreadableBefore === true;
  return {
    customerTimeZone: googleAdsString(customer, 'timeZone') ?? null,
    currencyCode: googleAdsString(customer, 'currencyCode') ?? null,
    events,
    coverage: {
      complete: !full && !window.lookbackLimited && !unreadableSoFar,
      window: { startDate: window.startDate, endDate: window.endDate },
      examined: page.length + unreadableRows,
      leftOut: page.length - events.length + unreadableRows,
      unreadable,
      lookbackLimited: window.lookbackLimited,
      // Google can take minutes to record a change. Before the answer names the account's time
      // zone, any date that is today somewhere (UTC-12 to UTC+14) may be its today.
      recentMinutesMayBeMissing: window.endDate >= utcDate(Date.now() - 12 * 3_600_000),
      next: resume ? `v1${unreadableSoFar ? '!' : ''}|${resume.time}|${resume.ids.join(',')}` : null,
      stalledAt: stalledAt ?? null,
    },
  };
}

// The next page reads from the last change's instant again and drops the changes this page already
// examined there. A cursor names at most 50 of them, so a page ends before a crowded instant, and one
// with no change it could move past stalls there with no next page.
function googleAdsChangePage(
  examined: GoogleAdsExaminedChange[],
  window: GoogleAdsChangeWindow,
  full: boolean,
): { page: GoogleAdsExaminedChange[]; resume?: { time: string; ids: string[] }; stalledAt?: string } {
  const last = examined.at(-1);
  if (!full) return { page: examined };
  if (!last) return { page: examined, ...(window.after ? { stalledAt: window.after.time } : {}) };
  const ids = [
    ...(window.after?.time === last.time ? window.after.ids : []),
    ...examined.filter(({ time }) => time === last.time).map(({ id }) => id),
  ];
  if (ids.length <= GOOGLE_ADS_CHANGE_CURSOR_IDS) return { page: examined, resume: { time: last.time, ids } };
  const earlier = examined.filter(({ time }) => time !== last.time);
  return earlier.length ? { page: earlier, resume: { time: last.time, ids: [] } } : { page: examined, stalledAt: last.time };
}

function googleAdsBudgetChange(
  row: Record<string, unknown>,
  change: Record<string, unknown>,
  eventId: string,
  time: string,
): GoogleAdsExaminedChange['event'] {
  const resourceName = googleAdsString(change, 'changeResourceName') ?? '';
  const operation = googleAdsString(change, 'resourceChangeOperation');
  const mask = googleAdsField(change, 'changedFields');
  const changedFields = googleAdsChangedFields(mask);
  const oldResource = googleAdsRecord(change, 'oldResource');
  const newResource = googleAdsRecord(change, 'newResource');
  let budget: Record<string, unknown> | null = null;
  let campaign: Record<string, unknown> | null = null;
  const type = googleAdsString(change, 'changeResourceType');
  if (type === 'CAMPAIGN_BUDGET') {
    const id = /^customers\/\d{1,20}\/campaignBudgets\/(\d{1,20})$/.exec(resourceName)?.[1];
    if (!id) return 'unreadable';
    if (operation !== 'CREATE' && operation !== 'REMOVE' &&
        !changedFields.some((field) => field === 'amount_micros' || field === 'total_amount_micros')) {
      // An edit without a mask in a form the report reads may have changed the amount.
      return typeof mask === 'string' || Array.isArray(mask) ? 'other' : 'unreadable';
    }
    const before = googleAdsRecord(oldResource, 'campaignBudget');
    const after = googleAdsRecord(newResource, 'campaignBudget');
    const shared = googleAdsField(after, 'explicitlyShared') ?? googleAdsField(before, 'explicitlyShared');
    budget = definedEntries({
      id,
      oldAmountMicros: googleAdsInt64(googleAdsField(before, 'amountMicros')),
      newAmountMicros: googleAdsInt64(googleAdsField(after, 'amountMicros')),
      period: googleAdsString(after, 'period') ?? googleAdsString(before, 'period'),
      explicitlyShared: typeof shared === 'boolean' ? shared : undefined,
    });
  } else if (type === 'CAMPAIGN') {
    if (!changedFields.includes('campaign_budget')) {
      // A mask that is present but is neither form the report reads may hide a moved budget.
      return mask === undefined || mask === null || typeof mask === 'string' || Array.isArray(mask)
        ? 'other'
        : 'unreadable';
    }
    const id = /^customers\/\d{1,20}\/campaigns\/(\d{1,20})$/.exec(resourceName)?.[1];
    if (!id) return 'unreadable';
    const attributed = googleAdsRecord(row, 'campaign');
    campaign = definedEntries({
      id,
      name: googleAdsString(attributed, 'name'),
      status: googleAdsString(attributed, 'status'),
      oldBudgetId: googleAdsBudgetId(googleAdsRecord(oldResource, 'campaign')),
      newBudgetId: googleAdsBudgetId(googleAdsRecord(newResource, 'campaign')),
    });
  } else {
    // The query asks for these two types only, so any other answer is not in the form the report reads.
    return 'unreadable';
  }
  const email = googleAdsString(change, 'userEmail');
  const client = googleAdsString(change, 'clientType');
  return {
    eventId,
    time,
    kind: budget ? 'budget_amount' : 'budget_reassignment',
    ...definedEntries({ operation }),
    budget,
    campaign,
    changedFields,
    ...(email || client ? { actor: definedEntries({ email, client }) } : {}),
  };
}

function googleAdsChangeRows(value: unknown, depth: number): Record<string, unknown>[] {
  if (depth > 6) return [];
  if (Array.isArray(value)) return value.flatMap((entry) => googleAdsChangeRows(entry, depth + 1));
  if (!isRecord(value)) return [];
  if (googleAdsRecord(value, 'changeEvent')) return [value];
  return Object.values(value).flatMap((entry) => googleAdsChangeRows(entry, depth + 1));
}

// Google's answer holds its rows in `results` lists, and searchStream leaves the list out of a stream
// element with no rows: that element carries only these query details. With no change row found, only
// empty lists and such elements mean no changes.
const GOOGLE_ADS_QUERY_DETAILS = new Set(
  ['fieldMask', 'requestId', 'queryResourceConsumption'].flatMap((name) => [name, snakeCase(name)]),
);

function googleAdsResultLists(value: unknown, depth: number): unknown[][] {
  if (depth > 6) return [];
  if (Array.isArray(value)) return value.flatMap((entry) => googleAdsResultLists(entry, depth + 1));
  if (!isRecord(value)) return [];
  if (googleAdsString(value, 'fieldMask') && Object.keys(value).every((key) => GOOGLE_ADS_QUERY_DETAILS.has(key))) {
    return [[]];
  }
  return Object.entries(value).flatMap(([key, entry]) => key === 'results' && Array.isArray(entry)
    ? [entry]
    : googleAdsResultLists(entry, depth + 1));
}

/** A field in Google's JSON (camelCase) or in a snake_case rendering of the same answer. */
function googleAdsField(record: Record<string, unknown> | undefined, name: string): unknown {
  return record?.[name] ?? record?.[snakeCase(name)];
}

function googleAdsRecord(record: Record<string, unknown> | undefined, name: string): Record<string, unknown> | undefined {
  const value = googleAdsField(record, name);
  return isRecord(value) ? value : undefined;
}

function googleAdsString(record: Record<string, unknown> | undefined, name: string): string | undefined {
  const value = googleAdsField(record, name);
  return typeof value === 'string' && value ? value : undefined;
}

// JSON carries int64 as a string; a number is accepted only while it is exact.
function googleAdsInt64(value: unknown): string | undefined {
  if (typeof value === 'string') return /^-?\d{1,20}$/.test(value) ? value : undefined;
  return Number.isSafeInteger(value) ? String(value) : undefined;
}

function googleAdsBudgetId(campaign: Record<string, unknown> | undefined): string | undefined {
  return /^customers\/\d{1,20}\/campaignBudgets\/(\d{1,20})$/
    .exec(googleAdsString(campaign, 'campaignBudget') ?? '')?.[1];
}

// A field mask, as JSON's comma-separated camelCase paths or a list, in GAQL's snake_case.
function googleAdsChangedFields(value: unknown): string[] {
  const paths: unknown[] = typeof value === 'string' ? value.split(',') : Array.isArray(value) ? value : [];
  return paths.flatMap((path) => typeof path === 'string' && /^[A-Za-z][A-Za-z0-9_.]{0,127}$/.test(path.trim())
    ? [snakeCase(path.trim())]
    : []).slice(0, 100);
}

function snakeCase(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

function definedEntries<T extends Record<string, unknown>>(entries: T): Partial<T> {
  return Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined)) as Partial<T>;
}

