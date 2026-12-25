import { loadCredentialKeyring } from '../slack/credential-keyring.ts';
import { decryptSlackSecretEnvelope, encryptSlackSecretEnvelope } from '../slack/secret-envelope.ts';
import { transportContext, transportProof, transportRing } from './engine-transport-keys.ts';
import { bindingDigest, type ClaimSource, type PictureSource } from '../sandbox/native/engine-source-contract.ts';
import { deploymentServesManyInstallations, requireInstallationScope } from './installation-scope.ts';
import type { TagStateStores } from '../state/tag-state-stores.ts';
import type { PlatformEnv } from './state-backend.ts';
import { resolveOccurrence } from '../routines/engine-execution.ts';
import { occurrencePermit } from './hosted-source-verifier.ts';
import { isWebConversationId } from '../slack/web-conversation-id.ts';
import { hostedOccurrenceAuthority, hostedSlackAuthority, prepareHostedWebCheck, type OccurrenceAuthority, requireEngineAdmission, type EngineAuthorityDecision, type EngineAuthorityRequest, type ScopedEngineDecision } from './engine-authority.ts';
import { currentRefusal, warmRefusal } from './hosted-engine.ts';
import { hostedOccurrenceRefusal, hostedRefusal, type HostedReason } from './hosted-refusal.ts';
import { validClaudeToken } from './engine-credential.ts';
import { renew, type RenewalOptions } from './workspace-renewal.ts';
import { matchesConnection, workspaceVendor } from './model-routing.ts';
import { readConnectionInTransaction, readWorkspaceConnection, sameConnectionGeneration, workspaceRing, workspaceSealContext, type ConnectionBinding, type ConnectionStore } from './workspace-connection-record.ts';

export { verifyRejection } from './engine-transport-keys.ts';

// State owner only. Recheck the frozen authority on both sides of asynchronous cryptography.
export function issueSource(store: ConnectionStore, expected: ConnectionBinding): Promise<ClaimSource>;
export function issueSource(store: ConnectionStore, expected: ConnectionBinding, requestDigest: string): Promise<PictureSource>;
export async function issueSource(store: ConnectionStore, expected: ConnectionBinding, requestDigest?: string): Promise<ClaimSource | PictureSource> {
  const picture = requestDigest === undefined ? undefined : { requestDigest, permit: crypto.randomUUID() };
  const { vendor, installationId, workspaceId, ref, generation, revision: selectionRevision, accessRevision: revision } = expected;
  if (deploymentServesManyInstallations(store.env) || expected.method !== 'subscription' ||
      !selectionRevision || !generation || !revision || !ref) throw new Error('invalid_engine_binding');
  const transport = transportRing(store.env);
  const read = () => readWorkspaceConnection(store, vendor, expected);
  const current = read();
  if (!current.usable || !current.envelope) throw new Error('invalid_engine_binding');
  const fields = await decryptSlackSecretEnvelope(workspaceRing(loadCredentialKeyring(store.env), 'access', store.env),
    workspaceSealContext(current, 'access', generation, revision), current.envelope);
  const expiresAt = current.expiresAt ?? null;
  if (expiresAt === null ? !fields.token || Object.keys(fields).length !== 1 :
    !fields.accountId || !fields.accessToken || fields.expiresAt !== String(expiresAt) || Object.keys(fields).length !== 3) {
    throw new Error('invalid_engine_access');
  }
  const identity = { installationId, workspaceId, provider: vendor, ref, generation, revision, selectionRevision };
  const accessEnvelope = await encryptSlackSecretEnvelope(transport, transportContext(identity, picture), fields);
  const live = read();
  if (!live.usable || !live.envelope || live.envelope.ciphertext !== current.envelope.ciphertext ||
      live.envelope.nonce !== current.envelope.nonce || live.expiresAt !== current.expiresAt) throw new Error('invalid_engine_binding');
  const source = { version: 1, source: 'workspace-subscription', ...identity,
    accessEnvelope: { ...accessEnvelope, keyId: 'transport_v1' }, bindingDigest: bindingDigest(identity),
    expiresAt, authorizedAt: Date.now() } as const;
  if (picture) {
    if (vendor !== 'openai' || !expiresAt) throw new Error('invalid_engine_binding');
    const scoped = { ...source, ...picture, source: 'workspace-picture-v1', provider: vendor, expiresAt } as const;
    return { ...scoped, proof: transportProof(transport, scoped) };
  }
  return { ...source, proof: transportProof(transport, source) };
}

// Explain an already failed comparison without returning the binding to the caller.
function mismatch(live: ConnectionBinding, expected: {
  installationId: string; workspaceId: string; generation: string | null; selectionRevision: string | null;
  ref: string | null; endpointPolicyId: string | null;
}): HostedReason | undefined {
  if (live.installationId !== expected.installationId) return 'connection_installation';
  if (live.workspaceId !== expected.workspaceId) return 'workspace';
  if (live.generation !== expected.generation) return 'connection_generation';
  if (live.revision !== expected.selectionRevision) return 'selection_revision';
  if (live.ref !== expected.ref) return 'connection_ref';
  if (live.endpointPolicyId !== expected.endpointPolicyId) return 'connection_endpoint';
}

// The only hosted issuer. Its caller supplies neither a binding nor an
// authorization callback. Never carry an open transaction across a wait.
export async function hostedSource(stores: TagStateStores, env: PlatformEnv,
  request: EngineAuthorityRequest | OccurrenceAuthority, options: RenewalOptions): Promise<ScopedEngineDecision> {
  let stage: HostedReason = 'scope';
  const unavailable = request.kind === 'occurrence' ? 'turn_ended' : 'route_changed';
  function deny(reason: HostedReason, decision: Exclude<EngineAuthorityDecision, 'allowed'> | 'renewal_failed' = 'route_changed') {
    if (request.kind === 'occurrence') hostedOccurrenceRefusal('owner_permit', reason, request.occurrenceId, env, request.submissionId);
    if (request.kind === 'slack_turn' && request.hosted?.phase === 'permit') hostedRefusal('owner_permit', reason, request.turnJobId, env, request.submissionId);
    return decision;
  }
  try { return await issue(); }
  catch { return deny(stage, unavailable); }

  async function issue(): Promise<ScopedEngineDecision> {
    const installationId = requireInstallationScope(env)?.installationId;
    if (!installationId || request.kind !== 'occurrence' && (request.kind !== 'slack_turn' || request.hosted?.v !== 1)) return deny('scope');
    if (request.kind === 'occurrence' && request.nonce !== undefined &&
        (typeof request.nonce !== 'string' || !/^[a-f0-9-]{36}$/.test(request.nonce))) return deny('scope');
    const store = { db: stores.config.db, settings: stores.settings, identity: stores.identity, env };
    const by = Date.now() + 15_000;
    stage = 'connection_unusable';
    const occurrence = request.kind === 'occurrence' && resolveOccurrence(stores.routines, request);
    if (occurrence === 'stopped') return deny('stopped', 'stopped');
    const plan = request.kind === 'occurrence'
      ? occurrence && occurrence.plan
      : stores.turnJobs.getFrozenRuntimePlan(request.turnJobId)?.runtimePlan;
    const provider = plan && plan.modelRoute?.provider;
    if (!provider) return deny('not_staged', 'not_staged');
    if (!workspaceVendor(provider)) return deny('provider');
    let selected = readWorkspaceConnection(store, provider);
    if (selected.method !== 'subscription') return deny('connection_method');
    if (!selected.usable && !(selected.expiresAt && selected.expiresAt <= Date.now())) return deny('connection_unusable');
    // A late admission answer cannot resume this issue.
    stage = 'admission';
    const timeout = Promise.withResolvers<false>();
    const timer = setTimeout(() => timeout.resolve(false), Math.max(0, by - Date.now()));
    try {
      if (await Promise.race([requireEngineAdmission(env), timeout.promise]) === false) return deny('timeout', unavailable);
    } finally {
      clearTimeout(timer);
    }
    stage = 'web';
    const access = request.kind === 'slack_turn' && isWebConversationId(plan.conversation.channelId)
      ? await prepareHostedWebCheck(stores, env, request.turnJobId, { instanceId: request.instanceId, phase: request.hosted!.phase, by })
      : undefined;
    if (access === 'web_unavailable') return access;
    const web = access;
    function decide(allowExpired = false) {
      stage = 'owner_error';
      const authority = request.kind === 'occurrence' ? hostedOccurrenceAuthority(stores, request, env)
        : hostedSlackAuthority(stores, request, env, web);
      if ('decision' in authority) return deny(authority.reason, authority.decision);
      stage = 'connection_unusable';
      const view = readConnectionInTransaction(store, selected.vendor, selected);
      const expired = allowExpired && view.expiresAt && view.expiresAt <= Date.now() &&
        sameConnectionGeneration(view, selected) && view.accessRevision === selected.accessRevision;
      if (!view.usable && !expired) {
        if (view.method !== selected.method) return deny('connection_method');
        const changed = mismatch(view, { ...selected, selectionRevision: selected.revision });
        if (changed) return deny(changed);
        return deny(view.accessRevision !== selected.accessRevision ? 'access_revision' : 'connection_unusable');
      }
      if (!view.envelope && !expired) return deny('access_missing');
      if (view.expiresAt !== selected.expiresAt) return deny('access_expiry');
      if (view.installationId !== installationId) return deny('connection_installation');
      const route = authority.plan.modelRoute!;
      if (!matchesConnection(route, view)) return deny(route.connection && mismatch(view, route.connection) || 'route');
      if (Date.now() >= by) return deny('timeout', unavailable);
      const reason = currentRefusal(env, selected.vendor);
      if (reason) return deny(reason);
      return { ...authority, envelope: view.envelope };
    }
    stage = 'owner_error';
    const cold = await warmRefusal(env, provider);
    if (cold) return deny(cold);
    const first = store.db.transaction(() => decide(true));
    if (typeof first === 'string') return first;
    if (request.kind === 'slack_turn' && request.hosted?.phase === 'check') return { kind: 'checked', v: 1, dispatchStartedAt: first.dispatchStartedAt };
    // Reads and tool continuations need current authority but no credential.
    if (request.kind === 'occurrence' && !request.nonce) return 'allowed';
    let initial = first;
    if (selected.expiresAt && selected.expiresAt <= Date.now() + 86_400_000) {
      const live = () => store.db.transaction(() => {
        const current = decide(true);
        return typeof current !== 'string' && current.dispatchStartedAt === first.dispatchStartedAt;
      });
      await renew(store, selected, options, live, { by, submissionId: request.submissionId, turnJobId: request.kind === 'occurrence' ? request.occurrenceId : request.turnJobId });
      const current = readWorkspaceConnection(store, provider);
      if (!sameConnectionGeneration(current, selected)) return deny(request.kind === 'occurrence' ? 'connection_generation' : 'access_expiry');
      if (Date.now() >= by) return deny('timeout', unavailable);
      if (!current.expiresAt || current.expiresAt <= Date.now() + 300_000) {
        return request.kind === 'occurrence' ? deny('renewal_failed', 'renewal_failed') : deny('access_expiry');
      }
      selected = current;
      const refreshed = store.db.transaction(decide);
      if (typeof refreshed === 'string') return refreshed;
      if (refreshed.dispatchStartedAt !== first.dispatchStartedAt) return deny('dispatch_changed');
      initial = refreshed;
    }
    const { envelope } = initial;
    if (!envelope) return deny('access_missing');
    const expiresAt = selected.expiresAt ?? null;
    const { workspaceId, ref, generation, revision: selectionRevision, accessRevision: revision } = selected;
    if (!generation) return deny('connection_generation');
    if (!selectionRevision) return deny('selection_revision');
    if (!revision) return deny('access_revision');
    if (!ref) return deny('connection_ref');
    const live = () => {
      const current = decide();
      if (typeof current === 'string') return current;
      if (current.dispatchStartedAt !== initial.dispatchStartedAt) return deny('dispatch_changed');
      if (current.envelope?.nonce !== envelope.nonce) return deny('access_nonce');
      if (current.envelope.ciphertext !== envelope.ciphertext) return deny('access_ciphertext');
      return 'allowed';
    };
    stage = 'access_open';
    const fields = await decryptSlackSecretEnvelope(workspaceRing(loadCredentialKeyring(env), 'access', env),
      workspaceSealContext(selected, 'access', generation, revision), envelope);
    if (provider === 'anthropic' ? !validClaudeToken(fields.token) || Object.keys(fields).length !== 1 :
        !fields.accountId || !fields.accessToken || fields.expiresAt !== String(expiresAt) || Object.keys(fields).length !== 3) {
      return deny('access_fields');
    }
    stage = 'owner_error';
    const afterOpen = await warmRefusal(env, provider);
    if (afterOpen) return deny(afterOpen);
    const checked = store.db.transaction(live);
    if (checked !== 'allowed') return checked;
    const identity = { installationId, workspaceId, provider, ref, generation, revision, selectionRevision };
    stage = 'transport_key';
    const transport = transportRing(env);
    stage = 'transport_seal';
    const accessEnvelope = await encryptSlackSecretEnvelope(transport, transportContext(identity), fields);
    stage = 'owner_error';
    const afterSeal = await warmRefusal(env, provider);
    if (afterSeal) return deny(afterSeal);
    return store.db.transaction(() => {
      const authorizedAt = Date.now();
      const final = live();
      if (final !== 'allowed') return final;
      stage = 'transport_proof';
      const source = { version: 1, source: 'workspace-subscription', ...identity,
        accessEnvelope: { ...accessEnvelope, keyId: 'transport_v1' }, bindingDigest: bindingDigest(identity),
        expiresAt, authorizedAt } as const;
      const proof = transportProof(transport, source);
      return { kind: 'workspace', source: { ...source, proof },
        ...(occurrence && request.kind === 'occurrence' && request.nonce
          ? { occurrenceProof: occurrencePermit(transport.proof, proof, request.nonce, occurrence.target, occurrence.plan.modelRoute!) } : {}) };
    });
  }
}
