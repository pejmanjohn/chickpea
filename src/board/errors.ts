/**
 * The board's typed errors, apart from its types so code that only maps or
 * throws them never loads the store with Worker startup.
 */

export type BoardErrorCode =
  | 'board_invalid_input'
  | 'board_task_not_found'
  | 'board_task_held'
  | 'board_task_not_held'
  | 'board_task_blocked'
  | 'board_task_closed'
  | 'board_dependency_invalid'
  | 'board_idempotency_conflict'
  | 'board_question_mismatch'
  | 'board_outbox_not_found'
  | 'board_state_error'
  /** A cap on open tasks or a task's messages is reached; closing tasks makes room. */
  | 'board_limit_exceeded'
  /** The store runs code that predates the request's kind; the proxy reports it as updating. */
  | 'board_unknown_operation';

export class BoardError extends Error {
  constructor(
    readonly code: BoardErrorCode,
    message: string,
    readonly details: Record<string, string> = {},
  ) {
    super(message);
    this.name = 'BoardError';
  }
}

/**
 * The state store answering this call still runs code from before the board
 * existed (a deploy holds it for minutes). Nothing ran; the caller reports a
 * temporary `updating` refusal and the person retries.
 */
export class BoardStoreUpdatingError extends Error {
  constructor() {
    super('The work board is updating. Try again in a few minutes.');
    this.name = 'BoardStoreUpdatingError';
  }
}
