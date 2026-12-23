/** Where senders post events (events/ingress-routes.ts), apart from it so Worker startup never loads it. */
export const EVENT_INGRESS_PATHS = ['/webhooks/:triggerId', '/webhooks/i/:installationId/:triggerId'] as const;
