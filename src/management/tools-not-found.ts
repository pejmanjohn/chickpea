/**
 * What each door says about the tools a grant named that a connection's
 * first listing didn't reach (toolsPastFirstListing): the grant dropped them,
 * and adding one again by name reads further through the server to find it.
 */
import type { ManagementSetupRecord } from './types.ts';

/**
 * The tools an MCP setup link asked for: a key link's scopes, or a sign-in
 * link's requestedTools, since its scopes are OAuth scopes. Undefined for any
 * other link, and for a sign-in link made before it recorded them.
 */
export function setupRequestedTools(setup: Pick<ManagementSetupRecord, 'action' | 'scopes' | 'target'>): readonly string[] | undefined {
  if (setup.action === 'mcp_credentials') return setup.scopes;
  return setup.action === 'mcp_oauth' ? setup.target.requestedTools : undefined;
}

function phrase(tools: readonly string[]) {
  const one = tools.length === 1;
  return { names: tools.join(', '), was: one ? 'was' : 'were', wasnt: one ? 'wasn\'t' : 'weren\'t', it: one ? 'it' : 'them' };
}

/** The management door's next step: update_connection addTools. */
export function addToolsNote(label: string, tools: readonly string[]): string {
  const { names, wasnt, it } = phrase(tools);
  return `${label} lists more tools than Chickpea read when it was set up, and ${names} ${wasnt} among them, so the Agent can't use ${it} yet. Add ${it} again now: call update_connection with addTools ${JSON.stringify(tools)}, which reads further through ${label}'s tools to find ${it}.`;
}

/** Slack's next step, for the Agent: offer to add them, and Chickpea looks further before proposing. */
export function askAgainInstruction(label: string, tools: readonly string[]): string {
  const { names, was, wasnt, it } = phrase(tools);
  return `${names} ${was} chosen, but ${label} lists more tools than Chickpea read, and ${it === 'it' ? 'it' : 'they'} ${wasnt} among them, so you can't use ${it} yet. Tell the person, and offer to add ${it} again: put ${it} in the server's allowedTools with update_agent, and Chickpea looks further through the server's tools before it proposes the change.`;
}

/** The setup page's sentence for the person who finished it. */
export function askAgainOnPage(label: string, tools: readonly string[]): string {
  const { names, wasnt, it } = phrase(tools);
  return `${label} has more tools than Chickpea read, and ${names} ${wasnt} among them, so your Agent can't use ${it} yet. Ask for ${it} again by name, in Slack or in your coding agent, and Chickpea will look further for ${it}.`;
}
