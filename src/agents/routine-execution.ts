'use agent';

import {
  useDataWriter,
  useDelivery,
  useInitialData,
  useInstruction,
  type DeliveredMessage,
} from '@flue/runtime';
import * as v from 'valibot';

import {
  runtimePlanSandboxConversationKey,
  type RuntimePlanV2,
} from './runtime-plan.ts';
import { CHICKPEA_SUBMISSION_DURABILITY } from './coding-worker-task.ts';
import { resolveAgentPlatformEnv, useRuntimePlanAgent } from './slack-thread.ts';
import {
  scheduledSlackActivityDescriptors,
  slackRunAdmits,
  slackRunListToolNames,
  useSlackRunCapabilities,
  useSlackRunComponents,
} from './slack-run-capabilities.ts';
import { resolveSlackRunPrincipal } from '../slack/run-principal.ts';
import { SLACK_TABLE_PRESENTATION_DATA_NAME, SlackTablePresentationPartSchema } from '../slack/table-presentation.ts';
import { SLACK_DISPLAY_COMPONENTS_DATA_NAME, SlackDisplayComponentsSchema } from '../slack/ui/display-tools.ts';
import { SLACK_SCHEDULED_SURFACE_DATA_NAME, SlackScheduledSurfaceSchema } from '../slack/ui/interactive-tools.ts';
import { creationPlanAgentExtension } from './cloudflare-extension.ts';
import { scheduledEngineTurn } from '../config/model-access.ts';
import { useRoutineResult } from './routine-result.ts';
import { useChickpeaResponseMetadata } from '../usage/response-metadata.ts';
import { requestTokens } from '../web/page.ts';
import { useWebTurn } from '../web/turn.ts';

export {
  ROUTINE_RESULT_DATA_NAME,
  parseRoutineExecutionInitialData,
  type RoutineExecutionInitialData,
} from './routine-execution-data.ts';
import {
  parseRoutineExecutionInitialData,
  type RoutineExecutionInitialData,
} from './routine-execution-data.ts';

export function ChickpeaRoutineExecution({ id }: { id: string }) {
  const data = parseRoutineExecutionInitialData(useInitialData());
  const delivery = useDelivery();
  const turn = scheduledEngineTurn();
  turn?.verify(data, delivery);
  // The frozen data and the host's signal must agree on what started the run.
  const event = data.events !== undefined;
  if (event !== (delivery.kind === 'signal' && delivery.attributes?.triggerSource === 'event')) {
    throw new Error('A routine run does not match what started it.');
  }
  // Checked for every run, though an event run attaches nothing.
  const savedDestination = routineArtifactPlan(data.runtimePlan, delivery);
  const artifactPlan = event ? undefined : savedDestination;
  // Acts as the runs-as member in the saved destination, never as a live
  // message. A legacy routine, an occurrence admitted before the host sent
  // its principal, and a file delivery check get none and mount no Slack tools.
  const resolved = resolveSlackRunPrincipal(delivery, data.runtimePlan);
  const principal = resolved?.origin === 'schedule' ? resolved : undefined;
  // One instance runs one occurrence, so its ID keys the occurrence's web reads and searches.
  const webTurn = useWebTurn(id);
  // What the run's post carries beside its text; the host renders them with the post.
  const writeTable = useDataWriter(SLACK_TABLE_PRESENTATION_DATA_NAME, { schema: SlackTablePresentationPartSchema });
  const writeDisplay = useDataWriter(SLACK_DISPLAY_COMPONENTS_DATA_NAME, { schema: SlackDisplayComponentsSchema });
  const writeSurface = useDataWriter(SLACK_SCHEDULED_SURFACE_DATA_NAME, { schema: SlackScheduledSurfaceSchema });
  useRuntimePlanAgent(artifactPlan ?? data.runtimePlan, id, {
    artifactToolsDisabled: artifactPlan === undefined,
    // Outside text reaches an event run: no Slack family mounts for its
    // principal, which only tells the engine whom the run acts as.
    ...(event
      ? {
          additionalActivityToolDescriptors: scheduledSlackActivityDescriptors(),
          mountBeforeTenantTools: () => useSlackRunComponents(data.runtimePlan, undefined, {
            table: writeTable, display: writeDisplay, posts: true,
          }, resolveAgentPlatformEnv),
        }
      : principal
      ? {
          schedule: principal,
          ...(turn ? { useSavedImage: turn.useSavedImage } : {}),
          slackCapabilities: {
            slackListToolNames: slackRunListToolNames(principal.origin),
            workspaceManagementMounted: slackRunAdmits('managementReads', principal.origin),
          },
          additionalActivityToolDescriptors: scheduledSlackActivityDescriptors(),
          mountBeforeTenantTools: () => {
            useSlackRunCapabilities(data.runtimePlan, principal, {
              resolveEnv: resolveAgentPlatformEnv,
              pageRead: webTurn.pageRead,
              familyGuidance: true,
            });
            useSlackRunComponents(data.runtimePlan, principal, {
              table: writeTable, display: writeDisplay, scheduledSurface: writeSurface, posts: true,
            }, resolveAgentPlatformEnv);
          },
        }
      : {}),
    // The saved task was written by a model, so none of its URLs counts as
    // typed by a person; its words still may not leave in a URL.
    web: { turn: webTurn, request: { typed: [], tokens: requestTokens(delivery.body) } },
    sandboxConversationKey: runtimePlanSandboxConversationKey(data.runtimePlan, id),
    // Nobody follows up in a scheduled run's workspace, so it never stays warm.
    releaseCodingWorkspace: true,
    ...(turn ? { scheduledWorkspace: turn.workspace } : {}),
    ...(data.connectorUsageCorrelation
      ? { connectorUsageCorrelation: data.connectorUsageCorrelation }
      : {}),
  });
  if (!artifactPlan && !event) {
    useInstruction('This old queued occurrence has no verified file destination. Return its result as text; file delivery requires a newly scheduled occurrence.');
  }
  useChickpeaResponseMetadata(data.requestedModel);
  useRoutineResult(turn?.finish);
  return data.runtimePlan.instructions;
}

/** Recover the saved destination from the durable host signal, including old plans. */
export function routineArtifactPlan(
  plan: RuntimePlanV2,
  delivery: DeliveredMessage,
): RuntimePlanV2 | undefined {
  // V1 envelopes were plain strings and carry no authoritative destination.
  // Disable file tools for those occurrences instead of widening delivery.
  if (delivery.kind !== 'signal' || !(delivery.type === 'schedule' ||
    (delivery.type === 'slack.file_delivery_check' && delivery.attributes?.originalType === 'schedule'))) return undefined;
  const attrs = delivery.attributes;
  if (!attrs || attrs.workspaceId !== plan.conversation.workspaceId ||
    attrs.conversationId !== plan.artifactDestination.channelId ||
    attrs.ownerAgentId !== plan.agentId ||
    !['channel', 'direct_thread'].includes(attrs.destinationKind ?? '') ||
    typeof attrs.threadTs !== 'string' ||
    (attrs.threadTs !== '' && !/^\d{1,20}\.\d{1,10}$/.test(attrs.threadTs)) ||
    (attrs.destinationKind === 'direct_thread' && attrs.threadTs === '')) {
    throw new Error('Routine file destination does not match its saved schedule signal.');
  }
  return {
    ...plan,
    artifactDestination: {
      kind: 'slack_conversation',
      channelId: plan.artifactDestination.channelId,
      ...(attrs.threadTs ? { threadTs: attrs.threadTs } : {}),
    },
  };
}

// MUST stay a top-level string literal: the Flue build reads it statically to
// derive Durable Object class and binding names before any code runs, so a
// reference to a constant fails the build. `src/agents/names.ts` mirrors this
// value for runtime policy, and `tests/agent-names.test.ts` asserts the two
// never drift apart.
ChickpeaRoutineExecution.agentName = 'chickpea-routine-execution-v2';
export const cloudflare = creationPlanAgentExtension;
ChickpeaRoutineExecution.durability = CHICKPEA_SUBMISSION_DURABILITY;
ChickpeaRoutineExecution.initialData = v.custom<RoutineExecutionInitialData>((value) => {
  try {
    parseRoutineExecutionInitialData(value);
    return true;
  } catch {
    return false;
  }
}, 'Routine execution creation data is invalid.');
