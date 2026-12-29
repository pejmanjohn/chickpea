import * as v from 'valibot';
import type { ApprovedReadCatalog, ExecuteRead } from '../sandbox/antigravity/read-catalog.ts';
import { sha256HexNode } from '../security/digest.ts';
import type { SlackCanvasService } from './canvases/service.ts';
import { createSlackCanvasReadTool } from './canvases/tools.ts';
import { canvasChannelTarget, parseSlackCanvasUrl } from './canvases/urls.ts';
import { fitCanvasPage } from './whole-turn-canvas-page.ts';

export interface CanvasReader {
  workspaceId: string;
  service(signal: AbortSignal): Promise<SlackCanvasService>;
}

type Continuation = {
  canvasId: string; channelId: string; current: boolean; offset: number; document: string;
};
type Approve = (read: (signal: AbortSignal) => Promise<string>) => ExecuteRead;

export const CANVAS_INCOMPLETE_REPLY = 'I couldn’t finish reading the canvas.';

function unavailable(): never {
  throw new Error('Unavailable Slack canvas read.');
}

/** One catalog per turn. The ordinary service reauthorizes and fetches
 * the document once per explicit page. Keep no copy between requests. */
export function wholeTurnCanvas(reader: CanvasReader, limit: number) {
  let observed: string | undefined;
  const tool = createSlackCanvasReadTool(signal => {
    if (!signal) return unavailable();
    signal.throwIfAborted();
    return reader.service(signal);
  }, (id, content) => {
    if (content.isWellFormed()) observed = sha256HexNode(id + '\n' + content);
  });
  let next: Continuation | undefined;
  let busy = false;

  function prepare(
    args: Record<string, unknown>, { callId, remainingAfter }: Parameters<ApprovedReadCatalog['prepare']>[2],
    approve: Approve,
  ): ExecuteRead | undefined {
    const parsed = v.safeParse(tool.input, args);
    if (!parsed.success || busy) return;
    const { output: data } = parsed;
    const { canvasUrl, channel, offset = 0 } = data;
    const previous = next;
    if (offset !== (previous?.offset ?? 0) || canvasUrl !== undefined && channel !== undefined) return;
    try {
      if (canvasUrl !== undefined) {
        const id = parseSlackCanvasUrl(canvasUrl, reader.workspaceId);
        if (previous && id !== previous.canvasId) return;
      } else if (channel !== undefined) {
        const id = canvasChannelTarget(channel);
        if (id.startsWith('D') || previous && id !== previous.channelId) return;
      } else if (previous && !previous.current) return;
    } catch { return; }

    let used = false;
    return async signal => {
      if (busy || used || next !== previous) return unavailable();
      busy = used = true;
      try {
        observed = undefined;
        let continuation: Continuation | undefined;
        let complete = false, incomplete = false;
        const execute = approve(async abort => {
          const raw = await tool.run({ data, signal: abort, toolCallId: callId, log: { info() {}, warn() {}, error() {} } });
          abort.throwIfAborted();
          if (typeof raw !== 'string') return unavailable();
          const page = JSON.parse(raw);
          // A refusal stays a refusal for the fee policy on every page.
          // Only omit optional detail when it exceeds the transport limit.
          if (page.status === 'not_read') {
            return raw.length <= limit ? raw : JSON.stringify({
              status: 'not_read', code: 'not_available', message: CANVAS_INCOMPLETE_REPLY,
            });
          }
          // A successful fetch did work even when no consistent, complete
          // result can be delivered. Never pass the mixed pages to the host.
          function interrupted() {
            incomplete = true;
            return JSON.stringify({ status: 'result_unavailable', message: CANVAS_INCOMPLETE_REPLY });
          }
          if (page.status !== 'read' || !observed || previous && previous.document !== observed) return interrupted();
          const fitted = fitCanvasPage(raw, offset, limit);
          if (fitted.nextOffset !== undefined) {
            if (page.totalCharacters - fitted.nextOffset > remainingAfter * limit) return interrupted();
            continuation = {
              canvasId: page.canvas.id, channelId: page.conversation.id, current: page.conversation.current,
              offset: fitted.nextOffset, document: observed,
            };
          } else complete = true;
          return fitted.output;
        });
        const result = await execute(signal);
        signal.throwIfAborted();
        if (continuation) {
          if (result.more !== true) return unavailable();
        } else if (incomplete || previous && !complete) {
          // The policy must expressly approve this explanation. A generic
          // answer reviewer cannot turn earlier fragments into an answer.
          if (result.expectedReply !== CANVAS_INCOMPLETE_REPLY) return unavailable();
        }
        next = continuation;
        return result;
      } finally { observed = undefined; busy = false; }
    };
  }

  return { tool, prepare, continuing: () => busy || !!next };
}
