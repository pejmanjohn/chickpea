import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import * as v from 'valibot';

import type { ConnectionAccountManagedPolicy } from '../src/config/types.ts';
import { ManagedProviderRequestError } from '../src/connections/managed-errors.ts';
import { MANAGED_CONNECTOR_CATALOG } from '../src/connections/catalog/index.ts';
import { ComposioManagedConnectionProvider } from '../src/connections/providers/composio.ts';
import { GOOGLE_ADS_PROMOTION_CAPABILITIES } from '../src/connections/providers/composio/google-ads-promotions.ts';
import { accountToday, googleAdsRefusals } from '../src/connections/providers/composio/google-ads-promotion-plan.ts';
import { COMPOSIO_TOOLKIT_VERSIONS } from '../src/connections/providers/composio/versions.ts';
import { loadManagedCapability } from './helpers/managed-tools.ts';

const CUSTOMER = '1234567890';
// 13:00 on 2026-12-14 in New York, the fake account's time zone.
const NOW = Date.parse('2026-12-14T18:00:00Z');
const GAQL = 'GOOGLEADS_SEARCH_STREAM_GAQL';
const BATCH = 'GOOGLEADS_BATCH_MUTATE';

type Status = 'ENABLED' | 'PAUSED' | 'REMOVED';
interface Answer { data: Record<string, unknown>; successful?: boolean; error?: string | null; logId?: string }
interface Link { campaignId: string; assetId: string; status: Status }
interface Asset { id: string; finalUrls: string[]; promotionAsset: Record<string, unknown> }
type Data = Record<string, any>;

const linkName = (campaignId: string, assetId: string) =>
  `customers/${CUSTOMER}/campaignAssets/${campaignId}~${assetId}~PROMOTION`;

/** An in-memory Google Ads account behind Composio's GAQL and batch tools. */
class FakeGoogleAds {
  timeZone = 'America/New_York';
  currencyCode = 'USD';
  readonly campaigns = new Map<string, { name: string; status: Status }>();
  assets = new Map<string, Asset>();
  links: Link[] = [];
  readonly calls: Array<{ tool: string; arguments: Record<string, unknown> }> = [];
  nextAssetId = 9001;
  nextBatch: Answer | Error | undefined;
  hiddenAfterWrite: ((link: Link) => boolean) | undefined;
  failReadsAfterWrite = false;
  private written = false;

  campaign(id: string, status: Status = 'ENABLED', name = `Synthetic campaign ${id}`): this {
    this.campaigns.set(id, { name, status });
    return this;
  }

  promotion(id: string, fields: Record<string, unknown>, finalUrls = ['https://example.com/winter']): this {
    this.assets.set(id, { id, finalUrls, promotionAsset: fields });
    return this;
  }

  link(campaignId: string, assetId: string, status: Status = 'ENABLED'): this {
    this.links.push({ campaignId, assetId, status });
    return this;
  }

  writes() {
    return this.calls.filter(({ tool }) => tool === BATCH);
  }

  shown(campaignId: string, status: Status = 'ENABLED'): string[] {
    return this.links.filter((link) => link.campaignId === campaignId && link.status === status)
      .map(({ assetId }) => assetId).sort();
  }

  execute(tool: string, arguments_: Record<string, unknown>): Answer {
    this.calls.push({ tool, arguments: arguments_ });
    assert.equal(arguments_.customer_id, CUSTOMER);
    if (tool === GAQL) {
      if (this.written && this.failReadsAfterWrite) {
        return { data: { message: 'Synthetic read failure' }, successful: false, error: 'Synthetic read failure' };
      }
      return { data: { results: this.search(String(arguments_.query)) }, successful: true };
    }
    if (tool.startsWith('GOOGLEADS_MUTATE_')) {
      assert.equal(arguments_.partial_failure, false);
      // Google's answers on 12-14: validate_only returns no results; an applied mutation names its resource.
      return arguments_.validate_only === true
        ? { data: { results: [], successful_count: 0, total_operations_count: 1 }, successful: true }
        : { data: { results: [{ resourceName: `customers/${CUSTOMER}/campaigns/1001` }] }, successful: true };
    }
    if (tool !== BATCH) throw new Error(`Synthetic Composio has no tool ${tool}`);
    assert.equal(arguments_.partial_failure, false);
    assert.equal(typeof arguments_.validate_only, 'boolean');
    assert.equal(arguments_.response_content_type, 'MUTABLE_RESOURCE');
    const injected = this.nextBatch;
    this.nextBatch = undefined;
    if (injected instanceof Error) throw injected;
    return injected ?? this.apply(arguments_.mutate_operations as Data[], arguments_.validate_only === false);
  }

  private assetRow(id: string): Record<string, unknown> {
    const asset = this.assets.get(id)!;
    return { resourceName: `customers/${CUSTOMER}/assets/${id}`, id, finalUrls: asset.finalUrls, promotionAsset: asset.promotionAsset };
  }

  private search(query: string): Record<string, unknown>[] {
    const limit = Number(/ LIMIT (\d+)$/.exec(query)?.[1]);
    const ids = /campaign\.id IN \(([^)]*)\)/.exec(query)?.[1]?.split(', ');
    if (query === 'SELECT customer.id, customer.currency_code, customer.time_zone FROM customer LIMIT 1') {
      return [{ customer: { id: CUSTOMER, currencyCode: this.currencyCode, timeZone: this.timeZone } }];
    }
    if (query.startsWith('SELECT campaign.id, campaign.name, campaign.status FROM campaign WHERE campaign.id IN (')) {
      return ids!.flatMap((id) => {
        const campaign = this.campaigns.get(id);
        return campaign ? [{ campaign: { id, ...campaign } }] : [];
      }).slice(0, limit);
    }
    if (query.includes(" FROM campaign_asset WHERE campaign_asset.field_type = 'PROMOTION' AND campaign_asset.status ")) {
      // Google refuses a filter on a field the query does not select.
      if (ids) assert.match(query, /^SELECT campaign\.id/);
      const assetId = / AND asset\.id = (\d+)/.exec(query)?.[1];
      if (assetId) assert.match(query, /campaign_asset\.status, asset\.id /);
      const enabledOnly = query.includes("campaign_asset.status = 'ENABLED'");
      const liveCampaigns = query.includes("campaign.status != 'REMOVED'");
      if (liveCampaigns) assert.match(query, /campaign\.status, campaign_asset/);
      const withAssets = query.includes('asset.promotion_asset.promotion_target');
      return this.links.filter((link) => link.status !== 'REMOVED' && (!enabledOnly || link.status === 'ENABLED') &&
        (!ids || ids.includes(link.campaignId)) && (!assetId || link.assetId === assetId) &&
        (!liveCampaigns || this.campaigns.get(link.campaignId)?.status !== 'REMOVED') &&
        !(this.written && this.hiddenAfterWrite?.(link)))
        .slice(0, limit)
        .map((link) => ({
          campaign: { id: link.campaignId, ...this.campaigns.get(link.campaignId) },
          campaignAsset: { resourceName: linkName(link.campaignId, link.assetId), status: link.status },
          asset: withAssets ? this.assetRow(link.assetId) : { id: link.assetId },
        }));
    }
    const endDates = /^SELECT asset\.id, asset\.final_urls, .* FROM asset WHERE asset\.type = 'PROMOTION' AND asset\.promotion_asset\.end_date BETWEEN '([\d-]+)' AND '([\d-]+)'/
      .exec(query);
    if (endDates) {
      const [, from, to] = endDates;
      return [...this.assets.values()]
        .filter(({ promotionAsset }) => String(promotionAsset.endDate) >= from! && String(promotionAsset.endDate) <= to!)
        .slice(0, limit).map(({ id }) => ({ asset: this.assetRow(id) }));
    }
    const single = /^SELECT asset\.id, asset\.type, asset\.promotion_asset\.promotion_target FROM asset WHERE asset\.id = (\d+) LIMIT 1$/.exec(query);
    if (single) {
      const asset = this.assets.get(single[1]!);
      return asset ? [{ asset: { id: asset.id, type: 'PROMOTION', promotionAsset: { promotionTarget: asset.promotionAsset.promotionTarget } } }] : [];
    }
    throw new Error(`Synthetic Google Ads cannot answer ${query}`);
  }

  /** Google's validate_only: every operation checked as it would apply, nothing kept, and no results. */
  private apply(operations: Data[], commit: boolean): Answer {
    const links = this.links.map((link) => ({ ...link }));
    const assets = new Map(this.assets);
    const temporary = new Map<string, string>();
    let nextAssetId = this.nextAssetId;
    const responses: Record<string, unknown>[] = [];
    for (const [index, operation] of operations.entries()) {
      const linkOperation = operation.campaign_asset_operation;
      const assetOperation = operation.asset_operation;
      if (linkOperation?.remove) {
        const link = links.find((candidate) => candidate.status !== 'REMOVED' &&
          linkName(candidate.campaignId, candidate.assetId) === linkOperation.remove);
        if (!link) return googleRefusal(index, { mutateError: 'RESOURCE_NOT_FOUND' });
        link.status = 'REMOVED';
        responses.push({ campaign_asset_result: { resource_name: linkOperation.remove } });
      } else if (assetOperation?.create) {
        const id = String(nextAssetId++);
        temporary.set(assetOperation.create.resource_name, `customers/${CUSTOMER}/assets/${id}`);
        assets.set(id, { id, finalUrls: assetOperation.create.final_urls, promotionAsset: gaqlPromotion(assetOperation.create.promotion_asset) });
        responses.push({ asset_result: { resource_name: `customers/${CUSTOMER}/assets/${id}`, asset: { id, type: 'PROMOTION' } } });
      } else if (linkOperation?.create) {
        assert.equal(linkOperation.create.field_type, 'PROMOTION');
        const assetId = /assets\/(\d+)$/.exec(temporary.get(linkOperation.create.asset) ?? linkOperation.create.asset)?.[1];
        const campaignId = /campaigns\/(\d+)$/.exec(linkOperation.create.campaign)?.[1];
        if (!assetId || !assets.has(assetId) || !campaignId || !this.campaigns.has(campaignId)) {
          return googleRefusal(index, { mutateError: 'RESOURCE_NOT_FOUND' });
        }
        if (links.filter((link) => link.campaignId === campaignId && link.status === 'ENABLED').length >= 20) {
          return googleRefusal(index, { resourceCountLimitExceededError: 'RESOURCE_LIMIT' }, {
            trigger: { stringValue: 'ENABLED_PROMOTION_ASSET_LINKS_PER_CAMPAIGN' },
            details: { resourceCountDetails: { limit: 20, limitType: 'PROMOTION_CAMPAIGN_ASSETS_PER_CAMPAIGN', existingCount: 20 } },
          });
        }
        if (links.some((link) => link.campaignId === campaignId && link.assetId === assetId && link.status !== 'REMOVED')) {
          return googleRefusal(index, { mutateError: 'DUPLICATE_RESOURCE' });
        }
        links.push({ campaignId, assetId, status: 'ENABLED' });
        responses.push({ campaign_asset_result: {
          resource_name: linkName(campaignId, assetId), campaign_asset: { status: 'ENABLED', primary_status: 'PENDING' },
        } });
      } else {
        throw new Error('Synthetic Google Ads cannot apply this operation');
      }
    }
    if (!commit) return { data: { mutate_operation_responses: [] }, successful: true, logId: 'log_check' };
    this.links = links;
    this.assets = assets;
    this.nextAssetId = nextAssetId;
    this.written = true;
    return { data: { mutate_operation_responses: responses }, successful: true, logId: 'log_batch' };
  }
}

const FREE_TEXT = 'Synthetic free text echoing https://example.com/private';

function googleRefusal(index: number, errorCode: Record<string, string>, extra: Record<string, unknown> = {}): Answer {
  const body = { error: { code: 400, status: 'INVALID_ARGUMENT', message: FREE_TEXT, details: [{
    '@type': 'type.googleapis.com/google.ads.googleads.v26.errors.GoogleAdsFailure',
    errors: [{ errorCode, message: FREE_TEXT, ...extra, location: { fieldPathElements: [{ fieldName: 'mutate_operations', index }] } }],
  }] } };
  const text = `API Error (400): ${JSON.stringify(body)}`;
  return { data: { message: text, status_code: 400 }, successful: false, error: text };
}

function gaqlPromotion(payload: Data): Record<string, unknown> {
  const camel = (key: string) => key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
  return Object.fromEntries(Object.entries(payload).map(([key, value]) => [camel(key),
    key === 'percent_off' ? String(value)
      : key === 'money_amount_off' ? { amountMicros: String(value.amount_micros), currencyCode: value.currency_code }
      : value]));
}

const POLICY: ConnectionAccountManagedPolicy = {
  kind: 'managed',
  adapterId: 'composio',
  toolkit: 'googleads',
  principalRef: 'chickpea:membership:membership_test',
  accountRef: 'ca_google_ads',
  allowedCapabilities: ['ads.promotions.report', 'ads.promotions.plan', 'ads.promotions.schedule', 'ads.promotions.unschedule'],
  resourceConstraints: {
    customerIds: [{
      handle: 'customer_synthetic', providerRef: CUSTOMER,
      label: 'Synthetic Ads · 1234567890 · USD · ENABLED', currencyCode: 'USD',
    }],
  },
};

function promotions(t: TestContext, account: FakeGoogleAds, now = NOW) {
  t.mock.timers.enable({ apis: ['Date'], now });
  const provider = new ComposioManagedConnectionProvider({
    apiKey: 'test-key',
    getConnectedAccount: async () => ({
      id: POLICY.accountRef, status: 'ACTIVE', isDisabled: false, toolkit: 'googleads', userId: POLICY.principalRef,
    }),
    createClient: async () => ({
      sessions: { async create() { throw new Error('session execution must not be used'); } },
      tools: {
        async execute(tool, input) {
          assert.equal(input.version, COMPOSIO_TOOLKIT_VERSIONS.googleads);
          return account.execute(tool, input.arguments);
        },
      },
    }),
  });
  const call = async (capability: string, arguments_: Record<string, unknown>, mode?: 'check'): Promise<Data> => (await provider.execute({
    policy: POLICY,
    capability: capability.includes('.') ? capability : `ads.promotions.${capability}`,
    arguments: { customerHandle: 'customer_synthetic', ...arguments_ },
    mode: mode ?? 'apply',
  })).data;
  const failure = (capability: string, arguments_: Record<string, unknown>, mode?: 'check') =>
    call(capability, arguments_, mode).then(
      () => assert.fail('expected a failure'),
      (error: unknown) => {
        assert.ok(error instanceof ManagedProviderRequestError, String(error));
        return error;
      },
    );
  const schedule = async (arguments_: Record<string, unknown>) =>
    call('schedule', { ...arguments_, planId: (await call('plan', arguments_)).planId });
  return { call, failure, schedule };
}

const WINTER = {
  promotionTarget: 'Winter sale', percentOff: 20, startDate: '2026-12-20', endDate: '2026-12-31',
  finalUrl: 'https://example.com/winter', campaignIds: ['1001', '1002'],
};
/** The asset Google holds for WINTER, with no redemption dates, which read as the display dates. */
const WINTER_ASSET = { promotionTarget: 'Winter sale', percentOff: '200000', startDate: '2026-12-20', endDate: '2026-12-31' };
const ENDED = { promotionTarget: 'Fall sale', percentOff: '100000', startDate: '2026-11-01', endDate: '2026-12-13' };
const sale = (n: number, campaignIds: string[]) => ({ ...WINTER, promotionTarget: `Sale ${n}`, campaignIds });

test('a plan counts only enabled promotions toward the limit: 3 enabled and 13 paused take 17 more and block at 18', async (t) => {
  const account = new FakeGoogleAds().campaign('1001');
  for (let id = 1; id <= 16; id += 1) {
    account.promotion(String(100 + id), { ...ENDED, promotionTarget: `Old ${id}`, endDate: '2027-03-01' })
      .link('1001', String(100 + id), id <= 3 ? 'ENABLED' : 'PAUSED');
  }
  const { call, schedule } = promotions(t, account);
  const eighteen = Array.from({ length: 18 }, (_, n) => sale(n + 1, ['1001']));

  const blocked = await call('plan', { promotions: eighteen });
  assert.equal(blocked.summary.blocked, true);
  assert.deepEqual(blocked.campaigns.map(({ campaignId, enabledNow, add, enabledAfter, blocked: over }: Data) =>
    ({ campaignId, enabledNow, add, enabledAfter, over })), [{ campaignId: '1001', enabledNow: 3, add: 18, enabledAfter: 21, over: true }]);
  assert.match(blocked.summary.text, /campaign 1001 would have 21 enabled promotions, over Google's limit of 20/);
  const refused = await call('schedule', { promotions: eighteen, planId: blocked.planId });
  assert.equal(refused.status, 'blocked');
  assert.equal(account.writes().length, 0);

  const scheduled = await schedule({ promotions: eighteen.slice(0, 17) });
  assert.equal(scheduled.status, 'scheduled');
  assert.equal(account.shown('1001').length, 20);
  assert.equal(account.shown('1001', 'PAUSED').length, 13);
});

test('retirement takes only ended enabled promotions off the campaigns a plan adds to', async (t) => {
  const account = new FakeGoogleAds().campaign('1001').campaign('1002').campaign('1003')
    .promotion('201', ENDED).link('1001', '201')
    .promotion('202', { ...ENDED, promotionTarget: 'Paused ended' }).link('1001', '202', 'PAUSED')
    .promotion('203', { ...ENDED, promotionTarget: 'Ends today', endDate: '2026-12-14' }).link('1001', '203')
    .promotion('204', { ...ENDED, promotionTarget: 'Spring sale', startDate: '2027-03-01', endDate: '2027-03-31' }).link('1001', '204')
    .promotion('205', { promotionTarget: 'Always on', percentOff: '50000' }).link('1001', '205')
    .promotion('206', WINTER_ASSET).link('1002', '206').link('1002', '201')
    .link('1003', '201');
  const { call, schedule } = promotions(t, account);

  const plan = await call('plan', { promotions: [WINTER] });
  assert.deepEqual(plan.promotions[0].linksToAdd, ['1001']);
  assert.deepEqual(plan.promotions[0].alreadyLinked, ['1002']);
  assert.deepEqual(plan.campaigns.map(({ campaignId, retire }: Data) => ({ campaignId, retire })), [{
    campaignId: '1001', retire: [{ assetId: '201', promotionTarget: 'Fall sale', endDate: '2026-12-13' }],
  }]);
  assert.match(plan.summary.text, /reuses 1 existing promotion; adds 1 promotion link across 1 campaign and retires 1 that ended/i);

  const result = await schedule({ promotions: [WINTER] });
  assert.equal(result.status, 'scheduled');
  assert.deepEqual(account.shown('1001'), ['203', '204', '205', '206']);
  assert.deepEqual(account.shown('1001', 'PAUSED'), ['202']);
  assert.deepEqual(account.shown('1002'), ['201', '206']);
  assert.deepEqual(account.shown('1003'), ['201']);
});

test('an identical promotion is reused, any changed written field makes a new one, and an enabled link is skipped', async (t) => {
  const account = new FakeGoogleAds().campaign('1001').campaign('1002')
    .promotion('301', WINTER_ASSET).link('1001', '301')
    .promotion('302', { ...WINTER_ASSET, promotionTarget: 'Minimum order', ordersOverAmount: { amountMicros: '50000000', currencyCode: 'USD' } });
  const { call } = promotions(t, account);

  const same = await call('plan', { promotions: [WINTER] });
  assert.deepEqual(same.promotions[0], {
    index: 1, promotionTarget: 'Winter sale', asset: { action: 'reuse', assetId: '301' },
    linksToAdd: ['1002'], alreadyLinked: ['1001'], cannotUse: [],
  });
  assert.deepEqual((await call('plan', { promotions: [{ ...WINTER, campaignIds: ['1001'] }] })).promotions[0].asset,
    { action: 'none', assetId: '301' });

  for (const changed of [
    { promotionTarget: 'Winter sales' },
    { percentOff: 25 },
    { percentOff: undefined, moneyOff: { amountMicros: 5_000_000, currencyCode: 'USD' } },
    { promotionCode: 'WINTER' },
    { occasion: 'WINTER_SALE' },
    { startDate: '2026-12-21' },
    { endDate: '2027-01-01' },
    { redemptionStartDate: '2026-12-21' },
    { redemptionEndDate: '2027-01-15' },
    { finalUrl: 'https://example.com/winter?ref=ads' },
    { languageCode: 'en' },
  ]) {
    const plan = await call('plan', { promotions: [{ ...WINTER, ...changed }] });
    assert.deepEqual(plan.promotions[0].asset, { action: 'create' }, JSON.stringify(changed));
    assert.deepEqual(plan.promotions[0].linksToAdd, ['1001', '1002'], JSON.stringify(changed));
  }

  const minimumOrder = await call('plan', { promotions: [{ ...WINTER, promotionTarget: 'Minimum order' }] });
  assert.deepEqual(minimumOrder.promotions[0].asset, { action: 'create' });

  account.promotion('303', { ...WINTER_ASSET, promotionTarget: 'Spring sale', startDate: '2027-03-01', endDate: '2027-03-31' });
  const spring = { ...WINTER, promotionTarget: 'Spring sale', startDate: '2027-03-01', endDate: '2027-03-31' };
  const both = await call('plan', { promotions: [WINTER, spring] });
  assert.deepEqual(both.promotions.map(({ asset }: { asset: unknown }) => asset),
    [{ action: 'reuse', assetId: '301' }, { action: 'reuse', assetId: '303' }]);
});

test("today is the account's date, across a date boundary", async (t) => {
  // 2026-12-15 01:00 in Auckland, still 2026-12-14 in Los Angeles.
  const now = Date.parse('2026-12-14T12:00:00Z');
  assert.equal(accountToday('Pacific/Auckland', now), '2026-12-15');
  assert.equal(accountToday('America/Los_Angeles', now), '2026-12-14');
  const endsToday = { ...WINTER, campaignIds: ['1001'], startDate: '2026-12-01', endDate: '2026-12-14' };
  const seeded = (timeZone: string) => {
    const account = new FakeGoogleAds().campaign('1001')
      .promotion('401', { ...ENDED, endDate: '2026-12-14' }).link('1001', '401');
    account.timeZone = timeZone;
    return account;
  };

  const auckland = promotions(t, seeded('Pacific/Auckland'), now);
  const refused = await auckland.failure('plan', { promotions: [endsToday] });
  assert.equal(refused.code, 'validation_failed');
  assert.match(refused.message, /ends on 2026-12-14, before today \(2026-12-15\) in the account's time zone/);
  const aucklandPlan = await auckland.call('plan', { promotions: [WINTER] });
  assert.deepEqual(aucklandPlan.account, { timeZone: 'Pacific/Auckland', today: '2026-12-15', currencyCode: 'USD' });
  assert.deepEqual(aucklandPlan.campaigns[0].retire.map(({ assetId }: Data) => assetId), ['401']);

  t.mock.timers.reset();
  const losAngeles = promotions(t, seeded('America/Los_Angeles'), now);
  const plan = await losAngeles.call('plan', { promotions: [endsToday] });
  assert.equal(plan.account.today, '2026-12-14');
  assert.deepEqual(plan.campaigns[0].retire, []);
});

test('the plan ID holds for the same snapshot and changes with a fact it rests on; schedule refuses a stale plan', async (t) => {
  const account = new FakeGoogleAds().campaign('1001').campaign('1002');
  const { call } = promotions(t, account);
  const first = await call('plan', { promotions: [WINTER] });
  assert.match(first.planId, /^plan_[0-9a-f]{24}$/);
  assert.equal((await call('plan', { promotions: [WINTER] })).planId, first.planId);

  account.campaigns.set('1001', { name: 'Renamed campaign', status: 'ENABLED' });
  assert.equal((await call('plan', { promotions: [WINTER] })).planId, first.planId);
  assert.notEqual((await call('plan', { promotions: [WINTER], includePausedCampaigns: true })).planId, first.planId);

  account.promotion('501', ENDED).link('1002', '501');
  const fresh = await call('plan', { promotions: [WINTER] });
  assert.notEqual(fresh.planId, first.planId);

  const stale = await call('schedule', { promotions: [WINTER], planId: first.planId });
  assert.equal(stale.status, 'plan_changed');
  assert.equal(stale.plan.planId, fresh.planId);
  assert.deepEqual(stale.plan.campaigns[1].retire.map(({ assetId }: Data) => assetId), ['501']);
  assert.equal(account.writes().length, 0);
});

const GIFT = {
  promotionTarget: 'Gift cards', moneyOff: { amountMicros: 5_000_000, currencyCode: 'USD' }, promotionCode: 'GIFT5',
  occasion: 'CHRISTMAS', languageCode: 'en', startDate: '2026-12-15', endDate: '2027-01-05',
  redemptionEndDate: '2027-01-10', finalUrl: 'https://example.com/gifts', campaignIds: ['1002'],
};

test('schedule sends one batch, removals then creations with temporary IDs then links, and a rerun writes nothing', async (t) => {
  const account = new FakeGoogleAds().campaign('1001').campaign('1002')
    .promotion('501', ENDED).link('1001', '501')
    .promotion('502', {
      promotionTarget: 'Gift cards', moneyAmountOff: { amountMicros: '5000000', currencyCode: 'USD' }, promotionCode: 'GIFT5',
      occasion: 'CHRISTMAS', languageCode: 'en', startDate: '2026-12-15', endDate: '2027-01-05',
      redemptionStartDate: '2026-12-15', redemptionEndDate: '2027-01-10',
    }, ['https://example.com/gifts']);
  const { call } = promotions(t, account);
  const input = { promotions: [WINTER, GIFT] };
  const plan = await call('plan', input);
  assert.equal(plan.summary.text, 'Creates 1 promotion and reuses 1; adds 3 promotion links across 2 campaigns and retires 1 that ended. ' +
    "Every campaign stays within Google's limit of 20 enabled promotions.");

  const result = await call('schedule', { ...input, planId: plan.planId });
  assert.deepEqual(account.writes().map(({ arguments: arguments_ }) => arguments_), [{
    customer_id: CUSTOMER,
    mutate_operations: [
      { campaign_asset_operation: { remove: linkName('1001', '501') } },
      { asset_operation: { create: {
        resource_name: `customers/${CUSTOMER}/assets/-1`,
        final_urls: ['https://example.com/winter'],
        promotion_asset: {
          promotion_target: 'Winter sale', percent_off: 200_000, start_date: '2026-12-20', end_date: '2026-12-31',
          redemption_start_date: '2026-12-20', redemption_end_date: '2026-12-31',
        },
      } } },
      { campaign_asset_operation: { create: {
        campaign: `customers/${CUSTOMER}/campaigns/1001`, asset: `customers/${CUSTOMER}/assets/-1`, field_type: 'PROMOTION',
      } } },
      { campaign_asset_operation: { create: {
        campaign: `customers/${CUSTOMER}/campaigns/1002`, asset: `customers/${CUSTOMER}/assets/-1`, field_type: 'PROMOTION',
      } } },
      { campaign_asset_operation: { create: {
        campaign: `customers/${CUSTOMER}/campaigns/1002`, asset: `customers/${CUSTOMER}/assets/502`, field_type: 'PROMOTION',
      } } },
    ],
    partial_failure: false,
    validate_only: false,
    response_content_type: 'MUTABLE_RESOURCE',
  }]);
  assert.deepEqual(result, {
    status: 'scheduled',
    verified: true,
    message: 'Scheduled and confirmed in Google Ads: 3 promotion links added across 2 campaigns, 1 new promotion created, 1 ended promotion retired.',
    planId: plan.planId,
    assets: [
      { index: 1, promotionTarget: 'Winter sale', assetId: '9001', created: true },
      { index: 2, promotionTarget: 'Gift cards', assetId: '502', created: false },
    ],
    campaigns: [
      { campaignId: '1001', linked: ['9001'], retired: ['501'], enabledAfter: 1 },
      { campaignId: '1002', linked: ['9001', '502'], retired: [], enabledAfter: 2 },
    ],
  });

  const rerun = await call('schedule', { ...input, planId: plan.planId });
  assert.equal(rerun.status, 'already_scheduled');
  assert.equal(rerun.message, 'Everything in this plan is already scheduled; nothing would change.');
  assert.equal(account.writes().length, 1);
});

test('schedule does not call a promotion already scheduled when its campaigns cannot take it', async (t) => {
  const account = new FakeGoogleAds().campaign('1001').campaign('1002');
  const { call } = promotions(t, account);
  const { planId } = await call('plan', { promotions: [WINTER] });
  account.campaigns.set('1001', { name: 'Synthetic campaign 1001', status: 'PAUSED' });
  account.campaigns.delete('1002');

  const result = await call('schedule', { promotions: [WINTER], planId });
  assert.equal(result.status, 'nothing_to_schedule');
  assert.match(result.message, /^Nothing would change: every named campaign either shows its promotion already or cannot take it/);
  assert.deepEqual(result.plan.promotions[0].cannotUse,
    [{ campaignId: '1001', reason: 'paused' }, { campaignId: '1002', reason: 'not_found' }]);
  assert.equal(account.writes().length, 0);
});

test('a rerun after success is already scheduled even when one named campaign cannot take the promotion', async (t) => {
  const account = new FakeGoogleAds().campaign('1001').campaign('1002', 'PAUSED');
  const { call } = promotions(t, account);
  const { planId } = await call('plan', { promotions: [WINTER] });
  assert.equal((await call('schedule', { promotions: [WINTER], planId })).status, 'scheduled');

  const rerun = await call('schedule', { promotions: [WINTER], planId });
  assert.equal(rerun.status, 'already_scheduled');
  assert.deepEqual(rerun.plan.promotions[0].cannotUse, [{ campaignId: '1002', reason: 'paused' }]);
  assert.equal(account.writes().length, 1);
});

test('a refused batch names the failing promotion and campaign, applies nothing, and never echoes Google free text', async (t) => {
  const account = new FakeGoogleAds().campaign('1001').campaign('1002');
  const { call, failure } = promotions(t, account);
  const input = { promotions: [WINTER] };
  const { planId } = await call('plan', input);

  account.nextBatch = googleRefusal(2, { resourceCountLimitExceededError: 'RESOURCE_LIMIT' }, {
    trigger: { stringValue: 'ENABLED_PROMOTION_ASSET_LINKS_PER_CAMPAIGN' },
    details: { resourceCountDetails: { limit: 20, limitType: 'PROMOTION_CAMPAIGN_ASSETS_PER_CAMPAIGN', existingCount: 20 } },
  });
  const limit = await failure('schedule', { ...input, planId });
  assert.equal(limit.code, 'provider_unavailable');
  assert.equal(limit.message, 'Google Ads refused this request, so nothing was applied: adding promotion 1 (Winter sale) to campaign 1002 ' +
    'failed with RESOURCE_LIMIT (ENABLED_PROMOTION_ASSET_LINKS_PER_CAMPAIGN; limit 20; already 20).');
  assert.equal(limit.metadata.definiteFailure, true);
  assert.equal(limit.metadata.capabilityToolDispatched, true);
  assert.equal(limit.metadata.providerTool, BATCH);

  const violation = JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', message: FREE_TEXT, details: [{
    '@type': 'type.googleapis.com/google.rpc.BadRequest',
    fieldViolations: [{ field: 'mutate_operations[0].asset_operation.create.promotion_asset.occasion', description: FREE_TEXT }],
  }] } });
  account.nextBatch = { data: { message: `API Error (400): ${violation}` }, successful: false, error: `API Error (400): ${violation}` };
  const invalid = await failure('schedule', { ...input, planId });
  assert.match(invalid.message, /^Google Ads refused this request, so nothing was applied: creating promotion 1 \(Winter sale\) failed with INVALID_ARGUMENT\.$/);

  account.nextBatch = { data: { message: FREE_TEXT }, successful: false, error: FREE_TEXT };
  const unreadable = await failure('schedule', { ...input, planId });
  assert.equal(unreadable.code, 'provider_unavailable');
  assert.match(unreadable.message, /^Composio reported that the managed connection request did not succeed/);

  account.nextBatch = { data: { mutate_operation_responses: [{}], partial_failure_error: googleRefusal(0, { mutateError: 'RESOURCE_NOT_FOUND' }).data }, successful: true };
  const partial = await failure('schedule', { ...input, planId });
  assert.equal(partial.code, 'ambiguous');

  for (const error of [limit, invalid, partial]) assert.doesNotMatch(error.message, /free text/);
  for (const error of [limit, invalid, unreadable, partial]) assert.doesNotMatch(error.message, /example\.com\/private/);
  assert.equal(account.writes().length, 4);
  assert.deepEqual(account.shown('1001'), []);
  assert.deepEqual([...account.assets.keys()], []);
});

test('a Google Ads quota refusal is throttled with its retry delay', async (t) => {
  const account = new FakeGoogleAds().campaign('1001').campaign('1002');
  const { call, failure } = promotions(t, account);
  const input = { promotions: [WINTER] };
  const { planId } = await call('plan', input);
  account.nextBatch = googleRefusal(0, { quotaError: 'RESOURCE_TEMPORARILY_EXHAUSTED' }, {
    details: { quotaErrorDetails: { rateScope: 'DEVELOPER', rateName: 'Requests', retryDelay: '30s' } },
  });

  const throttled = await failure('schedule', { ...input, planId });
  assert.equal(throttled.code, 'throttled');
  assert.equal(throttled.metadata.retryAfterMs, 30_000);
  assert.equal(throttled.message, 'Google Ads rate limit reached, so nothing was applied; retry after 30 seconds.');
});

test('schedule reports success only once Google Ads shows each change, and says when it cannot', async (t) => {
  const hidden = new FakeGoogleAds().campaign('1001').campaign('1002');
  hidden.hiddenAfterWrite = (link) => link.campaignId === '1002' && link.assetId === '9001';
  const first = promotions(t, hidden);
  const unconfirmed = await first.schedule({ promotions: [WINTER] });
  assert.equal(unconfirmed.status, 'applied_unverified');
  assert.equal(unconfirmed.verified, false);
  assert.deepEqual(unconfirmed.mismatches, ['campaign 1002 does not show promotion 9001 as enabled']);
  assert.match(unconfirmed.message, /accepted the request, but Chickpea could not confirm every change/);

  t.mock.timers.reset();
  const unread = new FakeGoogleAds().campaign('1001').campaign('1002');
  unread.failReadsAfterWrite = true;
  const second = promotions(t, unread);
  const blind = await second.schedule({ promotions: [WINTER] });
  assert.equal(blind.status, 'applied_unverified');
  assert.deepEqual(blind.mismatches, ["Chickpea could not read the campaigns' promotions back from Google Ads"]);
  assert.deepEqual(blind.assets, [{ index: 1, promotionTarget: 'Winter sale', assetId: '9001', created: true }]);
});

test('promotion tools refuse a customer outside the selection before any call', async (t) => {
  const account = new FakeGoogleAds().campaign('1001');
  const { call } = promotions(t, account);
  for (const capability of ['report', 'plan', 'schedule', 'unschedule']) {
    await assert.rejects(call(capability, { customerHandle: 'customer_other', promotions: [WINTER], assetId: '701' }),
      /resource is not selected/);
    await assert.rejects(call(capability, { customerId: '9999999999', promotions: [WINTER], assetId: '701' }),
      /customerId is provider-controlled/);
  }
  assert.deepEqual(account.calls, []);
});

test('a timeout or 5xx after the batch is dispatched is ambiguous, and before it is not', async (t) => {
  const account = new FakeGoogleAds().campaign('1001').campaign('1002').promotion('801', WINTER_ASSET).link('1001', '801');
  const { call, failure } = promotions(t, account);
  const { planId } = await call('plan', { promotions: [WINTER] });
  account.nextBatch = Object.assign(new Error('gateway failed after forwarding'), { status: 502 });
  const scheduled = await failure('schedule', { promotions: [WINTER], planId });
  assert.equal(scheduled.code, 'ambiguous');
  assert.equal(scheduled.metadata.capabilityToolDispatched, true);

  account.nextBatch = Object.assign(new Error('gateway failed after forwarding'), { status: 504 });
  const unscheduled = await failure('unschedule', { assetId: '801' });
  assert.equal(unscheduled.code, 'ambiguous');

  const reads = new FakeGoogleAds();
  reads.execute = () => { throw Object.assign(new Error('gateway failed'), { status: 502 }); };
  t.mock.timers.reset();
  const before = await promotions(t, reads).failure('schedule', { promotions: [WINTER], planId });
  assert.equal(before.code, 'provider_unavailable');
  assert.equal(before.metadata.capabilityToolDispatched, false);

  // A check applies nothing, so one whose answer is lost changed nothing either.
  account.nextBatch = Object.assign(new Error('gateway failed after forwarding'), { status: 502 });
  const checked = await failure('schedule', { promotions: [WINTER], planId }, 'check');
  assert.equal(checked.code, 'provider_unavailable');
  assert.equal(checked.metadata.capabilityToolDispatched, true);
});

test('promotion input is refused before any call, and against the account before any write', async (t) => {
  const account = new FakeGoogleAds().campaign('1001').campaign('1002');
  const { failure } = promotions(t, account);
  const plan = await loadManagedCapability('ads.promotions.plan');
  assert.ok(plan);
  assert.equal(v.safeParse(plan.input, { customerHandle: 'customer_synthetic', promotions: [WINTER, GIFT] }).success, true);
  const invalid: Array<Record<string, unknown>> = [
    { promotionTarget: '' },
    { promotionTarget: 'x'.repeat(21) },
    { percentOff: 12.345 },
    { percentOff: 0 },
    { percentOff: 5e-9 },
    { percentOff: 101 },
    { moneyOff: { amountMicros: 5_000_000, currencyCode: 'USD' } },
    { percentOff: undefined },
    { percentOff: undefined, moneyOff: { amountMicros: 5_000_001, currencyCode: 'USD' } },
    { promotionCode: 'X'.repeat(16) },
    { occasion: 'GROUNDHOG_DAY' },
    { endDate: '2026-12-19' },
    { startDate: '2026-02-30' },
    { redemptionStartDate: '2027-01-02', redemptionEndDate: '2027-01-01' },
    { finalUrl: 'http://example.com/winter' },
    { finalUrl: 'https://person:secret@example.com/winter' },
    { campaignIds: [] },
    { campaignIds: ['1001', '1001'] },
    { campaignIds: ['0123'] },
  ];
  for (const change of invalid) {
    const promotion = { ...WINTER, ...change };
    assert.equal(v.safeParse(plan.input, { customerHandle: 'customer_synthetic', promotions: [promotion] }).success, false,
      JSON.stringify(change));
    const refused = await failure('plan', { promotions: [promotion] });
    assert.equal(refused.code, 'validation_failed', JSON.stringify(change));
  }
  for (const promotions_ of [Array.from({ length: 21 }, (_, n) => sale(n, ['1001'])), [WINTER, { ...WINTER }]]) {
    assert.equal((await failure('plan', { promotions: promotions_ })).code, 'validation_failed');
  }
  assert.deepEqual(account.calls, []);

  const euros = await failure('plan', { promotions: [{ ...GIFT, moneyOff: { amountMicros: 5_000_000, currencyCode: 'EUR' } }] });
  assert.match(euros.message, /is in EUR, but this account uses USD/);
  const ended = await failure('plan', { promotions: [{ ...WINTER, startDate: '2026-12-01', endDate: '2026-12-13' }] });
  assert.match(ended.message, /ends on 2026-12-13, before today \(2026-12-14\)/);
  for (const refused of [euros, ended]) {
    assert.equal(refused.code, 'validation_failed');
    assert.equal(refused.metadata.capabilityToolDispatched, false);
  }
  assert.equal(account.writes().length, 0);
});

test("the promotion report counts each campaign's enabled promotions by timing and lists the recent ones", async (t) => {
  const account = new FakeGoogleAds().campaign('1001').campaign('1002', 'PAUSED').campaign('1003', 'REMOVED').campaign('1004')
    .promotion('901', WINTER_ASSET).link('1001', '901').link('1002', '901').link('1003', '901')
    .promotion('902', ENDED).link('1001', '902')
    .promotion('903', { ...ENDED, promotionTarget: 'Summer sale', endDate: '2026-08-31' }).link('1001', '903')
    .promotion('904', { promotionTarget: 'Always on', moneyAmountOff: { amountMicros: '10000000', currencyCode: 'USD' } }).link('1001', '904')
    .promotion('905', { ...WINTER_ASSET, promotionTarget: 'Paused here' }).link('1001', '905', 'PAUSED');
  const { call } = promotions(t, account);

  const report = await call('report', {});
  assert.deepEqual(report.account, { timeZone: 'America/New_York', today: '2026-12-14', currencyCode: 'USD' });
  assert.deepEqual(report.campaigns, [{
    campaignId: '1001', name: 'Synthetic campaign 1001', status: 'ENABLED', enabledLinks: 4, limit: 20, remaining: 16,
    live: 0, scheduled: 1, undated: 1, ended: 2,
  }]);
  assert.deepEqual(report.promotions.map(({ assetId, timing, campaignIds }: Data) => ({ assetId, timing, campaignIds })), [
    { assetId: '901', timing: 'scheduled', campaignIds: ['1001', '1002'] },
    { assetId: '904', timing: 'undated', campaignIds: ['1001'] },
    { assetId: '902', timing: 'ended', campaignIds: ['1001'] },
  ]);
  assert.equal(report.promotions[0].percentOff, 20);
  assert.deepEqual(report.promotions[1].moneyOff, { amountMicros: 10_000_000, currencyCode: 'USD' });
  assert.deepEqual(report.coverage, { complete: true, enabledLinksRead: 5, endedSince: '2026-11-14' });

  const named = await call('report', { campaignIds: ['1002', '1004', '1005'] });
  assert.deepEqual(named.campaigns.map(({ campaignId, status, enabledLinks }: Data) => ({ campaignId, status, enabledLinks })), [
    { campaignId: '1002', status: 'PAUSED', enabledLinks: 1 },
    { campaignId: '1004', status: 'ENABLED', enabledLinks: 0 },
  ]);
  assert.deepEqual(named.notFound, ['1005']);
});

test('unschedule takes one promotion off its campaigns in one batch, leaves paused links, and scheduling again restores it', async (t) => {
  const account = new FakeGoogleAds().campaign('1001').campaign('1002').campaign('1003')
    .promotion('951', WINTER_ASSET).link('1001', '951').link('1002', '951').link('1003', '951', 'PAUSED');
  const { call, schedule } = promotions(t, account);

  const result = await call('unschedule', { assetId: '951' });
  assert.deepEqual(result, {
    status: 'unscheduled', verified: true,
    message: 'Removed and confirmed in Google Ads: the promotion is off 2 campaigns.',
    assetId: '951', promotionTarget: 'Winter sale', removedFrom: ['1001', '1002'], notLinked: [],
  });
  assert.deepEqual(account.writes().map(({ arguments: arguments_ }) => arguments_.mutate_operations), [[
    { campaign_asset_operation: { remove: linkName('1001', '951') } },
    { campaign_asset_operation: { remove: linkName('1002', '951') } },
  ]]);
  assert.deepEqual(account.shown('1003', 'PAUSED'), ['951']);

  const again = await call('unschedule', { assetId: '951', campaignIds: ['1001'] });
  assert.equal(again.status, 'nothing_to_unschedule');
  assert.deepEqual(again.notLinked, ['1001']);
  assert.equal(account.writes().length, 1);

  const restored = await schedule({ promotions: [WINTER] });
  assert.equal(restored.status, 'scheduled');
  assert.deepEqual(restored.assets, [{ index: 1, promotionTarget: 'Winter sale', assetId: '951', created: false }]);
  assert.deepEqual([account.shown('1001'), account.shown('1002')], [['951'], ['951']]);

  t.mock.timers.reset();
  const notPromotion = await promotions(t, new FakeGoogleAds()).failure('unschedule', { assetId: '999' });
  assert.match(notPromotion.message, /Asset 999 is not a promotion in this account/);
});

// Defect caught: a check that applies, reads back, or skips the exits a real schedule takes before writing.
test('in a check, schedule sends the planned batch as validate_only, changes nothing, reads nothing back, and keeps its exits', async (t) => {
  const account = new FakeGoogleAds().campaign('1001').campaign('1002').promotion('501', ENDED).link('1001', '501');
  const { call } = promotions(t, account);
  const input = { promotions: [WINTER] };
  const { planId } = await call('plan', input);
  const before = account.calls.length;

  const checked = await call('schedule', { ...input, planId }, 'check');
  assert.equal(checked.status, 'checked');
  assert.equal(checked.applied, false);
  assert.equal(checked.message, 'Google Ads checked these changes and would accept them. Nothing was changed, because this is a practice run.');
  assert.equal(checked.planId, planId);
  assert.equal(checked.plan.summary.linksToAdd, 2);
  const made = account.calls.slice(before);
  assert.equal(made.at(-1)?.tool, BATCH, 'the batch is the last call: no readback');
  assert.deepEqual(account.writes().map(({ arguments: arguments_ }) => [arguments_.validate_only, arguments_.partial_failure]), [[true, false]]);
  assert.deepEqual([account.shown('1001'), account.shown('1002'), [...account.assets.keys()]], [['501'], [], ['501']]);

  assert.equal((await call('schedule', { ...input, planId: 'plan_000000000000000000000000' }, 'check')).status, 'plan_changed');
  const full = new FakeGoogleAds().campaign('1001');
  for (let id = 1; id <= 20; id += 1) full.promotion(String(100 + id), { ...ENDED, promotionTarget: `Old ${id}`, endDate: '2027-03-01' }).link('1001', String(100 + id));
  t.mock.timers.reset();
  const atLimit = promotions(t, full);
  const blocked = { promotions: [sale(1, ['1001'])] };
  assert.equal((await atLimit.call('schedule', { ...blocked, planId: (await atLimit.call('plan', blocked)).planId }, 'check')).status, 'blocked');
  const shownAlready = new FakeGoogleAds().campaign('1001').campaign('1002').promotion('601', WINTER_ASSET).link('1001', '601').link('1002', '601');
  t.mock.timers.reset();
  const done = promotions(t, shownAlready);
  assert.equal((await done.call('schedule', { ...input, planId: (await done.call('plan', input)).planId }, 'check')).status, 'already_scheduled');
  assert.equal(full.writes().length + shownAlready.writes().length, 0);
  assert.equal(account.writes().length, 1);
});

// Defect caught: a refused check reported as something other than the refusal a real schedule gets.
test('a check Google refuses fails with the error a real schedule would, and applies nothing', async (t) => {
  const account = new FakeGoogleAds().campaign('1001').campaign('1002');
  const { call, failure } = promotions(t, account);
  const input = { promotions: [WINTER] };
  const { planId } = await call('plan', input);
  const refusal = () => googleRefusal(2, { resourceCountLimitExceededError: 'RESOURCE_LIMIT' }, {
    trigger: { stringValue: 'ENABLED_PROMOTION_ASSET_LINKS_PER_CAMPAIGN' },
    details: { resourceCountDetails: { limit: 20, limitType: 'PROMOTION_CAMPAIGN_ASSETS_PER_CAMPAIGN', existingCount: 20 } },
  });
  account.nextBatch = refusal();
  const real = await failure('schedule', { ...input, planId });
  account.nextBatch = refusal();
  const checked = await failure('schedule', { ...input, planId }, 'check');
  assert.deepEqual([checked.code, checked.message, checked.metadata.definiteFailure], [real.code, real.message, real.metadata.definiteFailure]);
  assert.deepEqual(account.writes().map(({ arguments: arguments_ }) => arguments_.validate_only), [false, true]);
  assert.deepEqual([...account.assets.keys()], []);
});

test('in a check, unschedule sends its removals as validate_only, keeps every link, and reads nothing back', async (t) => {
  const account = new FakeGoogleAds().campaign('1001').campaign('1002').promotion('951', WINTER_ASSET).link('1001', '951').link('1002', '951');
  const { call } = promotions(t, account);
  const checked = await call('unschedule', { assetId: '951' }, 'check');
  assert.deepEqual(checked, {
    status: 'checked', applied: false,
    message: 'Google Ads checked taking this promotion off 2 campaigns and would accept it. Nothing was changed, because this is a practice run.',
    assetId: '951', promotionTarget: 'Winter sale', removedFrom: ['1001', '1002'], notLinked: [],
  });
  assert.equal(account.calls.at(-1)?.tool, BATCH, 'the batch is the last call: no readback');
  assert.deepEqual(account.writes().map(({ arguments: arguments_ }) => arguments_.validate_only), [true]);
  assert.deepEqual([account.shown('1001'), account.shown('1002')], [['951'], ['951']]);
  assert.equal((await call('unschedule', { assetId: '951', campaignIds: ['1003'] }, 'check')).status, 'nothing_to_unschedule');
  assert.equal(account.writes().length, 1);
});

/** An input for each write a check covers; the test fails when the catalog checks one this table lacks. */
const CHECK_INPUTS: Record<string, Record<string, unknown>> = {
  'ads.campaigns.create_paused': { name: 'Paused campaign', campaignBudgetId: '888', containsEuPoliticalAdvertising: false },
  'ads.campaigns.rename': { campaignId: '1001', name: 'Renamed campaign' },
  'ads.campaigns.pause': { campaignId: '1001' },
  'ads.campaigns.enable': { campaignId: '1001' },
  'ads.budgets.create': { name: 'Daily budget', amountMicros: 25_000_000, currencyCode: 'USD' },
  'ads.budgets.update_amount': { campaignBudgetId: '888', amountMicros: 25_000_000, currencyCode: 'USD' },
  'ads.ad_groups.create_paused': { campaignId: '1001', name: 'Paused ad group' },
  'ads.ad_groups.rename': { adGroupId: '999', name: 'Renamed ad group' },
  'ads.ad_groups.pause': { adGroupId: '999' },
  'ads.ad_groups.enable': { adGroupId: '999' },
  'ads.keywords.create_paused': { adGroupId: '999', text: 'winter boots', matchType: 'PHRASE' },
  'ads.keywords.pause': { adGroupId: '999', criterionId: '555' },
  'ads.keywords.enable': { adGroupId: '999', criterionId: '555' },
  'ads.ads.create_paused': {
    adGroupId: '999', finalUrls: ['https://example.com/winter'], headlines: ['Winter', 'Boots', 'Sale'], descriptions: ['Warm boots.', 'Free returns.'],
  },
  'ads.ads.pause': { adGroupId: '999', adId: '444' },
  'ads.ads.enable': { adGroupId: '999', adId: '444' },
  'ads.promotions.schedule': { promotions: [WINTER] },
  'ads.promotions.unschedule': { assetId: '951' },
};

// Defect caught: a checked write that sends validate_only false in a check, or true in Slack, or applies in a check.
test('every write the catalog checks sends only validate_only calls in a check and real ones in Slack', async (t) => {
  const checked = MANAGED_CONNECTOR_CATALOG.list().flatMap(({ capabilities }) => capabilities.filter(({ check }) => check).map(({ id }) => id));
  assert.deepEqual(Object.keys(CHECK_INPUTS).sort(), [...checked].sort());
  for (const mode of ['check', 'apply'] as const) {
    for (const capability of checked) {
      const account = new FakeGoogleAds().campaign('1001').campaign('1002').promotion('951', ENDED).link('1001', '951');
      t.mock.timers.reset();
      const { call } = promotions(t, account);
      const input = CHECK_INPUTS[capability]!;
      const planned = capability === 'ads.promotions.schedule' ? { planId: (await call('plan', input)).planId } : {};
      const reads = account.calls.length;
      const result = await call(capability, { ...input, ...planned }, mode === 'check' ? 'check' : undefined);
      const sent = account.calls.slice(reads).filter(({ tool }) => tool !== GAQL);
      assert.equal(sent.length, 1, capability);
      assert.deepEqual(sent.map(({ arguments: arguments_ }) => [arguments_.validate_only, arguments_.partial_failure]),
        [[mode === 'check', false]], `${capability} in ${mode}`);
      if (mode === 'check') {
        assert.equal(result.status, 'checked', capability);
        assert.equal(result.applied, false, capability);
        assert.deepEqual([account.shown('1001'), account.shown('1002')], [['951'], []], capability);
      }
    }
  }
});

// Defect caught: a check reported as changing nothing when the service's answer shows it applied, or a check sent at a pin no one measured.
test('a check whose answer shows applied results is ambiguous, and a toolkit pin other than the measured one sends no check', async (t) => {
  const account = new FakeGoogleAds().campaign('1001').campaign('1002').promotion('951', ENDED).link('1001', '951');
  const { call, failure } = promotions(t, account);
  const execute = account.execute.bind(account);
  // Composio ignoring validate_only: Google applies the change and names what it made.
  account.execute = (tool, arguments_) => tool.startsWith('GOOGLEADS_MUTATE_')
    ? { data: { results: [{ resourceName: `customers/${CUSTOMER}/campaigns/1001` }] }, successful: true }
    : tool === BATCH
      ? { data: { mutate_operation_responses: [{ campaign_asset_result: { resource_name: linkName('1002', '951') } }] }, successful: true }
      : execute(tool, arguments_);
  const { planId } = await call('plan', { promotions: [WINTER] });
  for (const [capability, input] of [
    ['ads.campaigns.pause', { campaignId: '1001' }],
    ['schedule', { promotions: [WINTER], planId }],
    ['unschedule', { assetId: '951' }],
  ] as const) {
    const applied = await failure(capability, input, 'check');
    assert.equal(applied.code, 'ambiguous', capability);
    assert.match(applied.message, /^The service answered this check as if it had made the change, so it may have\./);
  }
  // An accepted answer that shows no empty result list, counts a success, or carries an error beside results proves nothing.
  for (const answer of [
    { data: {}, successful: true },
    { data: { results: [], successful_count: 1, total_operations_count: 1 }, successful: true },
    { data: { data: { results: [{ resourceName: `customers/${CUSTOMER}/campaigns/1001` }] }, results: [] }, successful: true },
    { data: { results: [{ resourceName: `customers/${CUSTOMER}/campaigns/1001` }] }, error: 'Synthetic error' },
  ]) {
    account.execute = (tool, arguments_) => tool.startsWith('GOOGLEADS_MUTATE_') ? answer : execute(tool, arguments_);
    const unproven = await failure('ads.campaigns.pause', { campaignId: '1001' }, 'check');
    assert.equal(unproven.code, 'ambiguous', JSON.stringify(answer));
  }
  account.execute = execute;
  assert.equal((await call('ads.campaigns.pause', { campaignId: '1001' })).successful, true, 'in Slack the same answer is a success');

  const versions = COMPOSIO_TOOLKIT_VERSIONS as unknown as Record<string, string>;
  const pinned = versions.googleads!;
  versions.googleads = '20270101_00';
  try {
    const before = account.calls.length;
    const unmeasured = await failure('ads.campaigns.pause', { campaignId: '1001' }, 'check');
    assert.equal(unmeasured.code, 'validation_failed');
    assert.match(unmeasured.message, /has not confirmed that this service's checks change nothing at its current version/);
    assert.equal(account.calls.length, before, 'nothing was sent');
  } finally {
    versions.googleads = pinned;
  }
});

// Defect caught: a capability that forgets its check, or a lookup that reaches a write tool, sending a real write from a practice run.
test('in a check, a call that would make the change is refused before it leaves, whoever sends it', async (t) => {
  const account = new FakeGoogleAds().campaign('1001').campaign('1002').promotion('951', ENDED).link('1001', '951');
  const { failure, call } = promotions(t, account);
  const schedule = GOOGLE_ADS_PROMOTION_CAPABILITIES['ads.promotions.schedule']!;
  const real = { customer_id: CUSTOMER, mutate_operations: [], response_content_type: 'MUTABLE_RESOURCE' };
  const run = schedule.run!;
  try {
    for (const sent of [{ ...real, validate_only: false, partial_failure: false }, { ...real, validate_only: true, partial_failure: true }, { ...real }]) {
      schedule.run = async (_input, calls) => {
        await calls.write(BATCH, sent);
        return { data: {} };
      };
      const refused = await failure('schedule', { promotions: [WINTER], planId: 'plan_000000000000000000000000' }, 'check');
      assert.equal(refused.code, 'validation_failed');
      assert.match(refused.message, /^A practice run only checks this change, and this call would make it, so Chickpea sent nothing$/);
      assert.equal(refused.metadata.remoteCallCount, 0);
      assert.equal(refused.metadata.capabilityToolDispatched, false);
    }
  } finally {
    schedule.run = run;
  }
  const unschedule = GOOGLE_ADS_PROMOTION_CAPABILITIES['ads.promotions.unschedule']!;
  unschedule.beforeDispatch = async (_input, read) => {
    await read('GOOGLEADS_MUTATE_CAMPAIGNS', { customer_id: CUSTOMER, operations: [], validate_only: false, partial_failure: false });
  };
  try {
    const refused = await failure('unschedule', { assetId: '951' }, 'check');
    assert.equal(refused.code, 'validation_failed');
    assert.match(refused.message, /only checks this change/);
  } finally {
    delete unschedule.beforeDispatch;
  }
  assert.deepEqual(account.calls, []);
  // The session seam (a client without direct tool execution) passes the same gate.
  const sessionCalls: string[] = [];
  const sessions = new ComposioManagedConnectionProvider({
    apiKey: 'test-key',
    createClient: async () => ({
      sessions: { async create() {
        return { async execute(tool: string) { sessionCalls.push(tool); return { data: {}, successful: true }; } };
      } },
    }),
  });
  unschedule.beforeDispatch = async (_input, read) => {
    await read('GOOGLEADS_MUTATE_CAMPAIGNS', { customer_id: CUSTOMER, operations: [], validate_only: false, partial_failure: false });
  };
  try {
    await assert.rejects(sessions.execute({
      policy: POLICY, capability: 'ads.promotions.unschedule', arguments: { customerHandle: 'customer_synthetic', assetId: '951' }, mode: 'check',
    }), /only checks this change/);
  } finally {
    delete unschedule.beforeDispatch;
  }
  assert.deepEqual(sessionCalls, []);
  const report = await call('report', {}, 'check');
  assert.deepEqual(report.promotions.map(({ assetId }: Data) => assetId), ['951'], 'a read in a practice run reads as in Slack');
  assert.ok(account.calls.length > 0 && account.calls.every(({ tool }) => tool === GAQL));
});

test('Google refusals read codes, indexes, counts, and retry delays from either casing, once each', () => {
  const snake = { error: { details: [{ errors: [{
    error_code: { quota_error: 'RESOURCE_EXHAUSTED' },
    location: { field_path_elements: [{ field_name: 'mutate_operations', index: 4 }] },
    details: { quota_error_details: { retry_delay: '1.5s' } },
  }] }] } };
  const text = `API Error (429): ${JSON.stringify(snake)}`;
  assert.deepEqual(googleAdsRefusals({ error: text, data: { message: text } }), [{
    index: 4, codes: ['RESOURCE_EXHAUSTED'], quota: true, retryAfterMs: 1_500,
  }]);
  assert.deepEqual(googleAdsRefusals({ error: 'API Error (400): not json', data: {} }), []);
});
