import type { SecretEgressBinding } from './contract.ts';

/** Node has no service bindings: requests leave directly. */
export function secretEgressBinding(): SecretEgressBinding | undefined {
  return undefined;
}
