import { WebAccessUnavailable } from '../slack/agent-failure.ts';
import { isDeepStrictEqual } from 'node:util';
import type { FlueExecutionContext } from '@flue/runtime';
import { engineAuthorityVia } from '../config/cf-state-proxies.ts';
import { engineAuthorityRequest, requireEngineAdmission, type ScopedEngineDecision } from '../config/engine-authority.ts';
import { hostedSourceRefusal, sourceStarted } from '../config/hosted-source-verifier.ts';
import { routeRefusal, warmRefusal } from '../config/hosted-engine.ts';
import { hostedRefusal, type HostedReason, type HostedSite } from '../config/hosted-refusal.ts';
import { engineEnrolled, enrollmentRetryAfter, subscriptionEngines } from '../config/installation-admission.ts';
import { workspaceVendor } from '../config/model-route-record.ts';
import { subscriptionFundingRetryAfter } from '../config/platform-funding.ts';
import { requireInstallationScope } from '../config/installation-scope.ts';
import type { AttemptModelAccess } from '../config/model-access.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { tagStateStub } from '../config/state-rpc.ts';
import { ENGINE_TURN_MAX_MS } from '../sandbox/native/engine-clock.ts';
import type { ClaimSource } from '../sandbox/native/engine-source-contract.ts';
import { currentFlueObservationContext } from '../work/model-invocation.ts';
import { CHICKPEA_SLACK_AGENT_NAME } from './names.ts';
import type { RuntimePlanV2 } from './runtime-plan.ts';
import { agentObjectEnv, readStagedSlackTurnInput } from './turn-input.ts';

const refused = () => new Error('Slack turn access ended.');
const pending = new WeakMap<AttemptModelAccess, HostedAttempt>();

/** The only minted attempt is consumed once, inside the outer Agent operation. */
export async function hostedAccess(env: PlatformEnv, plan: RuntimePlanV2, instanceId: string, submissionId: string) {
  const target = currentFlueObservationContext()?.target;
  function deny(reason: HostedReason) {
    hostedRefusal('lookup', reason, target?.turnJobId, env, submissionId);
    return refused();
  }
  if (!target?.generation) throw deny('generation');
  if (target.instanceId !== instanceId) throw deny('instance');
  if (target.submissionId !== submissionId) throw deny('submission');
  if (!plan.runtimeModel) throw deny('runtime_model');
  if (plan.modelRoute?.payer !== 'workspace-subscription') throw deny('payer');
  if (!workspaceVendor(plan.modelRoute.provider)) throw deny('provider');
  const provider = plan.modelRoute.provider;
  const { turnJobId, generation } = target;
  const identity = { turnJobId, instanceId, submissionId };
  let installationId: string | undefined;
  try { installationId = requireInstallationScope(env)?.installationId; }
  catch (error) {
    hostedRefusal('lookup', 'scope', turnJobId, env, submissionId);
    throw error;
  }
  if (!installationId) throw deny('scope');
  if (plan.installation?.installationId !== installationId) throw deny('installation');
  let dispatch = 0;
  let ended = false;
  let next: ClaimSource | undefined;
  // The cold claim and its first permit can have the same sequence.
  // Even then the owner must have sealed a new authorization.
  const received = new Set<string>();

  // The same refusal can surface during catalog, tool and model interception.
  // Keep the first site per reason for this attempt, including late callbacks.
  const reported = new Set<HostedReason>();
  function report(site: HostedSite, reason: HostedReason): false {
    if (!reported.has(reason)) {
      reported.add(reason);
      hostedRefusal(site, reason, turnJobId, env, submissionId);
    }
    return false;
  }

  function staged(): HostedReason | undefined {
    const active = currentFlueObservationContext();
    const input = readStagedSlackTurnInput(turnJobId);
    if (ended) return 'ended';
    if (active?.instanceId !== instanceId) return 'active_instance';
    if (active.submissionId !== submissionId) return 'active_submission';
    if (active.target?.turnJobId !== turnJobId) return 'active_turn';
    if (!input) return 'stage_missing';
    if (input.instanceId !== instanceId) return 'stage_instance';
    if (input.submissionId !== submissionId) return 'stage_submission';
    if (input.early) return 'early';
    if (input.observation?.generation !== generation) return 'stage_generation';
    if (input.runtimePlan.harnessRevision !== plan.harnessRevision) return 'harness_revision';
    if (!isDeepStrictEqual(input.runtimePlan, plan)) return 'stage_plan';
    if (requireInstallationScope(agentObjectEnv() as PlatformEnv)?.installationId !== installationId) return 'object_scope';
  }

  function liveRefusal(): HostedReason | undefined {
    return staged() ?? routeRefusal(env, plan) ??
      (dispatch && Date.now() >= dispatch + ENGINE_TURN_MAX_MS ? 'expired' : undefined);
  }

  function live() {
    try {
      const reason = liveRefusal();
      return !reason || report('live', reason);
    } catch (error) {
      report('live', 'stage_read');
      throw error;
    }
  }

  // Only an already running Agent can pause for an unanswered host read.
  // Report the terminal result, never an intermediate cache miss.
  async function refreshRefusal(by: number): Promise<HostedReason | undefined> {
    const reason = await warmRefusal(env, provider);
    if (!reason) return liveRefusal();
    if (!dispatch) return reason;
    const invalid = staged();
    if (invalid) return invalid;
    const delay = engineEnrolled(env, { engine: subscriptionEngines[provider] })
      ? subscriptionFundingRetryAfter(env) : enrollmentRetryAfter(env, provider);
    if (delay === undefined || Date.now() + delay >= by) return reason;
    await new Promise(resolve => setTimeout(resolve, delay));
    if (Date.now() >= by) return 'timeout';
    return staged() ?? await warmRefusal(env, provider) ?? liveRefusal();
  }

  async function refresh(site: HostedSite = 'refresh') {
    try {
      const reason = await refreshRefusal(dispatch + ENGINE_TURN_MAX_MS);
      return !reason || report(site, reason);
    } catch (error) {
      report(site, 'stage_read');
      throw error;
    }
  }

  async function check(phase: 'check' | 'permit'): Promise<ScopedEngineDecision> {
    const by = Math.min(Date.now() + 15_000, dispatch ? dispatch + ENGINE_TURN_MAX_MS : Infinity);
    // Only the winning side of the deadline race logs, even if a late RPC settles.
    let reason: HostedReason = 'stage_read';
    function fail(why: HostedReason): never {
      reason = why;
      throw refused();
    }
    async function revalidate() {
      reason = 'stage_read';
      const failure = await refreshRefusal(by);
      if (failure) fail(failure);
      if (Date.now() >= by) fail('timeout');
    }
    try {
      const decision = await boundedOwnerWait(async () => {
        const invalid = staged();
        if (invalid) fail(invalid);
        reason = 'admission';
        await requireEngineAdmission(env);
        await revalidate();
        reason = 'owner_error';
        const reply = await engineAuthorityVia(tagStateStub(env), {
          ...engineAuthorityRequest(identity, plan, plan.actorMembershipId), kind: 'slack_turn',
          hosted: { v: 1, phase, harnessRevision: plan.harnessRevision, nonce: crypto.randomUUID() },
        });
        if (typeof reply === 'string') return reply;
        await revalidate();
        if (phase === 'check') {
          if (reply?.kind !== 'checked') fail('reply_kind');
          if (reply.v !== 1) fail('check_version');
          if (!Number.isSafeInteger(reply.dispatchStartedAt) || reply.dispatchStartedAt <= 0) fail('dispatch_invalid');
          if (dispatch && reply.dispatchStartedAt !== dispatch) fail('dispatch_changed');
          dispatch = reply.dispatchStartedAt;
        } else {
          if (reply?.kind !== 'workspace') fail('reply_kind');
          if (!dispatch) fail('dispatch_invalid');
          if (next) fail('source_pending');
          const { source } = reply;
          const failure = hostedSourceRefusal(env, source, provider, plan.modelRoute!.connection!);
          if (failure) fail(failure);
          if (source.installationId !== installationId) fail('source_installation');
          if (received.has(source.proof)) fail('source_replayed');
          received.add(source.proof);
          if (!await sourceStarted(source, by)) fail('source_future');
          next = source;
        }
      }, by);
      if (decision === undefined) return 'allowed';
      switch (decision) {
        case 'web_unavailable':
          reason = 'web';
          throw new WebAccessUnavailable();
        case 'not_staged': case 'route_changed': case 'not_owner': case 'turn_ended':
        case 'stopped': case 'agent_changed': case 'member_inactive':
          report(phase, decision);
          return decision;
        default:
          report(phase, decision === 'allowed' ? 'untagged' : 'invalid_decision');
          return decision === 'allowed' ? 'route_changed' : decision;
      }
    } catch (error) {
      report(phase, Date.now() >= by ? 'timeout' : reason);
      throw error;
    }
  }

  function denySource(reason: HostedReason) {
    report('source', reason);
    return refused();
  }

  if (await check('check') !== 'allowed' || !live()) throw refused();
  // The interceptor reads the environment directly, never from a copy.
  const access = { env, engineModel: plan.runtimeModel, agentId: plan.agentId,
    runId: submissionId, runKind: 'interactive' as const };
  Object.defineProperty(access, 'env', { enumerable: false });
  Object.freeze(access);
  pending.set(access, Object.freeze({
    ...identity, installationId, dispatch, live, check, report,
    plan: Object.freeze({ agentId: plan.agentId, model: plan.model, runtimeModel: plan.runtimeModel,
      harnessRevision: plan.harnessRevision, harness: plan.modelRoute.harness }),
    refresh,
    async admitted() {
      const by = Date.now() + 15_000;
      try { await boundedOwnerWait(() => requireEngineAdmission(env), by); }
      catch (error) {
        report('admission', Date.now() >= by ? 'timeout' : 'admission');
        throw error;
      }
    },
    takeSource() {
      const source = next;
      next = undefined;
      if (!source) throw denySource('source_missing');
      if (!live()) throw refused();
      if (Date.now() < source.authorizedAt - 1000) throw denySource('source_future');
      if (Date.now() >= source.authorizedAt + 15_000) throw denySource('source_expired');
      return source;
    },
    close() { ended = true; next = undefined; },
  }));
  return access;
}

export interface HostedAttempt {
  turnJobId: string;
  instanceId: string;
  submissionId: string;
  installationId: string;
  plan: Readonly<Pick<RuntimePlanV2, 'agentId' | 'model' | 'harnessRevision'> & {
    runtimeModel: string; harness: string;
  }>;
  dispatch: number;
  report(site: HostedSite, reason: HostedReason): false;
  live(): boolean;
  check(phase: 'check' | 'permit'): Promise<ScopedEngineDecision>;
  refresh(site?: HostedSite): Promise<boolean>;
  admitted(): Promise<void>;
  takeSource(): ClaimSource;
  close(): void;
}

export function takeAttempt(access: AttemptModelAccess, context: FlueExecutionContext) {
  const attempt = pending.get(access);
  pending.delete(access);
  if (!attempt) return;
  const reason = context.agentName !== CHICKPEA_SLACK_AGENT_NAME ? 'agent' :
    context.instanceId !== attempt.instanceId ? 'instance' : context.submissionId !== attempt.submissionId ? 'submission' : undefined;
  if (reason) {
    attempt.report('bind', reason);
    throw refused();
  }
  return attempt;
}

export async function boundedOwnerWait<T>(work: () => Promise<T>, by = Date.now() + 15_000) {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(refused()), Math.max(0, by - Date.now()));
  try {
    const result = await Promise.race([work(), timeout.promise]);
    if (Date.now() >= by) throw refused();
    return result;
  } finally {
    clearTimeout(timer);
  }
}
