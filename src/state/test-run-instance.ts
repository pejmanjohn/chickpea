/**
 * A test run's instance, as the installation's state store alone addresses
 * it on a deployment serving many installations: dispatch, abort, one
 * settlement read that never waits, the host erase, and the credit back.
 */
import { AgentInstanceNotFoundError, AgentRunError, init } from '@flue/runtime';
import { replyFromSnapshot } from '@flue/runtime/internal';
import * as v from 'valibot';

import { CHICKPEA_TEST_TURN_AGENT_NAME } from '../agents/names.ts';
import { ROUTINE_RESULT_DATA_NAME } from '../agents/routine-execution-data.ts';
import { RoutineModelResultSchema, routinePostNumbers } from '../agents/routine-result.ts';
import { parseRuntimePlanV2, type RuntimePlanV2 } from '../agents/runtime-plan.ts';
import { practiceReply, practiceSteps, type PracticeToolCall } from '../agents/practice-steps.ts';
import { capturedComponents } from '../management/mcp-v5/run-components.ts';
import { parseCapturedSurfaces, SLACK_CAPTURED_SURFACES_DATA_NAME } from '../slack/ui/captured-surfaces.ts';
import { displaySurfaceId, postSurfaceSlot, UI_SURFACE_TTL_MS, uiSurfaceId, type UiSurfaceRecord, type UiSurfaceSpec } from '../slack/ui/surface.ts';
import { installationRefusesWork } from '../config/installation-admission.ts';
import { CREDITS_EXHAUSTED_CODE } from '../config/platform-funding.ts';
import {
  InstallationContextError,
  requireInstallationScope,
  splitInstallationObjectName,
  type InstallationScope,
} from '../config/installation-scope.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import type { TestRunResult } from '../management/test-run-types.ts';
import {
  agentObjectBindingName,
  readAgentSubmissionBounded,
  type AgentConversationSnapshot,
  type BoundedObservationTarget,
  type ObservedSettlement,
} from '../slack/bounded-agent-observation.ts';
import { classifyFlueRunFailure } from '../slack/agent-failure.ts';
import { withSlackDateFallbacks } from '../slack/message-format.ts';
import { parseSlackTablePresentations, SLACK_TABLE_PRESENTATION_DATA_NAME } from '../slack/table-presentation.ts';
import { MAX_DISPLAY_COMPONENTS, parseDisplayComponents, SLACK_DISPLAY_COMPONENTS_DATA_NAME } from '../slack/ui/display-tools.ts';
import { parseScheduledSurface, SLACK_SCHEDULED_SURFACE_DATA_NAME } from '../slack/ui/interactive-tools.ts';
import { CHICKPEA_RESPONSE_METADATA_KEY, parseChickpeaResponseMetadata } from '../usage/response-metadata.ts';
import { creditBackFailedRun, creditBackReason, hostedRun, planFunding } from '../usage/run-settlement.ts';
import type { ObjectEraseResult, ObjectHostRequest } from './object-host.ts';
import type { TestRunInstancePort, TestRunInstanceSettlement } from './test-run-lifecycle.ts';

/**
 * `agent`: the agent registered as `chickpea-test-turn-v1`, loaded at the
 * first dispatch because it carries the turn runtime. A workerd fixture
 * passes a probe registered under that name.
 */
export function cloudflareTestRunInstancePort(
  env: PlatformEnv,
  agent: () => Promise<Parameters<typeof init>[0]> = async () => (await import('../agents/test-turn.ts')).ChickpeaTestTurn,
): TestRunInstancePort {
  const scope = requireInstallationScope(env);
  if (!scope) throw new Error('Test runs run only on a deployment serving many installations.');
  const handle = async (instanceId: string) => {
    assertOwnInstance(scope, instanceId);
    return init(await agent(), { id: instanceId });
  };
  return {
    async dispatch(instanceId, dispatch) {
      const receipt = await (await handle(instanceId)).dispatch(dispatch);
      return { submissionId: receipt.submissionId };
    },
    async abort(instanceId) {
      try {
        await (await handle(instanceId)).abort();
      } catch (error) {
        if (!(error instanceof AgentInstanceNotFoundError)) throw error;
      }
    },
    async settlement(instanceId, submissionId, plan, carried) {
      assertOwnInstance(scope, instanceId);
      let settled: SettledAgentSubmission | undefined;
      try {
        settled = await readSettledAgentSubmissionBounded(env, {
          agentName: CHICKPEA_TEST_TURN_AGENT_NAME,
          instanceId,
          submissionId,
        });
      } catch (error) {
        if (error instanceof AgentInstanceNotFoundError) return { kind: 'not_found' };
        throw error;
      }
      if (!settled) return { kind: 'unsettled' };
      return await testRunSettlement(settled, submissionId, readPlan(plan), Date.now(), instanceId, carried);
    },
    erase: (instanceId) => eraseTestTurnInstance(env, scope, instanceId),
    async creditBack(submissionId, reason) {
      // As a direct message's failure: while the installation is suspended or ended, nothing is credited back.
      if (await installationRefusesWork(env)) return;
      await creditBackFailedRun(hostedRun(env, submissionId), reason);
    },
  };
}

/** A settled submission, as one pass over its instance's stream reads it. */
export interface SettledAgentSubmission extends ObservedSettlement {
  /** A completed submission's reply and the conversation it closes. */
  completed?: { reply: ReturnType<typeof replyFromSnapshot>; history: AgentConversationSnapshot };
}

/**
 * One pass over a submission's instance that never waits: undefined while it
 * runs, else its settlement and, when it completed, its reply and history.
 * An instance with no stream throws `AgentInstanceNotFoundError`.
 */
export async function readSettledAgentSubmissionBounded(
  env: Record<string, unknown> | undefined,
  target: Pick<BoundedObservationTarget, 'agentName' | 'instanceId' | 'submissionId'>,
): Promise<SettledAgentSubmission | undefined> {
  const settled = await readAgentSubmissionBounded(env, target, { history: true });
  if (!settled?.history) return settled;
  const { history, ...settlement } = settled;
  const id = target.submissionId;
  const answeredBy = history.settlements.find(entry => entry.submissionId === id)?.answeredBySubmissionId;
  const messages = history.messages.flatMap(message => {
    if (message.role !== 'assistant' || (message.submissionId !== id && (!answeredBy || message.submissionId !== answeredBy))) return [];
    const lastTool = message.parts.findLastIndex(part => part.type === 'dynamic-tool');
    // Flue folds progress and the final answer into one message. Keep data from all steps.
    const parts = message.parts.filter((part, i) => part.type !== 'text' || i > lastTool);
    return [{ ...message, parts }];
  });
  const reply = replyFromSnapshot({ ...history, messages }, id);
  return { ...settlement, completed: { reply, history } };
}

/**
 * A settled submission as the run's outcome: the reply with its steps, or
 * why it failed. A schedule preview's reply is its one result, as a
 * scheduled run's is, and usually no text.
 */
export async function testRunSettlement(
  settled: SettledAgentSubmission,
  submissionId: string,
  plan: RuntimePlanV2 | undefined,
  now = Date.now(),
  /** The run's instance, whose key names its surfaces as the model was told them ("cards 1a2b3c4d"). */
  instanceId = 'practice',
  /** The conversation's components at admission; the turn's own copy, when it wrote one, stands in. */
  carried: readonly UiSurfaceRecord[] = [],
): Promise<Exclude<TestRunInstanceSettlement, { kind: 'unsettled' }>> {
  const reply = settled.completed?.reply;
  const text = reply ? withSlackDateFallbacks(reply.text).trim() : '';
  const routineResult = submittedRoutineResult(reply?.data[ROUTINE_RESULT_DATA_NAME]);
  if (settled.outcome === 'completed' && reply) {
    const metadata = parseChickpeaResponseMetadata(reply?.metadata?.[CHICKPEA_RESPONSE_METADATA_KEY]);
    const { components, captured, hasNewPost } = await repliedComponents(reply.data, plan, `practice:${instanceId}`, now, carried, routineResult);
    if (text || routineResult || hasNewPost) return {
      kind: 'answered',
      ...practiceReply(text),
      ...plan ? practiceSteps(plan, submissionToolCalls(settled.completed!.history, submissionId)) : { read: [], skills: [], steps: [] },
      ...(metadata ? { metadata } : {}),
      ...(routineResult ? { routineResult } : {}),
      ...(components.length ? { components } : {}),
      ...(captured.length ? { captured } : {}),
    };
  }
  if (settled.outcome === 'aborted' || errorType(settled.error) === 'submission_timeout') {
    return { kind: 'failed', failure: 'deadline', creditBack: 'timeout' };
  }
  const failure = classifyFlueRunFailure(new AgentRunError({
    outcome: 'failed',
    submissionId,
    ...(settled.error === undefined ? {} : { cause: settled.error }),
  }));
  if (typeof failure === 'object') {
    return { kind: 'failed', failure: failure.kind === 'daily_limit' ? 'daily_limit' : 'out_of_usage', funding: failure, creditBack: null };
  }
  if (failure === 'credits-exhausted') {
    return { kind: 'failed', failure: 'out_of_usage', funding: { kind: CREDITS_EXHAUSTED_CODE }, creditBack: null };
  }
  return { kind: 'failed', failure: 'failed', creditBack: creditBackReason(failure, { funding: planFunding(plan) }) };
}

/**
 * Erases one test run's instance with the host erase, after checking that
 * its name carries this installation's scope, as `objectStub` does.
 */
export async function eraseTestTurnInstance(
  env: Record<string, unknown>,
  scope: InstallationScope,
  instanceId: string,
): Promise<void> {
  assertOwnInstance(scope, instanceId);
  const bindingName = agentObjectBindingName(CHICKPEA_TEST_TURN_AGENT_NAME);
  const namespace = env[bindingName] as { idFromName(name: string): unknown; get(id: unknown): unknown } | undefined;
  if (typeof namespace?.idFromName !== 'function' || typeof namespace.get !== 'function') {
    throw new Error(`Durable Object binding ${bindingName} is unavailable.`);
  }
  const stub = namespace.get(namespace.idFromName(instanceId)) as {
    chickpeaHostErase(request: ObjectHostRequest): Promise<ObjectEraseResult>;
  };
  await stub.chickpeaHostErase({ installationId: scope.installationId });
}

function assertOwnInstance(scope: InstallationScope, instanceId: string): void {
  if (splitInstallationObjectName(instanceId).scope?.installationId !== scope.installationId) {
    throw new InstallationContextError('installation_context_mismatch', 'The object belongs to another installation.');
  }
}

/** The submission's tool calls that settled, in order: each with its output, or the error the Agent saw. */
function submissionToolCalls(history: AgentConversationSnapshot, submissionId: string): PracticeToolCall[] {
  return history.messages
    .filter((message) => message.role === 'assistant' && message.submissionId === submissionId)
    .flatMap((message) => message.parts.flatMap((part): PracticeToolCall[] => {
      if (part.type !== 'dynamic-tool') return [];
      if (part.state === 'output-available') return [{ toolName: part.toolName, input: part.input, output: part.output }];
      if (part.state === 'output-error') return [{ toolName: part.toolName, input: part.input, error: part.errorText }];
      return [];
    }));
}

/**
 * The components the run's answer would carry, read from the reply's data as
 * a scheduled run's result is read (routines/post-components.ts): each
 * validated again under the tools' rules, and one that fails is left out. A
 * preview's go with the posts its result makes, a blank post's with none,
 * under the ids the real run gives each post's.
 */
async function repliedComponents(
  data: Readonly<Record<string, readonly unknown[] | undefined>>,
  plan: RuntimePlanV2 | undefined,
  runKey: string,
  now: number,
  admitted: readonly UiSurfaceRecord[],
  routineResult?: TestRunResult['routineResult'],
): Promise<{ components: NonNullable<TestRunResult['components']>; captured: UiSurfaceRecord[]; hasNewPost: boolean }> {
  // The conversation's earlier components, as this turn left them (an outcome written to its data), else as admitted; then this answer's own.
  const written = data[SLACK_CAPTURED_SURFACES_DATA_NAME];
  const carried = written === undefined ? admitted : parseCapturedSurfaces(written);
  // Each post the answer makes, from 1, with the post the run named for it.
  const posts = (routineResult ? routinePostNumbers(routineResult) : [1]).map((named, index) => ({ post: index + 1, named }));
  const tables = posts.flatMap(({ post, named }) => {
    try {
      const table = parseSlackTablePresentations(data[SLACK_TABLE_PRESENTATION_DATA_NAME], named)[0];
      return table ? [{ table, post }] : [];
    } catch {
      // A table Slack would not take is no part of the answer.
      return [];
    }
  });
  const surface = (spec: UiSurfaceSpec, id: string, order: number): UiSurfaceRecord => ({
    id,
    namespace: 'ui',
    workspaceId: plan?.conversation.workspaceId ?? '',
    channelId: plan?.conversation.channelId ?? '',
    threadTs: '',
    conversationThreadTs: '',
    conversationKind: 'im',
    agentId: plan?.agentId ?? '',
    turnJobId: runKey,
    // A practice run's requester is its caller, named on a press.
    requesterUserId: '',
    spec,
    status: 'open',
    createdAt: now + order,
    updatedAt: now,
    expiresAt: now + UI_SURFACE_TTL_MS,
  });
  const onPosts = posts.map(({ post, named }) => {
    const display = parseDisplayComponents(data[SLACK_DISPLAY_COMPONENTS_DATA_NAME], named);
    const parsed = parseScheduledSurface(data[SLACK_SCHEDULED_SURFACE_DATA_NAME], named);
    const interactive = routineResult && parsed?.kind === 'actions' ? { ...parsed, inMessage: true as const } : parsed;
    const at = (post - 1) * (MAX_DISPLAY_COMPONENTS + 1);
    return {
      post,
      surfaces: [
        ...display.map((spec, index) => surface(spec, displaySurfaceId(runKey, index, post), at + index)),
        ...(interactive ? [surface(interactive, uiSurfaceId(runKey, postSurfaceSlot(post, 'interactive')), at + display.length)] : []),
      ],
    };
  });
  const captured = [...carried, ...onPosts.flatMap(({ surfaces }) => surfaces)];
  const later = new Map(onPosts.flatMap(({ post, surfaces }) => post > 1 ? surfaces.map(({ id }) => [id, post] as const) : []));
  const hasNewPost = tables.length > 0 || onPosts.some(({ surfaces }) => surfaces.length > 0);
  return { components: await capturedComponents({ surfaces: captured, tables, posts: later, now }), captured, hasNewPost };
}

/** The one valid result submitted, as a scheduled run requires it (routines/execution.ts); none otherwise. */
function submittedRoutineResult(values: readonly unknown[] | undefined): TestRunResult['routineResult'] {
  if (values?.length !== 1) return undefined;
  const parsed = v.safeParse(RoutineModelResultSchema, values[0]);
  return parsed.success ? parsed.output : undefined;
}

function readPlan(plan: unknown): RuntimePlanV2 | undefined {
  try {
    return plan === undefined ? undefined : parseRuntimePlanV2(plan);
  } catch {
    return undefined;
  }
}

function errorType(error: unknown): string | undefined {
  const type = typeof error === 'object' && error !== null ? (error as { type?: unknown }).type : undefined;
  return typeof type === 'string' ? type : undefined;
}
