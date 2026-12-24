/**
 * What a sender is told before its signature is right, and when it should
 * try again. A host that serves many installations gives the same answers for
 * one it cannot serve (docs/design/event-triggers.md), so they are kept here.
 */
import { readBoundedRequestBody } from '../security/request-body-limit.ts';
import { carriesSignature, offeredSecret } from './schemes.ts';

export const MAX_EVENT_REQUEST_BYTES = 256 * 1024;
/** Many times what a sender's offer of a secret takes. */
export const MAX_OFFER_BYTES = 1024;

/** An address that does not exist, a wrong or old signature, no secret, and an installation that is closed, unknown or ended. */
export const eventRefused = (): Response => Response.json({ error: 'signature_refused' }, { status: 401 });

/** Zendesk tries again only when this is under a minute, on a 429 and on a 503. */
export const eventTryAgain = (error: 'too_many_waiting' | 'unavailable', status: 429 | 503): Response =>
  Response.json({ error }, { status, headers: { 'Retry-After': '30' } });

/** What everyone who offers a secret is told, whatever became of it. */
const offerHeard = (): Response => Response.json({ status: 'ready' });

export interface OpenedEventRequest {
  body: Uint8Array;
  /** The secret that a sender wants its events checked with. Nothing vouches for it. */
  offer?: string;
  /** The answer where nothing takes this request: an address, a trigger or an installation that does not exist. */
  unanswered: () => Response;
}

/**
 * A request's body, or the answer to one that is refused whatever it names.
 * A host asks this before it looks for the installation. Otherwise a request
 * that is too large would be told so only where the installation exists.
 */
export async function openEventRequest(request: Request): Promise<OpenedEventRequest | Response> {
  const signed = carriesSignature(request.headers);
  const read = await readBoundedRequestBody(request, signed ? MAX_EVENT_REQUEST_BYTES : MAX_OFFER_BYTES);
  if (!read.ok) return signed ? Response.json({ error: read.reason }, { status: read.reason === 'body_too_large' ? 413 : 400 }) : eventRefused();
  const body = read.body ?? new Uint8Array();
  const offer = body.byteLength <= MAX_OFFER_BYTES ? offeredSecret(body) : undefined;
  if (offer !== undefined) return { body, offer, unanswered: offerHeard };
  return signed ? { body, unanswered: eventRefused } : eventRefused();
}
