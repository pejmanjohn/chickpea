import type { AssignmentSurface } from '../config/resolver.ts';
import { type AppStores, type PlatformEnv, getSlackStateStore } from '../config/state-backend.ts';
import type { ResolvedAssignment } from '../config/types.ts';
import { classifySlackInteraction } from '../slack/interaction-intent.ts';
import { recordSideCallUsage } from '../usage/runtime-recorder.ts';
import { createSlackWebClient } from '../slack/run-turn.ts';
import { hydrateTurnSlackContext } from '../slack/turn-context-reads.ts';
import { sharesSlackAppReadBudget } from '../slack/read-budget.ts';
import { assembleRetainedSlackContext } from '../slack/public-context.ts';
import type { NormalizedSlackTurn } from '../slack/types.ts';

const MAX_CANDIDATE_CLASSIFIERS_PER_CHANNEL = 2;

const candidateClassifierCounts = new Map<string, number>();

export function acquireCandidateClassifier(key: string): (() => void) | undefined {
  const active = candidateClassifierCounts.get(key) ?? 0;
  if (active >= MAX_CANDIDATE_CLASSIFIERS_PER_CHANNEL) return undefined;
  candidateClassifierCounts.set(key, active + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const remaining = (candidateClassifierCounts.get(key) ?? 1) - 1;
    if (remaining > 0) candidateClassifierCounts.set(key, remaining);
    else candidateClassifierCounts.delete(key);
  };
}

export async function recordInteractionClassifierUsage(input: {
  turn: NormalizedSlackTurn;
  assignment: ResolvedAssignment;
  classification: Pick<Awaited<ReturnType<typeof classifySlackInteraction>>, 'result' | 'failed'>;
  requestedModel: string | null;
  surface: AssignmentSurface;
  stores: AppStores;
  platformEnv: PlatformEnv | undefined;
  runId?: string;
  /** The approval judgment is its own side call; only the intent one is `classification`. */
  operation?: 'classification' | 'management_approval';
}): Promise<void> {
  const operation = input.operation ?? 'classification';
  await recordSideCallUsage({
    operationId:
      `${operation}:${input.turn.workspaceId}:${input.turn.channelId}:${input.turn.eventId}`,
    executionId: `${operation}-exec:${input.turn.eventId}`,
    startedAt: slackEventTimestampMs(input.turn.messageTs) ?? Date.now(),
    workspaceId: input.turn.workspaceId,
    channelId: input.turn.channelId,
    channelLabel: input.surface === 'direct'
      ? 'Direct message'
      : input.assignment.channelLabel ?? input.turn.channelId,
    conversationKind: input.surface === 'direct' ? 'direct_message' : 'named_channel',
    agentId: input.assignment.agentId,
    agentLabel: input.assignment.agent.name,
    requestedModel: input.requestedModel,
    requesterMembershipId: input.turn.actorMembershipId ?? null,
    executionPrincipalId: input.assignment.agentId,
    ...(input.assignment.modelAttribution
      ? { modelAttribution: input.assignment.modelAttribution }
      : {}),
    credentialRefId: input.assignment.modelCredential?.credentialRefId ?? null,
    credentialVersion: input.assignment.modelCredential?.version ?? null,
    store: input.stores.usage,
    ...(input.runId ? { runId: input.runId } : {}),
    ...(input.platformEnv ? { platformEnv: input.platformEnv } : {}),
  }, input.classification);
}

export async function classifyCandidateTurn(
  turn: NormalizedSlackTurn,
  assignment: ResolvedAssignment,
  platformEnv: PlatformEnv | undefined,
  client: ReturnType<typeof createSlackWebClient>,
  dependencies: {
    config?: NonNullable<Parameters<typeof assembleRetainedSlackContext>[2]>['store'];
    classify?: typeof classifySlackInteraction;
    /** The installation's app, so its reads are paced and its own rows labeled as Agent rows. */
    installation?: { transportMode: 'direct' | 'gateway'; botUserId?: string };
  } = {},
): Promise<{
  classification: Awaited<ReturnType<typeof classifySlackInteraction>>;
  requestedModel: string | null;
}> {
  const requestedModel = assignment.model ?? null;
  const hydrated = await hydrateTurnSlackContext({
    client,
    turn,
    ...(dependencies.installation?.botUserId ? { botUserId: dependencies.installation.botUserId } : {}),
    sharedAppReads: sharesSlackAppReadBudget({
      transportMode: dependencies.installation?.transportMode, env: platformEnv, client,
    }),
    state: getSlackStateStore(platformEnv),
    ...(assignment.runtimeContract === 'chickpea-v1' && dependencies.config
      ? { record: dependencies.config }
      : {}),
    // The turn this classifies needs the shared app's one read a minute.
    pacedReads: false,
    maxMessages: 12,
    maxPages: 2,
  });
  const context = await assembleRetainedSlackContext(hydrated, turn, {
    ...(assignment.runtimeContract === 'chickpea-v1' && dependencies.config
      ? { store: dependencies.config, agentId: assignment.agentId }
      : {}),
    maxMessages: 12,
  });
  const classification = await (dependencies.classify ?? classifySlackInteraction)({
    workspaceId: turn.workspaceId,
    channelId: turn.channelId,
    eventId: turn.eventId,
    text: turn.text,
    source: turn.source,
    guaranteed: false,
    ...(turn.activeWorkAtAdmission === undefined
      ? {}
      : { activeWork: turn.activeWorkAtAdmission }),
    profileInstructions:
      'instructions' in assignment && typeof assignment.instructions === 'string'
        ? assignment.instructions
        : assignment.agent.instructions,
    requestedModel,
    recentContext: [
      ...context.messages.map((message) => `${message.userId}: ${message.text}`),
      ...(context.truncated || context.degradations.length > 0
        ? ['Slack context is incomplete; missing history is not evidence that this request is unrelated.']
        : []),
    ],
    ...(turn.reactionTargetText
      ? { reactionTargetText: turn.reactionTargetText }
      : {}),
  }, platformEnv, undefined, undefined, { modelRoute: assignment.modelRoute });
  return { classification, requestedModel };
}

function slackEventTimestampMs(value: string): number | null {
  if (!/^\d+(?:\.\d+)?$/.test(value)) return null;
  const milliseconds = Math.floor(Number(value) * 1_000);
  return Number.isSafeInteger(milliseconds) && milliseconds >= 0 ? milliseconds : null;
}
