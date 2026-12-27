/**
 * The trusted lookup that binds each Flue attempt to its run's model access.
 *
 * The model-access interceptor (config/model-access.ts) calls it at every
 * top-level agent operation, before the attempt's first model call, with
 * only Flue's coordinates `(agentName, instanceId, submissionId)`. The run is
 * found in state the host persisted when it dispatched: a Slack turn through
 * its TurnJob (the `matchFlueObservation` match) and the plan staged beside
 * the thread's instance; a routine occurrence through its persisted dispatch;
 * a test run through its run row, only while the run is live.
 * Nothing model-visible or tool-supplied is consulted. The sandbox factory is
 * not a binding point: Flue runs it outside the agent operation when it
 * reconciles a resumed attempt.
 *
 * A Slack, routine or test attempt whose run is not found fails closed: every turn
 * is staged before its dispatch, and every occurrence persists its dispatch
 * before it starts, so a miss means the lookup broke or the run settled.
 *
 * The coding worker has no persisted run of its own; its requests belong to
 * the run that delegated the task. Before each dispatch the coordinator
 * stages that run in the worker's object under the submission the dispatch
 * runs as (coding-worker-staging.ts), and this lookup reads it back for the
 * attempt's own submission. On a deployment serving many installations the
 * coordinator also stages the worker's version 2 binding, carrying the
 * credential its plan froze for the coding model; a worker without one
 * fails closed. The binding decides whose key is used, so a submission
 * dispatched before its run was staged (one Flue re-drives across a deploy)
 * still runs, under its own submission. Standalone binds the installation's
 * current keys.
 *
 * Routine intent has no persisted Agent binding. Refuse it until one exists.
 */
import { hostedRefusal } from '../config/hosted-refusal.ts';
import { retiredModel, retiredPlan } from '../config/retired-model.ts';
import { turnSelections } from './turn-selections.ts';
import { workspaceVendor } from '../config/model-route-record.ts';
import { engineBound, enginesConfigured } from '../config/installation-admission.ts';
import type { FlueExecutionContext } from '@flue/runtime';

import {
  CHICKPEA_CODING_WORKER_AGENT_NAME,
  CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME,
  CHICKPEA_ROUTINE_INTENT_AGENT_NAME,
  CHICKPEA_SLACK_AGENT_NAME,
  CHICKPEA_TEST_TURN_AGENT_NAME,
} from './names.ts';
import {
  readStagedCodingWorkerBinding,
  readStagedCodingWorkerRun,
  type StagedCodingWorkerRun,
} from './coding-worker-staging.ts';
import { parseRoutineExecutionInitialData } from './routine-execution-data.ts';
import {
  assertRuntimePlanInstallation,
  deriveRuntimePlanInstanceId,
  parseRuntimePlanV2,
  type RuntimePlanModelCredentialV3,
  type RuntimePlanV2,
} from './runtime-plan.ts';
import { readStagedSlackTurnInput } from './turn-input.ts';
import {
  codingWorkerInstallationId,
  codingWorkerInstanceId,
  type CodingWorkerBinding,
} from '../sandbox/coding-worker-binding.ts';
import {
  frozenModelAccessGrant,
  installationModelAccessGrant,
  installationModelAccessGrants,
  modelAccessInstallationId,
  providerSetupRequired,
} from '../config/installation-model-access.ts';
import {
  assertInstallationOwnership,
  deploymentServesManyInstallations,
  type InstallationOwnership,
} from '../config/installation-scope.ts';
import {
  ModelAccessError,
  createModelAccessInterceptor,
  modelAccessProviderId,
  providerPrefix,
  type AttemptModelAccess,
} from '../config/model-access.ts';
import {
  getSettingsStore,
  getRoutineStore,
  getSlackStateStore,
  isCloudflareTarget,
  type PlatformEnv,
} from '../config/state-backend.ts';
import { currentFlueObservationContext } from '../work/model-invocation.ts';

export const modelAccessInterceptor = createModelAccessInterceptor({
  lookup: (context) => lookupAttemptModelAccess(context),
  installationGrants: (env, runId, selections) => installationModelAccessGrants(env, runId, undefined, selections),
});

/**
 * `agentEnv`: the attempt's own env (the agent object's scoped env on
 * Cloudflare).
 */
export async function lookupAttemptModelAccess(
  context: FlueExecutionContext,
  agentEnv: () => Promise<PlatformEnv | undefined> = currentPlatformEnv,
  stagedCodingWorkerBinding: (instanceId: string) => Promise<CodingWorkerBinding | undefined> =
    readStagedCodingWorkerBinding,
  stagedCodingWorkerRun: (submissionId: string) => Promise<StagedCodingWorkerRun | undefined> =
    readStagedCodingWorkerRun,
): Promise<AttemptModelAccess> {
  const env = await agentEnv();
  const { instanceId, submissionId } = context;
  let earlyRequestId: string | undefined;
  let envelope: import('./turn-envelope.ts').TurnEnvelopeV1 | undefined;
  let plan: RuntimePlanV2 | undefined;
  switch (context.agentName) {
    case CHICKPEA_SLACK_AGENT_NAME:
      if (instanceId && submissionId) {
        const match = await slackTurnPlan(instanceId, submissionId, env);
        plan = match?.plan;
        envelope = match?.turnEnvelope;
        earlyRequestId = match?.earlyRequestId;
      } else if (deploymentServesManyInstallations(env)) {
        hostedRefusal('lookup', !instanceId ? 'instance' : 'submission', currentFlueObservationContext()?.target?.turnJobId, env, submissionId);
      }
      break;
    case CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME:
      if (instanceId) plan = await routineOccurrencePlan(instanceId, env);
      // A cold Agent isolate has no enrollment cache. Read only its scoped dispatch,
      // then warm and validate the selected provider in scheduledEngineAccess.
      if (!plan && instanceId && submissionId && env &&
          (enginesConfigured(env) || deploymentServesManyInstallations(env) && engineBound(env))) {
        return (await import('../routines/engine-turn.ts')).scheduledEngineAccess(env, instanceId, submissionId);
      }
      break;
    case CHICKPEA_TEST_TURN_AGENT_NAME:
      if (instanceId && submissionId) plan = await testRunPlan(instanceId, submissionId, env);
      break;
    case CHICKPEA_CODING_WORKER_AGENT_NAME: {
      const staged = submissionId ? await stagedCodingWorkerRun(submissionId) : undefined;
      const tools = staged?.tools;
      if (tools && workspaceVendor(tools.provider) && !tools.selections[tools.provider]) {
        throw providerSetupRequired(tools.provider);
      }
      if (!deploymentServesManyInstallations(env)) return staged ? {
        env, runId: staged.runId, agentId: staged.agentId,
        ...(tools ? { toolSelections: tools.selections } : {}),
      } : { env };
      if (!instanceId) break;
      const access = await codingWorkerModelAccess(
        await stagedCodingWorkerBinding(instanceId),
        instanceId,
        staged?.runId ?? submissionId ?? instanceId,
        env,
        tools?.selections,
      );
      if (!staged) console.warn('[chickpea] coding worker submission has no staged run', { submissionId, instanceId });
      return access;
    }
    case CHICKPEA_ROUTINE_INTENT_AGENT_NAME:
      if (deploymentServesManyInstallations(env)) {
        throw new ModelAccessError(
          'provider_not_offered',
          'Routine intent is not offered on a deployment serving many installations.',
        );
      }
      throw new ModelAccessError('scope_missing', 'Routine intent has no persisted Agent funding binding.');
    default:
      return { env };
  }
  if (!plan || !instanceId) {
    throw new ModelAccessError('scope_missing', 'No persisted run binds model access for this attempt.');
  }
  if (retiredPlan(plan)) throw providerSetupRequired('openai', true);
  if (plan.runtimeModelRoute?.source === 'native_engine') {
    if (context.agentName !== CHICKPEA_SLACK_AGENT_NAME) {
      throw new ModelAccessError('scope_missing', 'No persisted run binds model access for this attempt.');
    }
    try {
      assertRuntimePlanInstallation(plan, instanceId);
      assertInstallationOwnership(plan.installation, env);
    } catch (error) {
      if (deploymentServesManyInstallations(env)) {
        hostedRefusal('lookup', 'installation', currentFlueObservationContext()?.target?.turnJobId, env, submissionId);
      }
      throw error;
    }
    const { loadEngineModels } = await import('../model-catalog/refresh.ts');
    const { TurnSettingsView } = await import('./turn-envelope.ts');
    const liveSettings = getSettingsStore(env);
    await loadEngineModels(envelope ? new TurnSettingsView(liveSettings, envelope) : liveSettings, env);
    if (env && deploymentServesManyInstallations(env) && submissionId) {
      return (await import('./hosted-attempt.ts')).hostedAccess(env, plan, instanceId, submissionId);
    }
    const access = (await import('./engine-route.ts')).engineAccess(env, plan, submissionId ?? instanceId);
    return earlyRequestId ? { ...access, earlyRequestId } : access;
  }
  const selections = turnSelections(plan);
  return {
    ...await planModelAccess(plan, instanceId, submissionId ?? instanceId, env),
    ...(plan.modelRoute ? { modelRoute: plan.modelRoute } : selections ? { toolSelections: selections } : {}),
    runKind: context.agentName === CHICKPEA_ROUTINE_EXECUTION_AGENT_NAME ? 'scheduled' : 'interactive',
  };
}

/** A plan's frozen credential as a grant, or the installation's current one when it froze none. */
async function planModelAccess(
  plan: RuntimePlanV2,
  instanceId: string,
  runId: string,
  env: PlatformEnv | undefined,
): Promise<AttemptModelAccess> {
  // The plan, its instance and this env name the same installation (standalone: none).
  assertRuntimePlanInstallation(plan, instanceId);
  return runModelAccess(
    {
      installation: plan.installation,
      runtimeModel: plan.runtimeModel ?? plan.model,
      credential: plan.modelCredential,
      modelRoute: plan.modelRoute,
      agentId: plan.agentId,
    },
    runId,
    env,
  );
}

/**
 * An installation's coding worker runs on the credential its coordinator's
 * plan froze for the coding model. Its binding, its instance's name and this
 * env name the same installation; a version 1 binding names none, so it
 * never runs for an installation of many.
 */
async function codingWorkerModelAccess(
  binding: CodingWorkerBinding | undefined,
  instanceId: string,
  runId: string,
  env: PlatformEnv | undefined,
  selections?: RuntimePlanV2['toolSelections'],
): Promise<AttemptModelAccess> {
  if (!binding) {
    throw new ModelAccessError('scope_missing', 'No staged binding binds model access for this coding worker.');
  }
  if (binding.schemaVersion !== 2 || codingWorkerInstanceId(binding) !== instanceId) {
    throw new ModelAccessError('scope_missing', 'The coding worker binding does not bind this instance.');
  }
  if (codingWorkerInstallationId(instanceId) !== binding.installation.installationId) {
    throw new ModelAccessError('installation_mismatch', 'The coding worker binding belongs to another installation.');
  }
  if (retiredModel(binding.codingModel)) throw providerSetupRequired('openai', true);
  const provider = providerPrefix(binding.codingModel.model);
  // Only a binding without a credential needs a route before grant creation.
  let modelRoute;
  if (!binding.modelCredential && selections && workspaceVendor(provider)) {
    const { toolModelRoute } = await import('../config/model-routing.ts');
    modelRoute = await toolModelRoute(provider, selections, env);
    if (!modelRoute) throw providerSetupRequired(provider);
  }
  const access = await runModelAccess(
    {
      modelRoute,
      installation: binding.installation,
      runtimeModel: binding.codingModel.runtimeModel,
      credential: binding.modelCredential,
      agentId: binding.agentId,
    },
    runId,
    env,
  );
  if (modelRoute) return { ...access, modelRoute };
  return selections ? { ...access, toolSelections: selections } : access;
}

async function runModelAccess(
  run: {
    installation: InstallationOwnership | undefined;
    runtimeModel: string;
    credential: RuntimePlanModelCredentialV3 | undefined;
    modelRoute?: RuntimePlanV2['modelRoute'];
    agentId: string;
  },
  runId: string,
  env: PlatformEnv | undefined,
): Promise<AttemptModelAccess> {
  assertInstallationOwnership(run.installation, env);
  const providerId = modelAccessProviderId(providerPrefix(run.runtimeModel));
  if (!providerId) return { env, deploymentLane: true, agentId: run.agentId, runId };
  const credential = run.credential;
  if (credential && credential.providerId !== providerId) {
    throw new ModelAccessError(
      'provider_mismatch',
      `The run's frozen model credential is for provider ${credential.providerId}, not ${providerId}.`,
    );
  }
  const grant = credential
    ? frozenModelAccessGrant(credential, modelAccessInstallationId(env), runId)
    : await installationModelAccessGrant(providerId, env, runId, undefined, run.modelRoute);
  if (!grant) throw providerSetupRequired(providerId);
  return { env, grant, agentId: run.agentId, runId };
}

/** The plan the host staged for this attempt's TurnJob, as the turn's render reads it. */
async function slackTurnPlan(
  instanceId: string,
  submissionId: string,
  env: PlatformEnv | undefined,
) {
  // Reuses the work interceptor's TurnJob match for this attempt.
  const observed = currentFlueObservationContext();
  const target = observed?.target && observed.instanceId === instanceId && observed.submissionId === submissionId
    ? observed.target
    : await getSlackStateStore(env).matchFlueObservation?.(instanceId, submissionId);
  if (!target) {
    if (deploymentServesManyInstallations(env)) hostedRefusal('lookup', 'active_turn', undefined, env, submissionId);
    return;
  }
  let staged;
  try {
    staged = readStagedSlackTurnInput(
      target.turnJobId,
      isCloudflareTarget() ? undefined : (turnJobId) => getSlackStateStore(env).readTurnInputJson?.(turnJobId),
    );
  } catch (error) {
    if (deploymentServesManyInstallations(env)) hostedRefusal('lookup', 'stage_read', target.turnJobId, env, submissionId);
    throw error;
  }
  if (staged?.instanceId !== instanceId) {
    if (deploymentServesManyInstallations(env)) {
      hostedRefusal('lookup', staged ? 'stage_instance' : 'stage_missing', target.turnJobId, env, submissionId);
    }
    return;
  }
  const plan = staged.runtimePlan;
  const pending = observed?.target === target && observed.live;
  const hosted = pending && plan.runtimeModelRoute?.source === 'native_engine' && deploymentServesManyInstallations(env);
  let live;
  if (hosted) {
    const { boundedOwnerWait } = await import('./hosted-attempt.ts');
    const by = Date.now() + 15_000;
    try { live = await boundedOwnerWait(() => pending, by); }
    catch (error) {
      hostedRefusal('lookup', Date.now() >= by ? 'timeout' : 'owner_error', target.turnJobId, env, submissionId);
      throw error;
    }
  } else live = pending ? await pending : target;
  if (!live || live.turnJobId !== target.turnJobId) {
    if (hosted) hostedRefusal('lookup', live ? 'active_turn' : 'turn_ended', target.turnJobId, env, submissionId);
    return;
  }
  return { plan, earlyRequestId: staged.early?.executionId, turnEnvelope: staged.turnEnvelope };
}

async function testRunPlan(
  instanceId: string,
  submissionId: string,
  env: PlatformEnv | undefined,
): Promise<RuntimePlanV2 | undefined> {
  const row = await getSlackStateStore(env).bindTestRunModelAccess?.(instanceId, submissionId);
  const plan = row && parseRuntimePlanV2(row.runtimePlan);
  return plan?.conversation.surface === 'test' && deriveRuntimePlanInstanceId(plan) === instanceId ? plan : undefined;
}

/** The plan in the running occurrence's persisted dispatch, validated as the agent validates it. */
async function routineOccurrencePlan(
  instanceId: string,
  env: PlatformEnv | undefined,
): Promise<RuntimePlanV2 | undefined> {
  const envelope = await getRoutineStore(env).findRunningAgentDispatch(instanceId);
  return envelope ? parseRoutineExecutionInitialData(envelope.initialData).runtimePlan : undefined;
}

async function currentPlatformEnv(): Promise<PlatformEnv | undefined> {
  if (!isCloudflareTarget()) return undefined;
  const { getCloudflareContext } = await import('@flue/runtime/cloudflare');
  return getCloudflareContext().env as PlatformEnv;
}
