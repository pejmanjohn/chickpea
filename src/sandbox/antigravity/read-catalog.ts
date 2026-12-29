// The host and the runner share a turn limit without loading the runner's
// loopback server into the host.
export const MAX_READS = 12;

// Allow another call, list refresh, ping and probe per additional read.
export function bridgeRequestLimit(maxReads: number) {
  return 32 + 4 * (maxReads - 1);
}

type Data = Record<string, unknown>;

/** Check the complete terminal answer with the host, without performing more work. */
export type ReviewReply = (text: string, signal: AbortSignal) => boolean | Promise<boolean>;
type ReadResult = { output: string } & (
  | { expectedReply: string; more?: never; reviewReply?: never }
  | { more: true; expectedReply?: never; reviewReply?: never }
  // The agent can finish here or ask for another read. Each new read
  // replaces this check, so bind it to all evidence needed for the answer.
  | { reviewReply: ReviewReply; expectedReply?: never; more?: never }
);
export type ExecuteRead = (signal: AbortSignal) => Promise<ReadResult>;

/** The host supplies reviewed declarations and validates each proposed
 * operation against the current turn. Preparing is synchronous and has no
 * effects. Only the returned closure may perform the approved read. The
 * CLI supplies callId for correlation. The host owns the operation ID,
 * result screening and the decision to allow another read. */
export interface ApprovedReadCatalog {
  tools: readonly { name: string; description: string; inputSchema: Data }[];
  /** Omit to require at least one read, even if the agent already has context. */
  reviewWithoutRead?: ReviewReply;
  /** Decline a read that would need more calls than remainingAfter allows. */
  prepare(name: string, args: Data, call: { callId: string; remainingAfter: number }): ExecuteRead | undefined;
}
