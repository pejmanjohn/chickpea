/**
 * "One key for two hosts, each with its own paths": after a door connects the
 * key, the runtime's own mount (one scope per host) and connection_request
 * read the second host on its path, and refuse the first host on the second
 * host's path before anything is sent. A deployed target has one host, so a
 * live run checks only the refusal.
 */
import { resolveApiConnectionsForTurn } from '../../src/agents/slack-thread.ts';
import { buildConnectionAccess } from '../../src/connections/access.ts';
import { createConnectionRequestTool } from '../../src/connections/request-tool.ts';
import { projectEffectiveApiConnections, resolveEffectiveConnectionAccounts } from '../../src/connections/runtime.ts';
import type { Cell, DoorContext } from './doors.ts';
import { AGENT_ID, SECOND_TARGET_ORIGIN, TARGET_IS_LIVE, TARGET_ORIGIN } from './harness.ts';
import type { ApiScenario } from './scenarios.ts';

interface RequestOutput {
  ok: boolean;
  status?: number;
  reason?: string;
  sent?: boolean;
}

export async function hostScoped(scenario: ApiScenario, context: DoorContext, name: string, cell: Cell): Promise<Cell> {
  const { f } = context;
  const second = scenario.secondHost;
  if (!second) throw new Error('gauntlet: host_scoped needs a second host');
  const account = (await f.config.listConnectionAccounts(f.workspaceId)).find(({ label }) => label === name);
  if (account?.policy.kind !== 'api') return { outcome: 'refused', code: 'no_account', sentence: 'The door said connected but stored no API connection.' };
  if (!account.policy.hostPaths) {
    return { outcome: 'refused', code: 'scope_widened', sentence: 'Saved with every host taking every path prefix.' };
  }
  const actor = { workspaceId: f.workspaceId, actorMembershipId: f.owner.membership.id };
  const connections = projectEffectiveApiConnections(await resolveEffectiveConnectionAccounts({ config: f.config, agentId: AGENT_ID, ...actor }));
  const resolved = await resolveApiConnectionsForTurn(AGENT_ID, connections, undefined, {
    accountContext: { config: f.config, settings: f.settings, identity: f.identity, ...actor },
  });
  const tool = createConnectionRequestTool({
    agentId: AGENT_ID,
    resolveAccess: async () => buildConnectionAccess(resolved, { cloudflare: true, timeoutMs: 60_000 }),
    log: () => undefined,
  });
  const read = async (url: string): Promise<RequestOutput> => {
    const result = await (tool.run as (context: unknown) => Promise<{ output: RequestOutput }>)({
      data: { url }, toolCallId: 'gauntlet_host_scoped', log: { info() {}, warn() {}, error() {} },
    });
    return result.output;
  };

  const crossed = await read(TARGET_ORIGIN + second.readPath);
  if (crossed.ok || crossed.sent !== false || crossed.reason !== 'url_not_allowed') {
    return { outcome: 'refused', code: 'scope_widened', sentence: `The first host took the second host's path: ${JSON.stringify(crossed)}` };
  }
  if (!TARGET_IS_LIVE) {
    const other = await read(SECOND_TARGET_ORIGIN + second.readPath);
    if (!other.ok) {
      return { outcome: 'saved_unverified', code: 'second_host_unread', sentence: `The second host didn't read on its own path: ${JSON.stringify(other)}` };
    }
  }
  return {
    ...cell,
    sentence: `${cell.sentence} ${TARGET_IS_LIVE ? '' : 'The second host read on its own path; '}the first host on that path was refused unsent.`.trim(),
  };
}
