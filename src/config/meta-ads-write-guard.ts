import { CoreError } from '../core-error.ts';
import {
  canonicalMetaAdsAccountId,
  isMetaAdsWriteTool,
  metaAdsWriteOwnershipTargets,
} from './meta-ads-policy.ts';

// Match Meta's supported Business SDK version. Ownership is a read-only Graph
// check; the requested mutation still goes through the official Ads MCP server.
export const META_ADS_OWNERSHIP_ORIGIN = 'https://graph.facebook.com';
const GRAPH_VERSION = 'v26.0';
const MAX_OWNERSHIP_BYTES = 16_384;
const OWNERSHIP_TIMEOUT_MS = 8_000;
const NON_ACTIVE_CONFIGURED_STATUSES = new Set(['PAUSED', 'DELETED', 'ARCHIVED']);

type MetaAdsEntityType = 'campaign' | 'ad_set' | 'ad';

/** A refusal the model reads as written: it names no token, account or provider detail. */
export class MetaAdsWriteRefusal extends CoreError {}

/** A campaign's new daily budget in USD cents, on its canonical ad account. */
export interface MetaAdsBudgetEdit {
  accountId: string;
  campaignId: string;
  dailyBudget: number;
}

/**
 * What a verified write does. Only a caller that keeps the conversation's
 * staged budget edits gets a stage or publish plan: Meta stages a daily-budget
 * change on an active campaign as a draft, and publishes it on its own call.
 */
export type MetaAdsWritePlan =
  | { kind: 'send' }
  | { kind: 'stage-daily-budget'; edit: MetaAdsBudgetEdit; liveDailyBudget: number }
  | { kind: 'publish-daily-budget'; accountId: string; campaignId: string; liveDailyBudget: number };

const SEND: MetaAdsWritePlan = { kind: 'send' };

export const META_ADS_UNSTAGED_PUBLISH_REFUSAL = 'Chickpea publishes only a budget change this Agent staged in ' +
  'this conversation. Stage the approved change first. Nothing was published.';

interface MetaAdsWriteAccountOwnershipInput {
  name: string;
  argumentsValue: unknown;
  approvedAccountIds: readonly string[];
  authorization: string | null;
  fetch: typeof fetch;
  signal?: AbortSignal;
  /** The caller binds staged budget edits to this conversation, so a stage or publish plan may open. */
  budgetDrafts?: boolean;
}

/**
 * An account argument alone does not prove an entity's owner. Before any
 * entity mutation, verify its actual owner with the same token used for MCP.
 * Readbacks are consumed here and never become model-visible tool results.
 */
export async function assertMetaAdsWriteAccountOwnership(
  input: MetaAdsWriteAccountOwnershipInput,
): Promise<MetaAdsWritePlan> {
  if (!isMetaAdsWriteTool(input.name)) return SEND;
  const targets = metaAdsWriteOwnershipTargets(input.name, input.argumentsValue);
  const args = input.argumentsValue as Record<string, unknown>;
  const activation = input.name === 'ads_activate_entity';
  const publishing = activation && Object.hasOwn(args, 'object_ids');
  if (publishing && !input.budgetDrafts) throw new MetaAdsWriteRefusal(META_ADS_UNSTAGED_PUBLISH_REFUSAL);
  const budgetEntityType = metaAdsBudgetUpdateEntityType(input.name, input.argumentsValue);
  const dailyBudget = input.budgetDrafts ? metaAdsDailyBudgetRequest(input.name, args)?.dailyBudget : undefined;
  const approved = new Set(input.approvedAccountIds.map(canonicalMetaAdsAccountId));
  if (approved.size === 0 || approved.has(undefined)) throw ownershipError();
  const accountValues = ['ad_account_id', 'account_id'].filter((key) => Object.hasOwn(args, key));
  if (accountValues.length > 1) throw ownershipError();
  const rawAccount = accountValues.length === 1 ? args[accountValues[0]!] : undefined;
  const requestedAccount = typeof rawAccount === 'string' ? canonicalMetaAdsAccountId(rawAccount) : undefined;
  if (accountValues.length === 1 && (!requestedAccount || !approved.has(requestedAccount))) {
    throw ownershipError();
  }
  // Pure account-scoped creations have no existing mutable entity to inspect.
  if (targets.length === 0) {
    if (!requestedAccount) throw ownershipError();
    return SEND;
  }
  const authorization = input.authorization;
  if (!authorization || !/^Bearer [^\s\x00-\x1f\x7f]+$/i.test(authorization) ||
      authorization.length > 16_384) throw ownershipError();
  const signal = AbortSignal.any([
    AbortSignal.timeout(OWNERSHIP_TIMEOUT_MS),
    ...(input.signal ? [input.signal] : []),
  ]);
  const read = (id: string, fields: readonly string[]) =>
    readGraphRecord(input.fetch, authorization, id, fields, signal);
  try {
    let plan = SEND;
    for (const id of targets) {
      const record = await read(id, [
        'id', 'account_id',
        ...(budgetEntityType || activation ? ['configured_status'] : []),
        // Only a campaign has an objective: an ad set carries the other fields and could pass for one.
        ...(dailyBudget !== undefined || publishing ? ['daily_budget', 'objective'] : []),
      ]);
      const owner = typeof record.account_id === 'string'
        ? canonicalMetaAdsAccountId(record.account_id) : undefined;
      if (!owner || !approved.has(owner) ||
          (requestedAccount !== undefined && owner !== requestedAccount)) throw ownershipError();
      if (activation) {
        plan = activationPlan(record, args.entity_type as MetaAdsEntityType, owner, id, publishing);
      } else if (budgetEntityType) {
        const live = metaAdsBudgetCents(record.daily_budget);
        if (record.configured_status === 'ACTIVE' && dailyBudget !== undefined && live !== undefined) {
          assertCampaignRecord(record, 'No ad changes were sent.');
          const account = await read(`act_${owner}`, ['id', 'currency']);
          if (account.currency !== 'USD') {
            throw new MetaAdsWriteRefusal("Chickpea changes an active campaign's daily budget only in USD ad " +
              "accounts. Use Ads Manager to change this campaign's budget. No ad changes were sent.");
          }
          if (live === dailyBudget) {
            throw new MetaAdsWriteRefusal(
              `This campaign's daily budget is already ${formatUsdCents(live)}. No ad changes were sent.`,
            );
          }
          plan = { kind: 'stage-daily-budget', edit: { accountId: owner, campaignId: id, dailyBudget }, liveDailyBudget: live };
        } else {
          assertBudgetUpdateIsSafe(record.configured_status, budgetEntityType);
        }
      }
    }
    return plan;
  } catch (error) {
    if (error instanceof MetaAdsWriteRefusal) throw error;
    // Provider errors may contain tokens or unrelated account details.
    throw ownershipError();
  }
}

/**
 * A campaign update whose only field is a positive whole daily budget, as the
 * call states it. Graph decides whether it is staged: only on an active
 * campaign with its own daily budget, in a USD account.
 */
export function metaAdsDailyBudgetRequest(
  name: string,
  argumentsValue: unknown,
): { campaignId: string; dailyBudget: number } | undefined {
  if (name !== 'ads_update_entity' || !isRecord(argumentsValue) || argumentsValue.entity_type !== 'campaign' ||
      typeof argumentsValue.entity_id !== 'string') return undefined;
  const fields = decodedFields(argumentsValue.fields);
  if (!fields || Object.keys(fields).length !== 1 || !Object.hasOwn(fields, 'daily_budget')) return undefined;
  const dailyBudget = metaAdsBudgetCents(fields.daily_budget);
  return dailyBudget === undefined ? undefined : { campaignId: argumentsValue.entity_id, dailyBudget };
}

/** A budget in minor units, as a positive whole number or its digits. Anything else is no budget. */
export function metaAdsBudgetCents(value: unknown): number | undefined {
  const cents = typeof value === 'string' && /^[1-9][0-9]{0,15}$/.test(value) ? Number(value) : value;
  return typeof cents === 'number' && Number.isSafeInteger(cents) && cents > 0 ? cents : undefined;
}

const USD = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

export function formatUsdCents(cents: number): string {
  return USD.format(cents / 100);
}

/**
 * Publishing names the campaign it publishes, so it needs that campaign active:
 * publishing can't turn a paused one on. A plain activation of an active
 * entity changes nothing, and Meta would publish whatever is staged under it
 * unchecked, so it is refused.
 */
function activationPlan(
  record: Record<string, unknown>,
  entityType: MetaAdsEntityType,
  owner: string,
  id: string,
  publishing: boolean,
): MetaAdsWritePlan {
  const status = record.configured_status;
  if (publishing) {
    if (status !== 'ACTIVE') {
      throw new MetaAdsWriteRefusal("Chickpea publishes a staged budget change only for an active campaign, so " +
        "publishing can't turn a paused campaign on. Nothing was published.");
    }
    assertCampaignRecord(record, 'Nothing was published.');
    const live = metaAdsBudgetCents(record.daily_budget);
    if (live === undefined) {
      throw new MetaAdsWriteRefusal("Meta Ads could not read this campaign's daily budget. Nothing was published.");
    }
    return { kind: 'publish-daily-budget', accountId: owner, campaignId: id, liveDailyBudget: live };
  }
  const entity = entityType === 'ad_set' ? 'ad set' : entityType;
  if (status === 'ACTIVE') {
    throw new MetaAdsWriteRefusal(`This ${entity} is already active, so there is nothing to activate. To publish ` +
      'a staged budget change, list the campaign in object_ids. No ad changes were sent.');
  }
  if (typeof status !== 'string' || !NON_ACTIVE_CONFIGURED_STATUSES.has(status)) {
    throw new MetaAdsWriteRefusal(`Meta Ads could not verify whether this ${entity} is active. No ad changes were sent.`);
  }
  return SEND;
}

function metaAdsBudgetUpdateEntityType(
  name: string,
  argumentsValue: unknown,
): MetaAdsEntityType | undefined {
  if (name !== 'ads_update_entity' || !isRecord(argumentsValue)) return undefined;
  const fields = decodedFields(argumentsValue.fields);
  if (!fields || (!Object.hasOwn(fields, 'daily_budget') && !Object.hasOwn(fields, 'lifetime_budget'))) {
    return undefined;
  }
  const entityType = argumentsValue.entity_type;
  return entityType === 'campaign' || entityType === 'ad_set' || entityType === 'ad' ? entityType : undefined;
}

/** An update's fields, sent as an object or as its JSON. */
function decodedFields(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return undefined;
    }
  }
  return isRecord(value) ? value : undefined;
}

function assertBudgetUpdateIsSafe(status: unknown, entityType: MetaAdsEntityType): void {
  const entity = entityType === 'ad_set' ? 'ad set' : entityType;
  if (status === 'ACTIVE') {
    throw new MetaAdsWriteRefusal(
      `Meta's update service may pause an active ${entity} during budget changes. ` +
      `Use Ads Manager to change this ${entity}'s budget. No ad changes were sent.`,
    );
  }
  if (typeof status !== 'string' || !NON_ACTIVE_CONFIGURED_STATUSES.has(status)) {
    throw new MetaAdsWriteRefusal(
      `Meta Ads could not verify whether this ${entity} is active. ` +
      `Use Ads Manager to change this ${entity}'s budget. No ad changes were sent.`,
    );
  }
}

/** One Graph object's fields, read with the MCP token, bounded, and only if Graph answers for that exact ID. */
async function readGraphRecord(
  fetchGraph: typeof fetch,
  authorization: string,
  id: string,
  fields: readonly string[],
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  if (!/^(?:act_)?[0-9]{1,32}$/.test(id)) throw ownershipError();
  const url = new URL(`${META_ADS_OWNERSHIP_ORIGIN}/${GRAPH_VERSION}/${id}`);
  url.searchParams.set('fields', fields.join(','));
  const response = await fetchGraph(new Request(url, {
    method: 'GET',
    headers: { Authorization: authorization, Accept: 'application/json' },
    // workerd accepts manual/follow only; the guarded fetch and checks below reject redirects.
    redirect: 'manual',
    signal,
  }));
  if (!response.ok || response.redirected ||
      (response.url && response.url !== url.href)) {
    await response.body?.cancel().catch(() => undefined);
    throw ownershipError();
  }
  const value = await readOwnershipResponse(response);
  if (!isRecord(value) || value.id !== id) throw ownershipError();
  return value;
}

async function readOwnershipResponse(response: Response): Promise<unknown> {
  if (!response.body) throw ownershipError();
  const declaredLength = response.headers.get('content-length');
  if (declaredLength && Number(declaredLength) > MAX_OWNERSHIP_BYTES) {
    await response.body.cancel().catch(() => undefined);
    throw ownershipError();
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_OWNERSHIP_BYTES) throw ownershipError();
      chunks.push(value);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

function assertCampaignRecord(record: Record<string, unknown>, outcome: string): void {
  if (typeof record.objective !== 'string' || record.objective.length === 0) {
    throw new MetaAdsWriteRefusal(`Meta Ads could not verify that this ID is a campaign. ${outcome}`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function ownershipError(): Error {
  return new Error('Meta Ads could not verify that the target belongs to the selected ad account. No ad changes were sent.');
}
