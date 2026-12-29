import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openReadCatalog, type ApprovedReadCatalog } from '../src/sandbox/antigravity/read-bridge.ts';
import { createReadSession, sessionCatalog } from '../src/sandbox/antigravity/read-session.ts';
import { peer } from './helpers/antigravity-peer.ts';

const wire = (value: unknown) => JSON.parse(JSON.stringify(value));
const tool = { name: 'get_shipment', description: 'Find the delivery date.', inputSchema: { type: 'object' } };

test('the host reviews only the final ACP answer across a serialized reader connection', async t => {
  for (const mode of ['follow', 'early', 'hallucinated', 'context']) {
    const access = { signal: AbortSignal.timeout(10_000), authorize: async () => true };
    const seen: string[] = [];
    const reads: string[] = [];
    const catalog: ApprovedReadCatalog = {
      tools: [tool],
      reviewWithoutRead(text) { seen.push('context'); return text === 'ok 🌱'; },
      prepare(name, args, { remainingAfter }) {
        assert.equal(name, tool.name);
        assert.equal(args.order, reads.length ? 'R-663' : 'P-481');
        assert.equal(remainingAfter, 11 - reads.length);
        return async () => {
          reads.push(String(args.order));
          if (reads.length === 1) return { output: '{"replacement":"R-663"}', more: true };
          return {
            output: '{"date":"2031-09-06","code":"Q73"}',
            async reviewReply(text) {
              seen.push('final');
              return text === '2031-09-06 Q73';
            },
          };
        };
      },
    };
    const host = createReadSession(catalog, access);
    t.after(host.close);
    const remote = sessionCatalog(wire(host.descriptor), async message => wire(await host.exchange(wire(message))));
    const local = peer(mode, await openReadCatalog(remote, access));
    const result = local.run();
    const answer = mode === 'context' ? 'ok 🌱' : '2031-09-06 Q73';
    if (mode === 'early' || mode === 'hallucinated') {
      await assert.rejects(result, { message: 'Antigravity turn unavailable.' });
      assert(!host.approved(answer));
      assert(!host.approved('different answer'));
    } else {
      assert.equal((await result).text, answer);
      assert(host.approved(answer));
      assert(!host.approved(answer + '!'));
    }
    assert.deepEqual(seen, mode === 'early' ? [] : [mode === 'context' ? 'context' : 'final']);
    assert.deepEqual(reads, mode === 'context' ? [] : mode === 'early' ? ['P-481'] : ['P-481', 'R-663']);
    assert.equal(local.events.filter(name => name === 'session/prompt').length, 1);
  }
});
