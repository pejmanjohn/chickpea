import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [mode, log, endpoint] = process.argv.slice(2);
let selected;
if (mode === 'kill-before-output') {
  process.stderr.write('private-exit-canary\n');
  process.kill(process.pid, 'SIGKILL');
}

async function model(viewed) {
  if (mode !== 'intercept' && !mode.startsWith('slack-')) return;
  const { tokens } = JSON.parse(readFileSync(process.env.CODEX_HOME + '/auth.json', 'utf8'));
  const response = await fetch(endpoint, { method: 'POST', body: JSON.stringify({ placeholder: tokens.access_token, model: selected, viewed }) });
  if (!response.ok) process.exit(2);
  return response.text();
}
const send = frame => process.stdout.write(JSON.stringify(frame) + '\n');
const ids = { threadId: 'thread', turnId: 'turn' };
const notify = (method, params) => send({ method, params: { ...ids, ...params } });
const tool = (id, name = 'echo') => ({
  method: 'item/tool/call', id, params: {
    ...ids, callId: 'call_' + id, namespace: null, tool: name, arguments: { n: id },
  },
});
const usage = { inputTokens: 12, cachedInputTokens: 2, cacheWriteInputTokens: 0,
  outputTokens: 3, reasoningOutputTokens: 1, totalTokens: 15 };
function reportUsage() {
  notify('thread/tokenUsage/updated', { tokenUsage: { total: usage, last: usage, modelContextWindow: null } });
}
function finish(text = 'OK') {
  for (const phase of ['commentary', 'final_answer']) {
    const item = { type: 'agentMessage', phase, id: phase };
    notify('item/started', { item });
    notify('item/agentMessage/delta', { itemId: phase, delta: phase === 'commentary' ? 'private' : text });
    if (phase === 'final_answer') {
      if (mode === 'metadata') {
        notify('turn/moderationMetadata', { metadata: { final_answer_moderation: { item_id: phase, moderated: false } } });
        notify('model/verification', { verifications: ['trustedAccessForCyber'] });
        notify('model/safetyBuffering/updated', { showBufferingUi: false });
        notify('rawResponse/completed', { usage });
        reportUsage();
        notify('account/rateLimits/updated', { rateLimits: { primary: null, secondary: null } });
      }
      if (mode === 'blocked') item.moderation = { moderated: true, display: { mode: 'block' } };
      if (mode === 'hidden') notify('turn/moderationMetadata', {
        metadata: { final_answer_moderation: { item_id: phase, moderated: true, display: { mode: 'hide' } } },
      });
    }
    notify('item/completed', { item: { ...item, text } });
  }
  if (mode !== 'hold-completion') notify('turn/completed', {
    turn: { id: 'turn', status: mode === 'failed' ? 'failed' : 'completed' },
  });
}
const batch = ['batch', 'batch-limit', 'slack-batch-parallel', 'slack-batch-serial'].includes(mode);
let replies = 0;
function batchCall(n) {
  const call = tool(n, slackRead);
  if (slackRead) call.params.arguments = { order: String(40 + n) };
  return call;
}
let slackRead;
let rawEvents;
let script;
let injected = [];
let restored = 0;
function scriptedCall(index) {
  const request = script.calls[index];
  if (!request) return finish();
  const call = tool(index, request.name === '$READ' ? slackRead : request.name);
  call.params.callId = 'call_' + (restored + index);
  call.params.arguments = request.args;
  send(call);
}
let calls, lastTool;
function nextPictureCall() {
  const request = calls.shift();
  lastTool = request.name;
  const call = tool(crypto.randomUUID(), lastTool);
  call.params.arguments = request.args;
  send(call);
}
createInterface({ input: process.stdin }).on('line', async line => {
  const { id, method, params, result } = JSON.parse(line);
  if (!result?.contentItems?.some(part => part.type === 'inputImage')) appendFileSync(log, line + '\n');
  if (mode === 'hold-' + method || method === 'initialized') return;
  if (method === 'initialize') {
    if (mode === 'init-error') return send({ id, error: { code: -32602, message: 'sensitive' } });
    if (mode === 'startup') {
      for (const method of ['account/updated', 'skills/changed', 'mcpServer/startupStatus/updated', 'app/list/updated']) {
        send({ method, params: {} });
      }
    }
    send({ id, result: { userAgent: 'chickpea/0.179.0 (fixture)' } });
  } else if (method === 'thread/start') {
    if (mode === 'thread-error') return send({ id, error: { code: -32600, message: 'sensitive' } });
    if (mode === 'slack-rejected') assert.equal(params.experimentalRawEvents, true);
    selected = params.model;
    rawEvents = params.experimentalRawEvents;
    slackRead = params.dynamicTools.find(tool => tool.name.includes('mcp__'))?.name;
    send({ id, result: {
      isolatedDynamicTools: mode !== 'defaults', model: selected, modelProvider: 'bridge',
      thread: { id: 'thread', ephemeral: true, environments: [] }, approvalPolicy: 'never',
      sandbox: { type: 'readOnly', networkAccess: false },
    } });
  } else if (method === 'turn/start') {
    // 0.179.0 announces injected items under a turn of its own, before this reply.
    if (rawEvents) for (const item of injected ?? []) notify('rawResponseItem/completed', { turnId: 'auto-compact-0', item });
    if (mode === 'intercept' || mode === 'early-start' || mode === 'early-mismatch') {
      notify('turn/started', { turn: { id: mode === 'early-mismatch' ? 'wrong' : 'turn', status: 'inProgress' } });
    }
    send({ id, result: { turn: { id: 'turn', status: 'inProgress' } } });
    await model();
    if (batch) {
      if (mode === 'slack-batch-serial') return send(batchCall(1));
      return process.stdout.write([3, 2, 1].map(n => JSON.stringify(batchCall(n)) + '\n').join(''));
    }
    switch (mode) {
      case 'slack-rejected': {
        notify('rawResponseItem/completed', { item: { type: 'function_call', call_id: 'call_missing', name: 'missing.tool', arguments: '{"n":1}' } });
        notify('rawResponse/completed', { usage });
        notify('rawResponseItem/completed', { item: { type: 'function_call_output', call_id: 'call_missing', output: 'unsupported call: missing.tool' } });
        reportUsage();
        await model();
        return finish();
      }
      case 'slack-deadline':
        return finish((JSON.stringify(injected) + params.input[0].text).match(/The shipping deadline is (\w+)\./)?.[1] ?? 'Unknown');
      case 'slack-picture-script':
        calls = JSON.parse(readFileSync(log + '.script', 'utf8')).calls;
        return nextPictureCall();
      case 'slack-script':
        script = JSON.parse(readFileSync(log + '.script', 'utf8'));
        return scriptedCall(0);
      case 'slack-reference': {
        const outputs = injected.filter(item => item.type === 'function_call_output').map(item => item.output);
        return finish(/reference=([a-f0-9-]+)/.exec(outputs.reverse().join('\n'))?.[1] ?? 'UNKNOWN');
      }
      case 'slack-page':
      case 'slack-refuse-steer':
      case 'slack-context':
      case 'slack-tool': {
        const call = tool(0, slackRead);
        call.params.arguments = { order: '43' };
        return send(call);
      }
      case 'isolated-warning':
        notify('warning', { message: 'Code Mode is unavailable because failed to spawn code-mode host ' +
          '/opt/chickpea/engine/codex/bin/codex-code-mode-host: host executable was not found. Code mode will fail closed; ' +
          'enable `features.code_mode_host` and install `codex-code-mode-host`.' });
        return finish();
      case 'context-error':
        return notify('error', { willRetry: false, error: { codexErrorInfo: 'contextWindowExceeded', message: 'sensitive' } });
      case 'foreign-compaction':
        return notify('item/started', { turnId: 'foreign', item: { type: 'contextCompaction', id: 'compact' } });
      case 'term-during-request': return process.kill(process.pid, 'SIGTERM');
      case 'warning': return notify('warning', { message: 'sensitive' });
      case 'turn-error':
      case 'stream-error':
      case 'private-error':
        return notify('error', { error: { message: 'sensitive', codexErrorInfo: mode === 'stream-error'
          ? { responseStreamConnectionFailed: { httpStatusCode: 502 } } : mode === 'turn-error' ? 'modelNotFound' : 'sensitive' } });
      case 'completion-error':
        return notify('turn/completed', { turn: {
          id: 'turn', status: 'failed', error: { message: 'sensitive', codexErrorInfo: 'unauthorized' },
        } });
      case 'startup':
        notify('thread/readState/changed', {});
        notify('thread/name/updated', {});
        notify('item/started', { item: { type: 'reasoning', id: 'r' } });
        notify('item/reasoning/summaryPartAdded', { itemId: 'r', summaryIndex: 0 });
        notify('item/reasoning/summaryTextDelta', { itemId: 'r', delta: 'sensitive' });
        notify('item/reasoning/textDelta', { itemId: 'r', delta: 'sensitive' });
        notify('item/completed', { item: { type: 'reasoning', id: 'r' } });
        return finish();
      case 'usage-shape': notify('thread/tokenUsage/updated', { tokenUsage: { last: usage } }); return finish();
      case 'rerouted': return notify('model/rerouted', {});
      case 'patch': return notify('item/completed', { item: { type: 'fileChange' } });
      case 'foreign-info': return notify('model/verification', { turnId: 'foreign' });
      case 'foreign-thread': return notify('thread/name/updated', { threadId: 'foreign' });
      case 'wrong-envelope': return send({ method: 'skills/changed', id: 4, params: {} });
      case 'missing-phase': return notify('turn/completed', { turn: { id: 'turn', status: 'completed' } });
      case 'unexpected': return notify('account/private-string', { detail: 'sensitive' });
      case 'approval': return send({ id: 1, method: 'item/commandExecution/requestApproval', params: ids });
      case 'undeclared': return send(tool(0, 'other'));
      case 'built-in': return notify('item/started', { item: { type: 'commandExecution' } });
      case 'unknown-id': return send({ id, result: {} });
      case 'wrong-turn': return notify('item/started', { turnId: 'other', item: { type: 'reasoning' } });
      case 'double':
      case 'duplicate':
        return process.stdout.write([tool(0), tool(mode === 'double' ? 1 : 0)].map(m => JSON.stringify(m) + '\n').join(''));
      case 'intercept':
      case 'tool': return send(tool(0));
      case 'hang': setInterval(() => {}, 1000); return;
      default: return finish();
    }
  } else if (method === 'turn/steer') {
    assert.equal(params.threadId, 'thread');
    assert.equal(params.expectedTurnId, 'turn');
    assert.equal(params.input.length, 1);
    assert.equal(params.input[0].type, 'text');
    send(mode === 'slack-refuse-steer' ? { id, error: { code: -32600, message: 'no active turn to steer' } }
      : { id, result: { turnId: 'turn' } });
  } else if (method === 'turn/interrupt') {
    if (mode !== 'hang') send({ id, result: {} });
  } else if (method === 'thread/inject_items') {
    injected = params.items;
    restored = injected.filter(item => item.type === 'function_call').length;
    send({ id, result: {} });
  } else if (batch) {
    replies++;
    if (replies < 3) {
      if (mode === 'slack-batch-serial') send(batchCall(replies + 1));
      return;
    }
    reportUsage();
    await model();
    if (mode === 'batch-limit' && replies === 3) return send(batchCall(4));
    finish();
  } else if (calls) {
    const [text, image] = result.contentItems;
    assert.deepEqual(text, { type: 'inputText', text: text.text });
    const viewed = [{ type: 'text', text: text.text }];
    if (image) {
      assert.deepEqual(result, { success: true, contentItems: [text, { type: 'inputImage', imageUrl: image.imageUrl }] });
      const [, mimeType, data] = /^data:(image\/\w+);base64,(.+)$/.exec(image.imageUrl);
      viewed.push({ type: 'image', mimeType, data });
      notify('item/completed', { item: { type: 'dynamicToolCall', tool: lastTool, contentItems: result.contentItems } });
    }
    reportUsage();
    const answer = await model(viewed);
    if (calls.length) return nextPictureCall();
    finish(answer);
  } else if (mode !== 'double' || id === 1) {
    if (mode === 'slack-context') {
      // 0.179.0 adds the unreported result and its call ID to last.totalTokens.
      // It announces the item before making the compaction request.
      const last = { ...usage, inputTokens: 449_996, totalTokens: 449_999 };
      notify('thread/tokenUsage/updated', { tokenUsage: { total: last, last, modelContextWindow: 475_000 } });
      return notify('item/started', { item: { type: 'contextCompaction', id: 'compact', startedAtMs: 1, completedAtMs: null } });
    }
    reportUsage();
    await model();
    if (mode === 'slack-page') return finish('The page describes apples.\nThere are several varieties.');
    if (script) return scriptedCall(id + 1);
    finish();
  }
});
