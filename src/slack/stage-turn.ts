import {
  createSlackTurnInput,
  rememberInProcessTurnInput,
  serializeSlackTurnInput,
  slackTurnSubmissionId,
  stageSlackTurnInputOnAgentObject,
} from '../agents/turn-input.ts';
import { implicitPlanForLegacyReader, type RuntimePlanV2 } from '../agents/runtime-plan.ts';
import type { TurnEnvelopeV1 } from '../agents/turn-envelope.ts';
import type { FlueDispatchEnvelopeV1, FlueTurnObservationV1 } from './turn-job-types.ts';
import { CHICKPEA_SLACK_AGENT_BINDING } from './bounded-agent-observation.ts';
import { isCloudflareTarget } from '../config/runtime-target.ts';
import { preloadManagedConnectionDetails } from '../connections/catalog/index.ts';
import { isWebConversationId } from './web-conversation-id.ts';
import { AgentPromptFailure, WebTurnUnstaged, type PromptSlackAgentInput } from './flue-dispatch.ts';

/**
 * Stage this turn's plan, memory, observation, and envelope beside its thread
 * instance, before the dispatch that renders them. Repeating it for a retried
 * dispatch is harmless: the first staged input for a turn wins, and its plan
 * is frozen. The envelope is the one this attempt froze; a retry that holds
 * its dispatch envelope froze none, and the agent fetches it then.
 */
export async function stageTurnInputForDispatch(
  input: PromptSlackAgentInput,
  envelope: FlueDispatchEnvelopeV1,
  runtimePlan: RuntimePlanV2,
  observation: FlueTurnObservationV1,
  turnEnvelope: TurnEnvelopeV1 | undefined,
  lastInputAt: number,
  fresh = false,
): Promise<RuntimePlanV2 | void> {
  const turnInput = createSlackTurnInput({
    turnJobId: envelope.idempotencyKey,
    instanceId: envelope.instanceId,
    runtimePlan,
    memoryBlock: input.memoryBlock,
    submissionId: await slackTurnSubmissionId(envelope.instanceId, envelope.idempotencyKey),
    observation,
    turnEnvelope,
    webConversationLevel: input.webConversationLevel,
  });
  const stage = async (expectedBuild?: string): Promise<string | void> => {
    const now = input.now ?? Date.now;
    const startedAt = now();
    input.timeline?.mark('stageStart');
    let proof: string | void = undefined;
    try {
      if (input.stageTurnInput) {
        proof = await input.stageTurnInput(turnInput, expectedBuild);
      } else if (isCloudflareTarget()) {
        proof = await stageSlackTurnInputOnAgentObject(input.env, CHICKPEA_SLACK_AGENT_BINDING, turnInput, expectedBuild);
      } else {
        rememberInProcessTurnInput(turnInput);
        await input.state.stageTurnInput?.(serializeSlackTurnInput(turnInput));
      }
      if (!isCloudflareTarget()) await preloadManagedConnectionDetails(runtimePlan.managedConnections);
    } catch (error) {
      if (turnInput.early) throw new AgentPromptFailure('agent');
      const Failure = isWebConversationId(runtimePlan.conversation.channelId) ? WebTurnUnstaged : AgentPromptFailure;
      throw new Failure('agent', 503, false, true, error);
    }
    input.onAgentStaged?.(now() - startedAt);
    return proof;
  };
  if (runtimePlan.runtimeModelRoute?.source === 'native_engine' && envelope.schemaVersion === 2) {
    if (runtimePlan.installation) {
      // Only the Agent's ordinary history projection belongs on this launch.
      if (input.firstStart?.history) turnInput.shadow = { reason: 'thread_history', lastInputAt, renderMs: 0 };
      await stage();
      return;
    }
    let body: import('../agents/submission-digest.ts').Submission | undefined;
    try {
      const { shadowSubmission } = await import('../agents/submission-shadow.ts');
      // The runner and the Agent may be different isolates. Load only shipped
      // schemas here. An unavailable detail still gives a dynamic verdict.
      if (runtimePlan.managedConnections?.length) {
        await preloadManagedConnectionDetails(runtimePlan.managedConnections).catch(() => undefined);
      }
      turnInput.shadow = shadowSubmission(runtimePlan, envelope, { ...turnInput, replay: !fresh }, lastInputAt, undefined, value => { body = value; }, input.env);
    } catch {
      turnInput.shadow = { reason: 'load_failed', lastInputAt, renderMs: Date.now() - lastInputAt };
    }
    // Staging already records why the runner could not predict the start.
    // A held instance can have private history even after its binding expires.
    if (input.firstStart?.history) turnInput.shadow.reason = 'thread_history';
    else if (body && (envelope.uid !== null || !envelope.initialData || envelope.previousBinding || !envelope.freshInstance)) {
      turnInput.shadow.reason = 'unbound_instance';
    }
    const { stageAndStart } = await import('./early-engine.ts');
    return stageAndStart(input, turnInput, runtimePlan, body, fresh, stage, envelope.engineBounds);
  }
  try {
    await stage();
  } catch (error) {
    // On the released Agent this exact strict-reader refusal precedes the
    // first SQLite write. Never replay an ambiguous stage or a native start.
    if (!(error instanceof AgentPromptFailure) || !(error.cause instanceof Error) ||
        !/^Runtime plan runtime plan has unknown field (modelRoute|toolSelections)\.$/.test(error.cause.message)) throw error;
    const previous = await implicitPlanForLegacyReader(runtimePlan, input.env);
    if (!previous || (envelope.initialData && envelope.initialData.harnessRevision !== runtimePlan.harnessRevision)) throw error;
    turnInput.runtimePlan = previous;
    if (turnInput.observation) turnInput.observation.harnessRevision = previous.harnessRevision;
    await stage();
    return previous;
  }
}
