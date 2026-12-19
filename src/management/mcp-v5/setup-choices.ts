import type { z } from 'zod';

import { approvedMetaAdsAccountIds, isMetaAdsMcpConnection } from '../../config/meta-ads-policy.ts';
import { resolveConnectorCatalogPreset } from '../../config/presets.ts';
import type { McpConnectionConfig } from '../../config/types.ts';
import type { ManagementSetupPublicStatus } from '../types.ts';
import type * as schemas from './schemas.ts';

type SetupStatus = z.infer<typeof schemas.getSetupStatusOutput>;
type Chosen = NonNullable<SetupStatus['chosen']>;

/** A done link's connection as get_setup_status reads it. */
export interface DoneSetupConnection {
  connection: NonNullable<SetupStatus['connection']>;
  owner?: 'team' | 'member';
  server?: Pick<McpConnectionConfig, 'allowedTools' | 'toolPolicies' | 'url' | 'presetId'> & { listed: string[] };
  /** The link's toolsNotFound. */
  notFound: readonly string[];
}

/** The links whose setup page asks whose account it is; a sign-in's access is reported beside it. */
const CATALOG_SETUPS: ReadonlySet<ManagementSetupPublicStatus['action']> = new Set(['catalog_connection', 'managed_connection']);

/** get_setup_status's chosen, for a done link: what its page and Chickpea recorded beside what the link asked for. */
export function doneSetupChoices(link: ManagementSetupPublicStatus, done: DoneSetupConnection): Chosen | undefined {
  const { target, receipt } = link;
  // A reconnect locks the owner. Managed connections can request write access in place.
  const asked = CATALOG_SETUPS.has(link.action) && !target.replacement;
  const connected = receipt && 'kind' in receipt && receipt.kind === 'connector_connected' ? receipt : undefined;
  if (link.action === 'managed_connection' && target.replacement && connected) {
    return {
      access: connected.accessLane,
      nextStep: connected.accessLane === 'write'
        ? 'The sign-in allows writes. The Agent kept its tools. Check get_agent and add only the agreed tools with update_connection.'
        : 'The sign-in is read-only. The Agent kept its tools.',
    };
  }
  const { server } = done;
  const accounts = server && isMetaAdsMcpConnection(server) ? approvedMetaAdsAccountIds(server).accountIds : [];
  return setupChoices({
    name: done.connection.name,
    ...(asked && done.owner ? { owner: done.owner } : {}),
    ...(asked && connected && signsIn(link) ? { access: connected.accessLane } : {}),
    ...(accounts.length > 0 ? { accounts } : {}),
    ...(done.connection.kind === 'custom_mcp' && server && target.requestedTools
      ? {
          tools: {
            asked: target.requestedTools,
            // A new connection that named none takes every tool its first listing finds.
            askedAllWhenNone: !target.replacement,
            allowed: server.allowedTools,
            listed: server.listed,
            notFound: done.notFound,
          },
        }
      : {}),
  });
}

/** Whether a catalog link signs in, so its access is the sign-in's: every managed link, and a catalog OAuth sign-in. */
function signsIn(link: ManagementSetupPublicStatus): boolean {
  if (link.action === 'managed_connection') return true;
  const preset = link.target.presetId ? resolveConnectorCatalogPreset(link.target.presetId) : undefined;
  if (!preset || 'managedToolkit' in preset) return false;
  // As get_service tells them apart (services.ts describe): an MCP server's own auth, else its API's.
  if (preset.url !== undefined && preset.auth) return preset.auth.kind === 'oauth';
  return 'api' in preset && preset.api?.oauth !== undefined;
}

/** What a done link's connection is now, beside what the link asked for. */
export interface SetupChoiceFacts {
  /** The connection's name, as get_agent shows it. */
  name: string;
  /** A catalog service's account, when the setup page asked the person which. */
  owner?: 'team' | 'member';
  /** A catalog sign-in's access, as the setup page recorded it. */
  access?: 'read' | 'write';
  /** The ad accounts the person approved for a reviewed service's tools. */
  accounts?: readonly string[];
  /** A custom MCP server's tools: what the link asked for, what is allowed now, and what the server lists. */
  tools?: {
    /** The link's requestedTools; [] names none. */
    asked: readonly string[];
    /** Whether [] in asked means every tool the server lists, as a new connection's first listing takes it. */
    askedAllWhenNone: boolean;
    allowed: readonly string[];
    listed: readonly string[];
    /** Reported as toolsNotFound, with their own next step. */
    notFound: readonly string[];
  };
}

/**
 * What the person chose in Chickpea that the coding agent didn't, and the
 * next step that keeps it: the account and ad accounts they picked on the
 * setup page, and a custom MCP server's tools where they differ from the ones
 * the link asked for. A sign-in's access is stated as what it gives: most
 * setup pages set it themselves. Undefined when there is nothing to say.
 */
export function setupChoices(facts: SetupChoiceFacts): Chosen | undefined {
  const tools = facts.tools && toolChanges(facts.tools);
  const accounts = facts.accounts && facts.accounts.length > 0 ? [...facts.accounts] : undefined;
  const picked = [
    facts.owner && OWNER[facts.owner],
    accounts && (accounts.length === 1 ? 'one ad account for its tools' : `${accounts.length} ad accounts for its tools`),
  ].filter((part): part is string => Boolean(part));
  const changedTools = Boolean(tools?.added || tools?.removed);
  if (picked.length === 0 && !facts.access && !tools) return undefined;
  const sentences = [
    picked.length > 0 ? `On Chickpea's setup page, the person chose ${andList(picked)}.` : '',
    facts.access ? ACCESS[facts.access] : '',
    changedTools && tools
      ? `After you asked, the person chose which ${facts.name} tools this Agent may call: ${tools.allowed} of them, where you asked for ${tools.asked}.`
      : '',
    picked.length > 0 || changedTools ? 'Keep what they chose, and ask them before you change it.' : '',
    tools?.notListed ? notListedSentence(facts.name, tools.notListed) : '',
  ].filter(Boolean);
  return {
    ...(facts.owner ? { owner: facts.owner } : {}),
    ...(facts.access ? { access: facts.access } : {}),
    ...(accounts ? { accounts } : {}),
    ...(tools ? { tools } : {}),
    nextStep: sentences.join(' '),
  };
}

const OWNER = { team: 'a team account', member: 'their own account' } as const;
const ACCESS = { write: 'Its sign-in lets this Agent read and write.', read: 'Its sign-in lets this Agent only read.' } as const;

/**
 * The asked tools against the allowed ones, or undefined when they match. A
 * tool asked for that the server doesn't list was dropped by its listing,
 * not by the person; one the listing didn't reach is in toolsNotFound.
 */
function toolChanges(tools: NonNullable<SetupChoiceFacts['tools']>): Chosen['tools'] {
  const asked = tools.asked.length === 0 && tools.askedAllWhenNone ? tools.listed : tools.asked;
  const askedSet = new Set(asked);
  const allowed = new Set(tools.allowed);
  const listed = new Set(tools.listed);
  const notFound = new Set(tools.notFound);
  const added = [...allowed].filter((name) => !askedSet.has(name));
  const dropped = [...askedSet].filter((name) => !allowed.has(name) && !notFound.has(name));
  const removed = dropped.filter((name) => listed.has(name));
  const notListed = dropped.filter((name) => !listed.has(name));
  if (added.length + removed.length + notListed.length === 0) return undefined;
  return {
    asked: askedSet.size,
    allowed: allowed.size,
    ...(added.length > 0 ? { added } : {}),
    ...(removed.length > 0 ? { removed } : {}),
    ...(notListed.length > 0 ? { notListed } : {}),
  };
}

function notListedSentence(name: string, tools: readonly string[]): string {
  const one = tools.length === 1;
  return `${andList(tools)}, which you asked for, ${one ? 'isn\'t' : 'aren\'t'} among the tools ${name} lists, so this Agent can't call ${one ? 'it' : 'them'}. Check ${one ? 'its name' : 'their names'} with test_connection toolSearch.`;
}

function andList(parts: readonly string[]): string {
  if (parts.length <= 2) return parts.join(' and ');
  return `${parts.slice(0, -1).join(', ')}, and ${parts.at(-1)}`;
}
