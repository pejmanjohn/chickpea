import type { Message, ToolCall, ToolResultMessage, UserMessage } from '@earendil-works/pi-ai';
import { agentMemoryPromptBlock } from '../memory/runtime.ts';
import { isCurrentRequestContinuationMarker, parseModelVisibleCurrentRequestEnvelope } from '../memory/tool-policy.ts';
import { resolveActiveCatalogRoute } from '../model-catalog/catalog.ts';
import { codexCompactionLimit } from '../sandbox/native/engine-spec.ts';
import { pins } from '../sandbox/native/engine-routes.ts';
import { claudeHistory } from '../sandbox/native/claude-history.ts';
import { codexHistory } from '../sandbox/native/codex-history.ts';
import type { HistoryItem, ThreadHistory } from '../sandbox/native/thread-history.ts';
import {
  MAX_ENGINE_MESSAGES_BYTES, MAX_ENGINE_LINK_BYTES, MAX_ENGINE_HISTORY_BYTES, MAX_RESPONSES_TEXT_BYTES, MAX_MESSAGES_PICTURE_HISTORY_BYTES,
  type LinkRequest,
} from '../sandbox/native/practice-worker.ts';
import { promptMemoryText } from '../slack/web-client-context.ts';
import type { CompletedSlackTool } from './slack-harness.ts';
import type { RestoredFileCheck } from '../sandbox/native/daemon-protocol.ts';

export type HistoryRoute = Pick<LinkRequest['job'], 'harness' | 'model'> & { env?: import('../config/state-backend.ts').PlatformEnv | undefined };
type Replay = { completed: CompletedSlackTool[]; fileCheck: RestoredFileCheck | undefined };
type Start = Extract<LinkRequest['command'], { kind: 'start' }>['turn'];
type Exchange = { items: HistoryItem[]; outputTokens: number };

const unescape = (text: string) => text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');

export function userText(message: UserMessage) {
  return typeof message.content === 'string' ? message.content :
    message.content.length === 1 && message.content[0]?.type === 'text' ? message.content[0].text : '';
}

// Read the host's exact frame only to *remove* earlier copies. A quoted
// frame cannot supply memory. The only current block is in the new request.
const [before, after] = promptMemoryText(agentMemoryPromptBlock('\0')!).split('\0');
function memory(text: string) {
  const body = unescape(text.slice(text.indexOf('>') + 1));
  const start = body.indexOf(before!);
  if (start < 0) return '';
  const offset = start + before!.length;
  const end = body.indexOf(after!, offset);
  return end < 0 ? '' : body.slice(offset, end);
}

// Only the host-owned attribute contains the person's words without the old
// prompt, memory, manifests, policy or instructions. Never parse quoted rows as signals.
export function userData(text: string): HistoryItem | undefined {
  const summary = /^<compaction type="context_summary">\n([^<>]*)\n<\/compaction>$/.exec(text);
  if (summary) return { role: 'summary', text: unescape(summary[1]!) };
  if (!text.startsWith('<slack_message ')) return;
  const request = parseModelVisibleCurrentRequestEnvelope(text);
  if (!request) return;
  const header = text.slice(0, text.indexOf('>'));
  const words = / requesterText="([^"]*)"/.exec(header)?.[1];
  const speaker = `<@${request.slackActorId}> at ${request.slackMessageTs}`;
  return { role: 'user', text: words ? speaker + ': ' + unescape(words.replaceAll('&quot;', '"')) : speaker };
}

// These surfaces can include earlier memory, undo diffs or connection
// setup material, even when the operation failed.
const privateCalls = new Set([
  'inspect_memory', 'update_agent_memory', 'inspect_workspace', 'apply_workspace_changes', 'propose_workspace_changes',
  'undo_workspace_change', 'get_operation', 'export_workspace_recipe', 'preview_workspace_recipe',
  'prepare_connector_setup', 'inspect_connection', 'save_connection_key', 'try_connection',
]);

function historicalCall(call: ToolCall, result: ToolResultMessage) {
  const { name } = call;
  if (privateCalls.has(name)) {
    return { name, args: {}, output: 'Earlier arguments and output withheld.', error: result.isError };
  }
  const output = result.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n').toWellFormed();
  return { name, args: call.arguments, output: output || (result.content.some(p => p.type === 'image') ? '(picture omitted)' : ''), error: result.isError };
}

function activeExchanges(messages: Message[], end: number, sources?: Map<HistoryItem, number>) {
  const exchanges: Exchange[] = [];
  const blocks = new Set<string>();
  let exchange: Exchange | undefined;
  for (let index = 0; index < end; index++) {
    const message = messages[index]!;
    if (message.role === 'user') {
      if (isCurrentRequestContinuationMarker(message)) continue;
      const text = userText(message);
      const item = userData(text);
      if (item?.role === 'summary') {
        exchanges.length = 0;
        blocks.clear();
      } else if (item) {
        const block = memory(text);
        if (block) blocks.add(block);
      }
      if (item) {
        sources?.set(item, index);
        exchange = { items: [item], outputTokens: 0 };
        exchanges.push(exchange);
      }
      continue;
    }
    if (message.role !== 'assistant' || message.stopReason === 'error' || message.stopReason === 'aborted') continue;
    const calls = message.content.filter(part => part.type === 'toolCall');
    const batch = [];
    for (const [i, call] of calls.entries()) {
      const result = messages[index + 1 + i];
      if (index + 1 + i >= end || result?.role !== 'toolResult' || result.toolCallId !== call.id || result.toolName !== call.name) break;
      batch.push(historicalCall(call, result));
    }
    if (batch.length !== calls.length) continue;
    const text = message.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n');
    if (!text && !batch.length) continue;
    if (!exchange) {
      exchange = { items: [], outputTokens: 0 };
      exchanges.push(exchange);
    }
    const first = exchange.items.length;
    if (text) exchange.items.push({ role: 'assistant', text });
    if (batch.length) exchange.items.push({ role: 'tools', calls: batch });
    if (sources) for (const item of exchange.items.slice(first)) sources.set(item, index);
    exchange.outputTokens += message.usage.output;
    index += batch.length;
  }
  return { exchanges, blocks };
}

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function historyBytes(piece: ThreadHistory, codex: boolean) {
  if (!codex) return bytes(claudeHistory(piece));
  const encoded = codexHistory(piece, new Set());
  return bytes(encoded) + 80 * encoded.length;
}

// The CLI adds its own catalog wrappers, identifiers and environment.
// Reserve these separately from the UTF-8 link and model window.
export function engineRoom(job: HistoryRoute, turn: Start, restored?: Replay, history?: ActiveHistory) {
  const codex = job.harness === 'codex';
  const model = resolveActiveCatalogRoute(job.model, pins[codex ? 'codex' : 'claude-code'].lane, job.env)?.model;
  const window = model?.contextWindow ?? 200_000;
  const output = turn.maxOutputTokens ?? model?.maxTokens ?? 32_000;
  const replay = restored ? bytes(restored.completed) : 0;
  const fixed = bytes(turn) + (history?.minimumBytes(codex) ?? 0) + 16_384 + turn.reads.length * 128 + replay +
    (restored ? bytes(restored.fileCheck ?? {}) + restored.completed.length * 256 : 0);
  // Codex counts image bytes separately. Keep room for the rest of the
  // current job. Claude shares its allowance between pictures and results.
  const wire = codex ? MAX_RESPONSES_TEXT_BYTES - Math.max(0, MAX_ENGINE_HISTORY_BYTES - replay)
    : MAX_ENGINE_MESSAGES_BYTES - MAX_MESSAGES_PICTURE_HISTORY_BYTES;
  const room = Math.min(wire, MAX_ENGINE_LINK_BYTES) - fixed;
  const tokens = Math.floor(window * (codex ? 0.9 : 1)) - output - Math.ceil(fixed / 3);
  // The CLI uses reported usage after sampling. Leave room for another tool
  // result even when dense text costs more than the catalog estimate above.
  const denseTokens = codex ? codexCompactionLimit(job.model) - Math.ceil(fixed / 3) - 12_288 : Infinity;
  return { room, tokens, denseTokens };
}

// Estimate visible text in thirds of a token. Discount runs of letters and
// spaces, but charge for case changes and digit-to-letter boundaries (base64).
// Numeric tokens span at most three digits and never include a leading space.
// Punctuation and non-ASCII cost one per UTF-16 unit, including two for emoji.
function textTokens(text: string) {
  let thirds = 0, digits = 0;
  let previous = '';
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    const group = c >= 65 && c <= 90 ? 'upper' :
      c >= 97 && c <= 122 ? 'lower' : c >= 48 && c <= 57 ? 'digit' : '';
    if (group === 'digit') {
      if (digits++ % 3 === 0) thirds += 3;
      if (i && text.charCodeAt(i - 1) === 32) thirds += 2;
    } else {
      digits = 0;
      const prose = c === 32 || (group && (!previous || previous === group));
      thirds += prose ? 1 : 3;
    }
    previous = group;
  }
  return Math.ceil(thirds / 3);
}

function codexTokens(items: HistoryItem[]) {
  // Count unescaped output and allow 16 tokens of framing per message.
  // Each call restores two items, the invocation and its result.
  let tokens = 0;
  for (const item of items) {
    if (item.role !== 'tools') tokens += 16 + textTokens(item.text);
    else for (const call of item.calls) {
      tokens += 32 + textTokens(call.name) + textTokens(JSON.stringify(call.args)) + textTokens(call.output);
    }
  }
  return tokens;
}

function fitHistory(exchanges: Exchange[], job: HistoryRoute, turn: Start,
  restored?: Replay): ThreadHistory | undefined {
  if (!exchanges.length) return;
  let { room, tokens, denseTokens } = engineRoom(job, turn, restored);
  const codex = job.harness === 'codex';
  let omitted = exchanges.length;
  for (; omitted > 0; omitted--) {
    const exchange = exchanges[omitted - 1]!;
    const { items } = exchange;
    if (bytes(items) > room) break;
    const size = historyBytes({ items, omitted: 0 }, codex);
    room -= size;
    tokens -= Math.max(exchange.outputTokens, Math.ceil(size / 3));
    if (room < 0 || tokens < 0) break;
    if (codex) {
      denseTokens -= codexTokens(items);
      if (denseTokens < 0) break;
    }
  }
  return { omitted, items: exchanges.slice(omitted).flatMap(exchange => exchange.items) };
}

export type ActiveHistory = ReturnType<typeof activeHistory>;

export function activeHistory(messages: Message[], end: number, sources?: Map<HistoryItem, number>) {
  const { exchanges, blocks } = activeExchanges(messages, end, sources);
  let omitted = 0;
  function withdraw(previous: string, current: string) {
    if (previous === current) return;
    const removed = previous.split('\n').map(s => s.trim()).filter(s => s && !current.includes(s))
      .map(s => JSON.stringify(s).slice(1, -1));
    const last = exchanges.findLastIndex(exchange => {
      const data = JSON.stringify(exchange.items);
      return removed.some(s => data.includes(s));
    });
    if (last >= 0) {
      exchanges.splice(0, last + 1);
      omitted += last + 1;
    }
  }
  const trigger = messages[end];
  const current = trigger?.role === 'user' ? memory(userText(trigger)) : '';
  for (const block of blocks) withdraw(block, current);
  return {
    withdraw,
    get items() { return exchanges.flatMap(exchange => exchange.items); },
    get withdrawn() { return omitted; },
    // Even if no earlier exchange fits beside the uploads, the omission notice still travels.
    minimumBytes(codex: boolean) {
      const total = exchanges.length + omitted;
      return total ? historyBytes({ items: [], omitted: total }, codex) : 0;
    },
    fit(job: HistoryRoute, turn: Start, restored?: Replay) {
      const history = fitHistory(exchanges, job, turn, restored);
      if (!history) return omitted ? { omitted, items: [] } : undefined;
      if (history.omitted) {
        exchanges.splice(0, history.omitted);
        omitted += history.omitted;
      }
      return { ...history, omitted };
    },
  };
}
