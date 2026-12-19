import type { ConfigStore } from './store.ts';

type Store = Pick<ConfigStore, 'suspendAgentFunding'>;

/** The editor comes from the session, never the change. Recheck even on
 * failure: an external write can commit before its caller sees an error.
 * Do not cache a miss. The creator can confirm while a write is in flight. */
export async function withAgentEdit<T>(
  store: Store, membershipId: string, agentIds: readonly (string | undefined)[], write: () => Promise<T>,
): Promise<T> {
  const targets = new Set(agentIds);
  const suspend = async () => {
    for (const id of targets) if (id) await store.suspendAgentFunding(id, membershipId);
  };
  await suspend();
  try {
    return await write();
  } finally {
    await suspend();
  }
}

/** OAuth and setup learn the authenticated target inside the handler. */
export function callbackEdits<K extends object>() {
  const pending = new WeakMap<K, () => Promise<void>>();
  return {
    async begin(key: K, store: Store, id: string, membershipId: string) {
      const suspend = () => store.suspendAgentFunding(id, membershipId);
      await suspend();
      pending.set(key, suspend);
    },
    async run(key: K, next: () => Promise<void>) {
      try {
        await next();
      } finally {
        await pending.get(key)?.();
        pending.delete(key);
      }
    },
  };
}
