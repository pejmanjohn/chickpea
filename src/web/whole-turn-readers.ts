import { toJsonSchema } from '@valibot/to-json-schema';
import * as v from 'valibot';
import {
  checkedRead, MAX_READS, readText, type ApprovedReadCatalog, type ExecuteRead,
} from '../sandbox/antigravity/read-catalog.ts';
import type { WebPageResult } from './page.ts';
import { createWebTools, type WebToolsInput } from './tools.ts';

type WebCall = Readonly<{
  name: string;
  args: Readonly<Record<string, unknown>>;
  callId: string;
  remainingAfter: number;
  signal: AbortSignal;
}>;

export interface WebReadPolicy {
  input: Omit<WebToolsInput, 'readPage'> & {
    /** Supply the host's ordinary guarded reader. Never select a default transport. */
    readPage(url: URL, signal: AbortSignal): Promise<WebPageResult>;
  };
  authorized(signal: AbortSignal): Promise<boolean>;
  /** Check the actual request and admit any task before calling read once.
   * Return its original response, or decline without starting the read. */
  execute(call: WebCall & { read(onStarted?: () => void): Promise<string> }): Promise<string | undefined>;
  /** Project the original response for the runner. Review all earlier web reads too. */
  screen(call: WebCall & { raw: string }): ReturnType<ExecuteRead>;
}

function unavailable(): never {
  throw new Error('Web read unavailable.');
}

/** Bind a host's web policy to the ordinary tools for one turn. Preserve
 * the WebTurn across operations so sourcing and limits follow the original
 * job even when other catalogs use some of the shared read allowance. */
export function wholeTurnWebReaders({ input, authorized, execute, screen }: WebReadPolicy): ApprovedReadCatalog {
  const { readPage, searchProvider, turn, request, agentSpaces } = input;
  if (typeof readPage !== 'function' || searchProvider !== undefined && typeof searchProvider !== 'function') unavailable();
  const calls = new Set<string>();
  let active: AbortSignal | undefined;
  let terminal = false;

  async function check(signal: AbortSignal) {
    if (signal.aborted || await authorized(signal) !== true || signal.aborted) unavailable();
  }

  const tools = createWebTools({
    turn,
    request: { typed: request.typed.map(url => new URL(url.href)), tokens: [...request.tokens] },
    agentSpaces: agentSpaces.map(({ host, pathPrefixes }) => ({ host, pathPrefixes: [...pathPrefixes] })),
    async readPage(url) {
      const signal = active;
      if (!signal) return unavailable();
      const page = await readPage(url, signal);
      signal.throwIfAborted();
      return page;
    },
    ...(searchProvider && {
      async searchProvider(turnKey: string, callId: string) {
        const signal = active;
        if (!signal) return unavailable();
        const provider = await searchProvider(turnKey, callId);
        await check(signal);
        if (!provider) return;
        return {
          async reserve() {
            const decision = await provider.reserve();
            await check(signal);
            return decision;
          },
          async search(query: string, timeout: AbortSignal) {
            signal.throwIfAborted();
            const hits = await provider.search(query, AbortSignal.any([signal, timeout]));
            signal.throwIfAborted();
            return hits;
          },
        };
      },
    }),
  });

  async function admitted(call: WebCall, run: () => Promise<unknown>) {
    let available = true, open = true;
    let observed: string | undefined;
    try {
      const result = await execute({
        ...call,
        async read(onStarted) {
          if (!open || !available) return unavailable();
          available = false;
          await check(call.signal);
          if (!open) return unavailable();
          onStarted?.();
          call.signal.throwIfAborted();
          const raw = await run();
          if (!open || typeof raw !== 'string') return unavailable();
          await check(call.signal);
          if (!open) return unavailable();
          observed = raw;
          return raw;
        },
      });
      if (observed === undefined || observed !== result) return unavailable();
      return observed;
    } finally { open = false; }
  }

  return {
    tools: tools.map(({ name, description, input }) => {
      if (!input) return unavailable();
      const { $schema: _, ...inputSchema } = toJsonSchema(input, { errorMode: 'ignore' });
      return { name, description, inputSchema };
    }),
    prepare(name, args, { callId, remainingAfter }) {
      if (terminal || active || calls.size >= MAX_READS || calls.has(callId) || !callId || callId.length > 256 ||
          !Number.isInteger(remainingAfter) || remainingAfter < 0 || remainingAfter >= MAX_READS) return;
      const tool = tools.find(item => item.name === name);
      if (!tool?.input) return;
      const parsed = v.safeParse(tool.input, args);
      if (!parsed.success) return;
      // Both strict schemas contain a single string. Freeze that same
      // parsed value for the host decision and the ordinary tool.
      const data = Object.freeze(parsed.output);
      const before = calls.size;
      return async lifetime => {
        if (terminal || active || before !== calls.size) return unavailable();
        // Losing admission while a read is still outstanding must also
        // stop a pending provider lookup before it can reserve or search.
        const stop = new AbortController();
        const signal = AbortSignal.any([lifetime, stop.signal]);
        active = signal;
        calls.add(callId);
        try {
          const call = { name, args: data, callId, remainingAfter, signal };
          await check(signal);
          const raw = await admitted(call, async () => tool.run({
            data, signal, toolCallId: callId, log: { info() {}, warn() {}, error() {} },
          }));
          await check(signal);
          // A complete page can be larger than the bridge limit. Screen
          // the full result first, then bound the projection.
          const result = checkedRead(await screen({ ...call, raw }), Math.min(remainingAfter, MAX_READS - calls.size));
          if (!result) return unavailable();
          await check(signal);
          const { output, next, approval } = result;
          if (next === 'read') return { output, more: true };
          terminal = next === 'reply';
          const count = calls.size;
          let reviewed = false;
          return {
            output, ...(terminal && { replyOnly: true }),
            async reviewReply(text, signal) {
              if (reviewed || active || count !== calls.size || !readText(text)) return false;
              reviewed = terminal = true;
              await check(signal);
              if (typeof approval === 'string' ? text !== approval : await approval(text, signal) !== true) return false;
              await check(signal);
              return true;
            },
          };
        } catch {
          terminal = true;
          return unavailable();
        } finally { active = undefined; stop.abort(); }
      };
    },
  };
}
