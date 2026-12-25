import { submissionFields } from '../observability/engine-log.ts';
import { engineSandboxId, occurrenceId, occurrenceRef } from '../sandbox/native/engine-config.ts';
import { installationScopeOf } from './installation-scope.ts';
import type { PlatformEnv } from './state-backend.ts';
import { opaqueTurnRef } from '../observability/runtime-latency.ts';

export type HostedSite = 'lookup' | 'bind' | 'agent' | 'model' | 'tool' | 'refresh' | 'live' |
  'check' | 'permit' | 'source' | 'admission' | 'provider' | 'engine' | 'turn' | 'host' | 'owner_permit';
export type HostedReason =
  | 'capacity' | 'renewal_failed' | 'generation' | 'instance' | 'submission' | 'agent' | 'runtime_model' | 'payer' | 'scope' | 'installation'
  | 'session' | 'task' | 'operation' | 'conversation' | 'no_prompt'
  | 'alternate_authority' | 'alternate_host' | 'relaunch' | 'revision_missing'
  | 'no_cell' | 'no_attempt' | 'compaction' | 'restricted_tool' | 'model_mismatch'
  | 'ended' | 'active_instance' | 'active_submission' | 'active_turn' | 'stage_missing' | 'stage_read'
  | 'stage_instance' | 'stage_submission' | 'early' | 'stage_generation' | 'harness_revision' | 'stage_plan'
  | 'object_scope' | 'unbound' | 'unenrolled' | 'unfunded' | 'expired' | 'timeout' | 'admission' | 'owner_error'
  | 'connection_installation' | 'workspace' | 'web' | 'surface' | 'provider' | 'harness' | 'credential'
  | 'coding' | 'image' | 'runtime_source' | 'runtime_engine' | 'model_pattern' | 'route' | 'catalog'
  | 'not_staged' | 'route_changed' | 'not_owner' | 'turn_ended' | 'stopped' | 'agent_changed' | 'member_inactive'
  | 'untagged' | 'invalid_decision' | 'reply_kind' | 'check_version' | 'dispatch_invalid' | 'dispatch_changed'
  | 'source_pending' | 'source_missing' | 'source_replayed' | 'source_future' | 'source_expired'
  | 'connection_method' | 'connection_unusable' | 'connection_generation' | 'selection_revision'
  | 'connection_ref' | 'connection_endpoint' | 'access_revision' | 'access_missing' | 'access_expiry'
  | 'access_nonce' | 'access_ciphertext' | 'access_open' | 'access_fields' | 'transport_seal' | 'transport_proof'
  | 'owner_installation' | 'owner_organization' | 'owner_workspace' | 'job_status' | 'job_executor'
  | 'job_held' | 'job_recovery' | 'job_settled' | 'turn_source' | 'turn_actor' | 'turn_channel' | 'turn_thread'
  | 'assignment_unavailable' | 'assignment_model' | 'assignment_agent' | 'assignment_workspace'
  | 'assignment_route' | 'assignment_incarnation' | 'dispatch_instance' | 'dispatch_receipt' | 'dispatch_key'
  | 'source_shape' | 'source_installation' | 'source_provider' | 'source_workspace' | 'source_ref'
  | 'source_generation' | 'source_selection' | 'source_expiry' | 'transport_key' | 'source_proof';

// Match linkReference(stub.id) without opening a stub or making an RPC.
// Before binding, fall back to the main trace's hashed turn job, if known.
function reference(env: PlatformEnv | undefined, turnJobId: string | undefined) {
  try {
    const id = installationScopeOf(env)?.installationId;
    const engine = env?.ENGINE as { idFromName?(name: string): unknown } | undefined;
    if (id && turnJobId && engine?.idFromName) {
      return opaqueTurnRef(String(engine.idFromName(engineSandboxId(turnJobId, id))));
    }
  } catch { /* The missing binding may itself be the refusal. */ }
  return opaqueTurnRef(turnJobId) ?? null;
}

export function hostedOccurrenceRefusal(site: HostedSite, reason: HostedReason, id: string, env: PlatformEnv, submissionId?: string) {
  let ref: string | undefined;
  try { ref = occurrenceRef(occurrenceId(id)); } catch { /* Invalid input has no reference. */ }
  return hostedRefusal(site, reason, ref, env, submissionId);
}

export function hostedRefusal(site: HostedSite, reason: HostedReason, turnJobId: string | undefined, env: PlatformEnv | undefined, submissionId?: string) {
  try {
    console.warn({ ...submissionFields(submissionId), event: 'chickpea.native_engine.hosted_refusal', site, reason, turnRef: reference(env, turnJobId) });
  } catch { /* A diagnostic must not replace the refusal. */ }
  return false;
}
