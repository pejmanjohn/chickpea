/**
 * Whether the host of a deployment serving many installations hands Core the
 * requests senders make to `/webhooks/i/:installationId/:triggerId`
 * (events/ingress-routes.ts), each in its installation's environment and
 * within the host's own rate limit. Until it does, Admin makes no event
 * trigger there, so nobody is given an address that answers not found.
 *
 * The host says so once, at module scope, from the module that serves them,
 * which its entry must import statically. A module loaded with its first
 * request would leave Admin refusing triggers until an event came.
 * A standalone deployment serves its own and never asks.
 */
let served = false;

export function configureHostedEventIngress(serves: boolean): void {
  served = serves;
}

/** Also for a host's readiness probe or boot check. */
export function hostedEventIngressConfigured(): boolean {
  return served;
}
