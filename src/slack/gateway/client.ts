import { errorFacts } from '../../observability/error-facts.ts';
import { GATEWAY_HTTP_SETTING, deliveryEndpoint, parseHttpDeliveryState, sealDeliveryKey, type HttpDeliveryState, type DeliveryOwner } from './http-delivery.ts';
import type { ConfigStore } from '../../config/store.ts';
import type { SettingsStore } from '../../config/settings-store.ts';
import type { IdentityStore } from '../../identity/types.ts';
import type { ProductTelemetryCapture } from '../../telemetry/client.ts';
import { readBoundedBytes } from '../../http/bounded-body.ts';
import { primeStoredSlackPublicUrl, SLACK_SETTING_KEYS } from '../credentials.ts';
import type { CredentialKeyring } from '../secret-envelope.ts';
import { SlackTransportError } from '../transport/types.ts';
import { webConversationRefusal } from '../web-conversation-id.ts';
import {
  GatewayDeploymentIdentityUnavailableError,
  GATEWAY_DEPLOYMENT_IDENTITY_SETTING,
  loadOrCreateGatewayDeploymentIdentity,
  signGatewayRequest,
  type GatewayDeploymentIdentity,
} from './identity.ts';
import {
  CHICKPEA_GATEWAY_PROTOCOL_VERSION,
  DEFAULT_ATTACHMENT_ACCEPT,
  MAX_GATEWAY_FRAME_BYTES,
  MAX_GATEWAY_ARTIFACT_BYTES,
  gatewayOperationAllowed,
  parseGatewayClaimCreateResponse,
  parseGatewayClaimStatusResponse,
  parseGatewayAvatarPublishResponse,
  parseGatewayFrameText,
  parseGatewayOperationResponse,
  type GatewayClaimCreateRequest,
  type GatewayClaimCreateResponse,
  type GatewayClaimStatusResponse,
  type GatewayClientFrame,
  type GatewayAttachmentReadRequest,
  type GatewayAttachmentRepresentation,
  gatewayAdmissionOutcome,
  type GatewayAdmissionResult,
  type GatewayInboundDelivery,
  type GatewayOperationRequest,
  type GatewayServerFrame,
  type GatewaySessionHello,
  type GatewaySessionCapability,
  type GatewaySlackOperation,
  type GatewayWorkspaceBinding,
} from './protocol.ts';
import {
  gatewaySessionFailure,
  gatewaySessionRotationAt,
  type GatewaySessionCheckpoint,
} from './session.ts';
import { parseGatewayInstallationAuthority, type GatewayInstallationAuthority } from './installation-authority.ts';
import type { GatewayAdmissionContext } from './inbound-admission.ts';

import { GATEWAY_CLAIM_SETTING, GATEWAY_BINDING_SETTING, GATEWAY_SESSION_SETTING } from './settings.ts';
export { GATEWAY_CLAIM_SETTING, GATEWAY_BINDING_SETTING, GATEWAY_SESSION_SETTING } from './settings.ts';
const GATEWAY_REQUEST_TIMEOUT_MS = 15_000;
const GATEWAY_IDENTITY_RECOVERY_CONTENTION_LIMIT = 3;
const MAX_GATEWAY_ATTACHMENT_BYTES = 8 * 1_024 * 1_024;
const GATEWAY_ATTACHMENT_OPERATION = 'slack.attachment.read';

export interface GatewayClaimState {
  claimId: string;
  expiresAt: number;
  authorizationUrl: string;
  setupId?: string;
  setupRevision?: number;
}

export type GatewayClaimResolution = GatewayClaimStatusResponse
  | { state: 'unknown' | 'none' };

export interface GatewayClientDependencies {
  deliveryOwner?: DeliveryOwner;
  settings: SettingsStore;
  config: ConfigStore;
  identity?: IdentityStore;
  keyring: CredentialKeyring;
  gatewayBaseUrl: string;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  productTelemetry?: ProductTelemetryCapture;
}

export interface GatewayOperationClient {
  readonly workspaceId: string;
  call(
    operation: GatewaySlackOperation,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
}

export interface GatewayAttachmentRead {
  fileId: string;
  filename: string;
  representation: GatewayAttachmentRepresentation;
  contentType: string;
  bytes: Uint8Array;
}

export interface GatewayAttachmentClient {
  /** Without `accept`, a read returns one of DEFAULT_ATTACHMENT_ACCEPT. */
  readAttachment(
    fileId: string,
    maxBytes: number,
    signal?: AbortSignal,
    accept?: readonly GatewayAttachmentRepresentation[],
  ): Promise<GatewayAttachmentRead>;
}

/** HTTPS control plane plus credential-free Slack operation proxy. */
export class GatewayDeploymentClient implements GatewayOperationClient {
  private readonly fetch: typeof globalThis.fetch;
  private readonly now: () => number;
  private identityPromise: Promise<GatewayDeploymentIdentity> | undefined;
  private binding: GatewayWorkspaceBinding | undefined;

  constructor(private readonly dependencies: GatewayClientDependencies) {
    this.fetch = dependencies.fetch ?? globalThis.fetch.bind(globalThis);
    this.now = dependencies.now ?? Date.now;
    this.requireBaseUrl();
  }

  get workspaceId(): string {
    if (!this.binding) throw new Error('Gateway workspace binding is unavailable.');
    return this.binding.workspaceId;
  }

  async loadBinding(): Promise<GatewayWorkspaceBinding | undefined> {
    if (this.binding) return this.binding;
    const raw = await this.dependencies.settings.getSetting(GATEWAY_BINDING_SETTING);
    if (!raw) return undefined;
    this.binding = parseStoredBinding(raw);
    return this.binding;
  }

  private deliveryOwnerFields(): {owner?: DeliveryOwner} {
    return this.dependencies.deliveryOwner ? {owner:this.dependencies.deliveryOwner} : {};
  }

  private assertDeliveryOwner(remote: Record<string, any>): void {
    const owner = this.dependencies.deliveryOwner;
    if (owner && (remote.owner?.issuedAt !== owner.issuedAt || remote.owner?.versionId !== owner.versionId)) {
      throw new Error('Gateway delivery belongs to a different Worker version.');
    }
    if (!owner && remote.owner) throw new Error('Gateway delivery requires an immutable Worker owner.');
  }

  /** Claim the gateway fence before readiness, including an already-active route.
   * Persist the same fence locally so stale continuations cannot leave rollback
   * intent for a newer Worker to pick up after its gateway command was rejected.
   */
  async claimHttpDeliveryOwner(): Promise<boolean> {
    const owner = this.dependencies.deliveryOwner;
    if (!owner) return true;
    const binding = await this.requiredBinding();
    const raw = await this.dependencies.settings.getSetting(GATEWAY_HTTP_SETTING);
    const state = parseHttpDeliveryState(raw);
    let remote: Record<string, any>;
    try {
      remote = await this.signedJson('/v1/delivery/claim','delivery.claim', {
        bindingId:binding.bindingId,workspaceId:binding.workspaceId,operationId:`owner:${owner.versionId}`,...this.deliveryOwnerFields(),
      }) as Record<string, any>;
    } catch (error) {
      if (!state && error instanceof SlackTransportError && error.code === 'not_found') return false;
      throw error;
    }
    this.assertDeliveryOwner(remote);
    if (remote.protocolVersion !== 1 || remote.bindingId !== binding.bindingId || remote.workspaceId !== binding.workspaceId ||
        remote.appId !== binding.appId || remote.deploymentId !== binding.deploymentId ||
        !Number.isSafeInteger(remote.revision) || remote.revision < 0 || !['socket','http'].includes(remote.mode)) throw new Error('Invalid gateway owner claim.');
    const matching = state?.bindingId === binding.bindingId && state.deploymentId === binding.deploymentId && state.installedAt === binding.installedAt;
    if (matching && state.owner?.issuedAt === owner.issuedAt && state.owner.versionId === owner.versionId) return true;
    const active = matching ? [state.active,state.pending].find(key=>key?.keyId === remote.active?.keyId) : undefined;
    const next: HttpDeliveryState = {version:1,bindingId:binding.bindingId,deploymentId:binding.deploymentId,installedAt:binding.installedAt,
      mode:remote.mode,revision:remote.revision,owner,...(active && remote.mode === 'http' ? {active} : {}),
      ...(matching && state.rollback && (remote.mode !== 'socket' || remote.revision === 0)
        ? {rollback:{operationId:`rollback:${binding.bindingId}:${remote.revision}:${owner.versionId}`,expectedRevision:remote.revision}} : {})};
    if (!await this.dependencies.settings.applySettingsPatch({expected:{key:GATEWAY_HTTP_SETTING,value:raw ?? null},
      set:[{key:GATEWAY_HTTP_SETTING,value:JSON.stringify(next)}]})) throw new Error('Gateway delivery owner changed concurrently.');
    return true;
  }

  /** Recoverable prepare -> persist receiver key -> prove endpoint -> activate.
   * A lost response is reconciled by operation ID, never by switching transport.
   */
  async ensureHttpDelivery(publicOrigin: string, options: {rotate?: boolean; authorizeResume?: () => Promise<boolean>} = {}): Promise<boolean> {
    let endpointUrl: string;
    try { endpointUrl = deliveryEndpoint(publicOrigin); } catch { return false; }
    const binding = await this.requiredBinding();
    if (!await this.claimHttpDeliveryOwner()) return false;
    let raw = await this.dependencies.settings.getSetting(GATEWAY_HTTP_SETTING);
    let state = parseHttpDeliveryState(raw);
    if (state?.bindingId !== binding.bindingId || state.deploymentId !== binding.deploymentId || state.installedAt !== binding.installedAt) state = undefined;
    // Read the route before checking intent: a concurrent rollback then either
    // revokes this authority or invalidates the route's existing CAS fence.
    const resumeRollback = options.authorizeResume ? await options.authorizeResume() : false;
    if (options.authorizeResume && !resumeRollback) return false;
    if (state?.rollback) { await this.rollbackHttpDelivery(); return false; }
    if (state?.mode === 'http' && state.active?.endpointUrl === endpointUrl && !state.registration && !options.rotate) return true;
    // An explicit rollback stays rolled back; maintenance cannot undo it.
    if (state?.mode === 'socket' && state.revision > 0 && !state.registration && !resumeRollback) return false;
    const save = async (next: HttpDeliveryState) => {
      next = {...next,...this.deliveryOwnerFields()};
      const value = JSON.stringify(next);
      if (!await this.dependencies.settings.applySettingsPatch({expected:{key:GATEWAY_HTTP_SETTING,value:raw ?? null},set:[{key:GATEWAY_HTTP_SETTING,value}]})) {
        throw new Error('Gateway delivery registration changed concurrently.');
      }
      raw = value; state = next;
    };
    const command = async (action: string, fields: Record<string, unknown>) => {
      const value = await this.signedJson(`/v1/delivery/${action}`, `delivery.${action}`, {
        bindingId:binding.bindingId,workspaceId:binding.workspaceId,...fields,...this.deliveryOwnerFields(),
      }) as Record<string, any>;
      if (value.protocolVersion !== 1 || value.bindingId !== binding.bindingId || value.workspaceId !== binding.workspaceId ||
          value.appId !== binding.appId || value.deploymentId !== binding.deploymentId ||
          !Number.isSafeInteger(value.revision) || value.revision < 0 || !['http','socket'].includes(value.mode)) throw new Error('Invalid gateway delivery response.');
      this.assertDeliveryOwner(value);
      return value;
    };
    let operationId = state?.registration?.operationId ?? state?.active?.operationId ?? requestId('delivery');
    let remote: Record<string, any>;
    try { remote = await command('status',{operationId}); }
    catch (error) {
      // Older gateways have no HTTP capability. Preserve their current socket;
      // other failures stay visible and retryable through ordinary maintenance.
      if (error instanceof SlackTransportError && error.code === 'not_found' && !state) return false;
      throw error;
    }
    if (remote.mode === 'http' && remote.active?.endpointUrl === endpointUrl &&
        (state?.registration ? remote.active.operationId === state.registration.operationId : !options.rotate)) {
      operationId = remote.active.operationId;
      if (!remote.active.secret) remote = await command('status',{operationId});
      if (remote.active.routeRevision !== remote.revision) throw new Error('Gateway active revision mismatch.');
      const active = await sealDeliveryKey(binding,this.dependencies.keyring,remote.active);
      await save({version:1,bindingId:binding.bindingId,deploymentId:binding.deploymentId,installedAt:binding.installedAt,mode:'http',revision:remote.revision,active});
      return true;
    }
    if (state?.registration && !remote.candidate && remote.revision === state.registration.expectedRevision) {
      await save({version:1,bindingId:binding.bindingId,deploymentId:binding.deploymentId,installedAt:binding.installedAt,mode:state.mode,revision:state.revision,...(state.active ? {active:state.active} : {})});
    }
    if (!state?.registration) {
      operationId = remote.candidate?.endpointUrl === endpointUrl ? remote.candidate.operationId : requestId('delivery');
      await save({version:1,bindingId:binding.bindingId,deploymentId:binding.deploymentId,installedAt:binding.installedAt,mode:state?.mode ?? 'socket',revision:remote.revision,
        ...(state?.active ? {active:state.active} : {}),registration:{operationId,expectedRevision:remote.revision,endpointUrl}});
    }
    const registration = state!.registration!;
    if (registration.endpointUrl !== endpointUrl) throw new Error('Gateway delivery endpoint changed during registration.');
    remote = await command('prepare',registration);
    // prepare is idempotent even after activation with a lost response.
    const candidate = remote.candidate?.operationId === registration.operationId ? remote.candidate : remote.active;
    if (!candidate || candidate.operationId !== registration.operationId || candidate.endpointUrl !== endpointUrl || candidate.routeRevision !== registration.expectedRevision + 1) {
      throw new Error('Gateway delivery candidate mismatch.');
    }
    const pending = state!.pending?.keyId === candidate.keyId ? state!.pending! : await sealDeliveryKey(binding,this.dependencies.keyring,candidate);
    await save({...state!,pending});
    remote = await command('activate',{operationId:registration.operationId,expectedRevision:registration.expectedRevision});
    if (remote.mode !== 'http' || remote.active?.keyId !== pending.keyId || remote.revision !== pending.routeRevision) throw new Error('Gateway activation mismatch.');
    await save({version:1,bindingId:binding.bindingId,deploymentId:binding.deploymentId,installedAt:binding.installedAt,mode:'http',revision:remote.revision,active:pending});
    return true;
  }

  async rollbackHttpDelivery(expectedBinding?: string): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try { return await this.rollbackHttpDeliveryAttempt(expectedBinding); }
      catch (error) {
        if (attempt !== 0 || !(error instanceof SlackTransportError) || error.code !== 'delivery_revision_conflict') throw error;
      }
    }
  }

  private async rollbackHttpDeliveryAttempt(expectedBinding?: string): Promise<void> {
    const binding = await this.requiredBinding();
    if (expectedBinding !== undefined) {
      const expected = parseStoredBinding(expectedBinding);
      if (expected.bindingId !== binding.bindingId || expected.deploymentId !== binding.deploymentId ||
          expected.installedAt !== binding.installedAt ||
          await this.dependencies.settings.getSetting(GATEWAY_BINDING_SETTING) !== expectedBinding) {
        throw new Error('Gateway installation changed before rollback.');
      }
    }
    let raw = await this.dependencies.settings.getSetting(GATEWAY_HTTP_SETTING);
    let state = parseHttpDeliveryState(raw);
    if (raw && !state) throw new Error('Gateway delivery state unavailable.');
    if (state && (state.bindingId !== binding.bindingId || state.deploymentId !== binding.deploymentId || state.installedAt !== binding.installedAt)) {
      throw new Error('Gateway delivery state unavailable.');
    }
    if (state?.owner) this.assertDeliveryOwner(state as unknown as Record<string, any>);
    const hadState = Boolean(state);
    state ??= {version:1,bindingId:binding.bindingId,deploymentId:binding.deploymentId,installedAt:binding.installedAt,mode:'socket',revision:0};
    let operationId = state.rollback?.operationId ?? `rollback:${binding.bindingId}:${state.revision}`;
    let expectedRevision = state.rollback?.expectedRevision ?? state.revision;
    {
      let observed: Record<string, unknown>;
      try { observed = await this.signedJson('/v1/delivery/status','delivery.status',{
        bindingId:binding.bindingId,workspaceId:binding.workspaceId,
        operationId:state.registration?.operationId ?? state.active?.operationId ?? operationId,...this.deliveryOwnerFields(),
      }) as Record<string, unknown>; } catch (error) {
        if (!hadState && error instanceof SlackTransportError && error.code === 'not_found') return;
        throw error;
      }
      this.assertDeliveryOwner(observed);
      if (observed.protocolVersion !== 1 || observed.appId !== binding.appId || observed.bindingId !== binding.bindingId || observed.workspaceId !== binding.workspaceId || observed.deploymentId !== binding.deploymentId ||
          !Number.isSafeInteger(observed.revision) || Number(observed.revision) < state.revision) throw new Error('Gateway rollback authority mismatch.');
      if (state.rollback && observed.mode === 'socket' && Number(observed.revision) > 0) {
        if (!await this.dependencies.settings.applySettingsPatch({expected:{key:GATEWAY_HTTP_SETTING,value:raw ?? null},
          set:[{key:GATEWAY_HTTP_SETTING,value:JSON.stringify({version:1,bindingId:binding.bindingId,deploymentId:binding.deploymentId,installedAt:binding.installedAt,
            mode:'socket',revision:observed.revision,...this.deliveryOwnerFields()})}]})) throw new Error('Gateway rollback changed concurrently.');
        return;
      }
      if (state.rollback && Number(observed.revision) !== expectedRevision) {
        const active = observed.active as Record<string, unknown> | undefined;
        if (!state.registration || active?.operationId !== state.registration.operationId ||
            observed.revision !== state.registration.expectedRevision + 1) throw new Error('Gateway rollback revision changed outside its pending activation.');
        operationId = `rollback:${binding.bindingId}:${observed.revision}`;
      }
      if (hadState && state.mode === 'socket' && state.revision > 0 && !state.registration &&
          observed.mode === 'socket' && observed.revision === state.revision) return;
      expectedRevision = Number(observed.revision);
    }
    if (!state.rollback || state.rollback.expectedRevision !== expectedRevision) {
      const pending = JSON.stringify({...state,rollback:{operationId,expectedRevision}});
      if (!await this.dependencies.settings.applySettingsPatch({expected:{key:GATEWAY_HTTP_SETTING,value:raw ?? null},set:[{key:GATEWAY_HTTP_SETTING,value:pending}]})) throw new Error('Gateway rollback changed concurrently.');
      raw = pending;
    }
    const response = await this.signedJson('/v1/delivery/rollback','delivery.rollback',{
      bindingId:binding.bindingId,workspaceId:binding.workspaceId,operationId,expectedRevision,...this.deliveryOwnerFields(),
    }) as Record<string, unknown>;
    this.assertDeliveryOwner(response);
    if (response.protocolVersion !== 1 || response.mode !== 'socket' || response.revision !== expectedRevision + 1 ||
        response.bindingId !== binding.bindingId || response.workspaceId !== binding.workspaceId ||
        response.appId !== binding.appId || response.deploymentId !== binding.deploymentId) throw new Error('Gateway rollback mismatch.');
    if (!await this.dependencies.settings.applySettingsPatch({expected:{key:GATEWAY_HTTP_SETTING,value:raw ?? null},
      set:[{key:GATEWAY_HTTP_SETTING,value:JSON.stringify({version:1,bindingId:binding.bindingId,deploymentId:binding.deploymentId,installedAt:binding.installedAt,mode:'socket',revision:response.revision,...this.deliveryOwnerFields()})}]})) throw new Error('Gateway rollback changed concurrently.');
  }

  async recordSessionCheckpoint(checkpoint: GatewaySessionCheckpoint): Promise<void> {
    await this.dependencies.settings.setSetting(
      GATEWAY_SESSION_SETTING,
      JSON.stringify(checkpoint),
    );
  }

  async loadSessionCheckpoint(): Promise<GatewaySessionCheckpoint | undefined> {
    const raw = await this.dependencies.settings.getSetting(GATEWAY_SESSION_SETTING);
    return raw ? parseSessionCheckpoint(raw) : undefined;
  }

  async beginClaim(
    returnUrl?: string,
    setup?: { setupId: string; setupRevision: number },
    options?: { reconnect?: boolean; resumeOnly?: boolean },
  ): Promise<GatewayClaimCreateResponse> {
    return this.beginClaimWithIdentityRecovery(returnUrl, setup, options, 0);
  }

  /** Protected setup POST only; GET/status reconciliation cannot renew authority. */
  async resumeClaimSetup(setup: { setupId: string; setupRevision: number }): Promise<void> {
    const raw = await this.dependencies.settings.getSetting(GATEWAY_CLAIM_SETTING);
    if (!raw) return;
    const claim = parseClaimState(raw);
    if (claim.setupId === setup.setupId && claim.setupRevision === setup.setupRevision) return;
    if (!await this.dependencies.config.refreshGatewayClaimSetup({
      expectedClaim: raw, ...setup, now: this.now(),
    })) {
      const current = await this.dependencies.settings.getSetting(GATEWAY_CLAIM_SETTING);
      // A simultaneous authorized POST may already have made this exact update.
      // Any replacement, clearance or different setup fence remains a conflict.
      if (current !== JSON.stringify({ ...JSON.parse(raw), setupRevision: setup.setupRevision })) {
        throw new SlackTransportError('gateway.claim', 'gateway_setup_changed');
      }
    }
  }

  private async beginClaimWithIdentityRecovery(
    returnUrl: string | undefined,
    setup: { setupId: string; setupRevision: number } | undefined,
    options: { reconnect?: boolean; resumeOnly?: boolean } | undefined,
    contentionCount: number,
  ): Promise<GatewayClaimCreateResponse> {
    let rawClaim = await this.dependencies.settings.getSetting(GATEWAY_CLAIM_SETTING);
    let rawBinding = await this.dependencies.settings.getSetting(GATEWAY_BINDING_SETTING);
    if (rawClaim && !options?.reconnect) {
      const claim = parseClaimState(rawClaim);
      if (setup && (claim.setupId !== setup.setupId || claim.setupRevision !== setup.setupRevision)) {
        throw new SlackTransportError('gateway.claim', 'gateway_setup_changed');
      }
      const result = await this.refreshClaim();
      if (result.state === 'pending' &&
          await this.dependencies.settings.getSetting(GATEWAY_CLAIM_SETTING) === rawClaim) {
        return { protocolVersion: CHICKPEA_GATEWAY_PROTOCOL_VERSION,
          claimId: claim.claimId, expiresAt: claim.expiresAt, authorizationUrl: claim.authorizationUrl };
      }
      throw new SlackTransportError('gateway.claim',
        result.state === 'bound' ? 'gateway_already_connected'
          : result.state === 'unknown' ? 'gateway_claim_unknown'
            : result.state === 'expired' || result.state === 'cancelled' ? 'gateway_claim_expired'
              : 'gateway_claim_retry', { retryable: true });
    }
    if (!options?.reconnect && rawBinding) {
      throw new SlackTransportError('gateway.claim', 'gateway_already_connected');
    }
    if (options?.resumeOnly) throw new SlackTransportError('gateway.claim', 'gateway_claim_retry', { retryable: true });
    const reconnectBindingId = options?.reconnect
      ? await this.reconnectBindingId()
      : undefined;
    let identity: GatewayDeploymentIdentity;
    try {
      identity = await this.identity();
    } catch (error) {
      if (!(error instanceof GatewayDeploymentIdentityUnavailableError)) throw error;
      // Reconnect is the recovery boundary for a lost Worker encryption key.
      // Only the unreadable deployment link is discarded; Agents, Channel
      // grants, and the workspace installation record remain intact and are
      // rebound after the fresh Slack authorization completes.
      const cleared = await this.dependencies.settings.applySettingsPatch({
        expected: {
          key: GATEWAY_DEPLOYMENT_IDENTITY_SETTING,
          value: error.storedValue,
        },
        delete: [
          GATEWAY_DEPLOYMENT_IDENTITY_SETTING,
          GATEWAY_BINDING_SETTING,
          GATEWAY_CLAIM_SETTING,
          GATEWAY_SESSION_SETTING,
          GATEWAY_HTTP_SETTING,
        ],
      });
      this.identityPromise = undefined;
      this.binding = undefined;
      // Another reconnect may already have replaced the same stale identity.
      // In that case, retain its winning value instead of deleting it.
      if (!cleared) {
        if (contentionCount + 1 >= GATEWAY_IDENTITY_RECOVERY_CONTENTION_LIMIT) {
          throw new SlackTransportError(
            'gateway.claim',
            'gateway_identity_contended',
            { retryable: true },
          );
        }
        return this.beginClaimWithIdentityRecovery(
          returnUrl,
          setup,
          options,
          contentionCount + 1,
        );
      }
      identity = await this.identity();
      rawClaim = undefined;
      rawBinding = undefined;
    }
    const rawIdentity = await this.dependencies.settings.getSetting(GATEWAY_DEPLOYMENT_IDENTITY_SETTING);
    if (!rawIdentity || JSON.parse(rawIdentity).deploymentId !== identity.deploymentId) {
      throw new SlackTransportError('gateway.claim', 'gateway_identity_contended', { retryable: true });
    }
    const safeReturnUrl = returnUrl ? requireReturnUrl(returnUrl) : undefined;
    const unsigned = {
      protocolVersion: CHICKPEA_GATEWAY_PROTOCOL_VERSION,
      kind: 'claim.create' as const,
      deploymentId: identity.deploymentId,
      requestId: requestId(),
      issuedAt: this.now(),
      nonce: requestId('nonce'),
      publicKey: identity.publicKey,
      ...(safeReturnUrl ? { returnUrl: safeReturnUrl } : {}),
      ...(reconnectBindingId ? { reconnectBindingId } : {}),
    } satisfies Omit<GatewayClaimCreateRequest, 'signature'>;
    const request = await signGatewayRequest(identity, unsigned);
    const response = parseGatewayClaimCreateResponse(await this.requestJson(
      '/v1/claims',
      { method: 'POST', body: JSON.stringify(request) },
    ));
    const claimState = JSON.stringify({
      claimId: response.claimId,
      expiresAt: response.expiresAt,
      authorizationUrl: response.authorizationUrl,
      ...(setup ? setup : {}),
    } satisfies GatewayClaimState);
    const publicOrigin = safeReturnUrl ? new URL(safeReturnUrl).origin : undefined;
    const retained = await this.dependencies.settings.applySettingsPatch({
      expected: { key: GATEWAY_CLAIM_SETTING, value: rawClaim ?? null },
      expectedAll: [
        { key: GATEWAY_BINDING_SETTING, value: rawBinding ?? null },
        { key: GATEWAY_DEPLOYMENT_IDENTITY_SETTING, value: rawIdentity },
      ],
      set: [
        { key: GATEWAY_CLAIM_SETTING, value: claimState },
        ...(publicOrigin ? [{ key: SLACK_SETTING_KEYS.publicUrl, value: publicOrigin }] : []),
      ],
    });
    if (!retained) {
      if (contentionCount >= GATEWAY_IDENTITY_RECOVERY_CONTENTION_LIMIT) {
        throw new SlackTransportError('gateway.claim', 'gateway_claim_retry', { retryable: true });
      }
      return this.beginClaimWithIdentityRecovery(returnUrl, setup, options, contentionCount + 1);
    }
    if (publicOrigin) primeStoredSlackPublicUrl(publicOrigin);
    return response;
  }

  async refreshClaim(): Promise<GatewayClaimResolution> {
    const raw = await this.dependencies.settings.getSetting(GATEWAY_CLAIM_SETTING);
    if (!raw) return { state: 'none' };
    const claim = parseClaimState(raw);
    let response: GatewayClaimStatusResponse;
    try {
      response = parseGatewayClaimStatusResponse(await this.signedJson(
        `/v1/claims/${encodeURIComponent(claim.claimId)}`, 'claim.status', { claimId: claim.claimId },
      ));
      if (response.claimId !== claim.claimId) return { state: 'unknown' };
    } catch {
      // A local deadline or an unavailable status cannot disprove a completed
      // Slack authorization. Retain the claim byte-for-byte for another check.
      return { state: 'unknown' };
    }
    if (response.state === 'bound' && response.binding) {
      if (!await this.retainBinding(response.binding, claim, raw)) return { state: 'unknown' };
    } else if (response.state === 'expired' || response.state === 'cancelled') {
      if (!await this.dependencies.settings.applySettingsPatch({
        expected: { key: GATEWAY_CLAIM_SETTING, value: raw }, delete: [GATEWAY_CLAIM_SETTING],
      })) return { state: 'unknown' };
    } else if (await this.dependencies.settings.getSetting(GATEWAY_CLAIM_SETTING) !== raw) {
      return { state: 'unknown' };
    }
    return response;
  }

  async installationAuthority(): Promise<GatewayInstallationAuthority> {
    const binding = await this.loadBinding();
    if (!binding) throw new SlackTransportError('installation.status', 'gateway_not_connected');
    const identity = await this.identity();
    const request = await signGatewayRequest(identity, {
      protocolVersion: CHICKPEA_GATEWAY_PROTOCOL_VERSION,
      kind: 'installation.status', deploymentId: identity.deploymentId,
      requestId: requestId(), issuedAt: this.now(), nonce: requestId('nonce'),
      bindingId: binding.bindingId, workspaceId: binding.workspaceId,
    });
    const response = await this.requestJson('/v1/installations/status', {
      method: 'POST', body: JSON.stringify(request),
    });
    return parseGatewayInstallationAuthority(response, {
      binding, deploymentId: identity.deploymentId, requestId: request.requestId, now: this.now(),
    });
  }

  async call(
    operation: GatewaySlackOperation,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!gatewayOperationAllowed(operation)) {
      throw new SlackTransportError(String(operation), 'operation_not_allowed');
    }
    // Refuse unsendable files before base64 allocation and request signing.
    if ((operation === 'files.uploadV2' || operation === 'chickpea.files.stage') &&
      input.file instanceof Uint8Array &&
      input.file.byteLength > MAX_GATEWAY_ARTIFACT_BYTES) {
      throw new SlackTransportError(operation, 'gateway_request_too_large', {
        retryable: false, effectOutcome: 'failed',
      });
    }
    const encoded = encodeGatewayInput(input);
    const refusal = webConversationRefusal(encoded);
    if (refusal) throw new SlackTransportError(operation, refusal, { retryable: false, effectOutcome: 'failed' });
    const binding = await this.loadBinding();
    if (!binding) throw new SlackTransportError(operation, 'gateway_not_connected', { retryable: true });
    const identity = await this.identity();
    const unsigned = {
      protocolVersion: CHICKPEA_GATEWAY_PROTOCOL_VERSION,
      kind: 'slack.operation' as const,
      deploymentId: identity.deploymentId,
      requestId: requestId(),
      issuedAt: this.now(),
      nonce: requestId('nonce'),
      bindingId: binding.bindingId,
      workspaceId: binding.workspaceId,
      operation,
      input: encoded,
    } satisfies Omit<GatewayOperationRequest, 'signature'>;
    const request = await signGatewayRequest(identity, unsigned);
    const body = JSON.stringify(request);
    if (new TextEncoder().encode(body).byteLength > MAX_GATEWAY_FRAME_BYTES) {
      throw new SlackTransportError(operation, 'gateway_request_too_large', {
        retryable: false,
        effectOutcome: 'failed',
      });
    }
    const response = parseGatewayOperationResponse(await this.requestJson(
      `/v1/workspaces/${encodeURIComponent(binding.workspaceId)}/operations`,
      { method: 'POST', body },
      operation,
    ));
    if (response.requestId !== request.requestId) {
      throw new SlackTransportError(operation, 'response_mismatch');
    }
    if (!response.ok) {
      throw new SlackTransportError(
        operation,
        response.error?.code ?? 'gateway_error',
        response.error
          ? {
              retryable: response.error.retryable,
              ...(response.error.retryAfterMs === undefined
                ? {}
                : { retryAfterMs: response.error.retryAfterMs }),
            }
          : {},
      );
    }
    return response.result ?? {};
  }

  /** Read one bounded attachment representation without exposing Slack credentials or URLs. */
  async readAttachment(
    fileId: string,
    maxBytes: number,
    signal?: AbortSignal,
    accept?: readonly GatewayAttachmentRepresentation[],
  ): Promise<GatewayAttachmentRead> {
    if (!isGatewayId(fileId)) {
      throw new SlackTransportError(GATEWAY_ATTACHMENT_OPERATION, 'invalid_file_id');
    }
    const refusal = webConversationRefusal(fileId);
    if (refusal) {
      throw new SlackTransportError(GATEWAY_ATTACHMENT_OPERATION, refusal, { retryable: false, effectOutcome: 'failed' });
    }
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 ||
        maxBytes > MAX_GATEWAY_ATTACHMENT_BYTES) {
      throw new SlackTransportError(GATEWAY_ATTACHMENT_OPERATION, 'invalid_max_bytes');
    }
    const binding = await this.loadBinding();
    if (!binding) {
      throw new SlackTransportError(
        GATEWAY_ATTACHMENT_OPERATION,
        'gateway_not_connected',
        { retryable: true },
      );
    }
    const identity = await this.identity();
    const unsigned = {
      protocolVersion: CHICKPEA_GATEWAY_PROTOCOL_VERSION,
      kind: GATEWAY_ATTACHMENT_OPERATION,
      deploymentId: identity.deploymentId,
      requestId: requestId(),
      issuedAt: this.now(),
      nonce: requestId('nonce'),
      bindingId: binding.bindingId,
      workspaceId: binding.workspaceId,
      fileId,
      maxBytes,
      ...(accept ? { accept: [...accept] } : {}),
    } satisfies Omit<GatewayAttachmentReadRequest, 'signature'>;
    const request = await signGatewayRequest(identity, unsigned);
    const response = await this.requestAttachment(
      `/v1/workspaces/${encodeURIComponent(binding.workspaceId)}/attachments/read`,
      request,
      signal,
    );
    return parseGatewayAttachmentResponse(response, {
      requestId: request.requestId,
      fileId,
      maxBytes,
      accept: accept ?? DEFAULT_ATTACHMENT_ACCEPT,
    });
  }

  /** Publish one immutable Agent avatar through gateway-owned public storage. */
  async publishAvatar(input: {
    workspaceId: string;
    agentId: string;
    revision: number;
    contentType: 'image/png' | 'image/jpeg' | 'image/webp';
    bytes: Uint8Array;
  }): Promise<string> {
    const binding = await this.requiredBinding();
    if (input.workspaceId !== binding.workspaceId) {
      throw new SlackTransportError('avatar.publish', 'workspace_mismatch');
    }
    if (!Number.isSafeInteger(input.revision) || input.revision < 1) {
      throw new SlackTransportError('avatar.publish', 'invalid_revision');
    }
    const response = parseGatewayAvatarPublishResponse(await this.signedJson(
      '/v1/avatars',
      'avatar.publish',
      {
        bindingId: binding.bindingId,
        workspaceId: binding.workspaceId,
        agentId: input.agentId,
        revision: `rev_${input.revision}`,
        contentType: input.contentType,
        data: bytesToBase64(input.bytes),
      },
    ));
    return response.url;
  }

  /** Ask the gateway to render the fixed Chickpea avatar theme from a seed. */
  async generateAvatar(input: {
    workspaceId: string;
    agentId: string;
    revision: number;
    seed: string;
  }): Promise<string> {
    const binding = await this.requiredBinding();
    if (input.workspaceId !== binding.workspaceId) {
      throw new SlackTransportError('avatar.generate', 'workspace_mismatch');
    }
    if (!Number.isSafeInteger(input.revision) || input.revision < 1) {
      throw new SlackTransportError('avatar.generate', 'invalid_revision');
    }
    const response = parseGatewayAvatarPublishResponse(await this.signedJson(
      '/v1/avatars',
      'avatar.generate',
      {
        bindingId: binding.bindingId,
        workspaceId: binding.workspaceId,
        agentId: input.agentId,
        revision: `rev_${input.revision}`,
        seed: input.seed,
      },
    ));
    return response.url;
  }

  async beginOidc(input: {
    clientId: string;
    redirectUri: string;
    state: string;
    nonce: string;
    teamId: string;
  }): Promise<{ authorizationUrl: string; expiresAt: number }> {
    const binding = await this.requiredBinding();
    if (input.teamId !== binding.workspaceId || input.clientId !== binding.clientId) {
      throw new Error('Gateway OIDC binding mismatch.');
    }
    const value = await this.signedJson('/v1/oidc/authorize', 'oidc.authorize', {
      bindingId: binding.bindingId,
      workspaceId: binding.workspaceId,
      clientId: binding.clientId,
      callbackUrl: input.redirectUri,
      state: input.state,
      oidcNonce: input.nonce,
    });
    const record = valueRecord(value, 'Gateway OIDC response is invalid.');
    const authorizationUrl = new URL(String(record.authorizationUrl));
    if (authorizationUrl.protocol !== 'https:' || authorizationUrl.username ||
        authorizationUrl.password || authorizationUrl.hash) {
      throw new Error('Gateway OIDC response is invalid.');
    }
    if (typeof record.expiresAt !== 'number' || !Number.isSafeInteger(record.expiresAt)) {
      throw new Error('Gateway OIDC response is invalid.');
    }
    return { authorizationUrl: authorizationUrl.toString(), expiresAt: record.expiresAt };
  }

  async exchangeOidc(input: {
    attemptId: string;
    code: string;
    nonce: string;
    expectedTeamId: string;
    expectedSlackUserId?: string | null;
  }): Promise<{
    slackTeamId: string;
    slackUserId: string;
    displayName: string;
    contactEmail?: string;
  }> {
    const binding = await this.requiredBinding();
    if (input.expectedTeamId !== binding.workspaceId) throw new Error('Gateway OIDC binding mismatch.');
    const value = await this.signedJson('/v1/oidc/exchange', 'oidc.exchange', {
      bindingId: binding.bindingId,
      workspaceId: binding.workspaceId,
      attemptId: input.attemptId,
      code: input.code,
      oidcNonce: input.nonce,
      expectedTeamId: input.expectedTeamId,
      ...(input.expectedSlackUserId
        ? { expectedSlackUserId: input.expectedSlackUserId }
        : {}),
    });
    const record = valueRecord(value, 'Gateway OIDC proof is invalid.');
    const slackTeamId = requiredGatewayString(record.slackTeamId);
    const slackUserId = requiredGatewayString(record.slackUserId);
    const displayName = requiredGatewayString(record.displayName);
    const contactEmail = typeof record.contactEmail === 'string' && record.contactEmail
      ? record.contactEmail
      : undefined;
    if (slackTeamId !== binding.workspaceId ||
        (input.expectedSlackUserId && slackUserId !== input.expectedSlackUserId)) {
      throw new Error('Gateway OIDC proof is invalid.');
    }
    return { slackTeamId, slackUserId, displayName, ...(contactEmail ? { contactEmail } : {}) };
  }

  async createSession(
    send: (frame: GatewayClientFrame) => void,
    onEvent: GatewaySessionEventHandler,
    checkpoint?: GatewaySessionCheckpoint,
    capabilities: readonly GatewaySessionCapability[] = [],
  ): Promise<GatewayLogicalSession> {
    const [identity, binding] = await Promise.all([this.identity(), this.loadBinding()]);
    if (!binding) throw new Error('Gateway workspace binding is unavailable.');
    return new GatewayLogicalSession({
      identity,
      binding,
      send,
      onEvent,
      now: this.now,
      checkpoint: checkpoint ?? { health: 'connecting', attempt: 0 },
      capabilities,
    });
  }

  private async retainBinding(
    binding: GatewayWorkspaceBinding,
    claim: GatewayClaimState,
    rawClaim: string,
  ): Promise<boolean> {
    const identity = await this.identity();
    if (binding.deploymentId !== identity.deploymentId) {
      throw new Error('Gateway binding belongs to another deployment.');
    }
    const current = await this.dependencies.config.getWorkspaceInstallation(binding.workspaceId);
    const retained = await this.dependencies.config.retainGatewayInstallation({
      expectedClaim: rawClaim, binding, now: this.now(),
      ...(this.dependencies.identity && claim.setupId && claim.setupRevision
        ? { setup: { setupId: claim.setupId, setupRevision: claim.setupRevision } } : {}),
    });
    if (!retained) return false;
    this.binding = binding;
    if (current?.health !== 'healthy') {
      this.dependencies.productTelemetry?.capture({
        event: 'workspace_connected',
        workspaceId: binding.workspaceId,
        transportMode: 'gateway',
      });
    }
    return true;
  }

  private async signedJson(
    path: string,
    kind: string,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    const identity = await this.identity();
    const request = await signGatewayRequest(identity, {
      ...body,
      protocolVersion: CHICKPEA_GATEWAY_PROTOCOL_VERSION,
      deploymentId: identity.deploymentId,
      requestId: requestId(),
      issuedAt: this.now(),
      nonce: requestId('nonce'),
      kind,
    });
    return this.requestJson(path, { method: 'POST', body: JSON.stringify(request) });
  }

  private async requestJson(
    path: string,
    init: RequestInit,
    operation = 'gateway.request',
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetch(new URL(path, this.requireBaseUrl()), {
        ...init,
        // Cloudflare Workers reject `redirect: "error"` before sending the
        // request. Keep redirects manual and fail closed below instead.
        redirect: 'manual',
        signal: init.signal ?? AbortSignal.timeout(GATEWAY_REQUEST_TIMEOUT_MS),
        headers: { 'content-type': 'application/json', ...init.headers },
      });
    } catch (error) {
      console.warn('[chickpea] shared Slack gateway request failed before response:', {
        operation: gatewayOperationAllowed(operation) ? operation : 'gateway.request',
        ...errorFacts(error),
      });
      throw new SlackTransportError(operation, 'gateway_unreachable', { retryable: true });
    }
    if (response.status >= 300 && response.status < 400) {
      throw new SlackTransportError(operation, 'gateway_redirect_rejected');
    }
    const text = await boundedResponseText(response, MAX_GATEWAY_FRAME_BYTES);
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new SlackTransportError(operation, 'invalid_gateway_response');
    }
    if (!response.ok) {
      const record = payload && typeof payload === 'object' && !Array.isArray(payload)
        ? payload as Record<string, unknown>
        : {};
      throw gatewayHttpFailure(operation, response, record.error);
    }
    return payload;
  }

  private async requestAttachment(
    path: string,
    request: GatewayAttachmentReadRequest,
    signal?: AbortSignal,
  ): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetch(new URL(path, this.requireBaseUrl()), {
        method: 'POST',
        body: JSON.stringify(request),
        redirect: 'manual',
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(GATEWAY_REQUEST_TIMEOUT_MS)])
          : AbortSignal.timeout(GATEWAY_REQUEST_TIMEOUT_MS),
        headers: { 'content-type': 'application/json' },
      });
    } catch {
      console.warn('[chickpea] shared Slack gateway attachment request failed before response');
      throw new SlackTransportError(
        GATEWAY_ATTACHMENT_OPERATION,
        'gateway_unreachable',
        { retryable: true },
      );
    }
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new SlackTransportError(
        GATEWAY_ATTACHMENT_OPERATION,
        'gateway_redirect_rejected',
      );
    }
    if (response.ok) return response;

    const text = await boundedResponseText(
      response,
      MAX_GATEWAY_FRAME_BYTES,
      GATEWAY_ATTACHMENT_OPERATION,
    );
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new SlackTransportError(
        GATEWAY_ATTACHMENT_OPERATION,
        'invalid_gateway_response',
      );
    }
    // Older gateways do not implement the binary attachment endpoint. Their
    // route-level 404 is distinct from a signed file-not-found response.
    if (response.status === 404 && payload && typeof payload === 'object' &&
        !Array.isArray(payload) && Object.keys(payload).length === 1 &&
        (payload as Record<string, unknown>).error === 'not_found') {
      throw new SlackTransportError(GATEWAY_ATTACHMENT_OPERATION, 'gateway_attachment_unsupported');
    }
    let envelope;
    try {
      envelope = parseGatewayOperationResponse(payload);
    } catch {
      throw new SlackTransportError(
        GATEWAY_ATTACHMENT_OPERATION,
        'invalid_gateway_response',
      );
    }
    // A gateway older than `accept` refuses the unknown field before it reads
    // the request ID, so its refusal names no request.
    if (request.accept && response.status === 403 && envelope.requestId === 'unknown' &&
        envelope.error?.code === 'attachment_field_not_allowed') {
      throw new SlackTransportError(GATEWAY_ATTACHMENT_OPERATION, 'gateway_attachment_unsupported');
    }
    if (envelope.requestId !== request.requestId) {
      throw new SlackTransportError(
        GATEWAY_ATTACHMENT_OPERATION,
        'attachment_request_mismatch',
      );
    }
    if (envelope.ok || !envelope.error) {
      throw new SlackTransportError(
        GATEWAY_ATTACHMENT_OPERATION,
        'invalid_gateway_response',
      );
    }
    throw new SlackTransportError(
      GATEWAY_ATTACHMENT_OPERATION,
      envelope.error.code,
      {
        retryable: envelope.error.retryable,
        effectOutcome: response.status < 500 ? 'failed' : 'unknown',
        ...(envelope.error.retryAfterMs === undefined
          ? {}
          : { retryAfterMs: envelope.error.retryAfterMs }),
      },
    );
  }

  private async identity(): Promise<GatewayDeploymentIdentity> {
    this.identityPromise ??= loadOrCreateGatewayDeploymentIdentity({
      settings: this.dependencies.settings,
      keyring: this.dependencies.keyring,
      now: this.now,
    }).catch((error) => {
      this.identityPromise = undefined;
      throw error;
    });
    return this.identityPromise;
  }

  private async requiredBinding(): Promise<GatewayWorkspaceBinding> {
    const binding = await this.loadBinding();
    if (!binding) throw new Error('Gateway workspace binding is unavailable.');
    return binding;
  }

  private async reconnectBindingId(): Promise<string | undefined> {
    const raw = await this.dependencies.settings.getSetting(GATEWAY_BINDING_SETTING);
    if (raw) {
      try {
        return parseStoredBinding(raw).bindingId;
      } catch {
        // The durable workspace-installation record below is the recovery
        // source when the cached binding is missing or malformed.
      }
    }
    const installations = await this.dependencies.config.listWorkspaceInstallations();
    const candidates = installations.filter((installation) =>
      installation.transportMode === 'gateway' && installation.gatewayBindingId);
    return candidates.length === 1 ? candidates[0]!.gatewayBindingId : undefined;
  }

  private requireBaseUrl(): URL {
    const url = new URL(this.dependencies.gatewayBaseUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
      throw new Error('Chickpea gateway URL must be HTTPS.');
    }
    return url;
  }
}

export type GatewaySessionEventHandler = (
  delivery: GatewayInboundDelivery,
  context: GatewayAdmissionContext,
) => Promise<GatewayAdmissionResult>;

/** One socket incarnation of a renewable logical session. */
export class GatewayLogicalSession {
  private checkpoint: GatewaySessionCheckpoint;
  private ready = false;
  private readonly pongWaiters = new Map<number, () => void>();

  constructor(private readonly input: {
    identity: GatewayDeploymentIdentity;
    binding: GatewayWorkspaceBinding;
    send: (frame: GatewayClientFrame) => void;
    onEvent: GatewaySessionEventHandler;
    now: () => number;
    checkpoint: GatewaySessionCheckpoint;
    capabilities?: readonly GatewaySessionCapability[];
  }) {
    this.checkpoint = { ...input.checkpoint };
  }

  async hello(): Promise<void> {
    const unsigned = {
      protocolVersion: CHICKPEA_GATEWAY_PROTOCOL_VERSION,
      kind: 'session.hello' as const,
      deploymentId: this.input.identity.deploymentId,
      requestId: requestId(),
      issuedAt: this.input.now(),
      nonce: requestId('nonce'),
      bindingId: this.input.binding.bindingId,
      ...(this.input.capabilities?.length
        ? { capabilities: [...this.input.capabilities] }
        : {}),
    } satisfies Omit<GatewaySessionHello, 'signature'>;
    this.input.send(await signGatewayRequest(this.input.identity, unsigned));
  }

  /** Handle one frame, awaiting any delivery's admission and acknowledgement. */
  async handle(raw: string): Promise<void> {
    const delivery = this.accept(raw);
    if (delivery) await this.acknowledge(delivery);
  }

  /**
   * Apply one frame in socket order. Control frames update session state
   * here; a delivery frame is returned for admission, which the caller may
   * overlap with later frames (see GatewaySessionRunner).
   */
  accept(raw: string): GatewayInboundDelivery | undefined {
    const frame = parseGatewayFrameText(raw);
    this.requireFrameBinding(frame);
    if (frame.kind === 'session.ready') {
      this.ready = true;
      const now = this.input.now();
      this.checkpoint = {
        health: 'healthy',
        attempt: 0,
        connectedAt: now,
        lastHeartbeatAt: now,
        rotateAt: Math.min(frame.rotateAt, gatewaySessionRotationAt(now)),
      };
      return undefined;
    }
    if (frame.kind === 'session.ping' || frame.kind === 'session.pong') {
      this.checkpoint = { ...this.checkpoint, lastHeartbeatAt: this.input.now() };
      if (frame.kind === 'session.pong') {
        this.pongWaiters.get(frame.at)?.();
        this.pongWaiters.delete(frame.at);
      }
      if (frame.kind === 'session.ping') {
        this.input.send({
          protocolVersion: CHICKPEA_GATEWAY_PROTOCOL_VERSION,
          kind: 'session.pong',
          at: frame.at,
        });
      }
      return undefined;
    }
    if (!this.ready) throw new Error('Gateway delivered an event before session authentication.');
    if (frame.kind !== 'event.deliver' && frame.kind !== 'interaction.agent_selected' &&
        frame.kind !== 'interaction.channel_agent_add' && frame.kind !== 'interaction.ui_action' &&
        frame.kind !== 'interaction.view_submission') {
      throw new Error('Unsupported gateway session frame.');
    }
    return frame;
  }

  /** Admit one accepted delivery, then send its receipt. */
  async acknowledge(frame: GatewayInboundDelivery): Promise<void> {
    let result: GatewayAdmissionResult;
    try {
      result = await this.input.onEvent(frame, {
        botUserId: this.input.binding.botUserId,
        appId: this.input.binding.appId,
      });
    } catch {
      // Admission itself failed, so no durable deployment receipt exists.
      // Reject for gateway/Slack retry without tearing down the socket.
      result = 'rejected';
    }
    this.input.send({
      protocolVersion: CHICKPEA_GATEWAY_PROTOCOL_VERSION,
      kind: 'event.ack',
      deliveryId: frame.deliveryId,
      outcome: gatewayAdmissionOutcome(result),
      ...(typeof result === 'string' ? {} : { interaction: result.interaction }),
    });
  }

  /**
   * Send a client heartbeat; resolves when the gateway echoes it on this
   * socket. The gateway answers only a socket it still holds as the binding's
   * authenticated session, so an answer proves it would deliver here now.
   */
  ping(at: number): Promise<void> {
    if (!this.ready) return Promise.reject(new Error('Gateway session is not ready.'));
    const answered = new Promise<void>((resolve) => this.pongWaiters.set(at, resolve));
    this.input.send({ protocolVersion: CHICKPEA_GATEWAY_PROTOCOL_VERSION, kind: 'session.ping', at });
    return answered;
  }

  /** Drop an unanswered ping so a late echo cannot resolve a finished probe. */
  forgetPing(at: number): void {
    this.pongWaiters.delete(at);
  }

  close(reason: string, random?: () => number): GatewaySessionCheckpoint {
    this.ready = false;
    this.pongWaiters.clear();
    this.checkpoint = gatewaySessionFailure(this.checkpoint, reason, this.input.now(), random);
    return this.checkpoint;
  }

  state(): GatewaySessionCheckpoint {
    return { ...this.checkpoint };
  }

  private requireFrameBinding(frame: GatewayServerFrame): void {
    if ('bindingId' in frame && frame.bindingId !== this.input.binding.bindingId) {
      throw new Error('Gateway frame binding mismatch.');
    }
    if ('workspaceId' in frame && frame.workspaceId !== this.input.binding.workspaceId) {
      throw new Error('Gateway frame workspace mismatch.');
    }
  }
}

/**
 * Map a non-2xx gateway response to a transport error. Control-plane routes
 * answer `{ error: "<code>" }`; the operation route answers the signed
 * envelope `{ ok: false, error: { code, retryable } }` even on 429/5xx, so the
 * object shape must be read too or a per-binding rate limit looks like a
 * generic rejection. A 429 is always a gateway refusal before any Slack call,
 * so its effect is a confirmed failure that is safe to retry.
 */
export function gatewayHttpFailure(
  operation: string,
  response: Pick<Response, 'status' | 'headers'>,
  error: unknown,
): SlackTransportError {
  const status = response.status;
  const detail = error && typeof error === 'object' && !Array.isArray(error)
    ? error as Record<string, unknown>
    : undefined;
  const namedCode = typeof error === 'string' ? error
    : typeof detail?.code === 'string' ? detail.code
    : undefined;
  const code = namedCode && /^[a-z0-9_.-]{1,80}$/i.test(namedCode) ? namedCode
    : status === 429 ? 'gateway_rate_limited'
    : 'gateway_rejected';
  const retryable = status === 429 || status >= 500 ||
    (typeof detail?.retryable === 'boolean' ? detail.retryable : false);
  const retryAfterMs = typeof detail?.retryAfterMs === 'number'
    ? detail.retryAfterMs
    : retryAfterHeaderMs(response.headers.get('retry-after'));
  return new SlackTransportError(operation, code, {
    retryable,
    effectOutcome: status < 500 ? 'failed' : 'unknown',
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  });
}

function retryAfterHeaderMs(value: string | null): number | undefined {
  if (!value || !/^\d{1,5}$/.test(value.trim())) return undefined;
  const seconds = Number(value.trim());
  return seconds >= 1 ? seconds * 1_000 : undefined;
}

function parseStoredBinding(raw: string): GatewayWorkspaceBinding {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('Gateway workspace binding is invalid.');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Gateway workspace binding is invalid.');
  }
  const record = value as Record<string, unknown>;
  const required = [
    'bindingId', 'deploymentId', 'workspaceId', 'appId', 'clientId', 'botUserId',
    'installerSlackUserId', 'sessionUrl',
  ];
  if (required.some((key) => typeof record[key] !== 'string') ||
      typeof record.installedAt !== 'number' || !Number.isSafeInteger(record.installedAt)) {
    throw new Error('Gateway workspace binding is invalid.');
  }
  const sessionUrl = new URL(String(record.sessionUrl));
  if (sessionUrl.protocol !== 'wss:' || sessionUrl.username || sessionUrl.password || sessionUrl.hash) {
    throw new Error('Gateway workspace binding is invalid.');
  }
  return {
    bindingId: String(record.bindingId),
    deploymentId: String(record.deploymentId),
    workspaceId: String(record.workspaceId),
    appId: String(record.appId),
    clientId: String(record.clientId),
    botUserId: String(record.botUserId),
    installerSlackUserId: String(record.installerSlackUserId),
    sessionUrl: sessionUrl.toString(),
    installedAt: Number(record.installedAt),
  };
}

function parseClaimState(raw: string): GatewayClaimState {
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new Error('Gateway claim state is invalid.');
  }
  if (
    !record || typeof record.claimId !== 'string' || typeof record.authorizationUrl !== 'string' ||
    typeof record.expiresAt !== 'number' || !Number.isSafeInteger(record.expiresAt) ||
    ((record.setupId === undefined) !== (record.setupRevision === undefined)) ||
    (record.setupId !== undefined && typeof record.setupId !== 'string') ||
    (record.setupRevision !== undefined &&
      (typeof record.setupRevision !== 'number' || !Number.isSafeInteger(record.setupRevision)))
  ) {
    throw new Error('Gateway claim state is invalid.');
  }
  return {
    claimId: record.claimId,
    authorizationUrl: record.authorizationUrl,
    expiresAt: record.expiresAt,
    ...(record.setupId !== undefined
      ? { setupId: String(record.setupId), setupRevision: Number(record.setupRevision) }
      : {}),
  };
}

function parseSessionCheckpoint(raw: string): GatewaySessionCheckpoint {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('Gateway session checkpoint is invalid.');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Gateway session checkpoint is invalid.');
  }
  const record = value as Record<string, unknown>;
  if (!['disconnected', 'connecting', 'healthy', 'needs_attention'].includes(String(record.health)) ||
      typeof record.attempt !== 'number' || !Number.isSafeInteger(record.attempt) || record.attempt < 0) {
    throw new Error('Gateway session checkpoint is invalid.');
  }
  const checkpoint: GatewaySessionCheckpoint = {
    health: record.health as GatewaySessionCheckpoint['health'],
    attempt: record.attempt,
  };
  for (const key of ['connectedAt', 'lastHeartbeatAt', 'rotateAt', 'retryAt'] as const) {
    const item = record[key];
    if (item === undefined) continue;
    if (typeof item !== 'number' || !Number.isSafeInteger(item)) {
      throw new Error('Gateway session checkpoint is invalid.');
    }
    checkpoint[key] = item;
  }
  if (record.reason !== undefined) {
    if (typeof record.reason !== 'string' || record.reason.length > 256) {
      throw new Error('Gateway session checkpoint is invalid.');
    }
    checkpoint.reason = record.reason;
  }
  return checkpoint;
}

function encodeGatewayInput(input: Record<string, unknown>): Record<string, unknown> {
  return encodeValue(input) as Record<string, unknown>;
}

function encodeValue(value: unknown): unknown {
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) {
    return { __chickpeaBinary: 'base64', data: value.toString('base64') };
  }
  if (value instanceof Uint8Array) {
    let binary = '';
    for (const byte of value) binary += String.fromCharCode(byte);
    return { __chickpeaBinary: 'base64', data: btoa(binary) };
  }
  if (Array.isArray(value)) return value.map(encodeValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .map(([key, child]) => [key, encodeValue(child)]));
  }
  return value;
}

async function parseGatewayAttachmentResponse(
  response: Response,
  expected: {
    requestId: string;
    fileId: string;
    maxBytes: number;
    accept: readonly GatewayAttachmentRepresentation[];
  },
): Promise<GatewayAttachmentRead> {
  const invalid = (code: string): never => {
    void response.body?.cancel();
    throw new SlackTransportError(GATEWAY_ATTACHMENT_OPERATION, code);
  };
  if (response.headers.get('x-chickpea-protocol-version') !==
      String(CHICKPEA_GATEWAY_PROTOCOL_VERSION)) {
    return invalid('attachment_protocol_mismatch');
  }
  if (response.headers.get('x-chickpea-request-id') !== expected.requestId) {
    return invalid('attachment_request_mismatch');
  }
  if (response.headers.get('x-chickpea-file-id') !== expected.fileId) {
    return invalid('attachment_file_mismatch');
  }
  if (response.headers.get('x-chickpea-complete') !== 'true') {
    return invalid('attachment_incomplete');
  }

  const encodedFilename = response.headers.get('x-chickpea-filename');
  let filename: string;
  try {
    filename = decodeGatewayFilename(encodedFilename);
  } catch {
    return invalid('invalid_attachment_filename');
  }
  // Only a representation the caller asked for, so a faulty gateway cannot
  // hand a zip to a reader that expects text, images or PDFs.
  const representation = response.headers.get('x-chickpea-representation');
  if (!representation ||
      !(expected.accept as readonly string[]).includes(representation)) {
    return invalid('invalid_attachment_representation');
  }
  const contentType = response.headers.get('content-type');
  if (!contentType || contentType.length > 128 ||
      !/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(contentType) ||
      (representation === 'zip_original' && contentType !== 'application/zip')) {
    return invalid('invalid_attachment_content_type');
  }
  // content-length is hop-sensitive: workerd can transparently decompress a
  // Worker-to-Worker response and remove it. The gateway-owned header remains
  // stable across that hop and is still checked against the bounded body.
  const rawContentLength = response.headers.get('x-chickpea-content-length');
  if (!rawContentLength || !/^(0|[1-9][0-9]*)$/.test(rawContentLength)) {
    return invalid('invalid_attachment_content_length');
  }
  const contentLength = Number(rawContentLength);
  if (!Number.isSafeInteger(contentLength) || contentLength > expected.maxBytes) {
    return invalid('attachment_byte_limit_exceeded');
  }
  const bytes = await boundedResponseBytes(
    response,
    expected.maxBytes,
    GATEWAY_ATTACHMENT_OPERATION,
    contentLength,
  );
  if (bytes.byteLength !== contentLength) {
    throw new SlackTransportError(
      GATEWAY_ATTACHMENT_OPERATION,
      'attachment_content_length_mismatch',
    );
  }
  return {
    fileId: expected.fileId,
    filename,
    representation: representation as GatewayAttachmentRepresentation,
    contentType,
    bytes,
  };
}

function decodeGatewayFilename(value: string | null): string {
  if (!value || value.length > 1_024 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error('invalid filename');
  }
  const base64 = value.replaceAll('-', '+').replaceAll('_', '/');
  const padded = base64.padEnd(Math.ceil(base64.length / 4) * 4, '=');
  const binary = atob(padded);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  if (bytesToBase64Url(bytes) !== value) throw new Error('non-canonical filename');
  const filename = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (!filename || Array.from(filename).length > 256 || /[\p{Cc}\p{Cf}]/u.test(filename)) {
    throw new Error('unsafe filename');
  }
  return filename;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes)
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

function isGatewayId(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/.test(value);
}

async function boundedResponseText(
  response: Response,
  maximumBytes: number,
  operation = 'gateway.request',
): Promise<string> {
  return new TextDecoder('utf-8', { fatal: true }).decode(
    await boundedResponseBytes(response, maximumBytes, operation),
  );
}

async function boundedResponseBytes(
  response: Response,
  maximumBytes: number,
  operation: string,
  expectedBytes?: number,
): Promise<Uint8Array> {
  // `content-length` is hop-sensitive here (see the attachment reader above), so
  // the declared length is deliberately not consulted.
  return readBoundedBytes(response, {
    maxBytes: maximumBytes,
    onOversize: () => new SlackTransportError(operation, 'gateway_response_too_large'),
    onExpectedBytesExceeded: () =>
      new SlackTransportError(operation, 'attachment_content_length_mismatch'),
    checkContentLength: false,
    expectedBytes,
  });
}

function requestId(prefix = 'request'): string {
  return `${prefix}_${globalThis.crypto.randomUUID().replaceAll('-', '')}`;
}

function requireReturnUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new Error('Gateway return URL must be HTTPS.');
  }
  return url.toString();
}

function valueRecord(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(message);
  return value as Record<string, unknown>;
}

function requiredGatewayString(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 512) {
    throw new Error('Gateway OIDC proof is invalid.');
  }
  return value;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 32_768) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32_768));
  }
  return btoa(binary);
}
