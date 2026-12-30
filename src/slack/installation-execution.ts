import { NamedError } from '../core-error.ts';
import { slackCode } from '../observability/error-facts.ts';
import { CREDENTIAL_KEYRING_UNAVAILABLE, isCredentialKeyringUnavailable } from './credential-keyring.ts';
import type { WebClient } from '@slack/web-api';

import type { ConfigStore } from '../config/store.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import type { PlatformEnv } from '../config/state-backend.ts';
import { getConfigStore, getSettingsStore, getWebChatStore } from '../config/state-backend.ts';
import type { WebChatStore } from '../web-chat/types.ts';
import { bindWebConversation } from './web-conversation-binding.ts';
import { isWebConversationId } from './web-conversation-id.ts';
import { WEB_TURN_REFUSED_REASON } from './web-conversation-support.ts';
import type { WorkspaceInstallation } from '../config/types.ts';
import {
  isTransientSlackApiError,
  slackConversationsInfo,
  slackIdentityAuthTest,
} from './credentials.ts';
import { slackInstallationCredentialId } from './hosted-slack-app.ts';
import {
  resolveSlackInstallationCredentials,
  type SlackCredentialResolutionDependencies,
} from './installation-credentials.ts';
import { sharesSlackAppReadBudget } from './read-budget.ts';
import { createSlackWebClient } from './web-client.ts';
import { SlackTransportError } from './transport/types.ts';
import { GatewayDeploymentClient } from './gateway/client.ts';
import { loadCredentialKeyring } from './credential-keyring.ts';
import { resolveChickpeaGatewayUrl } from './gateway/runtime.ts';
import { createGatewaySlackWebClient } from './gateway/web-client.ts';
import { sha256HexNode } from '../security/digest.ts';
import type { NormalizedSlackTurn } from './types.ts';
import type { SlackSpeaker } from './speaker.ts';
import { slackTurnSurface } from './thread-key.ts';

type MaybePromise<T> = T | Promise<T>;

interface SlackInstallationReader {
  getWorkspaceInstallation(
    workspaceId: string,
  ): MaybePromise<WorkspaceInstallation | undefined>;
}

export interface SlackInstallationExecutionContext {
  workspaceId: string;
  transportMode: 'direct' | 'gateway';
  /** Whether its reads draw on a shared app's budget (sharesSlackAppReadBudget). */
  sharedAppReads: boolean;
  botToken?: string;
  botUserId: string;
  /** The verified main bot when the Agent's own app is speaking. Address matching only. */
  installationBotUserId?: string;
  displayName?: string;
  client: WebClient;
  /** The installation's `agentApps`: false only when no Agent here has a Slack app record. */
  agentApps?: boolean;
  /**
   * On a context an executor resolved for a web conversation: whether a turn
   * there may still run, by the whole chat rule (authorizeWebTurn). A web
   * turn's admission is not trusted across New chat, a member's removal, or
   * any change to what the rule reads.
   */
  authorizeWebTurn?: (turn: WebTurnIdentity) => Promise<'allowed' | 'denied' | 'unavailable'>;
  /** Asked as a web turn's dispatch is sent: its generation is live, on the authority `authorizeWebTurn` allowed. */
  confirmWebTurn?: (expected?: WebTurnIdentity & { agentId: string }) => Promise<boolean>;
}

/** Whose turn a web turn is: what its authorization reads of it. */
export type WebTurnIdentity = Pick<NormalizedSlackTurn, 'workspaceId' | 'channelId' | 'userId' | 'actorMembershipId'>;

/** Only these fields cross from the job to the Web Chat confirmation. */
export function webTurnSubject({ workspaceId, channelId, userId, actorMembershipId }: WebTurnIdentity, agentId: string) {
  return actorMembershipId ? Object.freeze({ workspaceId, channelId, userId, actorMembershipId, agentId }) : undefined;
}

/** The Agent a run answers as, and the speaker its admission stored (absent on older rows). */
export interface SlackRunSpeaker {
  agentId: string;
  speaker?: SlackSpeaker;
}

/** Resolves an installation's context before any binding: what credential caching and speaker selection wrap. */
export type SlackInstallationContextResolver = (
  workspaceId: string,
  /** The run's Agent and speaker; a run whose speaker is its Agent's own bot answers as that bot. */
  run?: SlackRunSpeaker,
) => Promise<SlackInstallationExecutionContext>;

export type SlackInstallationExecutionResolver = (
  workspaceId: string,
  run: SlackRunSpeaker | undefined,
  /**
   * The channel id of the conversation the caller serves, or null when it
   * serves none. Only a resolver made by withWebConversationBinding reads
   * it, after the context is resolved, so no cache or speaker selection
   * ever sees it.
   */
  channelId: string | null,
) => Promise<SlackInstallationExecutionContext>;

/** A turn job's run, as its resolver takes it. */
export function turnJobRunSpeaker(job: { turn: NormalizedSlackTurn; assignment: { agentId: string } }): SlackRunSpeaker {
  return { agentId: job.assignment.agentId, ...(job.turn.speaker ? { speaker: job.turn.speaker } : {}) };
}

/**
 * A turn job's run when its stored speaker is its Agent app's own bot, so a
 * repair or relay edits and posts with that bot; undefined for every other
 * run, which keeps the installation's bot as before speakers were stored.
 */
export function ownBotRun(job: {
  turn: Pick<NormalizedSlackTurn, 'speaker'>;
  assignment: { agentId: string };
}): SlackRunSpeaker | undefined {
  const { speaker } = job.turn;
  return speaker?.kind === 'own_bot' ? { agentId: job.assignment.agentId, speaker } : undefined;
}

export type SlackInstallationAccessVerifier = (
  context: SlackInstallationExecutionContext,
  turn: NormalizedSlackTurn,
) => Promise<void>;

export function effectiveTurnSlackInstallationId(turn: NormalizedSlackTurn): string {
  return turn.workspaceId;
}

export function cacheSlackInstallationExecutionContexts(
  resolve: SlackInstallationContextResolver,
): SlackInstallationContextResolver {
  const pending = new Map<string, Promise<SlackInstallationExecutionContext>>();
  return (workspaceId, run) => {
    // A run's speaker can pick another bot, so it is part of the key.
    const key = run ? `${workspaceId}\u0000${run.agentId}\u0000${JSON.stringify(run.speaker ?? null)}` : workspaceId;
    let resolution = pending.get(key);
    if (!resolution) {
      resolution = resolve(workspaceId, run);
      pending.set(key, resolution);
    }
    return resolution;
  };
}

export class SlackInstallationUnavailableError extends NamedError {
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;

  constructor(
    readonly workspaceId: string,
    readonly reasonCode: string,
    options: { retryable?: boolean; retryAfterMs?: number } = {},
  ) {
    super(`Slack installation for ${workspaceId} is unavailable (${reasonCode})`);
    this.retryable = options.retryable ?? isTransientSlackApiError(reasonCode);
    this.retryAfterMs = options.retryAfterMs;
  }
}

export function normalizeSlackInstallationExecutionError(
  error: unknown,
  workspaceId: string,
): SlackInstallationUnavailableError {
  if (error instanceof SlackInstallationUnavailableError) return error;
  return new SlackInstallationUnavailableError(workspaceId, 'installation_resolution_failed', {
    retryable: true,
  });
}

interface SlackInstallationExecutionOptions {
  config?: SlackInstallationReader;
  settings?: SettingsStore;
  credentialDependencies?: SlackCredentialResolutionDependencies;
  gatewayClient?: GatewayDeploymentClient;
  rejectRateLimitedCalls?: boolean;
}

/**
 * The installation's context, bound to `conversation` when that is a web
 * conversation's channel id (bindWebConversation). A caller that does not
 * know its conversation gets the real client, which the wire guard backstops.
 */
export async function resolveSlackInstallationExecutionContext(
  workspaceId: string,
  env?: PlatformEnv,
  options: SlackInstallationExecutionOptions & {
    conversation?: string;
    /** The installation's own store, where the caller holds it; resolved from `env` otherwise. */
    webChat?: WebChatStore;
  } = {},
): Promise<SlackInstallationExecutionContext> {
  return bindWebConversation(
    await resolveInstallationContext(workspaceId, env, options),
    workspaceId,
    options.conversation,
    () => options.webChat ?? getWebChatStore(env),
  );
}

async function resolveInstallationContext(
  workspaceId: string,
  env: PlatformEnv | undefined,
  options: SlackInstallationExecutionOptions,
): Promise<SlackInstallationExecutionContext> {
  const config = options.config ?? getConfigStore(env);
  const installation = await config.getWorkspaceInstallation(workspaceId);
  if (!installation) {
    throw new SlackInstallationUnavailableError(workspaceId, 'installation_unknown');
  }
  if (installation.health === 'revoked') {
    throw new SlackInstallationUnavailableError(workspaceId, 'installation_revoked');
  }
  if (installation.transportMode === 'gateway') {
    return resolveGatewayExecutionContext(installation, env, {
      config,
      ...(options.settings ? { settings: options.settings } : {}),
      ...(options.gatewayClient ? { gatewayClient: options.gatewayClient } : {}),
    });
  }

  let credentials: Awaited<ReturnType<typeof resolveSlackInstallationCredentials>>;
  try {
    credentials = await resolveSlackInstallationCredentials(
      slackInstallationCredentialId(options.credentialDependencies?.env ?? env),
      env,
      options.credentialDependencies ?? options.settings,
    );
  } catch (error) {
    throw new SlackInstallationUnavailableError(
      workspaceId,
      isCredentialKeyringUnavailable(error) ? CREDENTIAL_KEYRING_UNAVAILABLE : 'credential_resolution_failed',
      { retryable: true },
    );
  }
  const { botToken } = credentials;
  if (!botToken) {
    throw new SlackInstallationUnavailableError(workspaceId, 'credentials_missing');
  }
  const auth = await verifiedIdentity(`${workspaceId}:${sha256HexNode(botToken)}`, async () => {
    const result = await slackIdentityAuthTest(botToken);
    if (!result.ok || !result.botUserId || !result.teamId) {
      throw new SlackInstallationUnavailableError(
        workspaceId,
        result.error ?? 'bot_identity_missing',
        result.retryAfterMs === undefined ? {} : { retryAfterMs: result.retryAfterMs },
      );
    }
    return {
      botUserId: result.botUserId,
      teamId: result.teamId,
      ...(result.appId ? { appId: result.appId } : {}),
      ...(result.botName ? { botName: result.botName } : {}),
    };
  });
  if (auth.teamId !== workspaceId || (installation.teamId && installation.teamId !== auth.teamId)) {
    throw new SlackInstallationUnavailableError(workspaceId, 'workspace_mismatch');
  }
  if (installation.appId && auth.appId && installation.appId !== auth.appId) {
    throw new SlackInstallationUnavailableError(workspaceId, 'app_identity_mismatch');
  }
  if (installation.botUserId && installation.botUserId !== auth.botUserId) {
    throw new SlackInstallationUnavailableError(workspaceId, 'bot_identity_mismatch');
  }
  return {
    workspaceId,
    transportMode: 'direct',
    sharedAppReads: sharesSlackAppReadBudget({ transportMode: 'direct', env }),
    botToken,
    botUserId: auth.botUserId,
    ...(auth.botName ? { displayName: auth.botName } : {}),
    client: createSlackWebClient(botToken, { rejectRateLimitedCalls: options.rejectRateLimitedCalls === true }),
    ...(installation.agentApps === undefined ? {} : { agentApps: installation.agentApps }),
  };
}

export const ADMISSION_MEMBERSHIP_TTL_MS = 60_000;

export async function verifySlackInstallationTurnAccess(
  context: SlackInstallationExecutionContext,
  turn: NormalizedSlackTurn,
): Promise<void> {
  if (context.workspaceId !== turn.workspaceId) {
    throw new SlackInstallationUnavailableError(context.workspaceId, 'workspace_mismatch');
  }
  if (isWebConversationId(turn.channelId)) {
    // A context that cannot ask refuses: no web turn runs on admission's word alone.
    const access = await context.authorizeWebTurn?.(turn) ?? 'denied';
    if (access !== 'allowed') {
      throw new SlackInstallationUnavailableError(context.workspaceId, WEB_TURN_REFUSED_REASON, { retryable: access === 'unavailable' });
    }
  }
  if (slackTurnSurface(turn) === 'direct') {
    // A DM or group DM has no membership to ask Slack about: admission already found no bot that can post there.
    if (turn.speaker?.kind === 'unavailable') {
      throw new SlackInstallationUnavailableError(context.workspaceId, 'not_in_channel', { retryable: false });
    }
    return;
  }
  const membership = turn.channelMembership;
  if (membership && membership.botUserId === context.botUserId) {
    const age = Date.now() - membership.verifiedAt;
    if (age >= 0 && age < ADMISSION_MEMBERSHIP_TTL_MS) return;
  }
  if (context.transportMode === 'direct' && context.botToken) {
    const conversation = await slackConversationsInfo(context.botToken, turn.channelId);
    if (
      conversation.ok && conversation.facts?.id === turn.channelId &&
      (conversation.facts.teamId === undefined || conversation.facts.teamId === turn.workspaceId) &&
      conversation.facts.member
    ) return;
    throw new SlackInstallationUnavailableError(
      context.workspaceId,
      conversation.error ?? 'not_in_channel',
      conversation.retryAfterMs === undefined ? {} : { retryAfterMs: conversation.retryAfterMs },
    );
  }
  try {
    const result = await context.client.conversations.info({ channel: turn.channelId });
    const channel = result.channel as Record<string, unknown> | undefined;
    if (!result.ok || !channel || channel.id !== turn.channelId || channel.is_member !== true) {
      throw new SlackInstallationUnavailableError(context.workspaceId, 'not_in_channel');
    }
  } catch (error) {
    if (error instanceof SlackInstallationUnavailableError) throw error;
    throw normalizeSlackInstallationExecutionError(error, context.workspaceId);
  }
}

async function resolveGatewayExecutionContext(
  installation: WorkspaceInstallation,
  env: PlatformEnv | undefined,
  options: {
    config: SlackInstallationReader;
    settings?: SettingsStore;
    gatewayClient?: GatewayDeploymentClient;
  },
): Promise<SlackInstallationExecutionContext> {
  const settings = options.settings ?? getSettingsStore(env);
  const gateway = options.gatewayClient ?? new GatewayDeploymentClient({
    settings,
    config: options.config as ConfigStore,
    keyring: loadCredentialKeyring(env),
    gatewayBaseUrl: resolveChickpeaGatewayUrl(env),
  });
  const binding = await gateway.loadBinding();
  if (!binding || binding.workspaceId !== installation.workspaceId ||
      binding.bindingId !== installation.gatewayBindingId) {
    throw new SlackInstallationUnavailableError(
      installation.workspaceId,
      'gateway_binding_missing',
      { retryable: true },
    );
  }
  const client = createGatewaySlackWebClient(gateway);
  const { botUserId, teamId } = await verifiedIdentity(
    gatewayIdentityKey(installation.workspaceId, binding.bindingId, installation.botUserId),
    async () => {
      let auth: Awaited<ReturnType<typeof client.auth.test>>;
      try {
        auth = await client.auth.test();
      } catch (error) {
        const reasonCode = error instanceof SlackTransportError
          ? error.code
          : 'gateway_unreachable';
        console.error('[chickpea] shared Slack auth.test failed:', slackCode(reasonCode));
        throw new SlackInstallationUnavailableError(
          installation.workspaceId,
          reasonCode,
          {
            retryable: true,
            ...(error instanceof SlackTransportError && error.retryAfterMs !== undefined
              ? { retryAfterMs: error.retryAfterMs }
              : {}),
          },
        );
      }
      return {
        botUserId: typeof auth.user_id === 'string' ? auth.user_id : binding.botUserId,
        teamId: typeof auth.team_id === 'string' ? auth.team_id : binding.workspaceId,
      };
    },
  );
  if (teamId !== installation.workspaceId || botUserId !== installation.botUserId) {
    throw new SlackInstallationUnavailableError(
      installation.workspaceId,
      'gateway_binding_mismatch',
    );
  }
  return {
    workspaceId: installation.workspaceId,
    transportMode: 'gateway',
    sharedAppReads: true,
    botUserId,
    client,
    ...(installation.agentApps === undefined ? {} : { agentApps: installation.agentApps }),
  };
}

/**
 * How long one auth.test vouches for an installation's identity. Every turn
 * attempt resolves its installation (once per TagStateStore drain, once per
 * thread-runner alarm), so a burst of threads verified the same unchanged
 * identity once per turn: on the gateway each auth.test spends one operation
 * of the shared gateway's per-binding window, and on a direct installation it
 * is a Slack round trip before the turn's first visible write. The gateway key
 * carries the workspace, binding and expected bot user, and the direct key a
 * digest of the bot token, so a reinstall, rebinding or rotated token is
 * verified afresh; a revoked token still fails the turn's first real Slack
 * call. Only a successful verification is reused, and the identity checks
 * still run against it on every resolution; a failure is never cached. A
 * thread runner, often in a fresh isolate, starts with the state
 * store's gateway verification when its turn's hand-off carries one.
 */
export const IDENTITY_VERIFICATION_TTL_MS = 60_000;

interface VerifiedIdentity {
  botUserId: string;
  teamId: string;
  appId?: string;
  botName?: string;
}

interface IdentityVerification {
  expiresAt: number;
  identity: Promise<VerifiedIdentity>;
  /** Set once the verification succeeded. */
  verified?: VerifiedIdentity;
}

const identityVerifications = new Map<string, IdentityVerification>();

function gatewayIdentityKey(workspaceId: string, bindingId: string, botUserId: string | undefined): string {
  return `${workspaceId}:${bindingId}:${botUserId ?? ''}`;
}

async function verifiedIdentity(
  key: string,
  verify: () => Promise<VerifiedIdentity>,
  now: () => number = Date.now,
): Promise<VerifiedIdentity> {
  const cached = identityVerifications.get(key);
  if (cached && cached.expiresAt > now()) return cached.identity;
  // Concurrent resolutions share one in-flight auth.test.
  const identity = verify();
  const entry: IdentityVerification = { expiresAt: now() + IDENTITY_VERIFICATION_TTL_MS, identity };
  identityVerifications.set(key, entry);
  try {
    entry.verified = await identity;
    return entry.verified;
  } catch (error) {
    if (identityVerifications.get(key) === entry) identityVerifications.delete(key);
    throw error;
  } finally {
    pruneIdentityVerifications(now());
  }
}

function pruneIdentityVerifications(at: number): void {
  if (identityVerifications.size <= 64) return;
  for (const [candidate, value] of identityVerifications) {
    if (value.expiresAt <= at) identityVerifications.delete(candidate);
  }
}

/**
 * A gateway installation's bot identity as an `auth.test` in this isolate
 * verified it, for the state store to hand a thread runner with a turn: the
 * workspace, the binding the gateway answered for, the bot's user id, and
 * when this isolate stops reusing the answer. These are the bot's own Slack
 * ids, not a credential: the runner still reads its installation and
 * binding itself, keys the reuse by them, and checks the identity against
 * them, and every Slack call it makes is authorized by the gateway as
 * before.
 */
export interface CarriedGatewayIdentity {
  workspaceId: string;
  bindingId: string;
  botUserId: string;
  expiresAt: number;
}

/**
 * This isolate's unexpired verification of a gateway installation's
 * identity, when its answer matched the installation (a mismatch never
 * travels); undefined otherwise.
 */
export function carriedGatewayIdentity(
  installation: Pick<WorkspaceInstallation, 'workspaceId' | 'transportMode' | 'gatewayBindingId' | 'botUserId'> |
    undefined,
  now = Date.now(),
): CarriedGatewayIdentity | undefined {
  if (installation?.transportMode !== 'gateway' || !installation.gatewayBindingId || !installation.botUserId) {
    return undefined;
  }
  const entry = identityVerifications.get(
    gatewayIdentityKey(installation.workspaceId, installation.gatewayBindingId, installation.botUserId),
  );
  if (!entry?.verified || entry.expiresAt <= now ||
      entry.verified.teamId !== installation.workspaceId ||
      entry.verified.botUserId !== installation.botUserId) return undefined;
  return {
    workspaceId: installation.workspaceId,
    bindingId: installation.gatewayBindingId,
    botUserId: entry.verified.botUserId,
    expiresAt: entry.expiresAt,
  };
}

/**
 * Reuse a verification another isolate made (carriedGatewayIdentity) until
 * it expires there, and never longer than one window from now, so a
 * revocation is honored no later than that isolate would honor it. A
 * verification here that lasts at least as long is kept. Anything malformed
 * is ignored, and the next resolution verifies for itself.
 */
export function seedGatewayIdentity(carried: unknown, now = Date.now()): void {
  if (!isCarriedGatewayIdentity(carried)) return;
  const expiresAt = Math.min(carried.expiresAt, now + IDENTITY_VERIFICATION_TTL_MS);
  if (expiresAt <= now) return;
  const key = gatewayIdentityKey(carried.workspaceId, carried.bindingId, carried.botUserId);
  const existing = identityVerifications.get(key);
  if (existing && existing.expiresAt >= expiresAt) return;
  const verified = { botUserId: carried.botUserId, teamId: carried.workspaceId };
  identityVerifications.set(key, { expiresAt, identity: Promise.resolve(verified), verified });
  pruneIdentityVerifications(now);
}

function isCarriedGatewayIdentity(value: unknown): value is CarriedGatewayIdentity {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return ['workspaceId', 'bindingId', 'botUserId'].every((field) =>
    typeof record[field] === 'string' && record[field] !== '') &&
    typeof record.expiresAt === 'number' && Number.isFinite(record.expiresAt);
}

export function resetIdentityVerificationsForTests(): void {
  identityVerifications.clear();
}
