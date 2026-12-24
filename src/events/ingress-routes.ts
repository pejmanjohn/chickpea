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
import { eventRefused, eventTryAgain, openEventRequest } from './answers.ts';
import { correlationHash, matchesEventFilter } from './filter.ts';
import { EVENT_INGRESS_PATHS } from './route-paths.ts';
import { readSignedEvent } from './schemes.ts';

export interface EventIngressDependencies {
  routines?: (env: PlatformEnv | undefined) => Pick<RoutineStore, 'getEventSource' | 'enqueueEvent' | 'noteEventSourceHeard'>;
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
  if (!isOpaqueRoutineId(triggerId)) return eventRefused();
  const body = await openEventRequest(c.req.raw);
  if (body instanceof Response) return body;
  try {
    const store = (dependencies.routines ?? getRoutineStore)(env);
    const [source, control] = await Promise.all([
      store.getEventSource(triggerId), (dependencies.identity ?? getIdentityStore)(env).getAuthControl()]);
    if (control?.healthGate === 'recovery_only') return eventRefused();
    const secret = source && await (dependencies.settings ?? getSettingsStore)(env).getSetting(eventSourceSecretKey(triggerId));
    if (!source || !secret) return eventRefused();
    const result = readSignedEvent(source.scheme, secret, { headers: c.req.raw.headers, body }, now);
    if (result.kind === 'refused') return eventRefused();
    // Signed from here on, so the answers may help whoever reads the sender's delivery log.
    if (result.kind === 'unreadable') return c.json({ error: 'not_json' }, 400);
    // Admin tells whoever set it up that the sender got through. Once for each secret. It holds up no answer, because
    // Sentry waits for one second, and costs no event. A store on an older release does not say, and is not asked.
    if (source.heard === false && source.secretRevision) {
      const revision = source.secretRevision;
      afterAnswer(c, async () => store.noteEventSourceHeard(triggerId, revision));
    }
    if (result.kind === 'ping') return c.json({ status: 'ready' });
    let outcome: 'filtered' | 'queued' | 'duplicate' = 'filtered';
    for (const { type, dedupeKey, payload } of result.events) {
      if (!matchesEventFilter(source.filter, type, payload)) continue;
      const correlation = source.correlationPath && correlationHash(source.correlationPath, payload);
      const status = await store.enqueueEvent({
        routineId: triggerId, dedupeKey, eventType: type, receivedAt: now, body: trimEventPayload(payload),
        ...(correlation ? { correlationHash: correlation } : {}),
      });
      // Those before it are kept, and are known when the sender sends them all again.
      if (status === 'full') return eventTryAgain('too_many_waiting', 429);
      if (status === 'inactive') return c.json({ status: 'paused' });
      if (outcome !== 'queued') outcome = status;
    }
    return c.json({ status: outcome });
  } catch (error) {
    // The sender may try again, so its event is not lost. That tells an address that exists from one that does
    // not while a store is failing, which its random ID makes useless to know. Neither body nor secret is logged.
    console.error('[chickpea] An event could not be received', error instanceof Error ? error.name : typeof error);
    return eventTryAgain('unavailable', 503);
  }
}

/** Work that an answer does not wait for. A Worker is kept alive for it, and Node has no such need. */
function afterAnswer(c: Context, work: () => Promise<void>): void {
  const done = work().catch(() => undefined);
  try { c.executionCtx.waitUntil(done); } catch { /* Node has none. */ }
}
