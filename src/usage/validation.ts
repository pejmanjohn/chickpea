import {
  ESTIMATE_COMPLETENESS_VALUES,
  MODEL_CREDENTIAL_SOURCE_KINDS,
  PRICE_UNKNOWN_REASONS,
  USAGE_COMPLETENESS_VALUES,
  USAGE_CONVERSATION_KINDS,
  USAGE_GROUP_BY_VALUES,
  USAGE_OPERATION_KINDS,
  USAGE_OPERATION_STATUSES,
  USAGE_UNKNOWN_REASONS,
  RUN_STEP_OUTCOMES,
  RUN_STEP_READ_MOST,
  RUN_STEP_REASONS,
  RUN_STEP_SERVICE_CHARS,
  RUN_STEP_SOURCES,
  RUN_STEP_TOOL_NAME,
  RUN_STEP_UNNAMED_TOOL,
  RUN_STEP_WROTE,
  RUN_STEPS_JSON_BYTES,
  RUN_STEPS_MOST,
  type AdmitUsageOperationInput,
  type NormalizedUsageQuery,
  type PutModelCredentialInput,
  type PutRunStepsInput,
  type RecordUsageTerminalInput,
  type RunStep,
  type UsageFilters,
  type UsageQuery,
  type UsageRunHistoryScope,
  type UsageTerminalStatus,
} from './types.ts';
import { UsageStateError } from './store-error.ts';
import {
  hasCredentialLikeContent,
  hasDisallowedControlCharacter,
} from '../security/content-validation.ts';
import type { AgentModelSource } from '../config/types.ts';
import { validSlackTs } from '../slack/types.ts';
import {
  MODEL_REQUEST_PURPOSES,
  type ModelRequestFundingSource,
  type ModelRequestOutcome,
  type ModelRequestRecord,
} from './model-requests.ts';

const OPAQUE_ID = /^[A-Za-z0-9][A-Za-z0-9:._/@-]{0,255}$/;
const MAX_QUERY_RANGE_MS = 366 * 24 * 60 * 60 * 1_000;
const MAX_FILTER_VALUES = 10;
const MAX_LABEL_BYTES = 160;
const MAX_MODEL_BYTES = 320;
const MAX_REQUEST_TEXT_BYTES = 256;
const MODEL_REQUEST_OUTCOMES = ['completed', 'stopped', 'error'] as const satisfies readonly ModelRequestOutcome[];
const MODEL_REQUEST_FUNDING_SOURCES = ['customer', 'platform'] as const satisfies readonly ModelRequestFundingSource[];

export function normalizeAdmitUsageOperation(input: AdmitUsageOperationInput): AdmitUsageOperationInput {
  const operationKind = enumValue(input.operationKind, USAGE_OPERATION_KINDS, 'operation kind');
  const conversationKind = enumValue(
    input.conversationKind,
    USAGE_CONVERSATION_KINDS,
    'conversation kind',
  );
  const channelLabel = conversationKind === 'direct_message'
    ? null
    : optionalLabel(input.channelLabel, 'channel label');
  const credentialVersion = optionalPositiveInteger(input.credentialVersion, 'credential version');
  const normalized: AdmitUsageOperationInput = {
    operationId: opaqueId(input.operationId, 'operation ID'),
    operationKind,
    sourceId: opaqueId(input.sourceId, 'source ID'),
    ...(input.runId ? { runId: opaqueId(input.runId, 'Run ID') } : {}),
    startedAt: timestamp(input.startedAt, 'started time'),
    installationId: opaqueId(input.installationId, 'installation ID'),
    workspaceId: optionalId(input.workspaceId, 'workspace ID'),
    agentId: optionalId(input.agentId, 'Agent ID'),
    agentLabel: optionalLabel(input.agentLabel, 'Agent label'),
    channelId: optionalId(input.channelId, 'channel ID'),
    channelLabel,
    conversationKind,
    slackMessageTs: optionalSlackTs(input.slackMessageTs ?? null),
    slackThreadTs: optionalSlackTs(input.slackThreadTs ?? null),
    routineId: optionalId(input.routineId ?? null, 'routine ID'),
    routineLabel: optionalLabel(input.routineLabel ?? null, 'routine label'),
    routineRunId: optionalId(input.routineRunId ?? null, 'routine run ID'),
    requesterMembershipId: optionalId(input.requesterMembershipId, 'requester membership ID'),
    executionPrincipalId: optionalId(input.executionPrincipalId, 'execution principal ID'),
    modelSource: optionalModelSource(input.modelSource),
    workspaceDefaultRevision: optionalPositiveInteger(
      input.workspaceDefaultRevision,
      'Workspace default revision',
    ),
    catalogRevision: optionalId(input.catalogRevision, 'model catalog revision'),
    requestedProvider: optionalId(input.requestedProvider, 'requested provider'),
    requestedModel: optionalModel(input.requestedModel, 'requested model'),
    credentialRefId: optionalId(input.credentialRefId, 'credential reference'),
    credentialVersion,
  };
  if (operationKind === 'routine_run' && !normalized.routineRunId) {
    invalid('A routine operation requires a routine run ID.');
  }
  if (operationKind !== 'routine_run' && normalized.routineRunId) {
    invalid('A non-routine operation cannot carry a routine run ID.');
  }
  if ((normalized.credentialRefId === null) !== (normalized.credentialVersion === null)) {
    invalid('Credential reference and version must be recorded together.');
  }
  if (
    normalized.modelSource === 'workspace_default' &&
    normalized.workspaceDefaultRevision === null
  ) {
    invalid('Workspace-default usage requires its frozen revision.');
  }
  if (
    normalized.modelSource !== 'workspace_default' &&
    normalized.workspaceDefaultRevision !== null
  ) {
    invalid('Only Workspace-default usage may carry its revision.');
  }
  return normalized;
}

/** A step row as the store keeps it: bounded names, enums, and under 8 KB of steps together. */
export function normalizePutRunSteps(input: PutRunStepsInput): PutRunStepsInput {
  if (!Array.isArray(input.steps) || input.steps.length > RUN_STEPS_MOST) invalid('Run steps must list at most 25 steps.');
  if (!Array.isArray(input.read) || input.read.length > RUN_STEP_READ_MOST) invalid('Run steps must name at most 20 services read.');
  if (!Number.isSafeInteger(input.moreSteps) || input.moreSteps < 0) invalid('More steps must be a non-negative count.');
  const steps: RunStep[] = input.steps.map((step) => {
    if (step.kind !== 'tool') invalid('A run step is a tool call.');
    // The tracker's stand-in for a name that is not an identifier is the one stored name with spaces.
    if (typeof step.tool !== 'string' || !(RUN_STEP_TOOL_NAME.test(step.tool) || step.tool === RUN_STEP_UNNAMED_TOOL)) invalid('A run step\'s tool name is invalid.');
    const outcome = enumValue(step.outcome, RUN_STEP_OUTCOMES, 'step outcome');
    const wrote = enumValue(step.wrote, RUN_STEP_WROTE, 'step wrote');
    if ((outcome === 'ok') !== (step.reason === undefined)) invalid('A step carries a reason exactly when its outcome is not ok.');
    return {
      kind: 'tool',
      ...(step.service === undefined ? {} : { service: serviceName(step.service) }),
      tool: step.tool,
      outcome,
      ...(step.reason === undefined ? {} : { reason: enumValue(step.reason, RUN_STEP_REASONS, 'step reason') }),
      ...(step.responseCut === undefined ? {} : { responseCut: enumValue(step.responseCut, ['saved', 'partial'] as const, 'cut response') }),
      wrote,
    };
  });
  const normalized: PutRunStepsInput = {
    operationId: opaqueId(input.operationId, 'operation ID'),
    steps,
    moreSteps: input.moreSteps,
    read: input.read.map(serviceName),
    source: enumValue(input.source, RUN_STEP_SOURCES, 'step source'),
  };
  if (byteLength(JSON.stringify(steps)) > RUN_STEPS_JSON_BYTES) invalid('Run steps exceed their size bound.');
  return normalized;
}

function serviceName(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || Array.from(value).length > RUN_STEP_SERVICE_CHARS ||
      hasDisallowedControlCharacter(value) || hasCredentialLikeContent(value)) {
    invalid('A service name is invalid.');
  }
  return value;
}

export function normalizeRecordUsageTerminal(
  input: RecordUsageTerminalInput,
): RecordUsageTerminalInput {
  const usageCompleteness = enumValue(
    input.usageCompleteness,
    USAGE_COMPLETENESS_VALUES,
    'usage completeness',
  );
  const estimateCompleteness = enumValue(
    input.estimateCompleteness,
    ESTIMATE_COMPLETENESS_VALUES,
    'estimate completeness',
  );
  const normalized: RecordUsageTerminalInput = {
    operationId: opaqueId(input.operationId, 'operation ID'),
    executionId: opaqueId(input.executionId, 'execution ID'),
    ...(input.runExecutionId
      ? { runExecutionId: opaqueId(input.runExecutionId, 'Run execution ID') }
      : {}),
    ...(input.billingRunId ? { billingRunId: opaqueId(input.billingRunId, 'Billing run ID') } : {}),
    status: terminalStatus(input.status),
    finishedAt: timestamp(input.finishedAt, 'finished time'),
    observedAt: timestamp(input.observedAt, 'observed time'),
    providerRoute: optionalId(input.providerRoute, 'provider route'),
    requestedProvider: optionalId(input.requestedProvider, 'requested provider'),
    requestedModel: optionalModel(input.requestedModel, 'requested model'),
    returnedProvider: optionalId(input.returnedProvider, 'returned provider'),
    returnedModel: optionalModel(input.returnedModel, 'returned model'),
    credentialRefId: optionalId(input.credentialRefId, 'credential reference'),
    credentialVersion: optionalPositiveInteger(input.credentialVersion, 'credential version'),
    usageCompleteness,
    inputTokens: optionalTokenCount(input.inputTokens, 'input tokens'),
    outputTokens: optionalTokenCount(input.outputTokens, 'output tokens'),
    cacheReadTokens: optionalTokenCount(input.cacheReadTokens ?? null, 'cache read tokens'),
    cacheWriteTokens: optionalTokenCount(input.cacheWriteTokens ?? null, 'cache write tokens'),
    totalTokens: optionalTokenCount(input.totalTokens, 'total tokens'),
    usageUnknownReason: optionalEnum(
      input.usageUnknownReason,
      USAGE_UNKNOWN_REASONS,
      'usage unknown reason',
    ),
    estimateCompleteness,
    estimateAmountMicros: optionalMoney(input.estimateAmountMicros),
    estimateCurrency: optionalCurrency(input.estimateCurrency),
    priceVersionId: optionalId(input.priceVersionId, 'price version ID'),
    priceUnknownReason: optionalEnum(
      input.priceUnknownReason,
      PRICE_UNKNOWN_REASONS,
      'price unknown reason',
    ),
  };
  validateCredentialPair(normalized.credentialRefId, normalized.credentialVersion);
  validateUsage(normalized);
  validateEstimate(normalized);
  return normalized;
}

export function normalizeModelRequestRecord(input: ModelRequestRecord): ModelRequestRecord {
  const outputTokens = tokenCount(input.outputTokens?.total, 'output tokens');
  const cacheWriteTokens = tokenCount(input.cacheWriteTokens?.total, 'cache write tokens');
  const normalized: ModelRequestRecord = {
    requestId: requestText(input.requestId, 'request ID'),
    purpose: enumValue(input.purpose, MODEL_REQUEST_PURPOSES, 'request purpose'),
    installationId: requestText(input.installationId, 'installation ID'),
    runId: requestText(input.runId, 'Run ID'),
    attemptId: requestText(input.attemptId, 'attempt ID'),
    agentId: input.agentId === null ? null : requestText(input.agentId, 'Agent ID'),
    provider: requestText(input.provider, 'provider'),
    model: model(input.model, 'model'),
    fundingSource: enumValue(input.fundingSource, MODEL_REQUEST_FUNDING_SOURCES, 'funding source'),
    outcome: enumValue(input.outcome, MODEL_REQUEST_OUTCOMES, 'request outcome'),
    inputTokens: tokenCount(input.inputTokens, 'input tokens'),
    outputTokens: {
      total: outputTokens,
      reasoning: tokenPart(input.outputTokens.reasoning, outputTokens, 'reasoning tokens'),
    },
    cacheReadTokens: tokenCount(input.cacheReadTokens, 'cache read tokens'),
    cacheWriteTokens: {
      total: cacheWriteTokens,
      oneHour: tokenPart(input.cacheWriteTokens.oneHour, cacheWriteTokens, 'one-hour cache write tokens'),
    },
    priceVersionId: optionalId(input.priceVersionId, 'price version ID'),
    listPriceUsdMicros: optionalMoney(input.listPriceUsdMicros),
    priceUnknownReason: optionalEnum(input.priceUnknownReason, PRICE_UNKNOWN_REASONS, 'price unknown reason'),
    providerCostUsdMicros: optionalMoney(input.providerCostUsdMicros),
    providerResponseId: optionalRequestText(input.providerResponseId, 'provider response ID'),
    providerServiceTier: optionalRequestText(input.providerServiceTier, 'provider service tier'),
    providerInferenceGeo: optionalRequestText(input.providerInferenceGeo, 'provider inference region'),
    finishedAt: timestamp(input.finishedAt, 'finished time'),
  };
  const priced = normalized.priceVersionId !== null;
  if (
    priced !== (normalized.listPriceUsdMicros !== null) ||
    priced !== (normalized.priceUnknownReason === null)
  ) {
    invalid('A priced request requires a price version and amount; an unpriced one requires only a reason.');
  }
  return normalized;
}

export function normalizeModelCredential(
  input: PutModelCredentialInput,
): PutModelCredentialInput {
  return {
    credentialRefId: opaqueId(input.credentialRefId, 'credential reference'),
    version: positiveInteger(input.version, 'credential version'),
    providerId: opaqueId(input.providerId, 'credential provider'),
    sourceKind: enumValue(input.sourceKind, MODEL_CREDENTIAL_SOURCE_KINDS, 'credential source'),
    label: requiredLabel(input.label, 'credential label'),
    scopeLabel: optionalLabel(input.scopeLabel, 'credential scope'),
    unknownRotation: Boolean(input.unknownRotation),
    activeFrom: timestamp(input.activeFrom, 'credential activation time'),
  };
}

export function normalizeCredentialRetirement(
  credentialRefId: string,
  version: number,
  retiredAt: number,
): { credentialRefId: string; version: number; retiredAt: number } {
  return {
    credentialRefId: opaqueId(credentialRefId, 'credential reference'),
    version: positiveInteger(version, 'credential version'),
    retiredAt: timestamp(retiredAt, 'credential retirement time'),
  };
}

export function normalizeUsageQuery(input: UsageQuery): NormalizedUsageQuery {
  const from = timestamp(input.from, 'query start');
  const to = timestamp(input.to, 'query end');
  if (to <= from || to - from > MAX_QUERY_RANGE_MS) {
    queryInvalid('Usage query range must be positive and at most 366 days.');
  }
  const limit = input.limit ?? 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    queryInvalid('Usage query limit must be between 1 and 100.');
  }
  const filters = normalizeFilters(input.filters ?? {});
  const groupBy = input.groupBy === undefined
    ? null
    : enumValue(input.groupBy, USAGE_GROUP_BY_VALUES, 'grouping', true);
  const currency = input.currency === undefined ? null : optionalCurrency(input.currency);
  const cursor = input.cursor === undefined
    ? null
    : {
        startedAt: timestamp(input.cursor.startedAt, 'cursor time', true),
        operationId: opaqueId(input.cursor.operationId, 'cursor operation ID', true),
      };
  if (input.excludePrivateRoutines !== undefined && input.excludePrivateRoutines !== true) {
    queryInvalid('Private routine exclusion must be enabled or omitted.');
  }
  return {
    from,
    to,
    excludePrivateRoutines: input.excludePrivateRoutines === true,
    providerView: input.providerView === 'vendor' ? 'vendor' : 'recorded',
    runHistory: input.runHistory === undefined ? null : normalizeRunHistoryScope(input.runHistory),
    filters,
    groupBy,
    currency,
    limit,
    cursor,
  };
}

const MAX_RUN_HISTORY_CHANNELS = 2_000;

function normalizeRunHistoryScope(scope: UsageRunHistoryScope): UsageRunHistoryScope {
  const rows = enumValue(scope.rows, ['visible', 'hidden'] as const, 'run history rows', true);
  if (scope.channelIds !== undefined &&
      (!Array.isArray(scope.channelIds) || scope.channelIds.length > MAX_RUN_HISTORY_CHANNELS)) {
    queryInvalid(`Run history Channels must be a list of at most ${MAX_RUN_HISTORY_CHANNELS}.`);
  }
  return {
    membershipId: opaqueId(scope.membershipId, 'run history member', true),
    ...(scope.channelsOnly ? { channelsOnly: true as const } : {}),
    ...(scope.channelIds === undefined
      ? {}
      : { channelIds: [...new Set(scope.channelIds.map((id) => opaqueId(id, 'run history Channel', true)))] }),
    rows,
  };
}

function normalizeFilters(filters: UsageFilters): UsageFilters {
  const normalized: UsageFilters = {};
  assignFilter(normalized, 'workspace', filters.workspace, (value) => opaqueId(value, 'workspace filter', true));
  assignFilter(normalized, 'agent', filters.agent, (value) => opaqueId(value, 'Agent filter', true));
  assignFilter(normalized, 'channel', filters.channel, (value) => opaqueId(value, 'channel filter', true));
  assignFilter(normalized, 'routine', filters.routine, (value) => opaqueId(value, 'routine filter', true));
  assignFilter(normalized, 'provider', filters.provider, (value) => opaqueId(value, 'provider filter', true));
  assignFilter(normalized, 'credential', filters.credential, (value) => opaqueId(value, 'credential filter', true));
  assignFilter(normalized, 'model', filters.model, (value) => model(value, 'model filter', true));
  assignFilter(normalized, 'workKind', filters.workKind, (value) =>
    enumValue(value, USAGE_OPERATION_KINDS, 'work kind filter', true));
  assignFilter(normalized, 'status', filters.status, (value) =>
    enumValue(value, USAGE_OPERATION_STATUSES, 'status filter', true));
  return normalized;
}

function assignFilter<K extends keyof UsageFilters>(
  target: UsageFilters,
  key: K,
  values: UsageFilters[K] | undefined,
  normalize: (value: NonNullable<UsageFilters[K]>[number]) => NonNullable<UsageFilters[K]>[number],
): void {
  if (values === undefined) return;
  if (!Array.isArray(values) || values.length === 0 || values.length > MAX_FILTER_VALUES) {
    queryInvalid(`Usage ${String(key)} filter must contain 1-${MAX_FILTER_VALUES} values.`);
  }
  const unique = [...new Set(values.map((value) => normalize(value as never)))] as NonNullable<UsageFilters[K]>;
  Object.assign(target, { [key]: unique });
}

function validateUsage(input: RecordUsageTerminalInput): void {
  const values = [input.inputTokens, input.outputTokens, input.totalTokens];
  const known = values.filter((value) => value !== null).length;
  if (input.usageCompleteness === 'complete') {
    if (known !== 3 || input.usageUnknownReason !== null) {
      invalid('Complete usage requires all aggregate token fields and no unknown reason.');
    }
    return;
  }
  if (input.usageCompleteness === 'partial') {
    if (known === 0 || known === 3 || input.usageUnknownReason !== 'usage_partial') {
      invalid('Partial usage requires some aggregate token fields and usage_partial.');
    }
    return;
  }
  if (known !== 0 || input.usageUnknownReason === null) {
    invalid('Unreported usage requires null token fields and an unknown reason.');
  }
}

function validateEstimate(input: RecordUsageTerminalInput): void {
  if (input.estimateCompleteness === 'complete') {
    if (
      input.estimateAmountMicros === null ||
      input.estimateCurrency === null ||
      input.priceVersionId === null ||
      input.priceUnknownReason !== null
    ) {
      invalid('A complete estimate requires amount, currency, price version, and no unknown reason.');
    }
    return;
  }
  if (
    input.estimateAmountMicros !== null ||
    input.estimateCurrency !== null ||
    input.priceVersionId !== null ||
    input.priceUnknownReason === null
  ) {
    invalid('An incomplete estimate must remain null with an explicit reason.');
  }
}

function validateCredentialPair(ref: string | null, version: number | null): void {
  if ((ref === null) !== (version === null)) {
    invalid('Credential reference and version must be recorded together.');
  }
}

function terminalStatus(value: UsageTerminalStatus): UsageTerminalStatus {
  const status = enumValue(value, USAGE_OPERATION_STATUSES, 'terminal status');
  if (status === 'admitted') invalid('Terminal status cannot be admitted.');
  return status as UsageTerminalStatus;
}

function opaqueId(value: unknown, label: string, query = false): string {
  if (typeof value !== 'string' || !OPAQUE_ID.test(value)) fail(`${label} is invalid.`, query);
  return value as string;
}

function optionalId(value: unknown, label: string): string | null {
  return value === null || value === undefined ? null : opaqueId(value, label);
}

function optionalSlackTs(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (!validSlackTs(value)) invalid('Slack message timestamp is invalid.');
  return value;
}

function optionalModelSource(value: unknown): AgentModelSource | null {
  if (value === null || value === undefined) return null;
  return enumValue(value, [
    'workspace_default',
    'pinned',
    'legacy_environment',
  ] as const, 'model source');
}

function model(value: unknown, label: string, query = false): string {
  if (typeof value !== 'string' || value.length === 0) fail(`${label} is invalid.`, query);
  const result = value as string;
  if (byteLength(result) > MAX_MODEL_BYTES || hasDisallowedControlCharacter(result) || hasCredentialLikeContent(result)) {
    fail(`${label} is invalid.`, query);
  }
  return result;
}

function optionalModel(value: unknown, label: string): string | null {
  return value === null || value === undefined ? null : model(value, label);
}

function optionalLabel(value: unknown, label: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') invalid(`${label} is invalid.`);
  const result = (value as string).trim();
  if (
    result.length === 0 ||
    byteLength(result) > MAX_LABEL_BYTES ||
    hasDisallowedControlCharacter(result) ||
    hasCredentialLikeContent(result)
  ) {
    invalid(`${label} is invalid.`);
  }
  return result;
}

function requiredLabel(value: unknown, label: string): string {
  const normalized = optionalLabel(value, label);
  if (normalized === null) invalid(`${label} is required.`);
  return normalized;
}

function timestamp(value: unknown, label: string, query = false): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) fail(`${label} is invalid.`, query);
  return value as number;
}

function optionalPositiveInteger(value: unknown, label: string): number | null {
  if (value === null || value === undefined) return null;
  if (!Number.isSafeInteger(value) || (value as number) < 1) invalid(`${label} is invalid.`);
  return value as number;
}

function positiveInteger(value: unknown, label: string): number {
  const normalized = optionalPositiveInteger(value, label);
  if (normalized === null) invalid(`${label} is required.`);
  return normalized;
}

function tokenCount(value: unknown, label: string): number {
  const normalized = optionalTokenCount(value, label);
  if (normalized === null) invalid(`${label} is required.`);
  return normalized;
}

function tokenPart(value: unknown, total: number, label: string): number | null {
  const part = optionalTokenCount(value, label);
  if (part !== null && part > total) invalid(`${label} exceed their total.`);
  return part;
}

export function isStorableRequestText(value: unknown): value is string {
  return typeof value === 'string' &&
    value.length > 0 &&
    byteLength(value) <= MAX_REQUEST_TEXT_BYTES &&
    !hasDisallowedControlCharacter(value);
}

function requestText(value: unknown, label: string): string {
  if (!isStorableRequestText(value)) invalid(`${label} is invalid.`);
  return value;
}

function optionalRequestText(value: unknown, label: string): string | null {
  return value === null || value === undefined ? null : requestText(value, label);
}

function optionalTokenCount(value: unknown, label: string): number | null {
  if (value === null || value === undefined) return null;
  if (!Number.isSafeInteger(value) || (value as number) < 0) invalid(`${label} is invalid.`);
  return value as number;
}

function optionalMoney(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (!Number.isSafeInteger(value) || (value as number) < 0) invalid('Estimate amount is invalid.');
  return value as number;
}

function optionalCurrency(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !/^[A-Z]{3}$/.test(value)) {
    invalid('Estimate currency is invalid.');
  }
  return value as string;
}

function optionalEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string,
): T | null {
  return value === null || value === undefined ? null : enumValue(value, allowed, label);
}

function enumValue<T extends string>(
  value: unknown,
  allowed: readonly T[],
  label: string,
  query = false,
): T {
  if (typeof value !== 'string' || !allowed.includes(value as T)) fail(`${label} is invalid.`, query);
  return value as T;
}

function byteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

function fail(message: string, query: boolean): never {
  if (query) queryInvalid(message);
  return invalid(message);
}

function invalid(message: string): never {
  throw new UsageStateError('usage_invalid_input', message);
}

function queryInvalid(message: string): never {
  throw new UsageStateError('usage_query_invalid', message);
}
