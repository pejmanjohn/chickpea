import { TURN_READS_MAX_AGE_MS } from '../config/turn-read-batch.ts';
import type { TurnReadBundle } from './turn-plan-reads.ts';

/** Credential-bearing answers live only in this activation, apart from latency marks. */
export class RunnerReadBundles {
  private readonly held = new Map<string, { bundle: TurnReadBundle; checkingAt?: number }>();

  admit(id: string, bundle: TurnReadBundle, now: number): void {
    for (const [key, entry] of this.held) {
      if (now - entry.bundle.at > TURN_READS_MAX_AGE_MS) this.held.delete(key);
    }
    if (this.held.size < 4 && bundle.at <= now && now - bundle.at <= TURN_READS_MAX_AGE_MS) {
      this.held.set(id, { bundle });
    }
  }

  begin(id: string, now: number): boolean {
    const entry = this.held.get(id);
    if (!entry) return false;
    if (now - entry.bundle.at > TURN_READS_MAX_AGE_MS) {
      this.drop(id);
      return false;
    }
    entry.checkingAt = now;
    return true;
  }

  drop(id: string): void {
    this.held.delete(id);
  }

  take(id: string, now: number): TurnReadBundle | undefined {
    const entry = this.held.get(id);
    this.drop(id);
    // Include the begin round trip and any wait for an earlier Stop's abort.
    if (entry?.checkingAt !== undefined && now - entry.checkingAt <= 1_000 &&
        now - entry.bundle.at <= TURN_READS_MAX_AGE_MS) return entry.bundle;
  }
}
