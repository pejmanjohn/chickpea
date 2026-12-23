/**
 * Where senders post events (events/ingress-routes.ts), apart from it so Worker startup never loads it. No other
 * route may take a parameter in these places: `isTriggerAddress` would let it past the recovery gate.
 */
export const EVENT_INGRESS_PATHS = ['/webhooks/:triggerId', '/webhooks/i/:installationId/:triggerId'] as const;

/**
 * A trigger's own address, its IDs as Core writes them. The recovery gate
 * leaves it to those routes. Core's other `/webhooks/` paths name no trigger.
 */
const TRIGGER_ADDRESS = /^\/webhooks\/(?:i\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/)?trigger_[A-Za-z0-9_-]{1,192}$/;
export const isTriggerAddress = (path: string): boolean => TRIGGER_ADDRESS.test(path);
