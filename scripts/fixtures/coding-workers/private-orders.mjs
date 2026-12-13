import assert from 'node:assert/strict';

import { changePracticePolicy, practiceKeyGeneration, usePracticeKey } from '../../../tests/helpers/practice-account.ts';
import { installStubMcpServer } from '../../../tests/helpers/stub-mcp-server.ts';
import { MCP_TOOLS, MCP_URL } from '../../../tests/helpers/test-run-lane.ts';

export const raw = 'internal-order-field-91883';
const discovery = (key) => ['initialize', 'notifications/initialized', 'tools/list'].map((method) => method + '/' + key);
const first = discovery('first');
const second = discovery('second');
const read = 'tools/call/first';
const rotated = 'tools/call/second';

export const cases = {
  receipts: { rotate: 'pending', rpc: [...first, rotated] },
  'parked-read': { rotate: 'replace', crash: true, rpc: [...first, ...second, rotated] },
  'lost-read': { rotate: 'replace', crash: true, withheld: true, rpc: [...first, read, ...second] },
  'delivered-read': { rotate: 'replace', crash: true, rpc: [...first, read, ...second] },
  displaced: { rotate: 'replace', rpc: [...first, read, ...second] },
  'offline-answer': { crash: true, rpc: [...first, read, ...first] },
  revoked: { crash: true, withheld: true, rpc: [...first, read] },
  cancel: { crash: true, withheld: true, rpc: [...first, read] },
  'worker-loss': { crash: true, withheld: true, rpc: [...first, read] },
  'revoked-before': { withheld: true, rpc: first },
  'revoked-during': { withheld: true, rpc: [...first, read] },
  'revoked-after': { withheld: true, rpc: [...first, read] },
  rejected: { withheld: true, rpc: [...first, read] },
  redirected: { withheld: true, rpc: [...first, read] },
  disconnected: { withheld: true, rpc: [...first, read] },
  reflected: { withheld: true, rpc: [...first, read] },
};

export const revokeRead = () => changePracticePolicy({ toolPolicies: { lookup_order: { effect: 'write' } } });

export function orders(point, phase, evidence, current) {
  let key = 'first';
  let reflected;
  async function rotate() {
    await usePracticeKey('second');
    key = 'second';
  }
  const server = installStubMcpServer(MCP_URL, Object.values(MCP_TOOLS), {
    inputSchema: { type: 'object', properties: { order: { type: 'string' } }, required: ['order'] },
    async onRequest(method, authorization) {
      const generation = practiceKeyGeneration(authorization);
      evidence.add('rpc', method + '/' + generation);
      if (generation !== key) return 401;
      if (method !== 'tools/call') return;
      if (point === 'rejected') return 401;
      if (point === 'redirected') return 307;
      if (point === 'disconnected') throw new Error('Lost upstream response.');
      if (point === 'revoked-during') await revokeRead();
      if (point === 'reflected') reflected = authorization;
    },
    answer(args) {
      assert.equal(args.order, '42');
      evidence.add('read', current().submissionId);
      return reflected ?? raw;
    },
  });
  return {
    async open() {
      if (phase === 'start') await usePracticeKey('first');
      else if (cases[point].rotate === 'replace') await rotate();
      else if (point === 'revoked') await revokeRead();
    },
    async pending() {
      if (cases[point].rotate === 'pending' && key === 'first') await rotate();
      if (point === 'revoked-before') await revokeRead();
    },
    restore: server.restore,
  };
}
