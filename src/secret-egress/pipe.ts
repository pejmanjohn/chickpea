/**
 * What the secret egress Worker does with each request: fetch exactly the URL
 * it was given, never following a redirect, and hand back the answer. Every
 * check (the URL, its origin, each redirect hop, the credential fence) already
 * ran in the main Worker's guarded fetch. The egress only refuses what isn't
 * an https request.
 */
import { CoreError } from '../core-error.ts';
import { secretEgressFailureMessage, type SecretEgressFailure, type SecretEgressInit } from './contract.ts';

/**
 * A failed request, named by its class alone. Errors cross a service binding
 * with their message, own properties and cause, and the runtime's message can
 * name the URL; Workers Issues would title itself with it too.
 */
export class SecretEgressFailed extends CoreError {
  constructor(failure: Exclude<SecretEgressFailure, 'unavailable'>) {
    super(secretEgressFailureMessage(failure));
    this.name = 'SecretEgressFailed';
  }
}

export async function sendThroughEgress(url: unknown, init: unknown, fetchImpl: typeof fetch = fetch): Promise<Response> {
  if (typeof url !== 'string' || !isInit(init)) throw new SecretEgressFailed('invalid');
  let request: Request;
  try {
    request = new Request(url, {
      method: init.method,
      headers: init.headers,
      ...(init.body === undefined ? {} : { body: init.body }),
      redirect: 'manual',
    });
  } catch {
    throw new SecretEgressFailed('invalid');
  }
  if (new URL(request.url).protocol !== 'https:') throw new SecretEgressFailed('scheme');
  try {
    return await fetchImpl(request);
  } catch (error) {
    throw new SecretEgressFailed(failureOf(error));
  }
}

function isInit(init: unknown): init is SecretEgressInit {
  if (typeof init !== 'object' || init === null) return false;
  const { method, headers, body } = init as Record<string, unknown>;
  return typeof method === 'string' &&
    Array.isArray(headers) &&
    headers.every((pair) => Array.isArray(pair) && pair.length === 2 && pair.every((part) => typeof part === 'string')) &&
    (body === undefined || body instanceof ArrayBuffer);
}

/** Most network failures come back as answers on Workers (530, 526, 403); a thrown one is classed by its text, which goes no further. */
function failureOf(error: unknown): 'dns' | 'tls' | 'timeout' | 'other' {
  const text = error instanceof Error ? `${error.name} ${error.message}` : '';
  if (/dns|resolve|lookup|no such host/i.test(text)) return 'dns';
  if (/tls|ssl|certificate|handshake/i.test(text)) return 'tls';
  if (/timeout|timed out/i.test(text)) return 'timeout';
  return 'other';
}
