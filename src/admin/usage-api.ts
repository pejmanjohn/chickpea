import { createHash } from 'node:crypto';

import { Hono, type Context } from 'hono';

import { platformBilling } from '../config/platform-billing.ts';
import { customerProvider } from '../usage/customer-model.ts';
import { UsageStateError } from '../usage/store.ts';
import { COMPOSIO_CONNECTOR_PRICE_VERSION } from '../usage/connectors/pricing.ts';
import { USAGE_PROVIDER_GUIDANCE } from '../usage/provider-guidance.ts';
import { isWebConversationId, webConversationIdsIn } from '../slack/web-conversation-id.ts';
import { RELEASE_PRICE_CATALOGS } from '../usage/pricing/catalog.ts';
import { estimateByTokenType } from '../usage/pricing/estimate.ts';
import type {
  UsageFilters,
  UsageGroupBy,
  UsageOperationKind,
  UsageOperationStatus,
  UsageOperation,
  UsageOperationDetail,
  UsageQuery,
  UsageStore,
} from '../usage/types.ts';
import { webChatAdminPath } from '../web-chat/links.ts';
import type { WorkStore } from '../work/types.ts';

interface UsageAdminApiOptions {
  store: (c: Context) => UsageStore;
  work?: (c: Context) => WorkStore;
  /**
   * Current Channel display names keyed by `channelLabelKey`. Usage rows keep
   * the label recorded at the time; display prefers the current name so a
   * renamed Slack Channel reads the same everywhere in Admin.
   */
  channelLabels?: (c: Context) => Promise<ReadonlyMap<string, string>>;
  /** The message a delivered routine run posted. */
  routineMessage?: (c: Context, routineRunId: string) => Promise<Omit<SlackMessage, 'workspaceId'> | undefined>;
  /** Slack's own permalink, which carries the workspace domain and the thread. */
  slackPermalink?: (c: Context, message: SlackMessage) => Promise<string | undefined>;
  agentNames: (c: Context) => Promise<ReadonlyMap<string, string>>;
  /** Display names keyed by Chickpea membership ID. */
  personNames: (c: Context) => Promise<ReadonlyMap<string, string> | null>;
  /** The signed-in person's membership; undefined for a token. A web chat run links to the chat only for its own person. */
  viewerMembershipId?: (c: Context) => string | undefined;
}

export interface SlackMessage {
  workspaceId: string;
  channelId: string;
  messageTs: string;
  threadTs?: string;
}

// Turns admitted before `slackMessageTs` existed carry the message ts in their ID.
const TURN_OPERATION_ID = /^msg:([A-Z0-9]+):(\d{1,12}\.\d{1,9})(?::ask-[^:]+)?$/;

export function channelLabelKey(workspaceId: string, channelId: string): string {
  return `${workspaceId}\u0000${channelId}`;
}

const CUSTOMER_USAGE_OPERATION_KINDS = [
  'interactive_turn',
  'routine_run',
  'test_turn',
] satisfies UsageOperationKind[];

export function createUsageAdminApi(options: UsageAdminApiOptions): Hono {
  const app = new Hono();

  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    await next();
  });

  app.get('/usage/summary', async (c) => {
    try {
      const query = parseCustomerUsageQuery(c, true);
      return c.json(redactAggregateLabels(
        await options.store(c).summarize(query),
        query.groupBy,
      ));
    } catch (error) {
      return usageError(c, error);
    }
  });

  app.get('/usage/overview', async (c) => {
    try {
      const query = parseCustomerUsageQuery(c, true);
      const duration = query.to - query.from;
      const previousFrom = Math.max(0, query.from - duration);
      const [current, previous] = await Promise.all([
        options.store(c).summarize(query),
        options.store(c).summarize({
          ...query,
          from: previousFrom,
          to: query.from,
        }),
      ]);
      return c.json({
        current: redactAggregateLabels(current, query.groupBy),
        previous: redactAggregateLabels(previous, query.groupBy),
      });
    } catch (error) {
      return usageError(c, error);
    }
  });

  app.get('/usage/connectors', async (c) => {
    try {
      const workspaceId = c.req.query('workspace');
      const agentId = c.req.query('agent');
      const toolkit = c.req.query('toolkit');
      return c.json(await options.store(c).summarizeConnectorUsage({
        from: numberQuery(c, 'from'),
        to: numberQuery(c, 'to'),
        excludePrivateRoutines: true,
        ...(workspaceId ? { workspaceId } : {}),
        ...(agentId ? { agentId } : {}),
        ...(toolkit ? { toolkit } : {}),
      }));
    } catch (error) {
      return usageError(c, error);
    }
  });

  app.get('/usage/metadata', async (c) => {
    try {
      const store = options.store(c);
      const [credentials, retention, lifecycleEvents] = await Promise.all([
        store.listCredentials(),
        store.getRetentionStatus(),
        store.listUsageAuditEvents(50),
      ]);
      return c.json({
        generatedAt: Date.now(),
        contract: {
          usageSource: 'model_response_aggregate',
          monetarySource: 'chickpea_list_price_estimate',
          providerBillingIncluded: false,
          limitsManagedByChickpea: false,
        },
        guidance: USAGE_PROVIDER_GUIDANCE,
        catalogs: RELEASE_PRICE_CATALOGS.map((catalog) => ({
          id: catalog.id,
          providerId: catalog.providerId,
          sourceUrl: catalog.sourceUrl,
          effectiveFrom: catalog.effectiveFrom,
          reviewedAt: catalog.reviewedAt,
          currency: catalog.currency,
          models: catalog.rates.map((rate) => rate.modelId),
        })),
        connectorCatalogs: [{
          id: COMPOSIO_CONNECTOR_PRICE_VERSION.id,
          providerId: COMPOSIO_CONNECTOR_PRICE_VERSION.providerId,
          sourceUrl: COMPOSIO_CONNECTOR_PRICE_VERSION.sourceUrl,
          effectiveFrom: COMPOSIO_CONNECTOR_PRICE_VERSION.effectiveFrom,
          reviewedAt: COMPOSIO_CONNECTOR_PRICE_VERSION.reviewedAt,
          currency: COMPOSIO_CONNECTOR_PRICE_VERSION.currency,
          components: COMPOSIO_CONNECTOR_PRICE_VERSION.components,
        }],
        credentials,
        retention,
        lifecycleEvents,
      });
    } catch (error) {
      return usageError(c, error);
    }
  });

  app.get('/usage/report', async (c) => {
    try {
      const report = platformBilling() && await (await hostedUsage()).hostedUsageReport(c, options);
      return report ? c.json(report) : c.json({ error: 'not_found' }, 404);
    } catch (error) {
      return usageError(c, error);
    }
  });

  app.get('/usage/operations', async (c) => {
    try {
      const page = await options.store(c).listOperations(
        await withWebCursor(options.store(c), parseCustomerUsageQuery(c, false)),
      );
      const visibility = await usageRunVisibility(options.work?.(c), page.items);
      const channelLabels = await currentChannelLabels(options, c, page.items, visibility);
      const hosted = platformBilling() && await (await hostedUsage()).hostedActivity(
        c, options, page.items, (detail) => visibility.get(detail.operation.runId ?? '') === true);
      return c.json({
        items: await Promise.all(page.items.map(async (detail, index) => ({
          ...usageDetailProjection(
            detail,
            visibility.get(detail.operation.runId ?? '') ?? false,
            channelLabels,
            await hasSlackMessage(options, c, detail),
            options.viewerMembershipId?.(c),
          ),
          ...(hosted ? { hosted: hosted[index] } : {}),
        }))),
        nextCursor: page.nextCursor ? encodeCursor(withoutWebIds(page.nextCursor)) : null,
      });
    } catch (error) {
      return usageError(c, error);
    }
  });

  app.get('/usage/operations/:operationId', async (c) => {
    try {
      const detail = await options.store(c).getOperation(c.req.param('operationId'));
      if (!detail) return c.json({ error: 'usage_operation_not_found' }, 404);
      if (privateRoutineUsage(detail)) {
        return c.json({ error: 'usage_operation_not_found' }, 404);
      }
      const visibility = await usageRunVisibility(options.work?.(c), [detail]);
      const channelLabels = await currentChannelLabels(options, c, [detail], visibility);
      return c.json(usageDetailProjection(
        detail,
        visibility.get(detail.operation.runId ?? '') ?? false,
        channelLabels,
        await hasSlackMessage(options, c, detail),
        options.viewerMembershipId?.(c),
      ));
    } catch (error) {
      return usageError(c, error);
    }
  });

  app.get('/usage/operations/:operationId/slack-message', async (c) => {
    try {
      const detail = await options.store(c).getOperation(c.req.param('operationId'));
      const message = detail && !privateRoutineUsage(detail)
        ? await slackMessage(options, c, detail.operation)
        : undefined;
      if (!message) return c.json({ error: 'slack_message_not_found' }, 404);
      const permalink = await options.slackPermalink?.(c, message).catch(() => undefined);
      return c.redirect(slackMessageUrl(permalink, message), 302);
    } catch (error) {
      return usageError(c, error);
    }
  });

  return app;
}

/** The hosted report loads on first use, out of Worker startup. */
function hostedUsage(): Promise<typeof import('./usage-report.ts')> {
  return import('./usage-report.ts');
}

function redactAggregateLabels<T extends { groups: Array<{ key: string; label: string | null }> }>(
  report: T,
  groupBy: UsageGroupBy | undefined,
): T {
  if (!groupBy || !['workspace', 'agent', 'channel', 'routine'].includes(groupBy)) return report;
  return {
    ...report,
    groups: report.groups.map((group) => ({ ...group, label: null })),
  };
}

function usageDetailProjection(
  detail: UsageOperationDetail,
  publicLabels: boolean,
  channelLabels: ReadonlyMap<string, string>,
  linked: boolean,
  viewerMembershipId: string | undefined,
): Record<string, unknown> {
  const slackMessagePath = linked
    ? `/admin/api/usage/operations/${encodeURIComponent(detail.operation.operationId)}/slack-message`
    : null;
  const projected = publicLabels
    ? publicUsageDetail(detail, channelLabels, slackMessagePath)
    : redactedUsageDetail(detail, slackMessagePath);
  const { operation } = detail;
  if (!isWebConversationId(operation.channelId)) return projected;
  const own = viewerMembershipId !== undefined && operation.requesterMembershipId === viewerMembershipId;
  return withoutWebIds({
    ...projected,
    operation: {
      ...projected.operation as Record<string, unknown>,
      channelId: null,
      webChat: true,
      webChatPath: own && operation.agentId ? webChatAdminPath(operation.agentId) : null,
    },
  });
}

/**
 * A web turn's ids are built from its conversation's id, which stays on the
 * server. Every string that holds one leaves as a digest. A cursor that holds
 * one is found again by `withWebCursor`; the by-id route does not take one.
 */
function withoutWebIds<T>(value: T): T {
  if (typeof value === 'string') {
    return (webConversationIdsIn(value).length
      ? `${WEB_ROW}${createHash('sha256').update(value).digest('base64url').slice(0, 22)}`
      : value) as T;
  }
  if (Array.isArray(value)) return value.map(withoutWebIds) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, withoutWebIds(entry)])) as T;
  }
  return value;
}

const WEB_ROW = 'web_';

/** The page after a web chat row: its cursor names the row by digest, so find the row that started then. */
async function withWebCursor(store: UsageStore, query: UsageQuery): Promise<UsageQuery> {
  const { cursor } = query;
  if (!cursor?.operationId.startsWith(WEB_ROW)) return query;
  const { items } = await store.listOperations({
    from: cursor.startedAt, to: cursor.startedAt + 1, limit: 100, excludePrivateRoutines: true,
  });
  const row = items.find(({ operation }) => withoutWebIds(operation.operationId) === cursor.operationId);
  if (!row) throw new UsageStateError('usage_query_invalid', 'Invalid usage cursor.');
  return { ...query, cursor: { ...cursor, operationId: row.operation.operationId } };
}

async function hasSlackMessage(
  options: UsageAdminApiOptions,
  c: Context,
  detail: UsageOperationDetail,
): Promise<boolean> {
  if (privateRoutineUsage(detail)) return false;
  try {
    return (await slackMessage(options, c, detail.operation)) !== undefined;
  } catch {
    return false;
  }
}

async function slackMessage(
  options: UsageAdminApiOptions,
  c: Context,
  operation: UsageOperation,
): Promise<SlackMessage | undefined> {
  const { workspaceId, channelId } = operation;
  if (!workspaceId) return undefined;
  if (operation.operationKind === 'routine_run') {
    const posted = operation.routineRunId
      ? await options.routineMessage?.(c, operation.routineRunId)
      : undefined;
    return posted ? { workspaceId, ...posted } : undefined;
  }
  if (operation.operationKind !== 'interactive_turn' || !channelId) return undefined;
  // A web chat's messages are not in Slack: nothing to link, and no permalink to ask for.
  if (isWebConversationId(channelId)) return undefined;
  if (operation.slackMessageTs) {
    return {
      workspaceId,
      channelId,
      messageTs: operation.slackMessageTs,
      ...(operation.slackThreadTs ? { threadTs: operation.slackThreadTs } : {}),
    };
  }
  const messageTs = earlierTurnMessageTs(operation.operationId, channelId);
  return messageTs ? { workspaceId, channelId, messageTs } : undefined;
}

function earlierTurnMessageTs(operationId: string, channelId: string): string | null {
  const match = TURN_OPERATION_ID.exec(operationId);
  return match?.[1] === channelId ? match[2]! : null;
}

function slackMessageUrl(permalink: string | undefined, message: SlackMessage): string {
  if (permalink) {
    try {
      const url = new URL(permalink);
      if (url.protocol === 'https:' && url.hostname.endsWith('.slack.com')) return url.toString();
    } catch {
      // Fall through to the link built from the stored coordinate.
    }
  }
  const channel = encodeURIComponent(message.channelId);
  const link = `https://slack.com/archives/${channel}/p${message.messageTs.replace('.', '')}`;
  // A reply's link opens its thread only when it names the thread root.
  return message.threadTs && message.threadTs !== message.messageTs
    ? `${link}?thread_ts=${message.threadTs}&cid=${channel}`
    : link;
}

async function currentChannelLabels(
  options: UsageAdminApiOptions,
  c: Context,
  details: UsageOperationDetail[],
  visibility: ReadonlyMap<string, boolean>,
): Promise<ReadonlyMap<string, string>> {
  // Only public Channel rows show a Channel label.
  const needed = details.some(({ operation }) =>
    operation.conversationKind === 'named_channel' && operation.channelId &&
    visibility.get(operation.runId ?? '') === true);
  if (!options.channelLabels || !needed) return new Map();
  try {
    return await options.channelLabels(c);
  } catch {
    // Recorded labels remain a complete display when current names are unavailable.
    return new Map();
  }
}

function privateRoutineUsage(detail: UsageOperationDetail): boolean {
  return detail.operation.operationKind === 'routine_run' &&
    detail.operation.conversationKind === 'direct_message';
}

function publicUsageDetail(
  detail: UsageOperationDetail,
  channelLabels: ReadonlyMap<string, string>,
  slackMessagePath: string | null,
): Record<string, unknown> {
  return {
    projection: 'public',
    operation: publicUsageOperation(detail, channelLabels, slackMessagePath),
    measurements: usageMeasurements(detail),
  };
}

function redactedUsageDetail(
  detail: UsageOperationDetail,
  slackMessagePath: string | null,
): Record<string, unknown> {
  return {
    projection: 'redacted',
    operation: redactedUsageOperation(detail, slackMessagePath),
    measurements: usageMeasurements(detail),
  };
}

function usageMeasurements(detail: UsageOperationDetail) {
  return detail.measurements.map((measurement) => ({
    ...measurement,
    providerRoute: customerProvider(measurement.providerRoute),
    requestedProvider: customerProvider(measurement.requestedProvider),
    returnedProvider: customerProvider(measurement.returnedProvider),
    estimateByTokenType: estimateByTokenType(measurement),
  }));
}

function usageOperationBase(
  detail: UsageOperationDetail,
  slackMessagePath: string | null,
): Record<string, unknown> {
  const operation = detail.operation;
  return {
    operationId: operation.operationId,
    runId: operation.runId ?? null,
    operationKind: operation.operationKind,
    sourceId: operation.sourceId,
    status: operation.status,
    startedAt: operation.startedAt,
    finishedAt: operation.finishedAt,
    installationId: operation.installationId,
    workspaceId: operation.workspaceId,
    agentId: operation.agentId,
    channelId: operation.channelId,
    conversationKind: operation.conversationKind,
    routineId: operation.routineId,
    routineRunId: operation.routineRunId,
    slackMessagePath,
    requestedProvider: customerProvider(operation.requestedProvider),
    requestedModel: operation.requestedModel,
    credentialRefId: operation.credentialRefId,
    credentialVersion: operation.credentialVersion,
    coverage: operation.coverage,
    telemetrySchemaVersion: operation.telemetrySchemaVersion,
    createdAt: operation.createdAt,
    updatedAt: operation.updatedAt,
  };
}

function publicUsageOperation(
  detail: UsageOperationDetail,
  channelLabels: ReadonlyMap<string, string>,
  slackMessagePath: string | null,
): Record<string, unknown> {
  const operation = detail.operation;
  const currentChannelLabel = operation.conversationKind === 'named_channel' && operation.workspaceId && operation.channelId
    ? channelLabels.get(channelLabelKey(operation.workspaceId, operation.channelId))
    : undefined;
  return {
    ...usageOperationBase(detail, slackMessagePath),
    agentLabel: operation.agentLabel,
    channelLabel: currentChannelLabel ?? operation.channelLabel,
    routineLabel: detail.operation.routineLabel,
  };
}

function redactedUsageOperation(
  detail: UsageOperationDetail,
  slackMessagePath: string | null,
): Record<string, unknown> {
  return {
    ...usageOperationBase(detail, slackMessagePath),
    agentLabel: null,
    channelLabel: null,
    routineLabel: null,
  };
}

async function usageRunVisibility(
  store: WorkStore | undefined,
  details: UsageOperationDetail[],
): Promise<Map<string, boolean>> {
  const runIds = [...new Set(details.flatMap((detail) =>
    detail.operation.runId ? [detail.operation.runId] : [],
  ))];
  if (!store || runIds.length === 0) return new Map();
  try {
    const visibilities = await store.getRunVisibilities(
      runIds as Parameters<WorkStore['getRunVisibilities']>[0],
    );
    return new Map(visibilities.map((item) => [item.runId, item.public]));
  } catch {
    return new Map();
  }
}

function parseCustomerUsageQuery(c: Context, includeGroup: boolean): UsageQuery {
  const from = numberQuery(c, 'from');
  const to = numberQuery(c, 'to');
  const limit = optionalNumberQuery(c, 'limit');
  const groupBy = includeGroup ? c.req.query('groupBy') : undefined;
  const currency = c.req.query('currency');
  const cursor = c.req.query('cursor');
  const filters: UsageFilters = {
    workKind: [...CUSTOMER_USAGE_OPERATION_KINDS],
  };
  assignCsv(filters, 'workspace', c.req.query('workspace'));
  assignCsv(filters, 'agent', c.req.query('agent'));
  assignCsv(filters, 'channel', c.req.query('channel'));
  assignCsv(filters, 'routine', c.req.query('routine'));
  assignCsv(filters, 'provider', c.req.query('provider'));
  assignCsv(filters, 'credential', c.req.query('credential'));
  assignCsv(filters, 'model', c.req.query('model'));
  assignCsv(filters, 'status', c.req.query('status'));
  return {
    from,
    to,
    excludePrivateRoutines: true,
    providerView: 'vendor',
    ...(limit === undefined ? {} : { limit }),
    ...(groupBy === undefined ? {} : { groupBy: groupBy as UsageGroupBy }),
    ...(currency === undefined ? {} : { currency }),
    ...(cursor === undefined ? {} : { cursor: decodeCursor(cursor) }),
    ...(Object.keys(filters).length === 0 ? {} : { filters }),
  };
}

function numberQuery(c: Context, name: string): number {
  const value = c.req.query(name);
  if (value === undefined || !/^\d+$/.test(value)) {
    throw new UsageStateError('usage_query_invalid', `Missing or invalid ${name}.`);
  }
  return Number(value);
}

function optionalNumberQuery(c: Context, name: string): number | undefined {
  const value = c.req.query(name);
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) {
    throw new UsageStateError('usage_query_invalid', `Invalid ${name}.`);
  }
  return Number(value);
}

function assignCsv<K extends keyof UsageFilters>(
  filters: UsageFilters,
  key: K,
  raw: string | undefined,
): void {
  if (raw === undefined) return;
  const values = raw.split(',').filter(Boolean);
  Object.assign(filters, { [key]: values as string[] | UsageOperationKind[] | UsageOperationStatus[] });
}

function encodeCursor(cursor: { startedAt: number; operationId: string }): string {
  return `${cursor.startedAt}:${cursor.operationId}`;
}

function decodeCursor(raw: string): { startedAt: number; operationId: string } {
  const separator = raw.indexOf(':');
  if (separator <= 0) {
    throw new UsageStateError('usage_query_invalid', 'Invalid usage cursor.');
  }
  const startedAt = Number(raw.slice(0, separator));
  const operationId = raw.slice(separator + 1);
  return { startedAt, operationId };
}

function usageError(c: Context, error: unknown): Response {
  if (error instanceof UsageStateError) {
    if (error.code === 'usage_operation_not_found') {
      return c.json({ error: error.code }, 404);
    }
    if (error.code === 'usage_query_invalid' || error.code === 'usage_invalid_input') {
      return c.json({ error: error.code }, 400);
    }
    return c.json({ error: error.code }, 409);
  }
  console.error('[chickpea] usage admin API failure');
  return c.json({ error: 'usage_unavailable' }, 503);
}
