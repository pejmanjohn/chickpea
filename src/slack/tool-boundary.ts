import { AsyncLocalStorage } from 'node:async_hooks';

interface NativeFollowUp {
  ids: string[];
  headId: string;
  text: string;
  received(): Promise<void>;
}

export function takeNativeFollowUp(headId: string, active: () => boolean) {
  const boundary = toolBoundaries.getStore();
  if (!boundary || boundary.workEnded) return;
  // The offer belongs to this launch. A replacement link has to offer steering again.
  boundary.canSteer = id => id === headId && active();
  if (!boundary.pending) return;
  const pending = boundary.pending;
  // A refused or lost input stays unconfirmed for its own queued turn.
  boundary.pending = 'sent';
  return pending !== 'sent' && pending.headId === headId ? pending : undefined;
}

interface ToolBoundary {
  steering?: import('../observability/native-steering.ts').NativeSteering;
  pending?: NativeFollowUp | 'sent';
  canSteer?: (headId: string) => boolean;
  /** Model tool calls running now: Pi runs a batch's calls in parallel. */
  running: number;
  /** A successful stream_answer or posted question: the response does no more work (endsResponseWork). */
  workEnded: boolean;
  /**
   * The text of the model steps since the response's last tool step: what the
   * host release would show (observeSlackAnswerStep). A resumed response that
   * continues interrupted partials starts from their text.
   */
  answerText: string;
  /** The latest render's check (useSlackFollowUpFold). */
  pull?: () => Promise<void>;
  /** The check in progress, so two never claim the same cycle. */
  pulling: Promise<void>;
  /**
   * When the latest check started (`performance.now()`), for
   * TOOL_BOUNDARY_PULL_INTERVAL_MS. In memory: a monotonic time means
   * nothing in another process, and a restarted response that checks at its
   * first boundary again costs one call.
   */
  pulledAt?: number;
}

export const toolBoundaries = new AsyncLocalStorage<ToolBoundary>();
