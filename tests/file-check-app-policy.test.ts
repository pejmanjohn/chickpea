import assert from 'node:assert/strict';
import { test } from 'node:test';

import { fauxAssistantMessage, fauxProvider, fauxToolCall } from '@earendil-works/pi-ai';
import { bash, init, instrument, useModel, useSandbox, useTool, type ConversationStreamChunk } from '@flue/runtime';
import { start } from '@flue/runtime/node';
import { Bash, InMemoryFs } from 'just-bash';

import { CHICKPEA_SLACK_AGENT_NAME } from '../src/agents/names.ts';
import { compileRuntimePlanV2 } from '../src/agents/runtime-plan.ts';
import type { CustomAgentConfig } from '../src/config/types.ts';
import { bindCurrentRequestConversation, serializeCurrentRequestEnvelope } from '../src/memory/tool-policy.ts';
import { COMPLETE_FILE_DELIVERY_TOOL, useFileDeliveryCompletion } from '../src/slack/file-delivery-completion.ts';
import { presentationToolPolicyInterceptor } from '../src/slack/presentation-tool-policy.ts';
// The app installs the policy that refuses tools below. This test never installs it for a tool.
import '../src/app.ts';

const CONVERSATION = { workspaceId: 'TCHECK', channelId: 'CCHECK', threadTs: '1789230000.000100' };
const ACTOR = 'UCHECK';
const MESSAGE_TS = '1789230000.000200';
const AGENT: CustomAgentConfig = {
  id: 'file-check-app-probe', kind: 'user', revision: 1, name: 'File check probe',
  instructions: 'Finish the requested task.', enabled: true, model: 'faux/file-check-app',
  skills: [], mcpServers: [], apiConnections: [], repositories: [],
};
const PLAN = compileRuntimePlanV2({
  turn: { ...CONVERSATION, eventId: 'ECHECK', text: 'Print the date.',
    userId: ACTOR, messageTs: MESSAGE_TS, source: 'app_mention', contextMode: 'thread' },
  assignment: { ...CONVERSATION, agentId: AGENT.id, agent: AGENT, model: AGENT.model!,
    modelAttribution: { source: 'workspace_default', providerId: 'faux', workspaceDefaultRevision: 1 } },
  instructions: AGENT.instructions, memoryEpoch: 1, effectiveConnections: [],
});
const call = (name: string, args: Parameters<typeof fauxToolCall>[1] = {}) =>
  fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: 'toolUse' });

test('the app itself refuses every tool but export during a file check, sandbox writes included', { timeout: 30_000 }, async () => {
  const faux = fauxProvider({ models: [{ id: 'file-check-app' }], tokensPerSecond: 100_000 });
  let mutations = 0;
  const commands: string[] = [];
  function Probe() {
    useModel(AGENT.model!);
    bindCurrentRequestConversation(CONVERSATION);
    const completion = useFileDeliveryCompletion(PLAN, () => {});
    useSandbox(completion.wrapSandbox(bash(() => {
      const shell = new Bash({ fs: new InMemoryFs() });
      const exec = shell.exec.bind(shell);
      shell.exec = (command, options) => { commands.push(command); return exec(command, options); };
      return shell;
    })));
    useTool(completion.tool({
      channel: CONVERSATION.channelId, threadTs: CONVERSATION.threadTs, sandboxKind: 'bash',
      stageArtifact: async () => assert.fail('nothing is uploaded'),
    }));
    useTool({ name: 'connected_mutation', description: 'Perform a synthetic connected-service mutation.',
      run() { mutations++; return { output: 'Synthetic mutation completed.' }; } });
  }
  // The app admits a managed Agent's attempt only with its persisted turn. A
  // neutral name needs none, so open the managed submission scope around it.
  const dispose = instrument({
    interceptor: (operation, context, next) => operation.type === 'agent'
      ? presentationToolPolicyInterceptor(operation, { ...context, agentName: CHICKPEA_SLACK_AGENT_NAME }, next) : next(),
    observe() {}, dispose() {},
  });
  const runtime = await start({ agents: [{ agent: Probe, name: 'file-check-app-probe' }], providers: [faux.provider] });
  try {
    faux.setResponses([
      call('bash', { command: 'echo before' }), call('connected_mutation'), fauxAssistantMessage('Draft.'),
      call('bash', { command: 'echo during' }), call('write', { path: 'late.txt', content: 'late' }), call('connected_mutation'),
      call(COMPLETE_FILE_DELIVERY_TOOL, { files: [] }), fauxAssistantMessage('The full answer.'),
    ]);
    const handle = init(Probe, { id: 'file-check-app' });
    const receipt = await handle.dispatch({ message: {
      kind: 'signal', type: 'slack.message', tagName: 'slack_message',
      body: `Print the date.\n\n${serializeCurrentRequestEnvelope('', false, ACTOR, MESSAGE_TS)}`,
      attributes: { ...CONVERSATION, slackUserId: ACTOR, messageTs: MESSAGE_TS },
    } });
    const events: ConversationStreamChunk[] = [];
    const reply = await handle.read(receipt, { onEvent: (chunk) => { events.push(chunk); } });
    const refused = events.filter((event) => event.type === 'tool-output-error' && /File delivery repair/.test(event.errorText));
    assert.match(reply.text, /The full answer\.$/);
    assert.equal(mutations, 1, 'the connection tool ran before the check and not in it');
    assert.equal(commands.some((command) => command.includes('during')), false);
    assert.equal(refused.length, 3);
  } finally {
    await runtime.stop();
    await dispose();
  }
});
