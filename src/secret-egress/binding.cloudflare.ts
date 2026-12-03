import { env } from 'cloudflare:workers';

import type { SecretEgressBinding } from './contract.ts';

/** Declared on Chickpea Cloud and the Amber and Cobalt lanes; Core's own wrangler.jsonc declares none. */
export function secretEgressBinding(): SecretEgressBinding | undefined {
  return env.SECRET_EGRESS;
}
