/**
 * A custom API sign-in's check (management/discovery.ts loads this on first
 * use, so Worker startup never pays for it): a token by the same renewal a
 * turn uses, then one read with it. A check passes no demotion, so a refusal
 * from the token endpoint, or an expired sign-in, changes nothing; a token it
 * gets is stored, as a sign-in needs.
 */
import { customSignInGrant } from '../config/api-oauth-custom-policy.ts';
import type { ConnectionAccount } from '../config/types.ts';
import { apiCheckRequest, checkConnection, connectionCheckUrl, type ApiConnectionCheck } from '../connections/connection-check.ts';
import { isActiveConnectionActor } from '../connections/runtime.ts';
import { assertPathInsideConnection, type TestManagedConnectionInput } from './discovery.ts';

export async function checkCustomSignIn(
  input: TestManagedConnectionInput,
  account: ConnectionAccount,
): Promise<ApiConnectionCheck | { kind: 'inconclusive'; detail: string }> {
  const { policy } = account;
  if (policy.kind !== 'api') {
    return { kind: 'inconclusive', detail: 'This version of Chickpea can\'t sign in with this connection yet, so nothing was sent.' };
  }
  if (account.lifecycle !== 'ready') {
    return { kind: 'inconclusive', detail: 'This connection is not ready for this Agent. Finish its setup, then test it again.' };
  }
  if (input.path !== undefined) assertPathInsideConnection(policy, input.path);
  const { actor } = input;
  const current = async () => {
    if (!(await isActiveConnectionActor({ identity: input.identity, ...actor }))) return undefined;
    return (await input.config.listConnectionAccounts(actor.workspaceId)).find(({ id }) => id === account.id);
  };
  const [custom, reasons] = await Promise.all([import('../config/api-oauth-custom.ts'), import('../connections/connection-reason.ts')]);
  const url = connectionCheckUrl(policy, apiCheckRequest(policy, '', input.path).path) ?? '';
  let token: string;
  try {
    token = await custom.resolveCustomApiAccessToken({ account: current }, {
      settings: input.settings,
      // A check that runs as on Workers sends through the platform fetch, as its read does.
      ...(input.connectionCheck?.cloudflare ? { fetchFn: (request, init) => globalThis.fetch(request, init) } : {}),
    });
  } catch (error) {
    if (!(error instanceof custom.CustomApiTokenError)) throw error;
    const reason = reasons.customTokenFailureReason(error, account.label, customSignInGrant(policy) === 'authorization_code');
    const kind = error.failure === 'client_rejected' || error.failure === 'sign_in_expired' || error.failure === 'not_renewable'
      ? 'key_rejected' as const
      : error.failure === 'grant_refused' ? 'not_permitted' as const
      : error.failure === 'unavailable' && error.evidence.error === undefined ? 'unreachable' as const
      : 'inconclusive' as const;
    return { kind, url, detail: reason.summary, reason, ...(error.evidence.status ? { status: error.evidence.status } : {}) };
  }
  return checkConnection({
    kind: 'api',
    connection: {
      allowedHosts: policy.allowedHosts,
      pathPrefixes: policy.pathPrefixes,
      headerName: policy.headerName,
      // As a turn sends it (connections/connection-token.ts): "Bearer " when the connection names no prefix.
      headerValuePrefix: policy.headerValuePrefix || 'Bearer ',
      allowedMethods: policy.allowedMethods,
      ...(policy.checkRequest ? { checkRequest: policy.checkRequest } : {}),
    },
    credential: token,
    ...(input.path === undefined ? {} : { path: input.path }),
    authorize: async () => (await current())?.revision === account.revision,
  }, input.connectionCheck);
}
