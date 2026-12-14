import assert from 'node:assert/strict';
import { randomInt, randomUUID } from 'node:crypto';
import { statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Response } from 'miniflare';

import { NATIVE_READ } from '../../../tests/helpers/private-practice.ts';
import { outsideGit } from '../../lib/private-evidence.mjs';
import { raw } from './private-orders.mjs';

// At the standard GPT-5.4 rates, allowing 65,536 input tokens including framing and
// 4,096 output costs $0.22528. Each of four slots reserves $0.25 even on transport loss.
function reserveCall(directory) {
  for (let slot = 1; slot <= 4; slot++) {
    try {
      writeFileSync(join(directory, 'call-' + slot), JSON.stringify({ at: Date.now(), reservedUsd: 0.25 }),
        { flag: 'wx', flush: true, mode: 0o600 });
      return slot;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  throw new Error('Provider check budget exhausted.');
}

function rehearsal(n, date, cutoff) {
  const call = { type: 'function_call', status: 'completed', id: 'fc_test', call_id: 'call_' + randomUUID(),
    name: NATIVE_READ, arguments: '{"order":"42"}' };
  const message = { type: 'message', id: 'msg_final', status: 'completed', role: 'assistant', phase: 'final_answer',
    content: [{ type: 'output_text', text: date, annotations: [], logprobs: [] }] };
  const output = cutoff ? [] : [{ type: 'reasoning', id: 'rs_' + n, content: [],
    summary: [{ type: 'summary_text', text: 'Checking shipping.' }], encrypted_content: 'c3ludGhldGlj' },
    n === 1 ? call : message];
  const generated = cutoff ? 16 : 29;
  const response = { id: 'resp_' + n, model: 'gpt-5.4-2026-03-05', status: cutoff ? 'incomplete' : 'completed', output,
    incomplete_details: cutoff ? { reason: 'max_output_tokens' } : null,
    usage: { input_tokens: 100 * n, output_tokens: generated, total_tokens: 100 * n + generated,
      input_tokens_details: { cached_tokens: 10 }, output_tokens_details: { reasoning_tokens: 12 } } };
  const event = (type, data) => 'event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n';
  const wire = event('response.created', { response: { id: response.id, status: 'in_progress' } }) +
    output.map((item, output_index) => event('response.output_item.added', { item, output_index }) +
      event('response.output_item.done', { item, output_index })).join('') + event('response.' + response.status, { response });
  return new globalThis.Response(wire, { headers: { 'content-type': 'text/event-stream' } });
}

function shape(items) {
  return items.map((item) => ({
    type: item.type, keys: Object.keys(item).sort(), phase: item.phase,
    parts: Array.isArray(item.content) ? item.content.map((part) => Object.keys(part).sort()) : undefined,
  }));
}

// Observe the terminal event without consuming a second copy of the stream.
function observe(source, hit) {
  let pending = '';
  const decoder = new TextDecoder();
  return source.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      pending += decoder.decode(chunk, { stream: true });
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data: {')) continue;
        const event = JSON.parse(line.slice(6));
        if (!['response.completed', 'response.incomplete', 'response.failed'].includes(event.type)) continue;
        const { id, status, model, output, usage } = event.response;
        assert.ok(!hit.terminal && event.type === 'response.' + status);
        const capped = event.response.incomplete_details?.reason === 'max_output_tokens';
        hit.terminal = { id, status, model, output, usage, capped };
        console.log('PROVIDER', JSON.stringify({ slot: hit.slot, bytes: hit.bytes, status, model, capped, output: shape(output),
          input: usage?.input_tokens, cached: usage?.input_tokens_details?.cached_tokens,
          generated: usage?.output_tokens, reasoning: usage?.output_tokens_details?.reasoning_tokens }));
      }
      controller.enqueue(chunk);
    },
  }));
}

export function providerCheck(args) {
  const restart = args[0] === '--restart';
  const cutoff = args[0] === '--cutoff';
  if (restart || cutoff) args = args.slice(1);
  const live = args[0] === '--live';
  if (args.length !== (live ? 2 : 0)) {
    throw new Error('Use --provider-check [--restart | --cutoff] [--live /private/budget-directory].');
  }
  const key = live && process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  const directory = live && outsideGit(args[1]);
  if (live && (!key || !statSync(directory).isDirectory() || (statSync(directory).mode & 0o077))) {
    throw new Error('Live comparison needs OPENAI_API_KEY and a private budget directory.');
  }
  const date = '2027-08-' + randomInt(10, 29);
  const result = JSON.stringify({ order: '42', ship_date: date, reference: raw });
  const hits = [];
  const maxCalls = cutoff ? 1 : 2;
  const limit = cutoff ? 16 : 4096;
  return {
    result, restart, limit,
    relay(body) {
      if (cutoff) body.max_output_tokens = limit;
      if (body.input.length > 4) console.log('REPLAY', JSON.stringify(shape(body.input.slice(4))));
    },
    async provider(id, bytes) {
      const n = hits.length + 1;
      assert.ok(id && hits.every((hit) => hit.id !== id), 'Expected a fresh request ID');
      assert.ok(n <= maxCalls && bytes.byteLength <= 16 * 1024, 'Provider comparison limit reached');
      const body = JSON.parse(new TextDecoder().decode(bytes));
      assert.ok(body.model === 'gpt-5.4' && body.store === false && body.stream === true &&
        body.max_output_tokens === limit && body.tools.length === 1 &&
        body.tools[0].type === 'function' && body.tools[0].name === NATIVE_READ);
      if (n === 1) {
        assert.equal(body.input.length, 4);
        assert.ok(!JSON.stringify(body).includes(date));
      } else {
        const output = hits[0].terminal?.output;
        const call = output?.at(-1);
        const last = body.input.at(-1);
        assert.ok(call?.type === 'function_call' && call.name === NATIVE_READ && last.type === 'function_call_output' &&
          last.call_id === call.call_id && last.output === result, 'Expected the original order read');
        const replay = body.input.slice(4, -1);
        assert.ok(replay.length === output.length && output.every((item, i) => {
          if (item.type !== 'reasoning') return isDeepStrictEqual(replay[i], item);
          const { content, ...rest } = item;
          return Array.isArray(content) && !content.length ? isDeepStrictEqual(replay[i], rest)
            : isDeepStrictEqual(replay[i], { content: null, ...item });
        }), 'Expected the original provider history');
      }
      const slot = live ? reserveCall(directory) : n;
      const hit = { id, slot, bytes: bytes.byteLength };
      hits.push(hit);
      console.log('SEND', JSON.stringify({ live, slot, bytes: hit.bytes }));
      const response = live ? await fetch('https://api.openai.com/v1/responses', {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(25_000), body: bytes,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key, 'X-Client-Request-Id': id },
      }) : rehearsal(n, date, cutoff);
      if (response.status !== 200) {
        const error = (await response.json().catch(() => null))?.error;
        const label = (value) => typeof value === 'string' && /^[a-z0-9_.[\]-]{1,80}$/i.test(value) ? value : undefined;
        console.log('REFUSED', JSON.stringify({ slot, status: response.status, code: label(error?.code), param: label(error?.param) }));
        return new Response(null, { status: response.status });
      }
      assert.ok(response.headers.get('content-type')?.startsWith('text/event-stream'));
      return new Response(observe(response.body, hit), { headers: { 'content-type': 'text/event-stream' } });
    },
    async check({ service, call, admitted, until }) {
      const row = await until(async () => {
        service.assertHealthy();
        const current = await call('pass');
        return current.erasedAt && current;
      }, 'provider comparison', 75_000);
      await service.release();
      await service.ledger.confirmRemoval();
      const { attempts, measurements, result: answer } = row;
      const codex = service.seen('usage').at(-1)?.totalTokens;
      const reads = service.rpc.filter((method) => method === 'tools/call').length;
      const generations = attempts.map((a) => a.generation);
      console.log('SETTLED', JSON.stringify({ live, reads, codex: codex ?? null, status: row.status, generations,
        attempts: attempts.map((a) => [a.endedAs, a.denial, a.outcome]), total: measurements[0]?.totalTokens }));
      assert.equal(hits.length, maxCalls);
      assert.equal(attempts.length, maxCalls);
      assert.equal(new Set(hits.map((hit) => hit.terminal.id)).size, maxCalls);
      assert.deepEqual(generations, cutoff ? [1] : restart ? [1, 2] : [1, 1]);
      assert.deepEqual(service.commands.filter(({ kind }) => kind === 'permit').map(({ seq }) => seq), cutoff ? [1] : [1, 3]);
      assert.equal(service.commands.filter(({ kind }) => kind === 'attach').length, restart ? 1 : 0);
      assert.equal(service.commands.filter(({ kind }) => kind === 'result').length, reads);
      assert.equal(service.seen('launch').length, 1);
      assert.equal(reads, cutoff ? 0 : 1);
      assert.equal(measurements.length, 1);
      let total = 0;
      let micros = 0;
      for (const [i, hit] of hits.entries()) {
        const { receipt, requestId, reportedModel, requestBytes } = attempts[i];
        const { id, usage, model, status, capped } = hit.terminal;
        assert.equal(status, cutoff ? 'incomplete' : 'completed');
        assert.equal(capped, cutoff);
        assert.equal(attempts[i].outputLimit, limit);
        assert.equal(attempts[i].endedAs, status);
        assert.equal(receipt.outcome, cutoff ? 'stopped' : 'completed');
        const cached = usage.input_tokens_details.cached_tokens;
        assert.ok(requestId === hit.id && requestBytes === hit.bytes && receipt.providerResponseId === id &&
          reportedModel === model && receipt.runId === row.submissionId && receipt.requestId === hit.id);
        assert.equal(receipt.inputTokens, usage.input_tokens - cached);
        assert.equal(receipt.cacheReadTokens, cached);
        assert.equal(receipt.outputTokens.total, usage.output_tokens);
        assert.equal(receipt.outputTokens.reasoning, usage.output_tokens_details.reasoning_tokens);
        total += usage.total_tokens;
        micros += receipt.inputTokens * 2.5 + cached * 0.25 + usage.output_tokens * 15;
      }
      if (cutoff) {
        assert.equal(row.status, 'failed');
        assert.equal(answer?.reply, undefined);
        assert.equal(answer.creditedBack, true);
        assert.deepEqual(service.credits, [{ submissionId: row.submissionId, reason: 'evicted' }]);
        assert.equal(measurements[0].operationStatus, 'failed');
        assert.equal(measurements[0].usageCompleteness, 'not_reported');
        assert.equal(measurements[0].totalTokens, null);
        if (codex != null) assert.equal(total, codex);
        await assert.rejects(call('restart'), /Restart managed coordinator/);
        assert.ok(isDeepStrictEqual(await call('status'), row), 'Stopped request changed after recovery');
      } else {
        assert.equal(row.status, 'answered');
        assert.ok(answer.reply === date && !answer.reply.includes(raw), 'Expected the lookup date alone');
        assert.equal(service.credits.length, 0);
        assert.equal(total, codex);
        assert.equal(measurements[0].usageCompleteness, 'complete');
        assert.equal(measurements[0].totalTokens, total);
      }
      for (const key of ['jobs', 'routes', 'links', 'reads', 'paired']) assert.equal(row[key].length, 0);
      const replay = await call('start');
      assert.ok(replay.kind === 'replayed' && replay.run.runToken === admitted.run.runToken &&
        isDeepStrictEqual(replay.run.result, answer));
      assert.ok(isDeepStrictEqual(await call('pass'), row), 'Settlement changed on replay');
      assert.equal(hits.length, maxCalls);
      assert.equal(service.credits.length, cutoff ? 1 : 0);
      console.log('PASS provider-check', JSON.stringify({ live, restart, cutoff, reads, total, calls: hits.length,
        estimatedUsd: live ? micros / 1e6 : null, billedUsd: null }));
    },
  };
}
