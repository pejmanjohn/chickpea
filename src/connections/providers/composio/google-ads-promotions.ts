import { isRecord } from '../../../security/content-validation.ts';
import { ManagedProviderRequestError } from '../../managed-errors.ts';
import type { ComposioAnswer, ComposioCallContext, ComposioCalls, ComposioCapability } from '../composio.ts';
import {
  PROMOTION_LINK_LIMIT,
  PromotionRefusal,
  accountToday,
  addDays,
  compareIds,
  count,
  googleAdsCustomerId,
  googleAdsRefusals,
  isCalendarDate,
  normalizeCampaignIds,
  normalizePlanId,
  normalizePlanRequest,
  planPromotions,
  promotionTiming,
  refusalMessage,
  removeLink,
  type CampaignFact,
  type LinkFact,
  type PlannedOperation,
  type PlannedPromotions,
  type PromotionAssetFact,
  type PromotionPlanRequest,
  type PromotionSnapshot,
  type PromotionTiming,
} from './google-ads-promotion-plan.ts';
import {
  googleAdsField,
  googleAdsInt64,
  googleAdsMatchedNothing,
  googleAdsRecord,
  googleAdsRows,
  googleAdsString,
} from './google-ads-rows.ts';

/**
 * The Google Ads promotion capabilities: a report, a plan, the scheduling of an approved plan in one
 * atomic batch with a readback, and an undo. The provider loads this module on first use.
 */

const GAQL = 'GOOGLEADS_SEARCH_STREAM_GAQL';
const BATCH = 'GOOGLEADS_BATCH_MUTATE';
const PLAN_LINK_LIMIT = 10_000;
const PLAN_ASSET_LIMIT = 1_000;
const REPORT_ROW_LIMIT = 5_000;
const UNSCHEDULE_LINK_LIMIT = 1_000;
const REPORT_CAMPAIGNS = 200;
const REPORT_PROMOTIONS = 100;
const REPORT_CAMPAIGNS_PER_PROMOTION = 50;
const ASSET_FIELDS = [
  'asset.id', 'asset.final_urls', 'asset.promotion_asset.promotion_target', 'asset.promotion_asset.percent_off',
  'asset.promotion_asset.money_amount_off.amount_micros', 'asset.promotion_asset.money_amount_off.currency_code',
  'asset.promotion_asset.promotion_code', 'asset.promotion_asset.orders_over_amount.amount_micros',
  'asset.promotion_asset.occasion', 'asset.promotion_asset.language_code', 'asset.promotion_asset.start_date',
  'asset.promotion_asset.end_date', 'asset.promotion_asset.redemption_start_date',
  'asset.promotion_asset.redemption_end_date', 'asset.promotion_asset.discount_modifier',
].join(', ');
const PROMOTION_LINKS = "FROM campaign_asset WHERE campaign_asset.field_type = 'PROMOTION'";

const unchanged = (data: Record<string, unknown>) => data;

export const GOOGLE_ADS_PROMOTION_CAPABILITIES: Readonly<Record<string, ComposioCapability>> = {
  'ads.promotions.report': {
    toolkit: 'googleads',
    tool: GAQL,
    arguments: (input) => ({ ...reportRequest(input) }),
    sanitize: unchanged,
    run: runReport,
  },
  'ads.promotions.plan': {
    toolkit: 'googleads',
    tool: GAQL,
    arguments: (input) => ({ ...normalizePlanRequest(input) }),
    sanitize: unchanged,
    run: async (input, calls) => ({ data: { ...(await snapshotPlan(normalizePlanRequest(input), calls)).plan } }),
  },
  'ads.promotions.schedule': {
    toolkit: 'googleads',
    tool: BATCH,
    arguments: (input) => ({ ...normalizePlanRequest(input), planId: normalizePlanId(input.planId) }),
    sanitize: unchanged,
    run: runSchedule,
  },
  'ads.promotions.unschedule': {
    toolkit: 'googleads',
    tool: BATCH,
    arguments: (input) => ({ ...unscheduleRequest(input) }),
    sanitize: unchanged,
    run: runUnschedule,
  },
};

export function gaqlArguments(customerId: string, query: string): Record<string, unknown> {
  return { customer_id: customerId, query, summary_row_setting: 'NO_SUMMARY_ROW' };
}

const idList = (ids: readonly string[]) => ids.join(', ');

export const promotionQueries = {
  customer: () => 'SELECT customer.id, customer.currency_code, customer.time_zone FROM customer LIMIT 1',
  campaigns: (campaignIds: string[]) =>
    `SELECT campaign.id, campaign.name, campaign.status FROM campaign WHERE campaign.id IN (${idList(campaignIds)}) ` +
    `LIMIT ${campaignIds.length}`,
  /** Every non-removed link on the named campaigns, with its asset, for a plan. */
  planLinks: (campaignIds: string[]) =>
    `SELECT campaign.id, campaign_asset.resource_name, campaign_asset.status, ${ASSET_FIELDS} ${PROMOTION_LINKS} ` +
    `AND campaign_asset.status != 'REMOVED' AND campaign.id IN (${idList(campaignIds)}) LIMIT ${PLAN_LINK_LIMIT}`,
  /** Promotions ending within the requested end dates, as any promotion identical to a requested one does. GAQL refuses IN on this date. */
  planAssets: (endDates: string[]) =>
    `SELECT ${ASSET_FIELDS} FROM asset WHERE asset.type = 'PROMOTION' ` +
    `AND asset.promotion_asset.end_date BETWEEN '${endDates[0]}' AND '${endDates.at(-1)}' LIMIT ${PLAN_ASSET_LIMIT}`,
  readbackLinks: (campaignIds: string[]) =>
    `SELECT campaign.id, campaign_asset.resource_name, campaign_asset.status, asset.id ${PROMOTION_LINKS} ` +
    `AND campaign_asset.status != 'REMOVED' AND campaign.id IN (${idList(campaignIds)}) LIMIT ${PLAN_LINK_LIMIT}`,
  reportLinks: (campaignIds: string[] | undefined) =>
    `SELECT campaign.id, campaign.name, campaign.status, campaign_asset.resource_name, campaign_asset.status, ` +
    `${ASSET_FIELDS} ${PROMOTION_LINKS} AND campaign_asset.status = 'ENABLED' AND campaign.status != 'REMOVED'` +
    `${campaignIds ? ` AND campaign.id IN (${idList(campaignIds)})` : ''} LIMIT ${REPORT_ROW_LIMIT}`,
  asset: (assetId: string) =>
    `SELECT asset.id, asset.type, asset.promotion_asset.promotion_target FROM asset WHERE asset.id = ${assetId} LIMIT 1`,
  assetLinks: (assetId: string, campaignIds: string[] | undefined) =>
    `SELECT campaign.id, campaign.status, campaign_asset.resource_name, campaign_asset.status, asset.id ${PROMOTION_LINKS} ` +
    `AND campaign_asset.status = 'ENABLED' AND campaign.status != 'REMOVED' AND asset.id = ${assetId}` +
    `${campaignIds ? ` AND campaign.id IN (${idList(campaignIds)})` : ''} LIMIT ${UNSCHEDULE_LINK_LIMIT}`,
};

/** In a check, Google validates the whole batch and applies none of it (validate_only). */
export function batchArguments(
  customerId: string,
  operations: PlannedOperation[],
  context: ComposioCallContext,
): Record<string, unknown> {
  return {
    customer_id: customerId,
    mutate_operations: operations.map(({ payload }) => payload),
    partial_failure: false,
    validate_only: context.mode === 'check',
    response_content_type: 'MUTABLE_RESOURCE',
  };
}

const CHECKED = 'Nothing was changed, because this is a practice run.';

function refusal(message: string): ManagedProviderRequestError {
  return new ManagedProviderRequestError('validation_failed', message, {
    remoteCallCount: 0, providerToolCallCount: 0, capabilityToolDispatched: false, definiteFailure: true,
  });
}

async function readRows(
  calls: ComposioCalls,
  customerId: string,
  query: string,
  key: string,
  limit?: number,
): Promise<Record<string, unknown>[]> {
  const data = await calls.read(GAQL, gaqlArguments(customerId, query));
  const rows = googleAdsRows(data, key);
  if (!rows.length && !googleAdsMatchedNothing(data)) {
    throw refusal('Google Ads answered in a form Chickpea cannot read, so nothing was planned or changed');
  }
  if (limit !== undefined && rows.length >= limit) {
    throw refusal(`Google Ads holds more promotion records here than one read covers (${limit}), so nothing was planned or changed; plan fewer promotions or campaigns at once`);
  }
  return rows;
}

async function readAccount(calls: ComposioCalls, customerId: string) {
  const customer = googleAdsRecord(
    (await readRows(calls, customerId, promotionQueries.customer(), 'customer'))[0], 'customer',
  );
  const timeZone = googleAdsString(customer, 'timeZone');
  const currencyCode = googleAdsString(customer, 'currencyCode');
  let today: string | undefined;
  try {
    today = timeZone ? accountToday(timeZone, Date.now()) : undefined;
  } catch {
    today = undefined;
  }
  if (!timeZone || !today || !currencyCode || !/^[A-Z]{3}$/.test(currencyCode)) {
    throw refusal('Google Ads did not report this account\'s time zone and currency, so nothing was planned or changed');
  }
  return { timeZone, today, currencyCode };
}

function campaignFact(row: Record<string, unknown>): CampaignFact | undefined {
  const campaign = googleAdsRecord(row, 'campaign');
  const campaignId = googleAdsInt64(googleAdsField(campaign, 'id'));
  const status = googleAdsString(campaign, 'status');
  if (!campaignId || !status) return undefined;
  return { campaignId, name: googleAdsString(campaign, 'name') ?? '', status };
}

function linkFact(row: Record<string, unknown>, customerId: string): LinkFact | undefined {
  const campaignId = googleAdsInt64(googleAdsField(googleAdsRecord(row, 'campaign'), 'id'));
  const assetId = googleAdsInt64(googleAdsField(googleAdsRecord(row, 'asset'), 'id'));
  const link = googleAdsRecord(row, 'campaignAsset');
  const resourceName = googleAdsString(link, 'resourceName');
  const status = googleAdsString(link, 'status');
  if (!campaignId || !assetId || !status ||
      resourceName !== `customers/${customerId}/campaignAssets/${campaignId}~${assetId}~PROMOTION`) return undefined;
  return { campaignId, assetId, resourceName, enabled: status === 'ENABLED' };
}

function linkFacts(rows: Record<string, unknown>[], customerId: string): LinkFact[] {
  return rows.map((row) => {
    const link = linkFact(row, customerId);
    if (!link) throw refusal('Google Ads answered a promotion link Chickpea cannot read, so nothing was planned or changed');
    return link;
  });
}

const nonZero = (value: string | undefined) => value && !/^-?0+$/.test(value) ? Number(value) : undefined;

export function promotionAssetFact(row: Record<string, unknown>): PromotionAssetFact | undefined {
  const asset = googleAdsRecord(row, 'asset');
  const assetId = googleAdsInt64(googleAdsField(asset, 'id'));
  if (!assetId) return undefined;
  const promotion = googleAdsRecord(asset, 'promotionAsset');
  const urls = googleAdsField(asset, 'finalUrls');
  const money = googleAdsRecord(promotion, 'moneyAmountOff');
  const percentOffMicros = nonZero(googleAdsInt64(googleAdsField(promotion, 'percentOff')));
  const amountMicros = nonZero(googleAdsInt64(googleAdsField(money, 'amountMicros')));
  const currencyCode = googleAdsString(money, 'currencyCode');
  const modifier = googleAdsString(promotion, 'discountModifier');
  const occasion = googleAdsString(promotion, 'occasion');
  const dates: Partial<Record<'startDate' | 'endDate' | 'redemptionStartDate' | 'redemptionEndDate', string>> = {};
  let unreadableDate = false;
  for (const name of ['startDate', 'endDate', 'redemptionStartDate', 'redemptionEndDate'] as const) {
    const value = googleAdsString(promotion, name);
    if (value === undefined) continue;
    if (isCalendarDate(value)) dates[name] = value;
    else unreadableDate = true;
  }
  const discount = percentOffMicros !== undefined && amountMicros === undefined
    ? { kind: 'percent' as const, percentOffMicros }
    : amountMicros !== undefined && percentOffMicros === undefined && currencyCode
    ? { kind: 'money' as const, amountMicros, currencyCode }
    : undefined;
  const minimumOrder = nonZero(googleAdsInt64(googleAdsField(googleAdsRecord(promotion, 'ordersOverAmount'), 'amountMicros')));
  return {
    assetId,
    ...definedEntries({
      promotionTarget: googleAdsString(promotion, 'promotionTarget'),
      discount,
      promotionCode: googleAdsString(promotion, 'promotionCode'),
      occasion: occasion === 'UNSPECIFIED' ? undefined : occasion,
      languageCode: googleAdsString(promotion, 'languageCode'),
    }),
    ...dates,
    finalUrls: Array.isArray(urls) ? urls.filter((url): url is string => typeof url === 'string') : [],
    foreign: !promotion || unreadableDate || !discount || minimumOrder !== undefined ||
      (modifier !== undefined && modifier !== 'UNSPECIFIED'),
  };
}

function definedEntries<T extends Record<string, unknown>>(entries: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined)) as
    { [K in keyof T]?: Exclude<T[K], undefined> };
}

async function readSnapshot(calls: ComposioCalls, request: PromotionPlanRequest): Promise<PromotionSnapshot> {
  const { customerId } = request;
  const campaignIds = [...new Set(request.promotions.flatMap((promotion) => promotion.campaignIds))];
  const endDates = [...new Set(request.promotions.map((promotion) => promotion.endDate))].sort();
  const [account, campaignRows, linkRows, assetRows] = await Promise.all([
    readAccount(calls, customerId),
    readRows(calls, customerId, promotionQueries.campaigns(campaignIds), 'campaign'),
    readRows(calls, customerId, promotionQueries.planLinks(campaignIds), 'campaignAsset', PLAN_LINK_LIMIT),
    readRows(calls, customerId, promotionQueries.planAssets(endDates), 'asset', PLAN_ASSET_LIMIT),
  ]);
  const campaigns = new Map<string, CampaignFact>();
  for (const row of campaignRows) {
    const campaign = campaignFact(row);
    if (campaign && campaignIds.includes(campaign.campaignId)) campaigns.set(campaign.campaignId, campaign);
  }
  const assets = new Map<string, PromotionAssetFact>();
  for (const row of [...linkRows, ...assetRows]) {
    const asset = promotionAssetFact(row);
    if (asset) assets.set(asset.assetId, asset);
  }
  return {
    customerId,
    ...account,
    campaigns,
    links: linkFacts(linkRows, customerId).filter(({ campaignId }) => campaignIds.includes(campaignId)),
    assets,
  };
}

async function snapshotPlan(request: PromotionPlanRequest, calls: ComposioCalls): Promise<PlannedPromotions> {
  const snapshot = await readSnapshot(calls, request);
  try {
    return await planPromotions(request, snapshot);
  } catch (error) {
    if (error instanceof PromotionRefusal) throw refusal(error.message);
    throw error;
  }
}

async function runSchedule(
  input: Record<string, unknown>,
  calls: ComposioCalls,
  context: ComposioCallContext,
): Promise<{ data: Record<string, unknown>; logId?: string }> {
  const request = normalizePlanRequest(input);
  const approved = normalizePlanId(input.planId);
  const { plan, operations, effects } = await snapshotPlan(request, calls);
  // Before the plan ID: a rerun after success finds a new snapshot with nothing left to write.
  if (plan.summary.nothingToDo) {
    const shownSomewhere = plan.promotions.every(({ alreadyLinked }) => alreadyLinked.length > 0);
    return { data: { status: shownSomewhere ? 'already_scheduled' : 'nothing_to_schedule', message: plan.summary.text, plan } };
  }
  if (plan.planId !== approved) {
    return { data: {
      status: 'plan_changed',
      message: 'Google Ads changed since that plan, so nothing was written. Show the person this new plan, ' +
        'and schedule it with its planId once they approve.',
      plan,
    } };
  }
  if (plan.summary.blocked) {
    return { data: { status: 'blocked', message: `Nothing was written. ${plan.summary.text}`, plan } };
  }
  const answer = await calls.write(BATCH, batchArguments(request.customerId, operations, context));
  await requireAccepted(answer, operations, calls);
  if (context.mode === 'check') {
    return { data: {
      status: 'checked',
      applied: false,
      message: `Google Ads checked these changes and would accept them. ${CHECKED}`,
      planId: plan.planId,
      plan,
    }, ...answer.logId ? { logId: answer.logId } : {} };
  }
  const responses = mutateResponses(answer);
  const created = new Map<number, string>();
  effects.forEach((effect, index) => {
    if (effect.kind !== 'create') return;
    const assetId = /^customers\/\d{1,20}\/assets\/(\d{1,20})$/
      .exec(googleAdsString(googleAdsRecord(responses[index], 'assetResult'), 'resourceName') ?? '')?.[1];
    if (assetId) created.set(effect.promotion, assetId);
  });
  effects.forEach((effect, index) => {
    if (effect.kind !== 'link' || effect.assetId || created.has(effect.promotion)) return;
    const assetId = /^customers\/\d{1,20}\/campaignAssets\/\d{1,20}~(\d{1,20})~PROMOTION$/
      .exec(googleAdsString(googleAdsRecord(responses[index], 'campaignAssetResult'), 'resourceName') ?? '')?.[1];
    if (assetId) created.set(effect.promotion, assetId);
  });
  const assets = plan.promotions.map((promotion, index) => ({
    index: promotion.index,
    promotionTarget: promotion.promotionTarget,
    assetId: promotion.asset.action === 'create' ? created.get(index) ?? null : promotion.asset.assetId ?? null,
    created: promotion.asset.action === 'create',
  }));
  const touched = plan.campaigns.map(({ campaignId }) => campaignId);
  const mismatches: string[] = [];
  let shown: LinkFact[] | undefined;
  try {
    shown = linkFacts(
      await readRows(calls, request.customerId, promotionQueries.readbackLinks(touched), 'campaignAsset', PLAN_LINK_LIMIT),
      request.customerId,
    );
  } catch {
    mismatches.push('Chickpea could not read the campaigns\' promotions back from Google Ads');
  }
  const linked = new Map<string, string[]>(touched.map((campaignId) => [campaignId, []]));
  const retired = new Map<string, string[]>(touched.map((campaignId) => [campaignId, []]));
  for (const effect of effects) {
    if (effect.kind === 'create') continue;
    const assetId = effect.kind === 'retire' ? effect.assetId : effect.assetId ?? created.get(effect.promotion);
    if (!assetId) {
      mismatches.push(`Google Ads did not name the new promotion for campaign ${effect.campaignId}`);
      continue;
    }
    (effect.kind === 'retire' ? retired : linked).get(effect.campaignId)!.push(assetId);
    if (!shown) continue;
    const link = shown.find((candidate) => candidate.campaignId === effect.campaignId && candidate.assetId === assetId);
    if (effect.kind === 'link' && !link?.enabled) {
      mismatches.push(`campaign ${effect.campaignId} does not show promotion ${assetId} as enabled`);
    }
    if (effect.kind === 'retire' && link) {
      mismatches.push(`campaign ${effect.campaignId} still shows the ended promotion ${assetId}`);
    }
  }
  const campaigns = touched.map((campaignId) => ({
    campaignId,
    linked: linked.get(campaignId)!,
    retired: retired.get(campaignId)!,
    enabledAfter: shown
      ? shown.filter((link) => link.campaignId === campaignId && link.enabled).length
      : plan.campaigns.find((campaign) => campaign.campaignId === campaignId)!.enabledAfter,
  }));
  const logId = answer.logId ? { logId: answer.logId } : {};
  if (mismatches.length) {
    return { data: {
      status: 'applied_unverified',
      verified: false,
      message: 'Google Ads accepted the request, but Chickpea could not confirm every change. ' +
        'Check with the promotion report before scheduling again.',
      planId: plan.planId,
      assets,
      campaigns,
      mismatches: mismatches.slice(0, 50),
    }, ...logId };
  }
  const { summary } = plan;
  return { data: {
    status: 'scheduled',
    verified: true,
    message: `Scheduled and confirmed in Google Ads: ${count(summary.linksToAdd, 'promotion link')} added across ` +
      `${count(summary.campaignsTouched, 'campaign')}` +
      `${summary.promotionsToCreate ? `, ${count(summary.promotionsToCreate, 'new promotion')} created` : ''}` +
      `${summary.linksToRetire ? `, ${count(summary.linksToRetire, 'ended promotion')} retired` : ''}.`,
    planId: plan.planId,
    assets,
    campaigns,
  }, ...logId };
}

/** Throws unless Google applied the whole batch; a refusal names each failing operation. */
async function requireAccepted(answer: ComposioAnswer, operations: PlannedOperation[], calls: ComposioCalls): Promise<void> {
  const metadata = {
    providerTool: BATCH, remoteCallCount: 0, providerToolCallCount: 0, capabilityToolDispatched: true,
    ...(answer.logId ? { providerLogId: answer.logId } : {}),
  };
  if (answer.successful === false) {
    const refusals = googleAdsRefusals(answer);
    if (!refusals.length) throw await calls.refused(answer);
    const quota = refusals.find((entry) => entry.quota);
    if (quota) {
      const wait = quota.retryAfterMs === undefined ? ' later' : ` after ${Math.ceil(quota.retryAfterMs / 1_000)} seconds`;
      throw new ManagedProviderRequestError('throttled', `Google Ads rate limit reached, so nothing was applied; retry${wait}.`, {
        ...metadata, definiteFailure: true, ...(quota.retryAfterMs === undefined ? {} : { retryAfterMs: quota.retryAfterMs }),
      });
    }
    throw new ManagedProviderRequestError('provider_unavailable', refusalMessage(refusals, operations), {
      ...metadata, definiteFailure: true,
    });
  }
  // An error Composio did not mark as a failure may sit beside applied changes; the provider reports it as ambiguous.
  if (answer.error) throw new Error('remote execution failed');
  const partial = googleAdsRecord(answerSource(answer), 'partialFailureError');
  if (partial && Object.keys(partial).length) {
    throw new ManagedProviderRequestError('ambiguous',
      'Google Ads answered with a partial failure, so some changes may have applied. Check with the promotion report before retrying.',
      metadata);
  }
}

function answerSource(answer: ComposioAnswer): Record<string, unknown> {
  return isRecord(answer.data.data) ? answer.data.data : answer.data;
}

function mutateResponses(answer: ComposioAnswer): Array<Record<string, unknown> | undefined> {
  const responses = googleAdsField(answerSource(answer), 'mutateOperationResponses');
  return Array.isArray(responses) ? responses.map((entry) => isRecord(entry) ? entry : undefined) : [];
}

function unscheduleRequest(input: Record<string, unknown>) {
  const assetId = input.assetId;
  if (typeof assetId !== 'string' || !/^[1-9]\d{0,19}$/.test(assetId)) throw new Error('assetId is invalid');
  return {
    customerId: googleAdsCustomerId(input.customerId),
    assetId,
    ...(input.campaignIds === undefined ? {} : { campaignIds: normalizeCampaignIds(input.campaignIds) }),
  };
}

async function runUnschedule(
  input: Record<string, unknown>,
  calls: ComposioCalls,
  context: ComposioCallContext,
): Promise<{ data: Record<string, unknown>; logId?: string }> {
  const { customerId, assetId, campaignIds } = unscheduleRequest(input);
  const [assetRows, linkRows] = await Promise.all([
    readRows(calls, customerId, promotionQueries.asset(assetId), 'asset'),
    readRows(calls, customerId, promotionQueries.assetLinks(assetId, campaignIds), 'campaignAsset', UNSCHEDULE_LINK_LIMIT),
  ]);
  const asset = googleAdsRecord(assetRows[0], 'asset');
  if (googleAdsInt64(googleAdsField(asset, 'id')) !== assetId || googleAdsString(asset, 'type') !== 'PROMOTION') {
    throw refusal(`Asset ${assetId} is not a promotion in this account`);
  }
  const promotionTarget = googleAdsString(googleAdsRecord(asset, 'promotionAsset'), 'promotionTarget') ?? null;
  const links = linkFacts(linkRows, customerId).filter((link) => link.enabled && link.assetId === assetId &&
    (!campaignIds || campaignIds.includes(link.campaignId)));
  const removedFrom = links.map(({ campaignId }) => campaignId);
  const notLinked = (campaignIds ?? []).filter((campaignId) => !removedFrom.includes(campaignId));
  if (!links.length) {
    return { data: {
      status: 'nothing_to_unschedule',
      message: 'This promotion is not enabled on any of those campaigns, so nothing changed.',
      assetId, promotionTarget, removedFrom, notLinked,
    } };
  }
  const operations = links.map((link) =>
    removeLink(link.resourceName, `removing promotion ${assetId} from campaign ${link.campaignId}`));
  const answer = await calls.write(BATCH, batchArguments(customerId, operations, context));
  await requireAccepted(answer, operations, calls);
  if (context.mode === 'check') {
    return { data: {
      status: 'checked',
      applied: false,
      message: `Google Ads checked taking this promotion off ${count(removedFrom.length, 'campaign')} and would accept it. ${CHECKED}`,
      assetId, promotionTarget, removedFrom, notLinked,
    }, ...answer.logId ? { logId: answer.logId } : {} };
  }
  const mismatches: string[] = [];
  try {
    const shown = linkFacts(
      await readRows(calls, customerId, promotionQueries.assetLinks(assetId, removedFrom), 'campaignAsset'),
      customerId,
    );
    for (const campaignId of removedFrom) {
      if (shown.some((link) => link.campaignId === campaignId)) mismatches.push(`campaign ${campaignId} still shows promotion ${assetId}`);
    }
  } catch {
    mismatches.push('Chickpea could not read the campaigns\' promotions back from Google Ads');
  }
  const logId = answer.logId ? { logId: answer.logId } : {};
  return { data: mismatches.length
    ? {
      status: 'applied_unverified',
      verified: false,
      message: 'Google Ads accepted the request, but Chickpea could not confirm every change. Check with the promotion report.',
      assetId, promotionTarget, removedFrom, notLinked, mismatches,
    }
    : {
      status: 'unscheduled',
      verified: true,
      message: `Removed and confirmed in Google Ads: the promotion is off ${count(removedFrom.length, 'campaign')}.`,
      assetId, promotionTarget, removedFrom, notLinked,
    }, ...logId };
}

function reportRequest(input: Record<string, unknown>) {
  return {
    customerId: googleAdsCustomerId(input.customerId),
    ...(input.campaignIds === undefined ? {} : { campaignIds: normalizeCampaignIds(input.campaignIds) }),
  };
}

const TIMING_ORDER: Record<PromotionTiming, number> = { live: 0, scheduled: 1, undated: 2, ended: 3 };

async function runReport(
  input: Record<string, unknown>,
  calls: ComposioCalls,
): Promise<{ data: Record<string, unknown> }> {
  const { customerId, campaignIds } = reportRequest(input);
  const [account, linkRows, campaignRows] = await Promise.all([
    readAccount(calls, customerId),
    readRows(calls, customerId, promotionQueries.reportLinks(campaignIds), 'campaignAsset'),
    campaignIds ? readRows(calls, customerId, promotionQueries.campaigns(campaignIds), 'campaign') : Promise.resolve([]),
  ]);
  const { today } = account;
  const endedSince = addDays(today, -30);
  const campaigns = new Map<string, CampaignFact & Record<PromotionTiming, number>>();
  const promotions = new Map<string, { asset: PromotionAssetFact; timing: PromotionTiming; campaignIds: string[] }>();
  let unreadable = 0;
  const counted = (campaign: CampaignFact) => {
    const entry = campaigns.get(campaign.campaignId) ?? { ...campaign, live: 0, scheduled: 0, undated: 0, ended: 0 };
    campaigns.set(campaign.campaignId, entry);
    return entry;
  };
  for (const row of campaignRows) {
    const campaign = campaignFact(row);
    if (campaign && campaignIds?.includes(campaign.campaignId)) counted(campaign);
  }
  for (const row of linkRows) {
    const link = linkFact(row, customerId);
    const campaign = campaignFact(row);
    const asset = promotionAssetFact(row);
    if (!link?.enabled || !campaign || !asset) {
      unreadable += 1;
      continue;
    }
    const timing = promotionTiming(asset, today);
    // Unnamed, only enabled campaigns are counted; a promotion still lists the paused ones it is on.
    if (campaignIds ? campaignIds.includes(campaign.campaignId) : campaign.status === 'ENABLED') {
      counted(campaign)[timing] += 1;
    }
    if (timing === 'ended' && (!asset.endDate || asset.endDate < endedSince)) continue;
    const entry = promotions.get(asset.assetId) ?? { asset, timing, campaignIds: [] };
    entry.campaignIds.push(campaign.campaignId);
    promotions.set(asset.assetId, entry);
  }
  const campaignList = [...campaigns.values()]
    .sort((left, right) => campaignIds
      ? campaignIds.indexOf(left.campaignId) - campaignIds.indexOf(right.campaignId)
      : compareIds(left.campaignId, right.campaignId))
    .map(({ campaignId, name, status, live, scheduled, undated, ended }) => {
      const enabledLinks = live + scheduled + undated + ended;
      return {
        campaignId, name, status, enabledLinks, limit: PROMOTION_LINK_LIMIT,
        remaining: Math.max(0, PROMOTION_LINK_LIMIT - enabledLinks), live, scheduled, undated, ended,
      };
    });
  const promotionList = [...promotions.values()]
    .sort((left, right) => TIMING_ORDER[left.timing] - TIMING_ORDER[right.timing] ||
      (left.asset.endDate ?? '9999').localeCompare(right.asset.endDate ?? '9999') ||
      compareIds(left.asset.assetId, right.asset.assetId))
    .map(({ asset, timing, campaignIds: shownOn }) => ({
      assetId: asset.assetId,
      ...definedEntries({
        promotionTarget: asset.promotionTarget,
        percentOff: asset.discount?.kind === 'percent' ? asset.discount.percentOffMicros / 10_000 : undefined,
        moneyOff: asset.discount?.kind === 'money'
          ? { amountMicros: asset.discount.amountMicros, currencyCode: asset.discount.currencyCode }
          : undefined,
        promotionCode: asset.promotionCode,
        occasion: asset.occasion,
        startDate: asset.startDate,
        endDate: asset.endDate,
        redemptionStartDate: asset.redemptionStartDate,
        redemptionEndDate: asset.redemptionEndDate,
        finalUrl: asset.finalUrls[0],
        languageCode: asset.languageCode,
      }),
      timing,
      campaignCount: shownOn.length,
      campaignIds: shownOn.slice(0, REPORT_CAMPAIGNS_PER_PROMOTION),
    }));
  const rowLimitReached = linkRows.length >= REPORT_ROW_LIMIT;
  const notes = [
    rowLimitReached ? `Google Ads holds at least ${REPORT_ROW_LIMIT} enabled promotion links here; name campaigns to see the rest` : '',
    campaignList.length > REPORT_CAMPAIGNS ? `${campaignList.length - REPORT_CAMPAIGNS} more campaigns are left out` : '',
    promotionList.length > REPORT_PROMOTIONS ? `${promotionList.length - REPORT_PROMOTIONS} more promotions are left out` : '',
    promotionList.some(({ campaignCount }) => campaignCount > REPORT_CAMPAIGNS_PER_PROMOTION)
      ? `a promotion lists its first ${REPORT_CAMPAIGNS_PER_PROMOTION} campaigns; campaignCount counts them all`
      : '',
    unreadable ? `${unreadable} promotion links were in a form Chickpea cannot read` : '',
  ].filter(Boolean);
  return { data: {
    account,
    campaigns: campaignList.slice(0, REPORT_CAMPAIGNS),
    ...(campaignIds ? { notFound: campaignIds.filter((campaignId) => !campaigns.has(campaignId)) } : {}),
    promotions: promotionList.slice(0, REPORT_PROMOTIONS),
    coverage: {
      complete: !rowLimitReached && !unreadable && campaignList.length <= REPORT_CAMPAIGNS &&
        promotionList.length <= REPORT_PROMOTIONS,
      enabledLinksRead: linkRows.length,
      endedSince,
      ...(notes.length ? { notes } : {}),
    },
  } };
}
