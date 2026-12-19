import { AsyncLocalStorage } from 'node:async_hooks';

import type { FlueExecutionInterceptor } from '@flue/runtime';

import { readStagedSlackObservationTarget } from '../agents/turn-input.ts';
import {
  getSlackStateStore,
  getWorkStore,
  isCloudflareTarget,
  type PlatformEnv,
} from '../config/state-backend.ts';
import type { FlueObservationTarget } from '../slack/turn-job-types.ts';
import type { RunExecutionId, WorkStore } from './types.ts';
import type { WorkTraceCorrelation } from './trace-correlation.ts';

interface InvocationState {
  instanceId: string;
  submissionId: string;
  target?: FlueObservationTarget;
  /** The state store's view of a staged target, awaited before the first model operation. */
  live?: Promise<FlueObservationTarget | undefined>;
  marking?: Promise<void>;
  /** An observe-mode mark failed: this invocation is not marked again. */
  markUnavailable?: boolean;
}

interface ActiveFlueObservationContext {
  live?: Promise<FlueObservationTarget | undefined>;
  instanceId: string;
  submissionId: string;
  target?: FlueObservationTarget;
}

type MarkInvocation = (correlation: WorkTraceCorrelation) => Promise<void>;
type ResolveTarget = (
  instanceId: string,
  submissionId: string,
) => Promise<FlueObservationTarget | undefined>;

const invocationState = new AsyncLocalStorage<InvocationState>();

/** Current model-invisible framework coordinates for safe status observation. */
export function currentFlueObservationContext(): ActiveFlueObservationContext | undefined {
  const active = invocationState.getStore();
  return active
    ? {
        instanceId: active.instanceId,
        submissionId: active.submissionId,
        ...(active.live ? { live: active.live } : {}),
        ...(active.target ? { target: active.target } : {}),
      }
    : undefined;
}

/**
 * Resolve app-owned TurnJob correlation from Flue's instance/submission facts,
 * then persist invocation immediately before the first model operation. No
 * trace header, delivered attribute, or prompt-visible identifier is used.
 */
export function createWorkModelInvocationInterceptor(options: {
  resolveTarget?: ResolveTarget;
  markInvocation?: MarkInvocation;
} = {}): FlueExecutionInterceptor {
  const resolveTarget = options.resolveTarget ?? resolvePersistedObservationTarget;
  const markInvocation = options.markInvocation ?? markPersistedInvocation;
  return async (operation, context, next) => {
    if (operation.type === 'agent') {
      // Only interactive Slack agents are correlated through TurnJob state.
      // Routine intent has no canonical Work execution, while routine
      // execution owns its lifecycle directly in routines/execution.ts.
      // Sending either auxiliary agent's instance id to the Slack matcher
      // rejects its valid, domain-specific id before Flue can run it.
      if (context.agentName !== 'chickpea-slack-v2') return next();
      const instanceId = context.instanceId;
      const submissionId = context.submissionId;
      if (!instanceId || !submissionId) return next();
      // The staged copy knows nothing of a turn the runner has since ended;
      // the store does, so its read starts here and is awaited before the
      // first model operation instead of before the render.
      const staged = readStagedSlackObservationTarget(instanceId, submissionId);
      const live = resolveTarget(instanceId, submissionId);
      live.catch(() => undefined);
      const target = staged ?? await live;
      if (!target) throw correlationUnavailable();
      return invocationState.run({
        instanceId,
        submissionId,
        target,
        ...(staged ? { live } : {}),
      }, next);
    }
    if (operation.type !== 'model') return next();
    const active = invocationState.getStore();
    const correlation = active?.target?.workCorrelation;
    if (!active || !correlation) return next();
    if (active.live) {
      const current = await active.live;
      delete active.live;
      if (!current) throw correlationUnavailable();
    }
    // Observe mode marks at most once per invocation: a failed mark (its
    // execution missing, or the store unreachable) is not retried by every
    // later model operation, which sent one store read per operation.
    if (active.markUnavailable && correlation.mode !== 'enforce') return next();
    const marking = ensureInvocationMarked(active, correlation, markInvocation);
    if (correlation.mode === 'enforce') await marking;
    return next();
  };
}

export const workModelInvocationInterceptor = createWorkModelInvocationInterceptor();

function correlationUnavailable(): Error {
  return new Error('Slack TurnJob observation correlation is unavailable.');
}

function ensureInvocationMarked(
  state: InvocationState,
  correlation: WorkTraceCorrelation,
  markInvocation: MarkInvocation,
): Promise<void> {
  state.marking ??= markInvocation(correlation).catch((error: unknown) => {
    if (correlation.mode === 'enforce') {
      delete state.marking;
      throw error;
    }
    state.markUnavailable = true;
    console.warn('[work] model invocation marker unavailable; legacy execution will continue');
  });
  return state.marking;
}

async function resolvePersistedObservationTarget(
  instanceId: string,
  submissionId: string,
): Promise<FlueObservationTarget | undefined> {
  const store = getSlackStateStore(await currentPlatformEnv());
  if (!store.matchFlueObservation) return undefined;
  return store.matchFlueObservation(instanceId, submissionId, true);
}

async function markPersistedInvocation(correlation: WorkTraceCorrelation): Promise<void> {
  const store = getWorkStore(await currentPlatformEnv());
  await markWorkModelInvocation(store, correlation);
}

async function markWorkModelInvocation(
  store: WorkStore,
  correlation: WorkTraceCorrelation,
  invokedAt = Date.now(),
): Promise<void> {
  const execution = await store.getRunExecution(
    correlation.runExecutionId as RunExecutionId,
  );
  if (!execution || execution.runId !== correlation.runId) {
    throw new Error('Canonical RunExecution correlation is unavailable.');
  }
  await store.markRunExecutionInvoked({
    executionId: execution.id,
    fencingToken: execution.fencingToken,
    invokedAt,
  });
}

async function currentPlatformEnv(): Promise<PlatformEnv | undefined> {
  if (!isCloudflareTarget()) return undefined;
  const { getCloudflareContext } = await import('@flue/runtime/cloudflare');
  return getCloudflareContext().env as PlatformEnv;
}
