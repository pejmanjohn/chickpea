import type { Context } from 'hono';
import * as v from 'valibot';
import { permissionForRole } from '../auth/permissions.ts';
import type { AuthPrincipal } from '../auth/types.ts';
import { digest, uuid } from '../config/codex-record.ts';
import { validClaudeToken } from '../config/engine-credential.ts';
import { deploymentServesManyInstallations, requireInstallationScope } from '../config/installation-scope.ts';
import { isCloudflareTarget } from '../config/runtime-target.ts';
import { SettingsStoreLogic } from '../config/settings-store.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { tagStateStub } from '../config/state-rpc.ts';
import { attestConnectionAction, intakeContext, workspaceConnection, type ConnectionAction, type ConnectionResult } from '../config/workspace-connection.ts';
import { workspaceRing } from '../config/workspace-connection-record.ts';
import { IdentityStoreLogic } from '../identity/store.ts';
import { readBoundedRequestBody } from '../security/request-body-limit.ts';
import { loadCredentialKeyring } from '../slack/credential-keyring.ts';
import { encryptSlackSecretEnvelope } from '../slack/secret-envelope.ts';
import { openStateDb, resolveStateDbPath } from '../state/node-state-db.ts';

async function execute(env: PlatformEnv, action: ConnectionAction): Promise<ConnectionResult> {
  const request = attestConnectionAction(env, action);
  if (isCloudflareTarget()) {
    const result = await tagStateStub(env).workspaceConnection(request);
    return result.ok ? result.value : { error: 'unavailable' };
  }
  const db = openStateDb(resolveStateDbPath());
  try {
    return await workspaceConnection({ env, db, identity: new IdentityStoreLogic(db), settings: new SettingsStoreLogic(db) }, request);
  } finally {
    db.close();
  }
}

const id = v.pipe(v.string(), v.regex(uuid));
const repair = v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/));
const expected = { expectedRevision: v.nullable(v.union([id, repair])) };
const codes = { conflict: 409, unavailable: 503, forbidden: 403, authorization_expired: 410, authorization_failed: 502 } as const;
export async function providerConnection(c: Context, principal: AuthPrincipal | undefined) {
  c.header('Cache-Control', 'no-store');
  if (deploymentServesManyInstallations(c.env)) return c.json({ error: 'not_found' }, 404);
  if (!principal?.credentialId || principal.machine !== false || principal.authenticatorKind !== 'better_auth' ||
      !permissionForRole(principal.role).has('admin.configure') || c.req.raw.headers.has('authorization')) {
    return c.json({ error: 'forbidden' }, 403);
  }
  const vendor = c.req.param('id');
  if (vendor !== 'openai' && vendor !== 'anthropic') return c.json({ error: 'unknown_provider' }, 404);
  const invalid = () => c.json({ error: 'invalid_request' }, 400);
  const unavailable = () => c.json({ error: 'unavailable' }, 503);
  const respond = (result: ConnectionResult) => {
    if ('error' in result && Object.hasOwn(codes, result.error)) return c.json({ error: result.error }, codes[result.error]);
    if (!('status' in result)) return unavailable();
    const { method, revision, state, pending, ready, nextPollAt, expiresAt, attemptId, verificationUri, userCode } = result.status;
    return c.json({ method, revision, state, pending, ready, nextPollAt, expiresAt, attemptId, verificationUri, userCode },
      nextPollAt === undefined ? 200 : 202);
  };
  try {
    const env: PlatformEnv = c.env ?? (isCloudflareTarget() ? {} : process.env);
    const { membershipId, userId, organizationId, credentialId } = principal;
    const actor = { membershipId, userId, organizationId, session: digest('workspace-session', credentialId),
      installationId: requireInstallationScope(env)?.installationId ?? null };
    if (new URL(c.req.url).search) return invalid();
    const { method } = c.req;
    if (method === 'GET' || method === 'HEAD') return respond(await execute(env, { vendor, actor, kind: 'status' }));
    if (!/^application\/json(?:\s*;|$)/i.test(c.req.header('content-type') ?? '')) return invalid();
    const bounded = await readBoundedRequestBody(c.req.raw, 8192);
    if (!bounded.ok) return c.json({ error: 'request_too_large' }, 413);
    let body: unknown;
    try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bounded.body ?? undefined)); }
    catch { return invalid(); }
    if (method === 'DELETE') {
      const parsed = v.safeParse(v.strictObject(expected), body);
      return parsed.success ? respond(await execute(env, { vendor, actor, kind: 'disconnect', ...parsed.output })) : invalid();
    }
    if (method === 'PUT' && c.req.path.endsWith('/subscription')) {
      const parsed = v.safeParse(v.strictObject({ ...expected, token: v.string() }), body);
      if (vendor !== 'anthropic' || !parsed.success || !validClaudeToken(parsed.output.token)) return invalid();
      const { expectedRevision, token } = parsed.output;
      const result = await execute(env, { vendor, actor, kind: 'prepare', expectedRevision });
      if (!('scope' in result)) return respond(result);
      const { scope } = result;
      if (scope.vendor !== vendor || (actor.installationId && scope.installationId !== actor.installationId)) return unavailable();
      const revision = crypto.randomUUID();
      const envelope = await encryptSlackSecretEnvelope(workspaceRing(loadCredentialKeyring(env), 'pending', env),
        intakeContext(scope, actor.session, expectedRevision, revision), { token });
      return respond(await execute(env, { vendor, actor, kind: 'connect', expectedRevision, scope, revision, envelope }));
    }
    if (method === 'PUT') {
      const parsed = v.safeParse(v.strictObject({ ...expected, method: v.picklist(['api_key', 'subscription']) }), body);
      return parsed.success ? respond(await execute(env, { vendor, actor, kind: 'select', ...parsed.output })) : invalid();
    }
    const kind = c.req.param('action');
    if (vendor !== 'openai') return invalid();
    if (kind === 'start') {
      const parsed = v.safeParse(v.strictObject(expected), body);
      return parsed.success ? respond(await execute(env, { vendor, actor, kind, ...parsed.output })) : invalid();
    }
    if (kind !== 'poll' && kind !== 'complete' && kind !== 'cancel') return invalid();
    const parsed = v.safeParse(v.strictObject({ ...expected, attemptId: id }), body);
    return parsed.success ? respond(await execute(env, { vendor, actor, kind, ...parsed.output })) : invalid();
  } catch { return unavailable(); }
}
