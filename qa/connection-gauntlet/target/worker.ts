/**
 * The gauntlet target as a Worker. Every request goes to one Durable Object,
 * which runs the same Hono app as the in-process runner, so a legacy SSE
 * stream and the POSTs for it share memory, and the drift version and the
 * revoked key survive between requests. Deploy steps are in ../README.md.
 */
import { createGauntletTarget, type GauntletTarget, type TargetState } from './app.ts';

interface DurableObjectStorageLike {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
}
interface DurableObjectStateLike {
  storage: DurableObjectStorageLike;
}
interface DurableObjectNamespaceLike {
  getByName(name: string): { fetch(request: Request): Promise<Response> };
}
interface Env {
  GAUNTLET: DurableObjectNamespaceLike;
}

export class GauntletHost {
  private readonly target: GauntletTarget;

  constructor(state: DurableObjectStateLike) {
    const stored: TargetState = {
      driftVersion: async () => (await state.storage.get<1 | 2>('drift-version')) ?? 1,
      setDriftVersion: (version) => state.storage.put('drift-version', version),
      keyRevoked: async () => (await state.storage.get<boolean>('key-revoked')) ?? false,
      setKeyRevoked: (revoked) => state.storage.put('key-revoked', revoked),
    };
    this.target = createGauntletTarget(stored);
  }

  fetch(request: Request): Response | Promise<Response> {
    return this.target.app.fetch(request);
  }
}

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return env.GAUNTLET.getByName('gauntlet').fetch(request);
  },
};
