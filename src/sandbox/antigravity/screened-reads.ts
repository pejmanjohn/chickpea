import { checkedRead, MAX_READS, readText, type ApprovedReadCatalog, type ExecuteRead } from './read-catalog.ts';

export type ReadCall = Readonly<{
  name: string;
  args: Readonly<Record<string, unknown>>;
  callId: string;
  remainingAfter: number;
  signal: AbortSignal;
}>;

export interface ScreenPolicy<Call extends ReadCall = ReadCall> {
  authorized(signal: AbortSignal): Promise<boolean>;
  /** Admit the actual request and any task before calling read once.
   * Return its original response, or decline without starting the read. */
  execute(call: Call & { read(onStarted?: () => void): Promise<string> }): Promise<string | undefined>;
  /** Project the original response. Review all earlier reads in this family too. */
  screen(call: Call & { raw: string }): ReturnType<ExecuteRead>;
}

/** One family's reads within a single turn. Preparing only validates and
 * freezes arguments. Keep admission open for one invocation and screen
 * only that invocation's response, even when it exceeds the wire limit. */
export function screenedReads<Extra extends object>(
  { authorized, execute, screen }: ScreenPolicy<ReadCall & Extra>,
  unavailable: () => never,
  tools: ApprovedReadCatalog['tools'],
  prepare: (name: string, args: Record<string, unknown>) => {
    args: ReadCall['args'];
    extra: Extra;
    run(call: ReadCall): Promise<unknown>;
  } | undefined,
): ApprovedReadCatalog {
  const calls = new Set<string>();
  let active = false, terminal = false;

  async function check(signal: AbortSignal) {
    if (signal.aborted || await authorized(signal) !== true || signal.aborted) unavailable();
  }

  async function admitted(call: ReadCall & Extra, run: () => Promise<unknown>) {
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
    tools,
    prepare(name, args, { callId, remainingAfter }) {
      if (terminal || active || calls.size >= MAX_READS || calls.has(callId) || !callId || callId.length > 256 ||
          !Number.isInteger(remainingAfter) || remainingAfter < 0 || remainingAfter >= MAX_READS ||
          !args || typeof args !== 'object' || Array.isArray(args)) return;
      const operation = prepare(name, args);
      if (!operation) return;
      const before = calls.size;
      return async lifetime => {
        if (terminal || active || before !== calls.size) return unavailable();
        const stop = new AbortController();
        const signal = AbortSignal.any([lifetime, stop.signal]);
        active = true;
        calls.add(callId);
        try {
          const call = { ...operation.extra, name, args: operation.args, callId, remainingAfter, signal };
          await check(signal);
          const raw = await admitted(call, () => operation.run(call));
          await check(signal);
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
        } finally { active = false; stop.abort(); }
      };
    },
  };
}
