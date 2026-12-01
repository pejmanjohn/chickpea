/**
 * "A tool call the sign-in lacks a scope for": the sign-in got the server's
 * default grant (notes:read), and scoped_write needs notes:write. The call
 * goes out with the sign-in's own token, and its 403 becomes the note the
 * turn reads (src/connections/scope-step-up.ts, as the runtime's MCP fetch
 * uses it). The Agent's request_setup takes the note's addScopes; the person
 * finishes the link; the row reads what that sign-in asked for, then calls
 * both tools again. The server names only notes:write, so asking for it alone
 * would lose notes:read.
 */
import { connectionAccountOAuthRef } from '../../src/config/api-oauth.ts';
import { resolveMcpOAuthAccessToken } from '../../src/config/mcp-oauth.ts';
import { insufficientScopeRefusal } from '../../src/connections/scope-step-up.ts';
import type { ManagementApplyResult } from '../../src/management/types.ts';
import type { Cell, DoorContext } from './doors.ts';
import { AGENT_ID, TARGET_ORIGIN, declineThrough, signInThrough, type DoorFixture } from './harness.ts';
import type { Door, McpScenario } from './scenarios.ts';
import { SCOPED_READ, SCOPED_WRITE } from './target/credentials.ts';

export async function scopeStepUp(door: Door, scenario: McpScenario, { f }: DoorContext, name: string): Promise<Cell> {
  if (door === 'admin') {
    return { outcome: 'unsupported', code: '-', sentence: 'Admin\'s Sign in asks for the connection\'s own scope; the link that adds one comes from the Agent that was refused.' };
  }
  if (door === 'mcp') {
    return { outcome: 'unsupported', code: '-', sentence: 'reconnect_service takes no addScopes yet (U7c, after #889 frees mcp-v5/tools.ts).' };
  }
  const url = TARGET_ORIGIN + scenario.path;
  const account = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ label }) => label === name);
  if (!account) return { outcome: 'refused', code: 'no_account', sentence: 'The door stored no connection.' };

  // The person finishes the sign-in the door started, with the server's default grant.
  const first = await setupLink(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId: account.id });
  if ('outcome' in first) return first;
  const signedIn = await signInThrough(f, first.url);
  if (signedIn.kind !== 'connected') return { outcome: 'refused', code: 'first_sign_in', sentence: signedIn.sentence };

  const refused = await callTool(f, account.id, url, 'scoped_write');
  if (refused.status !== 403) return { outcome: 'refused', code: `write_answered_${refused.status}`, sentence: '(The write was not refused.)' };
  const note = insufficientScopeRefusal(refused.wwwAuthenticate, {
    connectionId: account.id, label: name, tool: 'scoped_write', signIn: true,
  }, new Map());
  if (!note) return { outcome: 'refused', code: 'no_note', sentence: '(The 403 gave the turn no note.)' };
  const addScopes = /addScopes (\[[^\]]*\])/.exec(note)?.[1];
  if (!addScopes) return { outcome: 'refused', code: 'no_add_scopes', sentence: note };

  // The Agent asks for the link the note names. Declined at the provider, it leaves the sign-in in use.
  const target = { kind: 'mcp_connection', agentId: AGENT_ID, connectionId: account.id, addScopes: JSON.parse(addScopes) as string[] };
  const declined = await setupLink(f, target);
  if ('outcome' in declined) return declined;
  await declineThrough(f, declined.url);
  const ended = await f.management.getSetup(declined.setupOperationId);
  if (ended?.failureCode !== 'authorization_cancelled') {
    return { outcome: 'refused', code: `decline_${ended?.failureCode ?? ended?.status ?? 'unknown'}`, sentence: '(The declined sign-in did not end as cancelled.)' };
  }
  const kept = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ id }) => id === account.id);
  if (kept?.lifecycle !== 'ready' || (await callTool(f, account.id, url, 'scoped_read')).status !== 200) {
    return { outcome: 'refused', code: 'decline_broke_connection', sentence: `(After a declined step-up the connection is ${kept?.lifecycle ?? 'gone'}.)` };
  }

  // Accepted, it replaces the sign-in with one that has both scopes.
  const stepUp = await setupLink(f, target);
  if ('outcome' in stepUp) return stepUp;
  const again = await signInThrough(f, stepUp.url);
  const asked = again.authorizationUrl?.searchParams.get('scope') ?? '';
  if (asked !== `${SCOPED_READ} ${SCOPED_WRITE}`) {
    return { outcome: 'refused', code: `asked:${asked || 'nothing'}`, sentence: `${again.failureCode ?? again.kind}: ${again.sentence}` };
  }
  if (again.kind !== 'connected') {
    return { outcome: 'refused', code: 'step_up_sign_in', sentence: `${again.failureCode ?? again.kind}: ${again.sentence}` };
  }

  const [write, read] = [await callTool(f, account.id, url, 'scoped_write'), await callTool(f, account.id, url, 'scoped_read')];
  if (write.status !== 200) return { outcome: 'refused', code: 'still_refused', sentence: note };
  if (read.status !== 200) return { outcome: 'refused', code: 'read_lost', sentence: note };
  const wake = (await f.management.getOutboxForOperation(stepUp.setupOperationId))?.destination;
  const woke = wake?.kind === 'thread' && wake.wake ? ` Wake: ${wake.wake.note.split('\n\n')[0]}` : '';
  return { outcome: 'connected', code: 'stepped_up', sentence: `${note.split('. ')[0]}.${woke}` };
}

/** request_setup from Slack, for the link the person opens. */
async function setupLink(
  f: DoorFixture,
  target: Record<string, unknown>,
): Promise<{ setupOperationId: string; url: string } | Cell> {
  const result = await f.slackTool('apply_workspace_changes', {
    idempotencyKey: `gauntlet-step-up-${crypto.randomUUID()}`,
    operations: [{ itemId: 'setup', kind: 'request_setup', target }],
  } as never, 'sign in again');
  const outcome = result.ok ? (result as { result: ManagementApplyResult }).result.outcomes[0] : undefined;
  if (!outcome?.setupOperationId || !outcome.setupUrl) {
    return { outcome: 'refused', code: outcome?.code ?? 'no_setup', sentence: JSON.stringify(result).slice(0, 300) };
  }
  return { setupOperationId: outcome.setupOperationId, url: outcome.setupUrl };
}

/** One tools/call with the sign-in's current token, as the runtime sends it. */
async function callTool(
  f: DoorFixture,
  connectionAccountId: string,
  url: string,
  tool: string,
): Promise<{ status: number; wwwAuthenticate?: string }> {
  const token = await resolveMcpOAuthAccessToken(
    { ref: connectionAccountOAuthRef(connectionAccountId), serverUrl: url },
    { settings: f.settings, fetchFn: (request, init) => globalThis.fetch(request, init) },
  );
  const response = await globalThis.fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: {} } }),
  });
  await response.body?.cancel();
  const wwwAuthenticate = response.headers.get('www-authenticate') ?? undefined;
  return { status: response.status, ...(wwwAuthenticate ? { wwwAuthenticate } : {}) };
}
