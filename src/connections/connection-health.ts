/**
 * A static key that stops working is noticed once. A turn that gets a 401
 * from an API or MCP connection's saved key reports it here. One confirming
 * check per account per window runs the connection's own check with the
 * saved key, and only a 401 from that check counts. Then, by the rollout
 * variable, Chickpea records it, or demotes the account, pauses the
 * schedules that need it, and DMs the person who can replace the key.
 *
 * The runtime loads this module only after a 401, so Worker startup never
 * pays for it.
 */
import { errorKind } from '../observability/error-facts.ts';
import { resolveConnectionAccountSecret } from '../config/connector-secrets.ts';
import { envValue } from '../config/env-value.ts';
import type { SettingsStore } from '../config/settings-store.ts';
import {
  getConfigStore,
  getIdentityStore,
  getSettingsStore,
  getSlackCredentialResolutionDependencies,
  type PlatformEnv,
} from '../config/state-backend.ts';
import type { ConfigStore } from '../config/store.ts';
import type { ConnectionAccount, ConnectionAccountPolicy } from '../config/types.ts';
import type { IdentityStore, Membership } from '../identity/types.ts';
import { activeOwnerSlackUserIds, sendOwnerDm } from '../slack/credits-ask.ts';
import { resolveSlackPublicUrl } from '../slack/credentials.ts';
import { buildSlackAdminUrl } from '../slack/message-format.ts';
import { clampDisplay, escapeMrkdwn, mrkdwn, plain, slackDateTime } from '../slack/ui/text.ts';
import { connectionCheckUrl, type ConnectionCheckOutcome } from './connection-check.ts';
import { keySendingOf, sendableByThisBuild } from './key-sending.ts';
import { countSchedulesPausedByDemotion, demoteConnectionAccount } from './store.ts';

/**
 * The rollout switch: `act` demotes, pauses and messages; anything else,
 * unset included, only records. A temporary variable: a false positive once
 * paused customers' work (the hours cap), so this ships recording first.
 */
export const CONNECTION_HEALTH_ACTIONS_VARIABLE = 'CHICKPEA_CONNECTION_HEALTH_ACTIONS';

export type ConnectionHealthMode = 'record' | 'act';

export function connectionHealthMode(env: Record<string, unknown> | undefined): ConnectionHealthMode {
  return envValue(env, CONNECTION_HEALTH_ACTIONS_VARIABLE) === 'act' ? 'act' : 'record';
}

export const CONFIRMATION_WINDOW_MS = 5 * 60_000;

/** A turn's 401 from one connection's saved key. Never the key or the answer. */
export interface RejectedCredential {
  workspaceId: string;
  agentId: string;
  /** Whose turn it was; the confirming check runs as them. */
  actorMembershipId: string;
  connectionAccountId: string;
}

/** Who was asked to replace the key, as the failing turn tells it. */
export type KeyReplacer =
  | { kind: 'person'; membershipId: string; name?: string }
  | { kind: 'owners' }
  | { kind: 'nobody' };

export type CredentialHealthOutcome =
  /** Not a ready connection that sends a static key. */
  | { kind: 'ignored' }
  /** The confirming check did not answer 401. */
  | { kind: 'unconfirmed' }
  /** Confirmed, and recorded only. */
  | { kind: 'recorded' }
  /** Confirmed, but another write changed the connection first. */
  | { kind: 'superseded' }
  | { kind: 'demoted'; label: string; pausedSchedules: number; asked: KeyReplacer };

export interface KeyRejectedMessage {
  text: string;
  blocks: Array<Record<string, unknown>>;
}

export interface ConnectionHealthDependencies {
  config: ConfigStore;
  identity: Pick<IdentityStore, 'getMembership' | 'getUser' | 'listMemberships' | 'listExternalIdentities'>;
  mode: ConnectionHealthMode;
  /** The connection's check with its saved key, as the actor's turn would use it. */
  check(rejection: RejectedCredential): Promise<ConnectionCheckOutcome>;
  /** One Slack DM from Chickpea; whether Slack took it. */
  sendDm(workspaceId: string, slackUserId: string, message: KeyRejectedMessage): Promise<boolean>;
  /** The Agent's Connections tab in Admin, when the deployment has a public URL. */
  connectionsUrl(agentId: string): Promise<string | undefined>;
  log(event: Record<string, unknown>): void;
  now(): number;
}

export const KEY_REJECTED_EVENT = 'chickpea.connection_health.key_rejected';
export const KEY_UNCONFIRMED_EVENT = 'chickpea.connection_health.unconfirmed';
export const KEY_MISSING_EVENT = 'chickpea.connection_health.key_missing';

/** What a turn's report of an empty slot needs: no check, since there is no key to send. */
export type MissingKeyDependencies = Pick<ConnectionHealthDependencies, 'config' | 'mode' | 'log' | 'now'> & {
  /** Whether the account's slot holds a key now, read as a turn reads it. */
  keySaved(account: ConnectionAccount): Promise<boolean>;
};

/**
 * One confirming check per account per window, per isolate. Reports inside
 * the window share that check's outcome, so a burst of failing calls makes
 * one check and every call in it reads the same result. The window ends
 * early once the connection changes.
 */
export class CredentialRejectionMonitor {
  private readonly recent = new Map<string, { at: number; outcome: Promise<CredentialHealthOutcome> }>();

  constructor(
    private readonly windowMs = CONFIRMATION_WINDOW_MS,
    private readonly now: () => number = Date.now,
  ) {}

  report(
    rejection: RejectedCredential,
    dependencies: () => Promise<ConnectionHealthDependencies>,
  ): Promise<CredentialHealthOutcome> {
    return this.reportWith(rejection, async () => confirmRejectedCredential(rejection, await dependencies()));
  }

  /** A turn found the account's slot empty. It shares the window of the account's 401 reports. */
  reportMissing(
    missing: RejectedCredential,
    dependencies: () => Promise<MissingKeyDependencies>,
  ): Promise<CredentialHealthOutcome> {
    return this.reportWith(missing, async () => confirmMissingCredential(missing, await dependencies()));
  }

  private reportWith(
    rejection: RejectedCredential,
    confirm: () => Promise<CredentialHealthOutcome>,
  ): Promise<CredentialHealthOutcome> {
    const now = this.now();
    for (const [key, entry] of this.recent) {
      if (now - entry.at >= this.windowMs) this.recent.delete(key);
    }
    const key = `${rejection.workspaceId}/${rejection.connectionAccountId}`;
    const recent = this.recent.get(key);
    if (recent) return recent.outcome;
    const outcome = confirm()
      .catch((error: unknown): CredentialHealthOutcome => {
        console.warn(JSON.stringify({
          event: 'chickpea.connection_health.failed',
          connectionAccountId: rejection.connectionAccountId,
          error: errorKind(error),
        }));
        return { kind: 'unconfirmed' };
      });
    const entry = { at: now, outcome };
    this.recent.set(key, entry);
    // An outcome that changed the connection, or lost to a write that did,
    // describes a revision that is gone. The burst waiting on it still reads
    // it; a 401 after a new key is saved gets its own check.
    void outcome.then(({ kind }) => {
      if ((kind === 'demoted' || kind === 'superseded') && this.recent.get(key) === entry) this.recent.delete(key);
    });
    return outcome;
  }
}

/**
 * Whether Chickpea sends this connection a key of its own: never OAuth, never
 * an optional key, and never a key stored in a shape this build doesn't send.
 */
export function sendsStaticKey(policy: ConnectionAccountPolicy): boolean {
  if (policy.kind === 'managed' || !sendableByThisBuild(policy)) return false;
  const { kind } = keySendingOf(policy);
  if (kind === 'none' || kind === 'oauth') return false;
  return policy.kind === 'api' || policy.authMode === 'bearer' || policy.credentialOptional !== true;
}

/**
 * A turn found a ready account's slot empty, so its connection was left out.
 * Nothing is sent to confirm it: there is no key to send. Record mode logs it;
 * act mode turns the connection off with the reason `key_missing` and pauses
 * the schedules that need it. Only a turn reports this, never a check.
 */
export async function confirmMissingCredential(
  missing: RejectedCredential,
  dependencies: MissingKeyDependencies,
): Promise<CredentialHealthOutcome> {
  const { config, mode } = dependencies;
  const account = (await config.listConnectionAccounts(missing.workspaceId))
    .find(({ id }) => id === missing.connectionAccountId);
  if (!account || account.lifecycle !== 'ready' || !sendsStaticKey(account.policy)) return { kind: 'ignored' };
  if (await dependencies.keySaved(account)) return { kind: 'unconfirmed' };
  const fields = {
    workspaceId: missing.workspaceId,
    agentId: missing.agentId,
    connectionAccountId: account.id,
    connection: account.policy.kind,
    code: 'key_missing',
    mode,
  };
  if (mode === 'record') {
    const schedules = await countSchedulesPausedByDemotion(config, account);
    dependencies.log({ event: KEY_MISSING_EVENT, ...fields, action: 'would_demote', schedules });
    return { kind: 'recorded' };
  }
  const demoted = await demoteConnectionAccount(config, account, { code: 'key_missing', at: dependencies.now() });
  if (!demoted) {
    dependencies.log({ event: KEY_MISSING_EVENT, ...fields, action: 'superseded' });
    return { kind: 'superseded' };
  }
  dependencies.log({
    event: KEY_MISSING_EVENT, ...fields, action: 'demoted', schedules: demoted.pausedSchedules,
    ...(demoted.pauseFailed ? { schedulePause: 'failed' } : {}),
  });
  return { kind: 'demoted', label: account.label, pausedSchedules: demoted.pausedSchedules, asked: { kind: 'nobody' } };
}

export async function confirmRejectedCredential(
  rejection: RejectedCredential,
  dependencies: ConnectionHealthDependencies,
): Promise<CredentialHealthOutcome> {
  const { config, mode } = dependencies;
  const account = (await config.listConnectionAccounts(rejection.workspaceId))
    .find(({ id }) => id === rejection.connectionAccountId);
  if (!account || account.lifecycle !== 'ready' || !sendsStaticKey(account.policy)) return { kind: 'ignored' };
  const checked = await dependencies.check(rejection);
  const status = 'status' in checked ? checked.status : undefined;
  const fields = {
    workspaceId: rejection.workspaceId,
    agentId: rejection.agentId,
    connectionAccountId: account.id,
    connection: account.policy.kind,
    code: checked.kind === 'ok' ? 'ok' : checked.reason?.code ?? checked.kind,
    ...(status === undefined ? {} : { status, checkedAt: checkedAt(account.policy, checked) }),
    mode,
  };
  if (checked.kind === 'ok' || status !== 401) {
    dependencies.log({ event: KEY_UNCONFIRMED_EVENT, ...fields });
    return { kind: 'unconfirmed' };
  }
  if (mode === 'record') {
    const schedules = await countSchedulesPausedByDemotion(config, account);
    dependencies.log({ event: KEY_REJECTED_EVENT, ...fields, action: 'would_demote', schedules });
    return { kind: 'recorded' };
  }
  const demoted = await demoteConnectionAccount(config, account, {
    code: checked.reason?.code === 'needs_sign_in' ? 'needs_sign_in' : 'key_rejected',
    status: 401,
    at: dependencies.now(),
  });
  if (!demoted) {
    dependencies.log({ event: KEY_REJECTED_EVENT, ...fields, action: 'superseded' });
    return { kind: 'superseded' };
  }
  // The connection is off once the demotion lands, so a failed schedule pause
  // still gets its DM; only the count it reports is unknown.
  const { pausedSchedules } = demoted;
  const asked = await askToReplaceKey(account, rejection, pausedSchedules, dependencies);
  dependencies.log({
    event: KEY_REJECTED_EVENT, ...fields, action: 'demoted', schedules: pausedSchedules, asked: asked.kind,
    ...(demoted.pauseFailed ? { schedulePause: 'failed' } : {}),
  });
  return { kind: 'demoted', label: account.label, pausedSchedules, asked };
}

/**
 * Where the confirming check asked: an MCP server's tool list, or an API
 * path. `prefix` is the bare first path prefix, which some services answer
 * 401 whatever the key, so the record soak counts those apart.
 */
function checkedAt(policy: ConnectionAccountPolicy, checked: ConnectionCheckOutcome): 'tools_list' | 'prefix' | 'path' {
  if (policy.kind !== 'api' || !('url' in checked)) return 'tools_list';
  return checked.url === connectionCheckUrl(policy) ? 'prefix' : 'path';
}

interface Person {
  membershipId: string;
  slackUserId: string;
  name?: string;
}

/**
 * The person who can replace the key: a personal connection's owner, or the
 * team connection's creator while they are still an Owner or Admin. Core
 * keeps no record of who saved a key, and only an Owner or Admin can
 * replace a team key. Without one, or when their DM fails, the Owners.
 */
async function askToReplaceKey(
  account: ConnectionAccount,
  rejection: RejectedCredential,
  pausedSchedules: number,
  dependencies: ConnectionHealthDependencies,
): Promise<KeyReplacer> {
  const agentName = await dependencies.config.getAgent(rejection.agentId).then(({ name }) => name, () => 'This Agent');
  const message = keyRejectedMessage({
    service: account.label,
    host: connectionHost(account.policy),
    agentName,
    at: dependencies.now(),
    pausedSchedules,
    url: await dependencies.connectionsUrl(rejection.agentId).catch(() => undefined),
  });
  const send = (slackUserId: string) =>
    dependencies.sendDm(rejection.workspaceId, slackUserId, message).catch(() => false);
  const person = await replacer(account, rejection.workspaceId, dependencies.identity).catch(() => undefined);
  if (person && await send(person.slackUserId)) {
    return { kind: 'person', membershipId: person.membershipId, ...(person.name ? { name: person.name } : {}) };
  }
  const owners = (await activeOwnerSlackUserIds(dependencies.identity, rejection.workspaceId).catch(() => []))
    .filter((slackUserId) => slackUserId !== person?.slackUserId);
  let reached = 0;
  for (const owner of owners) {
    if (await send(owner)) reached += 1;
  }
  return reached > 0 ? { kind: 'owners' } : { kind: 'nobody' };
}

async function replacer(
  account: ConnectionAccount,
  workspaceId: string,
  identity: ConnectionHealthDependencies['identity'],
): Promise<Person | undefined> {
  const membershipId = account.ownerKind === 'member' ? account.ownerMembershipId : account.createdByMembershipId;
  if (!membershipId) return undefined;
  const membership = await identity.getMembership(membershipId);
  if (!membership || membership.status !== 'active' || !canReplaceKey(account, membership)) return undefined;
  const user = await identity.getUser(membership.userId);
  if (!user || user.slackTeamId !== workspaceId) return undefined;
  return {
    membershipId: membership.id,
    slackUserId: user.slackUserId,
    ...(user.displayName ? { name: user.displayName } : {}),
  };
}

function canReplaceKey(account: ConnectionAccount, membership: Membership): boolean {
  return account.ownerKind === 'member' || membership.role === 'owner' || membership.role === 'admin';
}

function connectionHost(policy: ConnectionAccountPolicy): string | undefined {
  if (policy.kind === 'api') return policy.allowedHosts[0];
  if (policy.kind !== 'mcp') return undefined;
  try {
    return new URL(policy.url).host;
  } catch {
    return undefined;
  }
}

/** The DM: which service stopped accepting its key, when, with what status, what is paused, and the fix. */
export function keyRejectedMessage(input: {
  service: string;
  host: string | undefined;
  agentName: string;
  at: number;
  pausedSchedules: number;
  url: string | undefined;
}): KeyRejectedMessage {
  const service = clampDisplay(input.service, 80);
  const agent = clampDisplay(input.agentName, 80);
  const answered = input.host ? escapeMrkdwn(input.host) : 'It';
  const paused = input.pausedSchedules === 1
    ? ', and 1 schedule that needs it is paused'
    : input.pausedSchedules > 1 ? `, and ${input.pausedSchedules} schedules that need it are paused` : '';
  const resume = input.pausedSchedules > 0
    ? 'Once a working key is saved, the connection is back and its schedules resume.'
    : 'Once a working key is saved, the connection is back.';
  const where = input.url ? '' : ' Replace it on this Agent\'s Connections tab in Chickpea Admin.';
  return {
    text: `${escapeMrkdwn(service)} stopped accepting its key, so ${escapeMrkdwn(agent)} can't use it. Replace the key to turn it back on.`,
    blocks: [
      {
        type: 'section',
        text: mrkdwn(`*${escapeMrkdwn(service)}* stopped accepting its key. ${answered} answered HTTP 401 when ` +
          `${escapeMrkdwn(agent)} used it ${slackDateTime(input.at)}, and again when Chickpea checked.`),
      },
      {
        type: 'section',
        text: mrkdwn(`Until the key is replaced, ${escapeMrkdwn(agent)} can't use ${escapeMrkdwn(service)}${paused}.${where}`),
      },
      ...(input.url
        ? [{
            type: 'actions',
            elements: [{ type: 'button', text: plain('Replace key'), url: input.url, style: 'primary' }],
          }]
        : []),
      { type: 'context', elements: [mrkdwn(resume)] },
    ],
  };
}

/**
 * What the failing turn reads after a demotion: what changed, who was asked,
 * and what to tell the person. Flue cuts an unavailable MCP server's reason
 * at 300 characters, so this stays under that. A burst shares one outcome
 * across turns, so "you" is worked out for the turn that reads it.
 */
export function demotedNote(
  outcome: Extract<CredentialHealthOutcome, { kind: 'demoted' }>,
  actorMembershipId: string,
): string {
  const paused = outcome.pausedSchedules === 0
    ? ''
    : outcome.pausedSchedules === 1
      ? ' and paused 1 schedule that uses it'
      : ` and paused ${outcome.pausedSchedules} schedules that use it`;
  const asked = outcome.asked;
  const who = asked.kind === 'person'
    ? asked.membershipId === actorMembershipId ? 'The person you are talking to' : asked.name ? clampDisplay(asked.name, 40) : 'The person who set it up'
    : asked.kind === 'owners' ? 'The workspace Owners' : undefined;
  const ask = who
    ? `${who} got a Slack DM to replace the key. Tell the person it is unavailable until then and who was asked; don't retry.`
    : 'No one could be messaged. Tell the person it is unavailable until an Owner or Admin replaces the key in Chickpea Admin.';
  return `${clampDisplay(outcome.label, 40)} rejected its saved key twice (HTTP 401), so Chickpea turned it off${paused}. ${ask}`;
}

const monitor = new CredentialRejectionMonitor();

/** The runtime's report of a ready account whose slot held no key. */
export function reportMissingCredential(
  missing: RejectedCredential,
  env: PlatformEnv | undefined,
): Promise<CredentialHealthOutcome> {
  return monitor.reportMissing(missing, async () => {
    const dependencies = runtimeDependencies(env);
    const settings = getSettingsStore(env);
    return {
      ...dependencies,
      keySaved: async (account) => await resolveConnectionAccountSecret(account, env, settings) !== undefined,
    };
  });
}

/** The runtime's report of a 401 from a saved key, with this deployment's stores and Slack. */
export function reportRejectedCredential(
  rejection: RejectedCredential,
  env: PlatformEnv | undefined,
): Promise<CredentialHealthOutcome> {
  return monitor.report(rejection, async () => runtimeDependencies(env));
}

/**
 * What a turn reads after a 401 from a saved key while Chickpea only records
 * it: where the person replaces a key that stopped working. Flue cuts an
 * unavailable MCP server's reason at 300 characters, so this stays under it.
 */
export const REPLACE_KEY_NOTE = 'The service answered HTTP 401 to this connection\'s saved key. If the key stopped working, it is replaced with Replace key on this Agent\'s Connections tab in Chickpea Admin, or in Slack with the Replace key button request_setup posts. Never ask for a key in chat.';

/** How long a failing request waits in act mode for the check to settle, well inside Flue's 30 s request timeout. */
export const NOTE_WAIT_MS = 10_000;

/**
 * Report a turn's 401 and return what the turn should read. Record mode
 * changes nothing about the connection, so the request does not wait for the
 * check: the turn reads where a key that stopped working is replaced, so it
 * never invents a path. In act mode it waits at most NOTE_WAIT_MS and reads a
 * note after a demotion, else nothing. A slower check still demotes and sends
 * the DM, but no turn reads the note.
 */
export function noteForRejectedCredential(
  rejection: RejectedCredential,
  env: PlatformEnv | undefined,
): Promise<string | undefined> {
  return noteFor(reportRejectedCredential(rejection, env), connectionHealthMode(env), rejection.actorMembershipId);
}

export async function noteFor(
  outcome: Promise<CredentialHealthOutcome>,
  mode: ConnectionHealthMode,
  actorMembershipId: string,
  waitMs = NOTE_WAIT_MS,
): Promise<string | undefined> {
  if (mode === 'record') return REPLACE_KEY_NOTE;
  const settled = await settledWithin(outcome, waitMs);
  return settled?.kind === 'demoted' ? demotedNote(settled, actorMembershipId) : undefined;
}

async function settledWithin<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

function runtimeDependencies(env: PlatformEnv | undefined): ConnectionHealthDependencies {
  const config = getConfigStore(env);
  const settings: SettingsStore = getSettingsStore(env);
  const identity = getIdentityStore(env);
  return {
    config,
    identity,
    mode: connectionHealthMode(env),
    now: Date.now,
    log: (event) => console.info(JSON.stringify(event)),
    check: async (rejection) => (await import('../management/discovery.ts')).testManagedConnection({
      agentId: rejection.agentId,
      connectionId: rejection.connectionAccountId,
      actor: { workspaceId: rejection.workspaceId, actorMembershipId: rejection.actorMembershipId },
      failedRenewal: 'retire',
      config,
      identity,
      settings,
      ...(env ? { env } : {}),
    }),
    sendDm: async (workspaceId, slackUserId, message) => {
      const { resolveSlackInstallationExecutionContext } = await import('../slack/installation-execution.ts');
      const { client } = await resolveSlackInstallationExecutionContext(workspaceId, env, {
        config,
        settings,
        credentialDependencies: getSlackCredentialResolutionDependencies(env),
      });
      return sendOwnerDm(client, slackUserId, message);
    },
    connectionsUrl: async (agentId) => {
      const url = buildSlackAdminUrl(await resolveSlackPublicUrl(env, settings), { agentId });
      if (!url) return undefined;
      const connections = new URL(url);
      connections.searchParams.set('tab', 'connections');
      return connections.href;
    },
  };
}
