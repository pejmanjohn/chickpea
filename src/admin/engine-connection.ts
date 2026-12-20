import { engineEnrolled } from '../config/installation-admission.ts';
import type { Context } from 'hono';
import type { AuthPrincipal } from '../auth/types.ts';
import {
  engineConnection, sealEngineCredential, validClaudeToken, type EngineConnectionRequest, type EngineConnectionResult,
} from '../config/engine-credential.ts';
import { isCloudflareTarget } from '../config/runtime-target.ts';
import { SettingsStoreLogic } from '../config/settings-store.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { tagStateStub } from '../config/state-rpc.ts';
import { IdentityStoreLogic } from '../identity/store.ts';
import { readBoundedRequestBody } from '../security/request-body-limit.ts';
import { loadCredentialKeyring } from '../slack/credential-keyring.ts';
import { openStateDb, resolveStateDbPath } from '../state/node-state-db.ts';

function version(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

async function execute(env: PlatformEnv | undefined, request: EngineConnectionRequest): Promise<EngineConnectionResult> {
  if (isCloudflareTarget()) {
    const result = await tagStateStub(env).engineConnection(request);
    if (!result.ok) return { error: 'unavailable' };
    return result.value;
  }
  const db = openStateDb(resolveStateDbPath());
  try {
    return engineConnection(db, { identity: new IdentityStoreLogic(db), settings: new SettingsStoreLogic(db) }, env, request);
  } finally {
    db.close();
  }
}

export async function claudeConnection(c: Context, principal: AuthPrincipal | undefined) {
  const env = c.env ?? (isCloudflareTarget() ? undefined : process.env);
  if (!principal?.membershipId || !principal.credentialId || principal.machine !== false ||
      principal.authenticatorKind !== 'better_auth' || c.req.raw.headers.has('authorization') ||
      !engineEnrolled(env, { engine: 'claude-code', ownerMembershipId: principal.membershipId })) return c.json({ error: 'forbidden' }, 403);
  if (new URL(c.req.url).search) return c.json({ error: 'invalid_request' }, 400);
  const { membershipId, userId, organizationId } = principal;
  const actor = { membershipId, userId, organizationId };
  const respond = (result: EngineConnectionResult) => {
    if ('status' in result) {
      const status = result.status;
      if (status.state === 'disconnected') return c.json({ state: 'disconnected', version: null });
      const { version, createdAt, updatedAt } = status;
      return c.json({ state: 'connected', version, createdAt, updatedAt });
    }
    if ('error' in result && result.error === 'forbidden') return c.json({ error: 'forbidden' }, 403);
    if ('error' in result && result.error === 'conflict') return c.json({ error: 'conflict' }, 409);
    return c.json({ error: 'unavailable' }, 503);
  };
  try {
    if (c.req.method === 'GET' || c.req.method === 'HEAD') return respond(await execute(env, { kind: 'status', actor }));
    if (c.req.method !== 'POST' && c.req.method !== 'DELETE') return c.json({ error: 'method_not_allowed' }, 405);
    const bounded = await readBoundedRequestBody(c.req.raw, 8192);
    if (!bounded.ok) return c.json({ error: 'request_too_large' }, 413);
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bounded.body ?? undefined));
    } catch {
      return c.json({ error: 'invalid_request' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.hasOwn(body, 'expectedVersion')) {
      return c.json({ error: 'invalid_request' }, 400);
    }
    const { expectedVersion, token } = body as Record<string, unknown>;
    const fields = Object.keys(body).length;
    if (c.req.method === 'DELETE') {
      if (fields !== 1 || !version(expectedVersion)) return c.json({ error: 'invalid_request' }, 400);
      return respond(await execute(env, { kind: 'disconnect', actor, expectedVersion }));
    }
    if (fields !== 2 || !Object.hasOwn(body, 'token') || !validClaudeToken(token) ||
        (expectedVersion !== null && !version(expectedVersion))) return c.json({ error: 'invalid_request' }, 400);
    const result = await execute(env, { kind: 'prepare', actor, expectedVersion });
    if (!('prepared' in result)) return respond(result);
    const { prepared } = result;
    const sealed = await sealEngineCredential(loadCredentialKeyring(c.env), {
      installationId: prepared.installationId, membershipId, engine: 'claude-code',
    }, token, undefined, c.env);
    return respond(await execute(env, { kind: 'save', actor, expectedVersion, prepared, sealed }));
  } catch {
    return c.json({ error: 'unavailable' }, 503);
  }
}
