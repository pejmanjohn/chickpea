import type { AuditEvent } from '../audit/types.ts';
import type {
  ConnectorUsageRecord,
  ConnectorUsageSummary,
  ConnectorUsageSummaryQuery,
  RecordConnectorUsageInput,
  ReserveConnectorQuotaInput,
  ReleaseConnectorQuotaInput,
  ConnectorQuotaReservation,
} from './connectors/types.ts';

export type { ConnectorUsageRecord, ConnectorUsageSummary, ConnectorUsageSummaryQuery, RecordConnectorUsageInput, ReserveConnectorQuotaInput, ReleaseConnectorQuotaInput, ConnectorQuotaReservation, } from "./connectors/types.ts";
import type { AgentModelSource } from '../config/types.ts';
import type { ModelRequestRecord, StoredModelRequestRecord } from './model-requests.ts';

export const USAGE_TELEMETRY_SCHEMA_VERSION = 2;

export const USAGE_OPERATION_KINDS = [
  'interactive_turn',
  'routine_run',
  'interaction_classification',
  /** A read-only test run of a new Agent, charged as a direct message (management/test-runs.ts). */
  'test_turn',
] as const;
export type UsageOperationKind = (typeof USAGE_OPERATION_KINDS)[number];

export const USAGE_OPERATION_STATUSES = [
  'admitted',
  'completed',
  'failed',
  'interrupted',
  'incomplete',
] as const;
export type UsageOperationStatus = (typeof USAGE_OPERATION_STATUSES)[number];
export type UsageTerminalStatus = Exclude<UsageOperationStatus, 'admitted'>;

export const USAGE_COMPLETENESS_VALUES = ['complete', 'partial', 'not_reported'] as const;
type UsageCompleteness = (typeof USAGE_COMPLETENESS_VALUES)[number];

export const USAGE_UNKNOWN_REASONS = [
  'usage_not_reported',
  'usage_partial',
  'stream_interrupted',
  'provider_request_unknown',
  'unsupported_auth',
] as const;
export type UsageUnknownReason = (typeof USAGE_UNKNOWN_REASONS)[number];

export const ESTIMATE_COMPLETENESS_VALUES = [
  'not_priced',
  'complete',
  'partial',
  'unknown',
] as const;
type EstimateCompleteness = (typeof ESTIMATE_COMPLETENESS_VALUES)[number];

export const PRICE_UNKNOWN_REASONS = [
  'price_unknown',
  // New code never writes it; rows from before reviewDueAt stopped unpricing can hold it.
  'price_stale',
  'pricing_dimension_unknown',
] as const;
export type PriceUnknownReason = (typeof PRICE_UNKNOWN_REASONS)[number];

export const USAGE_CONVERSATION_KINDS = [
  'named_channel',
  'direct_message',
  'unknown',
] as const;
export type UsageConversationKind = (typeof USAGE_CONVERSATION_KINDS)[number];

export interface AdmitUsageOperationInput {
  operationId: string;
  operationKind: UsageOperationKind;
  sourceId: string;
  /** Canonical Run correlation; absent on historical/legacy observations. */
  runId?: string | null;
  startedAt: number;
  installationId: string;
  workspaceId: string | null;
  agentId: string | null;
  agentLabel: string | null;
  channelId: string | null;
  channelLabel: string | null;
  conversationKind: UsageConversationKind;
  /** Slack ts of the message that started an interactive turn. */
  slackMessageTs?: string | null;
  /** Slack ts of that message's thread root; equal to the message ts at the top level. */
  slackThreadTs?: string | null;
  routineId?: string | null;
  routineLabel?: string | null;
  routineRunId?: string | null;
  requesterMembershipId?: string | null;
  executionPrincipalId?: string | null;
  modelSource?: AgentModelSource | null;
  workspaceDefaultRevision?: number | null;
  catalogRevision?: string | null;
  requestedProvider: string | null;
  requestedModel: string | null;
  credentialRefId: string | null;
  credentialVersion: number | null;
}

export interface UsageOperation {
  operationId: string;
  operationKind: UsageOperationKind;
  sourceId: string;
  runId?: string | null;
  status: UsageOperationStatus;
  startedAt: number;
  finishedAt: number | null;
  installationId: string;
  workspaceId: string | null;
  agentId: string | null;
  agentLabel: string | null;
  channelId: string | null;
  channelLabel: string | null;
  conversationKind: UsageConversationKind;
  slackMessageTs: string | null;
  slackThreadTs: string | null;
  routineId: string | null;
  routineLabel: string | null;
  routineRunId: string | null;
  requesterMembershipId: string | null;
  executionPrincipalId: string | null;
  modelSource: AgentModelSource | null;
  workspaceDefaultRevision: number | null;
  catalogRevision: string | null;
  requestedProvider: string | null;
  requestedModel: string | null;
  credentialRefId: string | null;
  credentialVersion: number | null;
  coverage: 'aggregate_only';
  telemetrySchemaVersion: number;
  createdAt: number;
  updatedAt: number;
}

export interface RecordUsageTerminalInput {
  operationId: string;
  executionId: string;
  /** Canonical RunExecution correlation; absent on historical observations. */
  runExecutionId?: string | null;
  status: UsageTerminalStatus;
  finishedAt: number;
  observedAt: number;
  providerRoute: string | null;
  requestedProvider: string | null;
  requestedModel: string | null;
  returnedProvider: string | null;
  returnedModel: string | null;
  credentialRefId: string | null;
  credentialVersion: number | null;
  usageCompleteness: UsageCompleteness;
  inputTokens: number | null;
  outputTokens: number | null;
  /** Absent on legacy schema-v1 observations recorded before cache accounting. */
  cacheReadTokens?: number | null;
  /** Absent on legacy schema-v1 observations recorded before cache accounting. */
  cacheWriteTokens?: number | null;
  totalTokens: number | null;
  usageUnknownReason: UsageUnknownReason | null;
  estimateCompleteness: EstimateCompleteness;
  estimateAmountMicros: number | null;
  estimateCurrency: string | null;
  priceVersionId: string | null;
  priceUnknownReason: PriceUnknownReason | null;
  /**
   * The run key this execution's charges carry on the billing host: the Flue
   * submission ID, as `RunRef.runId` names it, recorded whenever known.
   */
  billingRunId?: string | null;
}

export interface UsageMeasurement extends Omit<RecordUsageTerminalInput, 'status' | 'finishedAt'> {
  operationStatus: UsageTerminalStatus;
  recordedAt: number;
}

/**
 * One write step a real run took, as the run's side-effect tracker saw the
 * call (routines/side-effects.ts): the service and tool by name, three enums
 * and an order. Never an input, a raw result, an account or a credential.
 */
export const RUN_STEP_OUTCOMES = ['ok', 'refused', 'failed', 'unknown'] as const;
export type RunStepOutcome = (typeof RUN_STEP_OUTCOMES)[number];
export const RUN_STEP_REASONS = ['not_allowed', 'not_executed', 'failed', 'unknown'] as const;
export type RunStepReason = (typeof RUN_STEP_REASONS)[number];
export const RUN_STEP_WROTE = ['yes', 'no', 'unknown'] as const;
export type RunStepWrote = (typeof RUN_STEP_WROTE)[number];
export const RUN_STEP_SOURCES = ['stream', 'history'] as const;
export type RunStepSource = (typeof RUN_STEP_SOURCES)[number];

export interface RunStep {
  kind: 'tool';
  /** The service's name, as an Admin gave it; at most 60 characters. */
  service?: string;
  /** The tool's own name, matching RUN_STEP_TOOL_NAME, else `an MCP tool`. */
  tool: string;
  outcome: RunStepOutcome;
  /** Present when the outcome is not `ok`. */
  reason?: RunStepReason;
  /** The Agent saw an excerpt. A saved copy lasts only for the run. */
  responseCut?: 'saved' | 'partial';
  wrote: RunStepWrote;
}

/** A stored tool name: a server's or Chickpea's identifier, never free text (config/mcp-telemetry.ts). */
export const RUN_STEP_TOOL_NAME = /^[A-Za-z0-9_.:/-]{1,128}$/;
export const RUN_STEP_UNNAMED_TOOL = 'an MCP tool';
/** The write steps one row lists; the rest are counted. */
export const RUN_STEPS_MOST = 25;
export const RUN_STEP_READ_MOST = 20;
export const RUN_STEP_SERVICE_CHARS = 60;
/** The listed steps together, as JSON in UTF-8: the tracker lists fewer steps when names are long, and counts the rest. */
export const RUN_STEPS_JSON_BYTES = 8 * 1024;

export interface PutRunStepsInput {
  operationId: string;
  steps: RunStep[];
  /** Write calls past the listed steps. */
  moreSteps: number;
  /** The services read, by name, in the order first read. */
  read: string[];
  source: RunStepSource;
}

/** What a run's tracker hands its usage recorder: the row without its key and source. */
export type RunStepsSummary = Omit<PutRunStepsInput, 'operationId' | 'source'>;

export interface RunStepsRecord extends PutRunStepsInput {
  writtenAt: number;
}

export interface UsageOperationDetail {
  operation: UsageOperation;
  measurements: UsageMeasurement[];
}

export const USAGE_GROUP_BY_VALUES = [
  'agent',
  'channel',
  'work_kind',
  'routine',
  'provider',
  'credential',
  'model',
  'status',
] as const;
export type UsageGroupBy = (typeof USAGE_GROUP_BY_VALUES)[number];

export interface UsageFilters {
  workspace?: string[];
  agent?: string[];
  channel?: string[];
  workKind?: UsageOperationKind[];
  routine?: string[];
  provider?: string[];
  credential?: string[];
  model?: string[];
  status?: UsageOperationStatus[];
}

interface UsageCursor {
  startedAt: number;
  operationId: string;
}

/**
 * Run history's boundary (management/mcp-v5/run-history.ts), never derived
 * from a customer query parameter. `visible` keeps the operations one
 * member could be shown: their own 1:1 direct messages (a `D` channel) and
 * Channel runs, in `channelIds` only when it is given. `hidden` keeps every
 * other operation except another person's direct-message routine runs, which
 * run history never counts.
 */
export interface UsageRunHistoryScope {
  channelsOnly?: true;
  membershipId: string;
  channelIds?: readonly string[];
  rows: 'visible' | 'hidden';
}

export interface UsageQuery {
  from: number;
  to: number;
  /** Internal shared-surface privacy boundary; never derived from a customer query parameter. */
  excludePrivateRoutines?: boolean;
  /** Group and filter by vendor for Admin. Operator queries retain recorded routes. */
  providerView?: 'vendor';
  runHistory?: UsageRunHistoryScope;
  filters?: UsageFilters;
  groupBy?: UsageGroupBy;
  currency?: string;
  limit?: number;
  cursor?: UsageCursor;
}

export interface NormalizedUsageQuery {
  from: number;
  to: number;
  excludePrivateRoutines: boolean;
  providerView: 'vendor' | 'recorded';
  runHistory: UsageRunHistoryScope | null;
  filters: UsageFilters;
  groupBy: UsageGroupBy | null;
  currency: string | null;
  limit: number;
  cursor: UsageCursor | null;
}

export interface UsageRollupValues {
  operationCount: number;
  completedOperationCount: number;
  failedOperationCount: number;
  incompleteOperationCount: number;
  meteredOperationCount: number;
  pricedOperationCount: number;
  completedPricedOperationCount: number;
  unknownUsageOperationCount: number;
  unknownPriceOperationCount: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  totalTokens: number | null;
  estimateAmountMicros: number | null;
}

interface UsageRollupGroup extends UsageRollupValues {
  key: string;
  label: string;
}

export interface UsageSummary {
  from: number;
  to: number;
  groupBy: UsageGroupBy | null;
  currency: string | null;
  mixedCurrency: boolean;
  availableCurrencies: string[];
  totals: UsageRollupValues;
  groups: UsageRollupGroup[];
}

/**
 * One customer activity, an interactive turn or a public routine run, with
 * what the Usage report attributes to it. Private routine runs and internal
 * operations are never listed.
 */
export interface UsageActivityAttribution {
  operationId: string;
  operationKind: 'interactive_turn' | 'routine_run' | 'test_turn';
  startedAt: number;
  agentId: string | null;
  requesterMembershipId: string | null;
  /** `provider/model` from its last measurement's returned model, else the requested one. */
  model: string | null;
  /** Core's USD list-price estimate over its complete measurements; null when none is priced. */
  estimateMicros: number | null;
  /** The billing run keys of its executions (`UsageMeasurement.billingRunId`), deduplicated. */
  billingRunIds: string[];
}

export interface UsageActivityQuery {
  /** Started at or after. */
  from: number;
  /** Started before. */
  to: number;
}

export interface UsageOperationPage {
  items: UsageOperationDetail[];
  nextCursor: UsageCursor | null;
}

export interface UsageRetentionStatus {
  rawRetentionDays: number;
  aggregateRetentionMonths: number;
  lastRunAt: number | null;
  rawRetainedFrom: number | null;
  aggregateRetainedFrom: number | null;
}

export interface UsageRetentionResult extends UsageRetentionStatus {
  operationsDeleted: number;
  measurementsDeleted: number;
  /** Optional: a store from before run steps reports none. */
  runStepsDeleted?: number;
  aggregateDaysDeleted: number;
  connectorAttemptsDeleted: number;
  connectorAggregateDaysDeleted: number;
  connectorQuotaReservationsDeleted: number;
  modelRequestsDeleted: number;
}

export const MODEL_CREDENTIAL_SOURCE_KINDS = [
  'stored',
  'environment',
  'cloudflare_binding',
  'custom',
  'platform',
] as const;
type ModelCredentialSourceKind = (typeof MODEL_CREDENTIAL_SOURCE_KINDS)[number];

export interface PutModelCredentialInput {
  credentialRefId: string;
  version: number;
  providerId: string;
  sourceKind: ModelCredentialSourceKind;
  label: string;
  scopeLabel: string | null;
  unknownRotation: boolean;
  activeFrom: number;
}

export interface ModelCredentialRecord extends PutModelCredentialInput {
  retiredAt: number | null;
}

export type UsageRpcRequest =
  | { kind: 'admit_operation'; input: AdmitUsageOperationInput }
  | { kind: 'record_terminal'; input: RecordUsageTerminalInput }
  | { kind: 'record_connector_usage'; input: RecordConnectorUsageInput }
  | { kind: 'record_model_request'; record: ModelRequestRecord }
  | { kind: 'get_model_request'; requestId: string }
  | { kind: 'reserve_connector_quota'; input: ReserveConnectorQuotaInput }
  | { kind: 'release_connector_quota'; input: ReleaseConnectorQuotaInput }
  | { kind: 'summarize_connector_usage'; query: ConnectorUsageSummaryQuery }
  | { kind: 'get_operation'; operationId: string }
  | { kind: 'get_operation_by_run'; runId: string }
  | { kind: 'put_run_steps'; input: PutRunStepsInput }
  | { kind: 'get_run_steps'; operationId: string }
  | { kind: 'list_operations'; query: UsageQuery }
  | { kind: 'summarize'; query: UsageQuery }
  | { kind: 'list_activity_attributions'; query: UsageActivityQuery }
  | { kind: 'put_credential'; input: PutModelCredentialInput }
  | { kind: 'retire_credential'; credentialRefId: string; version: number; retiredAt: number }
  | { kind: 'list_credentials'; providerId?: string }
  | { kind: 'cleanup_retention'; at?: number }
  | { kind: 'retention_status' }
  | { kind: 'list_usage_audit_events'; limit?: number };

export type UsageRpcResponse =
  | { kind: 'operation'; operation: UsageOperation }
  | { kind: 'connector_usage'; usage: ConnectorUsageRecord }
  | { kind: 'model_request'; record: StoredModelRequestRecord | null }
  | { kind: 'connector_quota'; reservation: ConnectorQuotaReservation }
  | { kind: 'connector_quota_released'; released: boolean }
  | { kind: 'connector_usage_summary'; summary: ConnectorUsageSummary }
  | { kind: 'detail'; detail: UsageOperationDetail | null }
  | { kind: 'run_steps_written'; written: boolean }
  | { kind: 'run_steps'; steps: RunStepsRecord | null }
  | { kind: 'operation_page'; page: UsageOperationPage }
  | { kind: 'summary'; summary: UsageSummary }
  | { kind: 'activity_attributions'; attributions: UsageActivityAttribution[] }
  | { kind: 'credential'; credential: ModelCredentialRecord }
  | { kind: 'credentials'; credentials: ModelCredentialRecord[] }
  | { kind: 'retention'; result: UsageRetentionResult }
  | { kind: 'retention_status'; status: UsageRetentionStatus }
  | { kind: 'audit_events'; events: AuditEvent[] };

export interface UsageStore {
  admitOperation(input: AdmitUsageOperationInput): Promise<UsageOperation>;
  recordTerminal(input: RecordUsageTerminalInput): Promise<UsageOperationDetail>;
  recordConnectorUsage(input: RecordConnectorUsageInput): Promise<ConnectorUsageRecord>;
  recordModelRequest(record: ModelRequestRecord): Promise<StoredModelRequestRecord>;
  getModelRequest(requestId: string): Promise<StoredModelRequestRecord | undefined>;
  reserveConnectorQuota(input: ReserveConnectorQuotaInput): Promise<ConnectorQuotaReservation>;
  releaseConnectorQuota(input: ReleaseConnectorQuotaInput): Promise<boolean>;
  summarizeConnectorUsage(query: ConnectorUsageSummaryQuery): Promise<ConnectorUsageSummary>;
  getOperation(operationId: string): Promise<UsageOperationDetail | undefined>;
  getOperationByRunId(runId: string): Promise<UsageOperationDetail | undefined>;
  /**
   * The write steps of one run, keyed by its operation as `usage_measurements`
   * is. First write wins: false when a row already stood. Refused for an
   * operation never admitted.
   */
  putRunSteps(input: PutRunStepsInput): Promise<boolean>;
  getRunSteps(operationId: string): Promise<RunStepsRecord | undefined>;
  listOperations(query: UsageQuery): Promise<UsageOperationPage>;
  summarize(query: UsageQuery): Promise<UsageSummary>;
  /** Every customer activity started in the range, oldest first. */
  listActivityAttributions(query: UsageActivityQuery): Promise<UsageActivityAttribution[]>;
  putCredential(input: PutModelCredentialInput): Promise<ModelCredentialRecord>;
  retireCredential(
    credentialRefId: string,
    version: number,
    retiredAt: number,
  ): Promise<ModelCredentialRecord>;
  listCredentials(providerId?: string): Promise<ModelCredentialRecord[]>;
  cleanupRetention(at?: number): Promise<UsageRetentionResult>;
  getRetentionStatus(): Promise<UsageRetentionStatus>;
  listUsageAuditEvents(limit?: number): Promise<AuditEvent[]>;
  close?(): void;
}
