import assert from 'node:assert/strict';
import { test } from 'node:test';
import { carriedActor, noteActor, seedActor } from '../src/slack/actor-name.ts';
import { clearSlackContextNameCache, resolveSlackContextNames } from '../src/slack/context-names.ts';
import { mapMember } from '../src/slack/transport/shared.ts';

test('the hand-off saves only the sender lookup in the same workspace and original freshness window', async () => {
  const sender = { workspaceId: 'T1', userId: 'U123', eventId: 'Ev1' };
  noteActor(sender, mapMember({ id: 'U123', profile: { display_name: ' Dana ' } }), 100);
  const entry = carriedActor(sender, 200)!;
  assert.deepEqual(entry, { workspaceId: 'T1', userId: 'U123', name: 'Dana', at: 100 });
  assert.equal(carriedActor({ ...sender, eventId: 'Ev2' }, 200), undefined);
  assert.equal(carriedActor(sender, 600100), undefined);
  const calls: string[] = [];
  const client = { users: { async info({ user }: { user: string }) {
    calls.push(user);
    return { user: { name: 'live' } };
  } } };
  const resolve = async (workspace: string, at: number, ...ids: string[]) => {
    const result = await resolveSlackContextNames(client as never, workspace, {
      mode: 'thread', truncated: false, degradations: [],
      messages: ids.map(userId => ({ userId, ts: '1', text: 'a', role: 'human', isTrigger: true })),
    }, () => at);
    return result.messages.map(m => m.authorName);
  };
  clearSlackContextNameCache();
  seedActor(entry, 'T1:C1:1', 200);
  assert.deepEqual(await resolve('T1', 300, 'U123'), ['Dana']);
  assert.deepEqual(calls, []);
  assert.deepEqual(await resolve('T1', 300, 'U123', 'U456'), ['Dana', 'live']);
  assert.deepEqual(calls, ['U456']);
  assert.deepEqual(await resolve('T2', 300, 'U123'), ['live']);
  assert.deepEqual(await resolve('T1', 600100, 'U123'), ['live']);
  clearSlackContextNameCache();
  seedActor(entry, 'T1:C1:1', 600100);
  assert.deepEqual(await resolve('T1', 600100, 'U123'), ['live']);
  assert.deepEqual(calls, ['U456', 'U123', 'U123', 'U123']);
  clearSlackContextNameCache();
});
