/** Where senders post events (events/ingress-routes.ts), apart from it so Worker startup never loads it. */
export const EVENT_INGRESS_PATHS = ['/webhooks/:triggerId', '/webhooks/i/:installationId/:triggerId'] as const;

/** A trigger's own address. The recovery gate leaves it to those routes. Core's other `/webhooks/` paths name no trigger. */
export const isTriggerAddress = (path: string): boolean => /^\/webhooks\/(?:i\/[^/]+\/)?trigger_[^/]+$/.test(path);
