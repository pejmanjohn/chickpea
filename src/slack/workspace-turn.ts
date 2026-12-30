import * as v from 'valibot';
import { compileRuntimePlanV2 } from '../agents/runtime-plan.ts';
import { runtimeIdentityInstruction } from '../config/effective-config.ts';
import { savedAgentInstructionsBlock } from '../connections/runtime.ts';
import { wholeTurnPrompt } from '../agents/whole-turn-prompt.ts';
import { installationOwnershipOf } from '../config/installation-scope.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import type { ResolvedAssignment } from '../config/types.ts';
import {
  antigravityModel, antigravityModelId, selectWorkspaceTurn, workspaceTurnRoute,
  type SelectedWorkspaceTurn, type WorkspaceTurnReader, type WorkspaceTurnRoute,
} from '../config/whole-turn-selection.ts';
import type { ApprovedReadCatalog } from '../sandbox/antigravity/read-bridge.ts';
import { webSearchConfigured } from '../web/exa.ts';
import { opaqueId } from '../work/opaque-id.ts';
import type { FileHandle } from './thread-files.ts';
import { slackConversationKey } from './thread-key.ts';
import type { NormalizedSlackTurn } from './types.ts';
import { WholeTurnFailure, type WholeTurnInput } from './whole-turn-driver.ts';

type Input = WholeTurnInput<WorkspaceTurnRoute>;

/** The caller owns an admitted Slack job and a frozen workspace selection.
 * This is a separate, read-only host path. Never unfreeze a queued API
 * assignment or persist this context as an ordinary Flue dispatch. */
export async function prepareWorkspaceTurn({
  env, read, selected, turn, assignment, memoryEpoch,
}: {
  env: PlatformEnv;
  read: WorkspaceTurnReader;
  selected: SelectedWorkspaceTurn;
  turn: NormalizedSlackTurn;
  assignment: ResolvedAssignment;
  memoryEpoch: number;
}) {
  const { model, agent, agentId, workspaceId, channelId, effort } = assignment;
  if (selected?.kind !== 'subscription' || assignment.runtimeContract !== 'chickpea-v1' || workspaceId !== turn.workspaceId ||
      channelId !== turn.channelId || agent.id !== agentId || !turn.actorMembershipId ||
      !turn.userId || turn.speaker?.kind === 'unavailable' ||
      model !== antigravityModel || (agent.model && agent.model !== model) ||
      (effort !== undefined && effort !== 'low') || (agent.modelEffort && agent.modelEffort !== 'low') ||
      assignment.modelRoute || assignment.modelCredential || assignment.modelUnavailable || assignment.modelProblem ||
      (assignment.modelAttribution && assignment.modelAttribution.providerId !== 'google')) {
    throw new WholeTurnFailure('refused');
  }
  const selectionRequest = { workspaceId, model, ...(effort && { effort }) };
  const installation = installationOwnershipOf(env);
  if (!installation) throw new WholeTurnFailure('authority');

  // Use the same conversation, memory and Agent projection as other Slack
  // turns. A workspace session mounts only the reads its host supplies.
  const plan = compileRuntimePlanV2({
    turn, installation, assignment: { ...assignment, effort: 'low' },
    runtimeModel: 'antigravity/' + antigravityModelId,
    webSearch: webSearchConfigured(env),
    // Keep one copy of the saved instructions. This read-only catalog
    // cannot ask another Agent to take over part of the work.
    instructions: [runtimeIdentityInstruction(assignment), savedAgentInstructionsBlock(agent.instructions)].join('\n'),
    memoryEpoch,
  });
  // The same Agent and thread can be reached through different apps.
  // A later message, actor binding or speaker cannot inherit this reply.
  const agentRevision = opaqueId('revision', JSON.stringify([
    plan.harnessRevision, agent.credentialIncarnation, agent.revision, plan.ownerIncarnation,
    turn.userId, turn.eventId, turn.messageTs, turn.speaker?.kind,
    turn.speaker?.kind === 'own_bot' ? turn.speaker.botUserId : undefined,
  ]));
  const frozen = await selectWorkspaceTurn(env, read, selectionRequest, selected);
  if (frozen?.kind !== 'subscription') throw new WholeTurnFailure('authority');
  const { kind: _, ...connection } = frozen;
  const { surface, threadTs } = plan.conversation;
  const parsed = v.safeParse(workspaceTurnRoute, {
    ...connection, version: 2, executor: 'antigravity-acp', payer: 'workspace-subscription',
    model: antigravityModelId, effort: 'low', surface, channelId, threadTs,
    memberId: plan.actorMembershipId, agentId, agentRevision,
  });
  if (!parsed.success) throw new WholeTurnFailure('invalid');
  const route = Object.freeze(parsed.output);
  const conversationKey = slackConversationKey(plan.conversation);
  const promptPlan = { agentId, instructions: plan.instructions, skills: structuredClone(plan.skills) };
  return {
    plan, route,
    /** Recheck alongside the host's own actor, policy and lease checks. */
    async current() {
      return (await selectWorkspaceTurn(env, read, selectionRequest, frozen))?.kind === 'subscription';
    },
    /** The host saves the target computed from this exact request before
     * dispatch. The bridge receives the same catalog for the fresh session. */
    input(
      request: Pick<Input, 'message' | 'turnId' | 'execution'>,
      catalog?: Pick<ApprovedReadCatalog, 'tools'>,
      uploads: readonly FileHandle[] = [],
    ): Input {
      let message: string;
      try {
        message = wholeTurnPrompt({ plan: promptPlan, message: request.message, tools: catalog?.tools ?? [], uploads });
      } catch {
        throw new WholeTurnFailure('unsupported');
      }
      return {
        route, requestedModel: model, conversationKey, turnId: request.turnId,
        execution: { ...request.execution },
        message,
      };
    },
  };
}
