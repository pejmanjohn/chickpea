import { requireInstallationScope } from '../../config/installation-scope.ts';
import type { EarlyReference } from '../../agents/turn-input.ts';
import { opaqueTurnRef } from '../../observability/runtime-latency.ts';
import { randomUUID } from 'node:crypto';
import { is } from 'valibot';

import { connectEngine } from './engine-connection.ts';
import { decodeEngine, engineSpec, specs } from './engine-spec.ts';
import { engineSandboxId, isOccurrenceRef, occurrenceRef, type OccurrenceId } from './engine-config.ts';
import type { CompletedSlackTool, SlackHarnessLink } from '../../agents/slack-harness.ts';
import { reconnectingSandboxStub } from '../reconnect.ts';
import { ENGINE_TURN_MAX_MS, pagePdf, type RestoredFileCheck } from './daemon-protocol.ts';
import {
  type EngineJob, type EngineRpc, type EngineMember,
  type EngineLinkCall, type EngineLinkRefusal, type EngineLinkResult, type EngineReport, type EngineTurnRef,
} from './engine-contract.ts';
import { EngineTiming } from './engine-timing.ts';
import { engineLinkRequest, MAX_ENGINE_IMAGE_BYTES, MAX_ENGINE_RESULT_LENGTH, type EngineLinkRequest } from './practice-worker.ts';

/**
 * The Agent object's side of a native engine's link. Each turn has one
 * engine object, and every command of a turn is one `engineLink` call on it.
 * A refusal fails the step that sent the command, so the turn ends in the
 * failure notice.
 */

/** How long the host waits for durable revocation. The companion alarm retries unfinished cleanup. */
const RELEASE_DEADLINE_MS = 6_000;

export type EngineSandbox = Pick<EngineRpc, 'engineLink' | 'codexMemberReady'>;

export class EngineLinkRefused extends Error {
  constructor(readonly reason: EngineLinkRefusal) {
    super('The engine link refused a command.');
    this.name = 'EngineLinkRefused';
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
  exchange(request: EngineLinkRequest, terminal?: boolean): Promise<unknown>;
}

export interface EngineHost {
  authorizeSource?(member?: EngineMember, installationId?: string): boolean;
  prepare(turn: EngineTurnRef, readyBy?: number): Promise<EngineLinkResult>;
  open(turn: EngineTurnRef, expiresAt?: number, timing?: MainTiming, early?: EarlyReference): EngineHostLink;
  /** The usage report of the model request the current step permitted, once. Ends the step. */
  takeReport(onUnspent?: () => void): EngineReport | undefined;
  /** False if the companion did not confirm revocation in time. */
  release(predicted?: PredictedRelease): Promise<boolean>;
}

const REFUSALS = new Set<string>(['capacity', 'busy', 'no_grant', 'expired', 'lost', 'unavailable', 'launch_limit']);

/** One content-free line per page view that ends without a picture on this side. */
export function unrendered(outcome: 'unsupported' | 'refused', reason: string): undefined {
  console.info({ event: 'chickpea.native_engine.page_render', process: 'main', outcome, reason });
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
  dependencies: { sandbox?: EngineSandbox; onPlanLimit?(): Promise<void> } = {},
) {
  const { engine, instanceId, agentId, firstJobId, expiresAt } = target;
  const turn: EngineTurnRef = {
    turnJobId: occurrenceRef(target.occurrenceId), instanceId, agentId, engine,
    ownerMembershipId: target.runsAsMembershipId, flueSubmissionId: target.submissionId,
    apiModel: target.model.slice(specs[engine].provider.length),
  };
  const host = createHost(env, turn.turnJobId, dependencies, firstJobId);
  return {
    turn,
    open: (timing?: MainTiming) => host.open(turn, expiresAt, timing),
    stop: () => host.stop(turn, expiresAt),
    authorizeSource: host.authorizeSource!,
    takeReport: host.takeReport,
    get requestId() { return host.spent > 1 ? firstJobId + ':' + host.spent : firstJobId; },
    release: () => host.release(),
  };
}

function createHost(
  env: Record<string, unknown> | undefined,
  turnJobId: string,
  dependencies: { sandbox?: EngineSandbox; onPlanLimit?(): Promise<void> },
  firstJobId?: string,
): EngineHost & { readonly spent: number; stop(turn: EngineTurnRef, expiresAt: number): Promise<boolean> } {
  const installationId = requireInstallationScope(env)?.installationId;
  const id = engineSandboxId(turnJobId, installationId);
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
  let source: EngineMember | null | undefined;
  let revision: string | undefined;

  function authorizeSource(member?: EngineMember, scope = member?.scope.installationId) {
    if (member && (member.scope.installationId !== scope || installationId && engineSpec(member.scope.engine)?.hosted === false)) return false;
    if (installationId ? installationId !== scope : deploymentId && deploymentId !== scope) return false;
    if (source !== undefined && (source?.contextId !== member?.contextId ||
        source?.scope.engine !== member?.scope.engine || source?.scope.installationId !== member?.scope.installationId || source?.scope.membershipId !== member?.scope.membershipId)) return false;
    if (!installationId) deploymentId = scope;
    // Rotation leaves an existing launch on the access it claimed.
    // Only the fresh authority time changes. Reconnects failed the G check above.
    if (revision && source && member && 'expiresAt' in source && member.revision !== source.revision) {
      source = { ...source, authorizedAt: member.authorizedAt };
    } else source = member ?? null;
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
      const target = fresh || call.op === 'prepare' ? dependencies.sandbox ?? connect() : sandbox;
      const member = source && (call.op === 'claim' || call.op === 'exchange' && call.request.command.kind === 'permit') ? source : undefined;
      if (member && (call.op === 'claim' || call.op === 'exchange') &&
          (call.request.job.harness !== member.scope.engine || call.request.job.fundingId !== member.scope.membershipId)) {
        return { ok: false, reason: 'no_grant' };
      }
      if (member && call.op === 'claim') call.member = member;
      if (member && call.op === 'exchange') {
        if (!revision) return { ok: false, reason: 'no_grant' };
        call.member = { ...member, expectedRevision: revision };
      }
      if (installationId) call.installationId = installationId;
      else if (deploymentId) call.deploymentId = deploymentId;
      const result = await target.engineLink(call);
      if (result.ok && result.installationId !== installationId) return { ok: false, reason: 'unavailable' };
      if (member && result.ok) {
        if (result.member !== true) return { ok: false, reason: 'unavailable' };
        revision = result.memberRevision ?? member.revision;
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
      hostId: id, harness: decodeEngine(turn), model: specs[decodeEngine(turn)].provider + turn.apiModel, fundingId: turn.ownerMembershipId,
      instanceId: turn.instanceId, submissionId, generation: 1, expiresAt,
    };
  }

  return {
    authorizeSource,
    get spent() { return spent; },
    stop: (turn, expiresAt) => release(undefined, { turn, first: jobFor(turn, expiresAt, firstJobId) }),
    async prepare(turn, readyBy = Date.now() + 15_000) {
      if (releasing || owner || turn.turnJobId !== turnJobId) return { ok: false, reason: 'no_grant' };
      prediction ??= { turn, first: jobFor(turn) };
      return link({ op: 'prepare', engine: decodeEngine(turn), turn, readyBy });
    },
    open(turn, expiresAt, trace, early) {
      timing ??= trace;
      if (releasing || turn.turnJobId !== turnJobId) throw new EngineLinkRefused('no_grant');
      const job = jobFor(turn, early?.expiresAt ?? expiresAt, owner ? undefined : firstJobId);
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
        if (!boot || !pagePdf(pdf)) return unrendered('unsupported', 'host');
        const { pageJpeg } = await import('./pdf-page.ts');
        if (!maxImageBytes || releasing || pageBoot !== boot || opened.at(-1) !== job.submissionId) return unrendered('unsupported', 'host');
        // A stored ZIP member may be a view onto the entire archive.
        const body = pdf.byteLength === pdf.buffer.byteLength ? pdf : Uint8Array.from(pdf);
        // Bypass reconnect. A lost reply must not deliver the document twice.
        const result = await send({ op: 'render', job, boot, seq, pdf: body, page, pages,
          ...(early && consumer ? { consumer } : {}) }, true);
        if (result?.ok && result.pageBoot === boot && pageBoot === boot && result.seq === seq &&
            !releasing && opened.at(-1) === job.submissionId && pageJpeg(result.jpeg)) return result.jpeg;
        unrendered('refused', result?.ok === false && REFUSALS.has(result.reason) ? result.reason : result ? 'mismatch' : 'error');
      }
      let followUp = false;
      return {
        get renderPage() { return pageBoot && maxImageBytes ? renderPage : undefined; },
        get followUp() { return followUp; },
        get media() { return maxImageBytes > 0; },
        get maxImageBytes() { return maxImageBytes; },
        job, firstPermit: true, ...(early ? { attaching: true as const } : {}), ...(specs[decodeEngine(turn)].fixedTools ? {} : { retool: true as const }), maxResultLength: MAX_ENGINE_RESULT_LENGTH,
        restore(completed, restoredFileCheck) {
          history = { restore: [...completed], ...(restoredFileCheck ? { restoredFileCheck } : {}) };
        },
        async exchange(request, terminal = false) {
          const { command } = request;
          if ('followUp' in command && (!followUp || command.kind !== 'permit' || command.seq === 1 ||
              request.job.submissionId !== job.submissionId || !is(engineLinkRequest, request))) throw new EngineLinkRefused('no_grant');
          if ('images' in command && (command.kind !== 'result' || !maxImageBytes ||
              request.job.submissionId !== job.submissionId || !is(engineLinkRequest, request))) {
            throw new EngineLinkRefused('no_grant');
          }
          let result: EngineLinkResult;
          const connection = connections || 1;
          if (command.kind === 'start') {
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
              console.info({ event: 'chickpea.native_engine.early_attach', turnRef: opaqueTurnRef(turnJobId),
                attachRequestedAt, ...(result.ok ? { attachAcceptedAt: Date.now() } : {}), mismatch,
                pages: result.ok && result.media === true && !!result.pageBoot });
            } else {
              result = await link({ op: 'claim', turn, request: { job: request.job, command },
                ...(firstJobId ? { occurrenceReport: 1 as const } : {}), ...(replaces ? { replaces, ...history } : {}) });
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
            console.warn({ event: 'chickpea.native_engine.link_refused', command: command.kind, reason: result.reason });
            throw new EngineLinkRefused(result.reason);
          }
          if (result.spent === undefined) throw new EngineLinkRefused('unavailable');
          followUp = !firstJobId && result.followUp === true;
          if (command.kind === 'start' && result.media === true) {
            pageBoot = result.pageBoot;
            // The first media-capable peers accepted 1 MiB per picture.
            maxImageBytes = Math.min(result.maxImageBytes ?? 1024 * 1024, MAX_ENGINE_IMAGE_BYTES);
          }
          if (command.kind === 'stop' || command.kind === 'erase') {
            sealed = true;
            maxImageBytes = 0;
          }
          spent = Math.max(spent, result.spent);
          // The companion attaches its newest report to every answer. Only this step's request counts.
          if (result.report?.refusal || result.report?.seq === permit) report = result.report;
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
      if (owner && !taken?.refusal && spent > accounted + (taken ? 1 : 0)) throw new Error('Unreported model request.');
      accounted = spent;
      return taken;
    },

    release: predicted => predicted ? release(predicted) : releasing ??= release(),
  };
}
