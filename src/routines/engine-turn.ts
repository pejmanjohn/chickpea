import { EngineStepError, linkCause, stepMarker } from '../observability/engine-failure.ts';
import { isDeepStrictEqual } from 'node:util';
import { getCurrentSystemPrompt, type Message } from '@earendil-works/pi-ai';
import { FlueError, type DeliveredMessage } from '@flue/runtime';

import { engineAccess } from '../agents/engine-route.ts';
import { boundedOwnerWait } from '../agents/hosted-attempt.ts';
import { engineSettings } from '../agents/engine-settings.ts';
import type { EngineTurn } from '../agents/engine-turn.ts';
import { assertRuntimePlanInstallation } from '../agents/runtime-plan.ts';
import { parseRoutineExecutionInitialData, type RoutineExecutionInitialData } from '../agents/routine-execution-data.ts';
import { SlackHarnessTurn } from '../agents/slack-harness.ts';
import { requireEngineAdmission } from '../config/engine-authority.ts';
import { hostedOccurrenceRefusal } from '../config/hosted-refusal.ts';
import { routeRefusal, warmRefusal } from '../config/hosted-engine.ts';
import { workspaceVendor } from '../config/model-route-record.ts';
import { assertInstallationOwnership, deploymentServesManyInstallations } from '../config/installation-scope.ts';
import { ModelAccessError } from '../config/model-access.ts';
import { type PlatformEnv } from '../config/state-backend.ts';
import { tagStateStub } from '../config/state-rpc.ts';
import { currentRequestEnvelopeText, isCurrentRequestContinuationMarker, parseModelVisibleCurrentRequestEnvelope } from '../memory/tool-policy.ts';
import { currentWorkspaceRegistry } from '../sandbox/workspace-registry.ts';
import { EngineLinkRefused, occurrenceHost } from '../sandbox/native/engine-host.ts';
import type { NativeEngineId } from '../sandbox/native/engine-config.ts';
import { specs } from '../sandbox/native/engine-spec.ts';
import { FILE_DELIVERY_PENDING_TOOLS, fileCheckSignal } from '../slack/file-delivery-completion.ts';
import { checkRoutineFiles } from '../slack/presentation-tool-policy.ts';
import { resolveSlackRunPrincipal } from '../slack/run-principal.ts';
import { savedImageReader, scheduledWorkspace } from './engine-tools.ts';
import { lookupOccurrenceExecution } from './engine-execution.ts';
import { prepareOccurrenceReports } from './engine-report.ts';

export interface ScheduledTurn extends EngineTurn {
  takeRequestId(): string | undefined;
  useSavedImage: ReturnType<typeof savedImageReader>;
  workspace: typeof scheduledWorkspace;
  instanceId: string;
  submissionId: string;
  engine: NativeEngineId;
  modelId: string;
  verify(data: RoutineExecutionInitialData, delivery: DeliveredMessage): void;
  finish(result: unknown, callId: string): Promise<void>;
}

function refuse(): never {
  throw new ModelAccessError('scope_missing', 'No persisted run binds model access for this attempt.');
}

function escape(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

type Signal = Extract<DeliveredMessage, { kind: 'signal' }>;

// Match Flue's entire signal, including the nested current-request envelope, before opening a job.
function rendered(signal: Signal) {
  const attrs = Object.entries(signal.attributes ?? {}).map(([key, value]) =>
    ' ' + key + '="' + escape(value).replaceAll('"', '&quot;') + '"').join('');
  const tag = signal.tagName ?? 'signal';
  return '<' + tag + ' type="' + signal.type + '"' + attrs + '>\n' + escape(signal.body) + '\n</' + tag + '>';
}

function scheduledPrompt(signal: Signal, repair: Signal, messages: Message[]) {
  const users = messages.flatMap(item => {
    if (item.role !== 'user' || isCurrentRequestContinuationMarker(item)) return [];
    const content = item.content;
    if (typeof content === 'string') return [content];
    if (content.length === 1 && content[0]?.type === 'text') return [content[0].text];
    throw new EngineStepError('engine_turn_invalid');
  });
  const [message, fileCheck] = users;
  if (users.length > 2 || message !== rendered(signal) || !parseModelVisibleCurrentRequestEnvelope(message) ||
      (fileCheck !== undefined && fileCheck !== rendered(repair))) {
    throw new EngineStepError('engine_turn_invalid');
  }
  return { instructions: getCurrentSystemPrompt(messages), message, ...(fileCheck ? { fileCheck } : {}) };
}

export async function scheduledEngineAccess(env: PlatformEnv, instanceId: string, submissionId: string) {
  await requireEngineAdmission(env);
  const stub = tagStateStub(env);
  const lookup = await lookupOccurrenceExecution(stub, instanceId, submissionId, true);
  if (!lookup?.envelope) return refuse();
  const { target, envelope, check } = lookup;
  const { message } = envelope;
  const data = parseRoutineExecutionInitialData(envelope.initialData);
  const plan = data.runtimePlan;
  assertRuntimePlanInstallation(plan, instanceId);
  assertInstallationOwnership(plan.installation, env);
  if (message.attributes.occurrenceId !== target.occurrenceId || plan.agentId !== target.agentId ||
      plan.actorMembershipId !== target.runsAsMembershipId || plan.model !== target.model ||
      plan.runtimeModelRoute?.source !== 'native_engine' || plan.runtimeModelRoute.engine !== target.engine) return refuse();
  const request = currentRequestEnvelopeText(message.body);
  if (!request || message.kind !== 'signal' || message.type !== 'schedule') return refuse();
  const repair = fileCheckSignal(plan, message, request);
  const hosted = deploymentServesManyInstallations(env);
  const route = plan.modelRoute;
  const { loadEngineModels } = await import('../model-catalog/refresh.ts');
  const { CfSettingsStore } = await import('../config/cf-state-proxies.ts');
  const [reports] = await Promise.all([
    prepareOccurrenceReports(stub, target), loadEngineModels(new CfSettingsStore(stub), env),
  ]);
  if (!reports) return refuse();
  if (hosted) {
    const reason = !route || !workspaceVendor(route.provider) || !plan.runtimeModel ? 'route'
      : await warmRefusal(env, route.provider) || routeRefusal(env, plan);
    if (reason) {
      hostedOccurrenceRefusal('bind', reason, target.occurrenceId, env, submissionId);
      return refuse();
    }
  }
  let stopped = false;
  const hostedCheck = async (starting = false, nonce?: string) => {
    const site = nonce ? 'permit' : 'check';
    const by = Math.min(target.expiresAt, Date.now() + 15_000);
    const decision = await boundedOwnerWait(() => check(starting, nonce), by).catch(() => undefined);
    if (decision === undefined) {
      hostedOccurrenceRefusal(site, 'timeout', target.occurrenceId, env, submissionId);
      return 'turn_ended' as const;
    }
    if (typeof decision === 'string' && decision !== 'allowed') {
      if (decision === 'stopped') stopped = true;
      hostedOccurrenceRefusal(site, decision, target.occurrenceId, env, submissionId);
      if (decision === 'route_changed' || decision === 'renewal_failed' ||
          decision === 'member_inactive' || decision === 'agent_changed') await reports.onRefusal(decision);
    }
    return decision;
  };
  const access = hosted ? { env, engineModel: plan.runtimeModel!, agentId: plan.agentId, runId: submissionId }
    : engineAccess(env, plan, submissionId);
  const host = occurrenceHost(env, target, { ...reports, ...(hosted ? { route } : {}) });
  const { turnJobId } = host.turn;
  const spec = specs[target.engine];
  let launches = 0;
  let verified = false;
  let terminal: Promise<void> | undefined;
  const harness = new SlackHarnessTurn({
    env, turnJobId, submissionId, settings: engineSettings(plan, target.engine, env), tools: 'mounted', reserved: spec.reserved,
    exportOnlyRepair: 'schedule',
    prompt: messages => verified ? scheduledPrompt(message, repair, messages) : refuse(),
    cleanup: {
      terminal: (calls, fileCheck) => fileCheck || !calls.some(call => FILE_DELIVERY_PENDING_TOOLS.has(call.name)),
      release: host.release,
    },
    async authorize(phase) {
      if (hosted) {
        if (phase === 'permit') return host.authorizePermit(hostedCheck);
        return await hostedCheck() === 'allowed';
      }
      const decision = await check(launches === 1 && phase === 'start');
      if (decision === 'stopped') stopped = true;
      return typeof decision === 'object' && decision.kind === 'workspace' && host.authorizeSource(decision.source);
    },
    open(_expiresAt, reason) {
      if (terminal || (launches && reason !== 'memory' && reason !== 'file_check' && !(reason === 'tools' && spec.fixedTools))) {
        throw new EngineStepError('engine_launch_refused');
      }
      launches++;
      return host.open();
    },
  });
  async function close() {
    try {
      try { await harness.close(); }
      finally {
        if (!await host.release()) throw new EngineStepError('engine_revocation_unconfirmed');
      }
    } catch (cause) {
      throw new FlueError({ type: 'routine_engine_close',
        message: cause instanceof EngineStepError ? stepMarker(cause.reason)
          : cause instanceof EngineLinkRefused ? stepMarker(linkCause(cause.reason))
          : 'The routine could not complete safely.',
        details: '', dev: '', cause });
    } finally {
      // Finish the occurrence's workspaces before the terminal tool can release a result.
      if (plan.codingWorkspace) await currentWorkspaceRegistry()?.drain();
    }
  }

  let requestId: string | undefined;
  const occurrence: ScheduledTurn = {
    useSavedImage: savedImageReader(),
    workspace: scheduledWorkspace,
    failureJobId: () => stopped ? undefined : turnJobId,
    instanceId, submissionId, engine: target.engine, modelId: host.turn.apiModel,
    verify(actual, delivery) {
      if (!isDeepStrictEqual(actual, data) || delivery.kind !== 'signal') return refuse();
      const initial = delivery.type === 'schedule' && delivery.body === message.body &&
        isDeepStrictEqual(delivery.attributes, message.attributes) && resolveSlackRunPrincipal(delivery, plan)?.origin === 'schedule';
      if (!initial && !(verified && isDeepStrictEqual(delivery, repair))) return refuse();
      verified = true;
    },
    get pictureReceiver() { return harness.pictureReceiver; },
    harness, onPlanLimit: reports.onPlanLimit,
    takeReport(onUnspent) {
      const report = host.takeReport(onUnspent);
      requestId = report ? host.requestId : undefined;
      return report;
    },
    takeRequestId() {
      const id = requestId;
      requestId = undefined;
      return id;
    },
    async finish(result, callId) {
      checkRoutineFiles();
      await (terminal ??= harness.finishRoutine(result, callId, close));
    },
    close: () => terminal ?? close(),
  };
  return { ...access, earlyRequestId: reports.earlyRequestId, runKind: 'scheduled' as const, occurrence };
}
