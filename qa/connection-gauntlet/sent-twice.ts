/**
 * "connect_service sent twice with one key": a coding agent sends the same
 * call again, as Codex did in 4 of 5 G1 runs (G1 finding 5). The person
 * opens the link the agent's message names, the second one, and enters the
 * key there. The row passes when the call kept one live link (the first,
 * never opened, is cancelled), the key works through the second, and the
 * first link reads done once the connection is ready, so an agent waiting on
 * it stops. The coding agent's next step is the sentence. It is a management
 * MCP row: the other doors make no link a client could ask for twice.
 */
import type { Cell, DoorContext } from './doors.ts';
import { AGENT_ID, TARGET_ORIGIN, useSetupLink } from './harness.ts';
import type { Door, McpScenario } from './scenarios.ts';

export async function sentTwice(door: Door, scenario: McpScenario, { f }: DoorContext, name: string): Promise<Cell> {
  if (door !== 'mcp') return { outcome: 'n/a', code: '-', sentence: 'A management MCP call sent twice is an MCP row.' };
  const { auth } = scenario;
  if (auth.kind !== 'bearer') return { outcome: 'n/a', code: '-', sentence: 'The row needs a bearer key.' };
  const version = (await f.mcpTool('get_agent', { agentId: AGENT_ID })).structuredContent?.version;
  const call = async () => (await f.mcpTool('connect_service', {
    agentId: AGENT_ID, custom: { kind: 'mcp', name, url: TARGET_ORIGIN + scenario.path, auth: 'key' }, version, idempotencyKey: 'gauntlet-twice',
  })).structuredContent;
  const first = await call();
  const again = await call();
  type Setup = { url: string; setupToken: string } | undefined;
  const [firstLink, link] = [first?.setup as Setup, again?.setup as Setup];
  if (!firstLink || !link) return { outcome: 'refused', code: 'no_setup_link', sentence: JSON.stringify(again ?? first).slice(0, 300) };
  const status = async (setupToken: string) =>
    (await f.mcpTool('get_setup_status', { setupToken })).structuredContent?.status as string | undefined;
  const firstBefore = await status(firstLink.setupToken);
  const field = (await f.management.getSetup(link.setupToken))?.target.formFields?.[0] ?? 'credential';
  const page = await useSetupLink(f, link.url, { [field]: auth.key });
  const [firstAfter, linkAfter] = [await status(firstLink.setupToken), await status(link.setupToken)];
  const sentence = `${String(again?.nextStep)} [first link: ${firstBefore} then ${firstAfter}; second: ${linkAfter}; page: ${page.sentence}]`;
  if (page.kind !== 'saved') return { outcome: 'refused', code: ('failureCode' in page ? page.failureCode : undefined) ?? page.kind, sentence };
  const oneLive = firstLink.setupToken !== link.setupToken && firstBefore === 'cancelled';
  const settled = firstAfter === 'done' && linkAfter === 'done';
  return {
    outcome: 'connected',
    code: oneLive && settled ? 'one_live_link' : !oneLive ? 'two_live_links' : 'first_link_stale',
    sentence,
  };
}
