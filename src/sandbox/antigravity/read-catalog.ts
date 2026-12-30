// The host and the runner share a turn limit without loading the runner's
// loopback server into the host.
export const MAX_READS = 12;
export const DISCOVER_MANAGED_READS = 'discover_managed_reads';
export const INVOKE_MANAGED_READ = 'invoke_managed_read';

// Allow another call, list refresh, ping and probe per additional read.
export function bridgeRequestLimit(maxReads: number) {
  return 32 + 4 * (maxReads - 1);
}

type Data = Record<string, unknown>;

/** Check the complete terminal answer with the host, without performing more work. */
export type ReviewReply = (text: string, signal: AbortSignal) => boolean | Promise<boolean>;
type ReadResult = { output: string } & (
  | { expectedReply: string; more?: never; reviewReply?: never; replyOnly?: never }
  | { more: true; expectedReply?: never; reviewReply?: never; replyOnly?: never }
  // Unless replyOnly is set the agent can ask for another read. Each new
  // read replaces this check, so bind it to all evidence needed for the answer.
  | { reviewReply: ReviewReply; replyOnly?: true; expectedReply?: never; more?: never }
);
export type ExecuteRead = (signal: AbortSignal) => Promise<ReadResult>;

export function readText(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= 16_384;
}

// Check the same result contract at every layer, before releasing output
// or wrapping a child decision in an additional host review.
export function checkedRead(result: ReadResult, remainingAfter: number) {
  const { output, more, expectedReply, reviewReply, replyOnly } = result;
  if (!readText(output)) return;
  if (more === true && remainingAfter > 0 && expectedReply === undefined &&
      reviewReply === undefined && replyOnly === undefined) {
    return { output, next: 'read', approval: undefined } as const;
  }
  if (more !== undefined) return;
  if (typeof reviewReply === 'function' && expectedReply === undefined &&
      (replyOnly === true || replyOnly === undefined)) {
    return { output, next: replyOnly || !remainingAfter ? 'reply' : 'either', approval: reviewReply } as const;
  }
  if (reviewReply === undefined && replyOnly === undefined && readText(expectedReply)) {
    return { output, next: 'reply', approval: expectedReply } as const;
  }
}

/** The host supplies reviewed declarations and validates each proposed
 * operation against the current turn. Preparing is synchronous and has no
 * effects. Only the returned closure may perform the approved read. The
 * CLI supplies callId for correlation. The host owns the operation ID,
 * result screening and the decision to allow another read. */
export interface ApprovedReadCatalog {
  tools: readonly { name: string; description: string; inputSchema: Data }[];
  /** Opt into a fresh isolated turn with no tools and an explicit final
   * review. Never infer this from missing readers or a failed mount. */
  contextOnly?: true;
  /** Omit to require at least one read, even if the agent already has context. */
  reviewWithoutRead?: ReviewReply;
  /** Decline a read that would need more calls than remainingAfter allows. */
  prepare(name: string, args: Data, call: { callId: string; remainingAfter: number }): ExecuteRead | undefined;
}
