import type { BoardStore } from './types.ts';

type BoardMethod = Exclude<keyof BoardStore, 'close'>;

/** A store whose methods answer now or later: the synchronous logic, or the Node store. */
export type BoardSource = {
  [K in BoardMethod]: (...args: Parameters<BoardStore[K]>) => ReturnType<BoardStore[K]> | Awaited<ReturnType<BoardStore[K]>>;
} & { close?(): void };

/**
 * The board port, loading the store on its first call. The board's SQL stays
 * out of what a Worker loads at startup; its tables install with the rest.
 * `afterWrite` runs after each task write that went through, so the drain
 * that posts its Slack card wakes: Node's relay, or the state Durable
 * Object's alarm for a write through its own ports.
 */
export function lazyBoardStore(
  load: () => Promise<BoardSource>,
  afterWrite?: () => void | Promise<void>,
): BoardStore & { close(): void } {
  let loading: Promise<BoardSource> | undefined;
  let loaded: BoardSource | undefined;
  let closed = false;
  const store = () => loading ??= load().then(
    (source) => {
      if (closed) source.close?.();
      loaded = source;
      return source;
    },
    (error: unknown) => {
      loading = undefined;
      throw error;
    },
  );
  const written = async <T>(write: Promise<T>): Promise<T> => {
    const result = await write;
    await afterWrite?.();
    return result;
  };
  return {
    getTask: async (...args) => (await store()).getTask(...args),
    listTasks: async (...args) => (await store()).listTasks(...args),
    listMessages: async (...args) => (await store()).listMessages(...args),
    listEvents: async (...args) => (await store()).listEvents(...args),
    nextOutboxDueAt: async () => (await store()).nextOutboxDueAt(),
    listDueOutbox: async (...args) => (await store()).listDueOutbox(...args),
    recordOutboxDelivery: async (...args) => (await store()).recordOutboxDelivery(...args),
    recordOutboxRetry: async (...args) => (await store()).recordOutboxRetry(...args),
    createTask: (...args) => written(store().then((source) => source.createTask(...args))),
    claimTask: (...args) => written(store().then((source) => source.claimTask(...args))),
    claimNextTask: (...args) => written(store().then((source) => source.claimNextTask(...args))),
    updateTask: (...args) => written(store().then((source) => source.updateTask(...args))),
    askTask: (...args) => written(store().then((source) => source.askTask(...args))),
    answerTask: (...args) => written(store().then((source) => source.answerTask(...args))),
    completeTask: (...args) => written(store().then((source) => source.completeTask(...args))),
    failAskPost: (...args) => written(store().then((source) => source.failAskPost(...args))),
    cancelPendingOutbox: async (...args) => (await store()).cancelPendingOutbox(...args),
    purgeExpiredBodies: async (...args) => (await store()).purgeExpiredBodies(...args),
    close: () => {
      closed = true;
      loaded?.close?.();
    },
  };
}
