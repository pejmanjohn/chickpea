import { AuditStoreLogic } from '../audit/store.ts';
import { constantTimeEquals } from '../security/constant-time.ts';
import { promisify } from '../state/async-facade.ts';
import { openStateDb, resolveStateDbPath } from '../state/node-state-db.ts';
import { schemaInstallRequired, type StateDb } from '../state/state-db.ts';
import { addColumnIfMissing } from '../state/schema-links.ts';
import { cleanupTestRunRetention, installTestRunSchema } from './test-runs.ts';
import {
  ManagementError,
  type ClaimManagementProposalInput,
  type ClaimManagementIntroductionInput,
  type ClaimManagementIntroductionResult,
  type ManagementAgentCreatedWelcome,
  type OwedAgentWelcomeInput,
  type OwedAgentWelcomeResult,
  type ClaimAgentCreationWelcomeInput,
  type ClaimAgentCreationWelcomeResult,
  type AuthorizeManagementSetupInput,
  type CompleteManagementSetupInput,
  type CompletePrivateChannelSetupIntentInput,
  type ExchangeManagementSetupInput,
  type ManagementApplyResult,
  type ManagementChangeSetProposalRecord,
  type ManagementOperation,
  type ManagementOrigin,
  type ManagementReceiptOutboxRecord,
  type ManagementIntroductionClaim,
  type FindConnectionApprovalInput,
  type GetActiveManagementChangeSetProposalInput,
  type ManagementRequestProgress,
  type ManagementRequestRecord,
  type ManagementRpcRequest,
  type ManagementRpcResponse,
  type ManagementSetupRecord,
  type PrivateChannelSetupIntent,
  type ClaimPrivateChannelSetupIntentInput,
  type ClaimPrivateChannelSetupIntentResult,
  type ManagementUndoRecord,
  type PutManagementSetupInput,
  type PutPrivateChannelSetupIntentInput,
  type PutManagementChangeSetProposalInput,
  type ClaimWebManagementProposalInput,
  type ReclaimManagementChangeSetProposalInput,
  type RevokeManagementSetupInput,
  type ReserveManagementRequestInput,
  type SettlePrivateChannelSetupIntentInput,
  type StaleChangeSetProposalOptions,
  type StoredManagementOrigin,
  isRoutineOperation,
} from './types.ts';
import { emitManagementMetric } from './telemetry.ts';
import { webConversationIsDmShaped } from '../slack/conversation-kind.ts';
import { BUILD_WEB_CONVERSATION_LEVEL, WEB_TURN_NEEDS_LEVEL, webProposalConversation } from '../slack/web-conversation-support.ts';
import { webConversationIsLive } from '../web-chat/retire.ts';

/** Web work enters only through web admission: the generic claim takes no proposal made in a web conversation. */
function refuseWebProposalClaim(proposal: ManagementChangeSetProposalRecord): void {
  if (webProposalConversation({ kind: 'stored' }, proposal.approvalScopeKey)) {
    throw new ManagementError('proposal_stale', 'The confirmation is no longer available.');
  }
}

function actingAgentIdFromOriginKey(originKey: string): string | undefined {
  const marker = ':agent:';
  const offset = originKey.lastIndexOf(marker);
  return offset >= 0 ? originKey.slice(offset + marker.length) : undefined;
}

function managementAuditTarget(operation: ManagementOperation): string {
  if (operation.kind === 'create_agent') return `agent:${operation.agent.id}`;
  if (operation.kind === 'update_agent' || operation.kind === 'delete_agent' ||
      operation.kind === 'archive_agent' || operation.kind === 'restore_agent' ||
      operation.kind === 'update_agent_memory' || operation.kind === 'disconnect_connection' ||
      operation.kind === 'remove_website_login' ||
      operation.kind === 'set_agent_image_model') return `agent:${operation.agentId}`;
  if (operation.kind === 'set_workspace_model') return `workspace_model:${operation.role}`;
  if (operation.kind === 'put_channel') {
    return `channel:${operation.channel.workspaceId}:${operation.channel.channelId}`;
  }
  if (operation.kind === 'grant_agent_channel' || operation.kind === 'revoke_agent_channel') {
    return `channel:${operation.workspaceId}:${operation.channelId}`;
  }
  if (operation.kind === 'update_member') return `membership:${operation.membershipId}`;
  if (operation.kind === 'admin_change') return `workspace:${operation.change.kind}`;
  if (operation.kind === 'remove_provider_credential') return `provider:${operation.providerId}`;
  if (isRoutineOperation(operation)) {
    return `routine:${operation.routineId ?? `${operation.workspaceId}:${'channelId' in operation ? operation.channelId : 'current_dm_thread'}`}`;
  }
  return operation.target.kind === 'provider_credential'
    ? `provider:${operation.target.providerId}`
    : `agent:${operation.target.agentId ?? operation.target.agentClientRef ?? 'unresolved'}`;
}

interface ManagementRequestRow {
  operation_id: string;
  organization_id: string;
  actor_user_id: string;
  actor_membership_id: string;
  origin_key: string;
  idempotency_key: string;
  digest: string;
  operations_json: string;
  status: ManagementRequestRecord['status'];
  progress_json: string;
  result_json: string | null;
  created_at: number;
  updated_at: number;
}

interface ManagementChangeSetProposalRow {
  proposal_id: string;
  organization_id: string;
  actor_user_id: string;
  actor_membership_id: string;
  origin_key: string;
  approval_scope_key: string;
  idempotency_key: string | null;
  guide_version: string | null;
  authoring_reason: ManagementChangeSetProposalRecord['authoringReason'] | null;
  operations_json: string;
  digest: string;
  preview_json: string;
  target_revisions_json: string;
  status: ManagementChangeSetProposalRecord['status'];
  result_json: string | null;
  request_operation_id: string | null;
  proposed_message_ts: string | null;
  expires_at: number;
  confirmation_expires_at: number | null;
  created_at: number;
  updated_at: number;
}

interface ManagementUndoRow {
  operation_id: string;
  organization_id: string;
  actor_user_id: string;
  inverse_json: string;
  resulting_revisions_json: string;
  agent_configuration_digest: string | null;
  status: ManagementUndoRecord['status'];
  actor_membership_id: string | null;
  app_key: string | null;
  consumed_by: string | null;
  created_at: number;
  updated_at: number;
}

interface ManagementSetupRow {
  setup_operation_id: string;
  organization_id: string;
  actor_user_id: string;
  actor_membership_id: string;
  origin_json: string;
  action: ManagementSetupRecord['action'];
  target_json: string;
  scopes_json: string;
  completed_by_user_id: string | null;
  completed_by_membership_id: string | null;
  connection_account_id: string | null;
  token_digest: string | null;
  browser_session_digest: string | null;
  status: ManagementSetupRecord['status'];
  failure_code: string | null;
  receipt_json: string | null;
  supersedes_setup_operation_id: string | null;
  expires_at: number;
  claimed_at: number | null;
  completed_at: number | null;
  created_at: number;
  updated_at: number;
}

interface ManagementOutboxRow {
  outbox_id: string;
  operation_id: string;
  destination_json: string;
  receipt_json: string;
  status: ManagementReceiptOutboxRecord['status'];
  attempts: number;
  next_attempt_at: number;
  delivery_ref: string | null;
  failure_code: string | null;
  created_at: number;
  updated_at: number;
}

interface ManagementIntroductionClaimRow {
  organization_id: string;
  user_id: string;
  workspace_id: string;
  slack_user_id: string;
  trigger: ManagementIntroductionClaim['trigger'];
  outbox_id: string;
  created_at: number;
}

interface PrivateChannelSetupRow {
  setup_id: string;
  record_json: string;
  status: PrivateChannelSetupIntent['status'];
  organization_id: string;
  actor_user_id: string;
  actor_membership_id: string;
  inviter_slack_user_id: string;
  workspace_id: string;
  channel_id: string;
  selected_agent_id: string | null;
  expires_at: number;
  updated_at: number;
}

export interface ManagementStore {
  execute(request: ManagementRpcRequest): Promise<ManagementRpcResponse>;
  reserveRequest(
    input: ReserveManagementRequestInput,
  ): Promise<{ request: ManagementRequestRecord; created: boolean }>;
  getRequest(operationId: string): Promise<ManagementRequestRecord | undefined>;
  markRequestApplying(operationId: string, at: number): Promise<ManagementRequestRecord>;
  failRequest(operationId: string, at: number): Promise<ManagementRequestRecord>;
  saveRequestProgress(
    operationId: string,
    progress: ManagementRequestProgress,
    at: number,
  ): Promise<ManagementRequestRecord>;
  completeRequest(
    operationId: string,
    result: ManagementApplyResult,
    at: number,
  ): Promise<ManagementRequestRecord>;
  /**
   * Freezes a change set and supersedes the requester's older pending one in
   * the scope. A put that resolves to a pending set instead, by its ID, its
   * idempotency key, or, from a later Slack message, the same operations from
   * the same origin, returns that set, now waiting on this put's proposing
   * message and call.
   */
  putChangeSetProposal(
    input: PutManagementChangeSetProposalInput,
  ): Promise<ManagementChangeSetProposalRecord>;
  getChangeSetProposal(proposalId: string): Promise<ManagementChangeSetProposalRecord | undefined>;
  getActiveChangeSetProposal(
    input: GetActiveManagementChangeSetProposalInput,
  ): Promise<ManagementChangeSetProposalRecord | undefined>;
  findConnectionApproval(
    input: FindConnectionApprovalInput,
  ): Promise<ManagementChangeSetProposalRecord | undefined>;
  claimChangeSetProposal(
    input: ClaimManagementProposalInput,
  ): Promise<ManagementChangeSetProposalRecord>;
  reclaimChangeSetProposal(
    input: ReclaimManagementChangeSetProposalInput,
  ): Promise<ManagementChangeSetProposalRecord>;
  /**
   * The claim of a proposal made in a web conversation, which is refused as
   * stale once the conversation's generation is retired. Absent from a store
   * built before web conversations, which then applies none.
   */
  claimWebChangeSetProposal?(
    input: ClaimWebManagementProposalInput,
  ): Promise<ManagementChangeSetProposalRecord>;
  saveChangeSetProposalProgress(
    proposalId: string,
    result: ManagementApplyResult,
    expectedUpdatedAt: number,
    at: number,
  ): Promise<ManagementChangeSetProposalRecord>;
  completeChangeSetProposal(
    proposalId: string,
    result: ManagementApplyResult,
    at: number,
    expectedUpdatedAt?: number,
  ): Promise<ManagementChangeSetProposalRecord>;
  /**
   * Retires a set so it never applies. `from: 'pending'` leaves a set that is
   * already applying or completed as it is; read the returned status.
   */
  markChangeSetProposalStale(
    proposalId: string,
    at: number,
    options?: StaleChangeSetProposalOptions,
  ): Promise<ManagementChangeSetProposalRecord>;
  putUndo(record: ManagementUndoRecord): Promise<ManagementUndoRecord>;
  getUndo(operationId: string): Promise<ManagementUndoRecord | undefined>;
  consumeUndo(operationId: string, at: number, consumedBy?: string): Promise<ManagementUndoRecord>;
  putSetup(input: PutManagementSetupInput): Promise<ManagementSetupRecord>;
  claimAgentCreationWelcome(
    input: ClaimAgentCreationWelcomeInput,
  ): Promise<ClaimAgentCreationWelcomeResult>;
  getSetup(setupOperationId: string, at?: number): Promise<ManagementSetupRecord | undefined>;
  exchangeSetup(input: ExchangeManagementSetupInput): Promise<ManagementSetupRecord>;
  authorizeSetup(input: AuthorizeManagementSetupInput): Promise<ManagementSetupRecord>;
  failSetup(
    setupOperationId: string,
    browserSessionDigest: string,
    failureCode: string,
    at: number,
  ): Promise<ManagementSetupRecord>;
  completeSetup(input: CompleteManagementSetupInput): Promise<ManagementSetupRecord>;
  revokeSetup(input: RevokeManagementSetupInput): Promise<ManagementSetupRecord>;
  putPrivateChannelSetupIntent(
    input: PutPrivateChannelSetupIntentInput,
  ): Promise<PrivateChannelSetupIntent>;
  getPrivateChannelSetupIntent(setupId: string): Promise<PrivateChannelSetupIntent | undefined>;
  claimPrivateChannelSetupIntent(
    input: ClaimPrivateChannelSetupIntentInput,
  ): Promise<ClaimPrivateChannelSetupIntentResult>;
  completePrivateChannelSetupIntent(
    input: CompletePrivateChannelSetupIntentInput,
  ): Promise<PrivateChannelSetupIntent>;
  requirePrivateChannelSetupRecovery(
    input: SettlePrivateChannelSetupIntentInput & { failureCode: string },
  ): Promise<PrivateChannelSetupIntent>;
  putOutbox(record: ManagementReceiptOutboxRecord): Promise<ManagementReceiptOutboxRecord>;
  claimIntroduction(
    input: ClaimManagementIntroductionInput,
  ): Promise<ClaimManagementIntroductionResult>;
  queueOwedAgentWelcome(input: OwedAgentWelcomeInput): Promise<OwedAgentWelcomeResult>;
  getOutboxForOperation(operationId: string): Promise<ManagementReceiptOutboxRecord | undefined>;
  claimDueOutbox(
    at: number,
    limit: number,
    leaseUntil: number,
  ): Promise<ManagementReceiptOutboxRecord[]>;
  settleOutbox(input: {
    outboxId: string;
    outcome: 'delivered' | 'retry' | 'failed';
    at: number;
    nextAttemptAt?: number;
    deliveryRef?: string;
    deliveryPersona?: 'agent' | 'chickpea';
    failureCode?: string;
  }): Promise<ManagementReceiptOutboxRecord>;
  cleanupRetention(at: number, limit?: number): Promise<number>;
  close?(): void;
}

export class ManagementStoreLogic {
  private readonly audit: AuditStoreLogic;

  constructor(
    private readonly db: StateDb,
    /** This build's, unless a test names another. */
    private readonly webConversationLevel: number = BUILD_WEB_CONVERSATION_LEVEL,
  ) {
    this.audit = new AuditStoreLogic(db);
    if (schemaInstallRequired(db)) this.installSchema();
  }

  execute(request: ManagementRpcRequest): ManagementRpcResponse {
    switch (request.kind) {
      case 'reserve_request': {
        const reservation = this.reserveRequest(request.input);
        return { kind: 'request_reservation', ...reservation };
      }
      case 'get_request':
        return { kind: 'request', request: this.getRequest(request.operationId) ?? null };
      case 'mark_request_applying':
        return {
          kind: 'request',
          request: this.markRequestApplying(request.operationId, request.at),
        };
      case 'fail_request':
        return {
          kind: 'request',
          request: this.failRequest(request.operationId, request.at),
        };
      case 'save_request_progress':
        return {
          kind: 'request',
          request: this.saveRequestProgress(request.operationId, request.progress, request.at),
        };
      case 'complete_request':
        return {
          kind: 'request',
          request: this.completeRequest(request.operationId, request.result, request.at),
        };
      case 'put_change_set_proposal':
        return {
          kind: 'change_set_proposal',
          proposal: this.putChangeSetProposal(request.input),
        };
      case 'get_change_set_proposal':
        return {
          kind: 'change_set_proposal',
          proposal: this.getChangeSetProposal(request.proposalId) ?? null,
        };
      case 'get_active_change_set_proposal':
        return {
          kind: 'change_set_proposal',
          proposal: this.getActiveChangeSetProposal(request.input) ?? null,
        };
      case 'find_connection_approval':
        return {
          kind: 'change_set_proposal',
          proposal: this.findConnectionApproval(request.input) ?? null,
        };
      case 'list_agent_update_proposals': {
        const originPrefix = `slack:${request.workspaceId}:`;
        const rows = this.db.all(
          `SELECT p.* FROM management_change_set_proposals p
           WHERE organization_id = ? AND actor_user_id = ? AND actor_membership_id = ?
             AND substr(origin_key, 1, ?) = ?
             AND EXISTS (SELECT 1 FROM json_each(p.operations_json) operation
               WHERE json_extract(operation.value, '$.kind') = 'update_agent'
                 AND json_extract(operation.value, '$.agentId') = ?)
           ORDER BY created_at DESC, p.rowid DESC LIMIT 2`,
          request.organizationId, request.actorUserId, request.actorMembershipId,
          originPrefix.length, originPrefix, request.agentId,
        ) as unknown as ManagementChangeSetProposalRow[];
        return { kind: 'change_set_proposals', proposals: rows.map(changeSetProposalFromRow) };
      }
      case 'claim_change_set_proposal':
        return {
          kind: 'change_set_proposal',
          proposal: this.claimChangeSetProposal(request.input),
        };
      case 'reclaim_change_set_proposal':
        return {
          kind: 'change_set_proposal',
          proposal: this.reclaimChangeSetProposal(request.input),
        };
      case 'claim_web_change_set_proposal':
        return {
          kind: 'change_set_proposal',
          proposal: this.claimWebChangeSetProposal(request.input),
        };
      case 'save_change_set_proposal_progress':
        return {
          kind: 'change_set_proposal',
          proposal: this.saveChangeSetProposalProgress(
            request.proposalId,
            request.result,
            request.expectedUpdatedAt,
            request.at,
          ),
        };
      case 'complete_change_set_proposal':
        return {
          kind: 'change_set_proposal',
          proposal: this.completeChangeSetProposal(
            request.proposalId,
            request.result,
            request.at,
            request.expectedUpdatedAt,
          ),
        };
      case 'mark_change_set_proposal_stale':
        return {
          kind: 'change_set_proposal',
          proposal: this.markChangeSetProposalStale(
            request.proposalId,
            request.at,
            request.from ? { from: request.from } : undefined,
          ),
        };
      case 'put_undo':
        return { kind: 'undo', undo: this.putUndo(request.record) };
      case 'get_undo':
        return { kind: 'undo', undo: this.getUndo(request.operationId) ?? null };
      case 'consume_undo':
        return { kind: 'undo', undo: this.consumeUndo(request.operationId, request.at, request.consumedBy) };
      case 'put_setup':
        return { kind: 'setup', setup: this.putSetup(request.input) };
      case 'claim_agent_creation_welcome':
        return {
          kind: 'agent_creation_welcome_claim',
          result: this.claimAgentCreationWelcome(request.input),
        };
      case 'get_setup':
        return {
          kind: 'setup',
          setup: this.getSetup(request.setupOperationId, request.at) ?? null,
        };
      case 'exchange_setup':
        return { kind: 'setup', setup: this.exchangeSetup(request.input) };
      case 'authorize_setup':
        return { kind: 'setup', setup: this.authorizeSetup(request.input) };
      case 'fail_setup':
        return {
          kind: 'setup',
          setup: this.failSetup(
            request.setupOperationId,
            request.browserSessionDigest,
            request.failureCode,
            request.at,
          ),
        };
      case 'complete_setup':
        return { kind: 'setup', setup: this.completeSetup(request.input) };
      case 'revoke_setup':
        return { kind: 'setup', setup: this.revokeSetup(request.input) };
      case 'put_private_channel_setup':
        return {
          kind: 'private_channel_setup',
          intent: this.putPrivateChannelSetupIntent(request.input),
        };
      case 'get_private_channel_setup':
        return {
          kind: 'private_channel_setup',
          intent: this.getPrivateChannelSetupIntent(request.setupId) ?? null,
        };
      case 'claim_private_channel_setup':
        return {
          kind: 'private_channel_setup_claim',
          result: this.claimPrivateChannelSetupIntent(request.input),
        };
      case 'complete_private_channel_setup':
        return {
          kind: 'private_channel_setup',
          intent: this.completePrivateChannelSetupIntent(request.input),
        };
      case 'require_private_channel_setup_recovery':
        return {
          kind: 'private_channel_setup',
          intent: this.requirePrivateChannelSetupRecovery(request.input),
        };
      case 'put_outbox':
        return { kind: 'outbox', outbox: this.putOutbox(request.record) };
      case 'claim_introduction':
        return { kind: 'introduction_claim', result: this.claimIntroduction(request.input) };
      case 'queue_owed_agent_welcome':
        return { kind: 'owed_agent_welcome', result: this.queueOwedAgentWelcome(request.input) };
      case 'get_outbox_for_operation':
        return {
          kind: 'outbox',
          outbox: this.getOutboxForOperation(request.operationId) ?? null,
        };
      case 'list_agent_creation_welcomes': {
        // Two records suffice to distinguish one welcome from duplicate delivery.
        // Scope in SQL before applying the bound; never scan another actor's receipts.
        const rows = this.db.all(
          `SELECT * FROM management_receipt_outbox
           WHERE json_extract(receipt_json, '$.kind') = 'agent_created_welcome'
             AND json_extract(receipt_json, '$.agentId') = ?
             AND json_extract(receipt_json, '$.requesterMembershipId') = ?
             AND json_extract(destination_json, '$.kind') = 'thread'
             AND json_extract(destination_json, '$.workspaceId') = ?
           ORDER BY created_at DESC, outbox_id DESC LIMIT 2`,
          request.agentId, request.requesterMembershipId, request.workspaceId,
        ) as unknown as ManagementOutboxRow[];
        return { kind: 'outbox_batch', outbox: rows.map(outboxFromRow) };
      }
      case 'list_direct_agent_creation_welcomes': {
        // An Agent created outside Slack says hello in its creator's DM with Chickpea.
        const rows = this.db.all(
          `SELECT * FROM management_receipt_outbox
           WHERE json_extract(receipt_json, '$.kind') = 'agent_created_welcome'
             AND json_extract(receipt_json, '$.agentId') = ?
             AND json_extract(receipt_json, '$.requesterMembershipId') = ?
             AND json_extract(destination_json, '$.kind') = 'initiator_dm'
             AND json_extract(destination_json, '$.userId') = ?
           ORDER BY created_at DESC, outbox_id DESC LIMIT 1`,
          request.agentId, request.requesterMembershipId, request.userId,
        ) as unknown as ManagementOutboxRow[];
        return { kind: 'outbox_batch', outbox: rows.map(outboxFromRow) };
      }
      case 'get_deferred_agent_creation_welcome': {
        const row = this.db.get(
          `SELECT * FROM management_receipt_outbox
           WHERE json_extract(receipt_json, '$.kind') = 'agent_created_welcome'
             AND json_extract(receipt_json, '$.requesterMembershipId') = ?
             AND json_extract(receipt_json, '$.deferredHandoffProposalId') = ?
             AND json_extract(destination_json, '$.kind') = 'thread'
             AND json_extract(destination_json, '$.workspaceId') = ?
             AND json_extract(destination_json, '$.channelId') = ?
             AND json_extract(destination_json, '$.threadTs') = ?
           LIMIT 1`,
          request.requesterMembershipId,
          request.proposalId,
          request.workspaceId,
          request.channelId,
          request.threadTs,
        ) as unknown as ManagementOutboxRow | undefined;
        return { kind: 'outbox', outbox: row ? outboxFromRow(row) : null };
      }
      case 'list_slack_form_setups': {
        const rows = this.db.all(
          `SELECT * FROM management_setup_operations
           WHERE status = 'pending' AND expires_at > ? AND actor_membership_id = ?
             AND action IN ('api_credential', 'mcp_credentials')
             AND json_extract(target_json, '$.form') = 'slack'
             AND json_extract(origin_json, '$.kind') = 'slack'
             AND json_extract(origin_json, '$.workspaceId') = ?
             AND json_extract(origin_json, '$.channelId') = ?
             AND json_extract(origin_json, '$.threadTs') = ?
             AND json_extract(origin_json, '$.messageTs') = ?
             AND json_extract(origin_json, '$.agentId') = ?
           ORDER BY created_at, setup_operation_id LIMIT 10`,
          request.at,
          request.actorMembershipId,
          request.workspaceId,
          request.channelId,
          request.threadTs,
          request.messageTs,
          request.agentId,
        ) as unknown as ManagementSetupRow[];
        return { kind: 'setups', setups: rows.map(setupFromRow) };
      }
      case 'claim_due_outbox':
        return {
          kind: 'outbox_batch',
          outbox: this.claimDueOutbox(request.at, request.limit, request.leaseUntil),
        };
      case 'settle_outbox':
        return {
          kind: 'outbox',
          outbox: this.settleOutbox(request),
        };
      case 'cleanup_retention':
        return { kind: 'retention', deleted: this.cleanupRetention(request.at, request.limit) };
    }
  }

  reserveRequest(
    input: ReserveManagementRequestInput,
  ): { request: ManagementRequestRecord; created: boolean } {
    const existing = this.db.get(
      `SELECT * FROM management_requests
       WHERE organization_id = ? AND actor_user_id = ? AND idempotency_key = ?`,
      input.organizationId,
      input.actorUserId,
      input.idempotencyKey,
    ) as unknown as ManagementRequestRow | undefined;
    if (existing) {
      const request = requestFromRow(existing);
      if (request.digest !== input.digest) {
        throw new ManagementError(
          'idempotency_conflict',
          'The idempotency key belongs to a different management request.',
        );
      }
      return { request, created: false };
    }
    this.db.run(
      `INSERT INTO management_requests (
        operation_id, organization_id, actor_user_id, actor_membership_id,
        origin_key, idempotency_key, digest, operations_json, status,
        progress_json, result_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, NULL, ?, ?)`,
      input.operationId,
      input.organizationId,
      input.actorUserId,
      input.actorMembershipId,
      input.originKey,
      input.idempotencyKey,
      input.digest,
      JSON.stringify(input.operations),
      JSON.stringify(emptyProgress()),
      input.at,
      input.at,
    );
    return { request: this.requireRequest(input.operationId), created: true };
  }

  getRequest(operationId: string): ManagementRequestRecord | undefined {
    const row = this.db.get(
      'SELECT * FROM management_requests WHERE operation_id = ?',
      operationId,
    ) as unknown as ManagementRequestRow | undefined;
    return row ? requestFromRow(row) : undefined;
  }

  markRequestApplying(operationId: string, at: number): ManagementRequestRecord {
    const request = this.requireRequest(operationId);
    if (request.status === 'completed' || request.status === 'failed') return request;
    this.db.run(
      `UPDATE management_requests SET status = 'applying', updated_at = ?
       WHERE operation_id = ? AND status IN ('reserved', 'applying')`,
      at,
      operationId,
    );
    return this.requireRequest(operationId);
  }

  failRequest(operationId: string, at: number): ManagementRequestRecord {
    const request = this.requireRequest(operationId);
    if (request.status === 'completed' || request.status === 'failed') return request;
    this.db.run(
      `UPDATE management_requests SET status = 'failed', updated_at = ?
       WHERE operation_id = ? AND status IN ('reserved', 'applying')`,
      at,
      operationId,
    );
    return this.requireRequest(operationId);
  }

  saveRequestProgress(
    operationId: string,
    progress: ManagementRequestProgress,
    at: number,
  ): ManagementRequestRecord {
    const updated = this.db.run(
      `UPDATE management_requests SET progress_json = ?, updated_at = ?
       WHERE operation_id = ? AND status = 'applying'`,
      JSON.stringify(progress),
      at,
      operationId,
    );
    if (updated.changes !== 1) throw this.missingOperation(operationId);
    return this.requireRequest(operationId);
  }

  completeRequest(
    operationId: string,
    result: ManagementApplyResult,
    at: number,
  ): ManagementRequestRecord {
    return this.db.transaction(() => {
      const request = this.requireRequest(operationId);
      if (request.status === 'completed') return request;
      const updated = this.db.run(
        `UPDATE management_requests
         SET status = 'completed', result_json = ?, progress_json = ?, updated_at = ?
         WHERE operation_id = ? AND status IN ('reserved', 'applying')`,
        JSON.stringify(result),
        JSON.stringify({
          nextIndex: request.operations.length,
          outcomes: result.outcomes,
        }),
        at,
        operationId,
      );
      if (updated.changes !== 1) throw this.missingOperation(operationId);
      const provider = request.operations.length ? undefined : result.receiptMetadata?.modelPreferences;
      const count = provider ? '1' : String(request.operations.length);
      this.audit.appendIdempotent({
        eventId: `management:${operationId}`,
        domain: 'management',
        eventType: 'management.request.completed',
        outcome: result.status === 'completed' ? 'success' : result.status === 'failed' ? 'failure' : 'requested',
        actorClass: 'chickpea_user',
        actorId: request.actorUserId,
        workspaceId: request.organizationId,
        subjectId: operationId,
        createdAt: at,
        metadataJson: JSON.stringify({
          actingAgentId: actingAgentIdFromOriginKey(request.originKey) ?? 'human',
          authorization: 'live_membership_and_acting_agent',
          operationCount: count,
          operationId,
          operationKind: provider ? 'set_model_preferences' : request.operations[0]?.kind ?? 'unknown',
          outcomeCount: provider ? '1' : String(result.outcomes.length),
          status: result.status,
          target: provider ? `provider:${provider}` : request.operations[0] ? managementAuditTarget(request.operations[0]) : 'unknown',
          targetCount: count,
        }),
        idempotencyKey: `management:${request.organizationId}:${request.actorUserId}:${request.idempotencyKey}`,
      });
      return this.requireRequest(operationId);
    });
  }

  putChangeSetProposal(
    input: PutManagementChangeSetProposalInput,
  ): ManagementChangeSetProposalRecord {
    const approvalScopeKey = input.approvalScopeKey ?? input.originKey;
    const existing = this.getChangeSetProposal(input.proposalId);
    if (existing) return this.reanchorChangeSetProposal(existing, input);
    const replayRow = this.db.get(
      `SELECT * FROM management_change_set_proposals
       WHERE organization_id = ? AND actor_user_id = ? AND actor_membership_id = ?
         AND origin_key = ? AND idempotency_key = ?`,
      input.organizationId,
      input.actorUserId,
      input.actorMembershipId,
      input.originKey,
      input.idempotencyKey,
    ) as unknown as ManagementChangeSetProposalRow | undefined;
    if (replayRow) {
      const replay = changeSetProposalFromRow(replayRow);
      if (replay.digest !== input.digest || replay.guideVersion !== input.guideVersion ||
          replay.authoringReason !== input.authoringReason) {
        throw new ManagementError(
          'idempotency_conflict',
          'The proposal idempotency key was reused for different content.',
        );
      }
      if (replay.status === 'applying') {
        throw new ManagementError(
          'operation_in_progress',
          'The prior proposal confirmation is still applying.',
        );
      }
      if (replay.status !== 'pending') {
        throw new ManagementError(
          'proposal_stale',
          'The prior proposal is no longer pending. Use a new idempotency key after reviewing fresh state.',
        );
      }
      return this.reanchorChangeSetProposal(replay, input);
    }
    const sameRow = input.proposedMessageTs === undefined ? undefined : this.db.get(
      `SELECT * FROM management_change_set_proposals
       WHERE organization_id = ? AND actor_user_id = ? AND actor_membership_id = ?
         AND approval_scope_key = ? AND origin_key = ? AND status = 'pending'
         AND digest = ? AND target_revisions_json = ?
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
      input.organizationId,
      input.actorUserId,
      input.actorMembershipId,
      approvalScopeKey,
      input.originKey,
      input.digest,
      JSON.stringify(input.targetRevisions),
    ) as unknown as ManagementChangeSetProposalRow | undefined;
    if (sameRow) return this.reanchorChangeSetProposal(changeSetProposalFromRow(sameRow), input);
    this.db.run(
      `UPDATE management_change_set_proposals SET status = 'stale', updated_at = ?
       WHERE organization_id = ? AND actor_user_id = ? AND actor_membership_id = ?
         AND approval_scope_key = ? AND status = 'pending'`,
      input.at,
      input.organizationId,
      input.actorUserId,
      input.actorMembershipId,
      approvalScopeKey,
    );
    this.db.run(
      `INSERT INTO management_change_set_proposals (
        proposal_id, organization_id, actor_user_id, actor_membership_id,
        origin_key, approval_scope_key, idempotency_key, guide_version, authoring_reason,
        operations_json, digest, preview_json, target_revisions_json,
        status, result_json, request_operation_id, proposed_message_ts, expires_at,
        confirmation_expires_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, 0, ?, ?, ?)`,
      input.proposalId,
      input.organizationId,
      input.actorUserId,
      input.actorMembershipId,
      input.originKey,
      approvalScopeKey,
      input.idempotencyKey,
      input.guideVersion,
      input.authoringReason,
      JSON.stringify(input.operations),
      input.digest,
      JSON.stringify(input.preview),
      JSON.stringify(input.targetRevisions),
      input.requestOperationId ?? null,
      input.proposedMessageTs ?? null,
      input.expiresAt ?? null,
      input.at,
      input.at,
    );
    return this.requireChangeSetProposal(input.proposalId);
  }

  /**
   * A pending set proposed again, or shown from a later Slack message, moves
   * to that message and call. A re-anchor from a second `apply_workspace_changes`
   * call moves `request_operation_id` to the newer call, and the earlier call
   * stays unsettled, as a superseded call did before.
   */
  private reanchorChangeSetProposal(
    proposal: ManagementChangeSetProposalRecord,
    input: Pick<PutManagementChangeSetProposalInput, 'proposedMessageTs' | 'requestOperationId' | 'at'>,
  ): ManagementChangeSetProposalRecord {
    const proposedMessageTs = input.proposedMessageTs ?? proposal.proposedMessageTs;
    const requestOperationId = input.requestOperationId ?? proposal.requestOperationId;
    if (proposal.status !== 'pending' || (proposedMessageTs === proposal.proposedMessageTs &&
        requestOperationId === proposal.requestOperationId)) {
      return proposal;
    }
    this.db.run(
      `UPDATE management_change_set_proposals
       SET proposed_message_ts = ?, request_operation_id = ?, updated_at = ?
       WHERE proposal_id = ? AND status = 'pending'`,
      proposedMessageTs ?? null,
      requestOperationId ?? null,
      Math.max(input.at, proposal.updatedAt + 1),
      proposal.proposalId,
    );
    return this.requireChangeSetProposal(proposal.proposalId);
  }

  getChangeSetProposal(proposalId: string): ManagementChangeSetProposalRecord | undefined {
    const row = this.db.get(
      'SELECT * FROM management_change_set_proposals WHERE proposal_id = ?',
      proposalId,
    ) as unknown as ManagementChangeSetProposalRow | undefined;
    return row ? changeSetProposalFromRow(row) : undefined;
  }

  getActiveChangeSetProposal(
    input: GetActiveManagementChangeSetProposalInput,
  ): ManagementChangeSetProposalRecord | undefined {
    const row = this.db.get(
      `SELECT * FROM management_change_set_proposals
       WHERE organization_id = ? AND actor_user_id = ? AND actor_membership_id = ?
         AND approval_scope_key = ? AND status IN ('pending', 'applying')
       ORDER BY created_at DESC, rowid DESC
       LIMIT 1`,
      input.organizationId,
      input.actorUserId,
      input.actorMembershipId,
      input.approvalScopeKey,
    ) as unknown as ManagementChangeSetProposalRow | undefined;
    return row ? changeSetProposalFromRow(row) : undefined;
  }

  findConnectionApproval(input: FindConnectionApprovalInput): ManagementChangeSetProposalRecord | undefined {
    const row = this.db.get(
      `SELECT p.* FROM management_change_set_proposals p
       WHERE organization_id = ? AND actor_user_id = ? AND actor_membership_id = ?
         AND approval_scope_key = ? AND status = 'completed' AND updated_at >= ?
         AND EXISTS (SELECT 1 FROM json_each(p.operations_json) operation,
             json_each(json_extract(operation.value, '$.patch.apiConnections')) connection
           WHERE json_extract(operation.value, '$.kind') = 'update_agent'
             AND json_extract(operation.value, '$.agentId') = ?
             AND json_extract(connection.value, '$.id') = ?)
       ORDER BY updated_at DESC, p.rowid DESC
       LIMIT 1`,
      input.organizationId,
      input.actorUserId,
      input.actorMembershipId,
      input.approvalScopeKey,
      input.completedSince,
      input.agentId,
      input.connectionId,
    ) as unknown as ManagementChangeSetProposalRow | undefined;
    return row ? changeSetProposalFromRow(row) : undefined;
  }

  /** `web`: the claim comes from claimWebChangeSetProposal, the only one a web conversation's proposal takes. */
  claimChangeSetProposal(input: ClaimManagementProposalInput, web = false): ManagementChangeSetProposalRecord {
    const proposal = this.requireChangeSetProposal(input.proposalId);
    if (!web) refuseWebProposalClaim(proposal);
    assertProposalClaimBinding(proposal, input);
    if (proposal.status === 'completed') return proposal;
    if (proposal.status === 'applying') {
      throw new ManagementError('operation_in_progress', 'The confirmation is already applying.');
    }
    if (proposal.status !== 'pending') {
      throw new ManagementError('proposal_stale', 'The confirmation is no longer available.');
    }
    this.db.run(
      `UPDATE management_change_set_proposals SET status = 'applying', updated_at = ?
       WHERE proposal_id = ? AND status = 'pending'`,
      input.at,
      input.proposalId,
    );
    return this.requireChangeSetProposal(input.proposalId);
  }

  /**
   * One transaction reads the generation and takes the claim, so an approval
   * racing New chat is claimed before the retirement commits or not at all.
   * The conversation is the one the proposal's own stored scope names: a
   * claim that names another, a retired one, or a store below the level a
   * web turn needs, is refused as stale.
   */
  claimWebChangeSetProposal(input: ClaimWebManagementProposalInput): ManagementChangeSetProposalRecord {
    return this.db.transaction(() => {
      const made = webProposalConversation({ kind: 'stored' }, this.requireChangeSetProposal(input.claim.proposalId).approvalScopeKey);
      if (
        this.webConversationLevel < WEB_TURN_NEEDS_LEVEL || !made ||
        made.workspaceId !== input.conversation.workspaceId || made.channelId !== input.conversation.channelId ||
        !webConversationIsLive(this.db, made.workspaceId, made.channelId)
      ) {
        throw new ManagementError('proposal_stale', 'The confirmation is no longer available.');
      }
      return 'expectedUpdatedAt' in input.claim
        ? this.reclaimChangeSetProposal(input.claim, true)
        : this.claimChangeSetProposal(input.claim, true);
    });
  }

  reclaimChangeSetProposal(
    input: ReclaimManagementChangeSetProposalInput,
    web = false,
  ): ManagementChangeSetProposalRecord {
    const proposal = this.requireChangeSetProposal(input.proposalId);
    if (!web) refuseWebProposalClaim(proposal);
    assertProposalClaimBinding(proposal, input);
    if (proposal.status === 'completed') return proposal;
    if (proposal.status !== 'applying' || proposal.updatedAt !== input.expectedUpdatedAt) {
      throw new ManagementError('operation_in_progress', 'The confirmation recovery lease changed.');
    }
    const renewedAt = Math.max(input.at, proposal.updatedAt + 1);
    const updated = this.db.run(
      `UPDATE management_change_set_proposals SET updated_at = ?
       WHERE proposal_id = ? AND status = 'applying' AND updated_at = ?`,
      renewedAt,
      input.proposalId,
      input.expectedUpdatedAt,
    );
    if (updated.changes !== 1) {
      throw new ManagementError('operation_in_progress', 'The confirmation recovery lease changed.');
    }
    return this.requireChangeSetProposal(input.proposalId);
  }

  saveChangeSetProposalProgress(
    proposalId: string,
    result: ManagementApplyResult,
    expectedUpdatedAt: number,
    at: number,
  ): ManagementChangeSetProposalRecord {
    const renewedAt = Math.max(at, expectedUpdatedAt + 1);
    const updated = this.db.run(
      `UPDATE management_change_set_proposals
       SET result_json = ?, updated_at = ?
       WHERE proposal_id = ? AND status = 'applying' AND updated_at = ?`,
      JSON.stringify(result),
      renewedAt,
      proposalId,
      expectedUpdatedAt,
    );
    if (updated.changes !== 1) {
      throw new ManagementError('operation_in_progress', 'The confirmation recovery lease changed.');
    }
    return this.requireChangeSetProposal(proposalId);
  }

  completeChangeSetProposal(
    proposalId: string,
    result: ManagementApplyResult,
    at: number,
    expectedUpdatedAt?: number,
  ): ManagementChangeSetProposalRecord {
    return this.db.transaction(() => {
      const proposal = this.requireChangeSetProposal(proposalId);
      if (proposal.status === 'completed') return proposal;
      const updated = this.db.run(
        `UPDATE management_change_set_proposals
         SET status = 'completed', result_json = ?, updated_at = ?
         WHERE proposal_id = ? AND status = 'applying'
           ${expectedUpdatedAt === undefined ? '' : 'AND updated_at = ?'}`,
        JSON.stringify(result),
        Math.max(at, proposal.updatedAt + 1),
        proposalId,
        ...(expectedUpdatedAt === undefined ? [] : [expectedUpdatedAt]),
      );
      if (updated.changes !== 1) {
        throw new ManagementError('operation_in_progress', 'The confirmation recovery lease changed.');
      }
      this.audit.appendIdempotent({
        eventId: `management-change-set:${proposalId}`,
        domain: 'management',
        eventType: 'management.change_set.completed',
        outcome: 'success',
        actorClass: 'chickpea_user',
        actorId: proposal.actorUserId,
        workspaceId: proposal.organizationId,
        subjectId: proposalId,
        createdAt: at,
        metadataJson: JSON.stringify({
          actingAgentId: actingAgentIdFromOriginKey(proposal.originKey) ?? 'human',
          authorization: 'live_membership_and_acting_agent',
          operationCount: String(proposal.operations.length),
          operationKinds: [...new Set(proposal.operations.map(({ kind }) => kind))].sort().join('/'),
          guideVersion: proposal.guideVersion,
          authoringReason: proposal.authoringReason,
          proposalId,
          status: result.status,
          targetCount: String(proposal.preview.changes.length),
        }),
        idempotencyKey: `management-change-set:${proposalId}`,
      });
      return this.requireChangeSetProposal(proposalId);
    });
  }

  markChangeSetProposalStale(
    proposalId: string,
    at: number,
    options?: StaleChangeSetProposalOptions,
  ): ManagementChangeSetProposalRecord {
    this.requireChangeSetProposal(proposalId);
    this.db.run(
      `UPDATE management_change_set_proposals SET status = 'stale', updated_at = ?
       WHERE proposal_id = ? AND status IN (${options?.from === 'pending' ? `'pending'` : `'pending', 'applying'`})`,
      at,
      proposalId,
    );
    return this.requireChangeSetProposal(proposalId);
  }

  putUndo(record: ManagementUndoRecord): ManagementUndoRecord {
    const existing = this.getUndo(record.operationId);
    if (existing) return existing;
    this.db.run(
      `INSERT INTO management_undo (
        operation_id, organization_id, actor_user_id, inverse_json,
        resulting_revisions_json, agent_configuration_digest, status,
        actor_membership_id, app_key, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      record.operationId,
      record.organizationId,
      record.actorUserId,
      JSON.stringify(record.inverse),
      JSON.stringify(record.resultingRevisions),
      record.agentConfigurationDigest ?? null,
      record.status,
      record.actorMembershipId ?? null,
      record.appKey ?? null,
      record.createdAt,
      record.updatedAt,
    );
    return this.requireUndo(record.operationId);
  }

  getUndo(operationId: string): ManagementUndoRecord | undefined {
    const row = this.db.get(
      'SELECT * FROM management_undo WHERE operation_id = ?',
      operationId,
    ) as unknown as ManagementUndoRow | undefined;
    return row ? undoFromRow(row) : undefined;
  }

  consumeUndo(operationId: string, at: number, consumedBy?: string): ManagementUndoRecord {
    const undo = this.requireUndo(operationId);
    if (undo.status !== 'available') {
      throw new ManagementError('undo_unavailable', 'The undo action is no longer available.');
    }
    this.db.run(
      `UPDATE management_undo SET status = 'consumed', consumed_by = ?, updated_at = ?
       WHERE operation_id = ? AND status = 'available'`,
      consumedBy ?? null,
      at,
      operationId,
    );
    return this.requireUndo(operationId);
  }

  putSetup(input: PutManagementSetupInput): ManagementSetupRecord {
    const { record } = input;
    const existing = this.getSetup(record.setupOperationId);
    if (existing) return existing;
    this.db.run(
      `INSERT INTO management_setup_operations (
        setup_operation_id, organization_id, actor_user_id, actor_membership_id,
        origin_json, action, target_json, scopes_json,
        completed_by_user_id, completed_by_membership_id,
        connection_account_id, token_digest, browser_session_digest, status, failure_code, receipt_json,
        supersedes_setup_operation_id, expires_at, claimed_at, completed_at,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      record.setupOperationId,
      record.organizationId,
      record.actorUserId,
      record.actorMembershipId,
      JSON.stringify(storedOrigin(record.origin)),
      record.action,
      JSON.stringify(record.target),
      JSON.stringify(record.scopes),
      record.completedByUserId ?? null,
      record.completedByMembershipId ?? null,
      record.connectionAccountId ?? null,
      record.tokenDigest ?? null,
      record.browserSessionDigest ?? null,
      record.status,
      record.failureCode ?? null,
      record.receipt ? JSON.stringify(record.receipt) : null,
      record.supersedesSetupOperationId ?? null,
      record.expiresAt,
      record.claimedAt ?? null,
      record.completedAt ?? null,
      record.createdAt,
      record.updatedAt,
    );
    return this.requireSetup(record.setupOperationId);
  }

  claimAgentCreationWelcome(
    input: ClaimAgentCreationWelcomeInput,
  ): ClaimAgentCreationWelcomeResult {
    return this.db.transaction(() => {
      const existing = this.getOutboxForOperation(input.operationId);
      if (existing) return { outbox: existing, created: false };
      if (input.outbox.operationId !== input.operationId ||
          !('kind' in input.outbox.receipt) ||
          input.outbox.receipt.kind !== 'agent_created_welcome') {
        throw new ManagementError('invalid_request', 'Agent welcome claim is invalid.');
      }
      for (const setup of input.setups) this.putSetup(setup);
      return { outbox: this.putOutbox(input.outbox), created: true };
    });
  }

  getSetup(setupOperationId: string, at?: number): ManagementSetupRecord | undefined {
    let row = this.db.get(
      'SELECT * FROM management_setup_operations WHERE setup_operation_id = ?',
      setupOperationId,
    ) as unknown as ManagementSetupRow | undefined;
    if (!row) return undefined;
    if (at !== undefined && row.expires_at <= at &&
        ['pending', 'claimed', 'authorizing', 'failed'].includes(row.status)) {
      this.db.run(
        `UPDATE management_setup_operations
         SET status = 'expired', token_digest = NULL, browser_session_digest = NULL,
             updated_at = ?
         WHERE setup_operation_id = ?
           AND status IN ('pending', 'claimed', 'authorizing', 'failed')`,
        at,
        setupOperationId,
      );
      row = this.db.get(
        'SELECT * FROM management_setup_operations WHERE setup_operation_id = ?',
        setupOperationId,
      ) as unknown as ManagementSetupRow;
    }
    return setupFromRow(row);
  }

  exchangeSetup(input: ExchangeManagementSetupInput): ManagementSetupRecord {
    return this.db.transaction(() => {
      const setup = this.requireSetup(input.setupOperationId, input.at);
      if (setup.status === 'expired') throw setupError('setup_expired');
      if (setup.status !== 'pending' || !setup.tokenDigest ||
          !constantTimeEquals(setup.tokenDigest, input.tokenDigest)) {
        throw setupError('setup_unavailable');
      }
      const updated = this.db.run(
        `UPDATE management_setup_operations
         SET status = 'claimed', token_digest = NULL, browser_session_digest = ?,
             claimed_at = ?, updated_at = ?
         WHERE setup_operation_id = ? AND status = 'pending' AND token_digest = ?`,
        input.browserSessionDigest,
        input.at,
        input.at,
        input.setupOperationId,
        setup.tokenDigest,
      );
      if (updated.changes !== 1) throw setupError('setup_unavailable');
      return this.requireSetup(input.setupOperationId);
    });
  }

  authorizeSetup(input: AuthorizeManagementSetupInput): ManagementSetupRecord {
    return this.db.transaction(() => {
      const setup = this.requireBrowserSetup(
        input.setupOperationId,
        input.browserSessionDigest,
        input.at,
      );
      if (!['claimed', 'failed', 'authorizing'].includes(setup.status)) {
        throw setupError('setup_unavailable');
      }
      if (setup.status !== 'authorizing') {
        this.db.run(
          `UPDATE management_setup_operations
           SET status = 'authorizing', failure_code = NULL, updated_at = ?
           WHERE setup_operation_id = ? AND status IN ('claimed', 'failed')`,
          input.at,
          input.setupOperationId,
        );
      }
      return this.requireSetup(input.setupOperationId);
    });
  }

  failSetup(
    setupOperationId: string,
    browserSessionDigest: string,
    failureCode: string,
    at: number,
  ): ManagementSetupRecord {
    return this.db.transaction(() => {
      const setup = this.requireBrowserSetup(setupOperationId, browserSessionDigest, at);
      if (setup.status === 'completed') return setup;
      if (setup.status !== 'authorizing') throw setupError('setup_unavailable');
      this.db.run(
        `UPDATE management_setup_operations
         SET status = 'failed', failure_code = ?, updated_at = ?
         WHERE setup_operation_id = ? AND status = 'authorizing'`,
        boundedFailureCode(failureCode),
        at,
        setupOperationId,
      );
      return this.requireSetup(setupOperationId);
    });
  }

  completeSetup(input: CompleteManagementSetupInput): ManagementSetupRecord {
    return this.db.transaction(() => {
      const existing = this.requireSetup(input.setupOperationId, input.at);
      const managed = existing.action === 'managed_connection';
      const catalog = existing.action === 'catalog_connection';
      if (existing.status === 'completed') {
        if (managed) throw setupError('setup_unavailable');
        return existing;
      }

      let setup: ManagementSetupRecord;
      let completionActorUserId: string;
      let completionActorMembershipId: string;
      let authorization: string;
      let updated: { changes: number };
      if (managed) {
        if (existing.status !== 'pending' || !existing.tokenDigest ||
            !constantTimeEquals(existing.tokenDigest, input.browserSessionDigest) ||
            !input.completedByUserId || !input.completedByMembershipId) {
          throw setupError('setup_unavailable');
        }
        setup = existing;
        completionActorUserId = input.completedByUserId;
        completionActorMembershipId = input.completedByMembershipId;
        authorization = 'reusable_managed_setup_link';
        updated = this.db.run(
          `UPDATE management_setup_operations
           SET status = 'completed', receipt_json = ?, failure_code = NULL,
               token_digest = NULL, browser_session_digest = NULL,
               completed_by_user_id = ?, completed_by_membership_id = ?,
               connection_account_id = ?, completed_at = ?, updated_at = ?
           WHERE setup_operation_id = ? AND status = 'pending' AND token_digest = ?`,
          JSON.stringify(input.receipt),
          completionActorUserId,
          completionActorMembershipId,
          input.connectionAccountId ?? null,
          input.at,
          input.at,
          input.setupOperationId,
          existing.tokenDigest,
        );
      } else {
        let from: 'pending' | 'authorizing';
        if (input.slackForm) {
          // The Slack key form has no browser session to authorize: it finishes a pending setup, as its requester.
          if (existing.status !== 'pending' || existing.target.form !== 'slack' ||
              (existing.action !== 'api_credential' && existing.action !== 'mcp_credentials') ||
              input.slackForm.userId !== existing.actorUserId ||
              input.slackForm.membershipId !== existing.actorMembershipId) {
            throw setupError('setup_unavailable');
          }
          setup = existing;
          from = 'pending';
          authorization = 'initiating_member_slack_form';
        } else {
          setup = this.requireBrowserSetup(input.setupOperationId, input.browserSessionDigest, input.at);
          if (setup.status !== 'authorizing' || catalog &&
              (!input.completedByUserId || !input.completedByMembershipId)) {
            throw setupError('setup_unavailable');
          }
          from = 'authorizing';
          authorization = catalog
            ? 'eligible_agent_editor_browser_session'
            : 'initiating_membership_browser_session';
        }
        completionActorUserId = catalog ? input.completedByUserId! : setup.actorUserId;
        completionActorMembershipId = catalog
          ? input.completedByMembershipId!
          : setup.actorMembershipId;
        updated = this.db.run(
          `UPDATE management_setup_operations
           SET status = 'completed', receipt_json = ?, failure_code = NULL,
               token_digest = NULL, browser_session_digest = NULL,
               completed_by_user_id = ?, completed_by_membership_id = ?,
               connection_account_id = ?, completed_at = ?, updated_at = ?
           WHERE setup_operation_id = ? AND status = ?`,
          JSON.stringify(input.receipt),
          completionActorUserId,
          completionActorMembershipId,
          input.connectionAccountId ?? null,
          input.at,
          input.at,
          input.setupOperationId,
          from,
        );
      }
      if (updated.changes !== 1) throw setupError('setup_unavailable');
      this.putOutbox(input.outbox);
      this.audit.appendIdempotent({
        eventId: `management-setup:${input.setupOperationId}`,
        domain: 'management',
        eventType: 'management.setup.completed',
        outcome: 'success',
        actorClass: 'chickpea_user',
        actorId: completionActorUserId,
        workspaceId: setup.organizationId,
        subjectId: input.setupOperationId,
        createdAt: input.at,
        metadataJson: JSON.stringify({
          action: setup.action,
          actingAgentId: setup.origin.kind === 'slack'
            ? setup.origin.agentId ?? 'legacy_slack_agent'
            : 'human',
          authorization,
          actorMembershipId: completionActorMembershipId,
          issuerUserId: setup.actorUserId,
          setupOperationId: input.setupOperationId,
          scopeCount: String(setup.scopes.length),
          target: `${setup.target.kind}:${setup.target.targetId}`,
        }),
        idempotencyKey: `management-setup:${input.setupOperationId}`,
      });
      return this.requireSetup(input.setupOperationId);
    });
  }

  putOutbox(record: ManagementReceiptOutboxRecord): ManagementReceiptOutboxRecord {
    this.insertOutboxIfAbsent(record);
    return this.requireOutbox(record.outboxId);
  }

  private insertOutboxIfAbsent(record: ManagementReceiptOutboxRecord): boolean {
    outboxDestination(record.destination);
    return this.db.run(
      `INSERT OR IGNORE INTO management_receipt_outbox (
        outbox_id, operation_id, destination_json, receipt_json, status,
        attempts, next_attempt_at, delivery_ref, failure_code, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      record.outboxId,
      record.operationId,
      JSON.stringify(record.destination),
      JSON.stringify(record.receipt),
      record.status,
      record.attempts,
      record.nextAttemptAt,
      record.deliveryRef ?? null,
      record.failureCode ?? null,
      record.createdAt,
      record.updatedAt,
    ).changes === 1;
  }

  queueOwedAgentWelcome(input: OwedAgentWelcomeInput): OwedAgentWelcomeResult {
    return this.db.transaction(() => {
      const row = this.db.get(
        `SELECT * FROM management_receipt_outbox
         WHERE (status IN ('pending', 'delivering')
             OR (status = 'delivered' AND json_extract(receipt_json, '$.deliveryPersona') = 'chickpea'))
           AND json_extract(receipt_json, '$.kind') = 'agent_created_welcome'
           AND json_extract(receipt_json, '$.agentId') = ?
           AND json_extract(receipt_json, '$.fallbackOutboxId') IS NULL
           AND EXISTS (
             SELECT 1 FROM json_each(receipt_json, '$.publication.incomplete')
             WHERE json_each.value = 'slack_presence'
           )
         ORDER BY created_at DESC, outbox_id DESC LIMIT 1`,
        input.agentId,
      ) as unknown as ManagementOutboxRow | undefined;
      if (!row) return { outcome: 'none' };
      const fallback = outboxFromRow(row);
      if (!('kind' in fallback.receipt) || fallback.receipt.kind !== 'agent_created_welcome') {
        return { outcome: 'none' };
      }
      const { takenHandle, ...rest } = fallback.receipt;
      const incomplete = (rest.publication?.incomplete ?? []).filter((part) => part !== 'slack_presence');
      const live: ManagementAgentCreatedWelcome = {
        ...rest,
        agentName: input.agentName,
        agentHandle: input.agentHandle,
        persona: { ...rest.persona, name: input.agentName },
        ...(takenHandle && input.agentHandle === rest.agentHandle ? { takenHandle } : {}),
        publication: { status: incomplete.length === 0 ? 'complete' : 'partial', incomplete },
      };
      if (fallback.status === 'pending') {
        this.db.run(
          `UPDATE management_receipt_outbox SET receipt_json = ?, updated_at = ?
           WHERE outbox_id = ? AND status = 'pending'`,
          JSON.stringify(live),
          input.at,
          fallback.outboxId,
        );
        return { outcome: 'upgraded' };
      }
      const {
        presentationRunId: _presentationRunId,
        turnJobId: _turnJobId,
        deliveryPersona: _deliveryPersona,
        connectorNotices: _connectorNotices,
        followOnNotices: _followOnNotices,
        ...followUp
      } = live;
      const outboxId = `${fallback.outboxId}_published`;
      const created = this.insertOutboxIfAbsent({
        outboxId,
        operationId: outboxId,
        destination: fallback.destination,
        receipt: { ...followUp, fallbackOutboxId: fallback.outboxId },
        status: 'pending',
        attempts: 0,
        nextAttemptAt: input.at,
        createdAt: input.at,
        updatedAt: input.at,
      });
      return { outcome: created ? 'queued' : 'none' };
    });
  }

  claimIntroduction(input: ClaimManagementIntroductionInput): ClaimManagementIntroductionResult {
    return this.db.transaction(() => {
      const outboxId = `chickpea_intro_${input.organizationId}_${input.userId}`;
      const inserted = this.db.run(
        `INSERT OR IGNORE INTO management_introduction_claims (
           organization_id, user_id, workspace_id, slack_user_id, trigger, outbox_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        input.organizationId,
        input.userId,
        input.workspaceId,
        input.slackUserId,
        input.trigger,
        outboxId,
        input.at,
      ).changes === 1;
      const row = this.db.get(
        `SELECT * FROM management_introduction_claims
         WHERE organization_id = ? AND user_id = ?`,
        input.organizationId,
        input.userId,
      ) as unknown as ManagementIntroductionClaimRow;
      const claim = introductionClaimFromRow(row);
      if (!inserted) return { claim, created: false };
      const outbox = this.putOutbox({
        outboxId,
        operationId: outboxId,
        destination: {
          kind: 'slack_dm',
          workspaceId: input.workspaceId,
          slackUserId: input.slackUserId,
        },
        receipt: {
          kind: 'chickpea_introduction',
          trigger: input.trigger,
          ...(input.usable ? { usable: input.usable } : {}),
        },
        status: 'pending',
        attempts: 0,
        nextAttemptAt: input.at,
        createdAt: input.at,
        updatedAt: input.at,
      });
      return { claim, created: true, outbox };
    });
  }

  revokeSetup(input: RevokeManagementSetupInput): ManagementSetupRecord {
    return this.db.transaction(() => {
      const setup = this.requireSetup(input.setupOperationId, input.at);
      if (setup.organizationId !== input.organizationId || setup.actorUserId !== input.actorUserId) {
        throw setupError('setup_not_found');
      }
      // Once authorization begins, external credential work may already be in
      // flight. Refuse revocation instead of recording a revoked setup whose
      // side effect can still complete after this transaction.
      if (!['pending', 'claimed', 'failed'].includes(setup.status)) {
        throw setupError(setup.status === 'expired' ? 'setup_expired' : 'setup_unavailable');
      }
      this.db.run(
        `UPDATE management_setup_operations
         SET status = 'revoked', token_digest = NULL, browser_session_digest = NULL,
             updated_at = ?
         WHERE setup_operation_id = ?
           AND status IN ('pending', 'claimed', 'failed')`,
        input.at,
        input.setupOperationId,
      );
      return this.requireSetup(input.setupOperationId);
    });
  }

  putPrivateChannelSetupIntent(
    input: PutPrivateChannelSetupIntentInput,
  ): PrivateChannelSetupIntent {
    const record = input.record;
    if (!record.setupId || record.setupId.length > 200 ||
        record.origin !== 'private_channel_invitation' || record.status !== 'open' ||
        record.selectedAgentId || record.result || record.claimedAt || record.completedAt ||
        record.expiresAt <= record.createdAt || record.eligibleAgents.length > 100 ||
        new Set(record.eligibleAgents.map(({ agentId }) => agentId)).size !==
          record.eligibleAgents.length) {
      throw new ManagementError('invalid_request', 'The private Channel setup is invalid.');
    }
    this.db.run(
      `INSERT INTO management_private_channel_setups (
        setup_id, record_json, status, organization_id, actor_user_id,
        actor_membership_id, inviter_slack_user_id, workspace_id, channel_id,
        selected_agent_id, expires_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
      record.setupId,
      JSON.stringify(record),
      record.status,
      record.organizationId,
      record.actorUserId,
      record.actorMembershipId,
      record.inviterSlackUserId,
      record.workspaceId,
      record.channelId,
      record.expiresAt,
      record.updatedAt,
    );
    return this.requirePrivateChannelSetupIntent(record.setupId);
  }

  getPrivateChannelSetupIntent(setupId: string): PrivateChannelSetupIntent | undefined {
    const row = this.db.get(
      'SELECT * FROM management_private_channel_setups WHERE setup_id = ?',
      setupId,
    ) as unknown as PrivateChannelSetupRow | undefined;
    return row ? privateChannelSetupFromRow(row) : undefined;
  }

  claimPrivateChannelSetupIntent(
    input: ClaimPrivateChannelSetupIntentInput,
  ): ClaimPrivateChannelSetupIntentResult {
    return this.db.transaction(() => {
      const current = this.requirePrivateChannelSetupIntent(input.setupId);
      assertPrivateChannelSetupBinding(current, input);
      if (!current.eligibleAgents.some(({ agentId }) => agentId === input.agentId)) {
        throw setupError('setup_unavailable');
      }
      if (current.status !== 'open') {
        if (current.selectedAgentId !== input.agentId) throw setupError('setup_unavailable');
        return { intent: current, claimedByThisCall: false };
      }
      if (input.at >= current.expiresAt) throw setupError('setup_expired');
      const next: PrivateChannelSetupIntent = {
        ...current,
        status: 'claimed',
        selectedAgentId: input.agentId,
        claimedAt: input.at,
        updatedAt: input.at,
      };
      const updated = this.db.run(
        `UPDATE management_private_channel_setups
         SET record_json = ?, status = 'claimed', selected_agent_id = ?, updated_at = ?
         WHERE setup_id = ? AND status = 'open'`,
        JSON.stringify(next),
        input.agentId,
        input.at,
        input.setupId,
      );
      if (updated.changes !== 1) throw setupError('setup_unavailable');
      return {
        intent: this.requirePrivateChannelSetupIntent(input.setupId),
        claimedByThisCall: true,
      };
    });
  }

  completePrivateChannelSetupIntent(
    input: CompletePrivateChannelSetupIntentInput,
  ): PrivateChannelSetupIntent {
    return this.db.transaction(() => {
      const current = this.requirePrivateChannelSetupIntent(input.setupId);
      assertPrivateChannelSetupSettlement(current, input);
      if (input.result.agentId !== input.agentId || !input.result.handle ||
          input.result.handle.length > 100) throw setupError('setup_unavailable');
      if (current.status === 'completed') {
        if (current.result?.agentId !== input.result.agentId ||
            current.result.handle !== input.result.handle) throw setupError('setup_unavailable');
        return current;
      }
      if (current.status !== 'claimed' && current.status !== 'recovery_required') {
        throw setupError('setup_unavailable');
      }
      const next: PrivateChannelSetupIntent = {
        ...current,
        status: 'completed',
        result: input.result,
        completedAt: input.at,
        updatedAt: input.at,
      };
      delete next.failureCode;
      this.writePrivateChannelSetupIntent(next, current.status);
      return this.requirePrivateChannelSetupIntent(input.setupId);
    });
  }

  requirePrivateChannelSetupRecovery(
    input: SettlePrivateChannelSetupIntentInput & { failureCode: string },
  ): PrivateChannelSetupIntent {
    return this.db.transaction(() => {
      const current = this.requirePrivateChannelSetupIntent(input.setupId);
      assertPrivateChannelSetupSettlement(current, input);
      if (current.status === 'completed' || current.status === 'recovery_required') return current;
      if (current.status !== 'claimed') throw setupError('setup_unavailable');
      const next: PrivateChannelSetupIntent = {
        ...current,
        status: 'recovery_required',
        failureCode: boundedFailureCode(input.failureCode),
        updatedAt: input.at,
      };
      this.writePrivateChannelSetupIntent(next, 'claimed');
      return this.requirePrivateChannelSetupIntent(input.setupId);
    });
  }

  private writePrivateChannelSetupIntent(
    intent: PrivateChannelSetupIntent,
    expectedStatus: PrivateChannelSetupIntent['status'],
  ): void {
    const updated = this.db.run(
      `UPDATE management_private_channel_setups
       SET record_json = ?, status = ?, selected_agent_id = ?, updated_at = ?
       WHERE setup_id = ? AND status = ?`,
      JSON.stringify(intent),
      intent.status,
      intent.selectedAgentId ?? null,
      intent.updatedAt,
      intent.setupId,
      expectedStatus,
    );
    if (updated.changes !== 1) throw setupError('setup_unavailable');
  }

  getOutboxForOperation(operationId: string): ManagementReceiptOutboxRecord | undefined {
    const row = this.db.get(
      `SELECT * FROM management_receipt_outbox
       WHERE operation_id = ? ORDER BY created_at DESC LIMIT 1`,
      operationId,
    ) as unknown as ManagementOutboxRow | undefined;
    return row ? outboxFromRow(row) : undefined;
  }

  claimDueOutbox(at: number, limit: number, leaseUntil: number): ManagementReceiptOutboxRecord[] {
    const boundedLimit = Math.max(1, Math.min(25, Math.trunc(limit)));
    return this.db.transaction(() => {
      const rows = this.db.all(
        `SELECT * FROM management_receipt_outbox
         WHERE status IN ('pending', 'delivering') AND next_attempt_at <= ?
         ORDER BY next_attempt_at ASC, created_at ASC LIMIT ?`,
        at,
        boundedLimit,
      ) as unknown as ManagementOutboxRow[];
      const claimed: ManagementReceiptOutboxRecord[] = [];
      for (const row of rows) {
        try {
          outboxFromRow(row);
        } catch {
          // A row this release cannot read can never deliver, and must not hold the batch behind it.
          this.db.run(
            `UPDATE management_receipt_outbox
             SET status = 'failed', failure_code = ?, updated_at = ?
             WHERE outbox_id = ? AND status IN ('pending', 'delivering')`,
            UNREADABLE_OUTBOX_RECORD,
            at,
            row.outbox_id,
          );
          const failed = unreadableOutboxFromRow(row, at);
          if (failed) {
            claimed.push(failed);
          } else {
            console.warn('[chickpea:management] receipt unreadable', JSON.stringify({
              outboxId: row.outbox_id,
              failureCode: UNREADABLE_OUTBOX_RECORD,
            }));
            emitManagementMetric('receipt.delivery', { outcome: 'failed', operationCount: 1 });
          }
          continue;
        }
        const updated = this.db.run(
          `UPDATE management_receipt_outbox
           SET status = 'delivering', attempts = attempts + 1,
               next_attempt_at = ?, updated_at = ?
           WHERE outbox_id = ? AND status IN ('pending', 'delivering') AND next_attempt_at <= ?`,
          leaseUntil,
          at,
          row.outbox_id,
          at,
        );
        if (updated.changes === 1) claimed.push(this.requireOutbox(row.outbox_id));
      }
      return claimed;
    });
  }

  settleOutbox(input: {
    outboxId: string;
    outcome: 'delivered' | 'retry' | 'failed';
    at: number;
    nextAttemptAt?: number;
    deliveryRef?: string;
    deliveryPersona?: 'agent' | 'chickpea';
    failureCode?: string;
  }): ManagementReceiptOutboxRecord {
    const current = this.requireOutbox(input.outboxId);
    if (current.status === 'delivered' || current.status === 'failed') return current;
    if (current.status !== 'delivering') throw setupError('setup_unavailable');
    const status = input.outcome === 'retry' ? 'pending' : input.outcome;
    const nextAttemptAt = input.outcome === 'retry'
      ? input.nextAttemptAt ?? input.at
      : current.nextAttemptAt;
    const receipt = input.outcome === 'delivered' && input.deliveryPersona &&
        'kind' in current.receipt && current.receipt.kind === 'agent_created_welcome'
      ? { ...current.receipt, deliveryPersona: input.deliveryPersona }
      : current.receipt;
    this.db.run(
      `UPDATE management_receipt_outbox
       SET status = ?, next_attempt_at = ?, delivery_ref = ?, failure_code = ?,
           receipt_json = ?, updated_at = ?
       WHERE outbox_id = ? AND status = 'delivering'`,
      status,
      nextAttemptAt,
      input.deliveryRef ?? null,
      input.failureCode ? boundedFailureCode(input.failureCode) : null,
      JSON.stringify(receipt),
      input.at,
      input.outboxId,
    );
    return this.requireOutbox(input.outboxId);
  }

  /**
   * An operator closes every receipt not yet delivered, unsent
   * (`operator_cancelled`), as after restoring an installation's objects so
   * none is posted twice. Returns how many. Safe to repeat.
   */
  cancelPendingReceipts(at: number): number {
    return this.db.run(
      `UPDATE management_receipt_outbox
       SET status = 'failed', failure_code = 'operator_cancelled', updated_at = ?
       WHERE status IN ('pending', 'delivering')`,
      at,
    ).changes;
  }

  nextOutboxDueAt(): number | undefined {
    const row = this.db.get(
      `SELECT MIN(next_attempt_at) AS due_at FROM management_receipt_outbox
       WHERE status IN ('pending', 'delivering')`,
    ) as unknown as { due_at: number | null } | undefined;
    return row?.due_at === null || row?.due_at === undefined ? undefined : Number(row.due_at);
  }

  cleanupRetention(at: number, limit = 250): number {
    const cutoff = at - 30 * 24 * 60 * 60_000;
    const boundedLimit = Math.max(1, Math.min(1_000, Math.trunc(limit)));
    return this.db.transaction(() => {
      let deleted = 0;
      const remove = (sql: string, ...params: number[]) => {
        deleted += this.db.run(sql, ...params).changes;
      };
      remove(
        `DELETE FROM management_receipt_outbox WHERE outbox_id IN (
           SELECT outbox_id FROM management_receipt_outbox
           WHERE status IN ('delivered', 'failed') AND updated_at < ?
           ORDER BY updated_at LIMIT ?
         )`,
        cutoff,
        boundedLimit,
      );
      remove(
        `DELETE FROM management_change_set_proposals WHERE proposal_id IN (
           SELECT proposal_id FROM management_change_set_proposals
           WHERE status IN ('completed', 'stale') AND updated_at < ?
           ORDER BY updated_at LIMIT ?
         )`,
        cutoff,
        boundedLimit,
      );
      remove(
        // An unused undo goes too: it can hold what a change replaced, such as forgotten memory.
        `DELETE FROM management_undo WHERE operation_id IN (
           SELECT operation_id FROM management_undo
           WHERE updated_at < ?
           ORDER BY updated_at LIMIT ?
         )`,
        cutoff,
        boundedLimit,
      );
      remove(
        `DELETE FROM management_setup_operations WHERE setup_operation_id IN (
           SELECT setup_operation_id FROM management_setup_operations
           WHERE status IN ('completed', 'revoked', 'expired', 'failed') AND updated_at < ?
           ORDER BY updated_at LIMIT ?
         )`,
        cutoff,
        boundedLimit,
      );
      remove(
        `DELETE FROM management_private_channel_setups WHERE setup_id IN (
           SELECT setup_id FROM management_private_channel_setups
           WHERE (status IN ('completed', 'recovery_required') AND updated_at < ?)
              OR (status IN ('open', 'claimed') AND expires_at < ?)
           ORDER BY updated_at LIMIT ?
         )`,
        cutoff,
        cutoff,
        boundedLimit,
      );
      remove(
        `DELETE FROM management_requests WHERE operation_id IN (
           SELECT operation_id FROM management_requests
           WHERE status IN ('completed', 'failed') AND updated_at < ?
           ORDER BY updated_at LIMIT ?
         )`,
        cutoff,
        boundedLimit,
      );
      deleted += cleanupTestRunRetention(this.db, at, boundedLimit);
      return deleted;
    });
  }

  private installSchema(): void {
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS management_requests (
        operation_id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        actor_user_id TEXT NOT NULL,
        actor_membership_id TEXT NOT NULL,
        origin_key TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        digest TEXT NOT NULL,
        operations_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('reserved', 'applying', 'completed', 'failed')),
        progress_json TEXT NOT NULL,
        result_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (organization_id, actor_user_id, idempotency_key)
      )`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS management_requests_status_idx
       ON management_requests (status, updated_at)`,
    );
    this.db.exec('DROP TABLE IF EXISTS management_proposals');
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS management_change_set_proposals (
        proposal_id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        actor_user_id TEXT NOT NULL,
        actor_membership_id TEXT NOT NULL,
        origin_key TEXT NOT NULL,
        approval_scope_key TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        guide_version TEXT NOT NULL,
        authoring_reason TEXT NOT NULL,
        operations_json TEXT NOT NULL,
        digest TEXT NOT NULL,
        preview_json TEXT NOT NULL,
        target_revisions_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'applying', 'completed', 'stale')),
        result_json TEXT,
        expires_at INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    );
    this.ensureChangeSetProposalColumns();
    this.reactivateExpiredProposals();
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS management_change_set_proposals_state_idx
       ON management_change_set_proposals (organization_id, actor_user_id, status, expires_at)`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS management_change_set_proposals_approval_idx
       ON management_change_set_proposals (
         organization_id, actor_user_id, actor_membership_id, approval_scope_key, status, created_at
       )`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS management_change_set_proposals_retention_idx
       ON management_change_set_proposals (status, updated_at)`,
    );
    this.db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS management_change_set_proposals_idempotency_idx
       ON management_change_set_proposals (
         organization_id, actor_user_id, actor_membership_id, origin_key, idempotency_key
       ) WHERE idempotency_key IS NOT NULL`,
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS management_undo (
        operation_id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        actor_user_id TEXT NOT NULL,
        inverse_json TEXT NOT NULL,
        resulting_revisions_json TEXT NOT NULL,
        agent_configuration_digest TEXT,
        status TEXT NOT NULL CHECK (status IN ('available', 'consumed')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    );
    for (const name of ['agent_configuration_digest', 'actor_membership_id', 'app_key', 'consumed_by']) {
      addColumnIfMissing(this.db, 'management_undo', name, 'TEXT');
    }
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS management_undo_retention_idx
       ON management_undo (status, updated_at)`,
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS management_setup_operations (
        setup_operation_id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        actor_user_id TEXT NOT NULL,
        actor_membership_id TEXT NOT NULL,
        origin_json TEXT NOT NULL,
        action TEXT NOT NULL,
        target_json TEXT NOT NULL,
        scopes_json TEXT NOT NULL,
        completed_by_user_id TEXT,
        completed_by_membership_id TEXT,
        connection_account_id TEXT,
        token_digest TEXT,
        browser_session_digest TEXT,
        status TEXT NOT NULL,
        failure_code TEXT,
        receipt_json TEXT,
        supersedes_setup_operation_id TEXT,
        expires_at INTEGER NOT NULL,
        claimed_at INTEGER,
        completed_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    );
    this.ensureSetupColumns();
    this.removeStoredRequesterText();
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS management_setup_state_idx
       ON management_setup_operations (status, expires_at)`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS management_setup_retention_idx
       ON management_setup_operations (status, updated_at)`,
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS management_private_channel_setups (
        setup_id TEXT PRIMARY KEY,
        record_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('open', 'claimed', 'completed', 'recovery_required')),
        organization_id TEXT NOT NULL,
        actor_user_id TEXT NOT NULL,
        actor_membership_id TEXT NOT NULL,
        inviter_slack_user_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        selected_agent_id TEXT,
        expires_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS management_private_channel_setups_retention_idx
       ON management_private_channel_setups (status, expires_at, updated_at)`,
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS management_receipt_outbox (
        outbox_id TEXT PRIMARY KEY,
        operation_id TEXT NOT NULL,
        destination_json TEXT NOT NULL,
        receipt_json TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL,
        delivery_ref TEXT,
        failure_code TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
    );
    this.ensureOutboxColumns();
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS management_receipt_outbox_due_idx
       ON management_receipt_outbox (status, next_attempt_at)`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS management_receipt_outbox_retention_idx
       ON management_receipt_outbox (status, updated_at)`,
    );
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS management_receipt_outbox_operation_idx
       ON management_receipt_outbox (operation_id, created_at)`,
    );
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS management_introduction_claims (
        organization_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        slack_user_id TEXT NOT NULL,
        trigger TEXT NOT NULL,
        outbox_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (organization_id, user_id)
      )`,
    );
    installTestRunSchema(this.db);
  }

  private ensureSetupColumns(): void {
    const additions: Array<[string, string]> = [
      ['actor_membership_id', "TEXT NOT NULL DEFAULT ''"],
      ['origin_json', "TEXT NOT NULL DEFAULT '{\"kind\":\"mcp\",\"clientId\":\"legacy\"}'"],
      ['browser_session_digest', 'TEXT'],
      ['completed_by_user_id', 'TEXT'],
      ['completed_by_membership_id', 'TEXT'],
      ['connection_account_id', 'TEXT'],
      ['failure_code', 'TEXT'],
      ['receipt_json', 'TEXT'],
      ['supersedes_setup_operation_id', 'TEXT'],
      ['claimed_at', 'INTEGER'],
      ['completed_at', 'INTEGER'],
    ];
    for (const [name, definition] of additions) {
      addColumnIfMissing(this.db, 'management_setup_operations', name, definition);
    }
  }

  /**
   * Releases before v0.1.38 stored the requester's Slack message in a setup
   * origin, and it can hold a pasted key. A malformed row is left alone so it
   * cannot fail the whole install.
   */
  private removeStoredRequesterText(): void {
    this.db.run(
      `-- contract: v0.1.38 stopped writing a requester message into a setup origin; remove it from older rows
       UPDATE management_setup_operations
       SET origin_json = json_remove(origin_json, '$.requestText', '$.requestTextSource')
       WHERE origin_json LIKE '%"requestText%' AND json_valid(origin_json)`,
    );
  }

  private ensureChangeSetProposalColumns(): void {
    const additions: Array<[string, string]> = [
      ['idempotency_key', 'TEXT'],
      ['guide_version', 'TEXT'],
      ['authoring_reason', 'TEXT'],
      ['approval_scope_key', "TEXT NOT NULL DEFAULT ''"],
      ['request_operation_id', 'TEXT'],
      ['proposed_message_ts', 'TEXT'],
      // Legacy expires_at values predate the retired expiry, so a 5.0 lifetime has its own column.
      ['confirmation_expires_at', 'INTEGER'],
    ];
    for (const [name, definition] of additions) {
      addColumnIfMissing(this.db, 'management_change_set_proposals', name, definition);
    }
    const legacyRows = this.db.all(
      `SELECT proposal_id, origin_key FROM management_change_set_proposals
       WHERE approval_scope_key = ''`,
    ) as Array<{ proposal_id: string; origin_key: string }>;
    for (const row of legacyRows) {
      this.db.run(
        'UPDATE management_change_set_proposals SET approval_scope_key = ? WHERE proposal_id = ?',
        approvalScopeKeyFromOriginKey(row.origin_key),
        row.proposal_id,
      );
    }
  }

  private ensureOutboxColumns(): void {
    addColumnIfMissing(this.db, 'management_receipt_outbox', 'delivery_ref', 'TEXT');
    addColumnIfMissing(this.db, 'management_receipt_outbox', 'failure_code', 'TEXT');
  }

  private reactivateExpiredProposals(): void {
    // Proposal lifetime is governed only by binding, revision, policy and
    // single-use state checks.
    this.db.run(
      "UPDATE management_change_set_proposals SET status = 'pending' WHERE status = 'expired'",
    );
  }

  private requireRequest(operationId: string): ManagementRequestRecord {
    const request = this.getRequest(operationId);
    if (!request) throw this.missingOperation(operationId);
    return request;
  }

  private requireChangeSetProposal(proposalId: string): ManagementChangeSetProposalRecord {
    const proposal = this.getChangeSetProposal(proposalId);
    if (!proposal) {
      throw new ManagementError('proposal_not_found', 'The confirmation was not found.');
    }
    return proposal;
  }

  private requireUndo(operationId: string): ManagementUndoRecord {
    const undo = this.getUndo(operationId);
    if (!undo) throw new ManagementError('undo_unavailable', 'No undo action is available.');
    return undo;
  }

  private requireSetup(setupOperationId: string, at?: number): ManagementSetupRecord {
    const setup = this.getSetup(setupOperationId, at);
    if (!setup) throw setupError('setup_not_found');
    return setup;
  }

  private requirePrivateChannelSetupIntent(setupId: string): PrivateChannelSetupIntent {
    const intent = this.getPrivateChannelSetupIntent(setupId);
    if (!intent) throw setupError('setup_not_found');
    return intent;
  }

  private requireBrowserSetup(
    setupOperationId: string,
    browserSessionDigest: string,
    at: number,
  ): ManagementSetupRecord {
    const setup = this.requireSetup(setupOperationId, at);
    if (setup.status === 'expired') throw setupError('setup_expired');
    if (!setup.browserSessionDigest ||
        !constantTimeEquals(setup.browserSessionDigest, browserSessionDigest)) {
      throw setupError('setup_session_mismatch');
    }
    return setup;
  }

  private requireOutbox(outboxId: string): ManagementReceiptOutboxRecord {
    const row = this.db.get(
      'SELECT * FROM management_receipt_outbox WHERE outbox_id = ?',
      outboxId,
    ) as unknown as ManagementOutboxRow | undefined;
    if (!row) throw this.missingOperation(outboxId);
    return outboxFromRow(row);
  }

  private missingOperation(_operationId: string): ManagementError {
    return new ManagementError('operation_not_found', 'The management operation was not found.');
  }
}

export interface SqliteManagementStore extends ManagementStore {
  close(): void;
}

export class SqliteManagementStore {
  constructor(path: string = resolveStateDbPath()) {
    const db = openStateDb(path);
    const _conforms: ManagementStore = promisify(new ManagementStoreLogic(db), {
      close: () => db.close(),
    });
    return _conforms as unknown as SqliteManagementStore;
  }
}

function emptyProgress(): ManagementRequestProgress {
  return { nextIndex: 0, outcomes: [] };
}

function requestFromRow(row: ManagementRequestRow): ManagementRequestRecord {
  return {
    operationId: row.operation_id,
    organizationId: row.organization_id,
    actorUserId: row.actor_user_id,
    actorMembershipId: row.actor_membership_id,
    originKey: row.origin_key,
    idempotencyKey: row.idempotency_key,
    digest: row.digest,
    operations: JSON.parse(row.operations_json) as ManagementRequestRecord['operations'],
    status: row.status,
    progress: JSON.parse(row.progress_json) as ManagementRequestProgress,
    ...(row.result_json
      ? { result: JSON.parse(row.result_json) as ManagementApplyResult }
      : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function changeSetProposalFromRow(
  row: ManagementChangeSetProposalRow,
): ManagementChangeSetProposalRecord {
  return {
    proposalId: row.proposal_id,
    organizationId: row.organization_id,
    actorUserId: row.actor_user_id,
    actorMembershipId: row.actor_membership_id,
    originKey: row.origin_key,
    approvalScopeKey: row.approval_scope_key || approvalScopeKeyFromOriginKey(row.origin_key),
    idempotencyKey: row.idempotency_key ?? `legacy:${row.proposal_id}`,
    guideVersion: row.guide_version ?? 'unknown',
    authoringReason: row.authoring_reason ?? 'agent_edit',
    operations: JSON.parse(row.operations_json) as ManagementChangeSetProposalRecord['operations'],
    digest: row.digest,
    preview: JSON.parse(row.preview_json) as ManagementChangeSetProposalRecord['preview'],
    targetRevisions: JSON.parse(row.target_revisions_json) as Record<string, number>,
    status: row.status,
    ...(row.result_json
      ? { result: JSON.parse(row.result_json) as ManagementApplyResult }
      : {}),
    ...(row.request_operation_id ? { requestOperationId: row.request_operation_id } : {}),
    ...(row.proposed_message_ts ? { proposedMessageTs: row.proposed_message_ts } : {}),
    ...(row.confirmation_expires_at ? { expiresAt: Number(row.confirmation_expires_at) } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

/**
 * The host's approval stamp and the requester's message and attachments hold
 * for one turn, so no stored record keeps them: the message can hold a key
 * the person pasted.
 */
function storedOrigin(origin: ManagementOrigin): StoredManagementOrigin {
  if (origin.kind !== 'slack') return origin;
  const {
    approvedProposalId: _approval,
    requestText: _message,
    requestTextSource: _messageSource,
    attachmentFileIds: _files,
    ...stored
  } = origin;
  return stored;
}

function assertProposalClaimBinding(
  proposal: Pick<
    ManagementChangeSetProposalRecord,
    'organizationId' | 'actorUserId' | 'actorMembershipId' | 'approvalScopeKey'
  >,
  input: ClaimManagementProposalInput,
): void {
  if (proposal.organizationId !== input.organizationId ||
      proposal.actorUserId !== input.actorUserId ||
      proposal.actorMembershipId !== input.actorMembershipId ||
      proposal.approvalScopeKey !== (input.approvalScopeKey ?? input.originKey)) {
    throw new ManagementError(
      'proposal_binding_mismatch',
      'The confirmation does not match its initiating user and origin.',
    );
  }
}

function approvalScopeKeyFromOriginKey(originKey: string): string {
  const agentOffset = originKey.lastIndexOf(':agent:');
  const origin = agentOffset >= 0 ? originKey.slice(0, agentOffset) : originKey;
  const agent = agentOffset >= 0 ? originKey.slice(agentOffset) : '';
  if (!origin.startsWith('slack:')) return originKey;
  const parts = origin.split(':');
  const conversationKind = parts.at(-1);
  if ((conversationKind === 'im' || conversationKind === 'mpim') && parts.length >= 5) {
    const scope = conversationKind === 'im' ? 'dm' : 'mpim';
    return `slack:${parts[1]}:${parts[2]}:${scope}${agent}`;
  }
  return `${origin}${agent}`;
}

function undoFromRow(row: ManagementUndoRow): ManagementUndoRecord {
  return {
    operationId: row.operation_id,
    organizationId: row.organization_id,
    actorUserId: row.actor_user_id,
    inverse: JSON.parse(row.inverse_json) as ManagementUndoRecord['inverse'],
    resultingRevisions: JSON.parse(row.resulting_revisions_json) as Record<string, number>,
    ...(row.agent_configuration_digest ? { agentConfigurationDigest: row.agent_configuration_digest } : {}),
    ...(row.actor_membership_id ? { actorMembershipId: row.actor_membership_id } : {}),
    ...(row.app_key ? { appKey: row.app_key } : {}),
    status: row.status,
    ...(row.consumed_by ? { consumedBy: row.consumed_by } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function setupFromRow(row: ManagementSetupRow): ManagementSetupRecord {
  return {
    setupOperationId: row.setup_operation_id,
    organizationId: row.organization_id,
    actorUserId: row.actor_user_id,
    actorMembershipId: row.actor_membership_id,
    origin: JSON.parse(row.origin_json) as ManagementSetupRecord['origin'],
    action: row.action,
    target: JSON.parse(row.target_json) as ManagementSetupRecord['target'],
    scopes: JSON.parse(row.scopes_json) as string[],
    ...(row.completed_by_user_id ? { completedByUserId: row.completed_by_user_id } : {}),
    ...(row.completed_by_membership_id
      ? { completedByMembershipId: row.completed_by_membership_id }
      : {}),
    ...(row.connection_account_id ? { connectionAccountId: row.connection_account_id } : {}),
    ...(row.token_digest ? { tokenDigest: row.token_digest } : {}),
    ...(row.browser_session_digest ? { browserSessionDigest: row.browser_session_digest } : {}),
    status: row.status,
    ...(row.failure_code ? { failureCode: row.failure_code } : {}),
    ...(row.receipt_json
      ? { receipt: JSON.parse(row.receipt_json) as NonNullable<ManagementSetupRecord['receipt']> }
      : {}),
    ...(row.supersedes_setup_operation_id
      ? { supersedesSetupOperationId: row.supersedes_setup_operation_id }
      : {}),
    expiresAt: Number(row.expires_at),
    ...(row.claimed_at === null ? {} : { claimedAt: Number(row.claimed_at) }),
    ...(row.completed_at === null ? {} : { completedAt: Number(row.completed_at) }),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function privateChannelSetupFromRow(row: PrivateChannelSetupRow): PrivateChannelSetupIntent {
  const record = JSON.parse(row.record_json) as PrivateChannelSetupIntent;
  return {
    ...record,
    status: row.status,
    ...(row.selected_agent_id ? { selectedAgentId: row.selected_agent_id } : {}),
    expiresAt: Number(row.expires_at),
    updatedAt: Number(row.updated_at),
  };
}

function assertPrivateChannelSetupBinding(
  intent: PrivateChannelSetupIntent,
  input: ClaimPrivateChannelSetupIntentInput,
): void {
  if (intent.organizationId !== input.organizationId ||
      intent.actorUserId !== input.actorUserId ||
      intent.actorMembershipId !== input.actorMembershipId ||
      intent.inviterSlackUserId !== input.inviterSlackUserId ||
      intent.workspaceId !== input.workspaceId ||
      intent.channelId !== input.channelId) {
    throw setupError('setup_not_found');
  }
}

function assertPrivateChannelSetupSettlement(
  intent: PrivateChannelSetupIntent,
  input: SettlePrivateChannelSetupIntentInput,
): void {
  if (intent.organizationId !== input.organizationId ||
      intent.actorUserId !== input.actorUserId ||
      intent.actorMembershipId !== input.actorMembershipId ||
      intent.inviterSlackUserId !== input.inviterSlackUserId ||
      intent.selectedAgentId !== input.agentId) {
    throw setupError('setup_not_found');
  }
}

/**
 * A wake runs as a turn in its receipt's thread, and a web conversation is a
 * DM: a wake there under any other Slack kind is refused, never repaired.
 */
function outboxDestination(
  destination: ManagementReceiptOutboxRecord['destination'],
): ManagementReceiptOutboxRecord['destination'] {
  if (
    destination.kind === 'thread' && destination.wake &&
    !webConversationIsDmShaped(destination.channelId, destination.wake.conversationKind ?? 'channel')
  ) throw new Error('A web conversation wake is not a DM.');
  return destination;
}

const UNREADABLE_OUTBOX_RECORD = 'unreadable_record';

/**
 * A row `outboxFromRow` refused, settled as failed, when its JSON still
 * parses: the drain gives up on it as on any receipt, which settles what
 * waited on it. Undefined when the row cannot be handed back at all.
 */
function unreadableOutboxFromRow(row: ManagementOutboxRow, at: number): ManagementReceiptOutboxRecord | undefined {
  try {
    const record = outboxFromParsedRow(row, (destination) => destination);
    if (![record.destination, record.receipt].every((value) => value && typeof value === 'object')) return undefined;
    return { ...record, status: 'failed', failureCode: UNREADABLE_OUTBOX_RECORD, updatedAt: at };
  } catch {
    return undefined;
  }
}

function outboxFromRow(row: ManagementOutboxRow): ManagementReceiptOutboxRecord {
  return outboxFromParsedRow(row, outboxDestination);
}

function outboxFromParsedRow(
  row: ManagementOutboxRow,
  destination: typeof outboxDestination,
): ManagementReceiptOutboxRecord {
  return {
    outboxId: row.outbox_id,
    operationId: row.operation_id,
    destination: destination(JSON.parse(row.destination_json) as ManagementReceiptOutboxRecord['destination']),
    receipt: JSON.parse(row.receipt_json) as ManagementReceiptOutboxRecord['receipt'],
    status: row.status,
    attempts: Number(row.attempts),
    nextAttemptAt: Number(row.next_attempt_at),
    ...(row.delivery_ref ? { deliveryRef: row.delivery_ref } : {}),
    ...(row.failure_code ? { failureCode: row.failure_code } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function introductionClaimFromRow(row: ManagementIntroductionClaimRow): ManagementIntroductionClaim {
  return {
    organizationId: row.organization_id,
    userId: row.user_id,
    workspaceId: row.workspace_id,
    slackUserId: row.slack_user_id,
    trigger: row.trigger,
    outboxId: row.outbox_id,
    createdAt: Number(row.created_at),
  };
}

function boundedFailureCode(value: string): string {
  return /^[a-z0-9_:-]{1,80}$/.test(value) ? value : 'validation_failed';
}

function setupError(
  code: 'setup_not_found' | 'setup_unavailable' | 'setup_expired' | 'setup_session_mismatch',
): ManagementError {
  const message = code === 'setup_expired'
    ? 'This setup link has expired.'
    : code === 'setup_session_mismatch'
      ? 'This browser cannot continue the setup.'
      : code === 'setup_not_found'
        ? 'The setup operation was not found.'
        : 'This setup link is no longer available.';
  return new ManagementError(code, message);
}
