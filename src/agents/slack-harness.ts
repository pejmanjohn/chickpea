import { engineLog, submissionFields } from '../observability/engine-log.ts';
import { EngineStepError } from '../observability/engine-failure.ts';
import timers from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { getCurrentSystemPrompt, getCurrentTools, type Message } from '@earendil-works/pi-ai';
import * as v from 'valibot';

import { REJECTED_TOOL, rejectedToolCode, rejectedToolName } from './rejected-tool.ts';
import type { SummaryKind } from './engine-compaction.ts';
import { InstallationNotAdmittedError } from '../config/installation-admission.ts';
import { enginePermitAuthority } from '../config/engine-authority.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { agentMemoryPromptBlock } from '../memory/runtime.ts';
import { isCurrentRequestContinuationMarker, parseModelVisibleCurrentRequestEnvelope, type CurrentRequestEnvelope } from '../memory/tool-policy.ts';
import { opaqueTurnRef } from '../observability/runtime-latency.ts';
import { MAX_PREVIOUS_ANSWER_LENGTH, MAX_RESTORED_CALLS, type RestoredFileCheck } from '../sandbox/native/daemon-protocol.ts';
import {
  MAX_MESSAGES_PICTURE_HISTORY_BYTES, MAX_ENGINE_HISTORY_BYTES, MAX_ENGINE_RESULT_LENGTH, MAX_IMAGE_BASE64,
  MAX_LINK_RESULT_LENGTH, readProgress, type EngineImage, type EngineLinkRequest, type LinkRequest,
} from '../sandbox/native/practice-worker.ts';
import type { UploadIntake, UploadProjection } from '../slack/engine-uploads.ts';
import type { AnswerReleaseSetting } from '../slack/answer-release-setting.ts';
import { appliedMemoryReceipt } from '../slack/memory-update-terminal.ts';
import { SLACK_STREAM_ANSWER_ACKNOWLEDGEMENT, SLACK_STREAM_ANSWER_TOOL_NAME } from '../slack/presentation-intent.ts';
import { answerBatchClock, FILE_REPAIR_TOOLS } from '../slack/presentation-tool-policy.ts';
import { SLACK_PRESENT_TABLE_TOOL_NAME } from '../slack/table-presentation.ts';
import { takeNativeFollowUp, toolBoundaries } from '../slack/tool-boundary.ts';
import { promptMemoryText } from '../slack/web-client-context.ts';

type Command = EngineLinkRequest['command'];
type StepCommand = Extract<Command, { kind: 'start' | 'result' | 'permit' | 'poll' }>;
export type ToolBinding = { name: string; alias: string };
type ToolCall = { name: string; callId: string; args: Record<string, unknown> };
export type CompletedSlackTool = ToolCall & { output: string; error?: true };
export type SlackHarnessStep =
  | { kind: 'answer'; text: string }
  | ({ kind: 'tool'; afterTool?: true; preamble?: string } & ToolCall);

const PREFIX_WINDOW_MS = 250;
const MAX_COMPLETED_CALL_BYTES = 1024 * 1024;

// Claude Code 2.1.345 passed through files up to 512,000 bytes. Above
// that threshold the largest measured conversion was 672,988 base64 bytes.
// Allow 768 KiB for each conversion, even when the original was much larger.
function replayBytes(picture: EngineImage, harness: string) {
  if (harness === 'codex') return picture.bytes.length;
  return Buffer.byteLength(picture.bytes, 'base64') <= 512_000 ? picture.bytes.length : 768 * 1024;
}

type RelaunchReason = 'summary' | 'memory' | 'file_check' | 'tools' | 'result';

export type ClaimRetry = { signal: AbortSignal; permit(): Promise<void> };

export interface SlackHarnessLink {
  /** A rejected first claim left no session to stop or erase. */
  readonly rejectedTool?: number | undefined;
  readonly unclaimed?: boolean;
  readonly media?: boolean;
  readonly followUp?: boolean;
  readonly maxImageBytes?: number;
  readonly renderPage?: ((seq: number, pdf: Uint8Array, page: number, pages: number) => Promise<Uint8Array | undefined>) | undefined;
  maxResultLength?: number;
  retool?: true;
  firstPermit?: true;
  attaching?: true;
  job: LinkRequest['job'];
  restore?(completed: readonly CompletedSlackTool[], fileCheck?: RestoredFileCheck): void;
  exchange(request: LinkRequest, terminal?: boolean, retry?: ClaimRetry): Promise<unknown>;
}

type Authorization = 'start' | 'permit' | 'result' | 'answer' | 'read' | 'prefix' | 'refresh';

export interface SlackSubmission {
  env?: PlatformEnv | undefined;
  settings?: Pick<Extract<Command, { kind: 'start' }>['turn'], 'effort' | 'maxOutputTokens' | 'maxThinkingTokens'>;
  prompt?(messages: Message[]): ReturnType<typeof slackHarnessPrompt>;
  shadow?: unknown;
  history?: boolean;
  /** Hosted Slack checks admission inside its bounded authorization before issue. */
  singleLaunch?: boolean;
  compaction?: import('./engine-history.ts').HistoryRoute;
  hostRelease?(): AnswerReleaseSetting | false;
  turnJobId: string;
  submissionId?: string;
  tools: 'mounted' | readonly ToolBinding[];
  reserved?: RegExp;
  /** The Codex lab starts a separate export step without a transcript. */
  freshFileCheck?: boolean;
  exportOnlyRepair?: boolean | 'schedule';
  /** Native steps must erase before returning even a draft to Flue. */
  cleanup?: {
    terminal(completed: readonly CompletedSlackTool[], fileCheck: boolean): boolean;
    release(): Promise<boolean>;
  };
  authorize(phase: Authorization): Promise<boolean>;
  open(expiresAt?: number, reason?: RelaunchReason): SlackHarnessLink;
}

interface Session {
  link: SlackHarnessLink;
  prompt: string;
  history?: import('./engine-history.ts').ActiveHistory;
  uploads?: UploadProjection;
  bindings: ReturnType<typeof bindTools>;
  completed: CompletedSlackTool[];
  completedBytes: number;
  compacted: number;
  replacementMessage?: string;
  followUps?: string;
  sentFollowUp?: { ids: string[]; seq: number; text: string; received(): Promise<void> };
  fileCheck?: string;
  nextSeq: number;
  pending?: ToolCall & { seq: number; preamble?: string; picture?: EngineImage };
  answer: string | undefined;
  erased?: boolean;
}

// Slack management returns a JSON string. Flue serializes that string as the tool's text part.
function managementResult(output: string): unknown {
  try {
    const response = JSON.parse(JSON.parse(output));
    if (response?.ok === true) return response.result;
  } catch {
    return undefined;
  }
}

function memoryInSignal(body: string) {
  const block = agentMemoryPromptBlock(body);
  return block ? promptMemoryText(block).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') : '';
}

function withholdCall({ name, callId, error }: CompletedSlackTool): CompletedSlackTool {
  const output = `This call ${error ? 'failed' : 'completed'} earlier in this turn and must not be repeated ` +
    "(arguments and output withheld because the Agent's memory was replaced).";
  return { name, callId, args: {}, output, ...(error ? { error } : {}) };
}

function recordCall(session: Session, call: CompletedSlackTool) {
  session.completed.push(call);
  session.completedBytes += Buffer.byteLength(JSON.stringify(call));
  if (session.link.maxResultLength === undefined) {
    if (session.completedBytes > MAX_COMPLETED_CALL_BYTES) throw new EngineStepError('engine_tool_history_limit', 'Slack tool history limit exceeded.');
    return;
  }
  // Keep names and receipts of completion even when a relaunch cannot replay every page.
  while (session.completedBytes > MAX_ENGINE_HISTORY_BYTES && session.compacted < session.completed.length) {
    const index = session.compacted++;
    const old = session.completed[index]!;
    const output = `This call ${old.error ? 'failed' : 'completed'} earlier in this turn and must not be repeated (history truncated).`;
    const marker = { ...old, args: {}, output };
    session.completedBytes += Buffer.byteLength(JSON.stringify(marker)) - Buffer.byteLength(JSON.stringify(old));
    session.completed[index] = marker;
  }
}

function resultText(content: Extract<Message, { role: 'toolResult' }>['content'], harness: string) {
  const joined = content.filter(part => part.type === 'text').map(part => part.text).join('\n').toWellFormed();
  if (!joined && content.some(part => part.type === 'image')) return '(see attached image)';
  return harness === 'codex' && !joined.trim() ? '(no tool output)' : joined;
}

function fitResult(output: string, limit: number) {
  if (output.length <= limit && Buffer.byteLength(JSON.stringify(output)) <= MAX_ENGINE_RESULT_LENGTH) return output;
  // JSON escapes control characters. Leave room for the notice and never cut a surrogate pair.
  let end = 0;
  let bytes = 2;
  for (const char of output) {
    const code = char.charCodeAt(0);
    bytes += code < 32 ? JSON.stringify(char).length - 2 : code === 34 || code === 92 ? 2 : Buffer.byteLength(char);
    if (bytes > MAX_ENGINE_RESULT_LENGTH - 64 || end + char.length > limit - 64) break;
    end += char.length;
  }
  return output.slice(0, end) + `\n[... ${output.length - end} more characters truncated]`;
}

function confirmedSave(completed: readonly CompletedSlackTool[], write: CompletedSlackTool) {
  const read = completed.findLast((call) => call.name === 'inspect_memory');
  if (!read || read.error || write.error || typeof write.args.body !== 'string') return;
  const before = v.safeParse(v.object({ agentId: v.string(), revision: v.number(), body: v.string() }), managementResult(read.output));
  if (!before.success || before.output.agentId !== read.args.agentId || before.output.revision !== write.args.expectedRevision) return;
  const receipt = appliedMemoryReceipt(managementResult(write.output), before.output.agentId);
  if (!receipt || receipt.revision !== before.output.revision + 1) return;
  return { previous: before.output.body, body: write.args.body, receipt };
}

// Codex reserves mcp__ and message_user. Reserve cp_ for generated aliases.
function bindTools(messages: Message[], submission: SlackSubmission, fileCheck?: string) {
  const { tools: selection, reserved = /^(mcp__|cp_|message_user$)/ } = submission;
  // Flue can append the check before rerendering. Keep the repair catalog
  // stable when the next render withdraws the workspace tools.
  const repairing = fileCheck && (submission.freshFileCheck || submission.exportOnlyRepair);
  // A schedule loses its Slack principal (and present_table) on the repair signal.
  const mounted = getCurrentTools(messages).filter(tool => !repairing || (FILE_REPAIR_TOOLS.has(tool.name) &&
    (submission.exportOnlyRepair !== 'schedule' || tool.name !== SLACK_PRESENT_TABLE_TOOL_NAME)));
  const bindings = selection === 'mounted' ? mounted.map(({ name }, index) => ({
    name,
    alias: /^[A-Za-z0-9_-]{1,64}$/.test(name) && !reserved.test(name)
      ? name : ('cp_' + index + '_' + name.replace(/[^A-Za-z0-9_-]/g, '_')).slice(0, 64),
  })) : selection;
  const tools = new Map<string, string>();
  const reads = bindings.map(({ name, alias }) => {
    const tool = mounted.find((item) => item.name === name);
    if (!tool || !alias || tools.has(alias)) throw new EngineStepError('engine_tool_unavailable', 'Unavailable Slack tool.');
    tools.set(alias, name);
    return { name: alias, description: tool.description, inputSchema: v.parse(v.record(v.string(), v.unknown()), tool.parameters) };
  });
  return { tools, reads };
}

async function bounded<T>(operation: Promise<T>, expiresAt: number, signal?: AbortSignal) {
  const interrupted = Promise.withResolvers<never>();
  const abort = () => interrupted.reject(signal?.reason);
  const timer = setTimeout(() => interrupted.reject(new EngineStepError('engine_expired', 'Slack worker expired.')), expiresAt - Date.now());
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  try {
    return await Promise.race([operation, interrupted.promise]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

async function send(link: SlackHarnessLink, command: Command, signal?: AbortSignal, terminal = false,
  retry?: ClaimRetry) {
  const { job } = link;
  // Cleanup has its own deadline, even after the turn is stopped or expired.
  const expiresAt = command.kind === 'stop' || command.kind === 'erase' ? Date.now() + 6000 : job.expiresAt;
  for (;;) {
    if (Date.now() >= expiresAt) throw new EngineStepError('engine_expired', 'Slack worker expired.');
    const reply = await bounded(link.exchange({ job, command }, terminal, retry), expiresAt, signal);
    let progress;
    try { progress = readProgress(job, reply); }
    catch (error) {
      if (error instanceof v.ValiError) throw new EngineStepError('engine_reply_invalid', 'Invalid practice reply.');
      throw error;
    }
    if (command.kind !== 'stop' || progress.kind !== 'stopping') return progress;
    // Repeating Stop is safe while the worker waits for process exit.
    await timers.setTimeout(Math.max(0, Math.min(250, expiresAt - Date.now())));
  }
}

async function erase(link: SlackHarnessLink, terminal = false) {
  if ((await send(link, { kind: 'erase' }, undefined, terminal)).kind !== 'erased') throw new EngineStepError('engine_erase_unconfirmed', 'Slack worker cleanup unconfirmed.');
}

function text(content: string | { type: string; text?: string }[]) {
  if (typeof content === 'string' && content) return content;
  if (typeof content !== 'string' && content.length === 1 && content[0]?.type === 'text' && content[0].text) {
    return content[0].text;
  }
  throw new EngineStepError('engine_text_part', 'Expected one text part.');
}

/** runTurn supplies bounded visible history. Keep only this job's Slack signals, including late corrections. */
export function slackHarnessPrompt(messages: Message[], turnJobId: string, boundary?: (index: number) => void) {
  const signals: string[] = [];
  let attachment: CurrentRequestEnvelope | undefined;
  let check: { message: string; request: CurrentRequestEnvelope } | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i]!;
    if (item.role !== 'user') {
      if (!signals.length && !check) throw new EngineStepError('engine_request_missing', 'Expected a fresh Slack request.');
      continue;
    }
    if (isCurrentRequestContinuationMarker(item)) continue;
    const message = text(item.content);
    const header = message.split('\n', 1)[0]!;
    if (!header.includes(` turnJobId="${turnJobId}"`)) break;
    if (header.startsWith('<slack_file_delivery_check ')) {
      const request = parseModelVisibleCurrentRequestEnvelope(message);
      if (signals.length || check || !request) throw new EngineStepError('engine_file_check_invalid', 'Invalid Slack file check.');
      check = { message, request };
      continue;
    }
    const file = header.startsWith('<slack_attachment_context ');
    if (!file && !header.startsWith('<slack_message ')) break;
    const request = parseModelVisibleCurrentRequestEnvelope(message);
    if (!request || (attachment && (file || !isDeepStrictEqual(attachment, request)))) throw new EngineStepError('engine_turn_invalid', 'Invalid Slack turn.');
    if (check && !signals.length && !isDeepStrictEqual(check.request, request)) throw new EngineStepError('engine_file_check_mismatch', 'Mismatched Slack file check.');
    attachment = file ? request : undefined;
    signals.push(message);
    boundary?.(i);
  }
  if (!signals.length || attachment) throw new EngineStepError('engine_turn_missing', 'Expected the current Slack turn.');
  return {
    instructions: getCurrentSystemPrompt(messages), message: signals.reverse().join('\n\n'),
    ...(check ? { fileCheck: check.message } : {}),
  };
}

export class HistoryOverflow extends Error {}

type SummaryOutcome = 'ok' | 'unmatched' | 'refused' | 'stopped' | 'failed';
type SummaryTurn = Extract<Command, { kind: 'start' }>['turn'];

/** Only Flue runs the Slack Agent's tools. A late Slack message supersedes the native draft. */
export class SlackHarnessTurn {
  private session?: Session;
  private summaries?: ReturnType<typeof import('./engine-compaction.ts').prepareSummaries>;
  private summaryDeadline?: number;
  private stagedUploads?: UploadProjection;
  private intake?: UploadIntake;

  private pictureReplayBytes = 0;
  private busy = false;
  private captured = false;
  private nextPrefix = 0;
  private lastTextEnd?: number;
  private readonly calls = new Set<string>();

  private readonly authority: ReturnType<typeof enginePermitAuthority>;

  constructor(private readonly submission: SlackSubmission) {
    this.authority = submission.singleLaunch ? phase => submission.authorize(phase)
      : enginePermitAuthority(submission.env, phase => submission.authorize(phase));
  }

  readonly stageUploads = (job: string, intake: UploadIntake) => {
    if (job === this.submission.turnJobId && !this.session) this.intake = intake;
  };

  private check(session: Session, signal: AbortSignal) {
    signal.throwIfAborted();
    if (session !== this.session || Date.now() >= session.link.job.expiresAt) throw new EngineStepError('engine_expired', 'Slack worker expired.');
  }

  private async authorize(session: Session, signal: AbortSignal, phase: Authorization) {
    this.check(session, signal);
    const allowed = await bounded(this.authority(phase, session.link.attaching), session.link.job.expiresAt, signal);
    this.check(session, signal);
    if (!allowed) throw new EngineStepError('engine_access_ended', 'Slack turn access ended.');
  }

  private async permit(session: Session, signal: AbortSignal, seq: number) {
    try {
      await this.authorize(session, signal, 'permit');
    } catch (error) {
      // Before permit one there is no daemon session to stop or erase.
      // Release the reservation directly. Stop would leave a cold boot waiting for its alarm.
      if (seq === 1 && error instanceof InstallationNotAdmittedError) delete this.session;
      throw error;
    }
  }

  private async start(messages: Message[], signal: AbortSignal): Promise<StepCommand> {
    let boundary = 0;
    const prompt = this.submission.prompt?.(messages) ??
      slackHarnessPrompt(messages, this.submission.turnJobId, index => { boundary = index; });
    // Flue appends this environment line from its own clock. Pin only that line
    // on the first native submission to the instant staged with the delivery.
    const staged = this.submission.shadow;
    if (!this.session && staged && typeof staged === 'object' && 'lastInputAt' in staged &&
        typeof staged.lastInputAt === 'number' && Number.isSafeInteger(staged.lastInputAt) &&
        staged.lastInputAt > 0 && staged.lastInputAt < 8.64e15) {
      const date = new Date(staged.lastInputAt).toLocaleDateString('en-US', {
        weekday: 'short', year: 'numeric', month: 'short', day: 'numeric',
      });
      prompt.instructions = prompt.instructions.replace(/\nDate: [^\n]+(?=\nWorking directory: \/home\/user$)/, '\nDate: ' + date);
    }
    if (this.submission.singleLaunch && (prompt.fileCheck || this.session)) throw new EngineStepError('engine_single_launch');
    if (prompt.fileCheck) {
      const session = this.session;
      if (this.submission.tools !== 'mounted' || !session?.answer || session.fileCheck ||
          !session.completed.length || session.prompt !== prompt.message) throw new EngineStepError('engine_file_check_unexpected', 'Unexpected Slack file check.');
      session.fileCheck = prompt.fileCheck;
      const bindings = bindTools(messages, this.submission, session.fileCheck);
      if (this.submission.freshFileCheck) {
        session.completed = [];
        session.replacementMessage = (session.replacementMessage ?? session.prompt) + '\n\n' + prompt.fileCheck;
        return this.refresh(session, bindings, messages, signal, 'file_check');
      }
      if (session.answer.length > MAX_PREVIOUS_ANSWER_LENGTH) throw new EngineStepError('engine_previous_answer_limit', 'Slack previous answer limit exceeded.');
      return this.refresh(session, bindings, messages, signal, 'file_check', {
        previousAnswer: session.answer, continuation: prompt.fileCheck,
      });
    }
    if (this.session && !prompt.message.startsWith(this.session.prompt + '\n\n')) {
      throw new EngineStepError('engine_follow_up_expected', 'Expected a new Slack follow-up.');
    }
    // Fit the real request, including attachments and tool definitions, before
    // opening a grant. A retry reuses the intake and Flue's new active tail.
    const route = boundary && this.submission.history && !this.session && this.submission.compaction;
    const bindings = this.submission.cleanup && !route ? undefined : bindTools(messages, this.submission);
    const intake = this.intake;
    const previous = this.session?.uploads ? this.session : undefined;
    await this.close();
    const uploads = this.stagedUploads ?? (intake ? await intake(prompt.message, signal) : previous?.uploads);
    delete this.stagedUploads;
    let history: Session['history'];
    let prepared: StepCommand | undefined;
    if (route && bindings) {
      const { activeHistory, engineRoom } = await import('./engine-history.ts');
      history = activeHistory(messages, boundary);
      const turn = { ...prompt, ...this.submission.settings, reads: bindings.reads, exactReadHistory: true as const };
      uploads?.project(route, turn, undefined, history);
      const { room, tokens } = engineRoom(route, turn);
      const withdrawn = history.withdrawn;
      const updating = history.items[0]?.role === 'summary';
      const fitted = history.fit(route, turn);
      if (this.submission.singleLaunch && (room < 0 || tokens < 0 || fitted && fitted.omitted > withdrawn)) {
        throw new EngineStepError('engine_history_limit');
      }
      // Trimming can still launch a large current request. A summary
      // cannot make the fixed prompt, uploads or mounted tools smaller.
      if (room < 0 || tokens < 0) {
        this.logSummary(updating ? 'update' : 'history', 'fixed_over');
      } else if (fitted && fitted.omitted > withdrawn && this.summaries?.complete) {
        this.logSummary(this.summaries.kind, 'still_over');
      } else if (fitted && fitted.omitted > withdrawn && !this.summaries) {
        const { prepareSummaries } = await import('./engine-compaction.ts');
        const plan = prepareSummaries(messages, boundary, route, this.submission.settings);
        // Keep the fitted tail and its omission count if recovery cannot
        // help, including when the tail still overflows after a summary.
        if (plan && !plan.oversized) {
          this.summaries = plan;
          if (uploads) this.stagedUploads = uploads;
          throw new HistoryOverflow();
        }
        if (plan?.oversized) this.logSummary(plan.oversized, 'oversized');
        else this.logSummary(updating ? 'update' : 'history', 'no_cut');
      }
      prepared = { kind: 'start', turn: { ...turn, ...(fitted ? { history: fitted } : {}) } };
    }
    if (this.summaries && !this.summaries.complete) throw new EngineStepError('engine_summary_incomplete');
    const deadline = this.summaryDeadline;
    if (deadline && Date.now() >= deadline) throw new EngineStepError('engine_expired', 'Slack worker expired.');
    delete this.summaryDeadline;
    delete this.summaries;
    const session: Session = {
      ...(uploads ? { uploads } : {}),
      link: this.submission.open(deadline, deadline ? 'summary' : undefined),
      prompt: prompt.message, bindings: bindings ?? { tools: new Map(), reads: [] },
      completed: [], completedBytes: 0, compacted: 0, nextSeq: 1, answer: undefined,
    };
    if (previous?.replacementMessage) {
      session.replacementMessage = previous.replacementMessage + prompt.message.slice(previous.prompt.length);
      prompt.message = session.replacementMessage;
    }
    this.session = session;
    // Project the mounted tools locally while the first state read is in flight.
    // The separate permit still follows that decision, before any claim.
    const [, projected] = await Promise.all([
      this.authorize(session, signal, 'start'),
      Promise.resolve().then(() => bindings ?? bindTools(messages, this.submission)),
    ]);
    session.bindings = projected;
    if (prepared && history) {
      session.history = history;
      return prepared;
    }
    if (boundary && this.submission.history) {
      const { activeHistory } = await import('./engine-history.ts');
      session.history = previous?.history ?? activeHistory(messages, boundary);
    }
    return this.project(session, { ...prompt, ...this.submission.settings, reads: projected.reads, exactReadHistory: true });
  }

  logSummary(kind: SummaryKind, outcome: SummaryOutcome | 'fixed_over' | 'no_cut' | 'oversized' | 'still_over') {
    engineLog('info', { ...submissionFields(this.submission.submissionId), event: 'chickpea.native_engine.summary', turnRef: opaqueTurnRef(this.submission.turnJobId), kind, outcome });
  }

  // Match both requests as they arrive. A queued prefix has its own outcome
  // even when the history request fails before it can start.
  readonly prepareSummary = (messages: Message[], maxTokens: number) => {
    const matched = maxTokens > 0 ? this.summaries?.take(messages, maxTokens) : undefined;
    const kind = matched?.kind ?? this.summaries?.nextKind ?? 'history';
    if (!matched) this.summaries?.omit();
    return { turn: matched?.turn, finish: (outcome: SummaryOutcome) => this.logSummary(kind, outcome) };
  };

  private async summary(turn: SummaryTurn, signal: AbortSignal): Promise<StepCommand> {
    // A summary uses the normal launch, permit and erase loop, without
    // reply tools, streaming, uploads or terminal release of the turn.
    const route = this.submission.compaction;
    if (!route || this.session) throw new EngineStepError('engine_summary_state');
    const { engineRoom } = await import('./engine-history.ts');
    const { room, tokens } = engineRoom(route, turn);
    if (room < 0 || tokens < 0) throw new EngineStepError('engine_summary_limit');
    signal.throwIfAborted();
    const deadline = this.summaryDeadline;
    if (deadline && Date.now() >= deadline) throw new EngineStepError('engine_expired', 'Slack worker expired.');
    const link = this.submission.open(deadline, 'summary');
    this.summaryDeadline = link.job.expiresAt;
    this.session = {
      link, prompt: turn.message, bindings: { tools: new Map(), reads: [] },
      completed: [], completedBytes: 0, compacted: 0, nextSeq: 1, answer: undefined,
    };
    await this.authorize(this.session, signal, 'start');
    return { kind: 'start', turn };
  }

  private project(session: Session, turn: Extract<Command, { kind: 'start' }>['turn'],
    restored?: { completed: CompletedSlackTool[]; fileCheck: RestoredFileCheck | undefined }): StepCommand {
    const route = { model: session.link.job.model, harness: session.link.job.harness, env: this.submission.env };
    session.uploads?.project(route, turn, restored, session.history);
    if (session.history) {
      const history = session.history.fit(route, turn, restored);
      if (history) turn.history = history;
    }
    return { kind: 'start', turn };
  }

  get pictureReceiver() {
    const session = this.session;
    const link = session?.link;
    if (!link?.media || !link.maxImageBytes) return;
    const render = link.renderPage;
    const pending = session?.pending;
    const renderPage = render && pending?.name === 'read_slack_file'
      ? async (id: string, pdf: Uint8Array, page: number, pages: number, signal?: AbortSignal) => {
          const unrendered = (reason: 'pending' | 'expired') =>
            void engineLog('info', { ...submissionFields(this.submission.submissionId), event: 'chickpea.native_engine.page_render', process: 'main', outcome: 'unsupported', reason });
          if (this.session?.pending !== pending || pending.callId !== id || pending.args.page !== page ||
              pending.args.offset !== undefined || pending.args.view === true || pending.picture) return unrendered('pending');
          if (Date.now() >= link.job.expiresAt || signal?.aborted) return unrendered('expired');
          const jpeg = await bounded(render(pending.seq, pdf, page, pages), link.job.expiresAt, signal);
          if (this.session?.pending === pending && !pending.picture) return jpeg;
        } : undefined;
    return { maxBytes: link.maxImageBytes, attach: this.attachPicture.bind(this), ...(renderPage ? { renderPage } : {}) };
  }

  /** Flue records just the receipt. Keep the image only until this call returns. */
  attachPicture(callId: string, picture: EngineImage, receipt: string | object) {
    const session = this.session;
    const pending = session?.pending;
    if (!session?.link.media || !pending || pending.callId !== callId) return 'unavailable';
    // Codex credits only image bytes separately. Claude replays converted
    // pictures and completed text in the same Messages window.
    const { harness } = session.link.job;
    const pictures = this.pictureReplayBytes + replayBytes(picture, harness);
    const callBytes = Buffer.byteLength(JSON.stringify({ ...pending, output: JSON.stringify(receipt) }));
    if (harness === 'codex' ? pictures > MAX_IMAGE_BASE64
      : pictures + session.completedBytes + callBytes > MAX_MESSAGES_PICTURE_HISTORY_BYTES) return 'full';
    pending.picture = picture;
    return 'attached';
  }

  private async result(messages: Message[], index: number, signal: AbortSignal): Promise<StepCommand> {
    const result = messages[index];
    const reply = messages[index - 1];
    const session = this.session;
    const pending = session?.pending;
    const parts = reply?.role === 'assistant' ? reply.content : [];
    const call = pending?.preamble
      ? parts.length === 2 && parts[0]?.type === 'text' && parts[0].text === pending.preamble ? parts[1] : undefined
      : parts.length === 1 ? parts[0] : undefined;
    if (!session || !pending || result?.role !== 'toolResult' ||
        result.toolName !== pending.name || result.toolCallId !== pending.callId ||
        call?.type !== 'toolCall' || call.id !== pending.callId || call.name !== pending.name ||
        !isDeepStrictEqual(call.arguments, pending.args) ||
        (pending.name === REJECTED_TOOL ? !result.isError : !getCurrentTools(messages).some(({ name }) => name === pending.name))) {
      throw new EngineStepError('engine_result_mismatch', 'Missing or mismatched Slack tool result.');
    }
    const lastUser = messages.findLastIndex((item, i) => i < index && item.role === 'user' && !isCurrentRequestContinuationMarker(item));
    const prompt = (this.submission.prompt ?? slackHarnessPrompt)(messages.slice(0, lastUser + 1), this.submission.turnJobId);
    if (prompt.message !== session.prompt || prompt.fileCheck !== session.fileCheck) {
      throw new EngineStepError('engine_request_changed', 'Slack request changed during a tool call.');
    }
    const { maxResultLength, retool } = session.link;
    const output = maxResultLength === undefined ? text(result.content) : resultText(result.content, session.link.job.harness);
    const response = { output: maxResultLength === undefined ? output : fitResult(output, maxResultLength),
      ...(result.isError ? { error: true as const } : {}) };
    const command: Extract<Command, { kind: 'result' }> = { kind: 'result', seq: pending.seq, ...response };
    delete session.pending;
    if (pending.name === REJECTED_TOOL) return command;
    if (this.submission.tools === 'mounted') {
      const bindings = bindTools(messages, this.submission, session.fileCheck);
      const { name, callId, args } = pending;
      const completed = { name, callId, args, ...response };
      const save = name === 'update_agent_memory' ? confirmedSave(session.completed, completed) : undefined;
      const replace = save && save.previous !== '' && !save.body.startsWith(save.previous + '\n');
      if (replace) {
        // The old prompt, inspection and change diff can all contain removed text.
        const old = memoryInSignal(save.previous);
        const parts = session.prompt.split(old);
        if (!old || parts.length !== 2) throw new EngineStepError('engine_memory_isolation', 'Cannot isolate the old Slack memory.');
        session.replacementMessage = parts.join(memoryInSignal(save.body));
        session.history?.withdraw(save.previous, save.body);
        session.uploads?.withdraw(save.previous, save.body);
        session.completed = session.completed.map(withholdCall);
        session.compacted = session.completed.length;
        session.completedBytes = session.completed.reduce((bytes, item) => bytes + Buffer.byteLength(JSON.stringify(item)), 0);
        completed.output = JSON.stringify(save.receipt);
      }
      recordCall(session, completed);
      if (replace) return this.refresh(session, bindings, messages, signal, 'memory');
      if (maxResultLength === undefined && output.length > MAX_LINK_RESULT_LENGTH) return this.refresh(session, bindings, messages, signal, 'result');
      if (!isDeepStrictEqual(bindings, session.bindings)) {
        if (!retool) return this.refresh(session, bindings, messages, signal, 'tools');
        command.reads = bindings.reads;
        session.bindings = bindings;
      }
    }
    if (pending.picture && !command.error) {
      command.images = [pending.picture];
      this.pictureReplayBytes += replayBytes(pending.picture, session.link.job.harness);
    }
    return command;
  }

  // Codex fixes tools at thread creation. A skill can add tools, and a Slack file page can exceed a link result.
  private async refresh(
    session: Session, bindings: Session['bindings'], messages: Message[], signal: AbortSignal, reason: RelaunchReason,
    fileCheck?: RestoredFileCheck,
  ): Promise<StepCommand> {
    const aliases = new Map([...bindings.tools].map(([alias, tool]) => [tool, alias]));
    const completed = session.completed.slice(-MAX_RESTORED_CALLS).map((item) => {
      // Flue unmounts some tools during repair. Their calls are history, never new bindings.
      const alias = aliases.get(item.name) ?? (fileCheck ? item.name : undefined);
      if (!alias) throw new EngineStepError('engine_tool_withdrawn', 'Slack tool withdrawn during the turn.');
      return { ...item, name: alias };
    });
    await this.authorize(session, signal, 'refresh');
    await this.close();
    const previous = session.link.job;
    signal.throwIfAborted();
    if (Date.now() >= previous.expiresAt) throw new EngineStepError('engine_expired', 'Slack worker expired.');
    const link = this.submission.open(previous.expiresAt, reason);
    const { job } = link;
    if (job.instanceId !== previous.instanceId || job.harness !== previous.harness || job.model !== previous.model ||
        job.fundingId !== previous.fundingId || job.expiresAt > previous.expiresAt || job.submissionId === previous.submissionId) {
      throw new EngineStepError('engine_replacement_invalid', 'Unexpected Slack replacement.');
    }
    this.session = { ...session, link, bindings, nextSeq: 1, answer: undefined, erased: false };
    await this.authorize(this.session, signal, 'refresh');
    if (completed.length) {
      if (!link.restore) throw new EngineStepError('engine_restore_unavailable', 'Unexpected Slack replacement.');
      link.restore(completed, fileCheck);
    }
    await this.authorize(this.session, signal, 'start');
    const omitted = session.completed.length - completed.length;
    const notice = omitted ? `\n\n${omitted} earlier tool calls omitted. Do not repeat completed actions.` : '';
    return this.project(this.session, {
      ...this.submission.settings, instructions: getCurrentSystemPrompt(messages),
      message: (session.replacementMessage ?? session.prompt) + (session.followUps ?? '') + notice, reads: bindings.reads, exactReadHistory: true,
    }, { completed, fileCheck });
  }

  async step(messages: Message[], signal: AbortSignal, onDelta?: (delta: string) => void, summary?: SummaryTurn): Promise<SlackHarnessStep> {
    if (this.busy) throw new EngineStepError('engine_concurrent_step', 'Slack worker already has a step in progress.');
    this.busy = true;
    try {
      const step = await this.advance(messages, signal, onDelta, summary);
      if (summary) {
        await this.close();
        return step;
      }
      if (step.kind === 'answer' ? step.text : step.preamble) this.lastTextEnd = Date.now();
      return step;
    } finally {
      this.busy = false;
    }
  }

  private async advance(messages: Message[], signal: AbortSignal, onDelta?: (delta: string) => void, summary?: SummaryTurn): Promise<SlackHarnessStep> {
    signal.throwIfAborted();
    const last = messages.findLastIndex((item) => item.role !== 'system' && !isCurrentRequestContinuationMarker(item));
    const rejected = this.session?.pending?.name === REJECTED_TOOL;
    let command = summary ? await this.summary(summary, signal) :
      messages[last]?.role === 'toolResult' ? await this.result(messages, last, signal) : await this.start(messages, signal);
    const session = this.session;
    if (!session) throw new EngineStepError('engine_session_missing', 'Missing Slack worker.');
    const afterTool = command.kind === 'result';
    const boundary = toolBoundaries.getStore();
    const steering = boundary && (boundary.steering ??= {
      offered: false, attempted: [], accepted: [], reason: 'no_tool',
    });
    const host = !summary && !session.fileCheck && this.submission.hostRelease?.();
    // Declared delivery still requires Flue's exact acknowledgement.
    const declaration = session.completed.at(-1);
    const answerOnly = declaration?.name === SLACK_STREAM_ANSWER_TOOL_NAME && !declaration.error &&
      declaration.output === JSON.stringify(SLACK_STREAM_ANSWER_ACKNOWLEDGEMENT);
    const stream = host || answerOnly ? onDelta : undefined;
    if (host && stream && command.kind === 'start' && session.link.firstPermit) command.streamAnswer = true;
    const batch = stream && await import('../slack/first-word.ts').catch(() => undefined);
    const hold = batch?.firstBatchHold(host);
    const lastEnd = Math.max(this.lastTextEnd ?? -Infinity, answerBatchClock()?.lastEnd ?? -Infinity);
    let firstLimit: number | undefined;
    let firstDeadline: number | undefined;
    const due = () => Math.max(this.nextPrefix, firstDeadline ?? 0);
    let permitted: number | undefined;
    let sent = '';
    let latest = '';
    const flush = async () => {
      if (!stream || latest === sent || Date.now() < due()) return;
      this.nextPrefix = Date.now() + PREFIX_WINDOW_MS;
      await this.authorize(session, signal, 'prefix');
      stream(latest.slice(sent.length));
      sent = latest;
    };
    for (;;) {
      if (command.kind === 'permit') await this.permit(session, signal, command.seq);
      else if (command.kind === 'start' && session.link.firstPermit && !session.link.attaching) {
        await this.permit(session, signal, 1);
      } else if (command.kind === 'result') await this.authorize(session, signal, 'result');
      else this.check(session, signal);
      const response = send(session.link, command, signal, false,
        command.kind === 'start' ? { signal, permit: () => this.permit(session, signal, 1) } : undefined);
      if (steering && command.kind === 'permit' && command.followUp && session.sentFollowUp) {
        steering.reason = 'not_claimed';
        for (const id of session.sentFollowUp.ids) steering.attempted.push(opaqueTurnRef(id)!);
      }
      if (command.kind === 'start' && !summary && !this.captured && this.submission.shadow !== undefined) {
        this.captured = true;
        const { turnJobId, shadow } = this.submission;
        const start = command;
        void import('./submission-digest.ts')
          .then(({ recordSubmission }) => recordSubmission(turnJobId, shadow, session.link.job, start, this.submission.submissionId))
          .catch(() => {});
      }
      // Keep polling for a larger cumulative prefix or the final answer. A
      // held poll must not delay a pending batch past its next check.
      while (latest !== sent) {
        const window = Promise.withResolvers<void>();
        const timer = setTimeout(window.resolve, Math.max(0, due() - Date.now()));
        try {
          if (await Promise.race([response, window.promise])) break;
        } finally { clearTimeout(timer); }
        await flush();
      }
      const event = await response;
      if (steering) {
        if (session.fileCheck) steering.reason = 'repair';
        else if (afterTool && event.kind === 'model') {
          steering.offered = session.link.followUp === true;
          if (!steering.offered && steering.reason === 'no_permit') steering.reason = 'no_offer';
        }
      }
      // A cold or joined launch asks for permit one only after proof. A
      // process already parked at claim consumed the inline authorization.
      if (command.kind === 'start' && session.link.firstPermit && event.kind !== 'model') permitted = session.nextSeq++;
      this.check(session, signal);
      if (event.kind === 'running' || event.kind === 'stopping') {
        // Native polls already hold at the daemon until progress or timeout.
        let delay = session.link.firstPermit && command.kind !== 'poll' ? 0 : 25;
        if (event.kind === 'running' && event.prefix) {
          const { seq, text } = event.prefix;
          if (!stream || seq !== permitted || !text.startsWith(latest)) throw new EngineStepError('engine_answer_prefix', 'Unexpected Slack answer prefix.');
          if (text.length > latest.length) delay = 0;
          if (!sent && batch) {
            firstLimit ??= Date.now() + batch.firstBatchWait(hold);
            firstDeadline = batch.firstBatchDeadline(text, hold, firstLimit, lastEnd);
          }
          latest = text;
          await flush();
        }
        if (latest !== sent) delay = Math.min(delay, due() - Date.now());
        if (delay > 0) await timers.setTimeout(delay, undefined, { signal });
        command = { kind: 'poll' };
        continue;
      }
      if ((event.kind === 'answer' || event.kind === 'read') && event.received !== undefined) {
        // Claude Code can name a folded message on the result after further tool calls.
        const followUp = session.sentFollowUp;
        if (followUp?.seq !== event.received) throw new EngineStepError('engine_follow_up_receipt', 'Unexpected Slack follow-up receipt.');
        delete session.sentFollowUp;
        session.followUps = (session.followUps ?? '') + '\n\n' + followUp.text;
        if (steering) for (const id of followUp.ids) steering.accepted.push(opaqueTurnRef(id)!);
        await followUp.received();
      }
      if (event.kind === 'answer') {
        if (!permitted) throw new EngineStepError('engine_answer_unpermitted', 'Unexpected Slack answer.');
        if (!event.text.startsWith(latest)) {
          throw new EngineStepError('engine_answer_diverged', 'Unexpected Slack answer.');
        }
        const cleanup = this.submission.cleanup;
        if (cleanup) {
          // Erase cannot disclose an answer and must finish even on Stop.
          // Join both paths before close can attempt further cleanup.
          const terminal = !summary && cleanup.terminal(session.completed, !!session.fileCheck);
          const [checked, erased] = await Promise.allSettled([
            this.authorize(session, signal, 'answer'), erase(session.link, terminal),
          ]);
          session.erased = erased.status === 'fulfilled';
          if (checked.status === 'rejected') throw checked.reason;
          if (erased.status === 'rejected') throw erased.reason;
          if (terminal && !await cleanup.release()) throw new EngineStepError('engine_revocation_unconfirmed', 'Engine revocation unconfirmed.');
          await this.authorize(session, signal, 'answer');
        } else await this.authorize(session, signal, 'answer');
        session.answer = event.text;
        return event;
      }
      if (latest && (!host || answerOnly)) throw new EngineStepError('engine_prefix_interrupted', 'Slack worker ended or lost its place.');
      if (event.kind !== 'model' && event.kind !== 'read') throw new EngineStepError('engine_worker_stopped', 'Slack worker ended or lost its place.');
      if (event.seq !== session.nextSeq++) throw new EngineStepError('engine_sequence', 'Slack worker ended or lost its place.');
      if (event.kind === 'model') {
        if (permitted) throw new EngineStepError('engine_second_request', 'Unexpected second Slack model request.');
        permitted = event.seq;
        const followUp = afterTool && !rejected && session.link.followUp && !session.sentFollowUp
          ? takeNativeFollowUp(this.submission.turnJobId, () => this.session === session)
          : undefined;
        if (followUp) session.sentFollowUp = { seq: event.seq, ...followUp };
        command = { kind: 'permit', seq: event.seq, ...(stream ? { streamAnswer: true } : {}),
          ...(followUp ? { followUp: followUp.text } : {}) };
        continue;
      }
      const placeholder = event.name === REJECTED_TOOL;
      const name = placeholder ? REJECTED_TOOL : session.bindings.tools.get(event.name);
      const { seq, args } = event;
      // An MCP client need not expose the provider's call id.
      const callId = event.callId ?? session.link.job.submissionId + '_' + seq;
      // Only another rejection in the same batch can share the previous permit.
      const check = !name ? 'not_bound' : !permitted && !(afterTool && rejected && placeholder) ? 'no_permit'
        : this.calls.has(callId) ? 'duplicate_call'
        : name === REJECTED_TOOL && summary ? 'in_summary'
        : name === REJECTED_TOOL && getCurrentTools(messages).some(tool => tool.name === REJECTED_TOOL)
          ? 'placeholder_mounted' : undefined;
      if (check || placeholder) {
        try {
          const { reads, tools } = session.bindings;
          const code = placeholder ? session.link.rejectedTool : rejectedToolCode(event.name, reads);
          // Older peers and a synthetic blank-reply continuation carry no name evidence.
          console.warn({ event: 'chickpea.native_engine.tool_rejected', check: check ?? (code === undefined ? 'unknown' : 'cli'),
            tool: rejectedToolName(code, reads, tools), turnRef: opaqueTurnRef(this.submission.turnJobId),
            ...submissionFields(this.submission.submissionId) });
        } catch { /* Logging cannot change a permit or a continuation. */ }
      }
      if (check) throw new EngineStepError(`engine_tool_${check}`, 'Unexpected Slack tool.');
      await this.authorize(session, signal, 'read');
      this.calls.add(callId);
      const preamble = sent ? { preamble: sent } : {};
      session.pending = { seq, name: name!, callId, args: structuredClone(args), ...preamble };
      return { kind: 'tool', name: name!, callId, args, ...preamble, ...(afterTool ? { afterTool: true } : {}) };
    }
  }

  /** A terminating tool has no subsequent model step to match its result. */
  async finishRoutine(args: unknown, callId: string, close: () => Promise<void>) {
    const session = this.session;
    const pending = session?.pending;
    await close();
    if (!session || pending?.name !== 'submit_routine_result' || pending.callId !== callId ||
        !isDeepStrictEqual(pending.args, args)) throw new EngineStepError('engine_routine_result', 'Unexpected routine result.');
    const expires = session.link.job.expiresAt;
    if (Date.now() >= expires || !await bounded(
      this.submission.authorize('answer'), expires,
    ) || Date.now() >= expires) throw new EngineStepError('engine_routine_access', 'Routine access ended.');
  }

  get hasAnswer() { return this.session?.answer !== undefined; }

  async close() {
    delete this.intake;
    if (!this.session) return;
    delete this.session.pending;
    delete this.session.sentFollowUp;
    const { link, answer, erased } = this.session;
    if (erased || link.unclaimed) {
      delete this.session;
      return;
    }
    if (!answer && (await send(link, { kind: 'stop' })).kind !== 'stopped') {
      throw new EngineStepError('engine_stop_unconfirmed', 'Slack worker cleanup unconfirmed.');
    }
    await erase(link);
    delete this.session;
  }
}
