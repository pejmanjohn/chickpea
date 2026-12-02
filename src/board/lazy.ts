import type { BoardStore } from './types.ts';

type BoardMethod = Exclude<keyof BoardStore, 'close'>;

/** A store whose methods answer now or later: the synchronous logic, or the Node store. */
export type BoardSource = {
  [K in BoardMethod]: (...args: Parameters<BoardStore[K]>) => ReturnType<BoardStore[K]> | Awaited<ReturnType<BoardStore[K]>>;
} & { close?(): void };

/**
 * The board port, loading the store on its first call. The board's SQL stays
 * out of what a Worker loads at startup; its tables install with the rest.
 */
export function lazyBoardStore(load: () => Promise<BoardSource>): BoardStore & { close(): void } {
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
  return {
    getTask: async (...args) => (await store()).getTask(...args),
    listTasks: async (...args) => (await store()).listTasks(...args),
    listMessages: async (...args) => (await store()).listMessages(...args),
    listEvents: async (...args) => (await store()).listEvents(...args),
    nextOutboxDueAt: async () => (await store()).nextOutboxDueAt(),
    createTask: async (...args) => (await store()).createTask(...args),
    claimTask: async (...args) => (await store()).claimTask(...args),
    claimNextTask: async (...args) => (await store()).claimNextTask(...args),
    updateTask: async (...args) => (await store()).updateTask(...args),
    askTask: async (...args) => (await store()).askTask(...args),
    answerTask: async (...args) => (await store()).answerTask(...args),
    completeTask: async (...args) => (await store()).completeTask(...args),
    failAskPost: async (...args) => (await store()).failAskPost(...args),
    cancelPendingOutbox: async (...args) => (await store()).cancelPendingOutbox(...args),
    purgeExpiredBodies: async (...args) => (await store()).purgeExpiredBodies(...args),
    close: () => {
      closed = true;
      loaded?.close?.();
    },
  };
}
