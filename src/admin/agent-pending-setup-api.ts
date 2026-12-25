/**
 * Admin's API for the setup that waits on an Agent a recipe created
 * (docs/design/agent-recipes.md): read the record with each item's state,
 * start the schedules, cancel a start that stays unresolved, and choose
 * another Channel, remove a waiting schedule or dismiss the listed accounts. Each is for the Agent's creator only, under
 * the Admin session and its checks. The membership, the right to edit and the
 * Channel are read again on every request; nothing is taken from the session
 * beyond who is signed in.
 */
import { errorKind } from '../observability/error-facts.ts';
import { Hono, type Context } from 'hono';
import * as v from 'valibot';

import { AuthorizationError } from '../auth/permissions.ts';
import type { AuthPrincipal } from '../auth/types.ts';
import { UnknownAgentError } from '../config/errors.ts';
import {
  AgentPendingSetupError,
  cancelAgentPendingSetupStartAsCreator,
  changeAgentPendingSetup,
  readAgentPendingSetupView,
  startAgentPendingSetup,
  type AgentPendingSetupDependencies,
  type AgentPendingSetupRefusal,
} from '../management/agent-pending-setup.ts';
import { invalidRequest, noStore, readJson, safeMutationRequest } from './api-support.ts';

interface AgentPendingSetupAdminApiOptions {
  /** The signed-in person. A machine credential is refused: these are the creator's own presses. */
  principal: (c: Context) => AuthPrincipal | undefined;
  dependencies: (c: Context) => AgentPendingSetupDependencies;
}

const MAX_BODY_BYTES = 1_024;
const opaqueId = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{1,200}$/));
const changeSchema = v.variant('kind', [
  v.strictObject({ kind: v.literal('channel'), channelId: opaqueId }),
  v.strictObject({ kind: v.literal('remove_schedule'), key: opaqueId }),
  v.strictObject({ kind: v.literal('dismiss') }),
]);

const STATUS: Record<AgentPendingSetupRefusal, 403 | 404 | 409 | 503> = {
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  agent_unavailable: 409,
  channel_unavailable: 409,
  agent_not_in_channel: 409,
  scheduling_unavailable: 409,
  slack_unavailable: 503,
};

export function createAgentPendingSetupAdminApi(options: AgentPendingSetupAdminApiOptions): Hono {
  const app = new Hono();
  const actor = (c: Context) => {
    const principal = options.principal(c);
    if (!principal || principal.machine) throw new AuthorizationError(principal ? undefined : 'principal_required');
    return { membershipId: principal.membershipId };
  };
  const failure = (c: Context, error: unknown): Response => {
    if (error instanceof AuthorizationError) return c.json({ error: 'forbidden' }, 403);
    if (error instanceof UnknownAgentError) return c.json({ error: 'not_found' }, 404);
    if (error instanceof AgentPendingSetupError) return c.json({ error: error.code }, STATUS[error.code]);
    console.error('[chickpea] Agent pending setup request failed', errorKind(error));
    return c.json({ error: 'internal_error' }, 500);
  };

  app.use('/agents/:id/pending-setup', noStore);
  app.use('/agents/:id/pending-setup/*', noStore);

  app.get('/agents/:id/pending-setup', async (c) => {
    try {
      return c.json({
        pendingSetup: await readAgentPendingSetupView(options.dependencies(c), c.req.param('id'), actor(c)),
      });
    } catch (error) {
      return failure(c, error);
    }
  });

  app.post('/agents/:id/pending-setup/start', async (c) => {
    if (!safeMutationRequest(c)) return c.json({ error: 'cross_origin_denied' }, 403);
    try {
      return c.json(await startAgentPendingSetup(options.dependencies(c), c.req.param('id'), actor(c)));
    } catch (error) {
      return failure(c, error);
    }
  });

  app.post('/agents/:id/pending-setup/cancel', async (c) => {
    if (!safeMutationRequest(c)) return c.json({ error: 'cross_origin_denied' }, 403);
    try {
      return c.json(await cancelAgentPendingSetupStartAsCreator(options.dependencies(c), c.req.param('id'), actor(c)));
    } catch (error) {
      return failure(c, error);
    }
  });

  app.post('/agents/:id/pending-setup/change', async (c) => {
    if (!safeMutationRequest(c)) return c.json({ error: 'cross_origin_denied' }, 403);
    const parsed = v.safeParse(changeSchema, await readJson(c, MAX_BODY_BYTES));
    if (!parsed.success) return invalidRequest(c);
    try {
      return c.json(await changeAgentPendingSetup(options.dependencies(c), c.req.param('id'), actor(c), parsed.output));
    } catch (error) {
      return failure(c, error);
    }
  });

  return app;
}
