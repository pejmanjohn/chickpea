/**
 * The secret egress Worker's interface: what the main Worker and the egress
 * script (`<main Worker>-egress`) agree on across a service binding. Pinned by
 * contracts/secret-egress.json. It only adds: a field, method or failure class
 * may be added, never removed or changed, since an older main Worker may call a
 * newer egress during a deploy.
 */

/** The main Worker's service binding to its egress script. */
export const SECRET_EGRESS_BINDING = 'SECRET_EGRESS';

/** The egress script's name is the main Worker's plus this. */
export const SECRET_EGRESS_SCRIPT_SUFFIX = '-egress';

/**
 * Why a request through the egress failed. The egress reports the first six;
 * the main Worker reports `unavailable` when the egress itself can't be reached.
 */
export const SECRET_EGRESS_FAILURES = ['invalid', 'scheme', 'dns', 'tls', 'timeout', 'other', 'unavailable'] as const;
export type SecretEgressFailure = typeof SECRET_EGRESS_FAILURES[number];

/** The one message a failed egress request carries: never the URL, the runtime's message or a cause. */
export function secretEgressFailureMessage(failure: SecretEgressFailure): string {
  return `egress_fetch_failed:${failure}`;
}

/**
 * The failure a message names, if it is a fixed message. A class this build
 * doesn't know, which a newer egress may add, reads as `other`.
 */
export function secretEgressFailureIn(message: string): SecretEgressFailure | undefined {
  const named = /^egress_fetch_failed:([a-z_]+)$/.exec(message)?.[1];
  if (named === undefined) return undefined;
  return SECRET_EGRESS_FAILURES.find((failure) => failure === named) ?? 'other';
}

/** A request as it crosses the binding: plain data, so nothing but these fields goes. */
export interface SecretEgressInit {
  method: string;
  headers: [name: string, value: string][];
  body?: ArrayBuffer;
}

/** One MCP client's requests: opened once, then a `send` per request. */
export interface SecretEgressSession {
  send(url: string, init: SecretEgressInit): Promise<Response>;
}

/** The binding as the main Worker calls it. */
export interface SecretEgressBinding {
  open(): Promise<SecretEgressSession>;
}
