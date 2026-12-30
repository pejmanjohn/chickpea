import type { ToolDefinition } from '@flue/runtime';
import { toJsonSchema } from '@valibot/to-json-schema';
import * as v from 'valibot';
import type { ApprovedReadCatalog } from '../sandbox/antigravity/read-bridge.ts';
import { resolveSlackReadTarget, SLACK_MESSAGE_TS } from './reading/links.ts';
import type { SlackReadingService } from './reading/service.ts';
import { createSlackReadingTools, slackThreadReadDefinition } from './reading/tools.ts';
import { SLACK_USER_ID } from './ui/text.ts';
import { isWebConversationId } from './web-conversation-id.ts';
import { wholeTurnCanvas, type CanvasReader } from './whole-turn-canvas.ts';

// The ACP read bridge counts UTF-16 code units in each tool result.
const MAX_READ_CHARS = 16_384;

type PreparedRead = NonNullable<ReturnType<ApprovedReadCatalog['prepare']>>;
// Keep the union in the parsed data so Flue sees one context for the selected tool.
type ReaderData = v.InferOutput<ReturnType<typeof createSlackReadingTools>[number]['input']>;
type ReaderSchema = v.GenericSchema<Record<string, unknown>, ReaderData>;

type WebChatThread = { channelId: string; rootTs: string };

interface ReaderHost extends Pick<ApprovedReadCatalog, 'reviewWithoutRead'> {
  service(): Promise<SlackReadingService>;
  canvas?: CanvasReader;
  webChatThread?: WebChatThread;
  /** Apply the ordinary host policy and fees to the original tool name.
   * Only the host's screened output goes back to the harness. */
  execute(operation: {
    name: string;
    callId: string;
    remainingAfter: number;
    signal: AbortSignal;
    read(onStarted?: () => void): Promise<string>;
  }): ReturnType<PreparedRead>;
}

function approvedRead(
  host: ReaderHost, name: string, call: Parameters<ApprovedReadCatalog['prepare']>[2],
  run: (signal: AbortSignal) => Promise<string>,
): PreparedRead {
  return async signal => {
    signal.throwIfAborted();
    let available = true;
    try {
      return await host.execute({
        name, callId: call.callId, remainingAfter: call.remainingAfter, signal,
        async read(onStarted) {
          signal.throwIfAborted();
          if (!available) throw new Error('Unavailable Slack read.');
          available = false;
          onStarted?.();
          return run(signal);
        },
      });
    } finally {
      available = false;
    }
  };
}

function declaration({ name, description, input }: { name: string; description: string; input: v.GenericSchema }) {
  const { $schema: _, ...inputSchema } = toJsonSchema(input, { errorMode: 'ignore' });
  return { name, description, inputSchema };
}

/** Compare a saved launch without mounting any readers. */
export function wholeTurnThreadDeclaration() {
  return declaration(slackThreadReadDefinition());
}

function checkWebThread(output: string, thread: WebChatThread) {
  const page = JSON.parse(output);
  // Preserve ordinary refusals and partial pages for host screening.
  // Neither establishes a successful read for recovery.
  if (page?.status === 'not_read' && !('conversation' in page) && !('messages' in page) && !('threadTs' in page)) return;
  if ((page?.status !== 'ok' && page?.status !== 'partial') || page.threadTs !== thread.rootTs ||
      page.conversation?.id !== thread.channelId || page.conversation.current !== true ||
      page.conversation.kind !== 'dm') throw new Error('Unavailable Web Chat thread.');
}

/** Bind one catalog to one turn. Share the Slack service's request limits
 * across reads, without opening it until the host authorizes a call. */
export function wholeTurnReaders(host: ReaderHost): ApprovedReadCatalog {
  const thread = host.webChatThread === undefined ? undefined : { ...host.webChatThread };
  if (thread && (!isWebConversationId(thread.channelId) || typeof thread.rootTs !== 'string' ||
      !SLACK_MESSAGE_TS.test(thread.rootTs) || host.canvas || host.reviewWithoutRead !== undefined)) {
    throw new Error('Unavailable Web Chat thread.');
  }
  let service: Promise<SlackReadingService> | undefined;
  const mounted: readonly ToolDefinition<ReaderSchema, undefined, false, false>[] =
    createSlackReadingTools(() => service ??= host.service().catch(error => {
      // The request failed. A later call may open its own service.
      service = undefined;
      throw error;
    }), MAX_READ_CHARS);
  const canvas = host.canvas && wholeTurnCanvas(host.canvas, MAX_READ_CHARS);
  const tools = canvas ? [...mounted, canvas.tool] : mounted;
  return {
    ...(host.reviewWithoutRead === undefined ? {} : { reviewWithoutRead: host.reviewWithoutRead }),
    tools: thread ? [wholeTurnThreadDeclaration()] : tools.map(declaration),
    prepare(name, args, call) {
      if (thread) {
        // A follow-up may omit the coordinates. Never let a reply's
        // timestamp select a single message in place of the thread.
        if (name !== 'read_slack_thread' || !args || typeof args !== 'object' || Array.isArray(args) ||
            'link' in args || ('channel' in args && args.channel !== thread.channelId) ||
            ('ts' in args && args.ts !== thread.rootTs)) return;
        args = { ...args, channel: thread.channelId, ts: thread.rootTs };
      }
      if (canvas?.tool.name === name) return canvas.prepare(args, call, run => approvedRead(host, name, call, run));
      if (canvas?.continuing()) return;
      const tool = mounted.find(reader => reader.name === name);
      if (!tool) return;
      const parsed = v.safeParse(tool.input, args);
      if (!parsed.success) return;
      const data = parsed.output;
      // The schemas allow either a link or explicit coordinates. Check
      // their combination before asking the host to admit a task.
      if ('user' in data) {
        const user = /^<@([^|>]+)(?:\|[^>]*)?>$/.exec(data.user)?.[1] ?? data.user;
        if (!SLACK_USER_ID.test(user)) return;
      } else {
        try {
          // Check syntax only. A web chat ID can name the current chat.
          // The mounted tool checks it against the service's real channel.
          const target = resolveSlackReadTarget(data, data.channel);
          if (name === 'read_slack_thread' && !target.ts) return;
        } catch { return; }
      }
      return approvedRead(host, name, call, async signal => {
        const output = await tool.run({ data, signal, toolCallId: call.callId, log: { info() {}, warn() {}, error() {} } });
        if (typeof output !== 'string') throw new Error('Unavailable Slack read.');
        if (thread) checkWebThread(output, thread);
        return output;
      });
    },
  };
}
