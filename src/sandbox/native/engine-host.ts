import { randomUUID } from 'node:crypto';

import { engineSandboxId, type NativeEngineId } from '../../agents/engine-route.ts';
import type { CompletedSlackTool, SlackHarnessLink } from '../../agents/slack-harness.ts';
import { CLOUDFLARE_SANDBOX_OPTIONS } from '../lifecycle.ts';
import { reconnectingSandboxStub } from '../reconnect.ts';
import { sandboxStub } from '../sandbox-object.ts';
import type { RestoredFileCheck } from './daemon-protocol.ts';
import {
  ENGINE_TURN_MAX_MS,
  type EngineLinkCall, type EngineLinkRefusal, type EngineLinkResult, type EngineReport, type EngineTurnRef,
} from './engine-legacy.ts';
import { MAX_ENGINE_RESULT_LENGTH } from './practice-worker.ts';

/**
 * The Agent object's side of a native engine's link. Each Agent has one
 * engine Sandbox, and every command of a turn is one `engineLink` call on it.
 * A refusal fails the step that sent the command, so the turn ends in the
 * failure notice.
 */

/** The daemon's one driver. A second engine brings its own harness name here. */
const HARNESS: NativeEngineId = 'claude-code';
/** Short, because the container holds no checkout worth keeping warm. */
const ENGINE_SANDBOX_OPTIONS = { ...CLOUDFLARE_SANDBOX_OPTIONS, sleepAfter: '5m' } as const;
/** The harness's deadline for a stop and for an erase. Past it the grant ends at its own expiry. */
const RELEASE_DEADLINE_MS = 6_000;

export interface EngineSandbox {
  engineLink(call: EngineLinkCall): Promise<EngineLinkResult>;
}

export class EngineLinkRefused extends Error {
  constructor(readonly reason: EngineLinkRefusal) {
    super('The engine link refused a command.');
    this.name = 'EngineLinkRefused';
  }
}

export interface EngineHost {
  /** Starts the engine's daemon without waiting. A link's first command waits for it. */
  prepare(): void;
  open(turn: EngineTurnRef, expiresAt?: number): SlackHarnessLink;
  /** The usage report of the model request the current step permitted, once. Ends the step. */
  takeReport(): EngineReport | undefined;
  /** Ends the grant of every link opened here. False when the Sandbox did not confirm each one within the cleanup deadline. Never throws. */
  release(): Promise<boolean>;
}

export function engineHost(
  env: Record<string, unknown> | undefined,
  agentId: string,
  dependencies: { sandbox?: EngineSandbox } = {},
): EngineHost {
  const id = engineSandboxId(agentId);
  const sandbox = dependencies.sandbox ??
    reconnectingSandboxStub(() => sandboxStub<EngineSandbox>(env, id, ENGINE_SANDBOX_OPTIONS));
  const opened: string[] = [];
  let prepared: Promise<EngineLinkResult> | undefined;
  let spent = 0;
  let accounted = 0;
  let permit: number | undefined;
  let report: EngineReport | undefined;

  async function link(call: EngineLinkCall): Promise<EngineLinkResult> {
    try {
      return await sandbox.engineLink(call);
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
  }

  const prepare = () => prepared ??= link({ op: 'prepare' });

  return {
    prepare() {
      void prepare();
    },

    open(turn, expiresAt) {
      const job = {
        hostId: id, harness: HARNESS, model: `anthropic/${turn.apiModel}`, fundingId: turn.ownerMembershipId,
        instanceId: turn.instanceId, submissionId: randomUUID(), generation: 1,
        expiresAt: expiresAt ?? Date.now() + ENGINE_TURN_MAX_MS,
      };
      const replaces = opened.at(-1);
      let history: { restore: CompletedSlackTool[]; restoredFileCheck?: RestoredFileCheck } = { restore: [] };
      opened.push(job.submissionId);
      return {
        job, retool: true, maxResultLength: MAX_ENGINE_RESULT_LENGTH,
        restore(completed, restoredFileCheck) {
          history = { restore: [...completed], ...(restoredFileCheck ? { restoredFileCheck } : {}) };
        },
        async exchange(request) {
          const { command } = request;
          let result: EngineLinkResult;
          if (command.kind === 'start') {
            const ready = await prepare();
            result = ready.ok ? await link({ op: 'start', turn, request, ...(replaces ? { replaces, ...history } : {}) }) : ready;
          } else {
            if (command.kind === 'permit') {
              permit = command.seq;
              report = undefined;
            }
            result = await link({ op: 'exchange', request });
          }
          if (!result.ok) {
            console.warn({ event: 'chickpea.native_engine.link_refused', command: command.kind, reason: result.reason });
            throw new EngineLinkRefused(result.reason);
          }
          if (result.spent === undefined) throw new EngineLinkRefused('unavailable');
          spent = Math.max(spent, result.spent);
          // The Sandbox attaches its newest report to every answer. Only this step's request counts.
          if (result.report?.seq === permit) report = result.report;
          return result.reply;
        },
      };
    },

    takeReport() {
      const taken = report;
      report = undefined;
      permit = undefined;
      // A tool step can close without a spend, but its permit can still be spent after it closes.
      if (spent > accounted + (taken ? 1 : 0)) throw new Error('Unreported model request.');
      accounted = spent;
      return taken;
    },

    async release() {
      const releases = opened.splice(0).map((linkSubmissionId) => link({ op: 'release', linkSubmissionId }));
      if (!releases.length) return true;
      const late = Promise.withResolvers<undefined>();
      const timer = setTimeout(late.resolve, RELEASE_DEADLINE_MS);
      const results = await Promise.race([Promise.all(releases), late.promise]);
      clearTimeout(timer);
      return results?.every(({ ok }) => ok) ?? false;
    },
  };
}
