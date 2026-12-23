import { getCurrentSystemPrompt, type Message } from '@earendil-works/pi-ai';
import type { HistoryItem } from '../sandbox/native/thread-history.ts';
import { sha256HexNode } from '../security/digest.ts';
import type { SlackSubmission } from './slack-harness.ts';
import { activeHistory, engineRoom, type HistoryRoute, userData, userText } from './engine-history.ts';

// Flue 2.3.1 passes one flat user string. Check the exact data prefix and
// the static instruction suffix separately. Never search untrusted text
// for a delimiter, or forward any part of the original conversation.
export const instructionDigests = {
  system: '78c24210d5ba3e2fbcb8b13289c2488d52f3d5317fe5bfc4055dfc126e4b8570',
  history: '9b00aa68df1a64279bc36e9093367f638701d48ec82e3d08436f65092a515f9b',
  update: '240c52982209146eae47d73c7172f6ba1dab60f44520bcb6a6ec1a883fef2ec7',
  prefix: '9aeeb36ea731a8497d38abb03c2da351d81bcade4b2ae389bb6ae74300cf6ba5',
};

// JSON string bytes excluding quotes. The runtime probe pins both the
// digests and these sizes so we can check every segment before recovery.
export const instructionBytes = { system: 319, history: 914, update: 1300, prefix: 453 };
export type SummaryKind = Exclude<keyof typeof instructionDigests, 'system'>;

export function summaryTurn(instructions: string, message: string, settings: SlackSubmission['settings'], maxTokens: number) {
  // A thinking budget counts against the output limit, and the vendor refuses a
  // budget that reaches it. Keep Flue's answer room above the budget, as Pi does.
  const budget = settings?.maxThinkingTokens ?? 0;
  return { instructions, message, ...settings, reads: [], exactReadHistory: true as const,
    ...(settings?.maxOutputTokens ? { maxOutputTokens: Math.min(maxTokens + budget, settings.maxOutputTokens) } : {}) };
}

function clip(text: string) {
  return text.length <= 2000 ? text : text.slice(0, 2000) + '\n\n[... ' + (text.length - 2000) + ' more characters truncated]';
}

// Mirror estimateTokens and serializeConversation on the installed runtime.
// Compute boundaries from records, even when two segments render identically.
function render(message: Message) {
  const lines: string[] = [];
  let chars = 0;
  if (message.role === 'assistant') {
    const thoughts = [], texts = [], calls = [];
    for (const block of message.content) {
      if (block.type === 'thinking') {
        chars += block.thinking.length;
        thoughts.push(block.thinking);
      } else if (block.type === 'text') {
        chars += block.text.length;
        texts.push(block.text);
      } else if (block.type === 'toolCall') {
        chars += block.name.length + JSON.stringify(block.arguments).length;
        const args = Object.entries(block.arguments).map(([key, value]) => key + '=' + JSON.stringify(value));
        calls.push(block.name + '(' + args.join(', ') + ')');
      }
    }
    if (thoughts.length) lines.push('[Assistant thinking]: ' + thoughts.join('\n'));
    if (texts.length) lines.push('[Assistant]: ' + texts.join('\n'));
    if (calls.length) lines.push('[Assistant tool calls]: ' + calls.join('; '));
  } else if (message.role !== 'system') {
    const text = typeof message.content === 'string' ? message.content :
      message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('');
    chars = text.length;
    if (message.role === 'toolResult') {
      chars += message.content.filter(block => block.type === 'image').length * 4800;
      if (text) lines.push('[Tool result]: ' + clip(text));
    } else if (text) lines.push('[User]: ' + text);
  }
  return { lines, tokens: Math.ceil(chars / 4) };
}

function data(items: HistoryItem[]) {
  return JSON.stringify(items.map(item => item.role === 'tools'
    ? { ...item, calls: item.calls.map(call => ({ ...call, output: clip(call.output) })) } : item))
    .replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
}

export function prepareSummaries(input: Message[], boundary: number, route: HistoryRoute, settings: SlackSubmission['settings']) {
  const messages = input.filter(message => message.role !== 'system');
  const trigger = input.slice(0, boundary).filter(message => message.role !== 'system').length;
  const first = messages[0];
  const prior = first?.role === 'user' && userData(userText(first));
  const previous = prior && prior.role === 'summary' ? prior.text : undefined;
  const start = previous === undefined ? 0 : 1;
  const records = messages.map(render);
  let cut = -1, tokens = 0;
  for (let i = messages.length - 1; i >= start; i--) {
    if (messages[i]!.role !== 'toolResult') cut = i;
    tokens += records[i]!.tokens;
    if (tokens >= 8000) break;
  }
  if (tokens < 8000 || cut <= start || cut > trigger) return;
  const split = messages[cut]!.role === 'assistant'
    ? messages.findLastIndex((m, i) => i >= start && i < cut && m.role === 'user') : -1;
  const sources = new Map<HistoryItem, number>();
  const { items } = activeHistory(messages, trigger, sources);
  const pending = new Map<SummaryKind, { raw: string; clean: string }>();
  let oversized: SummaryKind | undefined;
  function segment(from: number, end: number, prefix: boolean) {
    const conversation = records.slice(from, end).flatMap(record => record.lines).join('\n\n');
    const update = !prefix && previous;
    const raw = '<conversation>\n' + conversation + '\n</conversation>\n\n' +
      (update ? '<previous-summary>\n' + previous + '\n</previous-summary>\n\n' : '');
    const selected = items.filter(item => {
      const index = sources.get(item)!;
      return index >= from && index < end || (item.role === 'summary' && from === start);
    });
    const old = selected.find(item => item.role === 'summary');
    const clean = '<conversation>\n' + data(selected.filter(item => !update || item.role !== 'summary')) + '\n</conversation>\n\n' +
      (update && old ? '<previous-summary>\n' + data([old]) + '\n</previous-summary>\n\n' : '');
    const kind = prefix ? 'prefix' : update ? 'update' : 'history';
    // Flue reserves at most 20k, with 50% for prefixes and 80% for history.
    const turn = summaryTurn(' '.repeat(instructionBytes.system), clean + ' '.repeat(instructionBytes[kind]),
      settings, prefix ? 10_000 : 16_000);
    const { room, tokens } = engineRoom(route, turn);
    if (room < 0 || tokens < 0) oversized ??= kind;
    pending.set(kind, { raw, clean });
  }
  if (split !== start) segment(start, split < 0 ? cut : split, false);
  if (split >= start) segment(split, cut, true);
  return {
    oversized,
    kind: pending.keys().next().value!,
    get nextKind() { return pending.keys().next().value; },
    get complete() { return !pending.size; },
    // An unrecognized request invalidates the rest of the prediction too.
    omit() { pending.clear(); },
    take(request: Message[], maxTokens: number) {
      const [system, user] = request;
      if (request.length !== 2 || system?.role !== 'system' || user?.role !== 'user') return;
      const systemPrompt = getCurrentSystemPrompt(request);
      if (sha256HexNode(systemPrompt) !== instructionDigests.system) return;
      const text = userText(user);
      for (const [key, { raw, clean }] of pending) {
        if (!text.startsWith(raw)) continue;
        const suffix = text.slice(raw.length);
        if (sha256HexNode(suffix) !== instructionDigests[key]) continue;
        pending.delete(key);
        return { kind: key, turn: summaryTurn(systemPrompt, clean + suffix, settings, maxTokens) };
      }
    },
  };
}
