// Only synthetic captures enter this module. Report names, never values, URLs with
// queries, error messages, or Valibot issues (which include the rejected input).
import * as v from 'valibot';
import { bodyShape, liteShape, turnMetadata } from '../../src/sandbox/native/codex-outbound.ts';
import { policyRefusal } from '../../src/sandbox/native/claude-outbound.ts';
import { headers as codexHeaders } from '../../tests/fixtures/codex/request.ts';
import { knownMethod } from '../../src/sandbox/native/codex-methods.ts';
import { EngineTiming } from '../../src/sandbox/native/engine-timing.ts';

export const safe = value => typeof value === 'string' && /^[\w./:-]{1,128}$/.test(value) ? value : 'invalid';

function field(schema, value) {
  const result = v.safeParse(schema, value);
  if (result.success) return;
  const paths = new Set();
  function collect(issue) {
    if (issue.issues?.length) issue.issues.forEach(collect);
    else if (issue.path) paths.add(issue.path.map(p => safe(String(p.key))).join('.'));
  }
  result.issues.forEach(collect);
  return [...paths].join(', ');
}

// Locate a nested Claude refusal by removing one branch at a time and asking
// the same policy again. No request is forwarded during diagnosis.
function locate(body, reason, object = body, path = []) {
  if (object && typeof object === 'object') for (const [key, value] of Object.entries(object)) {
    delete object[key];
    const changed = policyRefusal(structuredClone(body), '') !== reason;
    object[key] = value;
    if (changed) return locate(body, reason, value, [...path, safe(key)]);
  }
  return path.join('.');
}

export async function explain(policy, request, arrival, reason, model, effort) {
  const { url, method, headers } = request;
  const path = 'path ' + safe(new URL(url).pathname);
  if (reason === 'header_beta') return 'header anthropic-beta';
  if (reason === 'header_version') return 'header anthropic-version';
  if (['headers', 'placeholder', 'denied_request'].includes(reason)) {
    const body = await request.text();
    const expected = { ...codexHeaders, authorization: 'Bearer ' + arrival.placeholder };
    for (const name of new Set([...headers.keys(), ...Object.keys(expected)])) {
      const edited = new Headers(headers);
      if (Object.hasOwn(expected, name)) edited.set(name, expected[name]);
      else edited.delete(name);
      const decision = policy.identify(new Request(url, { method, headers: edited, ...(body && { body }) }));
      if (!decision || 'response' in decision) continue;
      const checked = await decision.validate(arrival, new EngineTiming());
      if (!('reason' in checked) || checked.reason !== reason) return 'header ' + safe(name);
    }
  }
  if (method !== 'POST' || !['body_field', 'body_shape', 'body_type', 'body_text', 'metadata', 'tools'].includes(reason)) return path;
  const body = await request.json();
  if (reason === 'tools') return 'field tools';
  if (reason === 'metadata') {
    const meta = JSON.parse(body.client_metadata['x-codex-turn-metadata']);
    return 'field client_metadata.x-codex-turn-metadata.' + (field(turnMetadata, meta) || 'binding');
  }
  if (arrival.claude) {
    const name = locate(body, reason);
    return 'field ' + (name || 'output_config.effort');
  }
  const schema = headers.get('x-openai-internal-codex-responses-lite') === 'true' ? liteShape : bodyShape;
  return 'field ' + (field(schema, body) || (body.model !== model ? 'model' : body.reasoning?.effort !== effort ? 'reasoning.effort' : 'body'));
}

// Observe stdout before SDK filtering, including control traffic and drain.
const claudeEvents = new Set([
  'system/ui_invalidate', 'system/status', 'system/compact_boundary', 'system/init', 'control_response/success', 'control_request/hook_callback',
  'stream_event/message_start', 'stream_event/content_block_start', 'stream_event/content_block_delta',
  'stream_event/content_block_stop', 'stream_event/message_delta', 'stream_event/message_stop',
  'assistant', 'rate_limit_event', 'result/success', 'user',
]);

export function unknownEvent(engine, frame, stopping = false) {
  if (engine === 'codex') {
    if ('method' in frame && !knownMethod(frame.method)) return safe(frame.method);
    if (frame.method === 'item/started' || frame.method === 'item/completed') {
      const item = frame.params?.item?.type;
      if (!['userMessage', 'dynamicToolCall', 'agentMessage', 'reasoning'].includes(item)) return frame.method + '/' + safe(item);
    }
    return;
  }
  const subtype = frame.subtype ?? frame.event?.type ?? frame.request?.subtype ?? frame.response?.subtype;
  const name = safe(frame.type) + (subtype === undefined ? '' : '/' + safe(subtype));
  if (stopping && name === 'result/error_during_execution' && frame.is_error === true && frame.terminal_reason === 'aborted_streaming') return;
  if (!claudeEvents.has(name)) return name;
}
