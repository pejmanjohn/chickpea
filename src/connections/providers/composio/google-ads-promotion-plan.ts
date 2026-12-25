import { NamedError } from '../../../core-error.ts';
import { isRecord } from '../../../security/content-validation.ts';
import { sha256Hex } from '../../../security/digest.ts';
import { GOOGLE_ADS_PROMOTION_OCCASIONS } from '../../catalog/google-ads.ts';

/**
 * The pure half of Google Ads promotion scheduling: input normalization, promotion identity, the
 * account's today, the plan and its ID, the batch's operations, and Google's refusals read back
 * onto them. `google-ads-promotions.ts` does the reads and the write.
 */

/** Google allows 20 enabled promotion links per campaign; paused links do not count. */
export const PROMOTION_LINK_LIMIT = 20;
const MAX_OPERATIONS = 1_000;
const MAX_PLAN_CAMPAIGNS = 100;
const PLAN_BASIS_VERSION = 1;

export type PromotionOccasion = typeof GOOGLE_ADS_PROMOTION_OCCASIONS[number];

export type Discount =
  | { kind: 'percent'; percentOffMicros: number }
  | { kind: 'money'; amountMicros: number; currencyCode: string };

/** Every field the tool writes. Two promotions that differ in any of them are different promotions. */
export interface PromotionFields {
  promotionTarget: string;
  discount: Discount;
  promotionCode?: string;
  occasion?: PromotionOccasion;
  startDate: string;
  endDate: string;
  redemptionStartDate: string;
  redemptionEndDate: string;
  finalUrl: string;
  languageCode?: string;
}

export interface PromotionRequest extends PromotionFields {
  campaignIds: string[];
}

export interface PromotionPlanRequest {
  customerId: string;
  promotions: PromotionRequest[];
  includePausedCampaigns: boolean;
}

export type PromotionIdentity = string;

/** A PROMOTION asset as read from Google; any field may be missing or unreadable. */
export interface PromotionAssetFact {
  assetId: string;
  promotionTarget?: string;
  discount?: Discount;
  promotionCode?: string;
  occasion?: string;
  startDate?: string;
  endDate?: string;
  redemptionStartDate?: string;
  redemptionEndDate?: string;
  finalUrls: string[];
  languageCode?: string;
  /** It carries a field Chickpea never writes, such as a minimum order, or one it cannot read. */
  foreign: boolean;
}

export interface LinkFact {
  campaignId: string;
  assetId: string;
  resourceName: string;
  enabled: boolean;
}

export interface CampaignFact {
  campaignId: string;
  name: string;
  status: string;
}

export interface PromotionSnapshot {
  customerId: string;
  timeZone: string;
  currencyCode: string;
  /** Today in the account's time zone. */
  today: string;
  /** The named campaigns Google returned. */
  campaigns: ReadonlyMap<string, CampaignFact>;
  /** Non-removed PROMOTION links on the named campaigns. */
  links: readonly LinkFact[];
  /** Assets linked there, plus assets whose end date matches a requested end date. */
  assets: ReadonlyMap<string, PromotionAssetFact>;
}

export type PromotionTiming = 'live' | 'scheduled' | 'undated' | 'ended';

export type CannotUseReason = 'not_found' | 'removed' | 'paused' | 'not_enabled' | 'paused_link';

export interface PromotionPlan {
  planId: string;
  account: { timeZone: string; today: string; currencyCode: string };
  summary: {
    promotionsToCreate: number;
    promotionsToReuse: number;
    linksToAdd: number;
    linksToRetire: number;
    campaignsTouched: number;
    operations: number;
    nothingToDo: boolean;
    blocked: boolean;
    text: string;
  };
  promotions: Array<{
    /** The promotion's place in the request, from 1. */
    index: number;
    promotionTarget: string;
    asset: { action: 'reuse'; assetId: string } | { action: 'create' } | { action: 'none'; assetId?: string };
    linksToAdd: string[];
    alreadyLinked: string[];
    cannotUse: Array<{ campaignId: string; reason: CannotUseReason }>;
  }>;
  campaigns: Array<{
    campaignId: string;
    name: string;
    status: string;
    enabledNow: number;
    retire: Array<{ assetId: string; promotionTarget: string | null; endDate: string | null }>;
    add: number;
    enabledAfter: number;
    limit: number;
    blocked: boolean;
  }>;
  warnings: string[];
}

/** One operation of the batch, with what a person would call it. */
export interface PlannedOperation {
  payload: Record<string, unknown>;
  label: string;
}

/** A request that cannot be planned as given; nothing was written. */
export class PromotionRefusal extends NamedError {}

export function normalizePlanRequest(input: Record<string, unknown>): PromotionPlanRequest {
  const customerId = googleAdsCustomerId(input.customerId);
  if (!Array.isArray(input.promotions) || input.promotions.length < 1 || input.promotions.length > 20) {
    throw new Error('promotions must list 1 to 20 promotions');
  }
  const promotions = input.promotions.map((promotion, index) => normalizePromotion(promotion, index));
  const identities = new Set<PromotionIdentity>();
  for (const [index, promotion] of promotions.entries()) {
    const identity = promotionIdentity(promotion);
    if (identities.has(identity)) throw new Error(`promotion ${index + 1} repeats an earlier promotion`);
    identities.add(identity);
  }
  if (new Set(promotions.flatMap(({ campaignIds }) => campaignIds)).size > MAX_PLAN_CAMPAIGNS) {
    throw new Error(`promotions may name at most ${MAX_PLAN_CAMPAIGNS} campaigns together`);
  }
  if (input.includePausedCampaigns !== undefined && typeof input.includePausedCampaigns !== 'boolean') {
    throw new Error('includePausedCampaigns must be true or false');
  }
  return { customerId, promotions, includePausedCampaigns: input.includePausedCampaigns === true };
}

export function normalizePlanId(value: unknown): string {
  if (typeof value !== 'string' || !/^plan_[0-9a-f]{24}$/.test(value)) throw new Error('planId is invalid');
  return value;
}

export function googleAdsCustomerId(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{1,20}$/.test(value)) throw new Error('customerId is invalid');
  return value;
}

export function normalizeCampaignIds(value: unknown, name = 'campaignIds'): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 50 || new Set(value).size !== value.length ||
      !value.every((id) => typeof id === 'string' && /^[1-9]\d{0,19}$/.test(id))) {
    throw new Error(`${name} must list 1 to 50 unique campaign IDs`);
  }
  return value as string[];
}

function normalizePromotion(value: unknown, index: number): PromotionRequest {
  const at = `promotion ${index + 1}`;
  if (!isRecord(value)) throw new Error(`${at} is invalid`);
  const promotionTarget = boundedText(value.promotionTarget, `${at} promotionTarget`, 20);
  const hasPercent = value.percentOff !== undefined;
  if (hasPercent === (value.moneyOff !== undefined)) throw new Error(`${at} needs exactly one of percentOff and moneyOff`);
  const startDate = calendarDate(value.startDate, `${at} startDate`);
  const endDate = calendarDate(value.endDate, `${at} endDate`);
  if (endDate < startDate) throw new Error(`${at} endDate is before its startDate`);
  const redemptionStartDate = value.redemptionStartDate === undefined
    ? startDate
    : calendarDate(value.redemptionStartDate, `${at} redemptionStartDate`);
  const redemptionEndDate = value.redemptionEndDate === undefined
    ? endDate
    : calendarDate(value.redemptionEndDate, `${at} redemptionEndDate`);
  if (redemptionEndDate < redemptionStartDate) throw new Error(`${at} redemption starts after it ends`);
  const occasion = value.occasion === undefined ? undefined : promotionOccasion(value.occasion, at);
  const promotionCode = value.promotionCode === undefined
    ? undefined
    : boundedText(value.promotionCode, `${at} promotionCode`, 15);
  const languageCode = value.languageCode === undefined ? undefined : languageTag(value.languageCode, at);
  return {
    promotionTarget,
    discount: hasPercent ? percentDiscount(value.percentOff, at) : moneyDiscount(value.moneyOff, at),
    ...(promotionCode === undefined ? {} : { promotionCode }),
    ...(occasion === undefined ? {} : { occasion }),
    startDate,
    endDate,
    redemptionStartDate,
    redemptionEndDate,
    finalUrl: httpsUrl(value.finalUrl, at),
    ...(languageCode === undefined ? {} : { languageCode }),
    campaignIds: normalizeCampaignIds(value.campaignIds, `${at} campaignIds`),
  };
}

function boundedText(value: unknown, name: string, maximum: number): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > maximum) throw new Error(`${name} must be 1 to ${maximum} characters`);
  return text;
}

function percentDiscount(value: unknown, at: string): Discount {
  const percent = typeof value === 'number' ? value : Number.NaN;
  if (!(percent >= 0.01 && percent <= 100) || Math.abs(percent * 100 - Math.round(percent * 100)) > 1e-6) {
    throw new Error(`${at} percentOff must be from 0.01 to 100, with at most two decimals`);
  }
  return { kind: 'percent', percentOffMicros: Math.round(percent * 10_000) };
}

function moneyDiscount(value: unknown, at: string): Discount {
  const amountMicros = isRecord(value) ? value.amountMicros : undefined;
  const currencyCode = isRecord(value) ? value.currencyCode : undefined;
  if (!Number.isSafeInteger(amountMicros) || Number(amountMicros) < 10_000 ||
      Number(amountMicros) > 10_000_000_000_000 || Number(amountMicros) % 10_000 !== 0) {
    throw new Error(`${at} moneyOff.amountMicros must be a whole number of hundredths in micros`);
  }
  if (typeof currencyCode !== 'string' || !/^[A-Z]{3}$/.test(currencyCode)) {
    throw new Error(`${at} moneyOff.currencyCode is invalid`);
  }
  return { kind: 'money', amountMicros: Number(amountMicros), currencyCode };
}

function promotionOccasion(value: unknown, at: string): PromotionOccasion {
  if (!(GOOGLE_ADS_PROMOTION_OCCASIONS as readonly unknown[]).includes(value)) {
    throw new Error(`${at} occasion is not one Google Ads accepts`);
  }
  return value as PromotionOccasion;
}

function languageTag(value: unknown, at: string): string {
  if (typeof value !== 'string' || !/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(value)) {
    throw new Error(`${at} languageCode is invalid`);
  }
  return value;
}

function httpsUrl(value: unknown, at: string): string {
  let url: URL | undefined;
  try {
    url = typeof value === 'string' && value.length <= 2_048 ? new URL(value) : undefined;
  } catch {
    url = undefined;
  }
  if (!url || url.protocol !== 'https:' || url.username || url.password || !(value as string).startsWith('https://')) {
    throw new Error(`${at} finalUrl must be an https URL`);
  }
  return value as string;
}

function calendarDate(value: unknown, name: string): string {
  if (!isCalendarDate(value)) throw new Error(`${name} must be a real date as YYYY-MM-DD`);
  return value;
}

export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

export function promotionIdentity(fields: PromotionFields): PromotionIdentity {
  const { discount } = fields;
  return JSON.stringify([
    fields.promotionTarget,
    discount.kind === 'percent' ? ['percent', discount.percentOffMicros] : ['money', discount.amountMicros, discount.currencyCode],
    fields.promotionCode ?? null,
    fields.occasion ?? null,
    fields.startDate,
    fields.endDate,
    fields.redemptionStartDate,
    fields.redemptionEndDate,
    fields.finalUrl,
    fields.languageCode ?? null,
  ]);
}

/**
 * An asset's identity, or undefined when it is not one Chickpea would have written: a field it never
 * writes, a missing or unreadable field, or other than one final URL. Missing redemption dates read
 * as the display dates, the default Chickpea writes.
 */
export function assetIdentity(asset: PromotionAssetFact): PromotionIdentity | undefined {
  const { promotionTarget, discount, startDate, endDate } = asset;
  if (asset.foreign || !promotionTarget || !discount || !startDate || !endDate || asset.finalUrls.length !== 1) {
    return undefined;
  }
  if (asset.occasion !== undefined && !(GOOGLE_ADS_PROMOTION_OCCASIONS as readonly string[]).includes(asset.occasion)) {
    return undefined;
  }
  return promotionIdentity({
    promotionTarget,
    discount,
    ...(asset.promotionCode ? { promotionCode: asset.promotionCode } : {}),
    ...(asset.occasion ? { occasion: asset.occasion as PromotionOccasion } : {}),
    startDate,
    endDate,
    redemptionStartDate: asset.redemptionStartDate ?? startDate,
    redemptionEndDate: asset.redemptionEndDate ?? endDate,
    finalUrl: asset.finalUrls[0]!,
    ...(asset.languageCode ? { languageCode: asset.languageCode } : {}),
  });
}

/** The calendar date it is now in `timeZone`; throws on a time zone the runtime does not know. */
export function accountToday(timeZone: string, now: number): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(now));
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value;
  const today = `${part('year')}-${part('month')}-${part('day')}`;
  if (!isCalendarDate(today)) throw new Error('account time zone is unreadable');
  return today;
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** Undated means no dates at all; a promotion is ended once its end date is before today. */
export function promotionTiming(asset: Pick<PromotionAssetFact, 'startDate' | 'endDate'> | undefined, today: string): PromotionTiming {
  if (!asset?.startDate && !asset?.endDate) return 'undated';
  if (asset.endDate && asset.endDate < today) return 'ended';
  if (asset.startDate && asset.startDate > today) return 'scheduled';
  return 'live';
}

export interface PlannedPromotions {
  plan: PromotionPlan;
  operations: PlannedOperation[];
  /** Per operation, what the batch answer at that index means. */
  effects: Array<
    | { kind: 'retire'; campaignId: string; assetId: string }
    | { kind: 'create'; promotion: number }
    | { kind: 'link'; promotion: number; campaignId: string; assetId?: string }
  >;
}

export async function planPromotions(
  request: PromotionPlanRequest,
  snapshot: PromotionSnapshot,
): Promise<PlannedPromotions> {
  const { today } = snapshot;
  for (const [index, promotion] of request.promotions.entries()) {
    const at = `Promotion ${index + 1} (${promotion.promotionTarget})`;
    if (promotion.endDate < today) {
      throw new PromotionRefusal(`${at} ends on ${promotion.endDate}, before today (${today}) in the account's time zone`);
    }
    if (promotion.discount.kind === 'money' && promotion.discount.currencyCode !== snapshot.currencyCode) {
      throw new PromotionRefusal(`${at} is in ${promotion.discount.currencyCode}, but this account uses ${snapshot.currencyCode}`);
    }
  }
  const linksOn = new Map<string, LinkFact[]>();
  for (const link of snapshot.links) linksOn.set(link.campaignId, [...linksOn.get(link.campaignId) ?? [], link]);
  const assetIdentities = new Map([...snapshot.assets.values()].map((asset) => [asset.assetId, assetIdentity(asset)]));
  const plannedAssets = new Set<string>();
  const promotions = request.promotions.map((promotion, index) => {
    const identity = promotionIdentity(promotion);
    const identical = [...assetIdentities].filter(([, candidate]) => candidate === identity).map(([assetId]) => assetId);
    const identicalSet = new Set(identical);
    identical.forEach((assetId) => plannedAssets.add(assetId));
    const linksToAdd: string[] = [];
    const alreadyLinked: string[] = [];
    const cannotUse: PromotionPlan['promotions'][number]['cannotUse'] = [];
    for (const campaignId of promotion.campaignIds) {
      const campaign = snapshot.campaigns.get(campaignId);
      const links = (linksOn.get(campaignId) ?? []).filter(({ assetId }) => identicalSet.has(assetId));
      const reason: CannotUseReason | undefined = !campaign
        ? 'not_found'
        : campaign.status === 'REMOVED'
        ? 'removed'
        : links.some(({ enabled }) => enabled)
        ? undefined
        : links.length
        ? 'paused_link'
        : campaign.status === 'PAUSED'
        ? request.includePausedCampaigns ? undefined : 'paused'
        : campaign.status === 'ENABLED' ? undefined : 'not_enabled';
      if (reason) cannotUse.push({ campaignId, reason });
      else if (links.length) alreadyLinked.push(campaignId);
      else linksToAdd.push(campaignId);
    }
    const best = identical.sort((left, right) =>
      enabledOnNamed(right) - enabledOnNamed(left) || compareIds(left, right))[0];
    const asset: PromotionPlan['promotions'][number]['asset'] = !linksToAdd.length
      ? best ? { action: 'none', assetId: best } : { action: 'none' }
      : best ? { action: 'reuse', assetId: best } : { action: 'create' };
    return { index: index + 1, promotionTarget: promotion.promotionTarget, asset, linksToAdd, alreadyLinked, cannotUse };
  });

  const touched = new Map<string, number>();
  for (const promotion of promotions) {
    for (const campaignId of promotion.linksToAdd) touched.set(campaignId, (touched.get(campaignId) ?? 0) + 1);
  }
  const campaigns: PromotionPlan['campaigns'] = [];
  const retirements: Array<{ campaignId: string; link: LinkFact; asset: PromotionAssetFact | undefined }> = [];
  for (const [campaignId, add] of touched) {
    const campaign = snapshot.campaigns.get(campaignId)!;
    const enabled = (linksOn.get(campaignId) ?? []).filter((link) => link.enabled);
    const retire = enabled
      .filter((link) => !plannedAssets.has(link.assetId) &&
        promotionTiming(snapshot.assets.get(link.assetId), today) === 'ended')
      .sort((left, right) => compareIds(left.assetId, right.assetId));
    retire.forEach((link) => retirements.push({ campaignId, link, asset: snapshot.assets.get(link.assetId) }));
    const enabledAfter = enabled.length - retire.length + add;
    campaigns.push({
      campaignId,
      name: campaign.name,
      status: campaign.status,
      enabledNow: enabled.length,
      retire: retire.map(({ assetId }) => {
        const asset = snapshot.assets.get(assetId);
        return { assetId, promotionTarget: asset?.promotionTarget ?? null, endDate: asset?.endDate ?? null };
      }),
      add,
      enabledAfter,
      limit: PROMOTION_LINK_LIMIT,
      blocked: enabledAfter > PROMOTION_LINK_LIMIT,
    });
  }

  const operations: PlannedOperation[] = [];
  const effects: PlannedPromotions['effects'] = [];
  const customer = `customers/${request.customerId}`;
  for (const { campaignId, link, asset } of retirements) {
    operations.push(removeLink(link.resourceName,
      `retiring ${asset?.promotionTarget ? `"${asset.promotionTarget}"` : `promotion ${link.assetId}`} from campaign ${campaignId}`));
    effects.push({ kind: 'retire', campaignId, assetId: link.assetId });
  }
  const temporaryIds = new Map<number, number>();
  for (const [index, promotion] of request.promotions.entries()) {
    if (promotions[index]!.asset.action !== 'create') continue;
    const temporaryId = -(temporaryIds.size + 1);
    temporaryIds.set(index, temporaryId);
    operations.push({
      payload: { asset_operation: { create: {
        resource_name: `${customer}/assets/${temporaryId}`,
        final_urls: [promotion.finalUrl],
        promotion_asset: promotionAssetPayload(promotion),
      } } },
      label: `creating promotion ${index + 1} (${promotion.promotionTarget})`,
    });
    effects.push({ kind: 'create', promotion: index });
  }
  for (const [index, promotion] of promotions.entries()) {
    const { asset } = promotion;
    const assetName = asset.action === 'reuse' ? asset.assetId : String(temporaryIds.get(index));
    for (const campaignId of promotion.linksToAdd) {
      operations.push({
        payload: { campaign_asset_operation: { create: {
          campaign: `${customer}/campaigns/${campaignId}`,
          asset: `${customer}/assets/${assetName}`,
          field_type: 'PROMOTION',
        } } },
        label: `adding promotion ${index + 1} (${promotion.promotionTarget}) to campaign ${campaignId}`,
      });
      effects.push({ kind: 'link', promotion: index, campaignId, ...(asset.action === 'reuse' ? { assetId: asset.assetId } : {}) });
    }
  }
  if (operations.length > MAX_OPERATIONS) {
    throw new PromotionRefusal(`This plan needs ${operations.length} changes, more than the ${MAX_OPERATIONS} one request can carry; split it into smaller plans`);
  }

  const basis = {
    version: PLAN_BASIS_VERSION,
    customerId: request.customerId,
    today,
    timeZone: snapshot.timeZone,
    currencyCode: snapshot.currencyCode,
    includePausedCampaigns: request.includePausedCampaigns,
    promotions: request.promotions.map((promotion, index) => {
      const planned = promotions[index]!;
      return {
        identity: promotionIdentity(promotion),
        campaignIds: promotion.campaignIds,
        asset: planned.asset,
        linksToAdd: planned.linksToAdd,
        alreadyLinked: planned.alreadyLinked,
        cannotUse: planned.cannotUse,
      };
    }),
    campaigns: campaigns.map((campaign) => ({
      campaignId: campaign.campaignId,
      enabledNow: campaign.enabledNow,
      retire: retirements.filter(({ campaignId }) => campaignId === campaign.campaignId)
        .map(({ link }) => link.resourceName),
      add: campaign.add,
    })),
  };
  const planId = `plan_${(await sha256Hex(JSON.stringify(basis))).slice(0, 24)}`;
  const summary = planSummary(promotions, campaigns, operations.length);
  return {
    plan: {
      planId,
      account: { timeZone: snapshot.timeZone, today, currencyCode: snapshot.currencyCode },
      summary,
      promotions,
      campaigns,
      warnings: planWarnings(promotions),
    },
    operations,
    effects,
  };

  function enabledOnNamed(assetId: string): number {
    return snapshot.links.filter((link) => link.enabled && link.assetId === assetId).length;
  }
}

export function removeLink(resourceName: string, label: string): PlannedOperation {
  return { payload: { campaign_asset_operation: { remove: resourceName } }, label };
}

function promotionAssetPayload(promotion: PromotionFields): Record<string, unknown> {
  const { discount } = promotion;
  return {
    promotion_target: promotion.promotionTarget,
    ...(discount.kind === 'percent'
      ? { percent_off: discount.percentOffMicros }
      : { money_amount_off: { amount_micros: discount.amountMicros, currency_code: discount.currencyCode } }),
    ...(promotion.promotionCode ? { promotion_code: promotion.promotionCode } : {}),
    ...(promotion.occasion ? { occasion: promotion.occasion } : {}),
    ...(promotion.languageCode ? { language_code: promotion.languageCode } : {}),
    start_date: promotion.startDate,
    end_date: promotion.endDate,
    redemption_start_date: promotion.redemptionStartDate,
    redemption_end_date: promotion.redemptionEndDate,
  };
}

function planSummary(
  promotions: PromotionPlan['promotions'],
  campaigns: PromotionPlan['campaigns'],
  operations: number,
): PromotionPlan['summary'] {
  const promotionsToCreate = promotions.filter(({ asset }) => asset.action === 'create').length;
  const promotionsToReuse = promotions.filter(({ asset }) => asset.action === 'reuse').length;
  const linksToAdd = campaigns.reduce((sum, { add }) => sum + add, 0);
  const linksToRetire = campaigns.reduce((sum, { retire }) => sum + retire.length, 0);
  const blockedCampaigns = campaigns.filter(({ blocked }) => blocked);
  const nothingToDo = operations === 0;
  let text: string;
  if (nothingToDo) {
    text = promotions.every(({ cannotUse }) => cannotUse.length === 0)
      ? 'Everything in this plan is already scheduled; nothing would change.'
      : 'Nothing would change: every named campaign either shows its promotion already or cannot take it (see warnings).';
  } else {
    const assets = [
      promotionsToCreate ? `Creates ${count(promotionsToCreate, 'promotion')}` : '',
      promotionsToReuse ? `${promotionsToCreate ? 'reuses' : 'Reuses'} ${promotionsToCreate ? promotionsToReuse : count(promotionsToReuse, 'existing promotion')}` : '',
    ].filter(Boolean).join(' and ');
    const adds = `${assets ? 'adds' : 'Adds'} ${count(linksToAdd, 'promotion link')} across ${count(campaigns.length, 'campaign')}`;
    const retires = linksToRetire ? ` and retires ${linksToRetire} that ended` : '';
    const limit = blockedCampaigns.length
      ? ` Blocked: ${blockedCampaigns.slice(0, 5).map(({ campaignId, enabledAfter }) =>
        `campaign ${campaignId} would have ${enabledAfter}`).join(', ')}${blockedCampaigns.length > 5 ? ', and more' : ''} ` +
        `enabled promotions, over Google's limit of ${PROMOTION_LINK_LIMIT}. Drop those campaigns, then plan again.`
      : ` Every campaign stays within Google's limit of ${PROMOTION_LINK_LIMIT} enabled promotions.`;
    text = `${assets ? `${assets}; ` : ''}${adds}${retires}.${limit}`;
  }
  return {
    promotionsToCreate,
    promotionsToReuse,
    linksToAdd,
    linksToRetire,
    campaignsTouched: campaigns.length,
    operations,
    nothingToDo,
    blocked: blockedCampaigns.length > 0,
    text,
  };
}

const CANNOT_USE: Record<CannotUseReason, string> = {
  not_found: 'is not in this account',
  removed: 'was removed',
  paused: 'is paused; set includePausedCampaigns to add it anyway',
  not_enabled: 'is not enabled',
  paused_link: 'already has this promotion paused, and Chickpea leaves paused promotions alone',
};

function planWarnings(promotions: PromotionPlan['promotions']): string[] {
  const warnings = promotions.flatMap(({ promotionTarget, cannotUse }) => cannotUse.map(({ campaignId, reason }) =>
    `${promotionTarget}: campaign ${campaignId} ${CANNOT_USE[reason]}.`));
  return warnings.length > 50 ? [...warnings.slice(0, 50), `${warnings.length - 50} more like these.`] : warnings;
}

export function count(value: number, noun: string): string {
  return `${value} ${noun}${value === 1 ? '' : 's'}`;
}

export function compareIds(left: string, right: string): number {
  return left.length - right.length || (left < right ? -1 : left > right ? 1 : 0);
}

export interface GoogleAdsRefusal {
  /** The index into the request's operations, when Google names one. */
  index?: number;
  codes: string[];
  trigger?: string;
  resourceCount?: { limit?: number; existingCount?: number };
  quota: boolean;
  retryAfterMs?: number;
}

const ENUM_LIKE = /^[A-Z][A-Z0-9_]{0,79}$/;

/**
 * Google's failure inside a refused Composio answer: the JSON after "API Error (400): " in its error
 * text or `data.message`, or a structured error in its data. Only enum codes, enum-like triggers,
 * indexes, and counts are read; Google's free text can echo the request and is never kept.
 */
export function googleAdsRefusals(answer: { error?: string | null | undefined; data?: Record<string, unknown> }): GoogleAdsRefusal[] {
  const sources: unknown[] = [answer.data];
  for (const text of [answer.error, answer.data?.message, answer.data?.error]) {
    const parsed = typeof text === 'string' ? embeddedJson(text) : undefined;
    if (parsed !== undefined) sources.push(parsed);
  }
  const refusals: GoogleAdsRefusal[] = [];
  const seen = new Set<unknown>();
  const visit = (value: unknown, depth: number) => {
    if (depth > 8 || seen.has(value)) return;
    if (Array.isArray(value)) {
      seen.add(value);
      value.forEach((entry) => visit(entry, depth + 1));
      return;
    }
    if (!isRecord(value)) return;
    seen.add(value);
    const code = value.errorCode ?? value.error_code;
    if (isRecord(code)) {
      refusals.push(googleAdsError(value, code));
      return;
    }
    if (typeof value.field === 'string' && /^(?:mutate_)?operations\[\d+\]/.test(value.field)) {
      refusals.push({ index: Number(/\[(\d+)\]/.exec(value.field)![1]), codes: ['INVALID_ARGUMENT'], quota: false });
      return;
    }
    Object.values(value).forEach((entry) => visit(entry, depth + 1));
  };
  sources.forEach((source) => visit(source, 0));
  // Composio repeats Google's JSON in its error text and in data.message.
  const distinct = new Map(refusals.map((refusal) => [JSON.stringify(refusal), refusal]));
  return [...distinct.values()].slice(0, 20);
}

function googleAdsError(error: Record<string, unknown>, code: Record<string, unknown>): GoogleAdsRefusal {
  const kinds = Object.keys(code);
  const codes = Object.values(code).filter((value): value is string => typeof value === 'string' && ENUM_LIKE.test(value));
  const location = isRecord(error.location) ? error.location : undefined;
  const path = location?.fieldPathElements ?? location?.field_path_elements;
  const operation = Array.isArray(path)
    ? path.find((element) => isRecord(element) &&
      ['mutate_operations', 'mutateOperations', 'operations'].includes(String(element.fieldName ?? element.field_name)))
    : undefined;
  const index = isRecord(operation) && Number.isSafeInteger(operation.index) ? Number(operation.index) : undefined;
  const trigger = isRecord(error.trigger) ? error.trigger.stringValue ?? error.trigger.string_value : undefined;
  const details = isRecord(error.details) ? error.details : undefined;
  const counts = details?.resourceCountDetails ?? details?.resource_count_details;
  const quotaDetails = details?.quotaErrorDetails ?? details?.quota_error_details;
  const retryAfterMs = isRecord(quotaDetails) ? durationMs(quotaDetails.retryDelay ?? quotaDetails.retry_delay) : undefined;
  return {
    ...(index === undefined ? {} : { index }),
    codes,
    ...(typeof trigger === 'string' && ENUM_LIKE.test(trigger) ? { trigger } : {}),
    ...(isRecord(counts) ? { resourceCount: {
      ...(countValue(counts.limit) === undefined ? {} : { limit: countValue(counts.limit)! }),
      ...(countValue(counts.existingCount ?? counts.existing_count) === undefined
        ? {}
        : { existingCount: countValue(counts.existingCount ?? counts.existing_count)! }),
    } } : {}),
    quota: kinds.some((kind) => kind === 'quotaError' || kind === 'quota_error'),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  };
}

function embeddedJson(text: string): unknown {
  const start = text.indexOf('{');
  if (start < 0 || text.length > 200_000) return undefined;
  try {
    return JSON.parse(text.slice(start));
  } catch {
    try {
      return JSON.parse(text.slice(start, text.lastIndexOf('}') + 1));
    } catch {
      return undefined;
    }
  }
}

function durationMs(value: unknown): number | undefined {
  const seconds = typeof value === 'string'
    ? /^(\d{1,6}(?:\.\d{1,9})?)s$/.exec(value)?.[1]
    : isRecord(value) ? value.seconds : undefined;
  const parsed = Number(seconds);
  return seconds !== undefined && Number.isFinite(parsed) && parsed >= 0 ? Math.ceil(parsed * 1_000) : undefined;
}

function countValue(value: unknown): number | undefined {
  const parsed = typeof value === 'string' && /^\d{1,9}$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(parsed) ? Number(parsed) : undefined;
}

/** The refusal in words: each failing operation by name, with Google's codes and counts. */
export function refusalMessage(refusals: GoogleAdsRefusal[], operations: PlannedOperation[]): string {
  const described = refusals.slice(0, 5).map((refusal) => {
    const what = refusal.index !== undefined && operations[refusal.index]
      ? operations[refusal.index]!.label
      : 'the request';
    const detail = [
      refusal.trigger,
      refusal.resourceCount?.limit === undefined ? undefined : `limit ${refusal.resourceCount.limit}`,
      refusal.resourceCount?.existingCount === undefined ? undefined : `already ${refusal.resourceCount.existingCount}`,
    ].filter(Boolean).join('; ');
    return `${what} failed with ${refusal.codes.join(', ') || 'an error'}${detail ? ` (${detail})` : ''}`;
  });
  const more = refusals.length > 5 ? `, and ${refusals.length - 5} more` : '';
  return `Google Ads refused this request, so nothing was applied: ${described.join('; ')}${more}.`;
}
