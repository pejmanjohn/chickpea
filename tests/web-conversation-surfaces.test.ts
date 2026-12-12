import assert from 'node:assert/strict';
import { test } from 'node:test';

import { answerGatewayUiAtReceipt, gatewayUiReceiptNow } from '../src/slack/gateway/ui-receipt.ts';
import type { GatewayInboundDelivery } from '../src/slack/gateway/protocol.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { validateRequestForm } from '../src/slack/ui/presentation-tools.ts';
import { formFieldActionId, formFieldBlockId } from '../src/slack/ui/render-form.ts';
import { uiSurfaceId, type UiSurfaceRecord, type UiSurfaceResolution } from '../src/slack/ui/surface.ts';
import { UiSurfaceStoreLogic, type UiSurfaceRpcRequest } from '../src/slack/ui/surface-store.ts';

const NOW = Date.UTC(2026, 11, 10, 9, 0);
const WEB_CHANNEL = 'Dweb_abcdefghijklmnop';
const OTHER_WEB_CHANNEL = 'Dweb_ponmlkjihgfedcba';
const THREAD = '1800000000.000100';
const MESSAGE = '1800000000.000200';
const FORM = validateRequestForm({
  title: 'Support feedback',
  fields: [
    { key: 'experience', label: 'Overall experience', type: 'text', required: true },
    { key: 'email', label: 'Your email', type: 'email' },
  ],
});

function formCard(channelId: string, patch: Partial<UiSurfaceRecord> = {}): UiSurfaceRecord {
  const turnJobId = `msg:${channelId}:${THREAD}`;
  return {
    id: uiSurfaceId(turnJobId, 'form:1'), namespace: 'ui', workspaceId: 'T1', channelId,
    threadTs: THREAD, conversationThreadTs: THREAD, conversationKind: 'im', agentId: 'agent_ops', turnJobId,
    requesterUserId: 'U1', spec: { kind: 'form', form: FORM },
    status: 'open', messageTs: MESSAGE, createdAt: NOW, updatedAt: NOW, expiresAt: NOW + 60_000,
    ...patch,
  };
}

/** Every record a store call handed back, whatever shape it came in. */
function recordsIn(value: unknown): UiSurfaceRecord[] {
  if (Array.isArray(value)) return value.flatMap(recordsIn);
  if (!value || typeof value !== 'object') return [];
  const item = value as { channelId?: unknown; surface?: unknown; surfaces?: unknown };
  return typeof item.channelId === 'string' ? [value as UiSurfaceRecord] : [...recordsIn(item.surface), ...recordsIn(item.surfaces)];
}

/** `channelId` is the conversation the caller acts in: its scope's channel, and the channel a call by id or by turn names. */
type StoreCall = (store: UiSurfaceStoreLogic, card: UiSurfaceRecord, channelId: string) => unknown;
const scopeOf = (card: UiSurfaceRecord, channelId: string) => ({
  workspaceId: card.workspaceId, channelId, agentId: card.agentId, threadTs: card.threadTs,
});
const answer: UiSurfaceResolution = { choice: 0, byUserId: 'U1', at: NOW };
const otherSpec: UiSurfaceRecord['spec'] = { kind: 'approval', approval: 'workspace_change', proposalId: 'proposal_1' };

/** Every request the store's one RPC method takes, aimed at one stored card. */
const REQUESTS = {
  put_surface: (card) => ({ kind: 'put_surface', record: card }),
  get_surface: (card) => ({ kind: 'get_surface', id: card.id }),
  get_web_surface: (card) => ({ kind: 'get_web_surface', id: card.id }),
  bind_surface_message: (card, channelId) => ({ kind: 'bind_surface_message', id: card.id, messageTs: MESSAGE, channelId }),
  close_surface: (card, channelId) => ({ kind: 'close_surface', id: card.id, status: 'expired', channelId }),
  resolve_surface: (card, channelId) => ({ kind: 'resolve_surface', id: card.id, resolution: answer, channelId }),
  claim_surface: (card) => ({ kind: 'claim_surface', id: card.id, namespace: 'ui', resolution: answer }),
  settle_surface: (card) => ({ kind: 'settle_surface', id: card.id, resolution: answer }),
  supersede_surfaces: (card, channelId) => ({ kind: 'supersede_surfaces', scope: scopeOf(card, channelId), exceptTurnJobId: 'another', kinds: ['form'] }),
  list_open_surfaces: (card, channelId) => ({ kind: 'list_open_surfaces', scope: scopeOf(card, channelId) }),
  list_turn_surfaces: (card, channelId) => ({ kind: 'list_turn_surfaces', turnJobId: card.turnJobId, channelId }),
  list_message_surfaces: (card) => ({ kind: 'list_message_surfaces', workspaceId: card.workspaceId, channelId: card.channelId, messageTs: MESSAGE }),
  list_thread_surfaces: (card, channelId) => ({ kind: 'list_thread_surfaces', scope: scopeOf(card, channelId) }),
  open_surface: (card, channelId) => ({ kind: 'open_surface', id: card.id, channelId }),
  replace_surface_spec: (card, channelId) => ({ kind: 'replace_surface_spec', id: card.id, expected: card.spec, spec: otherSpec, channelId }),
  find_card_set: (card, channelId) => ({ kind: 'find_card_set', scope: scopeOf(card, channelId), ref: card.id.slice(0, 8) }),
  set_card_outcome: (card, channelId) => ({ kind: 'set_card_outcome', id: card.id, scope: scopeOf(card, channelId), card: 0, outcome: { status: 'done' } as never }),
} satisfies { [Kind in UiSurfaceRpcRequest['kind']]: (card: UiSurfaceRecord, channelId: string) => Extract<UiSurfaceRpcRequest, { kind: Kind }> };

/** Every method of the store that can hand a record to its caller. A method missing here fails the test below. */
const METHODS: Record<string, StoreCall> = {
  get: (store, card) => store.get(card.id),
  findCardSet: (store, card, channelId) => store.findCardSet(scopeOf(card, channelId), card.id.slice(0, 8)),
  listOpen: (store, card, channelId) => store.listOpen(scopeOf(card, channelId)),
  listForTurn: (store, card, channelId) => store.listForTurn(card.turnJobId, channelId),
  listForMessage: (store, card) => store.listForMessage(card.workspaceId, card.channelId, MESSAGE),
  listForThread: (store, card, channelId) => store.listForThread(scopeOf(card, channelId)),
  bindMessage: (store, card, channelId) => store.bindMessage(card.id, MESSAGE, undefined, channelId),
  claim: (store, card) => store.claim({ surfaceId: card.id, resolution: answer }, 'ui'),
  setCardOutcome: (store, card, channelId) => store.setCardOutcome({ id: card.id, scope: scopeOf(card, channelId), card: 0, outcome: { status: 'done' } as never }),
  open: (store, card, channelId) => store.open(card.id, channelId),
  close: (store, card, channelId) => store.close(card.id, 'expired', channelId),
  supersede: (store, card, channelId) => store.supersede(scopeOf(card, channelId), { exceptTurnJobId: 'another', kinds: ['form'] }),
  resolve: (store, card, channelId) => store.resolve(card.id, answer, channelId),
  settle: (store, card) => store.settle(card.id, answer),
  replaceSpec: (store, card, channelId) => store.replaceSpec(card.id, card.spec, otherSpec, false, channelId),
  ...Object.fromEntries(Object.entries(REQUESTS).map(([kind, request]): [string, StoreCall] => [
    `execute ${kind}`, (store, card, channelId) => store.execute(request(card, channelId)),
  ])),
};
/** `put` hands back only the record its caller wrote; `getWebSurface` is the web press route's read, by method or by request. */
const NOT_SLACK_READS = ['constructor', 'put', 'getWebSurface', 'execute', 'execute put_surface', 'execute get_web_surface'];
/** What TypeScript keeps private, and a card set's outcome, which this form card does not take. */
const PRIVATE = ['read', 'readIn', 'writes', 'isAnswerCopy', 'claimCard', 'writeCardSettlements', 'purge', 'forgetOrigins'];
const NO_ANSWER_FOR_A_FORM = ['setCardOutcome', 'execute set_card_outcome'];
/** The calls that take the conversation their caller acts in: a scope, or a channel beside an id or a turn. */
const NAMES_ITS_CONVERSATION = [
  'findCardSet', 'listOpen', 'listForTurn', 'listForThread', 'bindMessage', 'open', 'close', 'supersede', 'resolve', 'replaceSpec',
  'execute find_card_set', 'execute list_open_surfaces', 'execute list_turn_surfaces', 'execute list_thread_surfaces',
  'execute bind_surface_message', 'execute open_surface', 'execute close_surface', 'execute supersede_surfaces', 'execute resolve_surface',
  'execute replace_surface_spec',
];

// Defect caught: a Slack handler finding a card in a web conversation through the store and acting on it in Slack;
// and a web turn that cannot find its own cards, so its questions are never posted and a typed answer retires none.
test('a card in a web conversation is returned only to a caller acting in that conversation', () => {
  const seeded = (card: UiSurfaceRecord) => {
    const store = new UiSurfaceStoreLogic(openStateDb(':memory:'), () => NOW);
    store.put(card);
    return store;
  };
  const covered = [...Object.keys(METHODS).filter((name) => !name.startsWith('execute ')), ...NOT_SLACK_READS.slice(0, 4), ...PRIVATE];
  assert.deepEqual(
    Object.getOwnPropertyNames(UiSurfaceStoreLogic.prototype).sort(), covered.sort(),
    'every method of the store is named here: one that returns records is called below',
  );

  const web = formCard(WEB_CHANNEL);
  const slack = formCard('D1');
  const found = (call: StoreCall, card: UiSurfaceRecord, channelId: string) =>
    recordsIn(call(seeded(card), card, channelId)).map(({ id, channelId: where }) => [id, where]);
  for (const [name, call] of Object.entries(METHODS)) {
    if (NOT_SLACK_READS.includes(name)) continue;
    assert.deepEqual(found(call, web, 'D1'), [], `${name} from Slack returns no card in a web conversation`);
    const own = found(call, web, WEB_CHANNEL);
    if (NAMES_ITS_CONVERSATION.includes(name)) {
      assert.deepEqual(own, [[web.id, WEB_CHANNEL]], `${name} from the web conversation returns its card`);
      assert.deepEqual(found(call, web, OTHER_WEB_CHANNEL), [], `${name} from another web conversation returns none`);
      assert.deepEqual(found(call, slack, WEB_CHANNEL), [], `${name} from a web conversation returns no Slack card`);
    } else if (!NO_ANSWER_FOR_A_FORM.includes(name)) {
      assert.deepEqual(own, [], `${name} names no conversation, so it returns no web card`);
    }
    if (NO_ANSWER_FOR_A_FORM.includes(name)) continue;
    assert.deepEqual(found(call, slack, 'D1'), [[slack.id, 'D1']], `${name} returns the same card in a Slack DM`);
  }

  assert.deepEqual(seeded(web).getWebSurface(web.id), web, 'the web press route reads the web card');
  assert.equal(seeded(slack).getWebSurface(slack.id), undefined, 'and no card in a Slack conversation');
  assert.deepEqual(recordsIn(seeded(web).execute(REQUESTS.get_web_surface(web))), [web], 'the same read by request');
  assert.deepEqual(recordsIn(seeded(slack).execute(REQUESTS.get_web_surface(slack))), [], 'which reads no Slack card either');
  assert.deepEqual(seeded(web).put(web), web, 'a write still hands back the web card it wrote');
  // A state store from before the field ignores it, which is this request with no channel: it answers none.
  assert.deepEqual(recordsIn(seeded(web).execute({ kind: 'list_turn_surfaces', turnJobId: web.turnJobId })), []);
  assert.deepEqual(recordsIn(seeded(web).execute({ kind: 'resolve_surface', id: web.id, resolution: answer })), []);

  const claims = (card: UiSurfaceRecord, turnChannelId: string) => {
    const store = seeded(card);
    const outcome = store.claim({ surfaceId: card.id, resolution: answer }, 'ui', turnChannelId);
    return [outcome.claimed, outcome.surface?.status, (store.getWebSurface(card.id) ?? store.get(card.id))?.status];
  };
  assert.deepEqual(claims(web, 'D1'), [false, undefined, 'open'], 'a turn in Slack neither reads nor claims a web card');
  assert.deepEqual(claims(web, WEB_CHANNEL), [true, 'resolved', 'resolved'], 'a turn in a web conversation claims its card');
  assert.deepEqual(claims(slack, WEB_CHANNEL), [false, undefined, 'open'], 'and no card in Slack');
  // An id is a hash, so a Slack card's write that lands on a web card's id is a fault: it must not read the web card.
  assert.equal(seeded(web).put({ ...slack, id: web.id }), undefined);
});

// Defect caught: a write by id changing a web card, and dropping the message it holds, for a caller outside its
// conversation, which was then only refused the record.
test('a write by id from outside a web card\'s conversation changes nothing', () => {
  const origin = { userId: 'U1', messageTs: '1.000001', text: 'Check order 4821 on the portal.' };
  const { messageTs: _unposted, ...victim } = formCard(WEB_CHANNEL, {
    namespace: 'host', status: 'pending_delivery',
    spec: { kind: 'agent_choice', requesterUserId: 'U1', options: [{ agentId: 'agent_a', name: 'A' }], origin },
  });
  const writes = ['bind_surface_message', 'open_surface', 'close_surface', 'resolve_surface', 'replace_surface_spec'] as const;
  const outside: Record<string, string | undefined> = {
    'no channel': undefined, 'a Slack channel': 'D1', 'another web conversation': OTHER_WEB_CHANNEL,
  };
  for (const kind of writes) {
    let now = NOW;
    const db = openStateDb(':memory:');
    const store = new UiSurfaceStoreLogic(db, () => now);
    store.put(victim);
    // Past its day, so a close or resolve that reached the cleanup would drop the message the card holds.
    now = victim.expiresAt + 1;
    const row = () => db.get('SELECT * FROM ui_surfaces WHERE id = ?', victim.id);
    const before = row();
    for (const [from, channelId] of Object.entries(outside)) {
      const { channelId: _named, ...unnamed } = REQUESTS[kind](victim, '');
      const request = (channelId === undefined ? unnamed : { ...unnamed, channelId }) as UiSurfaceRpcRequest;
      assert.deepEqual(store.execute(request), { kind: 'surface', surface: null }, `${kind} from ${from} is refused`);
      assert.deepEqual(row(), before, `${kind} from ${from} leaves the card as it was`);
    }
    assert.deepEqual(recordsIn(store.execute(REQUESTS[kind](victim, WEB_CHANNEL))).map(({ id }) => id), [victim.id]);
    assert.notDeepEqual(row(), before, `${kind} from the card's own conversation is applied`);
  }
});

function submission(card: UiSurfaceRecord, experience: string): GatewayInboundDelivery {
  return {
    protocolVersion: 1, kind: 'interaction.view_submission', deliveryId: 'Dv1', bindingId: 'binding_1',
    workspaceId: 'T1', userId: 'U1', viewId: 'V1', callbackId: 'chickpea.ui.v1.form', privateMetadata: card.id,
    state: { [formFieldBlockId(card.id, 0)]: { [formFieldActionId(0)]: { type: 'plain_text_input', value: experience } } },
    triggerId: null,
  };
}

// Defect caught: a gateway receipt validating a web card's form, so Slack got that card's field errors, or its answer was admitted.
test('a gateway modal receipt for a card in a web conversation is answered as for a card that is gone', async () => {
  const web = formCard(WEB_CHANNEL);
  const slack = formCard('D1');
  const store = new UiSurfaceStoreLogic(openStateDb(':memory:'), () => Date.now());
  for (const card of [web, slack]) store.put({ ...card, expiresAt: Date.now() + 60_000 });
  const gone = {
    outcome: 'accepted',
    interaction: {
      responseAction: {
        response_action: 'errors',
        errors: { [formFieldBlockId(web.id, 0)]: 'This is no longer available. Reply in the thread instead.' },
      },
    },
  };
  const readByRpc = (id: string) => {
    const response = store.execute({ kind: 'get_surface', id });
    return response.kind === 'surface' ? response.surface ?? undefined : undefined;
  };

  for (const experience of ['', 'Great']) {
    assert.deepEqual(gatewayUiReceiptNow(submission(web, experience), store), gone, 'in the state store\'s own receipt');
    assert.deepEqual(await answerGatewayUiAtReceipt(submission(web, experience), readByRpc), gone, 'in the Node gateway\'s receipt');
  }
  assert.equal(store.getWebSurface(web.id)?.status, 'open', 'the web card is untouched');

  assert.equal(gatewayUiReceiptNow(submission(slack, 'Great'), store), undefined, 'a Slack card\'s answer is admitted as before');
  assert.deepEqual(
    gatewayUiReceiptNow(submission(slack, ''), store)?.interaction?.responseAction,
    { response_action: 'errors', errors: { [formFieldBlockId(slack.id, 0)]: 'This field is required.' } },
  );
});
