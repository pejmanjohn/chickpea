import { isDeepStrictEqual } from 'node:util';
import type { FlueExecutionContext } from '@flue/runtime';
import { engineAuthorityVia } from '../config/cf-state-proxies.ts';
import { engineAuthorityRequest, requireEngineAdmission, type ScopedEngineDecision } from '../config/engine-authority.ts';
import { verifyHostedSource } from '../config/hosted-source-verifier.ts';
import { hostedClaudeRoute, warmHostedClaude } from '../config/hosted-engine.ts';
import { engineEnrolled, enrollmentRetryAfter } from '../config/installation-admission.ts';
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
  if (!target?.generation || target.instanceId !== instanceId || target.submissionId !== submissionId ||
      !plan.runtimeModel || plan.modelRoute?.payer !== 'workspace-subscription') throw refused();
  const { turnJobId, generation } = target;
  const identity = { turnJobId, instanceId, submissionId };
  const installationId = requireInstallationScope(env)?.installationId;
  if (!installationId || plan.installation?.installationId !== installationId) throw refused();
  let dispatch = 0;
  let ended = false;
  let next: ClaimSource | undefined;
  // The cold claim and its first permit can have the same sequence.
  // Even then the owner must have sealed a new authorization.
  const received = new Set<string>();

  function staged() {
    const active = currentFlueObservationContext();
    const input = readStagedSlackTurnInput(turnJobId);
    return !ended && active?.instanceId === instanceId && active.submissionId === submissionId &&
      active.target?.turnJobId === turnJobId && input?.instanceId === instanceId &&
      input.submissionId === submissionId && !input.early && input.observation?.generation === generation &&
      input.runtimePlan.harnessRevision === plan.harnessRevision && isDeepStrictEqual(input.runtimePlan, plan) &&
      requireInstallationScope(agentObjectEnv() as PlatformEnv)?.installationId === installationId;
  }

  function live() {
    return staged() && hostedClaudeRoute(env, plan) && (!dispatch || Date.now() < dispatch + ENGINE_TURN_MAX_MS);
  }

  // Only an already running Agent can pause for an unanswered host read.
  // No permit or link during the pause. Definite refusals end the attempt.
  async function refresh(by = dispatch + ENGINE_TURN_MAX_MS) {
    if (await warmHostedClaude(env)) return live();
    if (!dispatch || !staged()) return false;
    const delay = engineEnrolled(env, { engine: 'claude-code' })
      ? subscriptionFundingRetryAfter(env) : enrollmentRetryAfter(env, 'anthropic');
    if (delay === undefined || Date.now() + delay >= by) return false;
    await new Promise(resolve => setTimeout(resolve, delay));
    return Date.now() < by && staged() && await warmHostedClaude(env) && live();
  }

  async function check(phase: 'check' | 'permit'): Promise<ScopedEngineDecision> {
    const by = Math.min(Date.now() + 15_000, dispatch ? dispatch + ENGINE_TURN_MAX_MS : Infinity);
    return boundedOwnerWait(async () => {
      if (!staged()) throw refused();
      await requireEngineAdmission(env);
      if (!await refresh(by) || Date.now() >= by) throw refused();
      const reply = await engineAuthorityVia(tagStateStub(env), {
        ...engineAuthorityRequest(identity, plan, plan.actorMembershipId), kind: 'slack_turn',
        hosted: { v: 1, phase, harnessRevision: plan.harnessRevision, nonce: crypto.randomUUID() },
      });
      if (typeof reply === 'string') return reply === 'allowed' ? 'route_changed' : reply;
      if (!await refresh(by) || Date.now() >= by) throw refused();
      if (phase === 'check' && reply.kind === 'checked' && reply.v === 1 && Number.isSafeInteger(reply.dispatchStartedAt) &&
          reply.dispatchStartedAt > 0 && (!dispatch || reply.dispatchStartedAt === dispatch)) {
        dispatch = reply.dispatchStartedAt;
        return 'allowed';
      }
      if (phase !== 'permit' || reply.kind !== 'workspace' || !dispatch || next) throw refused();
      const { source } = reply;
      const binding = plan.modelRoute!.connection!;
      if (!verifyHostedSource(env, source) || source.installationId !== installationId ||
          source.workspaceId !== binding.workspaceId || source.ref !== binding.ref || source.generation !== binding.generation ||
          source.selectionRevision !== binding.selectionRevision || source.expiresAt !== null) throw refused();
      if (received.has(source.proof)) throw refused();
      received.add(source.proof);
      next = source;
      return 'allowed';
    }, by);
  }

  if (await check('check') !== 'allowed' || !live()) throw refused();
  // The interceptor reads the environment directly, never from a copy.
  const access = { env, engineModel: plan.runtimeModel, agentId: plan.agentId,
    runId: submissionId, runKind: 'interactive' as const };
  Object.defineProperty(access, 'env', { enumerable: false });
  Object.freeze(access);
  pending.set(access, Object.freeze({
    ...identity, installationId, dispatch, live, check,
    plan: Object.freeze({ agentId: plan.agentId, model: plan.model, runtimeModel: plan.runtimeModel,
      harnessRevision: plan.harnessRevision, harness: plan.modelRoute.harness }),
    refresh,
    async admitted() { await boundedOwnerWait(() => requireEngineAdmission(env)); },
    takeSource() {
      const source = next;
      next = undefined;
      if (!source || !live() || Date.now() < source.authorizedAt - 1000 ||
          Date.now() >= source.authorizedAt + 15_000) throw refused();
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
  live(): boolean;
  check(phase: 'check' | 'permit'): Promise<ScopedEngineDecision>;
  refresh(): Promise<boolean>;
  admitted(): Promise<void>;
  takeSource(): ClaimSource;
  close(): void;
}

export function takeAttempt(access: AttemptModelAccess, context: FlueExecutionContext) {
  const attempt = pending.get(access);
  pending.delete(access);
  if (!attempt) return;
  if (context.agentName !== CHICKPEA_SLACK_AGENT_NAME || context.instanceId !== attempt.instanceId ||
      context.submissionId !== attempt.submissionId) throw refused();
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
