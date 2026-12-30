import { indexManaged } from './managed-discovery.ts';
import {
  checkedRead, DISCOVER_MANAGED_READS, INVOKE_MANAGED_READ, MAX_READS, readText, type ApprovedReadCatalog, type ReviewReply,
} from './read-catalog.ts';

type Evidence = Readonly<{ name: string; callId: string; output: string }>;
interface ReadPolicy {
  groups: readonly ApprovedReadCatalog[];
  /** Opt in for the selected managed family in place of a direct mount. */
  discovery?: {
    catalog: ApprovedReadCatalog;
    toolkits: readonly string[];
    toolkitFor?(name: string): string | undefined;
    declarationsCurrent(names: readonly string[], signal: AbortSignal): Promise<boolean>;
  };
  /** Check current access to this turn and all its dependencies. */
  authorized(): Promise<boolean>;
  /** Approve the complete answer against all screened results, in call order. */
  review(input: { text: string; signal: AbortSignal; reads: readonly Evidence[] }): Promise<boolean>;
  /** Only this explicit decision can approve a turn with no reads. */
  reviewWithoutRead?: ReviewReply;
}

function unavailable(): never {
  throw new Error('Combined reads unavailable.');
}

/** Mount independent readers for one turn. Each catalog's latest review
 * must cover all its own reads. Only a later result from that same catalog
 * can replace it. A required continuation stays with its original catalog. */
export function combineReads({ groups, discovery, authorized, review, reviewWithoutRead }: ReadPolicy): ApprovedReadCatalog {
  const owners = new Map<string, ApprovedReadCatalog>();
  const tools = groups.flatMap(group => group.tools.map(tool => {
    if (!tool.name.trim() || owners.has(tool.name)) return unavailable();
    owners.set(tool.name, group);
    return structuredClone(tool);
  }));
  // An empty family contributes no tools, just like a direct mount. Refuse
  // an unusable schema rather than silently narrowing a nonempty selection.
  const index = discovery?.catalog.tools.length
    ? indexManaged(discovery.catalog.tools, discovery.toolkits, discovery.toolkitFor)
    : undefined;
  if (index && discovery) {
    if (discovery.catalog.contextOnly !== undefined || discovery.catalog.tools.some(tool => owners.has(tool.name)) ||
        index.tools.some(tool => owners.has(tool.name))) return unavailable();
    tools.push(...index.tools);
  }
  if (!tools.length || tools.length > 128) return unavailable();

  // Declaration lookups spend a slot but never count as answer evidence.
  const calls = new Set<string>();
  const reads: Evidence[] = [];
  const checks = new Map<ApprovedReadCatalog, ReviewReply>();
  let continuing: ApprovedReadCatalog | undefined;
  let state: 'ready' | 'reading' | 'reply' | 'closed' = 'ready';

  async function check(signal: AbortSignal) {
    signal.throwIfAborted();
    if (await authorized() !== true) unavailable();
    signal.throwIfAborted();
  }

  function reviewer(count: number): ReviewReply {
    return async (text, signal) => {
      if (state === 'closed' || state === 'reading' || continuing || count !== calls.size || !readText(text)) return false;
      state = 'closed';
      await check(signal);
      if (!reads.length) {
        if (await reviewWithoutRead?.(text, signal) !== true) return false;
      } else {
        for (const approve of checks.values()) {
          if (await approve(text, signal) !== true) return false;
          signal.throwIfAborted();
        }
        if (await review({ text, signal, reads: Object.freeze([...reads]) }) !== true) return false;
      }
      await check(signal);
      return true;
    };
  }

  return {
    tools,
    ...(reviewWithoutRead && { reviewWithoutRead: reviewer(0) }),
    prepare(name, args, call) {
      const { callId, remainingAfter } = call;
      const count = calls.size;
      if (state !== 'ready' || count >= MAX_READS || remainingAfter !== MAX_READS - count - 1 || calls.has(callId)) return;
      const search = index && name === DISCOVER_MANAGED_READS;
      const canReply = reads.length > 0 || !!reviewWithoutRead;
      if (search && (continuing || !remainingAfter && !canReply)) return;
      const page = search ? index.lookup(args) : undefined;
      const actual = name === INVOKE_MANAGED_READ && index ? index.resolve(args) : undefined;
      const group = actual ? discovery?.catalog : owners.get(name);
      if (continuing && continuing !== group) return;
      const canonical = actual?.name ?? name;
      const execute = group?.prepare(canonical, actual?.args ?? args, call);
      if (!page && !execute) return;
      return async signal => {
        if (state !== 'ready' || calls.size !== count) return unavailable();
        state = 'reading';
        calls.add(callId);
        try {
          await check(signal);
          if (page && discovery) {
            // A page may contain resource handles. Check the original choices
            // before exposing them. Preserve every existing answer decision.
            if (await discovery.declarationsCurrent(page.names, signal) !== true) return unavailable();
            await check(signal);
            page.publish();
            state = remainingAfter ? 'ready' : 'reply';
            return canReply
              ? { output: page.output, reviewReply: reviewer(calls.size), ...(!remainingAfter && { replyOnly: true }) }
              : { output: page.output, more: true };
          }
          if (!group || !execute) return unavailable();
          const result = checkedRead(await execute(signal), remainingAfter);
          if (!result) return unavailable();
          await check(signal);
          const { output, next, approval } = result;
          reads.push(Object.freeze({ name: canonical, callId, output }));
          if (next === 'read') {
            continuing = group;
            state = 'ready';
            return { output, more: true };
          }
          continuing = undefined;
          checks.set(group, typeof approval === 'string' ? text => text === approval : approval);
          state = next === 'reply' ? 'reply' : 'ready';
          return { output, reviewReply: reviewer(calls.size), ...(next === 'reply' && { replyOnly: true }) };
        } catch {
          state = 'closed';
          return unavailable();
        }
      };
    },
  };
}
