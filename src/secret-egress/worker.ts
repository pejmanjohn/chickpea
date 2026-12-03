/**
 * The secret egress Worker, deployed as `<main Worker>-egress` with telemetry
 * off, no route and no workers.dev address. The main Worker reaches it only
 * over its SECRET_EGRESS service binding, so the URL of a request it sends
 * (which may hold a secret in its path) never lands in the main Worker's
 * outbound fetch spans. Its interface is contracts/secret-egress.json.
 *
 * Never part of the main Worker's bundle: Wrangler builds this file alone.
 */
import { RpcTarget, WorkerEntrypoint } from 'cloudflare:workers';

import type { SecretEgressInit } from './contract.ts';
import { sendThroughEgress } from './pipe.ts';

/** One MCP client's requests, so they count as one call on the binding. */
class SecretEgressSession extends RpcTarget {
  send(url: string, init: SecretEgressInit): Promise<Response> {
    return sendThroughEgress(url, init);
  }
}

export default class SecretEgress extends WorkerEntrypoint {
  fetch(): Response {
    return new Response('Not found', { status: 404 });
  }

  open(): SecretEgressSession {
    return new SecretEgressSession();
  }
}
