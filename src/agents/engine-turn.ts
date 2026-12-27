import { engineLog, submissionFields } from '../observability/engine-log.ts';
import { EngineStepError } from '../observability/engine-failure.ts';
import { decodeEngine, specs, encodeEngine } from '../sandbox/native/engine-spec.ts';
import type { HostedReason } from '../config/hosted-refusal.ts';
import { currentHostedAttempt } from '../config/model-access.ts';
import { engineAuthorityVia } from '../config/cf-state-proxies.ts';
import {
  engineAuthorityRequest, type ScopedEngineDecision, type EngineAuthorityDecision, type EngineAuthorityRequest,
} from '../config/engine-authority.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { tagStateStub } from '../config/state-rpc.ts';
import type { EngineRoute } from '../sandbox/native/engine-config.ts';
import { MAX_TURN_LAUNCHES, type EngineReport } from '../sandbox/native/engine-contract.ts';
import { opaqueTurnRef } from '../observability/runtime-latency.ts';
import { engineHost, EngineLinkRefused, MainTiming, type EngineHost } from '../sandbox/native/engine-host.ts';
import { engineRouteFor, engineRouteRefusal } from './engine-route.ts';
import { engineSettings } from './engine-settings.ts';
import type { RuntimePlanV2 } from './runtime-plan.ts';
import { FILE_DELIVERY_PENDING_TOOLS } from '../slack/file-delivery-completion.ts';
import { hostAnswerRelease } from '../slack/presentation-tool-policy.ts';
import { SlackHarnessTurn } from './slack-harness.ts';
import { readStagedSlackTurnInput, type SlackTurnInput } from './turn-input.ts';

/**
 * One Slack turn of an Agent whose model steps a native engine answers. Flue
 * keeps the loop and runs every tool. Each launch is for the turn's own
 * requester and its commands are authorized against live state.
 */

/** What a step's authorization reads. */
export interface EngineAuthority {
  staged(turnJobId: string): SlackTurnInput | undefined;
  route(agentId: string, canonicalModel: string): EngineRoute | undefined;
  check(request: EngineAuthorityRequest): Promise<ScopedEngineDecision>;
}

export function liveEngineAuthority(env: PlatformEnv | undefined): EngineAuthority {
  return {
    staged: (turnJobId) => readStagedSlackTurnInput(turnJobId),
    route: (agentId, canonicalModel) => engineRouteFor(env, agentId, canonicalModel, true),
    check: request => engineAuthorityVia(tagStateStub(env), request),
  };
}

export interface EngineTurnContext {
  turnJobId: string;
  instanceId: string;
  submissionId: string;
  authority: EngineAuthority;
  starting?: boolean;
  authorizeSource?: EngineHost['authorizeSource'];
  onStateRead?(): void;
  onStop?(): void;
}

export type EngineStepRefusal = Exclude<EngineAuthorityDecision, 'allowed'>;

/** The first reason the engine may not act for this turn now, if any. */
export async function engineStepRefusal(turn: EngineTurnContext): Promise<EngineStepRefusal | undefined> {
  const { authority } = turn;
  const staged = authority.staged(turn.turnJobId);
  if (staged?.submissionId !== turn.submissionId || staged.instanceId !== turn.instanceId) return 'not_staged';
  const plan = staged.runtimePlan;
  const refused = engineRouteRefusal(authority.route(plan.agentId, plan.model), plan);
  if (refused) return refused;
  const request = engineAuthorityRequest(turn, plan, plan.actorMembershipId);
  if (staged.early) request.early = staged.early;
  else if (turn.starting && plan.runtimeModelRoute?.source === 'native_engine' && plan.runtimeModelRoute.engine === 'codex') {
    request.claimBy = Date.now() + 15_000;
  }
  turn.onStateRead?.();
  // The harness also bounds authorization by the remaining launch lifetime.
  const timeout = Promise.withResolvers<'turn_ended'>();
  const timer = setTimeout(() => timeout.resolve('turn_ended'), 15_000);
  try {
    const decision = await Promise.race([authority.check(request), timeout.promise]);
    if (typeof decision === 'object') return decision?.kind === 'workspace' && decision.source &&
      turn.authorizeSource?.(decision.source) ? undefined : 'route_changed';
    switch (decision) {
      case 'allowed': return turn.authorizeSource ? 'route_changed' : undefined;
      case 'stopped': turn.onStop?.(); return 'turn_ended';
      case 'not_staged': case 'route_changed': case 'not_owner': case 'agent_changed':
      case 'member_inactive': return decision;
      default: return 'turn_ended';
    }
  } catch {
    return 'turn_ended';
  } finally {
    clearTimeout(timer);
  }
}

export async function authorizeEngineStep(turn: EngineTurnContext): Promise<boolean> {
  const refusal = await engineStepRefusal(turn);
  if (refusal) engineLog('warn', { ...submissionFields(turn.submissionId), event: 'chickpea.native_engine.step_refused', refusal });
  return refusal === undefined;
}

export interface EngineTurn {
  readonly submissionId?: string;
  failureJobId?(): string | undefined;
  readonly pictureReceiver?: SlackHarnessTurn['pictureReceiver'];
  beginStep?(): void;
  stopped?(): boolean;
  onPlanLimit?(): Promise<void>;
  readonly prepareSummary?: SlackHarnessTurn['prepareSummary'];
  readonly harness: Pick<SlackHarnessTurn, 'step'> & Partial<Pick<SlackHarnessTurn, 'stageUploads' | 'logSummary'>>;
  /** The Worker's own count of the step's model request, once. */
  takeReport(onUnspent?: () => void): EngineReport | undefined;
  /** Ends the grant. A pending draft requires confirmed revocation at operation exit. */
  close(): Promise<void>;
}

export interface OpenEngineTurn {
  env: PlatformEnv | undefined;
  plan: RuntimePlanV2;
  turnJobId: string;
  instanceId: string;
  submissionId: string;
  early?: SlackTurnInput['early'];
  shadow?: unknown;
  host?: EngineHost;
  authority?: EngineAuthority;
}

export function openEngineTurn(input: OpenEngineTurn): EngineTurn {
  const { plan, turnJobId, instanceId, submissionId } = input;
  const claude = currentHostedAttempt();
  const refs = submissionFields(submissionId);
  if (claude) {
    const refuse = (reason: HostedReason) => {
      claude.report('turn', reason);
      return new EngineLinkRefused('no_grant');
    };
    if (claude.turnJobId !== turnJobId) throw refuse('active_turn');
    if (claude.instanceId !== instanceId) throw refuse('instance');
    if (claude.submissionId !== submissionId) throw refuse('submission');
    if (plan.harnessRevision !== claude.plan.harnessRevision) throw refuse('harness_revision');
    if (input.early) throw refuse('early');
    if (input.authority) throw refuse('alternate_authority');
    if (input.host) throw refuse('alternate_host');
    if (!claude.live()) throw new EngineLinkRefused('no_grant');
  }
  const authority = input.authority ?? liveEngineAuthority(input.env);
  const host = input.host ?? engineHost(input.env, turnJobId);
  const route = () => claude ? claude.live() ? { engine } : undefined : authority.route(plan.agentId, plan.model);
  const timing = new MainTiming();
  let launches = 0;
  let releasing: Promise<boolean> | undefined;
  const engine = decodeEngine(plan.runtimeModelRoute?.source === 'native_engine' ? plan.runtimeModelRoute : {});
  const spec = specs[engine];
  const reference = () => ({
    turnJobId, instanceId, flueSubmissionId: submissionId, agentId: plan.agentId,
    ...encodeEngine(engine), apiModel: plan.model.slice(spec.provider.length),
  });
  const release = () => {
    if (releasing) return releasing;
    releasing = !claude && launches === 0 && plan.actorMembershipId && plan.model.startsWith(spec.provider)
      ? host.release({ unclaimedOnly: true, turn: reference() })
      : host.release();
    return releasing;
  };
  let stopped = false;
  const onStop = () => { stopped = true; };
  const harness = new SlackHarnessTurn({
    env: input.env, turnJobId, submissionId, hostedChat: !!claude, settings: engineSettings(plan, engine, input.env),
    compaction: { model: plan.model, harness: engine, env: input.env },
    history: !input.early && !!input.shadow && typeof input.shadow === 'object' &&
      'reason' in input.shadow && input.shadow.reason === 'thread_history',
    // A legacy or size-limited stage has no prediction. Still count its first start.
    shadow: claude ? undefined : input.early ? { renderMs: 0, reason: 'static', ...(input.shadow && typeof input.shadow === 'object' ? input.shadow : {}),
      ...input.early } : input.shadow ?? null,
    tools: 'mounted',
    exportOnlyRepair: !!claude || !!plan.codingWorkspace,
    hostRelease: () => hostAnswerRelease(input.env, undefined, plan.conversation.channelId),
    reserved: spec.reserved,
    cleanup: {
      // Keep the erased grant for one authorized file repair until operation exit.
      terminal: (completed, fileCheck) => fileCheck || !completed.some(({ name }) => FILE_DELIVERY_PENDING_TOOLS.has(name)),
      release,
    },
    async authorize(phase) {
      if (phase === 'answer') timing.answer ??= timing.start('close', 'answer_to_flue');
      const finish = timing.start('link', `authorize_${phase}`);
      let count = 0;
      try {
        if (claude) {
          const decision = await claude.check(phase === 'permit' ? 'permit' : 'check');
          if (decision === 'stopped') onStop();
          finish(decision === 'allowed' ? 'ok' : 'refused', 1);
          return decision === 'allowed';
        }
        const allowed = await authorizeEngineStep({
          starting: launches === 1 && phase === 'start',
          turnJobId, instanceId, submissionId, authority, authorizeSource: host.authorizeSource, onStop, onStateRead: () => { count++; },
        });
        finish(allowed ? 'ok' : 'refused', count);
        return allowed;
      } catch (error) {
        finish('error', count);
        throw error;
      }
    },
    open(expiresAt, reason) {
      const current = route();
      // A message folded into the turn could come from another requester.
      const replacement = reason === 'summary' || reason === 'memory' || reason === 'file_check' || (reason === 'tools' && spec.fixedTools);
      const hostedLaunch = launches === 0 ? reason === undefined : launches === 1 && reason === 'file_check' && !releasing;
      const denied = claude ? !hostedLaunch : launches >= MAX_TURN_LAUNCHES || (launches > 0 && !replacement);
      const refusal = denied ? 'relaunch' : engineRouteRefusal(current, plan);
      if (refusal || !current) {
        engineLog('warn', { ...refs, event: 'chickpea.native_engine.launch_refused', refusal });
        throw new EngineStepError('engine_launch_refused');
      }
      launches++;
      return host.open(reference(), expiresAt, timing, launches === 1 ? input.early : undefined,
        claude && reason === 'file_check' ? reason : undefined);
    },
  });
  return {
    submissionId,
    failureJobId: () => stopped ? undefined : turnJobId,
    ...(!claude && { prepareSummary: harness.prepareSummary }),
    get pictureReceiver() { return harness.pictureReceiver; },
    harness: {
      stageUploads: harness.stageUploads,
      async step(...args) {
        try {
          const step = await harness.step(...args);
          timing.answer?.();
          return step;
        } catch (error) {
          // A Stop can reach the companion before either the abort or
          // the next authority check reaches Flue.
          if (!stopped && (args[1].aborted || error instanceof EngineLinkRefused)) {
            const finish = timing.start('link', 'authorize_interruption');
            let count = 0;
            if (claude) {
              if (await claude.check('check').catch(() => undefined) === 'stopped') onStop();
            } else await engineStepRefusal({ turnJobId, instanceId, submissionId, authority, onStop,
              onStateRead: () => { count++; } });
            finish('refused', count);
          }
          if (args[3] || stopped || args[1].aborted || error instanceof EngineLinkRefused) {
            // Collect the last report before the provider ends the request.
            // close() retries if this confirmation is lost.
            await harness.close().catch(() => release());
          }
          timing.answer?.(stopped ? 'refused' : 'error');
          throw error;
        } finally {
          delete timing.answer;
        }
      },
    },
    stopped: () => stopped,
    beginStep() {
      timing.firstLink = timing.start('link', 'step_to_link');
    },
    takeReport: onUnspent => host.takeReport(onUnspent),
    async close() {
      const started = Date.now();
      const pendingDraft = !releasing && harness.hasAnswer;
      try {
        await harness.close();
      } catch {
        // An interrupted step still needs revocation even if Stop or erase failed.
        engineLog('warn', { ...refs, event: 'chickpea.native_engine.cleanup_unconfirmed' });
      }
      const sessionMs = Date.now() - started;
      let released = false;
      try {
        released = await release();
      } finally {
        timing.firstLink?.('refused');
        timing.flush('main', { ...refs, turnRef: opaqueTurnRef(turnJobId)!, launchRef: timing.launchRef });
      }
      if (!released) engineLog('warn', { ...refs, event: 'chickpea.native_engine.cleanup_unconfirmed' });
      engineLog('log', { ...refs, event: 'chickpea.native_engine.closed', sessionMs, releaseMs: Date.now() - started - sessionMs, released });
      if (pendingDraft && !released) throw new EngineStepError('engine_revocation_unconfirmed');
    },
  };
}
