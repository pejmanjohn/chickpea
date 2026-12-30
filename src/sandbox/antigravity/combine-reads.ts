import { checkedRead, MAX_READS, readText, type ApprovedReadCatalog, type ReviewReply } from './read-catalog.ts';

type Evidence = Readonly<{ name: string; callId: string; output: string }>;
interface ReadPolicy {
  groups: readonly ApprovedReadCatalog[];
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
export function combineReads({ groups, authorized, review, reviewWithoutRead }: ReadPolicy): ApprovedReadCatalog {
  const owners = new Map<string, ApprovedReadCatalog>();
  const tools = groups.flatMap(group => group.tools.map(tool => {
    if (!tool.name.trim() || owners.has(tool.name)) return unavailable();
    owners.set(tool.name, group);
    return structuredClone(tool);
  }));
  if (!tools.length || tools.length > 128) return unavailable();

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
      if (state === 'closed' || state === 'reading' || continuing || count !== reads.length || !readText(text)) return false;
      state = 'closed';
      await check(signal);
      if (!count) {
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
      const group = owners.get(name);
      const { callId, remainingAfter } = call;
      const count = reads.length;
      if (state !== 'ready' || !group || continuing && continuing !== group ||
          count >= MAX_READS || remainingAfter !== MAX_READS - count - 1 || reads.some(read => read.callId === callId)) return;
      const execute = group.prepare(name, args, call);
      if (!execute) return;
      return async signal => {
        if (state !== 'ready' || reads.length !== count) return unavailable();
        state = 'reading';
        try {
          await check(signal);
          const result = checkedRead(await execute(signal), remainingAfter);
          if (!result) return unavailable();
          await check(signal);
          const { output, next, approval } = result;
          reads.push(Object.freeze({ name, callId, output }));
          if (next === 'read') {
            continuing = group;
            state = 'ready';
            return { output, more: true };
          }
          continuing = undefined;
          checks.set(group, typeof approval === 'string' ? text => text === approval : approval);
          state = next === 'reply' ? 'reply' : 'ready';
          return { output, reviewReply: reviewer(reads.length), ...(next === 'reply' && { replyOnly: true }) };
        } catch {
          state = 'closed';
          return unavailable();
        }
      };
    },
  };
}
