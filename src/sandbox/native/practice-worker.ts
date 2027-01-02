import { EngineStepError } from '../../observability/engine-failure.ts';
import { CoreError } from '../../core-error.ts';
import * as v from 'valibot';

import { engineSpec } from './engine-spec.ts';
import { threadHistory } from './thread-history.ts';
import type { PrivateTurn } from '../../agents/native-practice.ts';
import { BLANK_REPLY, REJECTED_TOOL, rejectedToolCode } from '../../agents/rejected-tool.ts';
import { MODEL_EFFORTS } from '../../config/model-effort.ts';
import type { PracticeJob, PracticeRoute } from '../../state/native-practice-port.ts';

const positive = v.pipe(v.number(), v.safeInteger(), v.minValue(1));
export const ENGINE_MAX_OUTPUT_TOKENS = 128_000;
export const MAX_LINK_RESULT_LENGTH = 32_000;
export const MAX_ENGINE_MESSAGES_BYTES = 10 * 1024 * 1024 + 256 * 1024;
export const MAX_RESPONSES_TEXT_BYTES = 3 * 1024 * 1024;
// Reserve 1 MiB for the CLI's prompt, catalog and messages, then 64 KiB
// within the shared replay budget for the latest call's arguments and receipt.
const framingBytes = 1024 * 1024;
export const MAX_ENGINE_HISTORY_BYTES = Math.min(MAX_ENGINE_MESSAGES_BYTES, MAX_RESPONSES_TEXT_BYTES) - framingBytes;
/** The schema's bound. A worker takes more than MAX_LINK_RESULT_LENGTH only when it is built to. */
export const MAX_ENGINE_RESULT_LENGTH = MAX_ENGINE_HISTORY_BYTES - 64 * 1024;
// Repeated polls carry a bounded snapshot. The terminal answer supplies any remainder.
const MAX_PREFIX = 16_384;
export const MAX_ENGINE_ANSWER_LENGTH = 1024 * 1024;
const name = v.pipe(v.string(), v.nonEmpty());
const identity = v.strictObject({
  hostId: name, harness: name, model: name, fundingId: name, instanceId: name,
  submissionId: v.pipe(v.string(), v.uuid()), generation: positive, expiresAt: positive,
});
const reads = v.array(v.strictObject({ name, description: v.string(), inputSchema: v.record(v.string(), v.unknown()) }));
const projection = v.strictObject({
  instructions: v.string(), message: v.string(), effort: v.exactOptional(v.picklist(MODEL_EFFORTS)),
  clientWindow: v.exactOptional(positive),
  maxOutputTokens: v.exactOptional(v.pipe(positive, v.maxValue(ENGINE_MAX_OUTPUT_TOKENS))),
  maxThinkingTokens: v.exactOptional(v.pipe(positive, v.maxValue(ENGINE_MAX_OUTPUT_TOKENS))),
  exactReadHistory: v.exactOptional(v.literal(true)), history: v.exactOptional(threadHistory), reads,
});
const permit = v.strictObject({ kind: v.literal('permit'), seq: positive, streamAnswer: v.exactOptional(v.literal(true)) });
const commands = [
  v.strictObject({ kind: v.literal('start'), turn: projection, streamAnswer: v.exactOptional(v.literal(true)) }),
  v.strictObject({ kind: v.literal('attach') }),
  v.strictObject({ kind: v.literal('poll') }),
  v.strictObject({ kind: v.literal('stop') }),
  v.strictObject({ kind: v.literal('erase') }),
] as const;
const result = v.strictObject({
  kind: v.literal('result'), seq: positive, output: v.pipe(name, v.maxLength(MAX_ENGINE_RESULT_LENGTH)),
  error: v.exactOptional(v.literal(true)),
  /** The turn's tool list from this result on. */
  reads: v.exactOptional(reads),
});
export const linkRequest = v.strictObject({ job: identity, command: v.variant('kind', [...commands, permit, result]) });

export const ENGINE_CALL_ID = /^[A-Za-z0-9_-]{1,128}$/;
export const ENGINE_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
// A read returns one original up to Slack's per-file limit. The Messages client
// converts large pictures before sending them on the separate Messages path.
export const MAX_ENGINE_RESULT_IMAGES = 1;
export const MAX_ENGINE_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_ENGINE_LINK_BYTES = 16 * 1024 * 1024;
export const MAX_IMAGE_BASE64 = 4 * Math.ceil(MAX_ENGINE_IMAGE_BYTES / 3);
// The Responses client can replay the entire original, including an 8 MiB JPEG.
export const MAX_RESPONSES_BYTES = MAX_RESPONSES_TEXT_BYTES + MAX_IMAGE_BASE64;
// The original Messages allowance plus four 1 MiB base64-encoded pictures,
// independent of the size of a file handed to the CLI. The longest
// compact wrapper (JPEG or WebP), including its preceding comma, is 80 bytes.
const pictureBytes = 4 * (1_398_104 + 80);
export const MAX_MESSAGES_PICTURE_HISTORY_BYTES = Math.min(
  MAX_ENGINE_MESSAGES_BYTES - MAX_ENGINE_HISTORY_BYTES, 2 * 1024 * 1024 + pictureBytes,
) - framingBytes;
// Keep the full text and catalog budget, with room for each encoded image and its JSON wrapper.
export const MAX_ENGINE_MEDIA_LINK_BYTES = MAX_ENGINE_LINK_BYTES + MAX_ENGINE_RESULT_IMAGES * (MAX_IMAGE_BASE64 + 128);

export const engineImage = v.pipe(v.strictObject({
  mediaType: v.picklist(ENGINE_IMAGE_TYPES), bytes: v.string(),
}), v.check(({ mediaType, bytes }) => {
  // Each hop checks the same string. Only the last quartet can contain
  // padding or unused bits. Round-trip that quartet and decode just the
  // signature, avoiding an 8 MiB buffer and another full base64 copy per hop.
  if (bytes.length > MAX_IMAGE_BASE64 || bytes.length % 4 !== 0 ||
      Buffer.byteLength(bytes, 'base64') > MAX_ENGINE_IMAGE_BYTES || /[^A-Za-z0-9+/]/.test(bytes.slice(0, -4))) return false;
  const tail = bytes.slice(-4);
  if (Buffer.from(tail, 'base64').toString('base64') !== tail) return false;
  const data = Buffer.from(bytes.slice(0, 16), 'base64');
  switch (mediaType) {
    case 'image/png': return data.toString('hex', 0, 8) === '89504e470d0a1a0a';
    case 'image/jpeg': return data.toString('hex', 0, 3) === 'ffd8ff';
    case 'image/gif': return ['GIF87a', 'GIF89a'].includes(data.toString('latin1', 0, 6));
    case 'image/webp': return data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP';
  }
}));
const enginePermit = v.strictObject({ ...permit.entries, followUp: v.exactOptional(name) });
const engineResult = v.pipe(v.strictObject({
  ...result.entries, output: v.pipe(v.string(), v.maxLength(MAX_ENGINE_RESULT_LENGTH)),
  images: v.exactOptional(v.pipe(v.array(engineImage), v.minLength(1), v.maxLength(MAX_ENGINE_RESULT_IMAGES))),
}), v.check(command => !(command.images && command.error)));
export const engineLinkRequest = v.pipe(v.strictObject({
  job: identity, command: v.variant('kind', [...commands, enginePermit, engineResult]),
}), v.check(({ job, command }) => command.kind !== 'result' || !command.images || !!engineSpec(job.harness)?.pictures));

export type EngineImage = v.InferOutput<typeof engineImage>;
export type EngineReadResult = { output: string; images?: EngineImage[] };

const progress = v.variant('kind', [
  v.strictObject({ kind: v.literal('attached') }),
  v.strictObject({ kind: v.literal('running'), prefix: v.exactOptional(v.strictObject({
    seq: positive, text: v.pipe(name, v.maxLength(MAX_PREFIX)),
  })) }),
  v.strictObject({ kind: v.literal('model'), seq: positive }),
  v.strictObject({
    kind: v.literal('read'), seq: positive, received: v.exactOptional(positive), name, args: v.record(v.string(), v.unknown()),
    callId: v.exactOptional(v.pipe(v.string(), v.regex(ENGINE_CALL_ID))),
  }),
  v.strictObject({ kind: v.literal('answer'), received: v.exactOptional(positive), text: v.pipe(name, v.maxLength(MAX_ENGINE_ANSWER_LENGTH)) }),
  v.strictObject({ kind: v.literal('stopping') }),
  v.strictObject({ kind: v.literal('stopped') }),
  v.strictObject({ kind: v.literal('erased') }),
]);
const response = v.strictObject({ job: identity, progress });

export type LinkRequest = v.InferOutput<typeof linkRequest>;
export type EngineLinkRequest = v.InferOutput<typeof engineLinkRequest>;
export type LinkProgress = v.InferOutput<typeof progress>;

function sameJob(a: PracticeJob, b: PracticeJob) {
  return a.hostId === b.hostId && a.harness === b.harness && a.model === b.model && a.fundingId === b.fundingId &&
    a.instanceId === b.instanceId && a.submissionId === b.submissionId && a.expiresAt === b.expiresAt;
}

export function readProgress(job: PracticeJob, raw: unknown): LinkProgress {
  const reply = v.parse(response, raw);
  if (!sameJob(job, reply.job) || job.generation !== reply.job.generation) throw new EngineStepError('engine_reply_foreign');
  return reply.progress;
}

/** What a read's `call` rejects with for an error result. The text stays out of `message`, which a log may print. */
export class ToolFailure extends CoreError {
  constructor(readonly output: string) {
    super('The tool call failed.');
    this.name = 'ToolFailure';
  }
}

export type RequestPermit = (steer?: (text: string, received: () => void) => Promise<void>) => Promise<number>;

export interface WorkerExecution {
  verifyParked?(): Promise<number>;
  disposed?(): boolean;
  execute(turn: PrivateTurn, requestPermit: RequestPermit): Promise<string>;
  /** Idempotent for this job, including when an earlier stop has yet to return. */
  stop(): Promise<boolean>;
  erase(): Promise<void>;
  /** Replaces the turn's tool list. Without it the worker refuses a result that carries one. */
  retool?(reads: PrivateTurn['reads']): void;
}

type Pending = {
  rejectedTool?: number | undefined;
  rendering?: AbortController;
  event: Extract<LinkProgress, { kind: 'model' | 'read' }>;
  result: PromiseWithResolvers<EngineReadResult & { followUp?: string }>;
};
type Outcome = Extract<LinkProgress, { kind: 'answer' | 'stopped' }>;
type WorkerState = { kind: 'running' } | { kind: 'stopping'; outcome: Outcome } | Outcome | { kind: 'erased' };

/** One worker per host session. Replacing this process requires a new hostId. */
export class PracticeWorker {
  private owner?: PracticeJob;
  private readonly lifetime = new AbortController();
  private readonly pending: Pending[] = [];
  private mounted: v.InferOutput<typeof reads> = [];
  get rejectedTool() { return this.pending[0]?.rejectedTool; }
  private sequence = 0;
  private received: number | undefined;
  private reported: number | undefined;
  private prefix: { seq: number; text: string } | undefined;
  private state: WorkerState = { kind: 'stopped' };
  private timer?: ReturnType<typeof setTimeout>;
  private stopping: Promise<void> | undefined;

  constructor(
    private readonly route: PracticeRoute,
    private readonly execution: WorkerExecution,
    private readonly limits: { media?: boolean; maxResultLength?: number; maxLaunchMs?: number; firstPermit?(): Promise<void>; changed?(): void } = {},
  ) {}

  async receive(raw: unknown) {
    const parsed = v.safeParse(this.limits.media ? engineLinkRequest : linkRequest, raw);
    if (!parsed.success) throw new Error('Invalid practice command.');
    const { job, command }: EngineLinkRequest = parsed.output;
    if (command.kind === 'result' && (command.output.length > (this.limits.maxResultLength ?? MAX_LINK_RESULT_LENGTH) ||
        (command.reads && !this.execution.retool))) {
      throw new Error('Unsupported practice result.');
    }
    const { hostId, model, harness, fundingId } = this.route;
    if (job.hostId !== hostId || job.model !== model || job.harness !== harness || job.fundingId !== fundingId ||
        (this.owner && (!sameJob(job, this.owner) || job.generation < this.owner.generation))) {
      throw new Error('Foreign practice command.');
    }
    const first = !this.owner;
    this.owner = job;
    if (first && command.kind === 'start' && job.generation === 1 && Date.now() < job.expiresAt) {
      this.state = { kind: 'running' };
      this.timer = setTimeout(() => void this.finish(), Math.min(this.limits.maxLaunchMs ?? 90_000, job.expiresAt - Date.now()));
      void this.run(command.turn, job.model, command.streamAnswer);
    }
    if (command.kind === 'attach') return { job, progress: { kind: 'attached' } };
    if (this.state.kind === 'running' && Date.now() >= job.expiresAt) void this.finish();
    if (command.kind === 'stop' || (this.state.kind === 'stopping' && !this.limits.firstPermit)) await this.finish();
    if (command.kind === 'erase' && (this.state.kind === 'stopped' || this.state.kind === 'answer')) {
      await this.execution.erase();
      this.state = { kind: 'erased' };
    }
    if (command.kind === 'permit' || command.kind === 'result') {
      const head = this.pending[0];
      if (head && head.event.seq === command.seq) {
        if ((head.event.kind === 'model') !== (command.kind === 'permit')) throw new Error('Wrong practice response.');
        if (command.kind === 'result' && command.reads) this.execution.retool?.(this.bind(command.reads));
        head.rendering?.abort();
        this.pending.shift();
        // The SDK can acknowledge input after a read was polled but before its tool returns.
        if (this.received === this.reported) this.received = undefined;
        this.reported = undefined;
        if (command.kind === 'permit' && command.streamAnswer) this.prefix = { seq: command.seq, text: '' };
        if (command.kind === 'result' && command.error) head.result.reject(new ToolFailure(command.output));
        else head.result.resolve(command.kind === 'result'
          ? { output: command.output, ...(command.images ? { images: command.images } : {}) }
          : { output: '', ...(command.followUp ? { followUp: command.followUp } : {}) });
      }
    }
    if (this.owner.generation !== job.generation) throw new Error('Displaced practice coordinator.');
    if (this.state.kind === 'stopping') return { job, progress: { kind: 'stopping' } };
    if (this.state.kind === 'running' && this.prefix?.text && !this.pending.length) {
      // A delta or the limit can split a surrogate pair. Hold the first half for the next poll or final.
      const text = this.prefix.text.replace(/[\uD800-\uDBFF]$/, '');
      if (text) return { job, progress: { kind: 'running', prefix: { seq: this.prefix.seq, text } } };
    }
    if (command.kind === 'stop' && this.state.kind === 'answer') this.state = { kind: 'stopped' };
    const progress = this.pending[0]?.event ?? this.state;
    if (this.received && (progress.kind === 'read' || progress.kind === 'answer')) {
      this.reported = this.received;
      return { job, progress: { ...progress, received: this.received } };
    }
    return { job, progress };
  }

  /** A repeated poll of the same read must not make its page renderable twice. */
  claimPage(submissionId: string, generation: number, seq: number, page: number) {
    const head = this.pending[0];
    const event = head?.event;
    if (!head || head.rendering || this.owner?.submissionId !== submissionId || this.owner.generation !== generation ||
        Date.now() >= this.owner.expiresAt || event?.kind !== 'read' || event.seq !== seq ||
        event.name !== 'read_slack_file' || event.args.page !== page || event.args.offset !== undefined || event.args.view === true) return;
    head.rendering = new AbortController();
    return AbortSignal.any([head.rendering.signal, this.lifetime.signal]);
  }

  private async ask(event: Pending['event'], rejectedTool?: number) {
    this.lifetime.signal.throwIfAborted();
    this.prefix = undefined;
    const result = Promise.withResolvers<EngineReadResult & { followUp?: string }>();
    this.pending.push({ event, result, rejectedTool });
    this.limits.changed?.();
    return result.promise;
  }

  private bind(tools: v.InferOutput<typeof reads>): PrivateTurn['reads'] {
    this.mounted = tools;
    return tools.map(tool => {
      const read = (args: Record<string, unknown>, callId?: string) => this.ask({
        kind: 'read', seq: ++this.sequence, name: tool.name, args, ...(callId ? { callId } : {}),
      });
      return {
        ...tool, call: async (args, callId) => (await read(args, callId)).output,
        ...(this.limits.media ? { callWithImages: read } : {}),
      };
    });
  }

  private async run(turn: v.InferOutput<typeof projection>, model: string, streamAnswer?: true) {
    let answer: string | undefined;
    try {
      answer = await this.execution.execute({
        ...turn, model, effort: turn.effort, signal: this.lifetime.signal,
        onAnswerDelta: (delta) => {
          if (!this.prefix || this.prefix.text.length >= MAX_PREFIX) return;
          this.prefix.text += delta.slice(0, MAX_PREFIX - this.prefix.text.length);
          this.limits.changed?.();
        },
        reads: this.bind(turn.reads),
        rejectedTool: async (callId, name) => {
          if (typeof callId !== 'string' || !ENGINE_CALL_ID.test(callId)) throw new Error('Invalid rejected call.');
          try {
            await this.ask({ kind: 'read', seq: ++this.sequence, name: REJECTED_TOOL, args: {}, callId },
              name === null ? BLANK_REPLY : typeof name === 'number' ? name : rejectedToolCode(name, this.mounted));
          } catch (error) {
            if (error instanceof ToolFailure) return;
            throw error;
          }
          throw new Error('Expected a rejected tool result.');
        },
      }, async steer => {
        const seq = ++this.sequence;
        if (seq === 1 && this.limits.firstPermit) {
          await this.limits.firstPermit();
          if (streamAnswer) this.prefix = { seq, text: '' };
        }
        else {
          const { followUp } = await this.ask({ kind: 'model', seq });
          this.lifetime.signal.throwIfAborted();
          if (followUp && steer) await steer(followUp, () => { this.received = seq; });
        }
        this.lifetime.signal.throwIfAborted();
        return seq;
      });
    } catch {
      answer = undefined;
    }
    await this.finish(answer);
  }

  private async finish(answer?: string) {
    if (this.stopping) return this.stopping;
    if (this.state.kind !== 'running' && this.state.kind !== 'stopping') return;
    clearTimeout(this.timer);
    if (this.state.kind === 'running') {
      const outcome: Outcome = answer?.trim() && !this.pending.length && this.owner && Date.now() < this.owner.expiresAt
        ? { kind: 'answer', text: answer } : { kind: 'stopped' };
      this.state = { kind: 'stopping', outcome };
      this.prefix = undefined;
      this.lifetime.abort();
      for (const { result } of this.pending.splice(0)) result.reject(this.lifetime.signal.reason);
    }
    const { outcome } = this.state;
    const timeout = Promise.withResolvers<false>();
    const watchdog = setTimeout(() => timeout.resolve(false), 5000);
    this.stopping = Promise.race([this.execution.stop(), timeout.promise]).catch(() => false).then((exited) => {
      clearTimeout(watchdog);
      if (exited) this.state = outcome;
      else this.timer = setTimeout(() => void this.finish(), 1000);
      this.stopping = undefined;
      this.limits.changed?.();
    });
    return this.stopping;
  }
}
