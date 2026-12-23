/**
 * The public address of an event trigger (docs/design/event-triggers.md).
 * Anyone may post here, so nothing is believed, kept or explained until the
 * sender's signature is right.
 */
import { type Context, Hono } from 'hono';

import { eventSourceSecretKey } from '../config/connection-secret-keys.ts';
import { deploymentServesManyInstallations, installationScopeOf } from '../config/installation-scope.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import { getIdentityStore, getRoutineStore, getSettingsStore, type PlatformEnv } from '../config/state-backend.ts';
import type { IdentityStore } from '../identity/types.ts';
import { trimEventPayload } from '../routines/event-payload.ts';
import { isOpaqueRoutineId } from '../routines/ids.ts';
import type { RoutineStore } from '../routines/types.ts';
import { readBoundedRequestBody } from '../security/request-body-limit.ts';
import { correlationHash, matchesEventFilter } from './filter.ts';
import { EVENT_INGRESS_PATHS } from './route-paths.ts';
import { carriesSignature, readSignedEvent } from './schemes.ts';

export const MAX_EVENT_REQUEST_BYTES = 256 * 1024;
/** Zendesk tries again only when this is under a minute, on a 429 and on a 503. */
const RETRY_AFTER = { 'Retry-After': '30' };

export interface EventIngressDependencies {
  routines?: (env: PlatformEnv | undefined) => Pick<RoutineStore, 'getEventSource' | 'enqueueEvent'>;
  settings?: (env: PlatformEnv | undefined) => Pick<SettingsStore, 'getSetting'>;
  identity?: (env: PlatformEnv | undefined) => Pick<IdentityStore, 'getAuthControl'>;
  now?: () => number;
}

export function createEventIngressRoutes(dependencies: EventIngressDependencies = {}): Hono {
  const app = new Hono();
  const [standalone, hosted] = EVENT_INGRESS_PATHS;
  app.post(standalone, (c) => deploymentServesManyInstallations(c.env as PlatformEnv | undefined)
    ? c.notFound() : receive(c, c.req.param('triggerId'), dependencies));
  // The host scopes the env by the path before Core sees it. Core only checks that it did.
  app.post(hosted, (c) => {
    const env = c.env as PlatformEnv | undefined;
    return deploymentServesManyInstallations(env) && installationScopeOf(env)?.installationId === c.req.param('installationId')
      ? receive(c, c.req.param('triggerId'), dependencies) : c.notFound();
  });
  return app;
}

async function receive(c: Context, triggerId: string, dependencies: EventIngressDependencies): Promise<Response> {
  const env = c.env as PlatformEnv | undefined;
  const now = (dependencies.now ?? Date.now)();
  // One answer for an address that does not exist, a wrong signature, an old one, and an installation that is
  // closed until its Slack app is repaired.
  const refused = () => c.json({ error: 'signature_refused' }, 401);
  if (!isOpaqueRoutineId(triggerId) || !carriesSignature(c.req.raw.headers)) return refused();
  const read = await readBoundedRequestBody(c.req.raw, MAX_EVENT_REQUEST_BYTES);
  if (!read.ok) return c.json({ error: read.reason }, read.reason === 'body_too_large' ? 413 : 400);
  try {
    const store = (dependencies.routines ?? getRoutineStore)(env);
    const [source, control] = await Promise.all([
      store.getEventSource(triggerId), (dependencies.identity ?? getIdentityStore)(env).getAuthControl()]);
    if (control?.healthGate === 'recovery_only') return refused();
    const secret = source && await (dependencies.settings ?? getSettingsStore)(env).getSetting(eventSourceSecretKey(triggerId));
    if (!source || !secret) return refused();
    const result = readSignedEvent(source.scheme, secret, { headers: c.req.raw.headers, body: read.body ?? new Uint8Array() }, now);
    if (result.kind === 'refused') return refused();
    // Signed from here on, so the answers may help whoever reads the sender's delivery log.
    if (result.kind === 'unreadable') return c.json({ error: 'not_json' }, 400);
    if (result.kind === 'ping') return c.json({ status: 'ready' });
    const { type, dedupeKey, payload } = result.event;
    if (!matchesEventFilter(source.filter, type, payload)) return c.json({ status: 'filtered' });
    const correlation = source.correlationPath && correlationHash(source.correlationPath, payload);
    const status = await store.enqueueEvent({
      routineId: triggerId, dedupeKey, eventType: type, receivedAt: now, body: trimEventPayload(payload),
      ...(correlation ? { correlationHash: correlation } : {}),
    });
    if (status === 'full') return c.json({ error: 'too_many_waiting' }, 429, RETRY_AFTER);
    return c.json({ status: status === 'inactive' ? 'paused' : status });
  } catch (error) {
    // The sender may try again, so its event is not lost. That tells an address that exists from one that does
    // not while a store is failing, which its random ID makes useless to know. Neither body nor secret is logged.
    console.error('[chickpea] An event could not be received', error instanceof Error ? error.name : typeof error);
    return c.json({ error: 'unavailable' }, 503, RETRY_AFTER);
  }
}
