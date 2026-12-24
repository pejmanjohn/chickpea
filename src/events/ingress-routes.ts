/**
 * The public address of an event trigger (docs/design/event-triggers.md).
 * Anyone may post here, so nothing is believed, kept or explained until the
 * sender's signature is right.
 */
import { type Context, Hono } from 'hono';

import { eventSourceOfferKey, eventSourceSecretKey } from '../config/connection-secret-keys.ts';
import { ConnectionSecretSettingsStore } from '../config/connection-secret-store.ts';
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
import { offersSecret, readSignedEvent } from './schemes.ts';

export interface EventIngressDependencies {
  routines?: (env: PlatformEnv | undefined) => Pick<RoutineStore, 'getEventSource' | 'enqueueEvent' | 'noteEventSourceHeard' | 'keepEventOffer'>;
  settings?: (env: PlatformEnv | undefined) => Pick<SettingsStore, 'getSetting'>;
  identity?: (env: PlatformEnv | undefined) => Pick<IdentityStore, 'getAuthControl'>;
  now?: () => number;
}

/** As many as any sender puts in one request. */
const MAX_EVENTS = 1_000;
/** Its sender waits five seconds for the answer. */
const EVENTS_AT_ONCE = 20;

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
  const opened = await openEventRequest(c.req.raw);
  if (opened instanceof Response) return opened;
  const { body, offer } = opened;
  if (offer !== undefined) {
    // Answered before anything is looked up, so neither the answer nor its time says what is here.
    afterAnswer(c, () => keepOffer(env, dependencies, triggerId, offer));
    return opened.unanswered();
  }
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
    if (result.events.length > MAX_EVENTS) return c.json({ error: 'too_many_events' }, 413);
    const wanted = [...new Map(result.events.filter(({ type, payload }) => matchesEventFilter(source.filter, type, payload))
      .map((event) => [event.dedupeKey, event])).values()];
    let outcome: 'filtered' | 'queued' | 'duplicate' = 'filtered';
    for (let at = 0; at < wanted.length; at += EVENTS_AT_ONCE) {
      const kept = await Promise.all(wanted.slice(at, at + EVENTS_AT_ONCE).map(({ type, dedupeKey, payload }) => {
        const correlation = source.correlationPath && correlationHash(source.correlationPath, payload);
        return store.enqueueEvent({
          routineId: triggerId, dedupeKey, eventType: type, receivedAt: now, body: trimEventPayload(payload),
          ...(correlation ? { correlationHash: correlation } : {}),
        });
      }));
      // Those that were kept are known when the sender sends them all again.
      if (kept.includes('full')) return eventTryAgain('too_many_waiting', 429);
      if (kept.includes('inactive')) return c.json({ status: 'paused' });
      if (kept.includes('queued')) outcome = 'queued';
      else if (outcome === 'filtered') outcome = 'duplicate';
    }
    return c.json({ status: outcome });
  } catch (error) {
    // The sender may try again, so its event is not lost. That tells an address that exists from one that does
    // not while a store is failing, which its random ID makes useless to know. Neither body nor secret is logged.
    console.error('[chickpea] An event could not be received', error instanceof Error ? error.name : typeof error);
    return eventTryAgain('unavailable', 503);
  }
}

/** Kept for the trigger's owner to look at. The sender signs with it only once they have taken it there and back. */
async function keepOffer(env: PlatformEnv | undefined, dependencies: EventIngressDependencies, triggerId: string, offer: string): Promise<void> {
  try {
    const store = (dependencies.routines ?? getRoutineStore)(env);
    const [source, control] = await Promise.all([
      store.getEventSource(triggerId), (dependencies.identity ?? getIdentityStore)(env).getAuthControl()]);
    if (!source || source.secretRevision || !offersSecret(source.scheme) || control?.healthGate === 'recovery_only') return;
    const settings = (dependencies.settings ?? getSettingsStore)(env);
    if (!(settings instanceof ConnectionSecretSettingsStore)) throw new Error('This settings store keeps no secrets.');
    await store.keepEventOffer(triggerId, await settings.seal(eventSourceOfferKey(triggerId), offer));
  } catch (error) {
    console.error('[chickpea] What a sender offered could not be kept', error instanceof Error ? error.name : typeof error);
  }
}

/** Work that an answer does not wait for. A Worker is kept alive for it, and Node has no such need. */
function afterAnswer(c: Context, work: () => Promise<void>): void {
  const done = work().catch(() => undefined);
  try { c.executionCtx.waitUntil(done); } catch { /* Node has none. */ }
}
