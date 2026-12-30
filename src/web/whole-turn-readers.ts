import { toJsonSchema } from '@valibot/to-json-schema';
import * as v from 'valibot';
import type { ApprovedReadCatalog } from '../sandbox/antigravity/read-catalog.ts';
import { screenedReads, type ScreenPolicy } from '../sandbox/antigravity/screened-reads.ts';
import type { WebPageResult } from './page.ts';
import { createWebTools, type WebToolsInput } from './tools.ts';

export interface WebReadPolicy extends ScreenPolicy {
  input: Omit<WebToolsInput, 'readPage'> & {
    /** Supply the host's ordinary guarded reader. Never select a default transport. */
    readPage(url: URL, signal: AbortSignal): Promise<WebPageResult>;
  };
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
  let active: AbortSignal | undefined;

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

  const declarations = tools.map(({ name, description, input }) => {
    if (!input) return unavailable();
    const { $schema: _, ...inputSchema } = toJsonSchema(input, { errorMode: 'ignore' });
    return { name, description, inputSchema };
  });
  return screenedReads({ authorized, execute, screen }, unavailable, declarations, (name, args) => {
    const tool = tools.find(item => item.name === name);
    if (!tool?.input) return;
    const parsed = v.safeParse(tool.input, args);
    if (!parsed.success) return;
    // Both strict schemas contain a single string.
    const data = Object.freeze(parsed.output);
    return {
      args: data, extra: {},
      async run({ signal, callId }) {
        active = signal;
        try {
          return await tool.run({ data, signal, toolCallId: callId, log: { info() {}, warn() {}, error() {} } });
        } finally { active = undefined; }
      },
    };
  });
}
