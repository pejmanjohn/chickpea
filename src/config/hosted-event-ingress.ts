import type { PlatformEnv } from './state-backend.ts';

/**
 * The host of a deployment serving many installations hands Core the
 * requests senders make to `/webhooks/i/:installationId/:triggerId`
 * (events/ingress-routes.ts), each in its installation's environment and
 * within the host's own rate limit. Until it does, Admin makes no event
 * trigger there, so nobody is given an address that answers not found.
 *
 * The host writes the address that Admin gives out, as a path on its own
 * origin. It can put something of its own there, and so tell an address it
 * gave out from one that somebody made up before it looks anything up. Core
 * never sees that part. Admin asks for every trigger it lists, and as it hands
 * out a new secret, so this must not throw for an installation the host serves.
 *
 * The host installs this once, at module scope, from the module that serves
 * them, which its entry must import statically. A module loaded with its first
 * request would leave Admin refusing triggers until an event came. A
 * standalone deployment serves its own and never asks.
 */
export type HostedEventAddress = (env: PlatformEnv | undefined, ids: { installationId: string; triggerId: string }) => string;

let address: HostedEventAddress | undefined;

/** The composition seam: undefined removes it. */
export function configureHostedEventIngress(next: HostedEventAddress | undefined): void {
  address = next;
}

/** Also for a host's readiness probe or boot check. */
export function hostedEventIngressConfigured(): boolean {
  return address !== undefined;
}

export const hostedEventAddress: HostedEventAddress = (env, ids) => {
  if (!address) throw new Error('The host serves no event trigger\'s address.');
  return address(env, ids);
};
