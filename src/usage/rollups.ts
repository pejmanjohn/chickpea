import { isWebConversationId, webConversationIdSql } from '../slack/web-conversation-id.ts';
import type { SqlParam } from '../state/state-db.ts';
import { engineVendors } from './customer-model.ts';
import type {
  NormalizedUsageQuery,
  UsageGroupBy,
  UsageRollupValues,
} from './types.ts';

interface UsageWhereClause {
  sql: string;
  params: SqlParam[];
}

const WEB_CHAT = webConversationIdSql('o.channel_id');
/** A run in a web chat groups and filters as Web chat, the name its activity row carries; a Slack DM as Direct message. */
const CHANNEL_GROUP = `CASE WHEN ${WEB_CHAT} THEN 'web_chat' WHEN o.conversation_kind = 'direct_message' THEN 'direct_message' ELSE COALESCE(o.channel_id, 'unknown') END`;

/** The channel key `CHANNEL_GROUP` files a run under. */
export function usageChannelKey(channelId: string, direct: boolean): string {
  return isWebConversationId(channelId) ? 'web_chat' : direct ? 'direct_message' : channelId;
}

// Match the activity row's fallbacks, even without a returned model or route.
const ACTIVITY_PROVIDER = 'COALESCE(m.returned_provider, m.provider_route, m.requested_provider, o.requested_provider)';
// Only static spec identifiers enter the CASE. Apply it before DISTINCT counts,
// ordering and the group limit, using the same key for the filter.
const PROVIDER_COLUMNS = {
  recorded: 'COALESCE(m.returned_provider, m.provider_route, o.requested_provider)',
  vendor: `CASE ${ACTIVITY_PROVIDER} ${Array.from(engineVendors,
    ([engine, vendor]) => `WHEN '${engine}' THEN '${vendor}'`).join(' ')} ELSE ${ACTIVITY_PROVIDER} END`,
};

function providerKey(view: NormalizedUsageQuery['providerView']): string {
  return `COALESCE(${PROVIDER_COLUMNS[view]}, 'unknown')`;
}

const FILTER_COLUMNS = {
  workspace: 'o.workspace_id',
  agent: "COALESCE(o.profile_id, 'unknown')",
  channel: CHANNEL_GROUP,
  workKind: 'o.operation_kind',
  routine: "COALESCE(o.routine_id, 'not_routine')",
  credential: "COALESCE(m.credential_ref_id, o.credential_ref_id, 'unknown')",
  model: "COALESCE(m.returned_model, m.requested_model, o.requested_model, 'unknown')",
  status: 'o.status',
} as const;

export function usageWhere(query: NormalizedUsageQuery, includeCursor = false): UsageWhereClause {
  const clauses = ['o.started_at >= ?', 'o.started_at < ?'];
  const params: SqlParam[] = [query.from, query.to];
  if (query.excludePrivateRoutines) {
    clauses.push("NOT (o.operation_kind = 'routine_run' AND o.conversation_kind = 'direct_message')");
  }
  if (query.runHistory) {
    const { membershipId, channelIds, rows } = query.runHistory;
    if (query.runHistory.channelsOnly) clauses.push("o.conversation_kind = 'named_channel'");
    // One bound list: DO SQLite takes at most 100 parameters a query.
    const visible = `COALESCE((o.conversation_kind = 'direct_message' AND o.requester_membership_id = ?
        AND substr(o.channel_id, 1, 1) = 'D')
      OR (o.conversation_kind = 'named_channel' AND o.channel_id IS NOT NULL${channelIds
        ? ' AND o.channel_id IN (SELECT value FROM json_each(?))'
        : ''}), 0)`;
    clauses.push(rows === 'visible'
      ? visible
      : `NOT ${visible} AND NOT (o.operation_kind = 'routine_run' AND o.conversation_kind = 'direct_message')`);
    params.push(membershipId, ...channelIds ? [JSON.stringify(channelIds)] : []);
  }
  const columns = { ...FILTER_COLUMNS, provider: providerKey(query.providerView) };
  for (const [key, column] of Object.entries(columns)) {
    const values = query.filters[key as keyof typeof columns];
    if (!values || values.length === 0) continue;
    clauses.push(`${column} IN (${values.map(() => '?').join(', ')})`);
    params.push(...values);
  }
  if (includeCursor && query.cursor) {
    clauses.push('(o.started_at < ? OR (o.started_at = ? AND o.operation_id < ?))');
    params.push(query.cursor.startedAt, query.cursor.startedAt, query.cursor.operationId);
  }
  return { sql: clauses.join(' AND '), params };
}

/**
 * A group is identified by its key alone; the label is display text. Each
 * operation stores the label it saw when it ran (an Agent renamed later, or one
 * channel reached through Agents whose assignments carry different channel
 * labels), so the label is aggregated over the group instead of splitting it.
 * A stored label that only repeats the id is a fallback and yields to a name.
 */
export function usageGroupExpressions(groupBy: UsageGroupBy, providerView: NormalizedUsageQuery['providerView']): {
  key: string;
  label: string;
} {
  switch (groupBy) {
    case 'agent':
      return {
        key: "COALESCE(o.profile_id, 'unknown')",
        label: "COALESCE(MAX(NULLIF(o.profile_label, o.profile_id)), MAX(o.profile_id), 'Unknown Agent')",
      };
    case 'channel':
      return {
        key: CHANNEL_GROUP,
        label: `CASE WHEN MAX(${WEB_CHAT}) = 1 THEN 'Web chat' WHEN MAX(o.conversation_kind = 'direct_message') = 1 THEN 'Direct message' ELSE COALESCE(MAX(NULLIF(o.channel_label, o.channel_id)), MAX(o.channel_id), 'Unknown channel') END`,
      };
    case 'work_kind':
      return { key: 'o.operation_kind', label: 'MAX(o.operation_kind)' };
    case 'routine':
      return {
        key: "COALESCE(o.routine_id, 'not_routine')",
        label: "COALESCE(MAX(NULLIF(o.routine_label, o.routine_id)), MAX(o.routine_id), 'Not scheduled work')",
      };
    case 'provider':
      return {
        key: providerKey(providerView),
        label: `MAX(COALESCE(${PROVIDER_COLUMNS[providerView]}, 'Unknown provider'))`,
      };
    case 'credential':
      return {
        key: "COALESCE(m.credential_ref_id, o.credential_ref_id, 'unknown')",
        label: "MAX(COALESCE(m.credential_ref_id, o.credential_ref_id, 'Unknown credential'))",
      };
    case 'model':
      return {
        key: "COALESCE(m.returned_model, m.requested_model, o.requested_model, 'unknown')",
        label: "MAX(COALESCE(m.returned_model, m.requested_model, o.requested_model, 'Unknown model'))",
      };
    case 'status':
      return { key: 'o.status', label: 'MAX(o.status)' };
  }
}

export function aggregateSelect(currency: string | null): { sql: string; params: SqlParam[] } {
  const compatibleEstimate = currency
    ? 'CASE WHEN m.estimate_completeness = \'complete\' AND m.estimate_currency = ? THEN m.estimate_amount_micros END'
    : 'CASE WHEN m.estimate_completeness = \'complete\' THEN m.estimate_amount_micros END';
  return {
    sql: `
      COUNT(DISTINCT o.operation_id) AS operation_count,
      COUNT(DISTINCT CASE WHEN o.status = 'completed' THEN o.operation_id END) AS completed_operation_count,
      COUNT(DISTINCT CASE WHEN o.status = 'failed' THEN o.operation_id END) AS failed_operation_count,
      COUNT(DISTINCT CASE WHEN o.status IN ('interrupted', 'incomplete', 'admitted') THEN o.operation_id END) AS incomplete_operation_count,
      COUNT(DISTINCT CASE WHEN m.usage_completeness IN ('complete', 'partial') THEN o.operation_id END) AS metered_operation_count,
      COUNT(DISTINCT CASE WHEN m.estimate_completeness = 'complete' THEN o.operation_id END) AS priced_operation_count,
      COUNT(DISTINCT CASE WHEN o.status = 'completed' AND m.estimate_completeness = 'complete' THEN o.operation_id END) AS completed_priced_operation_count,
      COUNT(DISTINCT o.operation_id) - COUNT(DISTINCT CASE WHEN m.usage_completeness IN ('complete', 'partial') THEN o.operation_id END) AS unknown_usage_operation_count,
      COUNT(DISTINCT o.operation_id) - COUNT(DISTINCT CASE WHEN m.estimate_completeness = 'complete' THEN o.operation_id END) AS unknown_price_operation_count,
      SUM(m.input_tokens) AS input_tokens,
      SUM(m.output_tokens) AS output_tokens,
      SUM(m.cache_read_tokens) AS cache_read_tokens,
      SUM(m.cache_write_tokens) AS cache_write_tokens,
      SUM(m.total_tokens) AS total_tokens,
      SUM(${compatibleEstimate}) AS estimate_amount_micros`,
    params: currency ? [currency] : [],
  };
}

export function mapRollupRow(row: Record<string, unknown>): UsageRollupValues {
  return {
    operationCount: integer(row.operation_count),
    completedOperationCount: integer(row.completed_operation_count),
    failedOperationCount: integer(row.failed_operation_count),
    incompleteOperationCount: integer(row.incomplete_operation_count),
    meteredOperationCount: integer(row.metered_operation_count),
    pricedOperationCount: integer(row.priced_operation_count),
    completedPricedOperationCount: integer(row.completed_priced_operation_count),
    unknownUsageOperationCount: integer(row.unknown_usage_operation_count),
    unknownPriceOperationCount: integer(row.unknown_price_operation_count),
    inputTokens: nullableInteger(row.input_tokens),
    outputTokens: nullableInteger(row.output_tokens),
    cacheReadTokens: nullableInteger(row.cache_read_tokens),
    cacheWriteTokens: nullableInteger(row.cache_write_tokens),
    totalTokens: nullableInteger(row.total_tokens),
    estimateAmountMicros: nullableInteger(row.estimate_amount_micros),
  };
}

function integer(value: unknown): number {
  return value === null || value === undefined ? 0 : Number(value);
}

function nullableInteger(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}
