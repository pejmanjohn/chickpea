import type { Context } from 'hono';
import type { AuthPrincipal } from '../auth/types.ts';
import { codexConnection, digest, uuid, type CodexRequest, type CodexResult, type CodexStatus } from '../config/codex-connection.ts';
import { AuthorizationFailed, exchangeDevice, pollDevice, requestDevice, verificationUri } from '../config/codex-protocol.ts';
import { CODEX_PENDING_PREFIX, engineKeyring } from '../config/engine-credential.ts';
import { deploymentServesManyInstallations } from '../config/installation-scope.ts';
import { codexMemberSelector } from '../config/agent-funding-read.ts';
import { connectEngine } from '../sandbox/native/engine-connection.ts';
import { engineSandboxId, parseEngineRoutes } from '../sandbox/native/engine-config.ts';
import { isQaTarget } from '../config/qa-targets.ts';
import { isCloudflareTarget } from '../config/runtime-target.ts';
import { SettingsStoreLogic } from '../config/settings-store.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { tagStateStub } from '../config/state-rpc.ts';
import { IdentityStoreLogic } from '../identity/store.ts';
import { readBoundedRequestBody } from '../security/request-body-limit.ts';
import { loadCredentialKeyring } from '../slack/credential-keyring.ts';
import { decryptSlackSecretEnvelope, encryptSlackSecretEnvelope } from '../slack/secret-envelope.ts';
import { openStateDb, resolveStateDbPath } from '../state/node-state-db.ts';

export interface CodexDeviceOptions {
  ready?: (env: PlatformEnv, owner: string) => boolean | Promise<boolean>;
  fetch?: typeof fetch;
}

async function memberReady(env: PlatformEnv, owner: string) {
  const selector = codexMemberSelector(env);
  if (!selector || !parseEngineRoutes(env.CHICKPEA_NATIVE_ENGINES).some(route =>
    route.engine === 'codex' && route.ownerMembershipId === owner)) return false;
  engineKeyring(loadCredentialKeyring(env), env);
  return await connectEngine(env, engineSandboxId('codex-member-readiness')).codexMemberReady?.(owner, selector) === true;
}

async function execute(env: PlatformEnv, request: CodexRequest): Promise<CodexResult> {
  if (isCloudflareTarget()) {
    const result = await tagStateStub(env).codexConnection(request);
    return result.ok ? result.value : { error: 'unavailable' };
  }
  const db = openStateDb(resolveStateDbPath());
  try {
    return codexConnection(db, { identity: new IdentityStoreLogic(db), settings: new SettingsStoreLogic(db) }, env, request);
  } finally {
    db.close();
  }
}

function parse(method: string, bytes: Uint8Array | null) {
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes ?? undefined));
    if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, 'expectedVersion')) return;
    const { expectedVersion, action, attempt } = value as Record<string, unknown>;
    const fields = Object.keys(value).length;
    if (expectedVersion !== null && (typeof expectedVersion !== 'string' || !/^[a-f0-9]{64}$/.test(expectedVersion))) return;
    if (method === 'DELETE') return fields === 1 && expectedVersion ? { action: 'disconnect', expectedVersion } as const : undefined;
    if (!Object.hasOwn(value, 'action')) return;
    if (fields === 2 && action === 'start') return { action, expectedVersion } as const;
    if (fields === 3 && expectedVersion && (action === 'poll' || action === 'cancel') &&
        Object.hasOwn(value, 'attempt') && typeof attempt === 'string' && uuid.test(attempt)) {
      return { action, attempt, expectedVersion } as const;
    }
  } catch { /* Malformed JSON and bad UTF-8 disclose no input. */ }
  return;
}

export async function chatgptConnection(c: Context, principal: AuthPrincipal | undefined, options: CodexDeviceOptions = {}) {
  const env: PlatformEnv = c.env ?? (isCloudflareTarget() ? {} : process.env);
  c.header('Cache-Control', 'no-store');
  const unavailable = () => c.json({ error: 'unavailable' }, 503);
  const invalid = () => c.json({ error: 'invalid_request' }, 400);
  // Only these fields may cross the browser boundary, even with a mixed-build receiver.
  const project = (value: CodexStatus) => {
    const { state, version, pending } = value;
    return value.state === 'connected' ?
      { state, version, pending, createdAt: value.createdAt, updatedAt: value.updatedAt } : { state, version, pending };
  };
  const respond = (result: CodexResult) => {
    if ('error' in result) {
      const codes = { forbidden: 403, conflict: 409, authorization_expired: 410, unavailable: 503 } as const;
      if (Object.hasOwn(codes, result.error)) return c.json({ error: result.error }, codes[result.error]);
    }
    if ('status' in result) return c.json(project(result.status));
    if ('waiting' in result) return c.json({ ...project(result.waiting), nextPollAt: result.nextPollAt, expiresAt: result.expiresAt }, 202);
    return unavailable();
  };
  try {
    if (!principal?.membershipId || !principal.credentialId || principal.machine !== false ||
        principal.authenticatorKind !== 'better_auth' || c.req.raw.headers.has('authorization') ||
        deploymentServesManyInstallations(env)) return c.json({ error: 'forbidden' }, 403);
    if (new URL(c.req.url).search) return invalid();
    const { membershipId, userId, organizationId, credentialId } = principal;
    const actor = { membershipId, userId, organizationId };
    const method = c.req.method;
    if (method === 'GET' || method === 'HEAD') {
      if (c.req.raw.body || Number(c.req.header('content-length') ?? 0) !== 0) return invalid();
      return respond(await execute(env, { kind: 'status', actor }));
    }
    if (method !== 'POST' && method !== 'DELETE') return c.json({ error: 'method_not_allowed' }, 405);
    const bounded = await readBoundedRequestBody(c.req.raw, 8192);
    if (!bounded.ok) return c.json({ error: 'request_too_large' }, 413);
    const input = parse(method, bounded.body);
    if (!input) return invalid();
    const { expectedVersion } = input;
    if (input.action === 'disconnect') return respond(await execute(env, { kind: 'disconnect', actor, expectedVersion: input.expectedVersion }));
    if (input.action !== 'cancel' && (await (options.ready ?? memberReady)(env, membershipId) !== true ||
        (isQaTarget(env.CHICKPEA_ENV_TARGET) && !env.CHICKPEA_ENGINE_MEMBER_KEY_ID))) return unavailable();

    const send = options.fetch ?? fetch;
    const context = (identityId: string, appId: string, deploymentId: string, revision: string) => ({
      purpose: 'engine_subscription', identityClass: 'workspace_installation', identityId, appId, teamId: membershipId,
      deploymentId, revision,
    } as const);
    const session = (installation: string, attempt: string) => digest('codex-device-v1', installation, membershipId, attempt, credentialId);
    if (input.action === 'start') {
      const ring = engineKeyring(loadCredentialKeyring(env), env);
      const result = await execute(env, { kind: 'start', actor, expectedVersion });
      if (!('reservation' in result)) return respond(result);
      const { reservation } = result;
      const { installationId, attempt, deadline, baseG } = reservation;
      try {
        const { deviceAuthId, userCode, interval } = await requestDevice(send, deadline);
        const revision = crypto.randomUUID();
        const envelope = await encryptSlackSecretEnvelope(ring, context(installationId, 'codex-pending', attempt, revision), {
          deviceAuthId, userCode, sessionDigest: session(installationId, attempt), baseG: baseG ?? 'absent',
          deadline: String(deadline), interval: String(interval),
        });
        const saved = await execute(env, { kind: 'publish', actor, reservation, revision, envelope, interval });
        if (!('waiting' in saved)) {
          await execute(env, { kind: 'abandon', actor, reservation });
          return respond(saved);
        }
        return c.json({ ...project(saved.waiting), attempt, verificationUri, userCode, intervalMs: interval,
          nextPollAt: saved.nextPollAt, expiresAt: saved.expiresAt }, 202);
      } catch (error) {
        await execute(env, { kind: 'abandon', actor, reservation });
        throw error;
      }
    }
    const inspected = await execute(env, { kind: 'inspect', actor, attempt: input.attempt, expectedVersion: input.expectedVersion });
    if (!('checked' in inspected)) return respond(inspected);
    const { checked, row, interval } = inspected;
    const { installationId, attempt, deadline, baseG } = checked;
    const full = loadCredentialKeyring(env);
    const ring = input.action === 'cancel' ? full : engineKeyring(full, env);
    if (row.key !== CODEX_PENDING_PREFIX + membershipId || row.contextId !== input.attempt ||
        attempt !== input.attempt || !uuid.test(row.revision)) return unavailable();
    const fields = await decryptSlackSecretEnvelope(ring, context(installationId, 'codex-pending', attempt, row.revision), row.envelope);
    if (fields.sessionDigest !== session(installationId, attempt)) return c.json({ error: 'forbidden' }, 403);
    if (fields.baseG !== (baseG ?? 'absent') || fields.deadline !== String(deadline) ||
        fields.interval !== String(interval) || !fields.deviceAuthId || !fields.userCode) return unavailable();
    const cancel = () => execute(env, { kind: 'cancel', actor, checked });
    if (input.action === 'cancel') return respond(await cancel());
    const elected = await execute(env, { kind: 'poll', actor, checked });
    if (!('proceed' in elected)) return respond(elected);
    const { nextPollAt } = elected;
    const grant = await pollDevice(send, nextPollAt, fields.deviceAuthId, fields.userCode).catch(async error => {
      // A transport failure can wait for the next scheduled browser poll. A terminal answer ends the attempt.
      if (!(error instanceof AuthorizationFailed)) return undefined;
      await cancel();
      throw error;
    });
    if (!grant) return respond(await execute(env, { kind: 'wait', actor, checked, nextPollAt }));
    const allowed = await execute(env, { kind: 'exchange', actor, checked, nextPollAt });
    if (!('exchange' in allowed)) return respond(allowed);
    try {
      const { accessToken, refreshToken, accountId, expiresAt } = await exchangeDevice(send, deadline, grant);
      const generation = crypto.randomUUID();
      const revision = crypto.randomUUID();
      const common = { accountId, expiresAt: String(expiresAt) };
      const access = await encryptSlackSecretEnvelope(ring, context(installationId, 'codex', generation, revision), { accessToken, ...common });
      const refresh = await encryptSlackSecretEnvelope(ring, context(installationId, 'codex-refresh', generation, revision), { refreshToken, ...common });
      const result = await execute(env, { kind: 'commit', actor, checked, active: { generation, revision, expiresAt }, access, refresh });
      if (!('status' in result)) await cancel();
      return respond(result);
    } catch (error) {
      const cleared = await cancel();
      if ('error' in cleared && cleared.error === 'authorization_expired') return respond(cleared);
      throw error;
    }
  } catch (error) {
    return error instanceof AuthorizationFailed ? c.json({ error: 'authorization_failed' }, 502) : unavailable();
  }
}
