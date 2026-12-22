import { turnSelections } from './turn-selections.ts';
import { providerSetupRequired } from '../config/installation-model-access.ts';
import { init, useAgentFinish, useDelivery, type AgentInstanceHandle, type AgentReply } from '@flue/runtime';

import type { CodingWorkerClient, CodingWorkerReply } from '../sandbox/coding-worker-client.ts';
import { CHICKPEA_RESPONSE_METADATA_KEY, parseChickpeaResponseMetadata } from '../usage/response-metadata.ts';
import { currentModelAccessRunId, providerPrefix } from '../config/model-access.ts';
import { currentRequestEnvelopeText } from '../memory/tool-policy.ts';
import {
  agentObjectBindingName,
  createCloudflareBoundedAgentReplyReader,
  agentSubmissionSettledBounded,
} from '../slack/bounded-agent-observation.ts';
import { publishActivityStatus } from '../slack/activity-publisher.ts';
import { endsResponseWork } from '../slack/presentation-tool-policy.ts';
import { parseCodingTaskRecord, type SandboxCodingTaskStub } from '../sandbox/coding-task-record.ts';
import {
  codingWorkerBindingForPlan,
  codingWorkerInstanceId,
  type CodingWorkerBinding,
} from '../sandbox/coding-worker-binding.ts';
import { reconnectingSandboxStub } from '../sandbox/reconnect.ts';
import { recordWorkspaceObject, sandboxStub } from '../sandbox/sandbox-object.ts';
import { currentWorkspaceRegistry, type WorkspaceTurnRegistry } from '../sandbox/workspace-registry.ts';
import { defaultWorkspaceId } from '../sandbox/workspace-session.ts';
import { WORKSPACE_DELEGATION_GUIDANCE, type ScheduledWorkspace } from '../sandbox/workspace-skill.ts';
import type { WorkspaceRoster } from '../sandbox/workspace-limits.ts';
import { createWorkspaceTools } from '../sandbox/workspace-tools.ts';
import {
  createProgressRelay,
  createWorkspaceTaskFinishCheck,
  createWorkspaceTaskResumeTool,
  createWorkspaceTaskSteerTool,
  createWorkspaceTaskTool,
  emptyWorkspaceTaskResponseState,
  type CodingTaskRecordStore,
  type WorkspaceTaskResponseState,
  type WorkspaceTaskToolOptions,
} from '../sandbox/workspace-task.ts';
import { codingWorkerSubmissionId, stageCodingWorkerBinding, stageCodingWorkerRun } from './coding-worker-staging.ts';
import { CHICKPEA_CODING_WORKER_AGENT_NAME } from './names.ts';
import type {
  CodingWorkerRunRecord,
  CodingWorkerUsageRecord,
  WorkspaceMilestoneRecord,
} from '../slack/coding-worker-run.ts';
import { runtimePlanCodingTasks, runtimePlanWorkspaceConversationKey, type RuntimePlanV2 } from './runtime-plan.ts';

export { runtimePlanCodingTasks };
export { CHICKPEA_SUBMISSION_DURABILITY } from './submission-durability.ts';

/** The coordinator's standing instruction on delegating; the tool description carries the brief. */
export const WORKSPACE_TASK_INSTRUCTION =
  `${WORKSPACE_DELEGATION_GUIDANCE} The worker runs on the workspace's coding model. Report the pull request links it returns. When a request spans two repositories, give each its own named workspace; tasks in different workspaces can run in parallel. If a workspace tool reports the workspace unavailable or the worker failed, say so and use the Repositories API path when it covers the request.`;

interface RuntimePlanWorkspaceTaskToolInput {
  plan: RuntimePlanV2;
  /** The coordinator's own instance id; its status line shows the worker's progress. */
  coordinatorId: string;
  /** The conversation key the workspace resolver uses, when it is not the plan's own. */
  sandboxConversationKey?: string;
  resolve: WorkspaceTaskToolOptions['resolve'];
  onWorkerStarted: (record: CodingWorkerRunRecord) => void;
  onWorkerUsage: (record: CodingWorkerUsageRecord) => void;
  onMilestone: (record: WorkspaceMilestoneRecord) => void;
  /** Whether new messages wait to join this response (useSlackFollowUpFold's check). */
  pendingMessages?: () => Promise<boolean>;
  /** Whether the run's turn has ended or carries a stop record. */
  turnStopped?: () => Promise<boolean>;
}

/**
 * Every coding-workspace tool a coordinator running `plan` mounts, in mount
 * order. Their definitions name no workspace, repository or Agent, so turns
 * that mount them can share a prompt prefix across workspaces.
 */
export function createRuntimePlanCodingTools(input: RuntimePlanWorkspaceTaskToolInput & {
  roster: WorkspaceRoster;
  scheduledWorkspace?: ScheduledWorkspace;
  taskRunning: (workspaceId: string) => boolean;
}) {
  const tasks = runtimePlanCodingTasks(input.plan);
  const workspaceTools = createWorkspaceTools({
    ...(input.scheduledWorkspace ? { scheduledWorkspace: input.scheduledWorkspace } : {}),
    resolve: input.resolve, roster: input.roster, taskRunning: input.taskRunning, directOnly: !tasks,
  });
  if (!tasks) return workspaceTools;
  const options = runtimePlanWorkspaceTaskOptions(input);
  return [
    ...workspaceTools,
    createWorkspaceTaskTool(options),
    createWorkspaceTaskResumeTool(options),
    createWorkspaceTaskSteerTool(options),
  ];
}

/** The would-stop check for coding tasks a coordinator running `plan` left running. */
export function createRuntimePlanWorkspaceTaskFinishCheck(input: RuntimePlanWorkspaceTaskToolInput) {
  return createWorkspaceTaskFinishCheck(runtimePlanWorkspaceTaskOptions(input));
}

/**
 * Sends the model back to a coding task it left running (see
 * createWorkspaceTaskFinishCheck). The signal carries the delivery's
 * attributes and request envelope, as the file-delivery check's does, so
 * the tools the model calls next keep their request context.
 */
export function useWorkspaceTaskFinishGuard(
  check: ReturnType<typeof createWorkspaceTaskFinishCheck>,
  /** True while the coding tools are not mounted (a file-delivery repair): nothing can wait then. */
  unmounted: () => boolean = () => false,
): void {
  const delivery = useDelivery();
  useAgentFinish(async ({ append, response }) => {
    const body = await check({
      workEnded: unmounted() || response.toolCalls.some((call) => endsResponseWork(call.tool) && !call.isError),
    });
    if (!body) return;
    const envelope = currentRequestEnvelopeText(delivery.body);
    const { requesterText: _requesterText, ...attributes } = delivery.kind === 'signal' ? delivery.attributes ?? {} : {};
    append({
      kind: 'signal',
      type: WORKSPACE_TASK_RUNNING_SIGNAL_TYPE,
      tagName: WORKSPACE_TASK_RUNNING_SIGNAL_TAG,
      attributes,
      body: envelope ? `${body}\n\n${envelope}` : body,
    });
  });
}

export const WORKSPACE_TASK_RUNNING_SIGNAL_TYPE = 'chickpea.workspace_task_running';
const WORKSPACE_TASK_RUNNING_SIGNAL_TAG = 'workspace_task_running';

/** `workspace_task` and its resume and steer tools for a coordinator running `plan`. */
function runtimePlanWorkspaceTaskOptions(input: RuntimePlanWorkspaceTaskToolInput): WorkspaceTaskToolOptions {
  return {
    resolve: input.resolve,
    binding: (workspaceId) => {
      const coding = input.plan.codingWorkspace?.codingModel;
      if (coding?.modelUnavailable) throw providerSetupRequired(coding.attribution.providerId);
      return codingWorkerBindingForPlan(input.plan, workspaceId);
    },
    instanceId: codingWorkerInstanceId,
    prepareWorker: async (instanceId, binding, taskKey) => {
      const runId = currentModelAccessRunId();
      if (!runId) throw new Error('No run is in scope to delegate a coding task from.');
      await prepareCodingWorker(instanceId, binding, { taskKey, runId, toolSelections: turnSelections(input.plan) });
    },
    client: cloudflareCodingWorkerClient(),
    responseState: () => responseState(currentWorkspaceRegistry()),
    onWorkerStarted: (model) => input.onWorkerStarted({ schemaVersion: 1, model }),
    onWorkerUsage: input.onWorkerUsage,
    onMilestone: input.onMilestone,
    publishProgress: (status) => publishActivityStatus(input.coordinatorId, status),
    recordedPullRequest: async (session) => {
      const stub = await session.activatable();
      return (await stub.getTurnProgress?.())?.pullRequest;
    },
    taskRecords: threadCodingTaskRecords(() => input.sandboxConversationKey ?? runtimePlanWorkspaceConversationKey(input.plan)),
    ...(input.pendingMessages ? { pendingMessages: input.pendingMessages } : {}),
    ...(input.turnStopped ? { turnStopped: input.turnStopped } : {}),
  };
}

/**
 * Each job's active-task record on the run's Sandbox Durable Object: the
 * default workspace's, which also keeps the workspace roster. Every named
 * workspace is its own Durable Object, so this one place lets a stop find
 * every job the run waits on. Reaching it starts no container.
 */
function threadCodingTaskRecords(conversationKey: () => string): CodingTaskRecordStore {
  const stub = reconnectingSandboxStub(async (): Promise<SandboxCodingTaskStub> => {
    const { getCloudflareContext } = await import('@flue/runtime/cloudflare');
    return sandboxStub(getCloudflareContext().env, defaultWorkspaceId(conversationKey()));
  });
  return {
    put: (hostTurnId, record) => stub.putCodingTask(hostTurnId, record),
    settle: (hostTurnId, taskKey) => stub.settleCodingTask(hostTurnId, taskKey),
    list: async (hostTurnId) => (await stub.readCodingTasks(hostTurnId)).flatMap((entry) => {
      const record = parseCodingTaskRecord(entry);
      return record ? [record] : [];
    }),
  };
}

export async function prepareCodingWorker(
  instanceId: string,
  binding: CodingWorkerBinding,
  delegation: { taskKey: string; runId: string; toolSelections?: RuntimePlanV2['toolSelections'] },
  dependencies: {
    env?: () => Promise<Record<string, unknown>>;
    record?: typeof recordWorkspaceObject;
    stage?: typeof stageCodingWorkerBinding;
    stageRun?: typeof stageCodingWorkerRun;
  } = {},
): Promise<void> {
  const env = await (dependencies.env ?? coordinatorEnv)();
  const bindingName = agentObjectBindingName(CHICKPEA_CODING_WORKER_AGENT_NAME);
  if (binding.schemaVersion === 2) {
    await (dependencies.record ?? recordWorkspaceObject)(env, { kind: 'coding_worker', name: instanceId });
    await (dependencies.stage ?? stageCodingWorkerBinding)(env, bindingName, instanceId, binding);
  }
  await (dependencies.stageRun ?? stageCodingWorkerRun)(
    env,
    bindingName,
    instanceId,
    await codingWorkerSubmissionId(instanceId, delegation.taskKey),
    {
      runId: delegation.runId, agentId: binding.agentId,
      ...(delegation.toolSelections ? {
        tools: { version: 1, provider: providerPrefix(binding.codingModel.model), selections: delegation.toolSelections },
      } : {}),
    },
  );
}

async function coordinatorEnv(): Promise<Record<string, unknown>> {
  const { getCloudflareContext } = await import('@flue/runtime/cloudflare');
  return getCloudflareContext().env;
}

const responseStates = new WeakMap<WorkspaceTurnRegistry, WorkspaceTaskResponseState>();

/** One bookkeeping object per submission, keyed by its workspace registry. */
function responseState(registry: WorkspaceTurnRegistry | undefined): WorkspaceTaskResponseState {
  if (!registry) return emptyWorkspaceTaskResponseState();
  let state = responseStates.get(registry);
  if (!state) {
    state = emptyWorkspaceTaskResponseState();
    responseStates.set(registry, state);
  }
  return state;
}

/** Whether this submission has a coding task running in the workspace with this id. */
export function workspaceTaskRunning(workspaceId: string): boolean {
  const registry = currentWorkspaceRegistry();
  return registry ? (responseStates.get(registry)?.running.get(workspaceId) ?? 0) > 0 : false;
}

/**
 * Dispatch through Flue's `init()` and observe through the bounded reader on
 * the worker's Durable Object namespace. The agent module is imported lazily,
 * on the first task.
 */
function cloudflareCodingWorkerClient(): CodingWorkerClient {
  const workerHandle = async (instanceId: string): Promise<AgentInstanceHandle> => {
    const { CodingWorker } = await import('./coding-worker.ts');
    return init(CodingWorker, { id: instanceId });
  };
  return {
    handle: (instanceId) => {
      let worker: Promise<AgentInstanceHandle> | undefined;
      const get = () => (worker ??= workerHandle(instanceId));
      return {
        dispatch: async (request) => (await get()).dispatch(request),
        abort: async () => (await get()).abort(),
      };
    },
    observe: async ({ instanceId, receipt, onProgress, signal }) => {
      const onEvent = createProgressRelay(receipt.submissionId, onProgress);
      const { getCloudflareContext } = await import('@flue/runtime/cloudflare');
      const reader = createCloudflareBoundedAgentReplyReader(
        getCloudflareContext().env as Record<string, unknown>,
        CHICKPEA_CODING_WORKER_AGENT_NAME,
      );
      const reply = await reader({ handle: await workerHandle(instanceId), instanceId, receipt, onEvent, signal });
      return flueCodingWorkerReply(reply);
    },
    settled: async ({ instanceId, submissionId }) => {
      const { getCloudflareContext } = await import('@flue/runtime/cloudflare');
      return agentSubmissionSettledBounded(getCloudflareContext().env as Record<string, unknown>, {
        agentName: CHICKPEA_CODING_WORKER_AGENT_NAME,
        instanceId,
        submissionId,
      });
    },
  };
}

export function flueCodingWorkerReply(reply: AgentReply): CodingWorkerReply {
  const metadata = parseChickpeaResponseMetadata(reply.metadata?.[CHICKPEA_RESPONSE_METADATA_KEY]);
  return {
    text: reply.text,
    ...(metadata ? { usage: metadata.usage } : {}),
    ...(metadata?.returnedModel ? { returnedModel: metadata.returnedModel } : {}),
  };
}
