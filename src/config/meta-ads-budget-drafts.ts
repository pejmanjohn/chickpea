import { readBoundedBytes } from '../http/bounded-body.ts';
import { McpConnectionChangedError } from './mcp-errors.ts';
import {
  canonicalMetaAdsAccountId,
  metaAdsRuntimeAllowedTools,
  metaAdsRuntimeConstraint,
  metaAdsWriteOwnershipTargets,
} from './meta-ads-policy.ts';
import {
  META_ADS_UNSTAGED_PUBLISH_REFUSAL,
  MetaAdsWriteRefusal,
  formatUsdCents,
  metaAdsBudgetCents,
  metaAdsDailyBudgetRequest,
  type MetaAdsBudgetEdit,
  type MetaAdsWritePlan,
} from './meta-ads-write-guard.ts';
import type { McpConnectionConfig } from './types.ts';

const DRAFT_READ_TOOL = 'ads_get_ad_entities';
const STAGE_TOOL = 'ads_update_entity';
const PUBLISH_TOOL = 'ads_activate_entity';
/** Graph's reads and the draft read share it, so the write still fits in Flue's 30 s call. */
const PRE_DISPATCH_DEADLINE_MS = 12_000;
const STAGE_ANSWER_DEADLINE_MS = 30_000;
const MAX_ANSWER_BYTES = 512_000;
const MAX_DRAFT_RECORDS = 1_000;

const NOTHING_CONFIRMED = "Meta Ads could not confirm this campaign's pending edits. No ad changes were sent.";
const STAGE_UNREADABLE = "Meta's answer to this budget change could not be read, so the change may be staged. " +
  'Read the campaign and its pending draft before any other write.';

/** What this conversation staged on a campaign, and the live daily budget it was staged over. */
interface MetaAdsBudgetBinding {
  accountId: string;
  /** The one budget that may publish; none once Meta refused the stage that set it. */
  dailyBudget: number | undefined;
  startBudget: number;
  /**
   * Every budget this conversation sent or adopted for the campaign, newest
   * last. A lost or refused stage can leave any of them in the draft, and a
   * newer approval may replace it; only `dailyBudget` publishes.
   */
  staged: readonly number[];
}

const MAX_STAGED_VALUES = 8;

/** One staged object as Meta's draft read lists it. Chickpea reads only these fields. */
export interface MetaAdsDraftRecord {
  ad_object_id: string;
  action?: unknown;
  status?: unknown;
  validation_status?: unknown;
  active_errors?: unknown;
  values?: unknown;
}

export interface MetaAdsCampaignDrafts {
  records: MetaAdsDraftRecord[];
  /** Meta left a cursor: there are more staged campaigns than this page holds. */
  hasMore: boolean;
}

/** What is staged on the campaign itself. Staged children are left alone by a publish of the campaign alone. */
export type MetaAdsCampaignDraft =
  | { kind: 'none' }
  | { kind: 'unconfirmed' }
  | { kind: 'budget-only'; dailyBudget: number }
  | { kind: 'conflict'; fields: string[] };

export type MetaAdsStageOutcome = 'staged' | 'applied' | 'paused' | 'failed' | 'unreadable';

type MetaAdsBudgetEditOutcome =
  | MetaAdsStageOutcome
  | 'in_flight' | 'not_staged' | 'transport' | 'missing_grants' | 'stale_start' | 'drafts_unconfirmed'
  | 'pending_edits' | 'adopted' | 'draft_mismatch' | 'deadline' | 'sent' | 'auth_rejected' | 'lost';

interface MetaAdsBudgetEditTarget {
  /** `other`: any other update or activation of the entity, claimed so it can't slip into a draft being published. */
  phase: 'stage' | 'publish' | 'other';
  /** The entity the call changes: a campaign for a stage or publish. */
  campaignId: string;
  entity: 'campaign' | 'ad set' | 'ad';
  accountId: string;
  /** The ad account as the call wrote it, which the draft read sends back. */
  accountArgument: string;
}

export interface MetaAdsBudgetEditIo {
  /** The connection as the latest check read it. */
  server: McpConnectionConfig;
  grant: readonly string[];
  transport: 'streamable-http' | 'sse';
  /** The connection's guarded MCP fetch, which rechecks the connection before it sends. */
  fetch: typeof fetch;
  url: string;
  /** The write's outbound headers: its token, session and protocol version. */
  headers: Headers;
}

/**
 * One conversation's budget edits on one Meta connection: on each campaign,
 * the change this conversation staged, which only it may publish, and whether
 * a stage or publish for the campaign is being sent now.
 */
export class MetaAdsBudgetDrafts {
  readonly #bindings = new Map<string, MetaAdsBudgetBinding>();
  readonly #inFlight = new Set<string>();

  constructor(private readonly connectionId: string) {}

  /**
   * Claim the campaign a stage or publish call names before anything about it
   * is read, so a parallel call on it is refused. Any other call gets
   * undefined. A publish of nothing this conversation staged is refused here.
   */
  claim(name: string, argumentsValue: unknown, signal: AbortSignal): MetaAdsBudgetEditCall | undefined {
    const target = metaAdsBudgetEditTarget(name, argumentsValue);
    if (!target) return undefined;
    const log = (outcome: MetaAdsBudgetEditOutcome) => {
      if (target.phase === 'other') return;
      console.info({ event: 'chickpea.meta_ads.budget_edit', connectionId: this.connectionId, phase: target.phase, outcome });
    };
    const { campaignId, entity } = target;
    if (this.#inFlight.has(campaignId)) {
      log('in_flight');
      throw new MetaAdsWriteRefusal(`Another change to this ${entity} is still being sent. Read the ${entity} before ` +
        'trying again. No ad changes were sent.');
    }
    const binding = this.#bindings.get(campaignId);
    if (target.phase === 'publish' && (binding?.accountId !== target.accountId || binding.dailyBudget === undefined)) {
      log('not_staged');
      throw new MetaAdsWriteRefusal(META_ADS_UNSTAGED_PUBLISH_REFUSAL);
    }
    this.#inFlight.add(campaignId);
    return new MetaAdsBudgetEditCall(this.#bindings, () => this.#inFlight.delete(campaignId), target, log, signal);
  }
}

/** A claimed update or activation, from its verified plan to Meta's whole answer. */
export class MetaAdsBudgetEditCall {
  /** Bounds Graph's reads and the draft read before dispatch. */
  readonly deadline: AbortSignal;
  #plan: MetaAdsWritePlan = { kind: 'send' };

  constructor(
    private readonly bindings: Map<string, MetaAdsBudgetBinding>,
    readonly release: () => void,
    private readonly target: MetaAdsBudgetEditTarget,
    private readonly log: (outcome: MetaAdsBudgetEditOutcome) => void,
    private readonly signal: AbortSignal,
  ) {
    this.deadline = AbortSignal.any([AbortSignal.timeout(PRE_DISPATCH_DEADLINE_MS), signal]);
  }

  /**
   * Everything a stage or publish needs between the guard's plan and
   * dispatch: the tools to finish it, an unchanged live budget, and a draft
   * read that shows nothing on the campaign but what may be sent. A plan to
   * send as is, such as a paused campaign's budget, needs none of it.
   */
  async prepare(plan: MetaAdsWritePlan, io: MetaAdsBudgetEditIo): Promise<void> {
    if ((plan.kind === 'stage-daily-budget' && this.target.phase !== 'stage') ||
        (plan.kind === 'publish-daily-budget' && this.target.phase !== 'publish')) {
      this.#refuse('not_staged', META_ADS_UNSTAGED_PUBLISH_REFUSAL);
    }
    this.#plan = plan;
    if (plan.kind === 'send') return;
    const accountId = plan.kind === 'stage-daily-budget' ? plan.edit.accountId : plan.accountId;
    if (io.transport !== 'streamable-http') {
      this.#refuse('transport', "This Meta Ads connection can't change an active campaign's budget. Use Ads " +
        'Manager to change it. No ad changes were sent.');
    }
    if (!metaAdsBudgetEditToolsGranted(io.server, io.grant, accountId)) {
      this.#refuse('missing_grants', "To change an active campaign's budget, this Agent needs Meta Ads' campaign " +
        'read and activation tools for this ad account, as well as the update tool. No ad changes were sent. An ' +
        'Admin can add them in Chickpea Admin.');
    }
    const binding = this.bindings.get(this.target.campaignId);
    if (plan.kind === 'publish-daily-budget') {
      if (binding?.dailyBudget === undefined) this.#refuse('not_staged', META_ADS_UNSTAGED_PUBLISH_REFUSAL);
      if (plan.liveDailyBudget !== binding.startBudget) {
        this.#refuse('stale_start', `The campaign's live daily budget changed from ${formatUsdCents(binding.startBudget)} ` +
          `to ${formatUsdCents(plan.liveDailyBudget)} after the change was staged. Nothing was published; the staged ` +
          'change is still in Ads Manager.');
      }
      const draft = await this.#campaignDraft(io);
      if (draft.kind !== 'budget-only' || draft.dailyBudget !== binding.dailyBudget) {
        this.#refuse('draft_mismatch', `The campaign's pending draft no longer matches the staged change ` +
          `(${draftMismatch(draft)}). Nothing was published.`);
      }
      return;
    }
    const { edit } = plan;
    const draft = await this.#campaignDraft(io);
    if (draft.kind === 'none') return;
    if (draft.kind === 'budget-only' && draft.dailyBudget === edit.dailyBudget) {
      // Sending it again changes nothing; a lost answer or another conversation staged it.
      this.bindings.set(edit.campaignId, {
        accountId: edit.accountId, dailyBudget: edit.dailyBudget, startBudget: binding?.startBudget ?? plan.liveDailyBudget,
        staged: withStaged(binding, edit.dailyBudget),
      });
      this.#refuse('adopted', 'This campaign already has this change staged and unpublished: a daily budget of ' +
        `${formatUsdCents(edit.dailyBudget)}. Nothing new was sent. Publish it to finish.`);
    }
    // A budget this conversation staged may be replaced by a newer approval.
    if (draft.kind === 'budget-only' && binding?.staged.includes(draft.dailyBudget)) return;
    const fields = draft.kind === 'conflict' ? draft.fields : ['daily_budget'];
    this.#refuse('pending_edits', `This campaign already has unpublished edits in Ads Manager` +
      `${fields.length > 0 ? ` (${fields.join(', ')})` : ''}. No ad changes were sent. Ask the person to publish or ` +
      'discard them in Ads Manager first.');
  }

  /** What is staged on the campaign, read within the deadline. Anything Chickpea can't confirm refuses. */
  async #campaignDraft(io: MetaAdsBudgetEditIo): Promise<Exclude<MetaAdsCampaignDraft, { kind: 'unconfirmed' }>> {
    let drafts: MetaAdsCampaignDrafts;
    try {
      drafts = await readCampaignDrafts({
        ...io, accountArgument: this.target.accountArgument, campaignId: this.target.campaignId, signal: this.deadline,
      });
    } catch (error) {
      this.log('drafts_unconfirmed');
      throw error;
    }
    const draft = classifyCampaignDraft(drafts.records, drafts.hasMore, this.target.campaignId);
    if (draft.kind === 'unconfirmed') this.#refuse('drafts_unconfirmed', NOTHING_CONFIRMED);
    return draft;
  }

  /**
   * Dispatch the write. A stage binds the campaign to the edit as it is sent,
   * and a publish unbinds it, whatever comes back: one staging publishes once.
   * A refused token or a connection change undoes either, since Meta did
   * nothing; the transport retries a refused token.
   */
  async send(dispatch: () => Promise<Response>): Promise<Response> {
    const plan = this.#plan;
    if (plan.kind === 'send') {
      // A publish whose checks never ran must not reach Meta.
      if (this.target.phase === 'publish') this.#refuse('not_staged', META_ADS_UNSTAGED_PUBLISH_REFUSAL);
      return dispatch();
    }
    if (this.deadline.aborted) this.#refuse('deadline', NOTHING_CONFIRMED);
    const { campaignId } = this.target;
    const previous = this.bindings.get(campaignId);
    const restore = () => {
      if (previous) this.bindings.set(campaignId, previous);
      else this.bindings.delete(campaignId);
    };
    if (plan.kind === 'stage-daily-budget') {
      this.bindings.set(campaignId, {
        accountId: plan.edit.accountId, dailyBudget: plan.edit.dailyBudget, startBudget: plan.liveDailyBudget,
        staged: withStaged(previous, plan.edit.dailyBudget),
      });
    } else {
      this.bindings.delete(campaignId);
    }
    this.log('sent');
    let response: Response;
    try {
      response = await dispatch();
    } catch (error) {
      if (error instanceof McpConnectionChangedError) {
        restore();
        throw error;
      }
      this.log('lost');
      // The stage may have reached Meta: it stays bound, and publishable after a draft read that matches.
      throw plan.kind === 'stage-daily-budget' ? new MetaAdsWriteRefusal(STAGE_UNREADABLE) : error;
    }
    if (response.status === 401 || response.status === 403) {
      restore();
      this.log('auth_rejected');
    }
    return response;
  }

  /**
   * Meta's answer, read whole and passed on byte for byte, so the entity
   * stays claimed until Meta has answered: no other edit can join a draft
   * while one is being written or published. A stage Meta applied, paused or
   * refused leaves nothing to publish. A refused one keeps the budgets this
   * conversation staged, so a draft it left can still be replaced. A stage
   * answer that can't be read keeps the binding, and the model reads before
   * writing again.
   */
  async answered(response: Response, requestId: unknown): Promise<Response> {
    const plan = this.#plan;
    if (response.status === 401 || response.status === 403) return response;
    const deadline = AbortSignal.any([AbortSignal.timeout(STAGE_ANSWER_DEADLINE_MS), this.signal]);
    if (plan.kind !== 'stage-daily-budget') {
      try {
        return rebuilt(response, await readBoundedBytes(response, {
          maxBytes: MAX_ANSWER_BYTES, onOversize: () => new Error('oversize'), signal: deadline, onAbort: () => new Error('deadline'),
        }));
      } catch {
        this.log('unreadable');
        // Meta may still be writing this edit into the draft, so a budget staged earlier must be staged again.
        const binding = this.bindings.get(this.target.campaignId);
        if (binding) this.bindings.set(this.target.campaignId, { ...binding, dailyBudget: undefined });
        throw new MetaAdsWriteRefusal(`Meta's answer to this change could not be read, so it may have been made. ` +
          `Read the ${this.target.entity} before any other write.`);
      }
    }
    const read = await readAnswer(response, requestId, deadline);
    const outcome = read ? classifyStageAnswer(read.answer, plan.edit) : 'unreadable';
    this.log(outcome);
    if (!read || outcome === 'unreadable') throw new MetaAdsWriteRefusal(STAGE_UNREADABLE);
    const { campaignId } = this.target;
    const binding = this.bindings.get(campaignId);
    if (outcome === 'applied' || outcome === 'paused') this.bindings.delete(campaignId);
    else if (outcome === 'failed' && binding) this.bindings.set(campaignId, { ...binding, dailyBudget: undefined });
    return rebuilt(response, read.bytes);
  }

  #refuse(outcome: MetaAdsBudgetEditOutcome, message: string): never {
    this.log(outcome);
    throw new MetaAdsWriteRefusal(message);
  }
}

/**
 * The entity an update or activation changes, from its own arguments, and
 * whether it stages or publishes a campaign's budget. Every one is claimed:
 * another edit can't slip into a draft between its read and its publish.
 */
function metaAdsBudgetEditTarget(name: string, argumentsValue: unknown): MetaAdsBudgetEditTarget | undefined {
  if ((name !== PUBLISH_TOOL && name !== STAGE_TOOL) || !isRecord(argumentsValue) ||
      typeof argumentsValue.ad_account_id !== 'string' || typeof argumentsValue.entity_id !== 'string') return undefined;
  const accountArgument = argumentsValue.ad_account_id;
  const accountId = canonicalMetaAdsAccountId(accountArgument);
  const entity = ENTITY_WORDS[String(argumentsValue.entity_type)];
  if (!accountId || !entity) return undefined;
  if (name === PUBLISH_TOOL && Object.hasOwn(argumentsValue, 'object_ids')) {
    // Refuses any selector but the campaign's own ID before the campaign is claimed.
    const [campaignId] = metaAdsWriteOwnershipTargets(name, argumentsValue);
    return { phase: 'publish', campaignId: campaignId!, entity, accountId, accountArgument };
  }
  const request = metaAdsDailyBudgetRequest(name, argumentsValue);
  return request
    ? { phase: 'stage', campaignId: request.campaignId, entity, accountId, accountArgument }
    : { phase: 'other', campaignId: argumentsValue.entity_id, entity, accountId, accountArgument };
}

const ENTITY_WORDS: Readonly<Record<string, MetaAdsBudgetEditTarget['entity']>> = {
  campaign: 'campaign', ad_set: 'ad set', ad: 'ad',
};

/** The same answer from bytes already read. */
function rebuilt(response: Response, bytes: Uint8Array): Response {
  const headers = new Headers(response.headers);
  headers.delete('content-length');
  headers.delete('content-encoding');
  return new Response(new Uint8Array(bytes), { status: response.status, statusText: response.statusText, headers });
}

function withStaged(binding: MetaAdsBudgetBinding | undefined, dailyBudget: number): number[] {
  return [...(binding?.staged ?? []).filter((value) => value !== dailyBudget), dailyBudget].slice(-MAX_STAGED_VALUES);
}

/**
 * The draft read needs a grant that reaches the account, and stored discovery
 * that lists the two arguments only Chickpea sends it. Publishing needs the
 * activation grant too, or a staged change could never be finished.
 */
function metaAdsBudgetEditToolsGranted(server: McpConnectionConfig, grant: readonly string[], accountId: string): boolean {
  const runtime = metaAdsRuntimeAllowedTools(server);
  const readArguments = server.discoveredTools.find(({ name }) => name === DRAFT_READ_TOOL)?.inputSchema?.propertyNames ?? [];
  return [DRAFT_READ_TOOL, PUBLISH_TOOL].every((tool) => grant.includes(tool) && runtime.includes(tool) &&
      Object.values(metaAdsRuntimeConstraint(server, tool) ?? {}).flat()
        .some((approved) => canonicalMetaAdsAccountId(approved) === accountId)) &&
    ['object_ids', 'object_state'].every((name) => readArguments.includes(name));
}

/**
 * Meta's staged objects in one campaign's subtree, read by Chickpea and never
 * shown to the model. Meta scopes drafts to the calling user, so these are the
 * drafts the write's own token can publish. Anything unreadable refuses.
 */
export async function readCampaignDrafts(input: Omit<MetaAdsBudgetEditIo, 'server' | 'grant' | 'transport'> & {
  accountArgument: string;
  campaignId: string;
  signal: AbortSignal;
}): Promise<MetaAdsCampaignDrafts> {
  const id = `chickpea-meta-drafts-${crypto.randomUUID()}`;
  const headers = new Headers(input.headers);
  headers.delete('content-length');
  const body = JSON.stringify({
    jsonrpc: '2.0', id, method: 'tools/call',
    params: {
      name: DRAFT_READ_TOOL,
      arguments: {
        ad_account_id: input.accountArgument, level: 'campaign', object_ids: [input.campaignId], object_state: 'draft',
      },
    },
  });
  let response: Response;
  try {
    response = await input.fetch(new Request(input.url, { method: 'POST', headers, body, signal: input.signal }));
  } catch {
    throw new MetaAdsWriteRefusal(NOTHING_CONFIRMED);
  }
  const read = await readAnswer(response, id, input.signal);
  const drafts = read && campaignDraftsIn(read.answer);
  if (!drafts) throw new MetaAdsWriteRefusal(NOTHING_CONFIRMED);
  return drafts;
}

/**
 * The campaign's own staged edit. Records for other objects, such as its ad
 * sets, are left out: publishing `object_ids: [campaign]` leaves them staged.
 */
export function classifyCampaignDraft(
  records: readonly MetaAdsDraftRecord[],
  hasMore: boolean,
  campaignId: string,
): MetaAdsCampaignDraft {
  const own = records.filter((record) => record.ad_object_id === campaignId);
  if (own.length === 0) return hasMore ? { kind: 'unconfirmed' } : { kind: 'none' };
  const dailyBudget = own.length === 1 ? validatedDailyBudgetDraft(own[0]!) : undefined;
  if (dailyBudget !== undefined) return { kind: 'budget-only', dailyBudget };
  const fields = own.flatMap(({ values }) => isRecord(values) ? Object.keys(values) : [])
    .filter((field) => /^[a-z][a-z0-9_]{0,63}$/.test(field));
  return { kind: 'conflict', fields: [...new Set(fields)].slice(0, 12) };
}

/**
 * Meta's answer to a stage. Its fields can sit in the structured result or
 * its text, and inside a `result` JSON string; every copy must agree.
 */
export function classifyStageAnswer(answer: Record<string, unknown>, edit: MetaAdsBudgetEdit): MetaAdsStageOutcome {
  if ('error' in answer) return 'failed';
  const result = answer.result;
  if (!isRecord(result)) return 'unreadable';
  const found = toolPayloads(result).flatMap((payload) => {
    const record = stageRecordIn(payload, 0);
    return record ? [record] : [];
  });
  const record = found.length > 0 && found.every((entry) => JSON.stringify(entry) === JSON.stringify(found[0]))
    ? found[0] : undefined;
  if (record?.status_forced_to_paused === true) return 'paused';
  if (result.isError === true || record?.success === false) return 'failed';
  if (!record) return 'unreadable';
  const errors = record.active_errors === undefined ? [] : jsonValue(record.active_errors);
  if (!Array.isArray(errors)) return 'unreadable';
  if (errors.length > 0) return 'failed';
  if (record.success !== true) return 'unreadable';
  if (record.is_draft === false) return 'applied';
  if (record.is_draft !== true || record.status_forced_to_paused !== false) return 'unreadable';
  if (record.updated_fields !== undefined) {
    const updated = jsonValue(record.updated_fields);
    if (!isRecord(updated) || Object.keys(updated).length !== 1 ||
        metaAdsBudgetCents(updated.daily_budget) !== edit.dailyBudget) return 'unreadable';
  }
  return 'staged';
}

function stageRecordIn(value: unknown, depth: number): Record<string, unknown> | undefined {
  if (!isRecord(value) || depth > 3) return undefined;
  if (['success', 'is_draft', 'status_forced_to_paused'].some((key) => Object.hasOwn(value, key))) return value;
  return stageRecordIn(jsonValue(value.result), depth + 1);
}

/** A validated edit of the campaign's daily budget alone, to a whole new amount. */
function validatedDailyBudgetDraft(record: MetaAdsDraftRecord): number | undefined {
  const { values } = record;
  if (record.action !== 'modify' || record.status !== 'EDITING' || record.validation_status !== 'VALIDATED' ||
      !emptyErrors(record.active_errors) || !isRecord(values) || Object.keys(values).length !== 1 ||
      !isRecord(values.daily_budget)) return undefined;
  return metaAdsBudgetCents(values.daily_budget.new);
}

function draftMismatch(draft: Exclude<MetaAdsCampaignDraft, { kind: 'unconfirmed' }>): string {
  switch (draft.kind) {
    case 'none': return 'no staged change was found';
    case 'budget-only': return `it now holds a daily budget of ${formatUsdCents(draft.dailyBudget)}`;
    case 'conflict': return `it holds other edits or validation errors${draft.fields.length > 0 ? ` (${draft.fields.join(', ')})` : ''}`;
  }
}

function campaignDraftsIn(answer: Record<string, unknown>): MetaAdsCampaignDrafts | undefined {
  const result = answer.result;
  if ('error' in answer || !isRecord(result) || result.isError === true) return undefined;
  const pages = toolPayloads(result).map(draftsPage);
  const first = pages[0];
  if (!first || pages.some((page) => !page || JSON.stringify(page) !== JSON.stringify(first))) return undefined;
  return first;
}

/**
 * Meta puts the drafts in `ad_drafts`, a JSON string. Its tool text puts a draft page's cursor at the top level,
 * and its live reads answer with `pagination.next_cursor`, so either one means more pages.
 */
function draftsPage(payload: unknown): MetaAdsCampaignDrafts | undefined {
  if (!isRecord(payload)) return undefined;
  const records = jsonValue(payload.ad_drafts);
  const cursors = [payload.next_cursor, isRecord(payload.pagination) ? payload.pagination.next_cursor : undefined];
  if (!Array.isArray(records) || records.length > MAX_DRAFT_RECORDS ||
      !records.every((record) => isRecord(record) && typeof record.ad_object_id === 'string' &&
        /^[0-9]{1,32}$/.test(record.ad_object_id)) ||
      cursors.some((cursor) => cursor !== undefined && cursor !== null && typeof cursor !== 'string')) return undefined;
  return { records: records as MetaAdsDraftRecord[], hasMore: cursors.some((cursor) => typeof cursor === 'string' && cursor !== '') };
}

/** A tool result's structured content and each text block that holds JSON. */
function toolPayloads(result: Record<string, unknown>): unknown[] {
  const blocks = Array.isArray(result.content) ? result.content : [];
  return [
    ...(result.structuredContent === undefined ? [] : [result.structuredContent]),
    ...blocks.flatMap((block) => {
      if (!isRecord(block) || block.type !== 'text') return [];
      const value = jsonValue(block.text);
      return value === undefined ? [] : [value];
    }),
  ];
}

/**
 * The JSON-RPC answer to `requestId` in a bounded response, as JSON or as an
 * event stream, with the bytes it came in. Anything else reads as nothing.
 */
async function readAnswer(
  response: Response,
  requestId: unknown,
  signal: AbortSignal,
): Promise<{ bytes: Uint8Array; answer: Record<string, unknown> } | undefined> {
  const type = (response.headers.get('content-type') ?? '').split(';', 1)[0]!.trim().toLowerCase();
  if (response.status !== 200 || (type !== 'application/json' && type !== 'text/event-stream')) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  let bytes: Uint8Array;
  try {
    bytes = await readBoundedBytes(response, {
      maxBytes: MAX_ANSWER_BYTES, onOversize: () => new Error('oversize'), signal, onAbort: () => new Error('deadline'),
    });
  } catch {
    return undefined;
  }
  const text = new TextDecoder().decode(bytes);
  const messages = type === 'text/event-stream' ? eventData(text) : [text];
  const answers = messages.map((message) => jsonValue(message)).filter((value): value is Record<string, unknown> =>
    isRecord(value) && value.jsonrpc === '2.0' && ('result' in value || 'error' in value) &&
      (value.id === requestId || (typeof value.id === 'string' && typeof requestId === 'number' &&
        Number(value.id) === requestId)));
  return answers.length === 1 ? { bytes, answer: answers[0]! } : undefined;
}

/** Each event's data in an event stream. */
function eventData(text: string): string[] {
  return text.replace(/\r\n?/g, '\n').split(/\n\n+/).flatMap((event) => {
    const lines = event.split('\n').filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).replace(/^ /, ''));
    return lines.length > 0 ? [lines.join('\n')] : [];
  });
}

function emptyErrors(value: unknown): boolean {
  const errors = value === undefined ? [] : jsonValue(value);
  return Array.isArray(errors) && errors.length === 0;
}

/** A value Meta may send as is or as its JSON. */
function jsonValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
