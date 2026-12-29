import { isRecord } from '../security/content-validation.ts';
import { CANVAS_ID } from './canvases/types.ts';
import { SLACK_READ_NOTICE } from './reading/service.ts';
import { SLACK_CHANNEL_ID } from './ui/text.ts';

function optionalText(value: unknown): boolean {
  return value === undefined || (typeof value === 'string' && value.isWellFormed());
}

function unavailable(): never {
  throw new Error('Unavailable Slack canvas page.');
}

/** Fit one successful ordinary read to the harness's serialized UTF-16 limit.
 * Never drop the notice or metadata, or advance past Markdown we didn't send. */
export function fitCanvasPage(raw: string, offset: number, limit: number): { output: string; nextOffset?: number } {
  let page: unknown;
  try { page = JSON.parse(raw); } catch { return unavailable(); }
  if (!isRecord(page) || page.status !== 'read' || page.notice !== SLACK_READ_NOTICE ||
      !Number.isSafeInteger(limit) || limit <= 0 || !Number.isSafeInteger(offset) || offset < 0 ||
      page.offset !== offset || typeof page.totalCharacters !== 'number' || !Number.isSafeInteger(page.totalCharacters) ||
      typeof page.content !== 'string' || !page.content.isWellFormed()) return unavailable();

  const { canvas, conversation, content, totalCharacters } = page;
  if (!isRecord(canvas) || typeof canvas.id !== 'string' || !CANVAS_ID.test(canvas.id) ||
      !optionalText(canvas.title) || !optionalText(canvas.link) ||
      !isRecord(conversation) || typeof conversation.id !== 'string' || !SLACK_CHANNEL_ID.test(conversation.id) ||
      conversation.id.startsWith('D') || (conversation.kind !== 'channel' && conversation.kind !== 'private_channel') ||
      typeof conversation.current !== 'boolean' || !optionalText(conversation.name)) return unavailable();

  const end = offset + content.length;
  if (end > totalCharacters || (!content.length && totalCharacters !== 0) ||
      page.nextOffset !== (end < totalCharacters ? end : undefined)) return unavailable();
  if (raw.length <= limit) return end < totalCharacters ? { output: raw, nextOffset: end } : { output: raw };

  // Search whole code points. JSON escapes and the continuation's digits
  // count toward the budget, but only source UTF-16 units count toward offset.
  const characters = Array.from(content);
  let low = 1, high = characters.length - 1;
  let best: { output: string; nextOffset: number } | undefined;
  while (low <= high) {
    const size = Math.floor((low + high) / 2);
    const prefix = characters.slice(0, size).join('');
    const nextOffset = offset + prefix.length;
    const output = JSON.stringify({ ...page, content: prefix, nextOffset });
    if (output.length <= limit) {
      best = { output, nextOffset };
      low = size + 1;
    } else {
      high = size - 1;
    }
  }
  return best ?? unavailable();
}
