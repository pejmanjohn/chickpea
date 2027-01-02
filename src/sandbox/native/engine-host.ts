import { exitCause, type ExitCause } from '../../observability/engine-exit.ts';
import { engineLog, submissionFields } from '../../observability/engine-log.ts';
import { EngineStepError } from '../../observability/engine-failure.ts';
import { CoreError } from '../../core-error.ts';
import { sourceGeneration, validSource, type ClaimSource } from './engine-source-contract.ts';
import { hostedSourceRefusal, sourceStarted } from '../../config/hosted-source-verifier.ts';
import type { FrozenModelRoute } from '../../config/model-route-record.ts';
import type { ScopedEngineDecision } from '../../config/engine-authority.ts';
import { installationScopeOfObjectName, requireInstallationScope } from '../../config/installation-scope.ts';
import type { EarlyReference } from '../../agents/turn-input.ts';
import { opaqueTurnRef } from '../../observability/runtime-latency.ts';
import { hostedRefusal, type HostedReason } from '../../config/hosted-refusal.ts';
import timers from 'node:timers/promises';
import { CHICKPEA_SUBMISSION_DURABILITY } from '../../agents/submission-durability.ts';
import { currentHostedAttempt, currentRunFees } from '../../config/model-access.ts';
import { isDeepStrictEqual } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { is } from 'valibot';

import { closedReason } from './engine-link-log.ts';
import { connectEngine } from './engine-connection.ts';
import { decodeEngine, engineSpec, specs } from './engine-spec.ts';
import { engineSandboxId, isOccurrenceRef, occurrenceRef, type OccurrenceId } from './engine-config.ts';
import type { ClaimRetry, CompletedSlackTool, SlackHarnessLink } from '../../agents/slack-harness.ts';
import { reconnectingSandboxStub } from '../reconnect.ts';
import { ENGINE_TURN_MAX_MS, pagePdf, type RestoredFileCheck } from './daemon-protocol.ts';
import {
  type EngineJob, type EngineRpc,
  type EngineLinkCall, type EngineLinkRefusal, type EngineLinkResult, type EngineReport, type EngineTurnRef,
} from './engine-contract.ts';
import { EngineTiming } from './engine-timing.ts';
import { readProgress, engineLinkRequest, MAX_ENGINE_IMAGE_BYTES, MAX_ENGINE_RESULT_LENGTH, type EngineLinkRequest } from './practice-worker.ts';

/**
 * The Agent object's side of a native engine's link. Each turn has one
 * engine object. A hosted turn can retry a refused first claim on that
 * object without opening another launch or replaying a model request. Its
 * one replacement launch is for the file check of its own first answer.
 */

/** How long the host waits for durable revocation. The companion alarm retries unfinished cleanup. */
const RELEASE_DEADLINE_MS = 6_000;

export type EngineSandbox = Pick<EngineRpc, 'engineLink'>;

export class EngineLinkRefused extends CoreError {
  constructor(readonly reason: EngineLinkRefusal, readonly monthlyHours?: number, readonly failure?: ExitCause) {
    super('The engine link refused a command.');
    this.name = 'EngineLinkRefused';
  }
}

export class SubscriptionBusy extends EngineLinkRefused {
  constructor() { super('capacity'); }
}

async function retryClaim({ signal, permit }: ClaimRetry, ms: number, by: number) {
  const remaining = by - Date.now();
  if (remaining <= 0) return false;
  await timers.setTimeout(Math.min(remaining, ms + Math.floor(Math.random() * 500)), undefined, { signal });
  if (Date.now() >= by) return false;

  // A late permit may finish, but only this waiter can send the next claim.
  const expired = Promise.withResolvers<false>();
  const timer = setTimeout(() => expired.resolve(false), by - Date.now());
  try {
    const allowed = await Promise.race([permit().then(() => true), expired.promise]);
    signal.throwIfAborted();
    return allowed && Date.now() < by;
  } finally {
    clearTimeout(timer);
  }
}

export class MainTiming extends EngineTiming {
  launchRef: string = randomUUID();
  firstLink?: ReturnType<EngineTiming['start']>;
  answer?: ReturnType<EngineTiming['start']>;
}

interface PredictedRelease {
  turn: EngineTurnRef;
  unclaimedOnly: boolean;
}

export interface EngineHostLink extends SlackHarnessLink {
  readonly media?: boolean;
  exchange(request: EngineLinkRequest, terminal?: boolean, retry?: ClaimRetry): Promise<unknown>;
}

export interface EngineHost {
  authorizeSource?(source: ClaimSource): boolean;
  prepare(turn: EngineTurnRef, readyBy?: number): Promise<EngineLinkResult>;
  open(turn: EngineTurnRef, expiresAt?: number, timing?: MainTiming, early?: EarlyReference, replacement?: 'file_check'): EngineHostLink;
  /** The usage report of the model request the current step permitted, once. Ends the step. */
  takeReport(onUnspent?: () => void): EngineReport | undefined;
  /** False if the companion did not confirm revocation in time. */
  release(predicted?: PredictedRelease): Promise<boolean>;
}

/** One content-free line per page view that ends without a picture on this side. */
export function unrendered(outcome: 'unsupported' | 'refused', reason: EngineLinkRefusal | 'host' | 'mismatch' | 'error', submissionId?: string): undefined {
  engineLog('info', { ...submissionFields(submissionId), event: 'chickpea.native_engine.page_render', process: 'main', outcome, reason });
}

export function engineHost(
  env: Record<string, unknown> | undefined,
  turnJobId: string,
  dependencies: { sandbox?: EngineSandbox } = {},
): EngineHost {
  if (isOccurrenceRef(turnJobId)) throw new EngineLinkRefused('no_grant');
  return createHost(env, turnJobId, dependencies);
}

export interface OccurrenceTarget {
  occurrenceId: OccurrenceId;
  instanceId: string;
  submissionId: string;
  agentId: string;
  runsAsMembershipId: string;
  engine: NonNullable<EngineTurnRef['engine']>;
  model: string;
  firstJobId: string;
  expiresAt: number;
}

/** Reconstruct the same cold claim or Stop from the winning dispatch. */
export function occurrenceHost(
  env: Record<string, unknown> | undefined,
  target: OccurrenceTarget,
  dependencies: HostDependencies & { route?: FrozenModelRoute | undefined } = {},
) {
  target = { ...target };
  const { engine, instanceId, agentId, firstJobId, expiresAt } = target;
  const installation = requireInstallationScope(env)?.installationId;
  if (installation && installationScopeOfObjectName(instanceId)?.installationId !== installation) {
    throw new EngineLinkRefused('no_grant');
  }
  const turn: EngineTurnRef = {
    turnJobId: occurrenceRef(target.occurrenceId), instanceId, agentId, engine,
    flueSubmissionId: target.submissionId, ...(installation ? { installation } : {}),
    apiModel: target.model.slice(specs[engine].provider.length),
  };
  if (installation) Object.freeze(turn);
  const host = createHost(env, turn.turnJobId, dependencies, firstJobId);
  return {
    turn,
    open: (timing?: MainTiming) => host.open(turn, expiresAt, timing),
    stop: () => host.stop(turn, expiresAt),
    authorizeSource: (source: ClaimSource) => !installation && host.authorizeSource!(source),
    async authorizePermit(check: (starting: boolean, nonce: string) => Promise<ScopedEngineDecision>) {
      const route = dependencies.route;
      if (!installation || !env || !route?.connection || route.harness !== engine ||
          route.connection.installationId !== installation || route.payer !== 'workspace-subscription') return false;
      const nonce = randomUUID();
      const decision = await check(false, nonce);
      if (typeof decision !== 'object' || decision.kind !== 'workspace') return false;
      const { source, occurrenceProof: proof } = decision;
      const reason = hostedSourceRefusal(env, source, specs[engine].provider.slice(0, -1) as ClaimSource['provider'], route.connection,
        { target, route, proof, nonce });
      if (reason) return hostedRefusal('source', reason, turn.turnJobId, env, turn.flueSubmissionId);
      if (!await sourceStarted(source, expiresAt)) return hostedRefusal('source', 'source_future', turn.turnJobId, env, turn.flueSubmissionId);
      if (Date.now() >= expiresAt || Date.now() >= source.authorizedAt + 15_000) {
        return hostedRefusal('source', 'source_expired', turn.turnJobId, env, turn.flueSubmissionId);
      }
      return host.authorizeSource!(structuredClone(source)) || hostedRefusal('source', 'source_pending', turn.turnJobId, env, turn.flueSubmissionId);
    },
    takeReport: host.takeReport,
    get requestId() { return host.spent > 1 ? firstJobId + ':' + host.spent : firstJobId; },
    release: () => host.release(),
  };
}

// Only the host that consumed a permit may send this exact call. No
// authorization survives serialization or a second trip through connectEngine.
const activeCalls = new WeakSet<EngineLinkCall>();
const openedAttempts = new WeakSet<object>();
export function consumeHostedLink(call: EngineLinkCall) { return activeCalls.delete(call); }

function firstSubmission(installationId: string, turn: EngineTurnRef) {
  const hash = createHash('sha256').update(JSON.stringify(['hosted-slack-first-v1', installationId,
    turn.turnJobId, turn.instanceId, turn.flueSubmissionId])).digest('hex');
  return [hash.slice(0, 8), hash.slice(8, 12), '5' + hash.slice(13, 16), '8' + hash.slice(17, 20), hash.slice(20, 32)].join('-');
}

export function stopHostedTurn(env: Record<string, unknown>, turn: EngineTurnRef, dispatched: number) {
  const installation = requireInstallationScope(env)?.installationId;
  if (!installation || isOccurrenceRef(turn.turnJobId)) throw new EngineLinkRefused('no_grant');
  return createHost(env, turn.turnJobId, {}).stop({ ...turn, installation }, dispatched + ENGINE_TURN_MAX_MS);
}

interface HostDependencies {
  sandbox?: EngineSandbox;
  onPlanLimit?(unspent?: boolean): Promise<void>;
  onRefusal?(reason: 'capacity'): Promise<void>;
}

function createHost(
  env: Record<string, unknown> | undefined,
  turnJobId: string,
  dependencies: HostDependencies,
  firstJobId?: string,
): EngineHost & { readonly spent: number; stop(turn: EngineTurnRef, expiresAt: number): Promise<boolean> } {
  const installationId = requireInstallationScope(env)?.installationId;
  const hostedOccurrence = !!installationId && !!firstJobId;
  const id = engineSandboxId(turnJobId, installationId);
  const attempt = installationId && currentHostedAttempt() || undefined;
  function reportRefusal(reason: HostedReason) {
    if (hostedOccurrence) hostedRefusal('host', reason, turnJobId, env, owner?.turn.flueSubmissionId);
    else attempt?.report('host', reason);
  }
  function refuse(reason: HostedReason) {
    reportRefusal(reason);
    return new EngineLinkRefused('no_grant');
  }
  if (attempt && attempt.installationId !== installationId) throw refuse('installation');
  if (attempt && attempt.turnJobId !== turnJobId) throw refuse('active_turn');
  let deploymentId: string | undefined;
  const connect = () => connectEngine(env, id, owner?.turn);
  let connections = 0;
  const sandbox = dependencies.sandbox ?? reconnectingSandboxStub(() => {
    connections++;
    return connect();
  });
  const opened: string[] = [];
  let consumer: string | undefined;
  let owner: { turn: EngineTurnRef; first: EngineJob } | undefined;
  let prediction: { turn: EngineTurnRef; first: EngineJob } | undefined;
  let releasing: Promise<boolean> | undefined;
  let timing: MainTiming | undefined;
  let spent = 0;
  let accounted = 0;
  // A missing acknowledgement is not proof that a permit went unused.
  let sealed = false;
  let permit: number | undefined;
  let report: EngineReport | undefined;
  let source: ClaimSource | undefined;
  let revision: string | undefined;
  let erasedForRepair = false;

  function authorizeSource(next: ClaimSource) {
    if (!validSource(next)) return false;
    if (installationId && (!hostedOccurrence || source || next.installationId !== installationId)) return false;
    if (source && sourceGeneration(source) !== sourceGeneration(next)) return false;
    source = next;
    deploymentId = next.installationId;
    return true;
  }

  async function link(call: EngineLinkCall): Promise<EngineLinkResult> {
    const cleanup = call.op === 'release' ? !call.unclaimedOnly :
      call.op === 'exchange' && (call.request.command.kind === 'stop' || call.request.command.kind === 'erase');
    const unavailable = { ok: false, reason: 'unavailable' } as const;
    if (!cleanup) return await send(call) ?? unavailable;
    // Re-read the same receipt on a dropped reply. A silent call can still
    // win while its retry runs, within the caller's original deadline.
    const slow = Promise.withResolvers<undefined>();
    const timer = setTimeout(slow.resolve, RELEASE_DEADLINE_MS / 2);
    try {
      const by = Date.now() + RELEASE_DEADLINE_MS;
      const first = send(call);
      let result = await Promise.race([first, slow.promise]);
      if (!result) {
        const retry = send(call, true);
        result = await Promise.race([first.then(value => value ?? retry), retry]);
      }
      for (const ms of [250, 1000, 4000]) {
        if (!result || result.ok || !result.pendingCleanup || Date.now() + ms >= by) break;
        await new Promise(resolve => setTimeout(resolve, ms));
        result = await send(call, true);
      }
      return result ?? unavailable;
    } finally {
      clearTimeout(timer);
    }
  }

  async function send(call: EngineLinkCall, fresh = false): Promise<EngineLinkResult | undefined> {
    timing?.firstLink?.();
    const phase = call.op === 'exchange' ? call.request.command.kind : call.op;
    const start = timing?.now();
    const finish = timing?.start('link', phase, start);
    try {
      // Speculation gets one attempt, including on a dropped connection.
      const active = attempt && (call.op === 'claim' || call.op === 'render' || call.op === 'exchange' &&
        call.request.command.kind !== 'erase' && call.request.command.kind !== 'stop');
      // A PDF leaves the Worker during the read, before the normal tool-result authorization.
      if (active && (call.op === 'render' ? await attempt.check('check') !== 'allowed' : !await attempt.refresh())) {
        return { ok: false, reason: 'no_grant' };
      }
      const target = attempt || hostedOccurrence || fresh || call.op === 'prepare' ? dependencies.sandbox ?? connect() : sandbox;
      const paid = call.op === 'claim' || call.op === 'exchange' && call.request.command.kind === 'permit';
      if (paid && (call.op === 'claim' || call.op === 'exchange')) {
        if (attempt) {
          if (currentHostedAttempt() !== attempt) throw refuse('relaunch');
          source = attempt.takeSource();
        }
        if (!source || engineSpec(call.request.job.harness)?.provider !== source.provider + '/') {
          reportRefusal(source ? 'source_provider' : 'source_missing');
          return { ok: false, reason: 'no_grant' };
        }
        if (hostedOccurrence && (Date.now() < source.authorizedAt - 1000 || Date.now() >= source.authorizedAt + 15_000)) {
          reportRefusal(Date.now() < source.authorizedAt ? 'source_future' : 'source_expired');
          source = undefined;
          return { ok: false, reason: 'no_grant' };
        }
        call.source = source;
        if (call.op === 'claim') {
          const connection = sourceGeneration(source);
          const wrongInstallation = call.turn.installation !== undefined && call.turn.installation !== source.installationId;
          if (wrongInstallation || call.turn.connection !== undefined && call.turn.connection !== connection) {
            reportRefusal(wrongInstallation ? 'source_installation' : 'source_generation');
            return { ok: false, reason: 'no_grant' };
          }
          call.turn.installation = source.installationId;
          call.turn.connection = connection;
        } else {
          if (!revision) {
            reportRefusal('revision_missing');
            return { ok: false, reason: 'no_grant' };
          }
          call.expectedRevision = revision;
        }
      }
      if (installationId) {
        call.installationId = installationId;
        if (attempt || hostedOccurrence || call.op === 'release' && call.stop && call.turn.installation === installationId) {
          call.deploymentId = installationId;
        }
        if (active || hostedOccurrence && (call.op === 'claim' || call.op === 'exchange')) activeCalls.add(call);
      } else if (deploymentId) call.deploymentId = deploymentId;
      if (attempt || hostedOccurrence && paid) source = undefined;
      const result = await target.engineLink(call);
      if (active && !await attempt.refresh()) return { ok: false, reason: 'no_grant' };
      if (result.ok && result.installationId !== installationId) return { ok: false, reason: 'unavailable' };
      if (paid && result.ok && 'source' in call && call.source) {
        if (result.sourceVersion !== 1 || result.bindingDigest !== call.source.bindingDigest ||
            installationId && result.sourceRevision !== undefined && result.sourceRevision !== call.source.revision) return { ok: false, reason: 'unavailable' };
        revision = result.sourceRevision ?? call.source.revision;
      }
      if (call.op === 'claim' && !call.replaces && result.ok && result.found) {
        timing?.start('link', `claim_${result.found}`, start)('ok', undefined, start);
      }
      finish?.(result.ok ? 'ok' : 'refused');
      return result;
    } catch (error) {
      finish?.('error');
      if (!error || typeof error !== 'object' ||
          !('overloaded' in error && error.overloaded || 'name' in error && error.name === 'AbortError')) return;
      return { ok: false, reason: 'unavailable' };
    }
  }

  async function release(predicted?: PredictedRelease, stop?: { turn: EngineTurnRef; first: EngineJob }) {
    const target = stop ?? (predicted ? { turn: predicted.turn, first: jobFor(predicted.turn) } : owner ?? prediction);
    if (!target) return true;
    const late = Promise.withResolvers<undefined>();
    const timer = setTimeout(late.resolve, RELEASE_DEADLINE_MS);
    try {
      const result = await Promise.race([link({
        op: 'release', ...target, ...(stop ? { stop: true } : {}),
        ...(consumer && opened.length === 1 ? { consumer } : {}), ...(predicted?.unclaimedOnly ? { unclaimedOnly: true } : {}),
        opened: !stop && !predicted && opened.length ? [...opened] : [target.first.submissionId],
      }), late.promise]);
      if (result?.ok && result.spent && result.spent > accounted && (firstJobId || permit !== undefined && result.report?.seq === permit)) {
        spent = result.spent;
        report = result.report;
        if (report?.refusal?.v === 1 && report.refusal.kind === 'plan_limit') await dependencies.onPlanLimit?.();
      }
      return result?.ok === true;
    } finally {
      clearTimeout(timer);
    }
  }

  function jobFor(turn: EngineTurnRef, expiresAt = Date.now() + ENGINE_TURN_MAX_MS, submissionId: string = randomUUID()) {
    return {
      hostId: id, harness: decodeEngine(turn), model: specs[decodeEngine(turn)].provider + turn.apiModel, fundingId: specs[decodeEngine(turn)].provider,
      instanceId: turn.instanceId, submissionId, generation: 1, expiresAt,
    };
  }

  return {
    authorizeSource,
    get spent() { return spent; },
    stop: (turn, expiresAt) => release(undefined, { turn, first: jobFor(turn, expiresAt, firstJobId ?? (installationId ? firstSubmission(installationId, turn) : undefined)) }),
    async prepare(turn, readyBy = Date.now() + 15_000) {
      if (attempt || releasing || owner || turn.turnJobId !== turnJobId) return { ok: false, reason: 'no_grant' };
      prediction ??= { turn, first: jobFor(turn) };
      return link({ op: 'prepare', engine: decodeEngine(turn), turn, readyBy });
    },
    open(turn, expiresAt, trace, early, replacement) {
      turn = { ...turn };
      const refs = submissionFields(turn.flueSubmissionId);
      timing ??= trace;
      if (releasing) throw refuse('ended');
      if (turn.turnJobId !== turnJobId) throw refuse('active_turn');
      if (attempt) {
        const engine = decodeEngine(turn);
        if (early) throw refuse('early');
        if (firstJobId || currentHostedAttempt() !== attempt) throw refuse('relaunch');
        if (owner) {
          // A different host cannot inherit the erased grant, even for the same staged job.
          if (replacement !== 'file_check' || opened.length !== 1 || !erasedForRepair ||
              expiresAt !== owner.first.expiresAt) throw refuse('relaunch');
          if (turn.connection !== undefined && turn.connection !== owner.turn.connection) throw refuse('source_generation');
        } else if (replacement || openedAttempts.has(attempt)) throw refuse('relaunch');
        if (turn.installation !== undefined && turn.installation !== attempt.installationId) throw refuse('installation');
        if (!attempt.live()) throw new EngineLinkRefused('no_grant');
        if (turn.instanceId !== attempt.instanceId) throw refuse('instance');
        if (turn.flueSubmissionId !== attempt.submissionId) throw refuse('submission');
        if (turn.agentId !== attempt.plan.agentId) throw refuse('agent');
        if (engine !== attempt.plan.harness) throw refuse('harness');
        if (specs[engine].provider + turn.apiModel !== attempt.plan.model) throw refuse('model_mismatch');
        if (owner) turn = { ...owner.turn };
        else {
          openedAttempts.add(attempt);
          turn.installation = attempt.installationId;
        }
      }
      const job = attempt
        ? jobFor(turn, attempt.dispatch + ENGINE_TURN_MAX_MS, owner ? undefined : firstSubmission(attempt.installationId, turn))
        : jobFor(turn, early?.expiresAt ?? expiresAt, owner ? undefined : firstJobId);
      if (installationId) Object.freeze(job);
      if (early) {
        if (owner) throw new EngineLinkRefused('no_grant');
        job.submissionId = early.executionId as typeof job.submissionId;
        // Stop may return the first report even before attach.
        permit = 1;
        consumer = randomUUID();
      }
      if (!owner && timing && !firstJobId) timing.launchRef = job.submissionId;
      owner ??= { turn, first: job };
      const replaces = opened.at(-1);
      let history: { restore: CompletedSlackTool[]; restoredFileCheck?: RestoredFileCheck } = { restore: [] };
      opened.push(job.submissionId);
      let maxImageBytes = 0;
      let pageBoot: string | undefined;
      async function renderPage(seq: number, pdf: Uint8Array, page: number, pages: number) {
        const boot = pageBoot;
        if (!boot || !pagePdf(pdf)) return unrendered('unsupported', 'host', turn.flueSubmissionId);
        const { pageJpeg } = await import('./pdf-page.ts');
        if (!maxImageBytes || releasing || pageBoot !== boot || opened.at(-1) !== job.submissionId) return unrendered('unsupported', 'host', turn.flueSubmissionId);
        // A stored ZIP member may be a view onto the entire archive.
        const body = pdf.byteLength === pdf.buffer.byteLength ? pdf : Uint8Array.from(pdf);
        // Bypass reconnect. A lost reply must not deliver the document twice.
        const result = await send({ op: 'render', job, boot, seq, pdf: body, page, pages,
          ...(early && consumer ? { consumer } : {}) }, true);
        if (result?.ok && result.pageBoot === boot && pageBoot === boot && result.seq === seq &&
            !releasing && opened.at(-1) === job.submissionId && pageJpeg(result.jpeg)) return result.jpeg;
        unrendered('refused', result?.ok === false ? closedReason(result.reason) : result ? 'mismatch' : 'error', turn.flueSubmissionId);
      }
      let followUp = false;
      let rejectedTool: number | undefined;
      let failure: ExitCause | undefined;
      // A denied first authority check precedes start. There is no session to erase.
      let unclaimed = hostedOccurrence && !replaces;
      return {
        get renderPage() { return pageBoot && maxImageBytes ? renderPage : undefined; },
        get failure() { return failure; },
        get rejectedTool() { return rejectedTool; },
        get followUp() { return followUp; },
        get unclaimed() { return unclaimed; },
        get media() { return maxImageBytes > 0; },
        get maxImageBytes() { return maxImageBytes; },
        job, firstPermit: true, ...(early ? { attaching: true as const } : {}), ...(specs[decodeEngine(turn)].fixedTools ? {} : { retool: true as const }), maxResultLength: MAX_ENGINE_RESULT_LENGTH,
        restore(completed, restoredFileCheck) {
          if (attempt && (!replaces || !restoredFileCheck || !completed.length || history.restoredFileCheck)) throw refuse('relaunch');
          history = { restore: [...completed], ...(restoredFileCheck ? { restoredFileCheck } : {}) };
        },
        async exchange(request, terminal = false, retry) {
          const { command } = request;
          if (installationId && (!isDeepStrictEqual(request.job, job) || 'followUp' in command ||
              command.kind === 'start' && ('images' in command.turn || 'previousAnswer' in command.turn))) {
            throw new EngineLinkRefused('no_grant');
          }
          if ('followUp' in command && (!followUp || command.kind !== 'permit' || command.seq === 1 ||
              request.job.submissionId !== job.submissionId || !is(engineLinkRequest, request))) throw new EngineLinkRefused('no_grant');
          if ('images' in command && (command.kind !== 'result' || !maxImageBytes ||
              installationId && (releasing || opened.at(-1) !== job.submissionId) ||
              request.job.submissionId !== job.submissionId || !is(engineLinkRequest, request))) {
            throw new EngineLinkRefused('no_grant');
          }
          let result: EngineLinkResult;
          const connection = connections || 1;
          if (command.kind === 'start') {
            if (attempt && replaces && !history.restoredFileCheck) throw refuse('relaunch');
            unclaimed = false;
            maxImageBytes = 0;
            sealed = false;
            pageBoot = undefined;
            permit = 1;
            report = undefined;
            if (early && consumer) {
              const { commandDigests, compareSubmission } = await import('../../agents/submission-digest.ts');
              const attachRequestedAt = Date.now();
              const mismatch = compareSubmission(early.digests, commandDigests(job, command)).mismatch;
              result = mismatch === 'none'
                ? await link({ op: 'claim', turn, request: { job, command }, attachBy: early.attachBy, consumer })
                : { ok: false, reason: 'no_grant' };
              engineLog('info', { ...refs, event: 'chickpea.native_engine.early_attach', turnRef: opaqueTurnRef(turnJobId),
                attachRequestedAt, ...(result.ok ? { attachAcceptedAt: Date.now() } : {}), mismatch,
                pages: result.ok && result.media === true && !!result.pageBoot });
            } else {
              const claim = () => link({ op: 'claim', turn, request: { job: request.job, command },
                ...(firstJobId ? { occurrenceReport: 1 as const } : {}), ...(replaces ? { replaces, ...history } : {}) });
              result = await claim();
              // Only a refused cold claim owns nothing. Replacements still own the previous grant.
              if (installationId && !replaces && retry) {
                const deadline = attempt ? attempt.dispatch + CHICKPEA_SUBMISSION_DURABILITY.timeoutMs : job.expiresAt;
                // Leave one owner RPC window for settlement at the turn deadline.
                const by = Math.min(Date.now() + 90_000, deadline - 15_000);
                let ms = 500;
                try {
                  while (!result.ok && result.reason === 'capacity' && result.monthlyHours === undefined) {
                    sealed = unclaimed = true;
                    if (!await retryClaim(retry, ms, by)) break;
                    sealed = unclaimed = false;
                    result = await claim();
                    ms = Math.min(ms * 2, 3_000);
                  }
                } finally {
                  if (unclaimed) releasing ??= Promise.resolve(true);
                }
              }
              if (attempt && !replaces && result.ok) currentRunFees()?.postChatFee();
              if (firstJobId && result.ok && result.occurrenceReport !== 1) throw new EngineLinkRefused('unavailable');
            }
          } else {
            if (command.kind === 'stop' || command.kind === 'erase') pageBoot = undefined;
            if (command.kind === 'permit') {
              sealed = false;
              permit = command.seq;
              report = undefined;
            }
            const release = terminal && command.kind === 'erase' && owner ? { ...owner, opened: [...opened] } : undefined;
            result = await link({ op: 'exchange', ...(early && consumer ? { consumer } : {}), request: { job: request.job, command }, ...(release ? { release } : {}) });
            if (release && result.ok && result.released === true) releasing ??= Promise.resolve(true);
          }
          if (!result.ok) {
            // Admission can refuse a fresh launch before it ever reaches the
            // CLI. A refusal on reconnect cannot vouch for the first attempt.
            if (command.kind === 'start' && !early && connections <= connection &&
                result.reason !== 'lost' && result.reason !== 'unavailable') sealed = true;
            const hours = result.reason === 'capacity' ? result.monthlyHours : undefined;
            if (command.kind === 'start' && sealed && typeof hours === 'number' && hours > 0 && Number.isSafeInteger(hours)) {
              engineLog('warn', { ...refs, event: 'chickpea.native_engine.link_refused', command: 'start', reason: 'monthly_hours', hours });
              if (!replaces && !prediction) {
                unclaimed = true;
                releasing ??= Promise.resolve(true);
              }
              await dependencies.onPlanLimit?.(!spent && !replaces && !prediction);
              throw new EngineLinkRefused(result.reason, hours);
            }
            if (hostedOccurrence && command.kind === 'start' && sealed && !spent && !replaces && result.reason === 'capacity') {
              unclaimed = true;
              releasing ??= Promise.resolve(true);
              reportRefusal('capacity');
              await dependencies.onRefusal?.('capacity');
            }
            const kind = command.kind;
            engineLog('warn', { ...refs, event: 'chickpea.native_engine.link_refused',
              command: ['start', 'attach', 'poll', 'permit', 'result', 'stop', 'erase'].includes(kind) ? kind : 'unknown',
              reason: closedReason(result.reason) });
            if (unclaimed && result.reason === 'capacity' && hours === undefined) throw new SubscriptionBusy();
            throw new EngineLinkRefused(result.reason, undefined,
              result.reason === 'lost' && kind !== 'stop' && kind !== 'erase' ? exitCause(result.failure) : undefined);
          }
          if (result.spent === undefined) throw new EngineLinkRefused('unavailable');
          followUp = !attempt && !firstJobId && result.followUp === true;
          if (command.kind === 'start' && result.media === true) {
            pageBoot = firstJobId ? undefined : result.pageBoot;
            // The first media-capable peers accepted 1 MiB per picture.
            maxImageBytes = Math.min(result.maxImageBytes ?? 1024 * 1024, MAX_ENGINE_IMAGE_BYTES);
          }
          if (attempt && !replaces && !terminal && command.kind === 'erase') {
            erasedForRepair = readProgress(job, result.reply).kind === 'erased';
          }
          if (command.kind === 'stop' || command.kind === 'erase') {
            sealed = true;
            maxImageBytes = 0;
          }
          spent = Math.max(spent, result.spent);
          // The companion attaches its newest report to every answer. Only this step's request counts.
          if (result.report?.refusal || result.report?.seq === permit) report = result.report;
          failure = exitCause(result.failure);
          rejectedTool = result.rejectedTool;
          return result.reply;
        },
      };
    },

    takeReport(onUnspent) {
      const taken = report;
      if (!taken && spent === accounted && (permit === undefined || sealed)) onUnspent?.();
      report = undefined;
      permit = undefined;
      // A second tool in the same response can close a step without a spend.
      // A reconstructed Stop observes only the last spend. It never drives a step.
      if (owner && !taken?.refusal && spent > accounted + (taken ? 1 : 0)) throw new EngineStepError('engine_usage_unreported');
      accounted = spent;
      return taken;
    },

    release: predicted => predicted ? release(predicted) : releasing ??= release(),
  };
}
