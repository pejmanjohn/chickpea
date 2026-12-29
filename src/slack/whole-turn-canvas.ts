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

type Continuation = { target: string; offset: number; document: string };
type Approve = (read: (signal: AbortSignal) => Promise<string>) => ExecuteRead;

function unavailable(): never {
  throw new Error('Unavailable Slack canvas read.');
}

/** One catalog per turn. The ordinary service reauthorizes and fetches
 * the document once per explicit page. Only a comparison value survives. */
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
    if (canvasUrl !== undefined && channel !== undefined) return;
    let target: string;
    try {
      target = canvasUrl !== undefined ? parseSlackCanvasUrl(canvasUrl, reader.workspaceId)
        : channel !== undefined ? canvasChannelTarget(channel) : 'current';
    } catch { return; }
    if (target.startsWith('D')) return;
    const previous = next;
    if (previous ? previous.target !== target || previous.offset !== offset : offset !== 0) return;

    let used = false;
    return async signal => {
      if (busy || used || next !== previous) return unavailable();
      busy = used = true;
      try {
        observed = undefined;
        let page: { nextOffset?: number } | undefined;
        const execute = approve(async abort => {
          const raw = await tool.run({ data, signal: abort, toolCallId: callId, log: { info() {}, warn() {}, error() {} } });
          abort.throwIfAborted();
          if (typeof raw !== 'string') return unavailable();
          // A normal first-page refusal still belongs to the fee and
          // screening policy. A lost continuation must end the partial read.
          if (JSON.parse(raw).status === 'not_read' && !previous) return raw;
          if (!observed || previous && previous.document !== observed) return unavailable();
          const fitted = fitCanvasPage(raw, offset, limit);
          page = fitted;
          return fitted.output;
        });
        const result = await execute(signal);
        signal.throwIfAborted();
        if (previous && !page) return unavailable();
        if (page?.nextOffset !== undefined) {
          if (!remainingAfter || !observed || result.more !== true) return unavailable();
          next = { target, offset: page.nextOffset, document: observed };
        } else {
          next = undefined;
        }
        return result;
      } finally { observed = undefined; busy = false; }
    };
  }

  return { tool, prepare, continuing: () => busy || !!next };
}
