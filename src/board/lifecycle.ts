import { BoardError } from './errors.ts';
import type {
  BoardActor,
  BoardProgress,
  BoardQuestion,
  BoardTaskId,
  BoardTaskLifecycle,
  BoardTaskState,
} from './types.ts';

/**
 * Pure board lifecycle: what a task's state is at a moment, who holds it, and
 * what each mutation turns it into. Reads derive expiry; only a mutation
 * writes, so a read never moves a task.
 */

export const BOARD_LEASE_DEFAULT_SECONDS = 900;
export const BOARD_LEASE_MIN_SECONDS = 60;
export const BOARD_LEASE_MAX_SECONDS = 14_400;
/** An unanswered ask frees its task after the ask card's lifetime. */
export const BOARD_ASK_TTL_MS = 7 * 24 * 60 * 60 * 1_000;

export type BoardHoldExpiry = 'lease_expired' | 'input_expired';

export function effectiveState(lifecycle: BoardTaskLifecycle, now: number): BoardTaskState {
  return holdExpiry(lifecycle, now) ? 'open' : lifecycle.state;
}

/** Why a stored hold no longer counts at `now`, if it is one that lapsed. */
export function holdExpiry(lifecycle: BoardTaskLifecycle, now: number): BoardHoldExpiry | undefined {
  if (lifecycle.state === 'claimed' && lifecycle.leaseExpiresAt <= now) return 'lease_expired';
  if (lifecycle.state === 'needs_input' && lifecycle.expiresAt <= now) return 'input_expired';
  return undefined;
}

export function isTerminal(state: BoardTaskState): boolean {
  return state === 'done' || state === 'cancelled' || state === 'failed';
}

/** Members are one principal across Slack and every client they sign in to. */
export function actorPrincipal(actor: BoardActor): string {
  switch (actor.kind) {
    case 'member':
    case 'external_client':
      return `member:${actor.membershipId}`;
    case 'agent':
      return `agent:${actor.agentId}`;
    case 'system':
      return 'system';
  }
}

export function sameActor(a: BoardActor, b: BoardActor): boolean {
  return actorPrincipal(a) === actorPrincipal(b);
}

/** Dependencies that are not done. A cancelled or failed dependency keeps blocking. */
export function blockedBy(
  dependsOn: readonly BoardTaskId[],
  stateOf: (id: BoardTaskId) => BoardTaskState | undefined,
): BoardTaskId[] {
  return dependsOn.filter((id) => stateOf(id) !== 'done');
}

export function leaseMs(seconds: number | undefined): number {
  const value = seconds ?? BOARD_LEASE_DEFAULT_SECONDS;
  if (!Number.isSafeInteger(value) || value < BOARD_LEASE_MIN_SECONDS || value > BOARD_LEASE_MAX_SECONDS) {
    throw new BoardError(
      'board_invalid_input',
      `A lease is ${BOARD_LEASE_MIN_SECONDS} to ${BOARD_LEASE_MAX_SECONDS} seconds.`,
    );
  }
  return value * 1_000;
}

export type BoardTransition =
  | { readonly kind: 'claim'; readonly actor: BoardActor; readonly leaseMs: number }
  | { readonly kind: 'progress'; readonly actor: BoardActor; readonly progress: BoardProgress }
  | { readonly kind: 'note'; readonly actor: BoardActor }
  | { readonly kind: 'release'; readonly actor: BoardActor; readonly override?: boolean }
  | { readonly kind: 'cancel' | 'fail'; readonly actor: BoardActor; readonly reason?: string; readonly override: boolean }
  | { readonly kind: 'ask'; readonly actor: BoardActor; readonly question: BoardQuestion }
  | { readonly kind: 'answer'; readonly questionId: string; readonly leaseMs: number }
  | { readonly kind: 'complete'; readonly actor: BoardActor; readonly outcome?: string }
  | { readonly kind: 'ask_failed'; readonly questionId: string; readonly leaseMs: number };

export interface BoardTransitionResult {
  readonly lifecycle: BoardTaskLifecycle;
  /** Set when a claim superseded a lapsed hold: the store logs its release first. */
  readonly superseded?: { readonly holder: BoardActor; readonly reason: BoardHoldExpiry };
}

type Held = Extract<BoardTaskLifecycle, { state: 'claimed' | 'needs_input' }>;

/**
 * The lifecycle a transition leads to at `now`, or a typed refusal. Readiness
 * (dependencies) is the store's to check: it reads other tasks.
 */
export function applyTransition(
  current: BoardTaskLifecycle,
  transition: BoardTransition,
  now: number,
): BoardTransitionResult {
  if (isTerminal(current.state)) {
    throw new BoardError('board_task_closed', 'The task is already closed.', { state: current.state });
  }
  const live = holdExpiry(current, now) ? undefined : heldLifecycle(current);
  switch (transition.kind) {
    case 'claim': {
      if (live) throw new BoardError('board_task_held', 'The task is already held.');
      const lapsed = heldLifecycle(current);
      const reason = holdExpiry(current, now);
      return {
        lifecycle: {
          state: 'claimed',
          claimedBy: transition.actor,
          claimedAt: now,
          leaseExpiresAt: now + transition.leaseMs,
        },
        ...(lapsed && reason ? { superseded: { holder: lapsed.claimedBy, reason } } : {}),
      };
    }
    case 'progress': {
      const held = requireHolder(live, transition.actor);
      return { lifecycle: renewed({ ...held, progress: transition.progress }, now) };
    }
    case 'note':
      return { lifecycle: renewed(requireHolder(live, transition.actor), now) };
    case 'release':
      // An override frees someone else's live hold; there is nothing to free without one.
      if (transition.override && !live) throw new BoardError('board_task_not_held', 'Nobody holds the task.');
      if (!transition.override) requireHolder(live, transition.actor);
      return { lifecycle: { state: 'open' } };
    case 'cancel':
    case 'fail': {
      if (!transition.override) requireHolder(live, transition.actor);
      return {
        lifecycle: {
          state: transition.kind === 'cancel' ? 'cancelled' : 'failed',
          closedBy: transition.actor,
          closedAt: now,
          ...(transition.reason === undefined ? {} : { reason: transition.reason }),
        },
      };
    }
    case 'ask': {
      const held = requireHolder(live, transition.actor);
      if (held.state === 'needs_input') {
        throw new BoardError('board_task_held', 'The task is already waiting on an answer.');
      }
      return {
        lifecycle: {
          state: 'needs_input',
          claimedBy: held.claimedBy,
          claimedAt: held.claimedAt,
          expiresAt: now + BOARD_ASK_TTL_MS,
          ...(held.progress ? { progress: held.progress } : {}),
          question: transition.question,
        },
      };
    }
    case 'answer':
    case 'ask_failed': {
      if (live?.state !== 'needs_input' || live.question.id !== transition.questionId) {
        throw new BoardError('board_question_mismatch', 'The task is not waiting on that question.');
      }
      return { lifecycle: resumed(live, now + transition.leaseMs) };
    }
    case 'complete': {
      requireHolder(live, transition.actor);
      return {
        lifecycle: {
          state: 'done',
          completedBy: transition.actor,
          completedAt: now,
          ...(transition.outcome === undefined ? {} : { outcome: transition.outcome }),
        },
      };
    }
  }
}

function heldLifecycle(lifecycle: BoardTaskLifecycle): Held | undefined {
  return lifecycle.state === 'claimed' || lifecycle.state === 'needs_input' ? lifecycle : undefined;
}

function requireHolder(live: Held | undefined, actor: BoardActor): Held {
  if (!live || !sameActor(live.claimedBy, actor)) {
    throw new BoardError('board_task_not_held', 'Only the task\'s current holder can do that.');
  }
  return live;
}

/**
 * A holder's write keeps its claim alive: the lease runs at least the default
 * length from now and never shortens. A paused (`needs_input`) hold keeps its
 * ask expiry.
 */
function renewed(held: Held, now: number): Held {
  if (held.state !== 'claimed') return held;
  return { ...held, leaseExpiresAt: Math.max(held.leaseExpiresAt, now + BOARD_LEASE_DEFAULT_SECONDS * 1_000) };
}

function resumed(held: Extract<BoardTaskLifecycle, { state: 'needs_input' }>, leaseExpiresAt: number): BoardTaskLifecycle {
  return {
    state: 'claimed',
    claimedBy: held.claimedBy,
    claimedAt: held.claimedAt,
    leaseExpiresAt,
    ...(held.progress ? { progress: held.progress } : {}),
  };
}
