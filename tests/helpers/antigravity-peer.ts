import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { runAntigravityTurn, type AcpChannel } from '../../src/sandbox/antigravity/acp.ts';
import type { ReadBridge } from '../../src/sandbox/antigravity/read-bridge.ts';

export function permission(toolCallId = 'call', name = 'get_shipment', order: string | Record<string, unknown> = 'P-481') {
  return {
    toolCall: {
      toolCallId, kind: 'execute', title: 'MCP Tool ' + name,
      rawInput: { ServerName: 'chickpea', ToolName: name, Arguments: typeof order === 'string' ? { order } : order },
    },
    options: [{ kind: 'allow_once', optionId: 'single' }, { kind: 'allow_always', optionId: 'always' }],
  };
}

export function post(bridge: Pick<ReadBridge, 'server'>, params: object, method = 'tools/call', header = bridge.server.headers[0]!.value) {
  return fetch(bridge.server.url, {
    method: 'POST', headers: { Authorization: header, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}
export const valid = { name: 'get_shipment', arguments: { order: 'P-481' } };

export function peer(fault = '', read?: ReadBridge, lookup = 'get_shipment', args?: Record<string, unknown>) {
  const stdout = new PassThrough();
  const controller = new AbortController();
  const events: string[] = [];
  const replies: Array<{ status: number; bytes: number }> = [];
  const sessionId = 'private-session';
  const options = [
    { id: 'model', currentValue: 'another', options: [{ value: 'gemini-4-neon' }] },
    { id: 'mode', currentValue: 'default', options: [{ value: 'default' }] },
    { id: 'thought_level', currentValue: 'low', options: [{ value: 'low' }] },
  ];
  let promptId = 0;
  let mounted: Pick<ReadBridge, 'server'> | undefined;
  const prompted = Promise.withResolvers<void>();
  function send(frame: object) {
    const line = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
    // Deliberately fragment a multibyte character across chunks.
    const i = line.indexOf(0xf0) + 2;
    stdout.write(line.subarray(0, i));
    stdout.write(line.subarray(i));
  }
  const result = (id: number, data: object) => send({ id, result: data });
  const update = (update: object) => send({
    method: 'session/update', params: { sessionId: fault === 'foreign' ? 'other' : sessionId, update },
  });
  const text = (text: string) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  function finish() {
    result(promptId, {
      stopReason: fault === 'truncated' ? 'max_tokens' : 'end_turn',
      usage: { inputTokens: 10, outputTokens: 8, cachedReadTokens: 3, totalTokens: fault === 'usage' ? -1 : 21 },
    });
  }
  let call: ReturnType<typeof permission> | undefined;
  function requestOrder(id: string, order: string) {
    text('private draft');
    update({ sessionUpdate: 'tool_call', toolCallId: id });
    call = permission(id, lookup, args ?? order);
    if (fault === 'disguised') Object.assign(call.toolCall.rawInput, { CommandLine: 'echo' });
    send({ id: 'approval-' + id, method: 'session/request_permission', params: { sessionId, ...call } });
  }
  const channel: AcpChannel = {
    stdout,
    close: async () => { events.push('close'); stdout.end(); },
    write(line) {
      const { method, id, params, result: reply } = JSON.parse(line);
      events.push(method ?? reply.outcome.outcome);
      if (method === 'initialize') {
        assert.deepEqual(params.clientCapabilities, {});
        result(id, {
          agentInfo: { name: 'Antigravity ACP Server', version: fault === 'version' ? 'other' : '1.6.4' },
          protocolVersion: 1, authMethods: [{ id: 'oauth-personal' }], agentCapabilities: { mcpCapabilities: { http: true } },
        });
      } else if (method === 'session/new') {
        if (read) assert.deepEqual(params.mcpServers, [read.server]);
        if (params.mcpServers.length === 1) mounted = { server: params.mcpServers[0] };
        result(id, { sessionId, configOptions: options, _meta: { antigravity: {
          tier: { name: fault === 'tier' ? 'free' : 'Google AI Pro' },
        } } });
      } else if (method === 'session/set_config_option') {
        assert.equal(params.configId, 'model');
        if (fault !== 'model') options[0]!.currentValue = params.value;
        result(id, { configOptions: options });
      } else if (method === 'session/prompt') {
        assert.equal(params.sessionId, sessionId);
        promptId = id;
        prompted.resolve();
        if (fault === 'wait' || fault === 'unresponsive') return;
        update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'private thought' } });
        update({ sessionUpdate: 'usage_update', used: 50_000 });
        if (fault === 'cancel') return controller.abort(new Error('private diagnostic'));
        if (fault === 'lost') { stdout.end(); return; }
        if (fault === 'invalid') { stdout.write('private diagnostic\n'); return; }
        if (fault === 'oversize') { stdout.write(Buffer.alloc(524_289)); return; }
        if (fault === 'switched') update({ sessionUpdate: 'current_mode_update', currentModeId: 'other' });
        if (fault === 'rpc') return send({ id, error: { code: -32000, message: 'private diagnostic' } });
        if (mounted && fault !== 'context') return requestOrder('call', 'P-481');
        if (fault !== 'blank') text('ok 🌱');
        finish();
      } else if (method === 'session/cancel' && fault !== 'unresponsive') {
        text('late reply after Stop');
        result(promptId, { stopReason: 'cancelled' });
      } else if (call && id === 'approval-' + call.toolCall.toolCallId && reply.outcome.optionId === 'single') {
        const { toolCallId, rawInput } = call.toolCall;
        void post(mounted!, { name: rawInput.ToolName, arguments: rawInput.Arguments }).then(async response => {
          const body = await response.text();
          replies.push({ status: response.status, bytes: Buffer.byteLength(body) });
          const payload = JSON.parse(body);
          const shipment = JSON.parse(payload.result.content[0].text);
          update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' });
          if (shipment.replacement && fault !== 'early') {
            return requestOrder(fault === 'duplicate' ? toolCallId : 'replacement', shipment.replacement);
          }
          text(fault === 'hallucinated' ? 'different answer' : shipment.date + ' ' + shipment.code);
          finish();
        }).catch(() => stdout.end());
      }
    },
  };
  return { events, replies, controller, channel, prompted: prompted.promise, run: () => runAntigravityTurn({
    message: 'Synthetic question', channel, authorize: async () => fault !== 'unauthorized',
    signal: controller.signal, ...(read ? { read } : {}),
  }) };
}
