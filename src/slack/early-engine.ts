import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { chooseFirstStart } from '../agents/early-submission.ts';
import type { RuntimePlanV2 } from '../agents/runtime-plan.ts';
import type { Submission } from '../agents/submission-digest.ts';
import { serializeSlackTurnInput, type EarlyReference, type SlackTurnInputV1 } from '../agents/turn-input.ts';
import { deploymentServesManyInstallations } from '../config/installation-scope.ts';
import { tagStateStub } from '../config/state-rpc.ts';
import { currentRequestOffersProgressiveStreaming, parseCurrentRequestEnvelope } from '../memory/tool-policy.ts';
import { opaqueTurnRef } from '../observability/runtime-latency.ts';
import { ENGINE_TURN_MAX_MS } from '../sandbox/native/daemon-protocol.ts';
import { engineSandboxId } from '../sandbox/native/engine-config.ts';
import { connectEngine } from '../sandbox/native/engine-connection.ts';
import type { EngineJob, EngineTurnRef } from '../sandbox/native/engine-contract.ts';
import { legacyEngine, specs } from '../sandbox/native/engine-spec.ts';
import { answerReleaseSetting } from './answer-release-setting.ts';
import type { PromptSlackAgentInput } from './flue-dispatch.ts';

// A parked process already passed proof. Allow the full eight-second claim RPC
// plus two seconds for staging and the first render. The durable alarm survives eviction.
const ATTACH_MS = 10_000;

async function within<T>(promise: Promise<T>, ms: number) {
  const expired = Promise.withResolvers<undefined>();
  const timer = setTimeout(expired.resolve, ms);
  try { return await Promise.race([promise, expired.promise]); }
  finally { clearTimeout(timer); }
}

function identity(plan: RuntimePlanV2, turnJobId: string, instanceId: string, flueSubmissionId: string) {
  if (plan.runtimeModelRoute?.source !== 'native_engine' || !plan.actorMembershipId) throw new Error('Missing engine route.');
  const { engine } = plan.runtimeModelRoute;
  const turn: EngineTurnRef = {
    turnJobId, instanceId, flueSubmissionId, agentId: plan.agentId, ownerMembershipId: plan.actorMembershipId,
    ...(engine === legacyEngine ? {} : { engine }), apiModel: plan.model.slice(specs[engine].provider.length),
  };
  const hostId = engineSandboxId(turnJobId);
  function job(early: EarlyReference): EngineJob {
    return { hostId, instanceId, submissionId: early.executionId, expiresAt: early.expiresAt,
      generation: 1, model: plan.model, harness: engine, fundingId: turn.ownerMembershipId };
  }
  return { turn, hostId, engine, job };
}

export async function releaseEarly(env: PromptSlackAgentInput['env'], plan: RuntimePlanV2,
  { turnJobId, instanceId, submissionId, early }: import('../config/engine-authority.ts').EngineStart, unattachedOnly = false) {
  const { turn, hostId, job } = identity(plan, turnJobId, instanceId, submissionId);
  try {
    await within(connectEngine(env, hostId).engineLink({ op: 'release', turn, first: job(early),
      opened: [early.executionId], ...(unattachedOnly ? { unattachedOnly: true } : {}) }), 6000);
  } catch { /* The engine's deadline and alarm own the durable backstop. */ }
}

export async function startBeforeStage(input: PromptSlackAgentInput, staged: SlackTurnInputV1,
  plan: RuntimePlanV2, body: Submission | undefined, fresh: boolean) {
  const { turnJobId, instanceId, submissionId, shadow } = staged;
  if (!shadow || !submissionId || !plan.actorMembershipId) return;
  const { env, firstStart, state } = input;
  const { turn, hostId, engine, job } = identity(plan, turnJobId, instanceId, submissionId);
  const link = () => connectEngine(env, hostId);
  const reason = await chooseFirstStart(firstStart, plan, shadow.reason,
    !!env && !deploymentServesManyInstallations(env), fresh, async () => {
      try {
        const probe = await within(link().engineLink({ op: 'prepare', probe: true, turn, engine, readyBy: Date.now() + 1000 }), 500);
        return probe?.ok === true && probe.found === 'parked';
      } catch { return false; }
    });
  const mark = { event: 'chickpea.native_engine.early_start', turnRef: opaqueTurnRef(turnJobId), reason };
  if (reason !== 'eligible' || !firstStart || !body || !shadow.digests) return console.info(mark);
  await input.executionPrepared;
  if (firstStart.stopped()) throw new Error('Turn stopped before start.');
  const authorityStartAt = Date.now();
  const early: EarlyReference = { executionId: randomUUID(), permit: 1, lastInputAt: shadow.lastInputAt,
    attachBy: authorityStartAt + ATTACH_MS, expiresAt: authorityStartAt + ENGINE_TURN_MAX_MS, digests: shadow.digests };
  // Size failure is still safe to fall back from before committing authority.
  try { serializeSlackTurnInput({ ...staged, early }); }
  catch { return console.info({ ...mark, reason: 'size' }); }
  const request = { turnJobId, instanceId, submissionId, early };
  const first = job(early);
  const release = (unattachedOnly = false) => releaseEarly(env, plan, request, unattachedOnly);
  // No uncertain outcome can enable an ordinary start. Only retry the same owner and UUID.
  state.earlyEngine = true;
  const authorize = () => tagStateStub(env).engineStart(request);
  const result = await within(authorize().catch(authorize), 5000).catch(() => undefined);
  const authorityEndAt = Date.now();
  if (!result?.ok || !isDeepStrictEqual(result.value, early) || firstStart.stopped() || authorityEndAt >= early.attachBy) {
    console.info({ ...mark, reason: 'refused', authorityStartAt, authorityEndAt });
    await release();
    throw new Error('Early engine authority unavailable.');
  }
  staged.early = early;
  const timer = setTimeout(() => void release(true), Math.max(0, early.attachBy - Date.now()));
  input.pendingStart = {
    cancel: () => release(),
    finish: () => clearTimeout(timer),
  };
  firstStart.register?.(turnJobId, input.pendingStart.cancel);
  const stream = !!answerReleaseSetting(env) && currentRequestOffersProgressiveStreaming(parseCurrentRequestEnvelope(input.message));
  const command = { kind: 'start' as const, ...(stream ? { streamAnswer: true as const } : {}),
    turn: { instructions: body.instructions, message: body.user, reads: [...body.tools], exactReadHistory: true as const } };
  console.info({ ...mark, authorityStartAt, authorityEndAt, startSentAt: Date.now() });
  // The other sender can win or recover a lost ACK. Never poll, retry or consume progress here.
  void link().engineLink({ op: 'claim', turn, request: { job: first, command }, attachBy: early.attachBy }).catch(() => {});
}
