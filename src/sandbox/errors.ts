import { registerCoreError } from '../core-error.ts';
import { FlueError } from '@flue/runtime';

/**
 * Public-safe infrastructure failure used at the Flue HTTP boundary.
 *
 * Cloudflare's raw container errors can contain control-plane details. Keep
 * those only as the server-side cause while giving the Slack relay a stable
 * category it can render without leaking the underlying message.
 */
export class SandboxUnavailableError extends FlueError {
  constructor(cause?: unknown) {
    super({
      type: 'sandbox_unavailable',
      message: 'The coding workspace is temporarily unavailable.',
      details: 'The workspace could not be started or reached for this turn.',
      dev: '',
      cause,
    });
    registerCoreError(this);
    this.name = 'SandboxUnavailableError';
  }
}

/**
 * What the model sees when the connection to the workspace's Sandbox Durable
 * Object dropped under an operation that is not safe to replay (a command, a
 * delete, a restore). Cloudflare can replace the Durable Object instance while
 * the container keeps running, so the workspace survives but the call's
 * outcome is unknown. The next call reconnects on a fresh stub.
 */
export const SANDBOX_CONNECTION_DROPPED_MESSAGE =
  'The connection to the coding workspace dropped before this operation finished. ' +
  'The workspace and its files are intact, but the outcome of this operation is unknown: ' +
  'it may or may not have completed. Check the current state first (for example git status, ' +
  'git log, the files it should have changed, or whether a long-running command left its output) ' +
  'and re-run it only if it did not complete. The next workspace call reconnects automatically.';

/**
 * The same drop while the workspace was being opened for this turn. Nothing
 * ran in the container yet, and the Durable Object's own records decide
 * whether the turn may reuse it, so this attempt left the workspace as it
 * was; the model simply opens it again.
 */
export const SANDBOX_CONNECTION_DROPPED_WHILE_OPENING_MESSAGE =
  'The connection to the coding workspace dropped while it was being opened, so this call did not ' +
  'run anything in it. Call it again to reopen the workspace; the next workspace call reconnects automatically.';

export class SandboxConnectionDroppedError extends FlueError {
  constructor(cause?: unknown, phase: 'operation' | 'opening' = 'operation') {
    super({
      type: 'sandbox_connection_dropped',
      message: phase === 'opening'
        ? SANDBOX_CONNECTION_DROPPED_WHILE_OPENING_MESSAGE
        : SANDBOX_CONNECTION_DROPPED_MESSAGE,
      details: 'The workspace connection was re-established; the interrupted operation was not replayed.',
      dev: '',
      cause,
    });
    registerCoreError(this);
    this.name = 'SandboxConnectionDroppedError';
  }
}

/**
 * Public-safe refusal when a monthly cap is exhausted: the operator's session
 * cap, or on a deployment serving many installations the host's session or
 * container-hours cap. Hosted has no Settings page for the limit, so its
 * refusal says only the first sentence.
 */
export class SandboxSessionCapError extends FlueError {
  readonly hosted: boolean;
  constructor(options: { hosted?: boolean } = {}) {
    const hosted = options.hosted === true;
    super({
      type: 'sandbox_session_cap_reached',
      message: 'The coding workspace monthly session limit has been reached.',
      details: hosted ? '' : 'An administrator can review the coding sandbox limit in Settings.',
      dev: '',
    });
    registerCoreError(this);
    this.name = 'SandboxSessionCapError';
    this.hosted = hosted;
  }
}
