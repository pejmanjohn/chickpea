/**
 * What a sender is told before its signature is right, and when it should
 * try again. A host that serves many installations gives the same answers for
 * one it cannot serve (docs/design/event-triggers.md), so they are kept here.
 */
import { readBoundedRequestBody } from '../security/request-body-limit.ts';
import { carriesSignature } from './schemes.ts';

export const MAX_EVENT_REQUEST_BYTES = 256 * 1024;

/** An address that does not exist, a wrong or old signature, no secret, and an installation that is closed, unknown or ended. */
export const eventRefused = (): Response => Response.json({ error: 'signature_refused' }, { status: 401 });

/** Zendesk tries again only when this is under a minute, on a 429 and on a 503. */
export const eventTryAgain = (error: 'too_many_waiting' | 'unavailable', status: 429 | 503): Response =>
  Response.json({ error }, { status, headers: { 'Retry-After': '30' } });

/**
 * A request's body, or the answer to one that is refused whatever it names.
 * A host asks this before it looks for the installation. Otherwise a request
 * that is too large would be told so only where the installation exists.
 */
export async function openEventRequest(request: Request): Promise<Uint8Array | Response> {
  if (!carriesSignature(request.headers)) return eventRefused();
  const read = await readBoundedRequestBody(request, MAX_EVENT_REQUEST_BYTES);
  if (!read.ok) return Response.json({ error: read.reason }, { status: read.reason === 'body_too_large' ? 413 : 400 });
  return read.body ?? new Uint8Array();
}
