/**
 * What a sender is told before its signature is right, and when it should
 * try again. A host that serves many installations gives the same answers for
 * one it cannot serve (docs/design/event-triggers.md), so they are kept here.
 */

/** An address that does not exist, a wrong or old signature, no secret, and an installation that is closed, unknown or ended. */
export const eventRefused = (): Response => Response.json({ error: 'signature_refused' }, { status: 401 });

/** Zendesk tries again only when this is under a minute, on a 429 and on a 503. */
export const eventTryAgain = (error: 'too_many_waiting' | 'unavailable', status: 429 | 503): Response =>
  Response.json({ error }, { status, headers: { 'Retry-After': '30' } });
