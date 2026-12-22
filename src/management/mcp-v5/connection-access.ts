import { z } from 'zod';

import { AuthorizationError, canManageOwnedResource } from '../../auth/permissions.ts';
import { ConnectionAccountRevisionConflictError } from '../../config/errors.ts';
import { MAX_MANAGED_RESOURCE_SELECTIONS_PER_KEY, resourceConstraintsUnreadable } from '../../config/types.ts';
import { MANAGED_CONNECTOR_CATALOG } from '../../connections/catalog/index.ts';
import { GoogleFileSaveError } from '../../connections/google-file-picker.ts';
import { MAX_GOOGLE_FILES } from '../../connections/google-files.ts';
import { MAX_NOTION_PAGES, readAgentPageChoice } from '../../connections/notion-pages.ts';
import { ManagedResourceSelectionError } from '../../connections/store.ts';
import { managementActorPrincipal } from '../service.ts';
import { callOperationId, requireVersion } from './changes.ts';
import { fail, versionToken } from './conventions.ts';
import { forManagedAgent, type FiveZeroDeps } from './reads.ts';
import { zAgentId, zIdempotencyKey, zVersion } from './schemas.ts';

const target = z.strictObject({ agentId: zAgentId, connectionId: z.string().min(1).max(191) });
const key = z.string().regex(/^[a-z][A-Za-z0-9]{0,127}$/);
const handle = z.string().min(1).max(2000);
export const readInput = target.extend({
  resourceKey: key.optional(), cursor: handle.optional(),
  offset: z.number().int().nonnegative().optional().describe('Use nextOffset with the same arguments before following nextCursor.'),
  query: handle.optional().describe('Search this Google account by file name or file link. Omit for the current selection.'),
});
export const readOutput = target.extend({
  version: zVersion, kind: z.enum(['pages', 'files', 'resources']),
  mode: z.enum(['all', 'only']).optional(),
  choices: z.array(z.strictObject({
    handle: z.string(), label: z.string(), chosen: z.boolean(), unavailable: z.boolean().optional(),
    byAgent: z.boolean().optional(), kind: z.string().optional(),
  })),
  complete: z.boolean(), nextOffset: z.number().optional(), nextCursor: z.string().optional(),
  resourceKey: z.string().optional(),
  resources: z.array(z.strictObject({
    key: z.string(), label: z.string(), required: z.boolean(), multiple: z.boolean(), selectedCount: z.number(),
  })).optional(),
  canSearch: z.boolean().optional(), alsoReachedThrough: z.array(z.string()).optional(),
  linkRefused: z.string().optional(),
});
const links = z.array(handle).max(MAX_GOOGLE_FILES);
export const writeInput = target.extend({
  version: zVersion.describe('From get_connection_access.'),
  choice: z.union([
    z.strictObject({ kind: z.enum(['pages', 'files']), mode: z.literal('all') }),
    z.strictObject({ kind: z.literal('pages'), mode: z.literal('only'), pages: z.array(z.string().regex(/^page_[0-9a-f]{32}$/)).max(MAX_NOTION_PAGES) }),
    z.strictObject({ kind: z.literal('files'), mode: z.literal('only'), add: links.max(50), remove: links }),
    z.strictObject({
      kind: z.literal('resources'),
      resources: z.array(z.strictObject({ key, handles: z.array(z.string().regex(/^[a-z0-9][a-z0-9_-]{0,127}$/)).max(MAX_MANAGED_RESOURCE_SELECTIONS_PER_KEY) })).min(1).max(32),
    }),
  ]).describe('For pages and resources give the entire selection. For files add or remove Google links. All lifts the limit.'),
  idempotencyKey: zIdempotencyKey,
});

async function access(deps: FiveZeroDeps, input: z.output<typeof target>) {
  const context = await deps.context();
  const { actor, agent, stores } = await forManagedAgent(deps.service.agentReader(context, input.agentId));
  const accounts = stores.connectionAccounts;
  const workspace = (await stores.identity.getOrganization())?.slackTeamId;
  if (!workspace || !accounts) fail('not_allowed', 'Connection settings are unavailable.');
  const account = (await stores.config.listConnectionAccounts(workspace)).find(({ id }) => id === input.connectionId);
  const binding = (await stores.config.listAgentConnectionBindings(agent.id)).find((row) => row.connectionAccountId === input.connectionId);
  if (!binding || !account || account.lifecycle === 'revoked' || account.policy.kind !== 'managed' ||
      account.providerId !== binding.providerId) fail('not_found', 'This Agent has no such managed connection.');
  const principal = managementActorPrincipal(actor);
  if (!canManageOwnedResource(principal, account) ||
      (account.ownerKind === 'member' && account.ownerMembershipId !== actor.membershipId)) {
    fail('not_allowed', 'Only the account owner or a team connection administrator can choose access.');
  }
  if (resourceConstraintsUnreadable(binding)) fail('needs_setup', 'Reconnect this account before choosing access.');
  const connector = MANAGED_CONNECTOR_CATALOG.connector(account.policy.toolkit);
  const kind = connector?.reach === 'notionPages' ? 'pages' as const
    : connector?.reach === 'googleFiles' ? 'files' as const : 'resources' as const;
  if (!connector || connector.providerId !== account.providerId || (kind === 'resources' && !connector.resources?.length)) {
    fail('invalid_input', 'This service has no resource selection.');
  }
  const version = versionToken('access', account.id, account.revision,
    JSON.stringify([actor.organizationId, agent.id, binding.enabled, binding.resourceConstraints]));
  const request = { principal, agentId: agent.id, connectionAccountId: account.id };
  return { actor, agent, context, accounts, account, binding, kind, connector, version, request };
}

function refused(error: unknown): never {
  if (error instanceof AuthorizationError) fail('not_allowed', 'You cannot choose access for this connection.');
  if (error instanceof ConnectionAccountRevisionConflictError ||
      (error instanceof ManagedResourceSelectionError && error.code === 'stale')) {
    fail('changed_since_read', 'The connection changed. Read get_connection_access again before saving.');
  }
  if (error instanceof GoogleFileSaveError) fail('invalid_input', error.message);
  if (error instanceof ManagedResourceSelectionError) {
    if (error.code === 'unavailable') fail('temporarily_unavailable', 'The provider could not list or verify this selection.');
    fail('invalid_input', 'Check the selection against the current choices in get_connection_access.');
  }
  throw error;
}

type AccessView = z.output<typeof readOutput>;
function page(view: AccessView, offset = 0): AccessView {
  if (offset && offset >= view.choices.length) fail('invalid_input', 'Read the first page again.');
  const choices = view.choices.slice(offset, offset + 15).map((choice) => ({ ...choice, label: choice.label.slice(0, 160) }));
  if (offset + choices.length < view.choices.length) {
    const { nextCursor: _cursor, ...rest } = view;
    return { ...rest, choices, nextOffset: offset + choices.length, complete: false };
  }
  return { ...view, choices };
}

export async function readAccess(deps: FiveZeroDeps, input: z.output<typeof readInput>): Promise<AccessView> {
  const { accounts, binding, kind, connector, request, version } = await access(deps, input);
  const base = { agentId: input.agentId, connectionId: input.connectionId, version, kind };
  if ((kind !== 'files' && input.query) || (kind !== 'resources' && (input.resourceKey || input.cursor))) {
    fail('invalid_input', 'Use query only for Google files and resourceKey or cursor only for resource lists.');
  }
  try {
    if (kind === 'pages') {
      const { mode, pages, complete } = await accounts.agentPages(request);
      const selected = readAgentPageChoice(binding.resourceConstraints);
      return page({ ...base, mode, choices: pages,
        complete: complete && (!selected || pages.filter((item) => item.chosen).length === selected.length),
      }, input.offset);
    }
    if (kind === 'files') {
      if (input.query) {
        const found = await accounts.searchAgentFiles({ ...request, query: input.query });
        return page({ ...base, complete: true, linkRefused: found.linkRefused,
          choices: found.results.map(({ link, name, kind, chosen }) => ({ handle: link, label: name, kind, chosen })),
        }, input.offset);
      }
      const { mode, files, canSearch, alsoReachedThrough } = await accounts.agentFiles(request);
      return page({ ...base, mode, complete: true, canSearch, alsoReachedThrough,
        choices: files.map(({ link, name, ...file }) => ({ handle: link, label: name, chosen: true, ...file })),
      }, input.offset);
    }
    const resources = connector.resources!.map(({ key, label, required, multiple }) => ({
      key, label, required, multiple, selectedCount: binding.resourceConstraints?.[key]?.length ?? 0,
    }));
    const resourceKey = input.resourceKey ?? resources[0]!.key;
    if (!resources.some((resource) => resource.key === resourceKey)) fail('invalid_input', 'Choose a listed resource key.');
    const selected = new Set(binding.resourceConstraints?.[resourceKey]);
    const found = await accounts.listManagedResources({ ...request, resourceKey, ...(input.cursor ? { cursor: input.cursor } : {}) });
    const complete = !found.nextCursor && (Boolean(input.cursor) || found.resources.filter(({ handle }) => selected.has(handle)).length === selected.size);
    return page({ ...base, resources, resourceKey, nextCursor: found.nextCursor, complete,
      choices: found.resources.map((item) => ({ ...item, chosen: selected.has(item.handle) })),
    }, input.offset);
  } catch (error) {
    refused(error);
  }
}

export async function writeAccess(deps: FiveZeroDeps, input: z.output<typeof writeInput>) {
  const { actor, agent, context, accounts, account, binding, kind, connector, version, request } = await access(deps, input);
  const itemId = 'set_connection_access';
  const operationId = callOperationId(context, itemId, input);
  const { choice } = input;
  try {
    await deps.service.recordDirectEdit({ actor, agent, operationId, itemId, idempotencyKey: input.idempotencyKey }, async () => {
      requireVersion(version, input.version, account.label, 'get_connection_access');
      if (!agent.enabled || agent.lifecycle === 'archived') fail('not_allowed', 'Turn on the Agent before changing resource access.');
      if (choice.kind !== kind) fail('invalid_input', 'Use the selection type returned by get_connection_access.');
      const expectedRevision = account.revision;
      if (choice.kind === 'resources') {
        const definitions = connector.resources!;
        if (choice.resources.length !== definitions.length ||
            definitions.some(({ key }) => !choice.resources.some((group) => group.key === key))) {
          fail('invalid_input', 'Include every resource key exactly once, with all the handles to keep.');
        }
        const resourceConstraints = Object.fromEntries(choice.resources.map(({ key, handles }) => [key, handles]));
        await accounts.selectManagedResources({ ...request, expectedRevision, resourceConstraints, requireVisibleSelection: true });
      } else if (choice.kind === 'pages') {
        await accounts.setAgentPages({ ...request, expectedRevision, choice, requireVisibleSelection: true });
      } else {
        await accounts.setAgentFiles({ ...request, choice, expected: { binding, accountRevision: expectedRevision } });
      }
      return { kind: 'connection', id: account.id };
    });
  } catch (error) {
    refused(error);
  }
  return { summary: 'Saved resource access. Read get_connection_access for the current selection.' };
}
