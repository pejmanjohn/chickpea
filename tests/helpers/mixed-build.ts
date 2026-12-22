import fixture from '../fixtures/released-plans/fields.json' with { type: 'json' };
import type { FlueSettlementCheckpointV1 } from '../../src/slack/turn-job-types.ts';

/** workerd quotes the method name and ends with a period. */
export function missingMethodError(name: string) {
  return new TypeError(`The RPC receiver does not implement the method "${name}".`);
}

// Generated from the released readers. Current parsers still validate values.
// Each edge names the reader used for that object or each entry in its list.
type Reader = keyof typeof fixture.fields;
type Child = Reader | ((value: Record<string, unknown>) => Reader);
const route: Child = value => value.source === 'chatgpt_plan' ? 'runtimeModelRoute subscription' :
  value.source === 'openrouter_live_catalog' ? 'runtimeModelRoute openrouter' : 'runtimeModelRoute hosted';
const binding = { codingModel: 'codingModel', repositories: 'parseRepository' } as const;
const children: Partial<Record<Reader, Record<string, Child>>> = {
  'runtime plan': {
    installation: 'installation', connectionSelections: 'connection selection', connectionAuthorizations: 'connection authorization',
    connectionChoices: 'connection choice', teamReconnects: 'parseReconnect', personalReconnects: 'parseReconnect',
    frontDesk: 'frontDesk', configurationRevision: 'configurationRevision', handoffContext: 'handoff context message',
    conversation: 'conversation', runtimeModelRoute: route, imageCapability: 'imageCapability', browserCapability: 'browserCapability',
    codingWorkspace: 'codingWorkspace', websiteLogins: 'parseWebsiteLogin', modelAttribution: 'modelAttribution',
    modelCredential: 'modelCredential', skills: 'parseSkill', mcpConnections: 'parseMcpConnection',
    apiConnections: 'parseApiConnection', managedConnections: 'parseManagedConnection', repositories: 'parseRepository',
    sandbox: 'sandbox', artifactDestination: 'artifactDestination',
  },
  'connection authorization': { accounts: 'connection authorization account' },
  'connection choice': { choices: 'connection choice account' },
  frontDesk: { agents: 'frontDesk agent' },
  codingWorkspace: { codingModel: 'codingWorkspace.codingModel' },
  'codingWorkspace.codingModel': { attribution: 'codingModel.attribution', modelCredential: 'modelCredential', runtimeModelRoute: route },
  'runtimeModelRoute openrouter': { cost: 'runtimeModelRoute.cost' },
  'coding binding 1': binding,
  'coding binding 2': { ...binding, installation: 'installation', modelCredential: 'modelCredential' },
  codingModel: { runtimeModelRoute: route },
  'Slack turn input': { runtimePlan: 'runtime plan', observation: 'Slack turn input observation', turnEnvelope: 'Turn envelope' },
  'Slack turn input observation': {
    workCorrelation: 'Slack turn input work correlation', configurationRevision: 'Slack turn input configuration revision',
  },
  'Flue observation target': { workCorrelation: 'work correlation', configurationRevision: 'configuration revision' },
  'Turn envelope': { settings: 'Turn envelope settings', agent: 'Turn envelope agent' },
  'Turn envelope agent': { repositories: 'Turn envelope repository' },
  'Flue dispatch envelope': {
    message: value => value.kind === 'user' ? 'user message' : 'Flue dispatch message',
    initialData: 'runtime plan', previousBinding: 'binding expectation',
  },
  'Flue dispatch message': { attributes: 'Flue Slack signal attributes' },
  'Flue Slack signal attributes': { threadImages: 'thread image' },
  'Flue settlement': { dailyLimit: 'Flue settlement daily limit', result: 'Flue settled result' },
  'Flue settled result': {
    returnedModel: 'returned model', reportedUsage: 'reported usage', codingWorkerUsage: 'coding usage',
    tablePresentations: 'table', agentCreationTerminal: 'creation', frontDeskHandoff: 'handoff',
    artifacts: value => value.schemaVersion === 1 ? 'artifact 1' : value.schemaVersion === 2 ? 'artifact 2' : 'artifact 3',
  },
  'artifact 1': { destination: 'destination 1' },
  'artifact 2': { destination: 'destination 2' },
  'artifact 3': { destination: 'destination 3' },
  'coding usage': { usage: 'coding tokens', returnedModel: 'coding returned model' },
  table: { columns: 'table column' },
  creation: { followOnNotices: value => value.kind === 'proposal' ? 'notice 0' : 'notice 1' },
  'agents/routine-execution-data': {
    runtimePlan: 'runtime plan', connectorUsageCorrelation: 'agents/routine-execution-data.connectorUsageCorrelation',
  },
  'agents/test-turn': { runtimePlan: 'runtime plan', requester: 'agents/test-turn.requester', slack: 'agents/test-turn.slack' },
};

export function releasedFields(name: Reader, value: unknown) {
  const record = value as Record<string, unknown>;
  const allowed = fixture.fields[name];
  for (const [key, entry] of Object.entries(record)) {
    if (!allowed.includes(key)) throw new Error(`${name} has unknown field ${key}.`);
    if (entry == null) continue;
    if (name === 'parseMcpConnection' && key === 'toolArgumentConstraints') {
      for (const tool of Object.keys(entry)) {
        if (!(record.allowedTools as string[]).includes(tool)) throw new Error('Unknown constrained tool ' + tool);
      }
    }
    const child = children[name]?.[key];
    if (!child) continue;
    // The released decoder reads a JSON string and silently drops unknown image fields.
    const decoded = child === 'thread image' ? JSON.parse(String(entry)) : entry;
    for (const item of Array.isArray(decoded) ? decoded : [decoded]) {
      releasedFields(typeof child === 'function' ? child(item) : child, item);
    }
  }
}

export function releasedSettlement(value: FlueSettlementCheckpointV1) {
  releasedFields('Flue settlement', value);
  return value;
}

export function releasedPlan(value: unknown) {
  releasedFields('runtime plan', value);
}
