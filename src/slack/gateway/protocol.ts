import { NamedError } from '../../core-error.ts';
import type { SlackInboundEnvelope } from '../transport/types.ts';
import {
  isHostUiActionId,
  parseNormalizedUiState,
  type SlackUiAction,
  type SlackUiViewSubmission,
} from '../ui/interaction-payload.ts';
import { SLACK_CANVAS_OPERATIONS } from '../canvases/types.ts';
import { slackDeliveryNamesWebConversation } from '../conversation-kind.ts';
import { isWebConversationId } from '../web-conversation-id.ts';
import { SLACK_LIST_OPERATIONS } from '../lists/types.ts';

export const CHICKPEA_GATEWAY_PROTOCOL_VERSION = 1 as const;
export const MAX_GATEWAY_FRAME_BYTES = 1_048_576;
/** Leaves space for base64 expansion, metadata, and the signed request envelope. */
export const MAX_GATEWAY_ARTIFACT_BYTES = 700 * 1024;
export const GATEWAY_DURABLE_ADMISSION_CAPABILITY = 'durable_admission_v1' as const;
/** The session can admit `interaction.ui_action` clicks on host-namespace controls. */
export const GATEWAY_UI_INTERACTIONS_CAPABILITY = 'ui_interactions_v1' as const;
export type GatewaySessionCapability =
  | typeof GATEWAY_DURABLE_ADMISSION_CAPABILITY
  | typeof GATEWAY_UI_INTERACTIONS_CAPABILITY;

const GATEWAY_SLACK_OPERATIONS = [
  ...SLACK_LIST_OPERATIONS,
  ...SLACK_CANVAS_OPERATIONS,
  'auth.test',
  'users.info',
  'users.list',
  'users.conversations',
  'conversations.info',
  'conversations.list',
  'conversations.members',
  'conversations.open',
  'conversations.join',
  'conversations.create',
  'conversations.invite',
  'conversations.setPurpose',
  'conversations.history',
  'conversations.replies',
  'usergroups.list',
  'usergroups.create',
  'usergroups.update',
  'usergroups.disable',
  'usergroups.enable',
  'views.publish',
  'chat.postMessage',
  'chat.postEphemeral',
  'chat.update',
  'chat.delete',
  'chat.startStream',
  'chat.appendStream',
  'chat.stopStream',
  'agents.sessions.setStatus',
  'assistant.threads.setStatus',
  'assistant.threads.setSuggestedPrompts',
  'assistant.threads.setTitle',
  'chickpea.files.getImage',
  'chickpea.files.stage',
  'files.getUploadURLExternal',
  'chickpea.files.getShare',
  'files.uploadV2',
  'files.completeUploadExternal',
  'reactions.get',
  'reactions.add',
  'reactions.remove',
] as const;

export type GatewaySlackOperation = (typeof GATEWAY_SLACK_OPERATIONS)[number];

export interface GatewayPublicKey {
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
}

export interface GatewaySignedRequest {
  protocolVersion: typeof CHICKPEA_GATEWAY_PROTOCOL_VERSION;
  deploymentId: string;
  requestId: string;
  issuedAt: number;
  nonce: string;
  signature: string;
}

export interface GatewayClaimCreateRequest extends GatewaySignedRequest {
  kind: 'claim.create';
  publicKey: GatewayPublicKey;
  returnUrl?: string;
  reconnectBindingId?: string;
}

export interface GatewayClaimCreateResponse {
  protocolVersion: typeof CHICKPEA_GATEWAY_PROTOCOL_VERSION;
  claimId: string;
  authorizationUrl: string;
  expiresAt: number;
}

export interface GatewayClaimStatusResponse {
  protocolVersion: typeof CHICKPEA_GATEWAY_PROTOCOL_VERSION;
  claimId: string;
  state: 'pending' | 'bound' | 'expired' | 'cancelled';
  expiresAt: number;
  binding?: GatewayWorkspaceBinding;
}

export interface GatewayWorkspaceBinding {
  bindingId: string;
  deploymentId: string;
  workspaceId: string;
  appId: string;
  clientId: string;
  botUserId: string;
  installerSlackUserId: string;
  sessionUrl: string;
  installedAt: number;
}

export interface GatewaySessionHello extends GatewaySignedRequest {
  kind: 'session.hello';
  bindingId: string;
  capabilities?: GatewaySessionCapability[];
}

interface GatewaySessionReady {
  protocolVersion: typeof CHICKPEA_GATEWAY_PROTOCOL_VERSION;
  kind: 'session.ready';
  bindingId: string;
  workspaceId: string;
  sessionId: string;
  heartbeatIntervalMs: number;
  rotateAt: number;
}

export interface GatewayEventDelivery {
  protocolVersion: typeof CHICKPEA_GATEWAY_PROTOCOL_VERSION;
  kind: 'event.deliver';
  deliveryId: string;
  bindingId: string;
  workspaceId: string;
  envelope: SlackInboundEnvelope;
}

interface GatewayAgentSelectionDelivery {
  protocolVersion: typeof CHICKPEA_GATEWAY_PROTOCOL_VERSION;
  kind: 'interaction.agent_selected';
  deliveryId: string;
  bindingId: string;
  workspaceId: string;
  userId: string;
  agentId: string;
}

export interface GatewayPrivateChannelSetupDelivery {
  protocolVersion: typeof CHICKPEA_GATEWAY_PROTOCOL_VERSION;
  kind: 'interaction.channel_agent_add';
  deliveryId: string;
  bindingId: string;
  workspaceId: string;
  userId: string;
  channelId: string;
  setupId: string;
  agentId: string | null;
}

/**
 * A click on a `chickpea.ui.v1.*` or `chickpea.host.v1.*` control, normalized
 * by the gateway. It carries no response_url and no raw payload.
 */
export interface GatewayUiActionDelivery extends SlackUiAction {
  protocolVersion: typeof CHICKPEA_GATEWAY_PROTOCOL_VERSION;
  kind: 'interaction.ui_action';
  deliveryId: string;
  bindingId: string;
}

/**
 * A submitted `chickpea.ui.v1.*` modal. The session validates it at receipt:
 * field errors return in the ack's `responseAction`; a valid one is admitted.
 */
export interface GatewayViewSubmissionDelivery extends SlackUiViewSubmission {
  protocolVersion: typeof CHICKPEA_GATEWAY_PROTOCOL_VERSION;
  kind: 'interaction.view_submission';
  deliveryId: string;
  bindingId: string;
}

export type GatewayInboundDelivery =
  | GatewayEventDelivery
  | GatewayAgentSelectionDelivery
  | GatewayPrivateChannelSetupDelivery
  | GatewayUiActionDelivery
  | GatewayViewSubmissionDelivery;

export interface GatewayEventAck {
  protocolVersion: typeof CHICKPEA_GATEWAY_PROTOCOL_VERSION;
  kind: 'event.ack';
  deliveryId: string;
  outcome: 'accepted' | 'duplicate' | 'rejected';
  /** Synchronous interaction response (modals); absent for ordinary receipts. */
  interaction?: GatewayInteractionResponse;
}

export interface GatewayInteractionResponse {
  openView?: Record<string, unknown>;
  responseAction?: Record<string, unknown>;
}

/** A UI delivery answered in its ack; nothing was queued for it. */
export interface GatewayInteractionReceipt {
  outcome: 'accepted';
  interaction: GatewayInteractionResponse;
}

/** What admitting one delivery yields: an ack outcome, or an answered interaction. */
export type GatewayAdmissionResult = GatewayEventAck['outcome'] | GatewayInteractionReceipt;

export function gatewayAdmissionOutcome(result: GatewayAdmissionResult): GatewayEventAck['outcome'] {
  return typeof result === 'string' ? result : result.outcome;
}

interface GatewayHeartbeat {
  protocolVersion: typeof CHICKPEA_GATEWAY_PROTOCOL_VERSION;
  kind: 'session.ping' | 'session.pong';
  at: number;
}

export interface GatewayOperationRequest extends GatewaySignedRequest {
  kind: 'slack.operation';
  bindingId: string;
  workspaceId: string;
  operation: GatewaySlackOperation;
  input: Record<string, unknown>;
}

export const GATEWAY_ATTACHMENT_REPRESENTATIONS = [
  'image_original',
  'text_original',
  'pdf_original',
  'slack_pdf_conversion',
  /** The original bytes of a .zip or .skill file; returned only when accepted. */
  'zip_original',
  /** Largest Slack image thumbnail within maxBytes. Only requested on its own. */
  'image_thumbnail',
] as const;

export type GatewayAttachmentRepresentation =
  (typeof GATEWAY_ATTACHMENT_REPRESENTATIONS)[number];

/** What a read without `accept` can return: never zip_original or image_thumbnail. */
export const DEFAULT_ATTACHMENT_ACCEPT: readonly GatewayAttachmentRepresentation[] = [
  'image_original',
  'text_original',
  'pdf_original',
  'slack_pdf_conversion',
];

export interface GatewayAttachmentReadRequest extends GatewaySignedRequest {
  kind: 'slack.attachment.read';
  bindingId: string;
  workspaceId: string;
  fileId: string;
  maxBytes: number;
  /**
   * The representations the caller can use, one to five distinct names. The
   * gateway still chooses from Slack's metadata and refuses a choice outside
   * this set before downloading. A gateway older than this field answers 403
   * attachment_field_not_allowed.
   */
  accept?: GatewayAttachmentRepresentation[];
}

interface GatewayOperationResponse {
  protocolVersion: typeof CHICKPEA_GATEWAY_PROTOCOL_VERSION;
  requestId: string;
  ok: boolean;
  result?: Record<string, unknown>;
  error?: {
    code: string;
    retryable: boolean;
    retryAfterMs?: number;
  };
}

interface GatewayAvatarPublishResponse {
  url: string;
}

export type GatewayServerFrame =
  | GatewaySessionReady
  | GatewayEventDelivery
  | GatewayAgentSelectionDelivery
  | GatewayPrivateChannelSetupDelivery
  | GatewayUiActionDelivery
  | GatewayViewSubmissionDelivery
  | GatewayHeartbeat;

export type GatewayClientFrame = GatewaySessionHello | GatewayEventAck | GatewayHeartbeat;

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const KEY_PART_PATTERN = /^[A-Za-z0-9_-]{16,256}$/;
const OPERATION_SET = new Set<string>(GATEWAY_SLACK_OPERATIONS);

export class GatewayProtocolError extends NamedError {
  constructor(readonly code: string) {
    super(`Chickpea gateway protocol error (${code})`);
  }
}

function parseGatewayServerFrame(value: unknown): GatewayServerFrame {
  const record = exactRecord(value, 'invalid_frame');
  requireProtocolVersion(record.protocolVersion);
  switch (record.kind) {
    case 'session.ready':
      return {
        protocolVersion: CHICKPEA_GATEWAY_PROTOCOL_VERSION,
        kind: 'session.ready',
        bindingId: requireId(record.bindingId),
        workspaceId: requireId(record.workspaceId),
        sessionId: requireId(record.sessionId),
        heartbeatIntervalMs: requirePositiveInteger(record.heartbeatIntervalMs, 300_000),
        rotateAt: requireTimestamp(record.rotateAt),
      };
    case 'event.deliver': {
      const envelope = parseSlackInboundEnvelope(record.envelope);
      const workspaceId = requireId(record.workspaceId);
      if (envelope.workspaceId !== workspaceId) throw new GatewayProtocolError('workspace_mismatch');
      return {
        protocolVersion: CHICKPEA_GATEWAY_PROTOCOL_VERSION,
        kind: 'event.deliver',
        deliveryId: requireId(record.deliveryId),
        bindingId: requireId(record.bindingId),
        workspaceId,
        envelope,
      };
    }
    case 'interaction.agent_selected':
      return {
        protocolVersion: CHICKPEA_GATEWAY_PROTOCOL_VERSION,
        kind: 'interaction.agent_selected',
        deliveryId: requireId(record.deliveryId),
        bindingId: requireId(record.bindingId),
        workspaceId: requireId(record.workspaceId),
        userId: requireId(record.userId),
        agentId: requireId(record.agentId),
      };
    case 'interaction.channel_agent_add':
      return {
        protocolVersion: CHICKPEA_GATEWAY_PROTOCOL_VERSION,
        kind: 'interaction.channel_agent_add',
        deliveryId: requireId(record.deliveryId),
        bindingId: requireId(record.bindingId),
        workspaceId: requireId(record.workspaceId),
        userId: requireId(record.userId),
        channelId: requireSlackConversationId(record.channelId),
        setupId: requireId(record.setupId, 128),
        agentId: record.agentId === null ? null : requireId(record.agentId, 128),
      };
    case 'interaction.ui_action':
      return parseGatewayUiAction(record);
    case 'interaction.view_submission':
      return parseGatewayViewSubmission(record);
    case 'session.ping':
    case 'session.pong':
      return {
        protocolVersion: CHICKPEA_GATEWAY_PROTOCOL_VERSION,
        kind: record.kind,
        at: requireTimestamp(record.at),
      };
    default:
      throw new GatewayProtocolError('unknown_frame');
  }
}

const UI_ACTION_FIELDS = new Set([
  'protocolVersion', 'kind', 'deliveryId', 'bindingId', 'workspaceId', 'userId', 'containerType',
  'channelId', 'messageTs', 'threadTs', 'isEphemeral', 'viewId', 'actionId', 'blockId',
  'actionType', 'value', 'selected', 'state', 'actionTs', 'triggerId',
]);
const SLACK_TS_PATTERN = /^\d{1,16}\.\d{1,16}$/;

function parseGatewayUiAction(record: Record<string, unknown>): GatewayUiActionDelivery {
  if (Object.keys(record).some((key) => !UI_ACTION_FIELDS.has(key))) {
    throw new GatewayProtocolError('invalid_ui_action');
  }
  const nullableId = (value: unknown) => value === null ? null : requireId(value);
  const requireTs = (value: unknown) => {
    if (typeof value !== 'string' || !SLACK_TS_PATTERN.test(value)) {
      throw new GatewayProtocolError('invalid_ui_action');
    }
    return value;
  };
  const nullableTs = (value: unknown) => value === null ? null : requireTs(value);
  const bounded = (value: unknown, maximum: number) => {
    if (typeof value !== 'string' || !value || value.length > maximum) {
      throw new GatewayProtocolError('invalid_ui_action');
    }
    return value;
  };
  if (record.containerType !== 'message' && record.containerType !== 'view') {
    throw new GatewayProtocolError('invalid_ui_action');
  }
  if (!isHostUiActionId(record.actionId) || typeof record.isEphemeral !== 'boolean') {
    throw new GatewayProtocolError('invalid_ui_action');
  }
  if (!Array.isArray(record.selected) || record.selected.length > 100 ||
      record.selected.some((value) => typeof value !== 'string' || value.length > 2_000)) {
    throw new GatewayProtocolError('invalid_ui_action');
  }
  const value = record.value === null ? null : bounded(record.value, 2_000);
  const state = parseNormalizedUiState(record.state);
  if (!state) throw new GatewayProtocolError('invalid_ui_action');
  return {
    protocolVersion: CHICKPEA_GATEWAY_PROTOCOL_VERSION,
    kind: 'interaction.ui_action',
    deliveryId: requireId(record.deliveryId),
    bindingId: requireId(record.bindingId),
    workspaceId: requireId(record.workspaceId),
    userId: requireId(record.userId),
    containerType: record.containerType,
    channelId: record.channelId === null ? null : requireSlackConversationId(record.channelId),
    messageTs: nullableTs(record.messageTs),
    threadTs: nullableTs(record.threadTs),
    isEphemeral: record.isEphemeral,
    viewId: nullableId(record.viewId),
    actionId: record.actionId,
    blockId: bounded(record.blockId, 255),
    actionType: bounded(record.actionType, 64),
    value,
    selected: [...record.selected] as string[],
    state,
    actionTs: requireTs(record.actionTs),
    triggerId: bounded(record.triggerId, 256),
  };
}

const VIEW_SUBMISSION_FIELDS = new Set([
  'protocolVersion', 'kind', 'deliveryId', 'bindingId', 'workspaceId', 'userId', 'viewId',
  'callbackId', 'privateMetadata', 'state', 'triggerId',
]);

function parseGatewayViewSubmission(record: Record<string, unknown>): GatewayViewSubmissionDelivery {
  if (Object.keys(record).some((key) => !VIEW_SUBMISSION_FIELDS.has(key))) {
    throw new GatewayProtocolError('invalid_view_submission');
  }
  if (typeof record.callbackId !== 'string' || !record.callbackId.startsWith('chickpea.ui.v1.') ||
      record.callbackId.length > 255 || typeof record.privateMetadata !== 'string' ||
      record.privateMetadata.length > 3_000 ||
      (record.triggerId !== null && (typeof record.triggerId !== 'string' || record.triggerId.length > 256))) {
    throw new GatewayProtocolError('invalid_view_submission');
  }
  const state = parseNormalizedUiState(record.state, { hostBlocksOnly: false, maxBytes: 64 * 1024 });
  if (!state) throw new GatewayProtocolError('invalid_view_submission');
  return {
    protocolVersion: CHICKPEA_GATEWAY_PROTOCOL_VERSION,
    kind: 'interaction.view_submission',
    deliveryId: requireId(record.deliveryId),
    bindingId: requireId(record.bindingId),
    workspaceId: requireId(record.workspaceId),
    userId: requireId(record.userId),
    viewId: requireId(record.viewId),
    callbackId: record.callbackId,
    privateMetadata: record.privateMetadata,
    state,
    triggerId: record.triggerId as string | null,
  };
}

export function parseGatewayFrameText(raw: string): GatewayServerFrame {
  if (new TextEncoder().encode(raw).byteLength > MAX_GATEWAY_FRAME_BYTES) {
    throw new GatewayProtocolError('frame_too_large');
  }
  try {
    return parseGatewayServerFrame(JSON.parse(raw));
  } catch (error) {
    if (error instanceof GatewayProtocolError) throw error;
    throw new GatewayProtocolError('invalid_json');
  }
}

export function parseGatewayClaimCreateResponse(value: unknown): GatewayClaimCreateResponse {
  const record = exactRecord(value, 'invalid_claim');
  requireProtocolVersion(record.protocolVersion);
  return {
    protocolVersion: CHICKPEA_GATEWAY_PROTOCOL_VERSION,
    claimId: requireId(record.claimId),
    authorizationUrl: requireHttpsUrl(record.authorizationUrl),
    expiresAt: requireTimestamp(record.expiresAt),
  };
}

export function parseGatewayClaimStatusResponse(value: unknown): GatewayClaimStatusResponse {
  const record = exactRecord(value, 'invalid_claim');
  requireProtocolVersion(record.protocolVersion);
  const state = record.state;
  if (!['pending', 'bound', 'expired', 'cancelled'].includes(String(state))) {
    throw new GatewayProtocolError('invalid_claim_state');
  }
  const binding = record.binding === undefined ? undefined : parseGatewayBinding(record.binding);
  if (state === 'bound' && !binding) throw new GatewayProtocolError('binding_missing');
  if (state !== 'bound' && binding) throw new GatewayProtocolError('unexpected_binding');
  return {
    protocolVersion: CHICKPEA_GATEWAY_PROTOCOL_VERSION,
    claimId: requireId(record.claimId),
    state: state as GatewayClaimStatusResponse['state'],
    expiresAt: requireTimestamp(record.expiresAt),
    ...(binding ? { binding } : {}),
  };
}

export function parseGatewayOperationResponse(value: unknown): GatewayOperationResponse {
  const record = exactRecord(value, 'invalid_operation_response');
  requireProtocolVersion(record.protocolVersion);
  const requestId = requireId(record.requestId);
  if (typeof record.ok !== 'boolean') throw new GatewayProtocolError('invalid_operation_response');
  if (record.ok) {
    return {
      protocolVersion: CHICKPEA_GATEWAY_PROTOCOL_VERSION,
      requestId,
      ok: true,
      result: exactRecord(record.result ?? {}, 'invalid_operation_result'),
    };
  }
  const error = exactRecord(record.error, 'invalid_operation_error');
  return {
    protocolVersion: CHICKPEA_GATEWAY_PROTOCOL_VERSION,
    requestId,
    ok: false,
    error: {
      code: requireId(error.code),
      retryable: error.retryable === true,
      ...(error.retryAfterMs === undefined
        ? {}
        : { retryAfterMs: requirePositiveInteger(error.retryAfterMs, 3_600_000) }),
    },
  };
}

export function parseGatewayAvatarPublishResponse(value: unknown): GatewayAvatarPublishResponse {
  const record = exactRecord(value, 'invalid_avatar_response');
  return { url: requireHttpsUrl(record.url) };
}

export function gatewayOperationAllowed(value: unknown): value is GatewaySlackOperation {
  return typeof value === 'string' && OPERATION_SET.has(value);
}

export function canonicalGatewayPayload(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

export function gatewaySigningPayload(
  value: Omit<GatewaySignedRequest, 'signature'> & Record<string, unknown>,
): string {
  const { signature: _signature, ...unsigned } = value as Record<string, unknown>;
  return canonicalGatewayPayload(unsigned);
}

function parseGatewayBinding(value: unknown): GatewayWorkspaceBinding {
  const record = exactRecord(value, 'invalid_binding');
  return {
    bindingId: requireId(record.bindingId),
    deploymentId: requireId(record.deploymentId),
    workspaceId: requireId(record.workspaceId),
    appId: requireId(record.appId),
    clientId: requireId(record.clientId),
    botUserId: requireId(record.botUserId),
    installerSlackUserId: requireId(record.installerSlackUserId),
    sessionUrl: requireWssUrl(record.sessionUrl),
    installedAt: requireTimestamp(record.installedAt),
  };
}

function parseSlackInboundEnvelope(value: unknown): SlackInboundEnvelope {
  const record = exactRecord(value, 'invalid_event');
  const event = exactRecord(record.event, 'invalid_event');
  if (slackDeliveryNamesWebConversation({ event })) throw new GatewayProtocolError('web_conversation');
  return {
    workspaceId: requireId(record.workspaceId),
    eventId: requireId(record.eventId),
    eventTime: requireTimestamp(record.eventTime),
    event: event as unknown as SlackInboundEnvelope['event'],
  };
}

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      // Signatures must not depend on ICU locale data. Compare JavaScript
      // strings by code units so Node, workerd, and the private gateway produce
      // byte-identical payloads for every accepted key.
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, child]) => [key, canonicalize(child)]));
  }
  throw new GatewayProtocolError('non_canonical_value');
}

function exactRecord(value: unknown, code: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new GatewayProtocolError(code);
  }
  return value as Record<string, unknown>;
}

function requireProtocolVersion(value: unknown): void {
  if (value !== CHICKPEA_GATEWAY_PROTOCOL_VERSION) {
    throw new GatewayProtocolError('unsupported_version');
  }
}

function requireId(value: unknown, maximum = 256): string {
  if (typeof value !== 'string' || value.length > maximum || !ID_PATTERN.test(value)) {
    throw new GatewayProtocolError('invalid_id');
  }
  return value;
}

/** A conversation the gateway names is Slack's: only the web entry point admits a web conversation. */
function requireSlackConversationId(value: unknown): string {
  const id = requireId(value);
  if (isWebConversationId(id)) throw new GatewayProtocolError('web_conversation');
  return id;
}

function requireTimestamp(value: unknown): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new GatewayProtocolError('invalid_timestamp');
  }
  return Number(value);
}

function requirePositiveInteger(value: unknown, maximum: number): number {
  if (!Number.isSafeInteger(value) || Number(value) <= 0 || Number(value) > maximum) {
    throw new GatewayProtocolError('invalid_integer');
  }
  return Number(value);
}

function requireHttpsUrl(value: unknown): string {
  return requireUrl(value, 'https:');
}

function requireWssUrl(value: unknown): string {
  return requireUrl(value, 'wss:');
}

function requireUrl(value: unknown, protocol: 'https:' | 'wss:'): string {
  if (typeof value !== 'string' || value.length > 2_048) {
    throw new GatewayProtocolError('invalid_url');
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new GatewayProtocolError('invalid_url');
  }
  if (parsed.protocol !== protocol || parsed.username || parsed.password || parsed.hash) {
    throw new GatewayProtocolError('invalid_url');
  }
  return parsed.toString();
}

export function parseGatewayPublicKey(value: unknown): GatewayPublicKey {
  const record = exactRecord(value, 'invalid_public_key');
  if (
    record.kty !== 'EC' || record.crv !== 'P-256' ||
    typeof record.x !== 'string' || !KEY_PART_PATTERN.test(record.x) ||
    typeof record.y !== 'string' || !KEY_PART_PATTERN.test(record.y)
  ) {
    throw new GatewayProtocolError('invalid_public_key');
  }
  return { kty: 'EC', crv: 'P-256', x: record.x, y: record.y };
}
