/**
 * "A tool call the sign-in lacks a scope for": the sign-in got the server's
 * default grant (notes:read), and scoped_write needs notes:write. The call
 * goes out with the sign-in's own token, and its 403 becomes the note the
 * turn reads (src/connections/scope-step-up.ts, as the runtime's MCP fetch
 * uses it). The runtime records the refusal, which lets Slack's link for
 * exactly that scope skip the person's approval; one for a scope no refusal
 * named waits for it. The Agent's request_setup takes the note's addScopes;
 * the person finishes the link; the row reads what that sign-in asked for,
 * then calls both tools again. The server names only notes:write, so asking
 * for it alone would lose notes:read.
 */
import { connectionAccountOAuthRef } from '../../src/config/api-oauth.ts';
import { resolveMcpOAuthAccessToken } from '../../src/config/mcp-oauth.ts';
import { insufficientScopeRefusal, recordScopeChallenge, stepUpOffers } from '../../src/connections/scope-step-up.ts';
import type { ManagementApplyResult } from '../../src/management/types.ts';
import { FIXTURE_NOW } from '../../tests/helpers/management-adapter-fixture.ts';
import type { Cell, DoorContext } from './doors.ts';
import { AGENT_ID, TARGET_ORIGIN, declineThrough, signInThrough, type DoorFixture } from './harness.ts';
import type { Door, McpScenario } from './scenarios.ts';
import { SCOPED_READ, SCOPED_WRITE } from './target/credentials.ts';

export async function scopeStepUp(door: Door, scenario: McpScenario, { f }: DoorContext, name: string): Promise<Cell> {
  if (door === 'admin') {
    return { outcome: 'unsupported', code: '-', sentence: 'Admin\'s Sign in asks for the connection\'s own scope; the link that adds one comes from the Agent that was refused.' };
  }
  const url = TARGET_ORIGIN + scenario.path;
  const account = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ label }) => label === name);
  if (!account) return { outcome: 'refused', code: 'no_account', sentence: 'The door stored no connection.' };
  // Slack's Agent asks with request_setup; a coding agent with reconnect_service, from what the Agent told the person.
  const link = door === 'slack'
    ? (addScopes?: string[]) => slackLink(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId: account.id, ...(addScopes ? { addScopes } : {}) })
    : (addScopes?: string[]) => pluginLink(f, name, addScopes);

  // The person finishes the sign-in the door started, with the server's default grant.
  const first = await link();
  if ('outcome' in first) return first;
  const signedIn = await signInThrough(f, first.url);
  if (signedIn.kind !== 'connected') return { outcome: 'refused', code: 'first_sign_in', sentence: signedIn.sentence };

  const refused = await callTool(f, account.id, url, 'scoped_write');
  if (refused.status !== 403) return { outcome: 'refused', code: `write_answered_${refused.status}`, sentence: '(The write was not refused.)' };
  const note = insufficientScopeRefusal(refused.wwwAuthenticate, {
    connectionId: account.id, label: name, tool: 'scoped_write', credential: 'sign_in',
  }, stepUpOffers());
  if (!note) return { outcome: 'refused', code: 'no_note', sentence: '(The 403 gave the turn no note.)' };
  const addScopes = /addScopes (\[[^\]]*\])/.exec(note)?.[1];
  if (!addScopes) return { outcome: 'refused', code: 'no_add_scopes', sentence: note };
  // Before the runtime records the refusal, Slack holds the step-up for the person's approval and makes no link.
  if (door === 'slack') {
    const held = await slackOutcome(f, { kind: 'mcp_connection', agentId: AGENT_ID, connectionId: account.id, addScopes: JSON.parse(addScopes) });
    if (held?.disposition !== 'confirmation_required' || held.setupUrl) {
      return { outcome: 'refused', code: `unrecorded_${held?.disposition ?? 'no_outcome'}`, sentence: '(A step-up no refusal named was not held for approval.)' };
    }
  }
  // The runtime records what the server named, on the service's clock.
  await recordScopeChallenge(f.settings, account.id, refused.wwwAuthenticate, FIXTURE_NOW);

  // The Agent asks for the link the note names. Declined at the provider, it leaves the sign-in in use.
  const added = JSON.parse(addScopes) as string[];
  const declined = await link(added);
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
  const stepUp = await link(added);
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

/** reconnect_service from a coding agent, for the link the person opens. */
async function pluginLink(
  f: DoorFixture,
  name: string,
  addScopes?: string[],
): Promise<{ setupOperationId: string; url: string } | Cell> {
  const agent = (await f.mcpTool('get_agent', { agentId: AGENT_ID })).structuredContent as { connections?: Array<{ name: string; connectionId: string }> };
  const connectionId = agent.connections?.find((row) => row.name === name)?.connectionId;
  if (!connectionId) return { outcome: 'refused', code: 'no_connection_row', sentence: '(get_agent lists no such connection.)' };
  const result = await f.mcpTool('reconnect_service', { agentId: AGENT_ID, connectionId, ...(addScopes ? { addScopes } : {}) });
  const setup = (result.structuredContent as { setup?: { url?: string; setupToken?: string } } | undefined)?.setup;
  if (result.isError || !setup?.url || !setup.setupToken) {
    return { outcome: 'refused', code: 'no_setup', sentence: JSON.stringify(result.structuredContent ?? result.content).slice(0, 300) };
  }
  return { setupOperationId: setup.setupToken, url: setup.url };
}

/** request_setup from Slack: its outcome. */
async function slackOutcome(f: DoorFixture, target: Record<string, unknown>) {
  const result = await f.slackTool('apply_workspace_changes', {
    idempotencyKey: `gauntlet-step-up-${crypto.randomUUID()}`,
    operations: [{ itemId: 'setup', kind: 'request_setup', target }],
  } as never, 'sign in again');
  return result.ok ? (result as { result: ManagementApplyResult }).result.outcomes[0] : undefined;
}

/** request_setup from Slack, for the link the person opens. */
async function slackLink(
  f: DoorFixture,
  target: Record<string, unknown>,
): Promise<{ setupOperationId: string; url: string } | Cell> {
  const outcome = await slackOutcome(f, target);
  if (!outcome?.setupOperationId || !outcome.setupUrl) {
    return { outcome: 'refused', code: outcome?.code ?? 'no_setup', sentence: JSON.stringify(outcome ?? null).slice(0, 300) };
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
