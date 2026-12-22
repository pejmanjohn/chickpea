import type { Context } from 'hono';
import * as v from 'valibot';
import { permissionForRole } from '../auth/permissions.ts';
import type { AuthPrincipal } from '../auth/types.ts';
import { digest, uuid } from '../config/codex-record.ts';
import { activeCatalogModels } from '../config/model-choices.ts';
import { routeFor, workerSelection, type ModelConnection, type Vendor } from '../config/model-routing.ts';
import { specs } from '../sandbox/native/engine-spec.ts';
import { engineBound, workspaceSubscriptionEnabled } from '../config/installation-admission.ts';
import { validClaudeToken } from '../config/engine-credential.ts';
import { deploymentServesManyInstallations, requireInstallationScope } from '../config/installation-scope.ts';
import { isCloudflareTarget } from '../config/runtime-target.ts';
import { SettingsStoreLogic } from '../config/settings-store.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { tagStateStub } from '../config/state-rpc.ts';
import { attestConnectionAction, intakeContext, leavesSubscription, workspaceConnection, type ConnectionAction, type ConnectionResult } from '../config/workspace-connection.ts';
import { workspaceRing } from '../config/workspace-connection-record.ts';
import { IdentityStoreLogic } from '../identity/store.ts';
import { readBoundedRequestBody } from '../security/request-body-limit.ts';
import { loadCredentialKeyring } from '../slack/credential-keyring.ts';
import { encryptSlackSecretEnvelope } from '../slack/secret-envelope.ts';
import { openStateDb, resolveStateDbPath } from '../state/node-state-db.ts';

function subscriptionOffered(vendor: Vendor, env?: PlatformEnv) {
  return engineBound(env) && !!routeFor(vendor, 'workspace-subscription', env);
}

// Members need the model group, never the browser-only connection response.
export async function subscriptionModels(vendor: Vendor, env: PlatformEnv | undefined,
  read = (): Promise<ModelConnection> => workerSelection(vendor, env)) {
  if (!engineBound(env)) return;
  const hosted = deploymentServesManyInstallations(env);
  if (hosted && vendor !== 'anthropic') return;
  const view = await read().catch(() => undefined);
  if (view?.method !== 'subscription' || !view.revision) return;
  if (hosted) {
    const { warmHostedClaude, hostedClaudeCurrent } = await import('../config/hosted-engine.ts');
    if (view.installationId !== requireInstallationScope(env)?.installationId ||
        !await warmHostedClaude(env) || !hostedClaudeCurrent(env)) return;
  }
  if (!subscriptionOffered(vendor, env)) return;
  const spec = specs[vendor === 'openai' ? 'codex' : 'claude-code'];
  const suggestions = activeCatalogModels(spec.lane, env)
    .map(({ canonical }) => canonical)
    .filter(model => model !== 'openai/gpt-5.5' && spec.pattern.test(model));
  return { source: 'workspace_subscription', configured: view.usable, suggestions };
}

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
  const hosted = deploymentServesManyInstallations(c.env);
  const vendor = c.req.param('id');
  const unavailableRoute = () => c.json({ error: 'not_found' }, 404);
  const enabled = () => workspaceSubscriptionEnabled(c.env, 'anthropic');
  const mayLeave = c.req.path.endsWith('/connection') && (c.req.method === 'DELETE' || c.req.method === 'PUT');
  if (hosted && (vendor !== 'anthropic' || c.req.method === 'POST' || !mayLeave && !await enabled())) return unavailableRoute();
  if (!principal?.credentialId || principal.machine !== false || principal.authenticatorKind !== 'better_auth' ||
      !permissionForRole(principal.role).has('admin.configure') || c.req.raw.headers.has('authorization')) {
    return c.json({ error: 'forbidden' }, 403);
  }
  if (vendor !== 'openai' && vendor !== 'anthropic') return c.json({ error: 'unknown_provider' }, 404);
  const invalid = () => c.json({ error: 'invalid_request' }, 400);
  const unavailable = () => c.json({ error: 'unavailable' }, 503);
  const respond = (result: ConnectionResult) => {
    if ('error' in result && Object.hasOwn(codes, result.error)) return c.json({ error: result.error }, codes[result.error]);
    if (!('status' in result)) return unavailable();
    const { method, revision, state, pending, ready, nextPollAt, expiresAt, attemptId, verificationUri, userCode } = result.status;
    const subscriptionAvailable = subscriptionOffered(vendor, c.env);
    return c.json({ method, revision, state, subscriptionAvailable, subscriptionConnected: result.status.subscriptionConnected, pending, ready, nextPollAt, expiresAt, attemptId, verificationUri, userCode },
      nextPollAt === undefined ? 200 : 202);
  };
  const disabled = Symbol('disabled');
  try {
    const env: PlatformEnv = c.env ?? (isCloudflareTarget() ? {} : process.env);
    const run = async (action: ConnectionAction) => {
      const result = await execute(env, action);
      if (hosted && (!leavesSubscription(action) || 'error' in result && result.error === 'forbidden') && !await enabled()) throw disabled;
      return result;
    };
    const { membershipId, userId, organizationId, credentialId } = principal;
    const actor = { membershipId, userId, organizationId, session: digest('workspace-session', credentialId),
      installationId: requireInstallationScope(env)?.installationId ?? null };
    // A disabled installation learns nothing from a malformed request.
    if (new URL(c.req.url).search) return hosted && !await enabled() ? unavailableRoute() : invalid();
    const { method } = c.req;
    if (method === 'GET' || method === 'HEAD') return respond(await run({ vendor, actor, kind: 'status' }));
    if (!/^application\/json(?:\s*;|$)/i.test(c.req.header('content-type') ?? '')) {
      return hosted && !await enabled() ? unavailableRoute() : invalid();
    }
    const bounded = await readBoundedRequestBody(c.req.raw, 8192);
    const disabledChoice = hosted && !await enabled();
    if (disabledChoice && (!mayLeave || !bounded.ok)) return unavailableRoute();
    if (!bounded.ok) return c.json({ error: 'request_too_large' }, 413);
    let body: unknown;
    try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bounded.body ?? undefined)); }
    catch { return disabledChoice ? unavailableRoute() : invalid(); }
    if (method === 'DELETE') {
      const parsed = v.safeParse(v.strictObject(expected), body);
      if (disabledChoice && !parsed.success) return unavailableRoute();
      return parsed.success ? respond(await run({ vendor, actor, kind: 'disconnect', ...parsed.output })) : invalid();
    }
    if (method === 'PUT' && c.req.path.endsWith('/subscription')) {
      const parsed = v.safeParse(v.strictObject({ ...expected, token: v.string() }), body);
      if (vendor !== 'anthropic' || !parsed.success || !validClaudeToken(parsed.output.token)) return invalid();
      const { expectedRevision, token } = parsed.output;
      const result = await run({ vendor, actor, kind: 'prepare', expectedRevision });
      if (!('scope' in result)) return respond(result);
      const { scope } = result;
      if (scope.vendor !== vendor || (actor.installationId && scope.installationId !== actor.installationId)) return unavailable();
      const revision = crypto.randomUUID();
      const envelope = await encryptSlackSecretEnvelope(workspaceRing(loadCredentialKeyring(env), 'pending', env),
        intakeContext(scope, actor.session, expectedRevision, revision), { token });
      if (hosted && !await enabled()) return unavailableRoute();
      return respond(await run({ vendor, actor, kind: 'connect', expectedRevision, scope, revision, envelope }));
    }
    if (method === 'PUT') {
      const parsed = v.safeParse(v.strictObject({ ...expected, method: v.picklist(['api_key', 'subscription']) }), body);
      if (disabledChoice && (!parsed.success || parsed.output.method !== 'api_key')) return unavailableRoute();
      return parsed.success ? respond(await run({ vendor, actor, kind: 'select', ...parsed.output })) : invalid();
    }
    const kind = c.req.param('action');
    if (vendor !== 'openai') return invalid();
    if (kind === 'start') {
      const parsed = v.safeParse(v.strictObject(expected), body);
      return parsed.success ? respond(await run({ vendor, actor, kind, ...parsed.output })) : invalid();
    }
    if (kind !== 'poll' && kind !== 'complete' && kind !== 'cancel') return invalid();
    const parsed = v.safeParse(v.strictObject({ ...expected, attemptId: id }), body);
    return parsed.success ? respond(await run({ vendor, actor, kind, ...parsed.output })) : invalid();
  } catch (error) { return error === disabled ? unavailableRoute() : unavailable(); }
}
