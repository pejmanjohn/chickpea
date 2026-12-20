import { engineEnrolled } from '../config/installation-admission.ts';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { chooseFirstStart } from '../agents/early-submission.ts';
import type { RuntimePlanV2 } from '../agents/runtime-plan.ts';
import type { Submission } from '../agents/submission-digest.ts';
import { agentReadsHistory, slackTurnSubmissionId, serializeSlackTurnInput, type EarlyReference, type SlackTurnInputV1 } from '../agents/turn-input.ts';
import { cloudflareWorkerVersionId } from '../config/cloudflare-version.ts';
import { assertInstallationOwnership, deploymentServesManyInstallations, requireInstallationScope } from '../config/installation-scope.ts';
import { tagStateStub } from '../config/state-rpc.ts';
import { opaqueTurnRef } from '../observability/runtime-latency.ts';
import { engineSandboxId, isOccurrenceRef } from '../sandbox/native/engine-config.ts';
import { connectEngine } from '../sandbox/native/engine-connection.ts';
import type { EngineJob, EngineTurnRef } from '../sandbox/native/engine-contract.ts';
import { legacyEngine, specs } from '../sandbox/native/engine-spec.ts';
import type { PromptSlackAgentInput } from './flue-dispatch.ts';

// The engine enforces the state deadline. Allow its existing five-second
// skew margin before an independent runner clock attempts cleanup.
const CLOCK_MARGIN_MS = 5_000;

async function within<T>(promise: Promise<T>, ms: number) {
  const expired = Promise.withResolvers<undefined>();
  const timer = setTimeout(expired.resolve, ms);
  try { return await Promise.race([promise, expired.promise]); }
  finally { clearTimeout(timer); }
}

function identity(env: PromptSlackAgentInput['env'], plan: RuntimePlanV2, turnJobId: string, instanceId: string, flueSubmissionId: string) {
  if (isOccurrenceRef(turnJobId) || plan.runtimeModelRoute?.source !== 'native_engine' || !plan.actorMembershipId) throw new Error('Missing engine route.');
  assertInstallationOwnership(plan.installation, env);
  const { engine } = plan.runtimeModelRoute;
  const turn: EngineTurnRef = {
    turnJobId, instanceId, flueSubmissionId, agentId: plan.agentId, ownerMembershipId: plan.actorMembershipId,
    ...(engine === legacyEngine ? {} : { engine }), apiModel: plan.model.slice(specs[engine].provider.length),
  };
  const hostId = engineSandboxId(turnJobId, requireInstallationScope(env)?.installationId);
  function job(early: EarlyReference): EngineJob {
    return { hostId, instanceId, submissionId: early.executionId, expiresAt: early.expiresAt,
      generation: 1, model: plan.model, harness: engine, fundingId: turn.ownerMembershipId };
  }
  return { turn, hostId, engine, job };
}

/** Negotiate against the blank process before dropping any visible Slack rows. */
export async function readsHistory(env: PromptSlackAgentInput['env'], plan: RuntimePlanV2, turnJobId: string, instanceId: string) {
  try {
    const { CHICKPEA_SLACK_AGENT_BINDING } = await import('./bounded-agent-observation.ts');
    if (!await agentReadsHistory(env, CHICKPEA_SLACK_AGENT_BINDING, instanceId, turnJobId)) return false;
    const { turn, engine, hostId } = identity(env, plan, turnJobId, instanceId, await slackTurnSubmissionId(instanceId, turnJobId));
    const result = await within(connectEngine(env, hostId).engineLink({
      op: 'prepare', turn, engine, readyBy: Date.now() + 15_000,
    }), 15_000);
    return result?.ok && result.history === true;
  } catch {
    return false;
  }
}

export async function releaseEarly(env: PromptSlackAgentInput['env'], plan: RuntimePlanV2,
  { turnJobId, instanceId, submissionId, early }: import('../config/engine-authority.ts').EngineStart, mode: 'stop' | 'failed' | 'unattached' = 'failed') {
  const stop = mode === 'stop';
  const { turn, hostId, job } = identity(env, plan, turnJobId, instanceId, submissionId);
  try {
    const release = async (fence: boolean) => connectEngine(env, hostId).engineLink({ op: 'release', turn, first: job(early),
      opened: [early.executionId], ...(fence ? { stop: true } : {}), ...(mode === 'unattached' ? { unattachedOnly: true } : {}) });
    // A previous companion rejects the extra field. Its exact release
    // still revokes the grant. Flue's separate abort remains in force.
    const result = await within((async () => {
      const first = await release(stop).catch(() => release(stop)).catch(() => undefined);
      if (stop && !first?.ok) return release(false);
      return first;
    })(), 6000).catch(() => undefined);
    if (!result?.ok) {
      console.warn({ event: 'chickpea.native_engine.release_unconfirmed' });
      return;
    }
    if (result.spent) {
      const { recordOrphanRequest } = await import('../config/model-access.ts');
      const { usageInstallationId } = await import('../usage/model-requests.ts');
      const report = result.report?.state !== 'unknown' ? result.report : undefined;
      const usage = report?.usage;
      await recordOrphanRequest(env, {
        requestId: early.executionId, attemptId: early.executionId, runId: submissionId, agentId: plan.agentId,
        installationId: usageInstallationId(env), provider: job(early).harness, model: turn.apiModel,
        purpose: 'reply', fundingSource: 'customer', outcome: stop ? 'stopped' : 'error', finishedAt: Date.now(),
        inputTokens: usage?.input ?? 0, outputTokens: { total: usage?.output ?? 0, reasoning: null }, cacheReadTokens: usage?.cacheRead ?? 0,
        cacheWriteTokens: { total: usage?.cacheWrite ?? 0, oneHour: null }, priceUnknownReason: 'price_unknown',
        priceVersionId: null, listPriceUsdMicros: null, providerCostUsdMicros: null,
        providerResponseId: report?.responseId || null, providerServiceTier: null, providerInferenceGeo: null,
      });
    }
  } catch { /* The engine's deadline and alarm own the durable backstop. */ }
}

export async function stageAndStart(input: PromptSlackAgentInput, staged: SlackTurnInputV1,
  plan: RuntimePlanV2, body: Submission | undefined, fresh: boolean, stage: (build?: string) => Promise<string | void>,
  bounds?: Pick<EarlyReference, 'attachBy' | 'expiresAt'>) {
  const { turnJobId, instanceId, submissionId, shadow } = staged;
  if (!shadow || !submissionId || !plan.actorMembershipId) { await stage(); return; }
  const { env, firstStart, state } = input;
  const hosted = deploymentServesManyInstallations(env);
  if (hosted && firstStart && body && fresh) await (await import('../config/engine-authority.ts')).requireEngineAdmission(env);
  const { turn, hostId, engine, job } = identity(env, plan, turnJobId, instanceId, submissionId);
  const link = () => connectEngine(env, hostId);
  const build = cloudflareWorkerVersionId(env);
  const mark = { event: 'chickpea.native_engine.early_start', turnRef: opaqueTurnRef(turnJobId) };
  const probe = async () => {
    try {
      const result = await within(link().engineLink({ op: 'prepare', probe: true, turn, engine, readyBy: Date.now() + 1000 }), 500);
      return result?.ok === true && result.found === 'parked';
    } catch { return false; }
  };
  let member: import('../sandbox/native/engine-contract.ts').EngineMember | undefined;
  let deploymentId: string | undefined;
  let deferred = false;
  let authorityStartAt: number | undefined;
  let authorityEndAt: number | undefined;
  const authorize = async (early: EarlyReference, ordinary = false) => {
    const request = { turnJobId, instanceId, submissionId, early, ...(ordinary ? { ordinary: true as const } : {}) };
    const call = async () => tagStateStub(env).engineStart(request, true);
    const result = await within(call().catch(call), 5000).catch(() => undefined);
    if (!ordinary) authorityEndAt = Date.now();
    if (!result?.ok || !result.value) return false;
    const value = result.value;
    if ('defer' in value) {
      deferred = value.defer === true && !ordinary && !member && engine === 'codex' && !hosted;
      return false;
    }
    if ('installationId' in value || 'member' in value) {
      const scope = 'member' in value ? value.member?.scope.installationId : value.installationId;
      if (!scope || ordinary || !isDeepStrictEqual(value.early, early) ||
          (hosted ? scope !== requireInstallationScope(env)?.installationId : deploymentId && deploymentId !== scope)) return false;
      if (!hosted) deploymentId = scope;
      if (!('member' in value)) return !member;

      if (!value.member || value.member.scope.engine !== engine || value.member.scope.membershipId !== turn.ownerMembershipId ||
          hosted && engine === 'codex') return false;
      if (member && (value.member.contextId !== member.contextId || value.member.scope.installationId !== member.scope.installationId ||
          value.member.scope.membershipId !== member.scope.membershipId)) return false;
      member = value.member;
    } else if ((!ordinary && (member || hosted || deploymentId)) || !isDeepStrictEqual(value, early)) return false;
    return true;
  };
  const candidate = async () => {
    if (!body || !shadow.digests || !firstStart) return;
    await input.executionPrepared;
    if (firstStart.stopped()) return;
    if (!bounds || typeof tagStateStub(env).engineStart !== 'function') return;
    const early: EarlyReference = { executionId: randomUUID(), permit: 1, lastInputAt: shadow.lastInputAt,
      ...bounds, digests: shadow.digests };
    try { serializeSlackTurnInput({ ...staged, early }); }
    catch { return; }
    // Staging is first-write-wins. A due member must stage without an early reference.
    const memberStart = engine === 'codex' && !!env?.CHICKPEA_ENGINE_MEMBER_KEY_ID;
    authorityStartAt = Date.now();
    if (memberStart && !await authorize(early)) {
      if (deferred) return;
      throw new Error('Early engine authority unavailable.');
    }
    state.earlyEngine = true;
    state.earlySubmissionId = submissionId;
    staged.early = early;
    input.pendingStart = {
      cancel: () => releaseEarly(env, plan, { turnJobId, instanceId, submissionId, early }),
      finish: () => {},
    };
    firstStart.register?.(turnJobId, () => releaseEarly(env, plan, { turnJobId, instanceId, submissionId, early }, 'stop'));
    const [allowed, proof] = await Promise.all([memberStart || authorize(early), stage(build)]);
    if (!allowed || firstStart.stopped()) {
      console.info({ ...mark, reason: 'refused', authorityStartAt, authorityEndAt });
      throw new Error('Early engine authority unavailable.');
    }
    return proof;
  };
  // An older state has no transient bounds, even when its RPC proxy
  // synthesizes callable properties for methods that do not exist.
  const reason = await chooseFirstStart(firstStart, plan, shadow.reason,
    !!env && engineEnrolled(env, { agentId: plan.agentId, ownerMembershipId: plan.actorMembershipId, engine }), fresh, probe, bounds ? build : undefined, candidate);
  const early = staged.early;
  if (!early || !input.pendingStart || !body) {
    console.info({ ...mark, reason });
    await stage();
    return;
  }
  if (reason !== 'eligible' || Date.now() >= early.attachBy + CLOCK_MARGIN_MS) {
    // A mixed deployment staged the ordinary payload. Retire the reservation
    // before ordinary authorization. No start or dispatch has been sent yet.
    if (reason === 'eligible' || !await authorize(early, true)) throw new Error('Early engine proof expired.');
    delete state.earlyEngine;
    delete state.earlySubmissionId;
    delete staged.early;
    delete input.pendingStart;
    console.info({ ...mark, reason, authorityStartAt, authorityEndAt });
    return;
  }
  // Staging can outlive the runner's cached answer. This claim can spend before Flue accepts.
  if (member && !await authorize(early)) throw new Error('Early engine authority unavailable.');
  if (hosted) await (await import('../config/engine-authority.ts')).requireEngineAdmission(env);
  const timer = setTimeout(() => void releaseEarly(env, plan, { turnJobId, instanceId, submissionId, early }, 'unattached'),
    Math.max(0, early.attachBy + CLOCK_MARGIN_MS - Date.now()));
  input.pendingStart.finish = () => clearTimeout(timer);
  const { streamAnswer: stream, effort, maxOutputTokens, maxThinkingTokens } = body.signals;
  const command = { kind: 'start' as const, ...(stream ? { streamAnswer: true as const } : {}),
    turn: { instructions: body.instructions, message: body.user, reads: [...body.tools], exactReadHistory: true as const,
      ...(effort ? { effort } : {}), ...(maxOutputTokens ? { maxOutputTokens } : {}),
      ...(maxThinkingTokens ? { maxThinkingTokens } : {}) } };
  console.info({ ...mark, reason, authorityStartAt, authorityEndAt, startSentAt: Date.now() });
  // Dispatch proceeds immediately. Only the consumer observes the execution.
  void link().engineLink({ op: 'claim', turn, ...(deploymentId ? { deploymentId } : {}), ...(member ? { member } : {}), request: { job: job(early), command }, attachBy: early.attachBy }).catch(() => {});
}
