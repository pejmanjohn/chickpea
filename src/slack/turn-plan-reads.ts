import { createHash } from 'node:crypto';
import type { StateRpcResult, TagStateRpc } from '../config/state-rpc.ts';
import type { TurnTimeline } from '../observability/turn-timeline.ts';
import { TURN_ENVELOPE_SETTING_KEYS } from '../agents/turn-envelope.ts';
import { WEBSITE_LOGINS_SETTING, websiteLoginStateKey } from '../browser/logins.ts';
import { BROWSER_SETTING_KEYS } from '../browser/settings.ts';
import { GITHUB_SETTING_KEYS } from '../config/github-app.ts';
import { deploymentServesManyInstallations } from '../config/installation-scope.ts';
import { providerPrefix } from '../config/model-access.ts';
import { isProviderKeyId, PROVIDER_KEY_IDS } from '../config/provider-key-ids.ts';
import { PROVIDER_KEY_SETTING_KEYS } from '../config/provider-keys.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { tagStateStub } from '../config/state-rpc.ts';
import { TURN_READS_MAX_AGE_MS, TurnReads } from '../config/turn-read-batch.ts';
import type { StateRead } from '../config/turn-reads.ts';
import { timedStateRpc } from '../observability/runtime-latency.ts';
import { opaqueId } from '../work/admission.ts';
import { turnRequestTs } from './thread-context.ts';
import { slackAgentContinuityKey, slackConversationKind } from './thread-key.ts';
import type { PendingTurnJob } from './turn-jobs.ts';

/**
 * The reads a runner's turn makes first while it prepares, as the RPCs its
 * Cf store proxies send: its settings and credentials, the Agent with its
 * memory and Channel grant (memory), the connections, model roles and
 * previous plan (the plan), the thread's recorded context, and its Work run
 * and binding. A read missing here is still read, by its own RPC.
 */
export function turnPlanReads(
  job: PendingTurnJob,
  env: PlatformEnv | undefined,
  bindingId?: string,
): StateRead[] {
  const { turn, assignment } = job;
  const { agentId } = assignment;
  const hosted = deploymentServesManyInstallations(env);
  // Every turn reads the model catalog and what its dispatch freezes (turn-envelope.ts).
  const settingKeys = [...TURN_ENVELOPE_SETTING_KEYS];
  if (!hosted) {
    // A hosted browser comes from the host's access (browser/capability.ts):
    // an installation's stored browser key is never read there.
    settingKeys.push(BROWSER_SETTING_KEYS.apiKey, BROWSER_SETTING_KEYS.projectId);
    // A hosted GitHub App comes from the deployment, not settings.
    settingKeys.push(GITHUB_SETTING_KEYS.appId, GITHUB_SETTING_KEYS.appSlug, GITHUB_SETTING_KEYS.privateKey);
    // A model of a key-backed provider is ready only with a key: its readiness reads them all.
    if (assignment.model && isProviderKeyId(providerPrefix(assignment.model))) {
      settingKeys.push(...PROVIDER_KEY_IDS.map((id) => PROVIDER_KEY_SETTING_KEYS[id]));
    }
  }
  // An Agent granted a website login reads the login catalog, then each login's state.
  const logins = assignment.agent.websiteLogins?.filter((grant) => grant.enabled) ?? [];
  if (logins.length) {
    settingKeys.push(WEBSITE_LOGINS_SETTING, ...logins.map((grant) => websiteLoginStateKey(grant.loginId)));
  }
  const reads: StateRead[] = [
    { method: 'settingGetMany', args: [settingKeys] },
    { method: 'configGetAgent', args: [agentId] },
    { method: 'configGetWorkspaceInstallation', args: [turn.workspaceId] },
    { method: 'memoryExecute', args: [{ kind: 'get_agent_memory', agentId }] },
    { method: 'configGetAgentModelRole', args: [agentId, 'image'] },
    { method: 'configGetWorkspaceModelRole', args: [turn.workspaceId, 'image'] },
    { method: 'configListSlackPublicContext', args: [turn.workspaceId, turn.channelId, turn.threadTs] },
  ];
  if (slackConversationKind(turn) === 'channel') {
    reads.push({ method: 'configListAgentChannelGrants', args: [turn.workspaceId, turn.channelId] });
  }
  if (turn.actorMembershipId) {
    const continuityKey = opaqueId('agent', slackAgentContinuityKey(turn, assignment));
    reads.push(
      { method: 'slackAgentBindingGet', args: [continuityKey] },
      { method: 'configListConnectionAccounts', args: [turn.workspaceId] },
      { method: 'configListAgentConnectionBindings', args: [agentId] },
      {
        method: 'threadRunnerTurn',
        args: [{
          kind: 'getBoundRuntimePlan',
          continuityKey,
          beforeMessageTs: turnRequestTs(turn),
          actorMembershipId: turn.actorMembershipId,
          agentId,
        }],
      },
    );
  }
  if (job.runId) {
    reads.push({ method: 'workExecute', args: [{ kind: 'get_run', runId: job.runId }] });
    if (bindingId) reads.push({ method: 'workExecute', args: [{ kind: 'get_binding', bindingId }] });
  }
  if (hosted) {
    for (const id of PROVIDER_KEY_IDS) reads.push({ method: 'modelCredentialRead', args: [id] });
  }
  return reads;
}

type Answer = StateRpcResult<unknown> | null;
export interface TurnReadBundle {
  version: 1;
  jobId: string;
  at: number;
  answers: Answer[];
}

const MAX_BYTES = 128 * 1024;
function bounded(bundle: TurnReadBundle): boolean {
  const json = JSON.stringify(bundle);
  return json.length <= MAX_BYTES && new TextEncoder().encode(json).length <= MAX_BYTES;
}

/** Local methods only. Never put this payload (which can include credentials) in runner_jobs. */
export async function bundleTurnReads(
  store: Pick<TagStateRpc, 'configReadTurnBatch'>,
  env: PlatformEnv,
  job: PendingTurnJob,
  bindingId?: string,
): Promise<TurnReadBundle | undefined> {
  if (job.attempts !== 0 || job.stop || job.fold || job.dispatchEnvelope || job.turn.managementApprovalProposalId) return;
  const at = Date.now();
  const answers = await store.configReadTurnBatch(job.assignment.agentId, turnPlanReads(job, env, bindingId));
  const bundle = { version: 1 as const, jobId: job.id, at, answers };
  return bounded(bundle) ? bundle : undefined;
}

// Some lists have no aggregate revision. Bind every value (including its
// stored revisions) to the exact query. Never log these private digests.
function versions(reads: StateRead[], answers: Answer[]): string[] {
  return answers.map((answer, i) => answer?.ok
    ? createHash('sha256').update(JSON.stringify([reads[i], answer])).digest('hex')
    : '');
}

function queries(job: PendingTurnJob, env: PlatformEnv, bindingId?: string): StateRead[] {
  return [{ method: 'configGetAgentFunding', args: [job.assignment.agentId] }, ...turnPlanReads(job, env, bindingId)];
}

export async function beginReadVersions(
  store: Pick<TagStateRpc, 'configReadTurnBatch'>,
  env: PlatformEnv,
  job: PendingTurnJob,
  bindingId?: string,
): Promise<string[] | undefined> {
  const fresh = await bundleTurnReads(store, env, job, bindingId);
  return fresh && versions(queries(job, env, bindingId), fresh.answers);
}

function validated(
  job: PendingTurnJob, reads: StateRead[], bundle?: TurnReadBundle, current?: string[],
): Answer[] | undefined {
  if (!bundle || !current?.length || bundle.version !== 1 || bundle.jobId !== job.id ||
      job.attempts !== 0 || job.stop || job.fold || !Number.isFinite(bundle.at) ||
      Math.abs(Date.now() - bundle.at) > TURN_READS_MAX_AGE_MS ||
      !Array.isArray(bundle.answers) || bundle.answers.length !== current.length || !bounded(bundle)) return;
  const prior = versions(reads, bundle.answers);
  // A funding change invalidates the whole batch. Native funding may also
  // carry a binding, with null placeholders before that answer.
  if (!current[0] || current[0] !== prior[0]) return;
  return reads.map((_, i) => current[i] && current[i] === prior[i] ? bundle.answers[i]! : null);
}

/**
 * The turn's reads, its batch sent now; a state store without the batch, or
 * that fails it, answers nothing. Only dispatch preparation ends them before
 * the run, so an attempt that prepares no dispatch gets none:
 *
 * - one that already holds its dispatch envelope (a reattached run, a retry
 *   after preparation), whose settings and credential records would
 *   otherwise stay as read at its start for the whole run;
 * - a management approval, which skips memory and the plan, and which the
 *   state store applies with its own stores: a write this turn's proxies
 *   never see, before the Add key card reads the Agent and its connections.
 */
export function prefetchTurnReads(
  env: PlatformEnv,
  job: PendingTurnJob,
  bindingId?: string,
  timeline?: TurnTimeline,
  bundle?: TurnReadBundle,
  current?: string[],
): TurnReads | undefined {
  if (job.dispatchEnvelope || job.turn.managementApprovalProposalId) return undefined;
  const answered = Promise.resolve().then(async () => {
    const id = job.assignment.agentId;
    const reads = queries(job, env, bindingId);
    const held = validated(job, reads, bundle, current);
    if (timeline && held) timeline.bundleHits = held.filter(Boolean).length;
    const funding = held?.[0];
    const engine = funding?.ok && (funding.value as { kind?: string })?.kind === 'engine';
    const permitted = (read: StateRead) => !engine || read.method === 'slackAgentBindingGet';
    const missing = reads.slice(1).filter((read, i) => permitted(read) && !held?.[i + 1]);
    if (held && (current?.length === 1 || !missing.length)) {
      return reads.map((read, index) => [read, held[index] ?? null] as const);
    }
    const fresh = await timedStateRpc('stateReadBatch', tagStateStub(env).configReadTurnBatch(id, missing));
    if (!Array.isArray(fresh)) return;
    // Never combine an old ordinary grant with a different funding decision.
    const same = held && versions(reads, [fresh[0] ?? null])[0] === current?.[0];
    if (timeline && !same) timeline.bundleHits = 0;
    let next = 1;
    return reads.map((read, i) => {
      if (i === 0) return [read, fresh[0] ?? null] as const;
      if (!permitted(read)) return [read, null] as const;
      if (held?.[i]) return [read, same ? held[i] : null] as const;
      return [read, fresh[next++] ?? null] as const;
    });
  }).catch(() => undefined);
  void answered.then(() => timeline?.mark('stateReadBatch'));
  return new TurnReads(answered);
}
