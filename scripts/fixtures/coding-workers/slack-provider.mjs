import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { practiceToolsDigest } from '../../../src/state/linked-practice-driver.ts';
import { practiceModelRequest } from '../../../src/state/practice-model-request.ts';
import { bindResult, completionProof, matchesAnswer, matchesHistory, openingProof } from '../../../src/state/practice-read-history.ts';
import { practiceResponseStream } from '../../../src/state/practice-response-stream.ts';
import { rehearseResponses } from '../../../tests/helpers/practice-responses.ts';
import { CODEX_CONTEXT_DIGEST } from '../../../tests/helpers/private-practice.ts';
import { MCP_URL } from '../../../tests/helpers/test-run-lane.ts';
import { raw } from './private-orders.mjs';

// A single synthetic Slack turn, using the same Codex history checks as the managed worker.
export function slackProviderCheck(job, route, reports, order) {
  const id = job.submissionId;
  let tools;
  let history;
  let recordResult;
  let requestId;
  return {
    async exchange(request, exchange) {
      const { command } = request;
      if (command.kind === 'start') {
        const { instructions, message, reads } = command.turn;
        tools = reads;
        history = openingProof(id, instructions, message, CODEX_CONTEXT_DIGEST);
      }
      if (command.kind === 'result') {
        assert.equal(command.output, order);
        history = recordResult(command.output);
      }
      const reply = await exchange(request);
      const event = reply.progress;
      if (event.kind === 'read') {
        assert.equal(event.name, tools.find((tool) => tool.name.endsWith('__lookup_order')).name);
        assert.deepEqual(event.args, { order: '44' });
        recordResult = bindResult(id, history, 0, event.seq, event.callId, event.name, event.args);
      }
      if (event.kind === 'answer') assert.ok(matchesAnswer(id, requestId, history, event.text), 'Unexpected Slack provider answer');
      return reply;
    },
    async respond(body, seq, write) {
      const parsed = await practiceModelRequest(new Request('http://127.0.0.1/model', {
        method: 'POST', body: JSON.stringify({ ...body, max_output_tokens: 2048 }),
      }), { slackTools: tools });
      assert.notEqual(typeof parsed, 'string', 'Rejected provider request: ' + String(parsed));
      assert.equal(parsed.toolsDigest, practiceToolsDigest(tools));
      assert.ok(parsed.requestBytes <= 112 * 1024);
      const sent = JSON.parse(parsed.wire);
      assert.equal(sent.model, 'gpt-5.4');
      assert.equal(sent.store, false);
      assert.equal(sent.parallel_tool_calls, false);
      assert.equal(sent.max_output_tokens, 2048);
      assert.equal(sent.tools.length, route.mounted.length);
      assert.ok(sent.tools.every((tool) => tool.type === 'function'));
      assert.ok(sent.tools.every((tool) => /^[A-Za-z0-9_-]{1,64}$/.test(tool.name) && tool.parameters.type === 'object'));
      assert.deepEqual(sent.tools.map(({ name, description, parameters }) => ({ name, description, inputSchema: parameters })), tools);
      assert.ok(!parsed.wire.includes(MCP_URL) && !parsed.wire.includes('refund_order'));
      const n = route.requests.length + 1;
      assert.ok(n <= 2);
      assert.ok(matchesHistory(id, history, n - 1, sent.input, CODEX_CONTEXT_DIGEST), 'Unexpected Slack provider history');
      if (n === 1) {
        assert.ok(!parsed.wire.includes(JSON.parse(order).ships) && !parsed.wire.includes(raw));
      } else {
        const replay = sent.input.slice(route.requests[0].input.length);
        assert.deepEqual(replay.map((item) => item.type), ['reasoning', 'function_call', 'function_call_output']);
        assert.ok(!('content' in replay[0]));
        assert.equal(sent.input.at(-1).output, order);
      }
      route.requests.push(sent);
      console.log('Offline Responses request', { n, functions: sent.tools.length, bytes: parsed.requestBytes });
      requestId = randomUUID();
      const name = sent.tools.find((tool) => tool.name.endsWith('__lookup_order')).name;
      const response = rehearseResponses(n, n === 1 ? '' : JSON.parse(sent.input.at(-1).output).ships, { name, order: '44' });
      let end;
      let terminal;
      let pump;
      const stream = practiceResponseStream(response.body, {
        deadline: Math.min(job.expiresAt, Date.now() + 25_000), idleMs: 10_000,
        finish(receipt, completed) { end = receipt; terminal = completed; },
        waitUntil(work) { pump = work; },
      });
      const bytes = await new Response(stream).bytes();
      await pump;
      assert.equal(end.status, 'completed');
      assert.equal(end.model, 'gpt-5.4-2026-03-05');
      assert.equal(end.id, terminal.id);
      assert.deepEqual(end.usage, {
        input_tokens: n * 100, output_tokens: 29, total_tokens: n * 100 + 29,
        input_tokens_details: { cached_tokens: 10 }, output_tokens_details: { reasoning_tokens: 12 },
      });
      const proof = completionProof(id, requestId, seq, n - 1, sent.input, terminal.output);
      assert.equal(proof?.kind, n === 1 ? 'requested' : 'answer');
      console.log('Verified Responses stream', { n, proof: proof.kind, tokens: end.usage.total_tokens });
      history = JSON.stringify(proof);
      reports.set(seq, end);
      write({ httpStatus: 200, seq });
      write({ seq, chunk: Buffer.from(bytes).toString('base64') });
      write({ seq, done: true });
    },
  };
}
