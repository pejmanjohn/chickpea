import { createHash } from 'node:crypto';

import { readAgentFunding, writeAgentFunding } from '../../src/config/agent-funding.ts';
import { listWebsiteLogins } from '../../src/browser/logins.ts';
import { readBrowserSessionUsage } from '../../src/browser/session-lease.ts';
import {
  createAgentFromRecipe,
  getAgentPendingSetup,
  getAgentRecipeCreate,
  updateAgentPendingSetup,
} from '../../src/config/agent-recipe-store.ts';
import type { ConfigStoreLogic } from '../../src/config/store.ts';
import { recipeRoutineId } from '../../src/routines/ids.ts';
import type { SettingsStoreLogic } from '../../src/config/settings-store.ts';
import type { SignInGroupPolicy } from '../../src/config/sign-in-group.ts';
import type {
  AgentCreateInput,
  AgentOwnedConnectionInput,
  AgentScheduleReferenceInput,
  ChannelConfig,
  ConnectionAccountApiPolicy,
  ConnectionAccountMcpPolicy,
  NonChatModelRole,
  SlackPublicContextEntryInput,
} from '../../src/config/types.ts';
import type { GatewayWorkspaceBinding } from '../../src/slack/gateway/protocol.ts';
import type { StateDb } from '../../src/state/state-db.ts';

export interface ConfigStorageStores { workspaceConnections: boolean; memberConnections: boolean; config: ConfigStoreLogic; settings: SettingsStoreLogic }
/** Opens one source tree's config and settings stores over a database. Each call constructs new store instances, so the config store's start-time installs run again (as on a Worker restart). */
export type ConfigStorageKit = (db: StateDb) => ConfigStorageStores;

/** The fixed clock the caller installs (Date.now) while the scenario writes and reads. */
export const SCENARIO_NOW = Date.UTC(2026, 9, 15, 17, 0, 0);

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const WORKSPACE = 'T0SCENARIO';
const CHANNEL_RESEARCH = 'C0SCENARIO1';
const CHANNEL_PRIVATE = 'C0SCENARIO2';
const CHANNEL_RETIRED = 'C0SCENARIO3';
const DIRECT_CHANNEL = 'D0SCENARIO1';
const OWNER = 'membership_scenario_owner';
const MEMBER = 'membership_scenario_member';

const RESEARCHER = 'agent_scenario_researcher';
const CONCIERGE = 'agent_scenario_concierge';
const SCOUT = 'agent_scenario_scout';
const ARCHIVIST = 'agent_scenario_archivist';
const TEMPORARY = 'agent_scenario_temporary';
const REPORTER = 'agent_scenario_reporter';

const ROOT_TS = '1792080000.000100';
const TRANSFER_TS = '1792080030.000150';
const APP_TS = '1792080060.000200';
const AGENT_TS = '1792080120.000300';
const EDIT_TS = '1792080300.000400';
const SECOND_ROOT_TS = '1792076400.000100';
const SECOND_REPLY_TS = '1792076460.000200';
const SECOND_TRANSFER_TS = '1792076520.000300';
const THREADS: ReadonlyArray<readonly [channelId: string, threadTs: string]> = [
  [CHANNEL_RESEARCH, ROOT_TS],
  [CHANNEL_PRIVATE, SECOND_ROOT_TS],
];

const DEPLOYMENT_IDENTITY_KEY = 'slack.gateway.deploymentIdentity.v1';
const GATEWAY_CLAIM_KEY = 'slack.gateway.claim.v1';
const GATEWAY_BINDING_KEY = 'slack.gateway.binding.v1';
const DEPLOYMENT_ID = 'deployment_scenario';

const ACCOUNT_WEATHER = 'connection_scenario_weather';
const ACCOUNT_CALENDAR = 'connection_scenario_calendar';
const ACCOUNT_TRACKER = 'connection_scenario_tracker';
const ACCOUNT_DOCS = 'connection_scenario_docs';
const ACCOUNT_MAIL = 'connection_scenario_mail';
const ACCOUNT_STATUS = 'connection_scenario_status';
const ACCOUNT_NOTES = 'connection_scenario_notes';
const ACCOUNT_MAPS = 'connection_scenario_maps';
const ACCOUNT_METRICS = 'connection_scenario_metrics';
const ACCOUNT_FILES = 'connection_scenario_files';
const ACCOUNT_AUTOMATIONS = 'connection_scenario_automations';
const ACCOUNT_LEDGER = 'connection_scenario_ledger';
const ACCOUNT_SHIPPING = 'connection_scenario_shipping';
const ACCOUNT_BILLING = 'connection_scenario_billing';
const ACCOUNT_CRM = 'connection_scenario_crm';
const SIGN_IN_ATTEMPTS = {
  ledger: '3c8e2f1a-9b4d-4e7f-8a6c-1d2e3f4a5b6c',
  shipping: '4d9f3a2b-0c5e-4f8a-9b7d-2e3f4a5b6c7d',
  billing: '5e0a4b3c-1d6f-4a9b-8c8e-3f4a5b6c7d8e',
  crm: '6f1b5c4d-2e7a-4b0c-9d9f-4a5b6c7d8e9f',
} as const;
const ACCOUNT_NOTES_SHARED = 'connection_scenario_notes_shared';
const ACCOUNT_SHEETS = 'connection_scenario_sheets';
/** 1ScenarioBudgetSheet0000000000000000000000Ab */
const SHEETS_BUDGET_ENTRY = 'gfjwgzlomfzgs32covsgozluknugkzlugaydambqgaydambqgaydambqgaydambqgayecyq';
/** 1ScenarioWeeklyReport_00000000000000000-Cd */
const SHEETS_REPORT_ENTRY = 'gfjwgzlomfzgs32xmvsww3dzkjsxa33sorptambqgaydambqgaydambqgaydambninsa';

const MODEL_ROLES: readonly NonChatModelRole[] = ['image', 'coding'];

const incarnation = (sequence: number) => `agent_${sequence.toString(16).padStart(32, '0')}`;
const credentialRef = (sequence: number) => `connection_${sequence.toString(16).padStart(32, '0')}`;

const NO_CONNECTIONS = { skills: [], mcpServers: [], apiConnections: [], repositories: [] };

/** Each Agent, its credential incarnation, and the first ask its creation carried, if any. */
const AGENTS: ReadonlyArray<readonly [AgentCreateInput, string, firstAsk?: string]> = [
  [{
    id: RESEARCHER,
    name: 'Scenario Researcher',
    description: 'Collects synthetic research notes.',
    instructions: 'Summarize findings in three bullet points.',
    enabled: true,
    lifecycle: 'active',
    creatorMembershipId: OWNER,
    editPolicy: 'creator_and_admins',
    model: 'anthropic/claude-sonnet-4-5',
    modelEffort: 'high',
    slackPresence: {
      requestedHandle: 'scenario-researcher',
      normalizedHandle: 'scenario-researcher',
      desiredState: 'active',
      health: 'pending',
      avatar: { kind: 'generated', revision: 1, seed: 'chickpea-avatar-v1:01:agent_scenario_researcher' },
      errorCode: 'awaiting_own_app',
      observedAt: SCENARIO_NOW - HOUR,
      app: {
        state: 'awaiting_consent',
        at: SCENARIO_NOW - HOUR,
        startedBy: OWNER,
        app: { appId: 'A0SCENARIORES', clientId: '1000000000.5000000000' },
        icon: 'agent_avatar',
        allowDm: { channelId: 'D0SCENARIOOWN', ts: '1800000000.000100' },
        consents: {
          U0SCENARIOOWN: { nonceDigest: 'scenario-consent-digest-owner', expiresAt: SCENARIO_NOW + 15 * 60_000 },
          U0SCENARIOADM: { nonceDigest: 'scenario-consent-digest-admin', expiresAt: SCENARIO_NOW + 10 * 60_000 },
        },
      },
    },
    skills: [
      {
        name: 'weekly-digest',
        description: 'Write the weekly digest.',
        instructions: '# Weekly digest\nList three highlights from the week.',
        enabled: true,
        suggestedSkillId: 'suggested_weekly_digest',
      },
      {
        name: 'imported-checklist',
        description: 'Run the imported checklist.',
        instructions: '# Checklist\nConfirm each item before replying.',
        enabled: false,
        importSource: {
          repository: 'example-org/scenario-skills',
          commit: '0123456789abcdef0123456789abcdef01234567',
          path: 'skills/checklist/SKILL.md',
          contentSha256: 'c'.repeat(64),
        },
      },
    ],
    mcpServers: [
      {
        id: 'mcp_scenario_tracker',
        displayName: 'Scenario Tracker',
        url: 'https://Tracker.Example.com',
        transport: 'streamable-http',
        authMode: 'bearer',
        headerNames: ['X-Workspace'],
        enabled: true,
        lifecycleStatus: 'ready',
        statusText: 'Connected',
        discoveredTools: [
          {
            name: 'search_issues',
            title: 'Search issues',
            description: 'Search synthetic tracker issues.',
            readOnlyHint: true,
            inputSchema: {
              propertyNames: ['query', 'account_id'],
              accountFields: [{ name: 'account_id', type: 'string', required: false }],
              ambiguous: false,
              fingerprint: 'f'.repeat(64),
            },
          },
          { name: 'create_issue', description: 'Create a synthetic issue.' },
        ],
        toolAccessMode: 'review',
        toolPolicies: {
          search_issues: { effect: 'read' },
          create_issue: { effect: 'write', argumentConstraints: { project: ['SCN'] } },
        },
        allowedTools: ['search_issues', 'create_issue'],
        lastCheckedAt: SCENARIO_NOW - HOUR,
        identity: { workspaceName: 'Example Workspace', accountName: 'scenario-bot' },
        presetId: 'preset_scenario_tracker',
      },
      {
        id: 'mcp_scenario_docs',
        displayName: 'Scenario Docs',
        url: 'https://docs.example.com/mcp/',
        transport: 'sse',
        authMode: 'oauth',
        headerNames: [],
        enabled: true,
        lifecycleStatus: 'ready',
        statusText: 'Connected',
        discoveredTools: [{ name: 'read_page' }],
        allowedTools: ['read_page'],
        oauthScope: 'docs.read',
        oauthAttemptId: '6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b',
        identity: { accountName: 'scenario-reader' },
      },
      {
        id: 'mcp_scenario_feed',
        displayName: 'Scenario Feed',
        url: 'https://feed.example.com/mcp',
        transport: 'streamable-http',
        authMode: 'none',
        headerNames: ['X-Feed-Key'],
        credentialHeaderName: 'X-Feed-Key',
        credentialValuePrefix: 'Key ',
        credentialOptional: true,
        enabled: false,
        lifecycleStatus: 'pending',
        statusText: 'Not tested',
        discoveredTools: [],
        toolAccessMode: 'auto',
        allowedTools: [],
      },
    ],
    apiConnections: [
      {
        id: 'api_scenario_weather',
        displayName: 'Scenario Weather',
        allowedHosts: ['api.weather.example.com'],
        pathPrefixes: ['/v1/'],
        headerName: 'Authorization',
        headerValuePrefix: 'Bearer ',
        allowedMethods: ['GET'],
        enabled: true,
        authMode: 'credential',
        lifecycleStatus: 'pending',
        statusText: 'Waiting for a credential',
        presetId: 'preset_scenario_weather',
      },
      {
        id: 'api_scenario_calendar',
        displayName: 'Scenario Calendar',
        allowedHosts: ['calendar.example.com'],
        pathPrefixes: ['/calendar/v3/'],
        headerName: 'Authorization',
        allowedMethods: ['GET', 'POST'],
        enabled: true,
        authMode: 'oauth',
        oauthProvider: 'google',
        oauthScopes: ['https://calendar.example.com/auth/calendar.readonly'],
        oauthAppType: 'external',
        lifecycleStatus: 'ready',
        statusText: 'Connected',
        identity: { accountName: 'scenario@example.com' },
      },
      {
        id: 'api_scenario_legacy',
        displayName: 'Scenario Legacy',
        allowedHosts: ['legacy.example.com'],
        pathPrefixes: ['/'],
        headerName: 'X-Api-Key',
        allowedMethods: ['GET'],
        enabled: false,
      },
    ],
    repositories: [
      {
        id: 'repo_scenario_app',
        installationId: 4242,
        accountLogin: 'example-org',
        fullName: 'example-org/scenario-app',
        enabled: true,
      },
      {
        id: 'repo_scenario_all',
        installationId: null,
        accountLogin: 'example-user',
        fullName: 'example-user/*',
        allRepos: true,
        enabled: false,
      },
    ],
    websiteLogins: [
      { loginId: 'login_scenario_portal', level: 'act', enabled: true },
      { loginId: 'login_scenario_reports', level: 'check', enabled: false },
    ],
  }, incarnation(1)],
  [{
    id: CONCIERGE,
    name: 'Scenario Concierge',
    instructions: 'Answer synthetic front-desk questions.',
    enabled: true,
    lifecycle: 'active',
    creatorMembershipId: MEMBER,
    editPolicy: 'all_workspace_members',
    slackPresence: {
      kind: 'agent_app',
      requestedHandle: 'scenario-concierge',
      normalizedHandle: 'scenario-concierge',
      desiredState: 'active',
      health: 'healthy',
      avatar: { kind: 'generated', revision: 1, seed: 'chickpea-avatar-v1:04:agent_scenario_concierge' },
      observedAt: SCENARIO_NOW - HOUR,
      app: {
        state: 'active',
        at: SCENARIO_NOW - HOUR,
        app: { appId: 'A0SCENARIOCON', clientId: '1000000000.3000000000' },
        icon: 'agent_avatar',
        botUserId: 'U0SCENARIOCON',
        installedAt: SCENARIO_NOW - HOUR,
        installedBy: OWNER,
        switchProgress: 'group_pending',
        follows: {
          manifestFingerprint: 'sha256:' + '1'.repeat(64),
          avatarRevision: 1,
          refused: { manifestFingerprint: 'sha256:' + '2'.repeat(64), avatarRevision: 1, reason: 'update_failed', at: SCENARIO_NOW - HOUR },
          row: 2,
        },
      },
      released: { userGroupId: 'S0SCENARIOCON', desiredState: 'active', health: 'healthy', answers: true },
    },
    ...NO_CONNECTIONS,
  }, incarnation(2), 'Where do I pick up a visitor badge?'],
  [{
    id: SCOUT,
    name: 'Scenario Scout',
    instructions: 'Watch for synthetic listings.',
    enabled: false,
    lifecycle: 'draft',
    creatorMembershipId: MEMBER,
    slackPresence: {
      kind: 'agent_app',
      requestedHandle: 'scenario-scout',
      normalizedHandle: 'scenario-scout',
      desiredState: 'active',
      health: 'needs_attention',
      avatar: { kind: 'uploaded', revision: 1, url: 'https://assets.example.com/avatars/scout-1.png' },
      errorCode: 'slack_busy',
      errorDetail: 'Slack asked for a retry later.',
      app: {
        state: 'needs_attention',
        at: SCENARIO_NOW - 2 * HOUR,
        startedBy: MEMBER,
        reason: 'slack_busy',
        resume: 'created',
        app: { appId: 'A0SCENARIOSCT', clientId: '1000000000.4000000000' },
        icon: 'default_avatar',
      },
    },
    ...NO_CONNECTIONS,
  }, incarnation(3)],
  [{
    id: ARCHIVIST,
    name: 'Scenario Archivist',
    instructions: 'File synthetic notes.',
    enabled: true,
    lifecycle: 'active',
    creatorMembershipId: OWNER,
    model: 'openai/gpt-5.5',
    slackPresence: {
      kind: 'user_group',
      requestedHandle: 'Scenario Archivist',
      normalizedHandle: 'scenario-archivist',
      desiredState: 'active',
      health: 'needs_attention',
      avatar: {
        kind: 'generated',
        revision: 3,
        seed: 'chickpea-avatar-v1:07:agent_scenario_archivist',
        generatedSeedHistory: [{ throughRevision: 2, seed: 'chickpea-avatar-v1:02:agent_scenario_archivist' }],
      },
      userGroupId: 'S0SCENARIOARC',
      pendingCreate: {
        name: 'Scenario Archivist',
        handle: 'scenario-archivist',
        description: 'Synthetic archivist',
        startedAt: SCENARIO_NOW - DAY,
      },
      errorCode: 'handle_taken',
      handleSuggestions: ['scenario-archivist-team', 'scenario-archivist-2'],
      observedAt: SCENARIO_NOW - DAY,
    },
    ...NO_CONNECTIONS,
  }, incarnation(4)],
  [{
    id: TEMPORARY,
    name: 'Scenario Temporary',
    instructions: 'Exist briefly.',
    enabled: true,
    ...NO_CONNECTIONS,
  }, incarnation(5)],
];

const CHANNELS: readonly ChannelConfig[] = [
  { workspaceId: WORKSPACE, channelId: CHANNEL_RESEARCH, label: 'scenario-research', lifecycle: 'active' },
  { workspaceId: WORKSPACE, channelId: CHANNEL_PRIVATE, label: 'scenario-private', lifecycle: 'active' },
  { workspaceId: WORKSPACE, channelId: CHANNEL_RETIRED, lifecycle: 'archived' },
];

const CONNECTIONS: readonly AgentOwnedConnectionInput[] = [
  {
    account: {
      id: ACCOUNT_WEATHER,
      workspaceId: WORKSPACE,
      ownerKind: 'team',
      createdByMembershipId: OWNER,
      providerId: 'scenario-weather',
      label: 'Weather (team)',
      purpose: 'Daily forecast lookups',
      identity: { accountName: 'weather-team' },
      policy: {
        kind: 'api',
        allowedHosts: ['api.weather.example.com'],
        pathPrefixes: ['/v1/'],
        headerName: 'Authorization',
        headerValuePrefix: 'Bearer ',
        allowedMethods: ['GET'],
        authMode: 'credential',
        presetId: 'preset_scenario_weather',
        guide: 'Forecasts live under /v1/forecast?city=NAME.\nUse metric units.',
        checkRequest: { method: 'GET', path: '/v1/locations' },
      },
      secretRefId: 'secret_scenario_weather',
      lifecycle: 'ready',
    },
    binding: {
      agentId: RESEARCHER,
      connectionAccountId: ACCOUNT_WEATHER,
      providerId: 'scenario-weather',
      allowedCapabilities: ['GET'],
      enabled: true,
    },
  },
  {
    account: {
      id: ACCOUNT_CALENDAR,
      workspaceId: WORKSPACE,
      ownerKind: 'member',
      ownerMembershipId: MEMBER,
      createdByMembershipId: MEMBER,
      providerId: 'scenario-calendar',
      label: 'Calendar (personal)',
      identity: { workspaceName: 'Example Workspace', accountName: 'member@example.com' },
      policy: {
        kind: 'api',
        allowedHosts: ['calendar.example.com'],
        pathPrefixes: ['/calendar/v3/'],
        headerName: 'Authorization',
        allowedMethods: ['GET', 'POST'],
        authMode: 'oauth',
        oauthProvider: 'google',
        oauthScopes: ['https://calendar.example.com/auth/calendar.events'],
        oauthAppType: 'workspace-internal',
        oauthAttemptId: '0a1b2c3d-4e5f-4a6b-9c7d-8e9f0a1b2c3d',
        // Turned off because its sign-in could no longer be renewed.
        attention: { code: 'sign_in_expired', at: 1792083600000 },
      },
      secretRefId: 'secret_scenario_calendar',
      lifecycle: 'needs_attention',
    },
    binding: {
      agentId: CONCIERGE,
      connectionAccountId: ACCOUNT_CALENDAR,
      providerId: 'scenario-calendar',
      allowedCapabilities: ['GET', 'POST'],
      enabled: true,
    },
  },
  {
    account: {
      id: ACCOUNT_TRACKER,
      workspaceId: WORKSPACE,
      ownerKind: 'team',
      createdByMembershipId: OWNER,
      providerId: 'scenario-tracker',
      label: 'Tracker (team)',
      policy: {
        kind: 'mcp',
        // Non-canonical on purpose, so a change to how the store writes MCP URLs shows as a stored-value change.
        url: 'https://Tracker.Example.com',
        transport: 'streamable-http',
        authMode: 'bearer',
        headerNames: ['Authorization'],
        credentialHeaderName: 'Authorization',
        credentialValuePrefix: 'Bearer ',
        discoveredTools: [
          { name: 'search_issues', readOnlyHint: true },
          { name: 'create_issue', title: 'Create issue' },
        ],
        // Its last listing was cut at the page Chickpea keeps, so the server has at least this many.
        toolsListed: { at: 1792083600000, total: 2, more: true },
        toolAccessMode: 'review',
        toolPolicies: { create_issue: { effect: 'write', argumentConstraints: { project: ['SCN'] } } },
        allowedTools: ['search_issues', 'create_issue'],
        presetId: 'preset_scenario_tracker',
        guide: 'Search by project key, for example SCN.',
      },
      secretRefId: 'secret_scenario_tracker',
      lifecycle: 'ready',
    },
    binding: {
      agentId: RESEARCHER,
      connectionAccountId: ACCOUNT_TRACKER,
      providerId: 'scenario-tracker',
      allowedCapabilities: ['search_issues'],
      enabled: true,
    },
  },
  {
    account: {
      id: ACCOUNT_DOCS,
      workspaceId: WORKSPACE,
      ownerKind: 'member',
      ownerMembershipId: MEMBER,
      createdByMembershipId: MEMBER,
      providerId: 'scenario-docs',
      label: 'Docs (personal)',
      policy: {
        kind: 'mcp',
        url: 'https://docs.example.com/mcp/',
        transport: 'sse',
        authMode: 'oauth',
        headerNames: [],
        discoveredTools: [{ name: 'read_page' }],
        allowedTools: ['read_page'],
        oauthScope: 'docs.read',
        oauthAttemptId: '1b2c3d4e-5f60-4718-a9b0-c1d2e3f4a5b6',
      },
      secretRefId: 'secret_scenario_docs',
      lifecycle: 'pending',
    },
    binding: {
      agentId: CONCIERGE,
      connectionAccountId: ACCOUNT_DOCS,
      providerId: 'scenario-docs',
      allowedCapabilities: ['read_page'],
      enabled: false,
    },
  },
  {
    account: {
      id: ACCOUNT_MAIL,
      workspaceId: WORKSPACE,
      ownerKind: 'team',
      createdByMembershipId: OWNER,
      providerId: 'scenario-mail',
      label: 'Mail (managed)',
      policy: {
        kind: 'managed',
        adapterId: 'composio',
        toolkit: 'gmail',
        principalRef: 'principal_scenario',
        accountRef: 'account_scenario_mail',
        allowedCapabilities: ['mail.read', 'mail.send'],
        resourceConstraints: {
          labels: [
            { handle: 'label_inbox', providerRef: 'INBOX', label: 'Inbox' },
            { handle: 'label_reports', providerRef: 'Label_42', label: 'Reports' },
          ],
          adAccounts: [{ handle: 'ads_main', providerRef: 'act_1001', label: 'Main ads', currencyCode: 'USD' }],
        },
        grantSummary: { items: [{ type: 'page', label: 'Scenario Handbook' }], truncated: false },
        providerGeneration: 3,
        providerLineage: 'lineage_scenario',
      },
      secretRefId: 'secret_scenario_mail',
      lifecycle: 'ready',
    },
    binding: {
      agentId: RESEARCHER,
      connectionAccountId: ACCOUNT_MAIL,
      providerId: 'scenario-mail',
      allowedCapabilities: ['mail.read'],
      resourceConstraints: { labels: ['label_reports'] },
      enabled: true,
    },
  },
  {
    account: {
      id: ACCOUNT_STATUS,
      workspaceId: WORKSPACE,
      ownerKind: 'team',
      createdByMembershipId: OWNER,
      providerId: 'scenario-status',
      label: 'Status (team)',
      policy: {
        kind: 'api',
        allowedHosts: ['status.example.com'],
        pathPrefixes: ['/api/'],
        headerName: 'X-Api-Key',
        allowedMethods: ['GET'],
        authMode: 'credential',
        checkRequest: { method: 'GET', path: '/api/incidents' },
        // A key typed for it whose check answered 401: saved, unused until its header is fixed.
        pendingKey: { code: 'key_rejected', summary: 'Status rejected the key.', checkedAt: 1792083600000 },
      },
      secretRefId: 'secret_scenario_status',
      lifecycle: 'pending',
    },
    binding: {
      agentId: RESEARCHER,
      connectionAccountId: ACCOUNT_STATUS,
      providerId: 'scenario-status',
      allowedCapabilities: [],
      enabled: true,
    },
  },
  {
    account: {
      id: ACCOUNT_SHEETS,
      workspaceId: WORKSPACE,
      ownerKind: 'team',
      createdByMembershipId: OWNER,
      providerId: 'google',
      label: 'Google Sheets (team)',
      policy: {
        kind: 'managed',
        adapterId: 'composio',
        toolkit: 'googlesheets',
        principalRef: 'principal_scenario',
        accountRef: 'account_scenario_sheets',
        allowedCapabilities: ['sheets.values.get', 'sheets.spreadsheets.create'],
        providerGeneration: 3,
        providerLineage: 'lineage_scenario',
      },
      secretRefId: 'secret_scenario_sheets',
      lifecycle: 'ready',
    },
    // Limited to two spreadsheets: one an Admin chose, one the concierge created.
    // Each entry is the base32 of a Google file id; the labels name them.
    binding: {
      agentId: CONCIERGE,
      connectionAccountId: ACCOUNT_SHEETS,
      providerId: 'google',
      allowedCapabilities: ['sheets.values.get', 'sheets.spreadsheets.create'],
      resourceConstraints: { googleFiles: [SHEETS_BUDGET_ENTRY, SHEETS_REPORT_ENTRY] },
      resourceLabels: {
        googleFiles: {
          [SHEETS_BUDGET_ENTRY]: {
            name: 'Scenario Budget', mimeType: 'application/vnd.google-apps.spreadsheet', checkedAt: SCENARIO_NOW - HOUR,
          },
          [SHEETS_REPORT_ENTRY]: {
            name: 'Weekly report', mimeType: 'application/vnd.google-apps.spreadsheet', byAgent: true,
          },
        },
      },
      enabled: true,
    },
  },
  // One account per key shape only keySending or hostPaths describes; each keeps its keys in the v2 slots.
  keyShapeConnection(ACCOUNT_MAPS, 'scenario-maps', 'Maps (query key)', {
    kind: 'api',
    allowedHosts: ['maps.example.com'],
    pathPrefixes: ['/maps/api/'],
    headerName: 'Authorization',
    keySending: { kind: 'parts', parts: [{ label: 'API key', query: 'key' }] },
    allowedMethods: ['GET'],
    authMode: 'credential',
  }),
  keyShapeConnection(ACCOUNT_METRICS, 'scenario-metrics', 'Metrics (two keys)', {
    kind: 'api',
    allowedHosts: ['metrics.example.com'],
    pathPrefixes: ['/api/'],
    headerName: 'DD-API-KEY',
    keySending: {
      kind: 'parts',
      parts: [
        { label: 'API key', header: 'DD-API-KEY' },
        { label: 'Application key', header: 'DD-APPLICATION-KEY' },
      ],
    },
    allowedMethods: ['GET', 'POST'],
    authMode: 'credential',
  }),
  keyShapeConnection(ACCOUNT_FILES, 'scenario-files', 'Files (paths per host)', {
    kind: 'api',
    allowedHosts: ['files.example.com', 'upload.files.example.com'],
    pathPrefixes: ['/2.0/', '/api/2.0/'],
    headerName: 'Authorization',
    headerValuePrefix: 'Bearer ',
    hostPaths: [
      { host: 'files.example.com', pathPrefixes: ['/2.0/'] },
      { host: 'upload.files.example.com', pathPrefixes: ['/api/2.0/'] },
    ],
    allowedMethods: ['GET', 'POST'],
    authMode: 'credential',
  }),
  keyShapeConnection(ACCOUNT_AUTOMATIONS, 'scenario-automations', 'Automations (server URL)', {
    kind: 'mcp',
    url: 'https://automations.example.com/',
    transport: 'streamable-http',
    authMode: 'bearer',
    headerNames: [],
    keySending: { kind: 'server_url' },
    discoveredTools: [{ name: 'run_automation' }],
    allowedTools: ['run_automation'],
  }),
  // Custom sign-ins: one per grant, and one turned off with each reason only they have.
  keyShapeConnection(ACCOUNT_LEDGER, 'scenario-ledger', 'Ledger (sign-in)', {
    kind: 'api',
    allowedHosts: ['api.ledger.example.com'],
    pathPrefixes: ['/v2/'],
    headerName: 'Authorization',
    headerValuePrefix: 'Bearer ',
    allowedMethods: ['GET', 'POST'],
    authMode: 'oauth',
    oauthProvider: 'custom',
    oauthServer: { issuer: 'https://login.ledger.example.com/', resource: 'https://api.ledger.example.com/' },
    oauthScopes: ['ledger.read', 'offline_access'],
    oauthAttemptId: SIGN_IN_ATTEMPTS.ledger,
  }),
  keyShapeConnection(ACCOUNT_SHIPPING, 'scenario-shipping', 'Shipping (client credentials)', {
    kind: 'api',
    allowedHosts: ['api.shipping.example.com'],
    pathPrefixes: ['/'],
    headerName: 'Authorization',
    headerValuePrefix: 'Bearer ',
    allowedMethods: ['GET'],
    authMode: 'oauth',
    oauthProvider: 'custom',
    oauthGrant: 'client_credentials',
    oauthServer: { tokenEndpoint: 'https://auth.shipping-id.example.net/oauth/token', audience: 'https://api.shipping.example.com' },
    oauthScopes: [],
    oauthAttemptId: SIGN_IN_ATTEMPTS.shipping,
  }),
  keyShapeConnection(ACCOUNT_BILLING, 'scenario-billing', 'Billing (app refused)', {
    kind: 'api',
    allowedHosts: ['api.billing.example.com'],
    pathPrefixes: ['/v1/'],
    headerName: 'Authorization',
    headerValuePrefix: 'Bearer ',
    allowedMethods: ['GET'],
    authMode: 'oauth',
    oauthProvider: 'custom',
    oauthGrant: 'client_credentials',
    oauthServer: { tokenEndpoint: 'https://api.billing.example.com/oauth2/token' },
    oauthScopes: ['invoices:read'],
    oauthAttemptId: SIGN_IN_ATTEMPTS.billing,
    // The token endpoint answered invalid_client to the saved secret.
    attention: { code: 'oauth_client_rejected', status: 401, at: 1792083600000 },
  }, 'needs_attention'),
  keyShapeConnection(ACCOUNT_CRM, 'scenario-crm', 'CRM (sign-in not renewable)', {
    kind: 'api',
    allowedHosts: ['api.crm.example.com'],
    pathPrefixes: ['/'],
    headerName: 'Authorization',
    headerValuePrefix: 'Bearer ',
    allowedMethods: ['GET', 'PATCH'],
    authMode: 'oauth',
    oauthProvider: 'custom',
    oauthGrant: 'authorization_code',
    oauthServer: {
      authorizationEndpoint: 'https://crm.example.com/oauth/authorize',
      tokenEndpoint: 'https://crm.example.com/oauth/token',
    },
    oauthScopes: ['contacts.read', 'contacts.write'],
    oauthAttemptId: SIGN_IN_ATTEMPTS.crm,
    // Its sign-in expired and the service had given Chickpea no refresh token.
    attention: { code: 'sign_in_not_renewable', at: 1792083600000 },
  }, 'needs_attention'),
];

function keyShapeConnection(
  id: string,
  providerId: string,
  label: string,
  policy: ConnectionAccountApiPolicy | ConnectionAccountMcpPolicy,
  lifecycle: 'ready' | 'needs_attention' = 'ready',
): AgentOwnedConnectionInput {
  return {
    account: {
      id,
      workspaceId: WORKSPACE,
      ownerKind: 'team',
      createdByMembershipId: OWNER,
      providerId,
      label,
      policy,
      secretRefId: `secret_${id}`,
      lifecycle,
    },
    binding: {
      agentId: RESEARCHER,
      connectionAccountId: id,
      providerId,
      allowedCapabilities: policy.kind === 'api' ? policy.allowedMethods : policy.allowedTools,
      enabled: true,
    },
  };
}

const NOTES_DATABASE = '5c3e1a2b-7d4f-4e6a-9b8c-0d1e2f3a4b5c';
const NOTES_HANDBOOK = '6d4f2b3c-8e5a-4f7b-8c9d-1e2f3a4b5c6d';

/**
 * One Notion sign-in that two Agents share: the owner signed in for the
 * researcher, and a member added the concierge, limited to one of its pages.
 */
const NOTES_SIGN_IN: SignInGroupPolicy = {
  adapterId: 'composio',
  toolkit: 'notion',
  principalRef: 'principal_scenario',
  accountRef: 'account_scenario_notes',
  signIn: { person: 'notion:workspace-scenario:user-scenario', accessLane: 'write', signedBy: OWNER },
  grantSummary: {
    items: [
      { id: NOTES_DATABASE, type: 'database', label: 'Scenario Notes' },
      { id: NOTES_HANDBOOK, type: 'page', label: 'Scenario Handbook' },
    ],
    truncated: true,
  },
  providerGeneration: 3,
  providerLineage: 'lineage_scenario',
};

function notesConnection(
  id: string,
  agentId: string,
  createdByMembershipId: string,
  allowedCapabilities: string[],
  oauthAttemptId?: string,
  notionPages?: string[],
): AgentOwnedConnectionInput {
  return {
    account: {
      id,
      workspaceId: WORKSPACE,
      ownerKind: 'team',
      createdByMembershipId,
      providerId: 'notion',
      label: 'Notes (managed)',
      policy: {
        kind: 'managed',
        ...NOTES_SIGN_IN,
        allowedCapabilities,
        ...(oauthAttemptId ? { oauthAttemptId } : {}),
      },
      secretRefId: `secret_${id}`,
      lifecycle: 'ready',
    },
    binding: {
      agentId,
      connectionAccountId: id,
      providerId: 'notion',
      allowedCapabilities,
      ...(notionPages ? { resourceConstraints: { notionPages } } : {}),
      enabled: true,
    },
  };
}

const SCHEDULES: readonly AgentScheduleReferenceInput[] = [
  {
    scheduleId: 'schedule_scenario_daily',
    agentId: RESEARCHER,
    workspaceId: WORKSPACE,
    channelId: CHANNEL_RESEARCH,
    destinationKind: 'channel',
    destinationBindingDigest: null,
    createdByMembershipId: OWNER,
    runsAsMembershipId: OWNER,
    authorityReceiptId: 'receipt_scenario_daily',
    requiredConnectionAccountIds: [ACCOUNT_WEATHER, ACCOUNT_MAIL],
    boundRoutineVersion: 2,
    state: 'active',
  },
  {
    scheduleId: 'schedule_scenario_direct',
    agentId: RESEARCHER,
    workspaceId: WORKSPACE,
    channelId: DIRECT_CHANNEL,
    destinationKind: 'direct_thread',
    destinationBindingDigest: '5c'.repeat(32),
    createdByMembershipId: MEMBER,
    runsAsMembershipId: MEMBER,
    authorityReceiptId: 'receipt_scenario_direct',
    requiredConnectionAccountIds: [ACCOUNT_TRACKER],
    connectionPauseAccountIds: [ACCOUNT_TRACKER],
    connectionPausePreservesState: true,
    state: 'needs_attention',
  },
  {
    scheduleId: 'schedule_scenario_legacy',
    agentId: CONCIERGE,
    workspaceId: WORKSPACE,
    channelId: CHANNEL_PRIVATE,
    createdByMembershipId: MEMBER,
    runsAsMembershipId: MEMBER,
    authorityReceiptId: 'receipt_scenario_legacy',
    requiredConnectionAccountIds: [],
    state: 'active',
  },
  {
    scheduleId: 'schedule_scenario_archive_active',
    agentId: ARCHIVIST,
    workspaceId: WORKSPACE,
    channelId: CHANNEL_RESEARCH,
    createdByMembershipId: OWNER,
    runsAsMembershipId: OWNER,
    authorityReceiptId: 'receipt_scenario_archive_active',
    requiredConnectionAccountIds: [],
    state: 'active',
  },
  {
    scheduleId: 'schedule_scenario_archive_outage',
    agentId: ARCHIVIST,
    workspaceId: WORKSPACE,
    channelId: CHANNEL_RESEARCH,
    createdByMembershipId: OWNER,
    runsAsMembershipId: OWNER,
    authorityReceiptId: 'receipt_scenario_archive_outage',
    requiredConnectionAccountIds: [ACCOUNT_WEATHER],
    connectionPauseAccountIds: [ACCOUNT_WEATHER],
    state: 'needs_attention',
  },
];

const PUBLIC_CONTEXT: readonly SlackPublicContextEntryInput[] = [
  {
    workspaceId: WORKSPACE,
    channelId: CHANNEL_RESEARCH,
    rootTs: ROOT_TS,
    messageTs: ROOT_TS,
    role: 'human',
    text: 'Can someone pull the synthetic quarterly report?',
    authorId: 'U0SCENARIOMEM',
    files: [{ name: 'report-q3.csv', type: 'csv', sizeBytes: 2048 }],
    fileRefs: [{ id: 'F0SCENARIOCSV', name: 'report-q3.csv', mimeType: 'text/csv', sizeBytes: 2048 }],
  },
  {
    workspaceId: WORKSPACE,
    channelId: CHANNEL_RESEARCH,
    rootTs: ROOT_TS,
    messageTs: APP_TS,
    role: 'app',
    text: 'Report job queued.',
    authorId: 'B0SCENARIOJOB',
    authorName: 'Scenario Jobs',
  },
  {
    workspaceId: WORKSPACE,
    channelId: CHANNEL_RESEARCH,
    rootTs: ROOT_TS,
    messageTs: AGENT_TS,
    role: 'agent',
    agentId: RESEARCHER,
    text: 'Here is the first summary.',
    authorName: 'Scenario Researcher',
    images: [{ id: 'F0SCENARIOIMG', name: 'chart.png', mimeType: 'image/png', sizeBytes: 4096 }],
    contentVersionTs: AGENT_TS,
  },
  {
    workspaceId: WORKSPACE,
    channelId: CHANNEL_RESEARCH,
    rootTs: ROOT_TS,
    messageTs: AGENT_TS,
    role: 'agent',
    agentId: RESEARCHER,
    text: 'Here is the revised summary.',
    contentVersionTs: EDIT_TS,
  },
];

const SEEDED_CONTEXT: readonly SlackPublicContextEntryInput[] = [
  {
    workspaceId: WORKSPACE,
    channelId: CHANNEL_PRIVATE,
    rootTs: SECOND_ROOT_TS,
    messageTs: SECOND_ROOT_TS,
    role: 'app',
    text: 'Synthetic alert: queue depth above threshold.',
    authorId: 'B0SCENARIOALR',
    authorName: 'Scenario Alerts',
    gapBeforeTs: SECOND_REPLY_TS,
  },
  {
    workspaceId: WORKSPACE,
    channelId: CHANNEL_PRIVATE,
    rootTs: SECOND_ROOT_TS,
    messageTs: SECOND_REPLY_TS,
    role: 'human',
    text: 'Looking into it.',
    authorId: 'U0SCENARIOOWN',
    files: [],
  },
];

const LEGACY_SECRET_KEYS = [
  `mcp.${RESEARCHER}.mcp_scenario_tracker.bearer`,
  `mcp.${RESEARCHER}.mcp_scenario_tracker.header.X-Workspace`,
  `mcp.${RESEARCHER}.mcp_scenario_docs.oauth.tokens`,
  `connector.${RESEARCHER}.api_scenario_weather.credential`,
  `connector.${RESEARCHER}.api_scenario_calendar.oauth.tokens`,
];
const CURRENT_SECRET_KEYS = [
  `mcp.${RESEARCHER}.credential.${credentialRef(1)}.bearer`,
  `mcp.${RESEARCHER}.credential.${credentialRef(2)}.oauth.tokens`,
  `connector.${RESEARCHER}.credential.${credentialRef(3)}.credential`,
  `mcp.${ACCOUNT_DOCS}.account.oauth.tokens`,
  `connector.${ACCOUNT_CALENDAR}.account.oauth.tokens`,
];

/**
 * Each custom sign-in's records under the API lane's keys, shaped as
 * config/api-oauth-custom.ts reads them: the person's registered app, a token
 * bundle bound to that app's record and the account's attempt, and a sign-in
 * in flight. An app the token endpoint refused keeps its client ID and loses
 * its secret.
 */
const CUSTOM_SIGN_IN_RECORDS: ReadonlyArray<readonly [string, string]> = (() => {
  const key = (account: string, record: string) => `connector.${account}.account.oauth.${record}`;
  const binding = (raw: string) => createHash('sha256').update(raw).digest('base64url');
  const ledgerClient = JSON.stringify({
    kind: 'registered',
    authorizationServerUrl: 'https://login.ledger.example.com/',
    callbackUrl: 'https://chickpea.example.com/oauth/api/callback',
    clientInformation: { client_id: 'ledger-chickpea', client_secret: 'synthetic-ledger-secret', token_endpoint_auth_method: 'client_secret_basic' },
  });
  const shippingClient = JSON.stringify({
    kind: 'registered',
    tokenEndpointHost: 'auth.shipping-id.example.net',
    clientInformation: { client_id: 'shipping-m2m', client_secret: 'synthetic-shipping-secret', token_endpoint_auth_method: 'client_secret_post' },
  });
  const crmClient = JSON.stringify({
    kind: 'registered',
    clientInformation: { client_id: 'crm-chickpea', token_endpoint_auth_method: 'none' },
  });
  return [
    [key(ACCOUNT_LEDGER, 'client'), ledgerClient],
    [key(ACCOUNT_LEDGER, 'tokens'), JSON.stringify({
      provider: 'custom',
      grant: 'authorization_code',
      clientKind: 'registered',
      clientBinding: binding(ledgerClient),
      oauthAttemptId: SIGN_IN_ATTEMPTS.ledger,
      accessToken: 'synthetic-ledger-access',
      refreshToken: 'synthetic-ledger-refresh',
      tokenType: 'Bearer',
      expiresIn: 3_600,
      scope: 'ledger.read offline_access',
      obtainedAt: SCENARIO_NOW - 600_000,
      issuer: 'https://login.ledger.example.com/',
      tokenEndpoint: 'https://login.ledger.example.com/oauth/token',
    })],
    [key(ACCOUNT_SHIPPING, 'client'), shippingClient],
    [key(ACCOUNT_SHIPPING, 'tokens'), JSON.stringify({
      provider: 'custom',
      grant: 'client_credentials',
      clientKind: 'registered',
      clientBinding: binding(shippingClient),
      oauthAttemptId: SIGN_IN_ATTEMPTS.shipping,
      accessToken: 'synthetic-shipping-access',
      tokenType: 'Bearer',
      expiresIn: 86_400,
      obtainedAt: SCENARIO_NOW - 600_000,
      tokenEndpoint: 'https://auth.shipping-id.example.net/oauth/token',
    })],
    [key(ACCOUNT_BILLING, 'client'), JSON.stringify({
      kind: 'registered',
      clientInformation: { client_id: 'billing-m2m', token_endpoint_auth_method: 'client_secret_basic' },
    })],
    [key(ACCOUNT_CRM, 'client'), crmClient],
    [key(ACCOUNT_CRM, 'pending'), JSON.stringify({
      provider: 'custom',
      state: 'synthetic-crm-state',
      codeVerifier: 'synthetic-crm-verifier',
      expiresAt: SCENARIO_NOW + 600_000,
      callbackUrl: 'https://chickpea.example.com/oauth/api/callback',
      authorizationEndpoint: 'https://crm.example.com/oauth/authorize',
      tokenEndpoint: 'https://crm.example.com/oauth/token',
      scopes: ['contacts.read', 'contacts.write'],
      clientBinding: binding(crmClient),
      oauthAttemptId: SIGN_IN_ATTEMPTS.crm,
    })],
  ];
})();

const BILLING_LOGIN = `wl_${'5ce4a210'.repeat(4)}`;
const DESK_LOGIN = `wl_${'d35c0b17'.repeat(4)}`;

/**
 * The browser's settings rows, shaped as src/browser writes them: the
 * connected key and project, the website-login catalog, each login's
 * runtime state, the provider objects queued for deletion, and a month's
 * usage. Login secrets live in the encrypted realm, outside the contract.
 */
function writeBrowser({ settings }: ConfigStorageStores): void {
  settings.setSetting('browser.browserbase.apiKey', 'synthetic-browserbase-key');
  settings.setSetting('browser.browserbase.projectId', 'proj_scenario');
  settings.setSetting('browser.logins.v1', JSON.stringify([
    {
      id: BILLING_LOGIN, host: 'billing.example.com', label: 'Billing portal', ownerKind: 'team',
      createdByMembershipId: OWNER, method: 'credentials', username: 'ops@example.com', createdAt: SCENARIO_NOW - DAY,
    },
    {
      id: DESK_LOGIN, host: 'desk.example.com:8443', label: 'Desk', ownerKind: 'member', ownerMembershipId: MEMBER,
      createdByMembershipId: MEMBER, method: 'handoff', createdAt: SCENARIO_NOW - HOUR,
    },
  ]));
  settings.setSetting(`website_login_state.${BILLING_LOGIN}`, JSON.stringify({
    contextId: 'ctx_scenario_billing', lastUsedAt: SCENARIO_NOW - HOUR,
  }));
  settings.setSetting(`website_login_state.${DESK_LOGIN}`, JSON.stringify({
    contextId: 'ctx_scenario_desk', handoffSessionId: 'sess_scenario_handoff', lastUsedAt: SCENARIO_NOW - HOUR,
  }));
  settings.setSetting('browser.pendingContextDeletions', JSON.stringify([
    { contextId: 'ctx_scenario_removed', handoffSessionId: 'sess_scenario_removed', queuedAt: SCENARIO_NOW - HOUR },
    { contextId: 'ctx_scenario_unrecorded', queuedAt: SCENARIO_NOW - HOUR },
  ]));
  settings.setSetting('browser.monthlyUsage.2026-10', JSON.stringify({
    sessions: 2, seconds: 540, sessionIds: ['sess_scenario_first', 'sess_scenario_second'],
  }));
  // A hosted installation's session leases and metered time.
  settings.setSetting('browser.sessionLeases', JSON.stringify({
    leases: {
      '7c9e6679-7425-40de-944b-e07fc1f90ae7': {
        startedAt: SCENARIO_NOW - 120_000, leaseUntil: SCENARIO_NOW + 540_000,
        sessionId: 'sess_scenario_leased', contextId: 'ctx_scenario_billing',
      },
      '16fd2706-8baf-433b-82eb-8c7fada847da': { startedAt: SCENARIO_NOW - 30_000, leaseUntil: SCENARIO_NOW + 570_000 },
    },
    recentCreations: [SCENARIO_NOW - 30_000],
  }));
  settings.setSetting('browser.monthlyBrowserSeconds.2026-10', JSON.stringify({ seconds: 1_800 }));
}

function must(done: boolean, step: string): void {
  if (!done) throw new Error(`Config storage scenario step did not apply: ${step}`);
}

function writeGateway({ config, settings }: ConfigStorageStores): void {
  settings.setSetting(DEPLOYMENT_IDENTITY_KEY, JSON.stringify({
    version: 1,
    deploymentId: DEPLOYMENT_ID,
    publicKey: { kty: 'EC', crv: 'P-256', x: 'c2NlbmFyaW8tcHVibGljLXg', y: 'c2NlbmFyaW8tcHVibGljLXk' },
    privateKeyEnvelope: {
      version: 1,
      algorithm: 'AES-GCM-256',
      keyId: 'scenario-key',
      nonce: 'c2NlbmFyaW8tbm9uY2U',
      ciphertext: 'c2NlbmFyaW8tY2lwaGVydGV4dA',
    },
    createdAt: SCENARIO_NOW - DAY,
  }));
  const claim = JSON.stringify({
    claimId: 'claim_scenario_first',
    expiresAt: SCENARIO_NOW + HOUR,
    authorizationUrl: 'https://gateway.example.com/claims/claim_scenario_first',
  });
  settings.setSetting(GATEWAY_CLAIM_KEY, claim);
  const binding: GatewayWorkspaceBinding = {
    bindingId: 'binding_scenario',
    deploymentId: DEPLOYMENT_ID,
    workspaceId: WORKSPACE,
    appId: 'A0SCENARIO',
    clientId: '1000000000.2000000000',
    botUserId: 'U0SCENARIOBOT',
    installerSlackUserId: 'U0SCENARIOOWN',
    sessionUrl: 'wss://gateway.example.com/sessions/binding_scenario',
    installedAt: SCENARIO_NOW - HOUR,
  };
  must(config.retainGatewayInstallation({ expectedClaim: claim, binding, now: SCENARIO_NOW }), 'retain gateway');
  settings.setSetting(GATEWAY_CLAIM_KEY, JSON.stringify({
    claimId: 'claim_scenario_second',
    expiresAt: SCENARIO_NOW + 2 * HOUR,
    authorizationUrl: 'https://gateway.example.com/claims/claim_scenario_second',
    setupId: 'setup_scenario',
    setupRevision: 2,
  }));
}

function writeModelPolicy(config: ConfigStoreLogic): void {
  // The gateway install writes an already-activated cutover row; a round trip also writes the prepare and activate paths.
  const installed = config.getWorkspaceInstallation(WORKSPACE)!;
  config.rollbackChickpeaCutover({ workspaceId: WORKSPACE, expectedInstallationRevision: installed.revision });
  const prepared = config.prepareChickpeaCutover({ workspaceId: WORKSPACE, legacyEnvironmentModel: 'openai/gpt-5.5' });
  config.activateChickpeaCutover({
    workspaceId: WORKSPACE,
    expectedInstallationRevision: prepared.installationRevision,
    expectedDefaultRevision: prepared.defaultRevision,
    defaultReady: true,
  });
  config.putWorkspaceModelDefault({
    workspaceId: WORKSPACE,
    modelId: 'anthropic/claude-sonnet-4-5',
    effort: 'medium',
    provenance: 'admin_selected',
    lastChangedByMembershipId: OWNER,
  });
  config.putWorkspaceModelRole({
    workspaceId: WORKSPACE,
    role: 'image',
    modelId: 'openai/gpt-image-1',
    lastChangedByMembershipId: OWNER,
  });
  config.putWorkspaceModelRole({
    workspaceId: WORKSPACE,
    role: 'coding',
    modelId: 'anthropic/claude-opus-4-1',
    effort: 'xhigh',
  });
}

function writeChannels(config: ConfigStoreLogic): void {
  for (const channel of CHANNELS) config.putChannel(channel, 0);
  config.putChannel({ ...CHANNELS[0]!, label: 'scenario-research-desk' }, 1);
  config.putAgentChannelGrant({
    workspaceId: WORKSPACE,
    channelId: CHANNEL_RESEARCH,
    agentId: RESEARCHER,
    status: 'active',
    createdByMembershipId: OWNER,
    channelLabel: 'scenario-research-desk',
    channelIsPrivate: false,
  }, undefined, 'system');
  config.putAgentChannelGrant({
    workspaceId: WORKSPACE,
    channelId: CHANNEL_PRIVATE,
    agentId: CONCIERGE,
    status: 'pending',
    createdByMembershipId: MEMBER,
    channelIsPrivate: true,
  }, undefined, 'system');
  config.putAgentChannelGrant({
    workspaceId: WORKSPACE,
    channelId: CHANNEL_RESEARCH,
    agentId: ARCHIVIST,
    status: 'active',
    createdByMembershipId: OWNER,
    channelLabel: 'scenario-research-desk',
    channelIsPrivate: false,
  }, undefined, 'system');
  must(config.refreshChannelLabel(WORKSPACE, CHANNEL_RESEARCH, 'scenario-research-hub'), 'refresh channel label');
}

function writeThreads(config: ConfigStoreLogic): void {
  config.putAgentThreadRoute({
    workspaceId: WORKSPACE,
    channelId: CHANNEL_RESEARCH,
    threadTs: ROOT_TS,
    agentId: RESEARCHER,
    agentGeneration: config.getAgent(RESEARCHER).configurationGeneration!,
    ownerIncarnation: 2,
    handoff: {
      transferMessageTs: TRANSFER_TS,
      previousAgentId: CONCIERGE,
      context: [
        { messageTs: ROOT_TS, role: 'human', text: 'Can someone pull the synthetic quarterly report?' },
        { messageTs: TRANSFER_TS, role: 'agent', text: 'Handing this to the researcher.', agentId: CONCIERGE },
        { messageTs: APP_TS, role: 'app', text: 'Report job queued.' },
      ],
    },
  }, 0);
  const concierge = config.getAgent(CONCIERGE).configurationGeneration!;
  config.putAgentThreadRoute({
    workspaceId: WORKSPACE,
    channelId: CHANNEL_PRIVATE,
    threadTs: SECOND_ROOT_TS,
    agentId: CONCIERGE,
    agentGeneration: concierge,
  }, 0);
  config.putAgentThreadRoute({
    workspaceId: WORKSPACE,
    channelId: CHANNEL_PRIVATE,
    threadTs: SECOND_ROOT_TS,
    agentId: CONCIERGE,
    agentGeneration: concierge,
    ownerIncarnation: 3,
    handoff: { transferMessageTs: SECOND_TRANSFER_TS, previousAgentId: RESEARCHER },
  }, 1);
  for (const entry of PUBLIC_CONTEXT) config.putSlackPublicContext(entry);
  must(config.seedSlackPublicContext([...SEEDED_CONTEXT]) === SEEDED_CONTEXT.length, 'seed public context');
}

function writeConnections(config: ConfigStoreLogic): void {
  for (const connection of CONNECTIONS) config.createAgentOwnedConnection(connection, 'system');
  const notes = config.createAgentOwnedConnection(
    notesConnection(ACCOUNT_NOTES, RESEARCHER, OWNER, ['notion.content.search', 'notion.pages.create']),
    'system',
  ).account;
  // v0.1.37 has no sign-in groups: its fixture records the database without the concierge's account.
  if ('applySignInGroup' in config) {
    config.applySignInGroup({
      adapterId: NOTES_SIGN_IN.adapterId,
      accountRef: NOTES_SIGN_IN.accountRef,
      members: [{ connectionAccountId: notes.id, expectedRevision: notes.revision }],
      shared: NOTES_SIGN_IN,
      join: notesConnection(
        ACCOUNT_NOTES_SHARED, CONCIERGE, MEMBER, ['notion.content.search'], '2c3d4e5f-6071-4829-b0c1-d2e3f4a5b6c7',
        [NOTES_HANDBOOK],
      ),
    }, 'system');
  }
  const weather = CONNECTIONS[0]!;
  config.putConnectionAccount({
    ...weather.account,
    label: 'Weather (team, renamed)',
    identity: { workspaceName: 'Example Workspace', accountName: 'weather-team' },
  }, 1, 'system');
  config.putAgentConnectionBinding({ ...weather.binding, allowedCapabilities: ['GET', 'HEAD'] }, 'system');

  const researcher = config.getAgent(RESEARCHER);
  const weatherApi = researcher.apiConnections.find(({ id }) => id === 'api_scenario_weather')!;
  must(config.markApiCredentialReady({
    agentId: RESEARCHER,
    connectionId: weatherApi.id,
    credentialRef: weatherApi.credentialRef!,
  }, { kind: 'creator', membershipId: researcher.creatorMembershipId! }), 'mark API credential ready');
  const docs = config.getAgent(RESEARCHER).mcpServers.find(({ id }) => id === 'mcp_scenario_docs')!;
  must(config.markOAuthReauthorizationRequired({
    lane: 'mcp',
    agentId: RESEARCHER,
    connectionId: docs.id,
    credentialRef: docs.credentialRef!,
    serverUrl: docs.url,
  }), 'mark MCP OAuth reauthorization');
}

function writeSchedules(config: ConfigStoreLogic): void {
  for (const schedule of SCHEDULES) config.putAgentScheduleReference(schedule, 0, 'system');
  config.putAgentScheduleReference({ ...SCHEDULES[0]!, boundRoutineVersion: 3 }, 1, 'system');
  must(config.retireAgentScheduleReference('schedule_scenario_legacy', 'system'), 'retire schedule');
}

function writeAgentChanges(config: ConfigStoreLogic): void {
  const concierge = config.getAgent(CONCIERGE);
  config.updateAgent(CONCIERGE, {
    description: 'Front desk for synthetic visitors.',
    slackPresence: {
      ...concierge.slackPresence!,
      avatar: { kind: 'uploaded', revision: 2, url: 'https://assets.example.com/avatars/concierge-2.png' },
    },
  }, concierge.revision, 'system');
  config.putAgentModelRole({ agentId: RESEARCHER, role: 'coding', modelId: 'openai/gpt-5.5-codex' }, undefined, 'system');
  config.putAgentModelRole({ agentId: CONCIERGE, role: 'image' }, undefined, 'system');
  config.setWorkspaceDefaultAgent(WORKSPACE, RESEARCHER);

  const archivist = config.getAgent(ARCHIVIST);
  config.archiveAgent(ARCHIVIST, {
    expectedRevision: archivist.revision,
    expectedCredentialIncarnation: archivist.credentialIncarnation!,
  }, 'system');
  const temporary = config.getAgent(TEMPORARY);
  must(config.deleteAgentWithMemory(
    TEMPORARY,
    'delete_scenario_temporary',
    temporary.revision,
    temporary.credentialIncarnation!,
  ), 'delete Agent with memory');
}

/**
 * An Agent a recipe created, with the setup that waits on it and the request's
 * replay record. Its creator pressed start, and the start is unresolved.
 * Releases before the recipe store keep neither the record nor the column.
 */
function writeRecipeAgent(config: ConfigStoreLogic): void {
  if (!('createAgentFromRecipe' in config)) return;
  const created = createAgentFromRecipe(config, {
    workspaceId: WORKSPACE,
    membershipId: MEMBER,
    requestId: 'request_scenario_recipe',
    payloadDigest: createHash('sha256').update('scenario-recipe-request').digest('hex'),
    expiresAt: SCENARIO_NOW + HOUR,
    creationFence: { credentialIncarnation: incarnation(6) },
    agent: {
      id: REPORTER,
      name: 'Scenario Reporter',
      description: 'Posts a synthetic weekly report.',
      instructions: 'Report the three largest changes each week.',
      enabled: true,
      lifecycle: 'active',
      creatorMembershipId: MEMBER,
      editPolicy: 'creator_and_admins',
      unplacedDmAccess: 'creator_only',
      slackPresence: {
        requestedHandle: 'scenario-reporter',
        normalizedHandle: 'scenario-reporter',
        desiredState: 'active',
        health: 'pending',
        avatar: { kind: 'generated', revision: 1, seed: 'chickpea-avatar-v1:02:agent_scenario_reporter' },
      },
      ...NO_CONNECTIONS,
    },
    pendingSetup: {
      version: 1,
      channelId: CHANNEL_RESEARCH,
      services: [{ service: 'notion', required: true }, { service: 'linear', required: false }],
      schedules: [
        {
          key: 'weekly',
          name: 'Weekly report',
          task: 'Post the weekly report for Example Workspace.',
          cron: '0 9 * * 1',
          timezone: 'America/Los_Angeles',
          post: 'always',
          services: ['notion'],
        },
        {
          key: 'changes',
          name: 'Change watch',
          task: 'Post when the synthetic totals change.',
          cron: '30 14 * * *',
          timezone: 'America/Los_Angeles',
          post: 'when_changed',
          services: [],
        },
      ],
    },
  });
  must(created.outcome === 'created', 'create Agent from recipe');
  const { agentRevision, pendingSetup } = getAgentPendingSetup(config, REPORTER);
  must(updateAgentPendingSetup(config, REPORTER, {
    ...pendingSetup!,
    activation: {
      id: 'activation_scenario',
      channelId: CHANNEL_RESEARCH,
      actorMembershipId: MEMBER,
      schedules: [{
        key: 'changes',
        scheduleId: recipeRoutineId(REPORTER, incarnation(6), 'activation_scenario', 'changes'),
        requiredConnectionAccountIds: [],
      }],
    },
  }, agentRevision, 'system').outcome === 'written', 'record a start');
}

export function writeConfigStorageScenario(kit: ConfigStorageKit, db: StateDb): void {
  const stores = kit(db);
  const { config, settings } = stores;
  writeGateway(stores);
  writeModelPolicy(config);
  for (const [agent, credentialIncarnation, firstAsk] of AGENTS) config.createAgent(agent, { credentialIncarnation }, firstAsk);
  writeChannels(config);
  writeThreads(config);
  writeConnections(config);
  writeSchedules(config);
  writeAgentChanges(config);
  writeRecipeAgent(config);
  // The release generator also runs this scenario against pre-funding stores.
  if (db.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'config_agent_funding'")) {
    const result = writeAgentFunding(config, {
      agentId: RESEARCHER, actorMembershipId: OWNER,
      expectedRevision: config.getAgent(RESEARCHER).revision,
      expectedComparison: readAgentFunding(config, RESEARCHER).comparison,
      choice: { kind: 'engine', engine: 'claude-code', modelPin: 'anthropic/claude-sonnet-4-5' },
    });
    if (result.outcome !== 'written') throw new Error(result.reason);
  }
  for (const key of [...LEGACY_SECRET_KEYS, ...CURRENT_SECRET_KEYS]) {
    settings.setSetting(key, JSON.stringify({ synthetic: key }));
  }
  for (const [key, value] of CUSTOM_SIGN_IN_RECORDS) settings.setSetting(key, value);
  if (stores.workspaceConnections) {
    for (const vendor of ['anthropic', 'openai']) {
      settings.setSetting('provider.' + vendor + '.connection', JSON.stringify({
        version: 2, installationId: 'synthetic_installation', workspaceId: 'synthetic_workspace', vendor,
        revision: 'ebf8d654-d49f-4116-b289-036cc2f1ff25', method: 'subscription',
        subscription: {
          generation: '73398570-352a-42e5-bbf6-9d155254b28e', revision: '6098f317-f2d2-4abb-9964-19b471ea391d',
          accessProof: 'a'.repeat(64), expiresAt: vendor === 'openai' ? SCENARIO_NOW + DAY : null,
          ...(vendor === 'openai' && { refreshProof: 'b'.repeat(64), lastAttempt: SCENARIO_NOW }),
        },
      }));
    }
  }
  if (stores.memberConnections) {
    const generation = '73398570-352a-42e5-bbf6-9d155254b28e';
    const revision = 'ebf8d654-d49f-4116-b289-036cc2f1ff25';
    settings.setSetting('engine_subscription_state.codex.' + OWNER, JSON.stringify({
      version: 1,
      active: { generation, revision, expiresAt: SCENARIO_NOW + DAY, lastAttempt: SCENARIO_NOW,
        operation: { generation, revision, id: '6098f317-f2d2-4abb-9964-19b471ea391d', deadline: SCENARIO_NOW + 45000 } },
      pending: { attempt: 'f917196b-beac-48d8-a984-b959813c8668', baseG: generation, deadline: SCENARIO_NOW + 900000,
        interval: 5000, nextPollAt: SCENARIO_NOW + 5000 },
    }));
  }
  writeBrowser(stores);
  // An Owner chose that each new Agent is its own Slack app.
  settings.setSetting('slack.agent_apps.v1', JSON.stringify({ mode: 'own_app', changedBy: 'U0SCENARIOOWN', changedAt: SCENARIO_NOW }));
  // A restart runs the start-time cleanup, which deletes the legacy-format keys.
  kit(db);
}

/**
 * Reads back everything the scenario wrote, through the public store API
 * only, as plain JSON-serializable data. Must not write. The website logins
 * are read last, as the browser lists them; every config read runs before
 * that first await, so a caller's scenario clock still covers it.
 */
export async function readConfigStorageScenario(kit: ConfigStorageKit, db: StateDb): Promise<unknown> {
  const { config, settings } = kit(db);
  const agents = config.listAgents();
  const agentIds = agents.map(({ id }) => id);
  return {
    agents,
    // v0.1.37 kept no first ask, so its fixture reads null for every Agent.
    agentFirstAsks: agentIds.map((id) => 'getAgentFirstAsk' in config ? config.getAgentFirstAsk(id) : null),
    // A release before the column existed kept no pending setup, and this code reads none from what it stored.
    agentPendingSetups: agentIds.map((id) =>
      'getAgentPendingSetup' in config ? getAgentPendingSetup(config, id).pendingSetup : null),
    agentRecipeCreate: 'getAgentRecipeCreate' in config
      ? getAgentRecipeCreate(config, { workspaceId: WORKSPACE, membershipId: MEMBER, requestId: 'request_scenario_recipe' })
      : null,
    agentReferences: agentIds.map((id) => config.getAgentReferences(id)),
    channels: config.listChannels(),
    channelGrants: config.listAgentChannelGrants(),
    threadRoutes: THREADS.map(([channelId, threadTs]) =>
      config.getAgentThreadRoute(WORKSPACE, channelId, threadTs) ?? null),
    publicContext: THREADS.map(([channelId, rootTs]) =>
      config.listSlackPublicContext(WORKSPACE, channelId, rootTs)),
    recentAgentContext: config.listRecentSlackPublicContext({
      workspaceId: WORKSPACE,
      channelId: CHANNEL_RESEARCH,
      agentId: RESEARCHER,
      beforeMessageTs: String(SCENARIO_NOW / 1000),
      limit: 20,
    }),
    connectionAccounts: config.listConnectionAccounts(WORKSPACE),
    connectionBindings: agentIds.flatMap((id) => config.listAgentConnectionBindings(id)),
    scheduleReferences: agentIds.flatMap((id) => config.listAgentScheduleReferences(id)),
    workspaceInstallations: config.listWorkspaceInstallations(),
    workspaceModelDefault: config.getWorkspaceModelDefault(WORKSPACE) ?? null,
    workspaceModelRoles: MODEL_ROLES.map((role) => config.getWorkspaceModelRole(WORKSPACE, role) ?? null),
    agentModelRoles: agentIds.flatMap((id) =>
      MODEL_ROLES.flatMap((role) => config.getAgentModelRole(id, role) ?? [])),
    cutover: config.preflightChickpeaCutover(WORKSPACE),
    gateway: {
      deploymentIdentity: settings.getSetting(DEPLOYMENT_IDENTITY_KEY) ?? null,
      claim: settings.getSetting(GATEWAY_CLAIM_KEY) ?? null,
      binding: settings.getSetting(GATEWAY_BINDING_KEY) ?? null,
    },
    agentSecrets: Object.fromEntries([...LEGACY_SECRET_KEYS, ...CURRENT_SECRET_KEYS].map((key) =>
      [key, settings.getSetting(key) ?? null])),
    customSignInRecords: Object.fromEntries(CUSTOM_SIGN_IN_RECORDS.map(([key]) => [key, settings.getSetting(key) ?? null])),
    websiteLogins: await listWebsiteLogins({
      getSetting: async (key) => settings.getSetting(key),
      getSettings: async (keys) => settings.getSettings(keys),
    }),
    browserSessionUsage: await readBrowserSessionUsage({
      store: { getSettings: async (keys) => settings.getSettings(keys) },
      now: SCENARIO_NOW,
    }),
  };
}
