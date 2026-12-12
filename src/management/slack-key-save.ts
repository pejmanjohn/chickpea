import type { AuthPrincipal } from '../auth/types.ts';
import type { AppStores, PlatformEnv } from '../config/state-backend.ts';
import { MANAGED_CONNECTOR_CATALOG } from '../connections/catalog/index.ts';
import type { ConnectionReason } from '../connections/connection-reason.ts';
import type { BasicFields } from '../connections/key-sending.ts';
import type { FormKeyParts } from '../slack/ui/key-card.ts';
import type { IdentityStore } from '../identity/types.ts';
import type { SavedKeyCheck } from './setup-wake.ts';
import {
  completeFormAction,
  completeSetupWithReceipt,
  requireCurrentLegacySetupAuthority,
  safeFailureCode,
  SetupCheckFailedError,
  SetupKeyPendingError,
  SetupKeyRejectedError,
  SetupKeyUnconfirmedError,
  type ManagementSetupRoutesOptions,
  type SetupDependencies,
} from './setup-routes.ts';
import type { ManagementSetupRecord } from './types.ts';

/**
 * What the form's key came to. `kept`: the connection had a working key, and
 * keeps it. `pending`: the connection had none, so the key is saved but
 * unused until it works. `rejected`: its check failed and nothing was saved;
 * the form stays open. `unconfirmed`: an API's check couldn't confirm a key
 * at its bare prefix or in place of a working one; the form closes, and the
 * Agent asks again with a read path. Each failure carries its reason.
 */
export type SlackFormKeyOutcome =
  | { kind: 'saved'; check: SavedKeyCheck }
  | { kind: 'pending'; host: string; reason: ConnectionReason }
  | { kind: 'rejected'; host: string; reason: ConnectionReason; kept: boolean }
  | { kind: 'unconfirmed'; host: string; check: Exclude<SavedKeyCheck, 'ok'>; reason: ConnectionReason; kept: boolean }
  | { kind: 'target_changed' }
  | { kind: 'expired' }
  | { kind: 'access_lost' }
  | { kind: 'not_saved' };

export async function saveSlackFormKey(input: {
  setupOperationId: string;
  slackUserId: string;
  /**
   * The one key the form took, Basic's username and password, which the save
   * composes as the page does, or each key part's value in part order with
   * the layout the form showed, which the page's save checks.
   */
  key: string | BasicFields | FormKeyParts;
  stores: Pick<AppStores, 'management' | 'config' | 'settings' | 'identity' | 'usage'>;
  platformEnv?: PlatformEnv;
  options?: Pick<ManagementSetupRoutesOptions, 'connectionCheck' | 'discoverMcp' | 'identifyMcp'>;
  now?: () => number;
  /**
   * Whether the place the form was submitted still takes its key, asked
   * first, before each request that carries the key to the service, and
   * before each write of it. A web conversation answers false once New chat
   * replaced it or its person no longer passes the chat rule. One refusal
   * ends the submission: nothing more is sent or written.
   */
  stillTaken?: () => Promise<boolean>;
}): Promise<SlackFormKeyOutcome> {
  const now = input.now ?? Date.now;
  let lost = false;
  const { stillTaken } = input;
  const keyFence = stillTaken && {
    taken: async () => {
      if (!lost && !await stillTaken().catch(() => false)) lost = true;
      return !lost;
    },
    lost: () => lost,
  };
  const dependencies: SetupDependencies = {
    ...input.stores,
    catalog: MANAGED_CONNECTOR_CATALOG,
    ...(input.platformEnv ? { platformEnv: input.platformEnv } : {}),
    ...(keyFence ? { keyFence } : {}),
  };
  const setup = await dependencies.management.getSetup(input.setupOperationId, now());
  const field = setup?.target.formFields?.[0];
  if (!setup || setup.status !== 'pending' || setup.target.form !== 'slack' || !field ||
      (setup.action !== 'api_credential' && setup.action !== 'mcp_credentials')) {
    return { kind: 'expired' };
  }
  const principal = await slackSetupPrincipal(input.stores.identity, setup, input.slackUserId);
  if (!principal) return { kind: 'access_lost' };
  try {
    await requireCurrentLegacySetupAuthority(principal, setup, dependencies);
  } catch {
    return { kind: 'access_lost' };
  }
  if (keyFence && !await keyFence.taken()) return { kind: 'access_lost' };
  let result: Awaited<ReturnType<typeof completeFormAction>>;
  try {
    const { key } = input;
    const fields = typeof key === 'string'
      ? { [field]: key }
      : 'values' in key
        ? { layout: key.layout, ...Object.fromEntries(key.values.map((value, index) => [`key.${index + 1}`, value])) }
        : { username: key.username, password: key.password };
    result = await completeFormAction(setup, fields, dependencies, input.options ?? {}, now());
  } catch (error) {
    // A refusal by the fence is no finding about the key: no reason reaches the card or the Agent.
    if (lost) return { kind: 'access_lost' };
    if (error instanceof SetupKeyPendingError) return { kind: 'pending', host: error.host, reason: error.reason };
    if (error instanceof SetupKeyRejectedError) {
      return { kind: 'rejected', host: error.host, reason: error.reason, kept: error.kept };
    }
    if (error instanceof SetupKeyUnconfirmedError) {
      return { kind: 'unconfirmed', host: error.host, check: error.check, reason: error.reason, kept: error.kept };
    }
    // Any other failed check, such as an MCP server's 403, 429 or 5xx, saved nothing, and says why.
    if (error instanceof SetupCheckFailedError) {
      return { kind: 'rejected', host: error.reason.evidence.host ?? 'the service', reason: error.reason, kept: error.kept };
    }
    return safeFailureCode(error) === 'target_changed' ? { kind: 'target_changed' } : { kind: 'not_saved' };
  }
  await completeSetupWithReceipt(setup, { ...result, via: 'slack_form' }, {
    slackForm: { userId: principal.userId, membershipId: principal.membershipId },
  }, dependencies, now())
    .catch(() => {
      console.warn('[chickpea] Slack key form saved a key but could not complete its setup');
    });
  return { kind: 'saved', check: setup.action === 'mcp_credentials' ? 'ok' : result.check ?? 'ok' };
}

async function slackSetupPrincipal(
  identity: Pick<IdentityStore, 'resolveSlackIdentity' | 'getMembershipAccessOverlay'>,
  setup: ManagementSetupRecord,
  slackUserId: string,
): Promise<AuthPrincipal | undefined> {
  if (setup.origin.kind !== 'slack') return undefined;
  const { workspaceId } = setup.origin;
  const resolution = await identity.resolveSlackIdentity(workspaceId, slackUserId).catch(() => undefined);
  const membership = resolution?.membership;
  if (!resolution || !membership || membership.status !== 'active' ||
      resolution.binding.slackTeamId !== workspaceId || resolution.binding.slackUserId !== slackUserId ||
      resolution.user.id !== setup.actorUserId || membership.id !== setup.actorMembershipId ||
      membership.organizationId !== setup.organizationId) return undefined;
  const overlay = await identity.getMembershipAccessOverlay(membership.id).catch(() => undefined);
  if (overlay && (overlay.organizationId !== setup.organizationId || overlay.accessStatus !== 'active')) {
    return undefined;
  }
  return {
    userId: resolution.user.id,
    membershipId: membership.id,
    organizationId: membership.organizationId,
    role: membership.role,
    authenticatorKind: 'slack',
    credentialId: `slack:${membership.id}`,
    correlationId: `slack:${workspaceId}:${slackUserId}`,
    machine: false,
  };
}
