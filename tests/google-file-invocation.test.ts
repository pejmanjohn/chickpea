import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import type { AuthPrincipal } from '../src/auth/types.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import { SqliteConfigStore, type ConfigStore } from '../src/config/store.ts';
import type { IdentityStore } from '../src/identity/types.ts';
import { reachNotNarrowed, type AgentReach } from '../src/connections/agent-reach.ts';
import { CREATED_FILE_NOT_KEPT } from '../src/connections/google-file-choice.ts';
import { googleFileEntry, readGoogleFileChoice, type GoogleFileId } from '../src/connections/google-files.ts';
import { ManagedAuthorityDeniedError } from '../src/connections/managed-errors.ts';
import {
  createManagedConnectionProviderRegistry,
  invokeManagedConnectionCapability,
  type ManagedConnectionProvider,
} from '../src/connections/managed.ts';
import type { NotionId } from '../src/connections/notion-pages.ts';
import { ComposioManagedConnectionProvider } from '../src/connections/providers/composio.ts';
import { ConnectionAccountService, ManagedCapabilityChoiceError } from '../src/connections/store.ts';
import { agentRoutineDeletion } from '../src/routines/store.ts';

const SHEET = 'application/vnd.google-apps.spreadsheet';
const BUDGET = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE' as GoogleFileId;
const REPORT = '1zYxWvUtSrQpOnMlKjIhGfEdCbA9876543210-_zYxWv' as GoogleFileId;
const CREATED = '1CreatedCreatedCreatedCreatedCreated00000000' as GoogleFileId;
const PAGE = '6d4f2b3c-8e5a-4f7b-8c9d-1e2f3a4b5c6d' as NotionId;
const OTHER_PAGE = '1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d' as NotionId;

const files = (...ids: GoogleFileId[]): AgentReach => ({ kind: 'googleFiles', files: new Map(ids.map((id) => [id, undefined])) });
const pages = (...ids: NotionId[]): AgentReach => ({ kind: 'notionPages', allow: new Set(ids) });

test('a call in flight survives files joining or a lifted limit, and nothing narrower', () => {
  assert.equal(reachNotNarrowed(files(BUDGET), files(BUDGET, CREATED)), true, 'growth passes');
  assert.equal(reachNotNarrowed(files(BUDGET, REPORT), files(BUDGET)), false, 'removal denies');
  assert.equal(reachNotNarrowed(undefined, files(BUDGET)), false, 'a new limit denies');
  assert.equal(reachNotNarrowed(files(BUDGET), undefined), true, 'a lifted limit passes');
  assert.equal(reachNotNarrowed(undefined, undefined), true);
  assert.equal(reachNotNarrowed(files(), pages()), false, 'another kind denies');
  assert.equal(reachNotNarrowed(pages(PAGE), undefined), true, 'a lifted Notion limit passes');
  assert.equal(reachNotNarrowed(pages(PAGE), pages(PAGE)), true);
  assert.equal(reachNotNarrowed(pages(PAGE), pages(PAGE, OTHER_PAGE)), false, 'Notion still requires equality');
  assert.equal(reachNotNarrowed(pages(PAGE, OTHER_PAGE), pages(PAGE)), false);
});

const IDENTITY = {
  async getOrganization() { return { id: 'o', slackTeamId: 'T' }; },
  async getMembership() { return { id: 'm', userId: 'u', organizationId: 'o', status: 'active' }; },
  async getMembershipAccessOverlay() { return null; },
  async getUser() { return { id: 'u', slackTeamId: 'T', slackUserId: 'U' }; },
  async resolveSlackIdentity() { return { user: { id: 'u' }, membership: { id: 'm' }, binding: { membershipId: 'm' } }; },
} as unknown as IdentityStore;

const CAPABILITIES = ['sheets.values.get', 'sheets.spreadsheets.create'];

test('a Google choice that changes during a request lets growth through and denies a removal', async () => {
  let entries = [googleFileEntry(BUDGET)];
  const config = {
    async listConnectionAccounts() {
      return [{ id: 'a', workspaceId: 'T', providerId: 'google', ownerKind: 'team', lifecycle: 'ready', policy: {
        kind: 'managed', adapterId: 'composio', toolkit: 'googlesheets', principalRef: 'u', accountRef: 'ca',
        allowedCapabilities: CAPABILITIES,
      } }];
    },
    async listAgentConnectionBindings() {
      return [{ agentId: 'agent', connectionAccountId: 'a', providerId: 'google', enabled: true,
        allowedCapabilities: CAPABILITIES, resourceConstraints: { googleFiles: entries } }];
    },
  } as unknown as ConfigStore;
  let next: GoogleFileId[] = [];
  const provider = {
    id: 'composio',
    async validate() {},
    async revoke() {},
    async execute(input: Parameters<ManagedConnectionProvider['execute']>[0]) {
      entries = next.map(googleFileEntry);
      await input.revalidateAuthority?.();
      return { data: {} };
    },
  };
  const invoke = () => invokeManagedConnectionCapability({
    mode: 'apply',
    config, identity: IDENTITY, providers: createManagedConnectionProviderRegistry([provider]),
    workspaceId: 'T', agentId: 'agent', actorMembershipId: 'm', connectionAccountId: 'a',
    capability: 'sheets.values.get', arguments: { spreadsheetId: BUDGET, range: 'A1' },
  });

  next = [BUDGET, CREATED];
  await invoke();
  next = [CREATED];
  await assert.rejects(invoke(), ManagedAuthorityDeniedError);
});

async function sheetsAgent(resourceConstraints?: Record<string, string[]>, databasePath = ':memory:') {
  const config = new SqliteConfigStore(databasePath, agentRoutineDeletion, { agents: [] });
  await config.createAgent({
    id: 'agent', name: 'Sheets', instructions: 'Use Sheets.', enabled: true,
    creatorMembershipId: 'm', editPolicy: 'creator_and_admins',
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  await config.putConnectionAccount({
    id: 'a', workspaceId: 'T', ownerKind: 'team', createdByMembershipId: 'm', providerId: 'google',
    label: 'Google Sheets',
    policy: {
      kind: 'managed', adapterId: 'composio', toolkit: 'googlesheets', principalRef: 'u', accountRef: 'ca',
      allowedCapabilities: [...CAPABILITIES, 'sheets.spreadsheets.search'],
    },
    secretRefId: 'secret_a', lifecycle: 'ready',
  }, 0, 'system');
  await config.putAgentConnectionBinding({
    agentId: 'agent', connectionAccountId: 'a', providerId: 'google',
    allowedCapabilities: [...CAPABILITIES, 'sheets.spreadsheets.search'],
    ...(resourceConstraints ? { resourceConstraints } : {}),
    enabled: true,
  }, 'system');
  return config;
}

function composio(created: Record<string, unknown>) {
  const tools: string[] = [];
  const provider = new ComposioManagedConnectionProvider({
    apiKey: 'test-key',
    createClient: async () => ({
      sessions: { async create() { throw new Error('session execution must not be used'); } },
      tools: {
        async execute(tool: string) {
          tools.push(tool);
          return { data: tool === 'GOOGLESHEETS_CREATE_GOOGLE_SHEET1' ? created : { values: [] }, successful: true, error: null };
        },
      },
    }),
  });
  return { providers: createManagedConnectionProviderRegistry([provider]), tools };
}

function invoke(
  config: ConfigStore,
  providers: ReturnType<typeof createManagedConnectionProviderRegistry>,
  capability: string,
  arguments_: Record<string, unknown>,
) {
  return invokeManagedConnectionCapability({
    mode: 'apply',
    config, identity: IDENTITY, providers,
    workspaceId: 'T', agentId: 'agent', actorMembershipId: 'm', connectionAccountId: 'a',
    capability, arguments: arguments_,
  });
}

test('a spreadsheet a limited Agent creates joins its files, and the Agent can open it next', async () => {
  const config = await sheetsAgent({ googleFiles: [googleFileEntry(BUDGET)] });
  const { providers, tools } = composio({ spreadsheetId: CREATED, spreadsheetUrl: 'x', properties: { title: 'Plan' } });
  const result = await invoke(config, providers, 'sheets.spreadsheets.create', { title: 'Weekly plan' });
  assert.equal(result.data.fileAccess, undefined);
  assert.equal('fileCreation' in result, false);
  const binding = (await config.getAgentConnectionBindingForAccount('a'))!;
  assert.deepEqual(readGoogleFileChoice(binding), {
    mode: 'only',
    files: new Map([[BUDGET, undefined], [CREATED, { name: 'Plan', mimeType: SHEET, byAgent: true }]]),
  });
  await invoke(config, providers, 'sheets.values.get', { spreadsheetId: CREATED, range: 'A1' });
  assert.deepEqual(tools, ['GOOGLESHEETS_CREATE_GOOGLE_SHEET1', 'GOOGLESHEETS_VALUES_GET']);
});

test('a created file is read from an envelope, named by its title argument when the result names none', async () => {
  const config = await sheetsAgent({ googleFiles: [] });
  const { providers } = composio({ response_data: { spreadsheet_id: CREATED } });
  await invoke(config, providers, 'sheets.spreadsheets.create', { title: 'Weekly plan' });
  const choice = readGoogleFileChoice((await config.getAgentConnectionBindingForAccount('a'))!);
  assert.deepEqual(choice.mode === 'only' && [...choice.files], [[CREATED, { name: 'Weekly plan', mimeType: SHEET, byAgent: true }]]);
});

test('an Agent without a limit stays without one after it creates a file', async () => {
  const config = await sheetsAgent();
  const { providers } = composio({ spreadsheetId: CREATED });
  const result = await invoke(config, providers, 'sheets.spreadsheets.create', { title: 'Weekly plan' });
  assert.equal(result.data.fileAccess, undefined);
  assert.equal((await config.getAgentConnectionBindingForAccount('a'))?.resourceConstraints?.googleFiles, undefined);
});

test('a created file that cannot join leaves the tool result successful, with a note the Agent can relay', async (t) => {
  t.mock.method(console, 'warn', () => {});
  for (const created of [{ spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/unknown' }, { id: CREATED }]) {
    const config = await sheetsAgent({ googleFiles: [googleFileEntry(BUDGET)] });
    const { providers } = composio(created);
    const result = await invoke(config, providers, 'sheets.spreadsheets.create', { title: 'Weekly plan' });
    assert.equal(result.data.fileAccess, CREATED_FILE_NOT_KEPT, JSON.stringify(created));
    assert.equal(JSON.parse(result.serializedData).fileAccess, CREATED_FILE_NOT_KEPT);
    const choice = readGoogleFileChoice((await config.getAgentConnectionBindingForAccount('a'))!);
    assert.deepEqual(choice.mode === 'only' && [...choice.files.keys()], [BUDGET], JSON.stringify(created));
    config.close();
  }
});

test('a copy from a chosen template joins as the new file, never as the template again', async () => {
  const config = new SqliteConfigStore(':memory:', agentRoutineDeletion, { agents: [] });
  await config.createAgent({
    id: 'agent', name: 'Slides', instructions: 'Use Slides.', enabled: true,
    creatorMembershipId: 'm', editPolicy: 'creator_and_admins',
    skills: [], mcpServers: [], apiConnections: [], repositories: [],
  });
  await config.putConnectionAccount({
    id: 'a', workspaceId: 'T', ownerKind: 'team', createdByMembershipId: 'm', providerId: 'google', label: 'Slides',
    policy: {
      kind: 'managed', adapterId: 'composio', toolkit: 'googleslides', principalRef: 'u', accountRef: 'ca',
      allowedCapabilities: ['slides.presentations.copy_template'],
    },
    secretRefId: 'secret_a', lifecycle: 'ready',
  }, 0, 'system');
  await config.putAgentConnectionBinding({
    agentId: 'agent', connectionAccountId: 'a', providerId: 'google',
    allowedCapabilities: ['slides.presentations.copy_template'],
    resourceConstraints: { googleFiles: [googleFileEntry(BUDGET)] }, enabled: true,
  }, 'system');
  const provider = new ComposioManagedConnectionProvider({
    apiKey: 'test-key',
    createClient: async () => ({
      sessions: { async create() { throw new Error('session execution must not be used'); } },
      tools: { async execute() { return { data: { presentationId: BUDGET, id: CREATED, name: 'Q3 deck' }, successful: true, error: null }; } },
    }),
  });
  await invoke(config, createManagedConnectionProviderRegistry([provider]), 'slides.presentations.copy_template', {
    templatePresentationId: BUDGET, title: 'Q3',
  });
  const choice = readGoogleFileChoice((await config.getAgentConnectionBindingForAccount('a'))!);
  assert.deepEqual(choice.mode === 'only' && [...choice.files.keys()], [BUDGET, CREATED]);
  assert.equal(choice.mode === 'only' && choice.files.get(CREATED)?.name, 'Q3 deck');
});

function principal(): AuthPrincipal {
  return {
    userId: 'user_m', membershipId: 'm', organizationId: 'organization_test', role: 'owner',
    authenticatorKind: 'test', credentialId: 'credential_test', correlationId: 'correlation_test', machine: false,
  };
}

test('signing in again or choosing tools keeps the files, even when the Agent creates one meanwhile', async () => {
  const config = await sheetsAgent();
  await config.ensureWorkspaceInstallation({ workspaceId: 'T', transportMode: 'direct', defaultAgentId: 'agent' });
  const settings = new SqliteSettingsStore(':memory:');
  const signIns: ManagedConnectionProvider = {
    id: 'composio',
    async validate() {},
    async execute() { return { data: {} }; },
    async revoke() {},
  };
  const service = new ConnectionAccountService({
    config, settings, managedProviders: createManagedConnectionProviderRegistry([signIns]),
  });
  const limited = {
    ...(await config.getAgentConnectionBindingForAccount('a'))!,
    resourceConstraints: { googleFiles: [googleFileEntry(BUDGET)] },
    resourceLabels: { googleFiles: { [googleFileEntry(BUDGET)]: { name: 'Budget', mimeType: SHEET } } },
  };
  await config.putAgentConnectionBinding(limited, 'system');
  const account = (await config.listConnectionAccounts('T'))[0]!;
  const reconnected = await service.replaceManagedAuthorization({
    principal: principal(), agentId: 'agent', connectionAccountId: 'a', expectedRevision: account.revision,
    adapterId: 'composio', toolkit: 'googlesheets', principalRef: 'u',
    allowedCapabilities: [...CAPABILITIES, 'sheets.spreadsheets.search'], accountRef: 'ca_again', issuedAccessLane: 'write',
  });
  const afterSignIn = (await config.getAgentConnectionBindingForAccount('a'))!;
  assert.deepEqual(afterSignIn.resourceConstraints, limited.resourceConstraints);
  assert.deepEqual(afterSignIn.resourceLabels, limited.resourceLabels);

  const created = { [googleFileEntry(CREATED)]: { name: 'Plan', mimeType: SHEET, byAgent: true as const } };
  let createdMeanwhile = false;
  const racing = new Proxy(config, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (typeof value !== 'function') return value;
      if (property !== 'putAgentConnectionBindingIfUnchanged' || createdMeanwhile) return value.bind(target);
      return async (...args: Parameters<SqliteConfigStore['putAgentConnectionBindingIfUnchanged']>) => {
        createdMeanwhile = true;
        const current = (await target.getAgentConnectionBindingForAccount('a'))!;
        await target.putAgentConnectionBinding({
          ...current,
          resourceConstraints: { googleFiles: [...current.resourceConstraints!.googleFiles!, googleFileEntry(CREATED)] },
          resourceLabels: { googleFiles: { ...current.resourceLabels!.googleFiles, ...created } },
        }, 'system');
        return target.putAgentConnectionBindingIfUnchanged(...args);
      };
    },
  });
  const choosing = new ConnectionAccountService({
    config: racing, settings, managedProviders: createManagedConnectionProviderRegistry([signIns]),
  });
  const { binding } = await choosing.setManagedCapabilities({
    principal: principal(), agentId: 'agent', connectionAccountId: 'a', expectedRevision: reconnected.revision,
    allowedCapabilities: ['sheets.values.get'],
  });
  assert.equal(createdMeanwhile, true);
  assert.deepEqual(binding.allowedCapabilities, ['sheets.values.get']);
  const choice = readGoogleFileChoice(binding);
  assert.deepEqual(choice.mode === 'only' && [...choice.files.keys()], [BUDGET, CREATED]);
  settings.close();
  config.close();
});

test('choosing tools refuses a binding whose stored files cannot be read, and leaves them as stored', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const directory = mkdtempSync(join(tmpdir(), 'chickpea-unreadable-choice-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const databasePath = join(directory, 'state.sqlite');
  const config = await sheetsAgent({ googleFiles: [googleFileEntry(BUDGET)] }, databasePath);
  await config.ensureWorkspaceInstallation({ workspaceId: 'T', transportMode: 'direct', defaultAgentId: 'agent' });
  const settings = new SqliteSettingsStore(':memory:');
  const stored = JSON.stringify({ googleFiles: [BUDGET] });
  const sql = <T>(run: (database: DatabaseSync) => T): T => {
    const database = new DatabaseSync(databasePath);
    try {
      return run(database);
    } finally {
      database.close();
    }
  };
  sql((database) => database.prepare('UPDATE config_agent_connection_bindings SET resource_constraints_json = ?').run(stored));
  const service = new ConnectionAccountService({
    config, settings, managedProviders: createManagedConnectionProviderRegistry([]),
  });
  const account = (await config.listConnectionAccounts('T'))[0]!;
  await assert.rejects(service.setManagedCapabilities({
    principal: principal(), agentId: 'agent', connectionAccountId: 'a', expectedRevision: account.revision,
    allowedCapabilities: ['sheets.values.get'],
  }), (error) => error instanceof ManagedCapabilityChoiceError && error.code === 'unavailable');
  assert.equal(sql((database) => database.prepare(
    'SELECT resource_constraints_json AS stored FROM config_agent_connection_bindings',
  ).get()?.stored), stored);
  assert.equal((await config.listConnectionAccounts('T'))[0]?.revision, account.revision);
  // Adding a read (update_connection's addTools) writes the binding too, so it refuses the same way.
  await assert.rejects(service.addManagedCapabilities({
    principal: principal(), agentId: 'agent', connectionAccountId: 'a', capabilities: ['sheets.spreadsheets.metadata'],
  }), (error) => error instanceof ManagedCapabilityChoiceError && error.code === 'unavailable');
  assert.equal(sql((database) => database.prepare(
    'SELECT resource_constraints_json AS stored FROM config_agent_connection_bindings',
  ).get()?.stored), stored);
  assert.deepEqual((await config.listConnectionAccounts('T'))[0], account);
  settings.close();
  config.close();
});
