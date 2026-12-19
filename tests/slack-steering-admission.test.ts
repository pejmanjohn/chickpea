import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createBrowserAction, getBrowserAction } from '../src/browser/actions.ts';
import { SlackStateLogic, SqliteSlackStateStore } from '../src/slack/claim-store.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { processGatewaySlackEnvelope } from '../src/channels/slack.ts';
import { closeNodeStateStores, resolveStores, type AppStores } from '../src/config/state-backend.ts';
import type { GatewayDeploymentClient } from '../src/slack/gateway/client.ts';
import { stopNodeTurnRelay } from '../src/slack/node-turn-relay.ts';
import { defaultSlackStatusRegistry } from '../src/slack/status-registry.ts';
import type { TurnJob } from '../src/slack/turn-job-types.ts';
import { createSlackOwner } from './helpers/slack-owner.ts';

const ROOT_TS = '1800000000.000100';
const ROOT_ID = `msg:C1:${ROOT_TS}`;
const OPS = '<!subteam^SOPS|@ops>';

const USERS: Record<string, Record<string, unknown>> = {
  U1: { id: 'U1', team_id: 'T1', name: 'Owner' },
  U2: { id: 'U2', team_id: 'T1', name: 'Teammate' },
  U3: { id: 'U3', team_id: 'T1', name: 'Guest', is_restricted: true },
};

interface SlackPost {
  operation: 'chat.postMessage' | 'chat.postEphemeral';
  input: Record<string, unknown>;
}

interface Harness {
  stores: AppStores;
  ownerMembershipId: string;
  /** Turns handed to the durable relay (the Cloudflare enqueue). */
  jobs: TurnJob[];
  posts: SlackPost[];
  /** Mid-run 👀 added, as `<ts>:<name>` (U8). */
  reactions: string[];
  deliver(message: {
    ts: string;
    text: string;
    user?: string;
    channel?: string;
    /** Slack's `channel_type`; by default `im` for a D… channel, else `channel`. */
    channelType?: string;
    threadTs?: string;
    eventId?: string;
  }): Promise<void>;
  /** Slack's `message_changed` for a message `deliver` posted; resolves with the delivery's outcome. */
  edit(change: {
    ts: string;
    previousText: string;
    text: string;
    /** `message.edited.ts`; absent for a link preview or a reply count. */
    editedTs?: string;
    user?: string;
    threadTs?: string;
    eventId?: string;
    /** Fields of an app-authored message. */
    app?: Record<string, unknown>;
  }): Promise<'accepted' | 'rejected'>;
  pending(): Promise<Awaited<ReturnType<NonNullable<AppStores['slackState']['listPendingTurns']>>>>;
}

async function withHarness(
  run: (harness: Harness) => Promise<void>,
  options: { target?: 'cloudflare' | 'node' } = {},
): Promise<void> {
  const envKeys = ['TAG_DB_PATH', 'SLACK_STATE_DB_PATH', 'CHICKPEA_AUTH_DB_PATH'] as const;
  const previousEnv = envKeys.map((key) => process.env[key]);
  for (const key of envKeys) process.env[key] = ':memory:';
  const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  closeNodeStateStores();
  const stores = resolveStores();
  try {
    const owner = await createSlackOwner(stores.identity, { teamId: 'T1', userId: 'U1' });
    await stores.config.createAgent({
      id: 'agent_ops', name: 'ops', instructions: '', enabled: true, lifecycle: 'active',
      model: 'local-stub/steering',
      creatorMembershipId: owner.membership.id, editPolicy: 'creator_and_admins',
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
      slackPresence: {
        requestedHandle: 'ops', normalizedHandle: 'ops', desiredState: 'active',
        health: 'healthy', userGroupId: 'SOPS',
        avatar: { kind: 'generated', revision: 1, seed: 'ops' },
      },
    });
    // No model: its turns take the legacy lane (no canonical admission).
    await stores.config.createAgent({
      id: 'agent_plain', name: 'plain', instructions: '', enabled: true, lifecycle: 'active',
      creatorMembershipId: owner.membership.id, editPolicy: 'creator_and_admins',
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
      slackPresence: {
        requestedHandle: 'plain', normalizedHandle: 'plain', desiredState: 'active',
        health: 'healthy', userGroupId: 'SPLAIN',
        avatar: { kind: 'generated', revision: 1, seed: 'plain' },
      },
    });
    await stores.config.ensureWorkspaceInstallation({
      workspaceId: 'T1', transportMode: 'gateway', appId: 'A1', botUserId: 'UBOT',
      gatewayBindingId: 'binding1',
    });
    await stores.config.putChannel({
      workspaceId: 'T1', channelId: 'C1', label: 'ops', lifecycle: 'active',
    }, 0);
    for (const agentId of ['agent_ops', 'agent_plain']) {
      await stores.config.putAgentChannelGrant({
        workspaceId: 'T1', channelId: 'C1', agentId, status: 'active',
        createdByMembershipId: owner.membership.id, channelLabel: 'ops', channelIsPrivate: false,
      }, 0, 'system');
    }

    const binding = { workspaceId: 'T1', appId: 'A1', botUserId: 'UBOT', bindingId: 'binding1' };
    const channel = {
      id: 'C1', name: 'ops', is_channel: true, is_private: false, is_member: true, is_archived: false,
    };
    const posts: SlackPost[] = [];
    const reactions: string[] = [];
    let posted = 0;
    const gateway = {
      workspaceId: 'T1',
      async loadBinding() { return binding; },
      async call(operation: string, input: Record<string, unknown>) {
        if (operation === 'users.info') {
          return {
            user: {
              deleted: false, is_bot: false, is_app_user: false, is_restricted: false,
              is_ultra_restricted: false, is_stranger: false,
              ...USERS[String(input.user)],
            },
          };
        }
        if (operation === 'conversations.info') {
          if (input.channel === 'C1') return { channel };
          if (input.channel === 'C0GROUPDM') {
            return {
              channel: {
                id: input.channel, name: 'mpdm-owner--teammate-1', is_mpim: true, is_private: true,
                is_member: true, is_archived: false,
              },
            };
          }
          return { channel: { id: input.channel, is_im: true, user: 'U1' } };
        }
        if (operation === 'conversations.members') return { members: ['U1', 'U2', 'U3', 'UBOT'] };
        if (operation === 'users.conversations') return { channels: [channel] };
        if (operation === 'chat.postMessage' || operation === 'chat.postEphemeral') {
          posts.push({ operation, input });
          posted += 1;
          return { ok: true, ts: `1900000000.${String(posted).padStart(6, '0')}`, channel: input.channel };
        }
        if (operation === 'reactions.add') {
          reactions.push(`${String(input.timestamp)}:${String(input.name)}`);
          return { ok: true };
        }
        throw new Error(`Unexpected gateway operation: ${operation}`);
      },
    } as unknown as GatewayDeploymentClient;
    if (options.target !== 'node') {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true, value: { userAgent: 'Cloudflare-Workers' },
      });
    }
    const jobs: TurnJob[] = [];
    const execution = {
      stores,
      // As the state store's gateway drain does: write the row (a canonical
      // admission already did, and this is then a no-op).
      enqueueTurn: async (job: TurnJob) => {
        jobs.push(job);
        await stores.slackState.enqueueTurn!(job);
        return { ok: true as const, value: null };
      },
    };
    await run({
      stores,
      ownerMembershipId: owner.membership.id,
      jobs,
      posts,
      reactions,
      async edit(change) {
        const message = {
          type: 'message' as const, channel: 'C1', user: change.user ?? 'U1', ts: change.ts,
          ...(change.threadTs ? { thread_ts: change.threadTs } : {}),
        };
        return processGatewaySlackEnvelope({
          workspaceId: 'T1',
          eventId: change.eventId ?? `EvEdit${(change.editedTs ?? change.ts).replace('.', '')}`,
          eventTime: Math.floor(Number(change.editedTs ?? change.ts)),
          event: {
            type: 'message', subtype: 'message_changed', channel: 'C1', channel_type: 'channel',
            ts: change.editedTs ?? change.ts,
            message: {
              ...message, text: change.text, ...change.app,
              ...(change.editedTs ? { edited: { ts: change.editedTs, user: message.user } } : {}),
            },
            previous_message: { ...message, text: change.previousText },
          },
        }, undefined, gateway, execution);
      },
      async deliver(message) {
        const channelId = message.channel ?? 'C1';
        const direct = channelId.startsWith('D');
        assert.equal(await processGatewaySlackEnvelope({
          workspaceId: 'T1',
          eventId: message.eventId ?? `Ev${message.ts.replace('.', '')}`,
          eventTime: Math.floor(Number(message.ts)),
          event: {
            type: 'message',
            channel: channelId,
            channel_type: message.channelType ?? (direct ? 'im' : 'channel'),
            user: message.user ?? 'U1',
            ts: message.ts,
            text: message.text,
            ...(message.threadTs ? { thread_ts: message.threadTs } : {}),
          },
        }, undefined, gateway, execution), 'accepted');
      },
      async pending() {
        return stores.slackState.listPendingTurns!();
      },
    });
  } finally {
    if (previousNavigator) Object.defineProperty(globalThis, 'navigator', previousNavigator);
    else Reflect.deleteProperty(globalThis, 'navigator');
    closeNodeStateStores();
    envKeys.forEach((key, index) => {
      if (previousEnv[index] === undefined) delete process.env[key];
      else process.env[key] = previousEnv[index];
    });
  }
}

/**
 * Start a run: the Agent's thread root, admitted and still undelivered. Run
 * facts live in the process-wide status registry, so a test that must see
 * none starts its run at another timestamp.
 */
async function startRun(harness: Harness, rootTs = ROOT_TS): Promise<void> {
  await harness.deliver({ ts: rootTs, text: `${OPS} Investigate the flaky build.` });
  assert.equal(harness.jobs.length, 1);
  assert.ok(harness.jobs[0]?.runId, 'admitted through the canonical lane');
  assert.equal((await harness.pending()).length, 1);
}

async function stopRecordOf(harness: Harness, id = ROOT_ID) {
  return (await harness.pending()).find((job) => job.id === id)?.stop;
}

test('covers AE2: "@Agent Stop please!" stops the run without queueing a turn', async () => {
  await withHarness(async (harness) => {
    await startRun(harness);
    await harness.deliver({
      ts: '1800000010.000100', threadTs: ROOT_TS, user: 'U2', text: `${OPS} Stop please!`,
    });

    assert.equal(harness.jobs.length, 1, 'the stop is never handed to the relay');
    const pending = await harness.pending();
    assert.deepEqual(pending.map(({ id }) => id), [ROOT_ID], 'no TurnJob for the stop');
    assert.deepEqual(
      { ...pending[0]!.stop, stoppedAt: undefined },
      {
        schemaVersion: 1, role: 'stopped', source: 'typed', stopperUserId: 'U2',
        cutoffTs: '1800000010.000100', stoppedAt: undefined,
      },
    );
    assert.deepEqual(harness.posts, [], 'the stop note is the stopped ending\'s, not admission\'s');
    assert.deepEqual(harness.reactions, [], 'a stop gets no mid-run 👀');
  });
});

test('covers AE2: a stop word inside a sentence is an ordinary mid-run message', async () => {
  await withHarness(async (harness) => {
    await startRun(harness);
    await harness.deliver({
      ts: '1800000010.000100', threadTs: ROOT_TS, user: 'U2', text: "don't stop the migration halfway",
    });

    assert.equal(harness.jobs.length, 2);
    assert.equal(harness.jobs[1]?.turn.text, "don't stop the migration halfway");
    assert.equal(await stopRecordOf(harness), undefined);
    assert.equal((await harness.pending()).length, 2);
    assert.deepEqual(harness.reactions, ['1800000010.000100:eyes'], 'it gets the mid-run 👀 (R12)');
  });
});

test('"stop" with nothing undelivered in the thread is an ordinary message', async () => {
  await withHarness(async (harness) => {
    await startRun(harness);
    await harness.stores.slackState.markTurnDelivered!(ROOT_ID);
    await harness.deliver({ ts: '1800000010.000100', threadTs: ROOT_TS, text: 'stop' });

    assert.equal(harness.jobs.length, 2);
    assert.equal(harness.jobs[1]?.turn.text, 'stop');
    const pending = await harness.pending();
    assert.deepEqual(pending.map(({ id }) => id), ['msg:C1:1800000010.000100']);
    assert.equal(pending[0]?.stop, undefined);
  });
});

test('a Slack retry and the mention fan-out of one stop record one stop', async () => {
  await withHarness(async (harness) => {
    await startRun(harness);
    const stop = { ts: '1800000010.000100', threadTs: ROOT_TS, user: 'U2', text: 'cancel' };
    await harness.deliver(stop);
    const first = await stopRecordOf(harness);
    assert.equal(first?.role, 'stopped');

    await harness.deliver(stop);
    await harness.deliver({ ...stop, eventId: 'EvFanOut' });
    assert.deepEqual(await stopRecordOf(harness), first);
    assert.equal(harness.jobs.length, 1);
    assert.equal((await harness.pending()).length, 1);
  });
});

test('covers AE5: "status" answers only the asker from the run facts and leaves the run alone', async () => {
  await withHarness(async (harness) => {
    await startRun(harness);
    const now = Date.now();
    defaultSlackStatusRegistry.saveRunFacts(ROOT_ID, {
      startedAt: now - 42 * 60_000,
      step: 'Running the test suite…',
      progressAt: now - 12 * 60_000,
      milestones: 0,
    });
    await harness.deliver({ ts: '1800000010.000100', threadTs: ROOT_TS, user: 'U2', text: 'status' });

    assert.equal(harness.jobs.length, 1, 'the check-in is never queued');
    assert.deepEqual((await harness.pending()).map(({ id }) => id), [ROOT_ID]);
    assert.equal(await stopRecordOf(harness), undefined);
    assert.equal(harness.posts.length, 1);
    const [reply] = harness.posts;
    assert.equal(reply?.operation, 'chat.postEphemeral');
    assert.equal(reply?.input.channel, 'C1');
    assert.equal(reply?.input.user, 'U2');
    assert.equal(reply?.input.thread_ts, ROOT_TS);
    assert.match(String(reply?.input.text), /Current step: Running the test suite…/);
    assert.match(String(reply?.input.text), /No new progress for 10\+ minutes/);
    assert.match(String(reply?.input.text), /Running for 42 minutes/);

    // A retry of the same check-in answers nothing more.
    await harness.deliver({ ts: '1800000010.000100', threadTs: ROOT_TS, user: 'U2', text: 'status' });
    assert.equal(harness.posts.length, 1);
  });
});

test('a check-in before the run has any facts says what the state store knows', async () => {
  await withHarness(async (harness) => {
    await startRun(harness, '1800000500.000100');
    await harness.deliver({ ts: '1800000510.000100', threadTs: '1800000500.000100', text: 'Still working?' });

    assert.equal(harness.jobs.length, 1);
    assert.equal(harness.posts.length, 1);
    assert.equal(harness.posts[0]?.input.text, "Queued. This hasn't started yet.");
  });
});

test('covers AE9: a plain "stop" answers the sender\'s pending browser step; "cancel" stops the run', async () => {
  await withHarness(async (harness) => {
    await startRun(harness);
    const action = await createBrowserAction(harness.stores.settings, {
      workspaceId: 'T1', channelId: 'C1', threadTs: ROOT_TS, agentId: 'agent_ops',
      actorSlackUserId: 'U1', actorMembershipId: harness.ownerMembershipId,
      loginId: `wl_${'a'.repeat(32)}`, host: 'billing.example.com', url: 'https://billing.example.com/plan',
      title: 'Plan', ref: 'e3', role: 'button', name: 'Confirm change', occurrence: 0, action: 'click',
      description: 'click "Confirm change"', now: Date.now(),
    });
    await harness.deliver({ ts: '1800000010.000100', threadTs: ROOT_TS, text: 'stop' });

    assert.equal((await getBrowserAction(harness.stores.settings, action.id))?.status, 'consumed');
    assert.equal(harness.jobs.length, 2, 'the browser reply reaches the Agent as today');
    assert.equal(await stopRecordOf(harness), undefined, 'the run continues');

    await harness.deliver({ ts: '1800000020.000100', threadTs: ROOT_TS, text: 'cancel' });
    assert.equal(harness.jobs.length, 2);
    assert.equal((await stopRecordOf(harness))?.role, 'stopped');
  });
});

test('another person\'s plain "stop" does not answer the requester\'s browser step; it stops the run', async () => {
  await withHarness(async (harness) => {
    await startRun(harness);
    const action = await createBrowserAction(harness.stores.settings, {
      workspaceId: 'T1', channelId: 'C1', threadTs: ROOT_TS, agentId: 'agent_ops',
      actorSlackUserId: 'U1', actorMembershipId: harness.ownerMembershipId,
      loginId: `wl_${'a'.repeat(32)}`, host: 'billing.example.com', url: 'https://billing.example.com/plan',
      title: 'Plan', ref: 'e3', role: 'button', name: 'Confirm change', occurrence: 0, action: 'click',
      description: 'click "Confirm change"', now: Date.now(),
    });
    await harness.deliver({ ts: '1800000010.000100', threadTs: ROOT_TS, user: 'U2', text: 'stop' });

    assert.equal((await getBrowserAction(harness.stores.settings, action.id))?.status, 'pending');
    assert.equal(harness.jobs.length, 1);
    const stop = await stopRecordOf(harness);
    assert.equal(stop?.role === 'stopped' && stop.stopperUserId, 'U2');
  });
});

test('covers AE4: a stop from someone who may not use the thread\'s Agent gets a private note only', async () => {
  await withHarness(async (harness) => {
    await startRun(harness);
    // The Agent lost its place in the Channel mid-run: nobody may talk to it there.
    await harness.stores.config.deleteAgentChannelGrant('T1', 'C1', 'agent_ops', 'system');
    await harness.deliver({ ts: '1800000010.000100', threadTs: ROOT_TS, user: 'U2', text: 'stop' });

    assert.equal(await stopRecordOf(harness), undefined, 'the run continues');
    assert.equal(harness.jobs.length, 1);
    assert.deepEqual(harness.posts, [{
      operation: 'chat.postEphemeral',
      input: {
        channel: 'C1', user: 'U2', thread_ts: ROOT_TS,
        text: "You can't stop this run. Only people who can use this Agent here can stop it.",
      },
    }]);

    // A retry posts no second note; a sentence is not a stop and stays silent.
    await harness.deliver({ ts: '1800000010.000100', threadTs: ROOT_TS, user: 'U2', text: 'stop' });
    await harness.deliver({ ts: '1800000020.000100', threadTs: ROOT_TS, user: 'U2', text: 'please stop and think' });
    assert.equal(harness.posts.length, 1);
  });
});

test('a guest\'s stop keeps today\'s silence and leaves the run alone', async () => {
  await withHarness(async (harness) => {
    await startRun(harness);
    await harness.deliver({ ts: '1800000010.000100', threadTs: ROOT_TS, user: 'U3', text: 'stop' });

    assert.equal(await stopRecordOf(harness), undefined);
    assert.equal(harness.jobs.length, 1);
    assert.deepEqual(harness.posts, []);
  });
});

/**
 * A group DM, by its production id shape: new ones look like Channels. @ops
 * answers there because its public Channel lets everyone in the workspace
 * use it.
 */
const GROUP_DM = 'C0GROUPDM';

/** U1 starts @ops's run in the group DM; returns its root row id. */
async function startGroupRun(harness: Harness, rootTs: string): Promise<string> {
  await harness.deliver({ channel: GROUP_DM, channelType: 'mpim', ts: rootTs, text: `${OPS} Summarize the report.` });
  assert.equal(harness.jobs.at(-1)?.assignment.agentId, 'agent_ops');
  return `msg:${GROUP_DM}:${rootTs}`;
}

/** @ops leaves its public Channel mid-run: in a group DM nobody may use it now. */
async function narrowOps(harness: Harness): Promise<void> {
  await harness.stores.config.deleteAgentChannelGrant('T1', 'C1', 'agent_ops', 'system');
}

async function stopOfRow(harness: Harness, id: string) {
  return (await harness.pending()).find((job) => job.id === id)?.stop;
}

const INELIGIBLE_STOP = "You can't stop this run. Only people who can use this Agent here can stop it.";

test('a stop addressed to another Agent hands the group DM thread over and never stops the running Agent\'s run (R3)', async () => {
  await withHarness(async (harness) => {
    const rootTs = '1800000300.000100';
    const root = await startGroupRun(harness, rootTs);

    // "@Chickpea stop" routes to Chickpea.
    await harness.deliver({
      channel: GROUP_DM, channelType: 'mpim', ts: '1800000310.000100', threadTs: rootTs, user: 'U2',
      text: '<@UBOT> stop',
    });
    assert.equal(await stopOfRow(harness, root), undefined, 'the run continues');
    assert.equal(harness.jobs.length, 2, 'the message is today\'s handoff turn');
    assert.equal(harness.jobs[1]?.assignment.agentId, 'agent_chickpea');
    assert.deepEqual(harness.posts, []);
    assert.deepEqual(harness.reactions, [], 'a handoff gets no mid-run 👀 either');
  });
});

test('after handing a group DM thread to Chickpea, "@Chickpea stop" from someone who may not use the running Agent leaves its run alone (R3)', async () => {
  await withHarness(async (harness) => {
    const rootTs = '1800000600.000100';
    const root = await startGroupRun(harness, rootTs);
    await harness.deliver({
      channel: GROUP_DM, channelType: 'mpim', ts: '1800000610.000100', threadTs: rootTs, user: 'U2',
      text: '<@UBOT> hi',
    });
    assert.equal(harness.jobs.length, 2, 'the handoff is an ordinary turn for Chickpea');
    const handoff = `msg:${GROUP_DM}:1800000610.000100`;
    await narrowOps(harness);

    // The thread is Chickpea's now, so this is no handoff; the running row is
    // still @ops's, which nobody may use here any more.
    await harness.deliver({
      channel: GROUP_DM, channelType: 'mpim', ts: '1800000620.000100', threadTs: rootTs, user: 'U2',
      text: '<@UBOT> stop',
    });
    assert.equal(await stopOfRow(harness, root), undefined, 'the run continues');
    assert.equal(await stopOfRow(harness, handoff), undefined, 'nothing is held either');
    assert.equal(harness.jobs.length, 2, 'the stop is never queued');
    assert.deepEqual(harness.posts, [{
      operation: 'chat.postEphemeral',
      input: { channel: GROUP_DM, user: 'U2', thread_ts: rootTs, text: INELIGIBLE_STOP },
    }]);

    // A Slack retry of that stop posts no second note.
    await harness.deliver({
      channel: GROUP_DM, channelType: 'mpim', ts: '1800000620.000100', threadTs: rootTs, user: 'U2',
      text: '<@UBOT> stop',
    });
    assert.equal(harness.posts.length, 1);
    assert.equal(await stopOfRow(harness, root), undefined);
  });
});

test('"@Chickpea stop" twice from someone who may not use the running Agent never stops its run (R3)', async () => {
  await withHarness(async (harness) => {
    const rootTs = '1800000700.000100';
    const root = await startGroupRun(harness, rootTs);
    await narrowOps(harness);
    for (const ts of ['1800000710.000100', '1800000720.000100']) {
      await harness.deliver({
        channel: GROUP_DM, channelType: 'mpim', ts, threadTs: rootTs, user: 'U2', text: '<@UBOT> stop',
      });
    }
    assert.equal(await stopOfRow(harness, root), undefined, 'the run continues');
    assert.equal(await stopOfRow(harness, `msg:${GROUP_DM}:1800000710.000100`), undefined);
    assert.equal(harness.jobs.length, 2, 'only the first, the handoff, is a turn');
    assert.equal(harness.jobs[1]?.assignment.agentId, 'agent_chickpea');
    assert.deepEqual(harness.posts, [{
      operation: 'chat.postEphemeral',
      input: { channel: GROUP_DM, user: 'U2', thread_ts: rootTs, text: INELIGIBLE_STOP },
    }]);
  });
});

test('after the handoff, a check-in from someone who may not use the running Agent learns nothing about its run (R3, R11)', async () => {
  await withHarness(async (harness) => {
    const rootTs = '1800000800.000100';
    const root = await startGroupRun(harness, rootTs);
    const now = Date.now();
    defaultSlackStatusRegistry.saveRunFacts(root, {
      startedAt: now - 42 * 60_000, step: 'Reading the private files…', progressAt: now, milestones: 0,
    });
    await harness.deliver({
      channel: GROUP_DM, channelType: 'mpim', ts: '1800000810.000100', threadTs: rootTs, user: 'U2',
      text: '<@UBOT> hi',
    });
    await narrowOps(harness);
    await harness.deliver({
      channel: GROUP_DM, channelType: 'mpim', ts: '1800000820.000100', threadTs: rootTs, user: 'U2',
      text: '<@UBOT> status',
    });

    assert.deepEqual(harness.posts, [], 'no run facts, and nothing about the run');
    assert.equal(harness.jobs.length, 2, 'the check-in is never queued');
    assert.equal(await stopOfRow(harness, root), undefined);
  });
});

test('after handing a group DM thread to Chickpea, anyone there still checks in on and stops the Agent\'s run, privately (KTD1)', async () => {
  await withHarness(async (harness) => {
    const rootTs = '1800000900.000100';
    const root = await startGroupRun(harness, rootTs);
    const now = Date.now();
    defaultSlackStatusRegistry.saveRunFacts(root, {
      startedAt: now - 20 * 60_000, step: 'Reading the report…', progressAt: now, milestones: 0,
    });
    await harness.deliver({
      channel: GROUP_DM, channelType: 'mpim', ts: '1800000910.000100', threadTs: rootTs, user: 'U2', text: '<@UBOT> hi',
    });
    await harness.deliver({
      channel: GROUP_DM, channelType: 'mpim', ts: '1800000915.000100', threadTs: rootTs, user: 'U2', text: '<@UBOT> status',
    });
    assert.equal(harness.posts.length, 1);
    assert.equal(harness.posts[0]?.operation, 'chat.postEphemeral', 'the rest of the group sees nothing');
    assert.equal(harness.posts[0]?.input.user, 'U2');
    assert.match(String(harness.posts[0]?.input.text), /Current step: Reading the report…/);

    await harness.deliver({
      channel: GROUP_DM, channelType: 'mpim', ts: '1800000920.000100', threadTs: rootTs, user: 'U2', text: '<@UBOT> stop',
    });
    const stop = await stopOfRow(harness, root);
    assert.equal(stop?.role === 'stopped' && stop.stopperUserId, 'U2', 'the handoff does not hide the run');
    assert.equal((await stopOfRow(harness, `msg:${GROUP_DM}:1800000910.000100`))?.role, 'held');
    assert.equal(harness.jobs.length, 2, 'neither the check-in nor the stop is queued');
    assert.equal(harness.posts.length, 1);
  });
});

test('the Node path refuses a stop across a handoff the same way and lets someone who may use the Agent stop the run', async () => {
  await stopNodeTurnRelay();
  await withHarness(async (harness) => {
    // Admit the run and the handoff through the Cloudflare lane, then steer
    // through Node's store, whose transaction has no savepoints.
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true, value: { userAgent: 'Cloudflare-Workers' },
    });
    const rootTs = '1800001000.000100';
    const root = await startGroupRun(harness, rootTs);
    await harness.deliver({
      channel: GROUP_DM, channelType: 'mpim', ts: '1800001010.000100', threadTs: rootTs, user: 'U2',
      text: '<@UBOT> hi',
    });
    Reflect.deleteProperty(globalThis, 'navigator');

    await narrowOps(harness);
    await harness.deliver({
      channel: GROUP_DM, channelType: 'mpim', ts: '1800001020.000100', threadTs: rootTs, user: 'U2',
      text: '<@UBOT> stop',
    });
    assert.equal(await stopOfRow(harness, root), undefined);
    assert.deepEqual(harness.posts.map(({ input }) => input.text), [INELIGIBLE_STOP]);

    // Back in its public Channel, everyone may use @ops again.
    await harness.stores.config.putAgentChannelGrant({
      workspaceId: 'T1', channelId: 'C1', agentId: 'agent_ops', status: 'active',
      createdByMembershipId: harness.ownerMembershipId, channelLabel: 'ops', channelIsPrivate: false,
    }, 0, 'system');
    await harness.deliver({
      channel: GROUP_DM, channelType: 'mpim', ts: '1800001030.000100', threadTs: rootTs, text: '<@UBOT> stop',
    });
    const stop = await stopOfRow(harness, root);
    assert.equal(stop?.role === 'stopped' && stop.stopperUserId, 'U1');
    assert.equal(harness.jobs.length, 2);
  }, { target: 'node' });
});

test('in a Channel, a plain "stop" after a handoff to Chickpea stops the Agent\'s run only for someone who may still use it (R3, KTD1)', async () => {
  await withHarness(async (harness) => {
    await startRun(harness);
    await harness.deliver({ ts: '1800000010.000100', threadTs: ROOT_TS, user: 'U2', text: '<@UBOT> hi' });
    assert.equal(harness.jobs.at(-1)?.assignment.agentId, 'agent_chickpea');
    const handoff = 'msg:C1:1800000010.000100';

    // The Agent lost its place in the Channel mid-run: nobody may talk to it there.
    await harness.stores.config.deleteAgentChannelGrant('T1', 'C1', 'agent_ops', 'system');
    await harness.deliver({ ts: '1800000020.000100', threadTs: ROOT_TS, user: 'U2', text: 'stop' });
    assert.equal(await stopRecordOf(harness), undefined, 'the run continues');
    assert.equal(await stopOfRow(harness, handoff), undefined);
    assert.deepEqual(harness.posts, [{
      operation: 'chat.postEphemeral',
      input: { channel: 'C1', user: 'U2', thread_ts: ROOT_TS, text: INELIGIBLE_STOP },
    }]);

    // With its grant back, a Channel member may use it again, and stops it.
    await harness.stores.config.putAgentChannelGrant({
      workspaceId: 'T1', channelId: 'C1', agentId: 'agent_ops', status: 'active',
      createdByMembershipId: harness.ownerMembershipId, channelLabel: 'ops', channelIsPrivate: false,
    }, 0, 'system');
    await harness.deliver({ ts: '1800000030.000100', threadTs: ROOT_TS, user: 'U2', text: 'stop' });
    const stop = await stopRecordOf(harness);
    assert.equal(stop?.role === 'stopped' && stop.stopperUserId, 'U2');
    assert.equal((await stopOfRow(harness, handoff))?.role, 'held');
    assert.equal(harness.jobs.length, 2, 'neither stop is queued');
    assert.equal(harness.posts.length, 1);
  });
});

/**
 * Runs that end while a sender is checked against them: before the `n`-th
 * stop or check-in decided through the state store, the rows listed for `n`
 * are delivered. The canonical lane decides its first inside its admission,
 * so there the first call is the decision again, bound to the running Agent.
 * Returns how many were decided.
 */
function deliverBeforeSteering(
  harness: Harness,
  rows: Record<number, readonly string[]>,
): () => number {
  const state = harness.stores.slackState;
  const steer = state.steerTurn!.bind(state);
  let decided = 0;
  state.steerTurn = async (request, enqueue) => {
    if (request.kind !== 'message') {
      decided += 1;
      for (const id of rows[decided] ?? []) await state.markTurnDelivered!(id);
    }
    return await steer(request, enqueue);
  };
  return () => decided;
}

/** The `steering.admission` outcomes logged while `run` runs. */
async function steeringOutcomes(run: () => Promise<void>): Promise<unknown[]> {
  const outcomes: unknown[] = [];
  const previous = console.info;
  console.info = (...args: unknown[]) => {
    if (args[0] === '[chickpea] steering.admission') outcomes.push((args[1] as { outcome?: unknown }).outcome);
  };
  try {
    await run();
  } finally {
    console.info = previous;
  }
  return outcomes;
}

/**
 * Chickpea's run in a Channel thread, which U2 then hands to the Agent: its
 * turns take the canonical lane (Chickpea has no model here, so its own turn
 * took the legacy one). Returns the handoff row's id.
 */
async function startChickpeaRunHandedToAgent(harness: Harness): Promise<string> {
  await harness.deliver({ ts: ROOT_TS, text: '<@UBOT> Draft the plan.' });
  await harness.deliver({ ts: '1800000010.000100', threadTs: ROOT_TS, user: 'U2', text: `${OPS} take over` });
  assert.deepEqual(harness.jobs.map((job) => job.assignment.agentId), ['agent_chickpea', 'agent_ops']);
  assert.ok(harness.jobs[1]?.runId, 'the Agent\'s turns take the canonical lane');
  return 'msg:C1:1800000010.000100';
}

for (const [command, word] of [['stop', 'stop'], ['check-in', 'status']] as const) {
  test(`a ${command} that reaches another Agent's run, which ends while its sender is checked against it, is an ordinary message to the routed Agent`, async () => {
    await withHarness(async (harness) => {
      const handoff = await startChickpeaRunHandedToAgent(harness);
      // Chickpea's run, and the handoff turn behind it, finish during U2's check.
      const decided = deliverBeforeSteering(harness, { 1: [ROOT_ID, handoff] });
      const outcomes = await steeringOutcomes(() => harness.deliver({
        ts: '1800000020.000100', threadTs: ROOT_TS, user: 'U2', text: word,
      }));

      assert.equal(decided(), 1, 'decided again once, bound to the Agent whose run it was');
      assert.deepEqual(outcomes, ['ended']);
      assert.equal(harness.jobs.length, 3, 'an ordinary turn, as with nothing running');
      assert.equal(harness.jobs[2]?.turn.text, word);
      assert.equal(harness.jobs[2]?.assignment.agentId, 'agent_ops');
      assert.ok(harness.jobs[2]?.runId, 'admitted through the canonical lane');
      const pending = await harness.pending();
      assert.deepEqual(pending.map(({ id }) => id), ['msg:C1:1800000020.000100']);
      assert.equal(pending[0]?.stop, undefined);
      assert.deepEqual(harness.posts, []);
      assert.deepEqual(harness.reactions, []);

      // Its claims are the admitted turn's: a Slack retry is a duplicate.
      await harness.deliver({ ts: '1800000020.000100', threadTs: ROOT_TS, user: 'U2', text: word });
      assert.equal(harness.jobs.length, 3);
      assert.equal(decided(), 1);
    });
  });
}

test('in the legacy lane, a stop whose run ends while its sender is checked against it is queued as an ordinary turn', async () => {
  await withHarness(async (harness) => {
    await startRun(harness);
    await harness.deliver({
      ts: '1800000010.000100', threadTs: ROOT_TS, user: 'U2', text: '<!subteam^SPLAIN|@plain> take over',
    });
    assert.equal(harness.jobs.at(-1)?.assignment.agentId, 'agent_plain');
    assert.equal(harness.jobs.at(-1)?.runId, undefined, 'admitted through the legacy lane');
    const handoff = 'msg:C1:1800000010.000100';
    // The lane's first decision is the state store's; the run ends before the second.
    const decided = deliverBeforeSteering(harness, { 2: [ROOT_ID, handoff] });
    const outcomes = await steeringOutcomes(() => harness.deliver({
      ts: '1800000020.000100', threadTs: ROOT_TS, user: 'U2', text: 'stop',
    }));

    assert.equal(decided(), 2);
    assert.deepEqual(outcomes, ['ended']);
    assert.equal(harness.jobs.length, 3);
    assert.equal(harness.jobs[2]?.turn.text, 'stop');
    assert.equal(harness.jobs[2]?.assignment.agentId, 'agent_plain');
    assert.deepEqual((await harness.pending()).map(({ id }) => id), ['msg:C1:1800000020.000100']);
    assert.deepEqual(harness.posts, []);

    await harness.deliver({ ts: '1800000020.000100', threadTs: ROOT_TS, user: 'U2', text: 'stop' });
    assert.equal(harness.jobs.length, 3, 'a Slack retry is a duplicate');
    assert.equal(decided(), 2);
  });
});

test('a stop whose thread\'s run moves on to a third Agent while it is decided is refused, never applied unchecked', async () => {
  await withHarness(async (harness) => {
    const handoff = await startChickpeaRunHandedToAgent(harness);
    // The thread goes back to Chickpea, and to the Agent again.
    await harness.deliver({ ts: '1800000011.000100', threadTs: ROOT_TS, user: 'U2', text: '<@UBOT> back' });
    await harness.deliver({ ts: '1800000012.000100', threadTs: ROOT_TS, user: 'U2', text: `${OPS} again` });
    assert.deepEqual(
      harness.jobs.map((job) => job.assignment.agentId),
      ['agent_chickpea', 'agent_ops', 'agent_chickpea', 'agent_ops'],
    );
    // Each time the stop is decided again, the run it was bound to is over
    // and the next row is another Agent's.
    const decided = deliverBeforeSteering(harness, { 1: [ROOT_ID], 2: [handoff] });
    const outcomes = await steeringOutcomes(() => harness.deliver({
      ts: '1800000020.000100', threadTs: ROOT_TS, user: 'U2', text: 'stop',
    }));

    assert.equal(decided(), 2, 'decided again twice at most');
    assert.deepEqual(outcomes, ['unsettled', 'stop_refused']);
    assert.equal(await stopOfRow(harness, 'msg:C1:1800000011.000100'), undefined, 'the third run is not stopped');
    assert.equal(await stopOfRow(harness, 'msg:C1:1800000012.000100'), undefined);
    assert.equal(harness.jobs.length, 4, 'the stop is never queued');
    assert.deepEqual(harness.posts, [{
      operation: 'chat.postEphemeral',
      input: { channel: 'C1', user: 'U2', thread_ts: ROOT_TS, text: INELIGIBLE_STOP },
    }]);

    // A Slack retry of the same stop is a duplicate.
    await harness.deliver({ ts: '1800000020.000100', threadTs: ROOT_TS, user: 'U2', text: 'stop' });
    assert.equal(harness.posts.length, 1);
    assert.equal(decided(), 2);
  });
});

test('a failure while the sender is checked against another Agent\'s run gives the claims back for a retry, with no fallback admission', async () => {
  await withHarness(async (harness) => {
    await startChickpeaRunHandedToAgent(harness);
    const config = harness.stores.config;
    const getAgent = config.getAgent.bind(config);
    let unavailable = true;
    config.getAgent = async (id) => {
      if (unavailable && id === 'agent_chickpea') {
        unavailable = false;
        throw Object.assign(new Error('config store unavailable'), { retryable: true });
      }
      return await getAgent(id);
    };
    const decided = deliverBeforeSteering(harness, {});
    const errors: unknown[][] = [];
    const previousError = console.error;
    console.error = (...args: unknown[]) => { errors.push(args); };
    try {
      await assert.rejects(
        harness.deliver({ ts: '1800000020.000100', threadTs: ROOT_TS, user: 'U2', text: 'stop' }),
        /config store unavailable/,
        'the failure reaches the gateway, which retries the delivery',
      );
    } finally {
      console.error = previousError;
    }
    assert.equal(unavailable, false, 'the check against the running Agent failed');
    assert.deepEqual(
      errors.filter(([line]) => String(line).includes('shadow Work admission failed')),
      [],
      'no fallback admission',
    );
    assert.equal(decided(), 0, 'nothing decided it again in the other lane');
    assert.equal(await stopRecordOf(harness), undefined);
    assert.equal(harness.jobs.length, 2);

    // The retry finds the message unclaimed and decides it again.
    await harness.deliver({ ts: '1800000020.000100', threadTs: ROOT_TS, user: 'U2', text: 'stop' });
    const stop = await stopRecordOf(harness);
    assert.equal(stop?.role === 'stopped' && stop.stopperUserId, 'U2');
    assert.equal(harness.jobs.length, 2);
  });
});

test('a stop whose run ended, and whose admission as an ordinary turn then fails, goes on through the fallback without being decided again', async () => {
  await withHarness(async (harness) => {
    const handoff = await startChickpeaRunHandedToAgent(harness);
    const decided = deliverBeforeSteering(harness, { 1: [ROOT_ID, handoff] });
    const state = harness.stores.slackState;
    const admitCanonical = state.admitCanonical.bind(state);
    let admissions = 0;
    state.admitCanonical = async (input) => {
      admissions += 1;
      if (admissions === 2) throw new Error('canonical admission unavailable');
      return await admitCanonical(input);
    };
    const errors: unknown[][] = [];
    const previousError = console.error;
    console.error = (...args: unknown[]) => { errors.push(args); };
    let outcomes: unknown[];
    try {
      outcomes = await steeringOutcomes(() => harness.deliver({
        ts: '1800000020.000100', threadTs: ROOT_TS, user: 'U2', text: 'stop',
      }));
    } finally {
      console.error = previousError;
    }

    assert.equal(admissions, 2, 'admitted again without steering, which failed');
    assert.equal(errors.filter(([line]) => String(line).includes('shadow Work admission failed')).length, 1);
    assert.equal(decided(), 1, 'the fallback never decides the stop again');
    assert.deepEqual(outcomes, ['ended']);
    assert.equal(harness.jobs.length, 3, 'an ordinary turn, as with nothing running');
    assert.equal(harness.jobs[2]?.turn.text, 'stop');
    assert.equal(harness.jobs[2]?.runId, undefined, 'queued by the fallback');
    const pending = await harness.pending();
    assert.deepEqual(pending.map(({ id }) => id), ['msg:C1:1800000020.000100']);
    assert.equal(pending[0]?.stop, undefined);
    assert.deepEqual(harness.posts, []);

    // The fallback holds its claims: a Slack retry is a duplicate.
    await harness.deliver({ ts: '1800000020.000100', threadTs: ROOT_TS, user: 'U2', text: 'stop' });
    assert.equal(harness.jobs.length, 3);
    assert.equal(decided(), 1);
  });
});

test('a check-in whose thread\'s run moves on to a third Agent while it is decided is left unanswered', async () => {
  await withHarness(async (harness) => {
    const handoff = await startChickpeaRunHandedToAgent(harness);
    await harness.deliver({ ts: '1800000011.000100', threadTs: ROOT_TS, user: 'U2', text: '<@UBOT> back' });
    await harness.deliver({ ts: '1800000012.000100', threadTs: ROOT_TS, user: 'U2', text: `${OPS} again` });
    const decided = deliverBeforeSteering(harness, { 1: [ROOT_ID], 2: [handoff] });
    const outcomes = await steeringOutcomes(() => harness.deliver({
      ts: '1800000020.000100', threadTs: ROOT_TS, user: 'U2', text: 'status',
    }));

    assert.equal(decided(), 2, 'decided again twice at most');
    assert.deepEqual(outcomes, ['unsettled', 'check_in_refused']);
    assert.equal(harness.jobs.length, 4, 'the check-in is never queued');
    assert.deepEqual(harness.posts, []);
  });
});

test('a stop addressed to the running Agent, or to Chickpea in its own thread, still stops the run', async () => {
  await withHarness(async (harness) => {
    const opsRoot = '1800000400.000100';
    const root = await startGroupRun(harness, opsRoot);
    await harness.deliver({
      channel: GROUP_DM, channelType: 'mpim', ts: '1800000410.000100', threadTs: opsRoot, user: 'U2',
      text: `<@UBOT> ${OPS} stop`,
    });
    const opsStop = await stopOfRow(harness, root);
    assert.equal(opsStop?.role === 'stopped' && opsStop.stopperUserId, 'U2', 'anyone there may stop it');

    const chickpeaRoot = '1800000500.000100';
    await harness.deliver({
      channel: GROUP_DM, channelType: 'mpim', ts: chickpeaRoot, text: '<@UBOT> Draft the plan.',
    });
    assert.equal(harness.jobs.at(-1)?.assignment.agentId, 'agent_chickpea');
    await harness.deliver({
      channel: GROUP_DM, channelType: 'mpim', ts: '1800000510.000100', threadTs: chickpeaRoot, user: 'U2',
      text: '<@UBOT> stop',
    });
    const chickpeaStop = await stopOfRow(harness, `msg:${GROUP_DM}:${chickpeaRoot}`);
    assert.equal(chickpeaStop?.role === 'stopped' && chickpeaStop.stopperUserId, 'U2');
    assert.equal(harness.jobs.length, 2, 'neither stop is queued');
  });
});

test('a top-level DM stop stops the sender\'s one running DM thread', async () => {
  await withHarness(async (harness) => {
    await harness.deliver({ channel: 'D1', ts: '1800000100.000100', text: `${OPS} Summarize the report.` });
    assert.equal(harness.jobs.length, 1);
    await harness.deliver({ channel: 'D1', ts: '1800000110.000100', text: 'stop' });

    assert.equal(harness.jobs.length, 1, 'never queued as a turn');
    const pending = await harness.pending();
    assert.deepEqual(pending.map(({ id }) => id), ['msg:D1:1800000100.000100']);
    assert.equal(pending[0]?.stop?.role, 'stopped');
    assert.equal(pending[0]?.stop?.role === 'stopped' && pending[0].stop.cutoffTs, '1800000110.000100');
    assert.deepEqual(harness.posts, []);
  });
});

test('a top-level DM stop with two running threads, or none, gets a hint in a reply', async () => {
  await withHarness(async (harness) => {
    await harness.deliver({ channel: 'D1', ts: '1800000100.000100', text: `${OPS} Summarize the report.` });
    await harness.deliver({ channel: 'D1', ts: '1800000200.000100', text: `${OPS} Draft the plan.` });
    assert.equal(harness.jobs.length, 2);
    await harness.deliver({ channel: 'D1', ts: '1800000210.000100', text: 'stop' });

    assert.equal(harness.jobs.length, 2);
    assert.ok((await harness.pending()).every((job) => job.stop === undefined));
    assert.deepEqual(harness.posts, [{
      operation: 'chat.postMessage',
      input: {
        channel: 'D1', thread_ts: '1800000210.000100',
        text: 'More than one of your conversations here is running. Reply "stop" or "status" in the thread you mean.',
      },
    }]);

    for (const job of await harness.pending()) await harness.stores.slackState.markTurnDelivered!(job.id);
    await harness.deliver({ channel: 'D1', ts: '1800000220.000100', text: 'status' });
    assert.equal(harness.jobs.length, 2);
    assert.equal(harness.posts[1]?.input.text, 'Nothing is running for you here right now.');
    assert.equal(harness.posts[1]?.input.thread_ts, '1800000220.000100');
  });
});

test('"status" in a DM thread is answered with a threaded reply', async () => {
  await withHarness(async (harness) => {
    await harness.deliver({ channel: 'D1', ts: '1800000100.000100', text: `${OPS} Summarize the report.` });
    const now = Date.now();
    defaultSlackStatusRegistry.saveRunFacts('msg:D1:1800000100.000100', {
      startedAt: now - 90 * 60_000, step: 'Reading the report…', progressAt: now - 60_000, milestones: 0,
    });
    await harness.deliver({
      channel: 'D1', ts: '1800000110.000100', threadTs: '1800000100.000100', text: 'any update?',
    });

    assert.equal(harness.jobs.length, 1);
    assert.equal(harness.posts.length, 1);
    assert.equal(harness.posts[0]?.operation, 'chat.postMessage');
    assert.equal(harness.posts[0]?.input.thread_ts, '1800000100.000100');
    assert.equal(harness.posts[0]?.input.text, [
      'Still working on this.',
      '• Current step: Reading the report…',
      '• Last progress under 5 minutes ago',
      '• Running for 1 hour 30 minutes',
    ].join('\n'));
  });
});

test('the Node path stops, checks in and adds the mid-run 👀 the same way', async () => {
  // Admission wakes Node's relay (after an ordinary message, and after a new
  // stop); the relay's side is tests/node-turn-relay-stop.test.ts. Keep this
  // process's relay stopped so no wake runs a turn under these assertions.
  await stopNodeTurnRelay();
  await withHarness(async (harness) => {
    // Admit the run through the Cloudflare lane, then steer it through Node's.
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true, value: { userAgent: 'Cloudflare-Workers' },
    });
    await startRun(harness);
    Reflect.deleteProperty(globalThis, 'navigator');

    const now = Date.now();
    defaultSlackStatusRegistry.saveRunFacts(ROOT_ID, {
      startedAt: now - 40 * 60_000, step: 'Searching the logs…', progressAt: now - 31 * 60_000, milestones: 0,
    });
    await harness.deliver({ ts: '1800000010.000100', threadTs: ROOT_TS, text: 'how’s it going?' });
    assert.match(String(harness.posts[0]?.input.text), /No new progress for 30\+ minutes/);

    await harness.deliver({ ts: '1800000015.000100', threadTs: ROOT_TS, text: 'Also check the nightly job.' });
    assert.deepEqual(harness.reactions, ['1800000015.000100:eyes'], 'a mid-run message gets 👀 (R12)');

    await harness.deliver({ ts: '1800000020.000100', threadTs: ROOT_TS, text: 'halt' });
    const pending = await harness.pending();
    assert.deepEqual(pending.map(({ id }) => id), [ROOT_ID, 'msg:C1:1800000015.000100']);
    assert.equal((await stopRecordOf(harness))?.role, 'stopped');
    assert.equal(pending[1]?.stop?.role, 'held', 'the unread message waits for the stopped ending');
  }, { target: 'node' });
});

test('the legacy lane (no canonical admission) decides a stop and a check-in after its claims', async () => {
  await withHarness(async (harness) => {
    await harness.deliver({ ts: ROOT_TS, text: '<!subteam^SPLAIN|@plain> Investigate the flaky build.' });
    assert.equal(harness.jobs.length, 1);
    assert.equal(harness.jobs[0]?.runId, undefined, 'admitted through the legacy lane');

    await harness.deliver({ ts: '1800000010.000100', threadTs: ROOT_TS, user: 'U2', text: 'status?' });
    assert.equal(harness.posts.length, 1);
    assert.equal(harness.posts[0]?.operation, 'chat.postEphemeral');

    await harness.deliver({ ts: '1800000020.000100', threadTs: ROOT_TS, user: 'U2', text: 'Abort!' });
    assert.equal(harness.jobs.length, 1);
    assert.deepEqual((await harness.pending()).map(({ id }) => id), [ROOT_ID]);
    const stop = await stopRecordOf(harness);
    assert.equal(stop?.role === 'stopped' && stop.cutoffTs, '1800000020.000100');
  });
});

test('a steered canonical admission holds its claims and writes no Run, TurnJob or presentation', () => {
  const db = openStateDb(':memory:');
  try {
    const slack = new SlackStateLogic(db, () => 1_800_000_000_000);
    const stop = { created: true, headId: 'turn_head' };
    const calls: string[] = [];
    const input = {
      evtKey: 'evt:stop',
      msgKey: 'msg:stop',
      threadKey: 'T1:C1:1800000000.000100',
      admission: {},
      turnJob: { id: 'msg:stop', assignment: { agentId: 'agent_steering' } },
      steering: {
        kind: 'stop' as const, threadKey: 'T1:C1:1800000000.000100', source: 'typed' as const,
        stopperUserId: 'U2', cutoffTs: '1800000010.000100',
      },
      presentation: {},
    };
    const work = {
      admitShadowRunInTransaction() { calls.push('work'); return { run: {} }; },
    };
    const turnJobs = {
      steerInTransaction(request: unknown, enqueue?: unknown) {
        calls.push('steer');
        assert.equal(slack.claim('evt:stop'), false, 'decided after the event claim');
        assert.equal(slack.claim('msg:stop'), false, 'decided after the message claim');
        assert.deepEqual(request, input.steering);
        assert.equal(enqueue, undefined, 'the canonical TurnJob is enqueued only on `enqueue`');
        return { outcome: 'stopped', stop };
      },
      enqueueInTransaction() { calls.push('enqueue'); return true; },
    };
    const presentations = { createInTransaction() { calls.push('presentation'); } };

    assert.deepEqual(
      slack.admitCanonical(input as never, work as never, turnJobs as never, presentations as never),
      { claimed: true, steered: { outcome: 'stopped', stop } },
    );
    assert.deepEqual(calls, ['steer']);
    assert.equal(slack.claim('evt:stop'), false, 'a Slack retry is a duplicate');
    assert.equal(slack.claim('msg:stop'), false);
    assert.equal(slack.has('T1:C1:1800000000.000100'), false);

    // A thread with nothing to steer admits the message in the same transaction.
    calls.length = 0;
    turnJobs.steerInTransaction = () => {
      calls.push('steer');
      return { outcome: 'enqueue', undelivered: false } as never;
    };
    const admitted = slack.admitCanonical(
      { ...input, evtKey: 'evt:plain', msgKey: 'msg:plain', turnJob: { ...input.turnJob, id: 'msg:plain', runId: 'run_plain' } } as never,
      {
        admitShadowRunInTransaction() {
          calls.push('work');
          return {
            run: { id: 'run_plain', executionAuthority: 'legacy', fencingToken: 0 },
            binding: { id: 'binding_plain', generation: 1 },
          };
        },
      } as never,
      turnJobs as never,
      presentations as never,
    );
    assert.equal(admitted.claimed, true);
    assert.equal('steered' in admitted, false);
    assert.deepEqual(calls, ['steer', 'work', 'enqueue', 'presentation']);
  } finally {
    db.close();
  }
});

test('the running DM thread lookup keys only the sender\'s undelivered runs in that DM', async () => {
  const state = new SqliteSlackStateStore(':memory:');
  try {
    const job = (channelId: string, threadTs: string, messageTs: string, userId: string) => ({
      id: `msg:${channelId}:${messageTs}`,
      evtKey: `evt:${messageTs}`,
      msgKey: `msg:${channelId}:${messageTs}`,
      turn: {
        workspaceId: 'T1', channelId, userId, text: 'Work on it.', eventId: `Ev${messageTs}`,
        messageTs, threadTs, sessionThreadTs: 'dm', source: 'dm_message', channelType: 'im',
        contextMode: 'thread',
      },
      assignment: { runtimeContract: 'chickpea-v1', agentId: 'agent_ops', agent: { id: 'agent_ops' } },
    }) as unknown as TurnJob;
    await state.enqueueTurn!(job('D1', '1800000100.000100', '1800000100.000100', 'U1'));
    await state.enqueueTurn!(job('D1', '1800000100.000100', '1800000105.000100', 'U1'));
    await state.enqueueTurn!(job('D10', '1800000150.000100', '1800000150.000100', 'U1'));
    await state.enqueueTurn!(job('D1', '1800000160.000100', '1800000160.000100', 'U9'));
    const query = { workspaceId: 'T1', channelId: 'D1', requesterUserId: 'U1' };
    assert.deepEqual(await state.runningDirectThreads!(query), ['T1:D1:1800000100.000100']);

    await state.enqueueTurn!(job('D1', '1800000200.000100', '1800000200.000100', 'U1'));
    assert.deepEqual(await state.runningDirectThreads!(query), [
      'T1:D1:1800000100.000100', 'T1:D1:1800000200.000100',
    ]);

    await state.markTurnDelivered!('msg:D1:1800000100.000100');
    await state.markTurnDelivered!('msg:D1:1800000105.000100');
    assert.deepEqual(await state.runningDirectThreads!(query), ['T1:D1:1800000200.000100']);
    assert.deepEqual(
      await state.runningDirectThreads!({ ...query, requesterUserId: 'U2' }),
      [],
    );
  } finally {
    state.close();
  }
});

// ── edits (a person's edit of a message whose turn is queued or running) ──

const EDITED_TS = '1800000005.000000';
const EDIT_ID = `edit:C1:${ROOT_TS}:${EDITED_TS}`;
const ROOT_TEXT = `${OPS} Investigate the flaky build.`;
const EDITED_TEXT = `${OPS} Investigate the flaky deploy.`;

async function publicRootText(harness: Harness) {
  const rows = await harness.stores.config.listSlackPublicContext('T1', 'C1', ROOT_TS);
  const root = rows.find((row) => row.messageTs === ROOT_TS);
  return root && { text: root.text, contentVersionTs: root.contentVersionTs };
}

test('an edit of the running message is queued as a row of its own and handed to the relay; the public record takes the new text', async () => {
  await withHarness(async (harness) => {
    await startRun(harness);
    assert.equal(await harness.edit({ ts: ROOT_TS, previousText: ROOT_TEXT, text: EDITED_TEXT, editedTs: EDITED_TS }), 'accepted');

    assert.deepEqual(harness.jobs.map(({ id }) => id), [ROOT_ID, EDIT_ID], 'the edit is armed like a new turn');
    const edit = (await harness.pending()).find(({ id }) => id === EDIT_ID);
    assert.equal(edit?.turn.text, EDITED_TEXT);
    assert.deepEqual(edit?.turn.edit, { editedTs: EDITED_TS, previousText: ROOT_TEXT });
    assert.equal(edit?.assignment.agentId, 'agent_ops');
    assert.ok(edit?.runId && edit.runId !== harness.jobs[0]?.runId, 'a Run of its own');
    assert.deepEqual(harness.reactions, [], 'an edit gets no reaction of its own');
    assert.deepEqual(harness.posts, []);
    assert.deepEqual(await publicRootText(harness), { text: EDITED_TEXT, contentVersionTs: EDITED_TS });

    // Slack redelivers the same edit: still one row.
    await harness.edit({ ts: ROOT_TS, previousText: ROOT_TEXT, text: EDITED_TEXT, editedTs: EDITED_TS });
    assert.deepEqual((await harness.pending()).map(({ id }) => id), [ROOT_ID, EDIT_ID]);
  });
});

test('an edit that steers nothing queues nothing, and the public record still takes a real edit', async () => {
  await withHarness(async (harness) => {
    await startRun(harness);
    const quiet = [
      { ts: ROOT_TS, previousText: ROOT_TEXT, text: ROOT_TEXT, eventId: 'EvPreview' },
      { ts: ROOT_TS, previousText: ROOT_TEXT, text: EDITED_TEXT, eventId: 'EvNoEditedMark' },
      { ts: ROOT_TS, previousText: ROOT_TEXT, text: EDITED_TEXT, editedTs: EDITED_TS, app: { bot_id: 'BBOT' } },
      { ts: ROOT_TS, previousText: ROOT_TEXT, text: EDITED_TEXT, editedTs: EDITED_TS, app: { bot_profile: { app_id: 'A1' } } },
      { ts: '1800000002.000100', threadTs: ROOT_TS, user: 'U2', previousText: 'lunch?', text: 'lunch at 1?', editedTs: EDITED_TS },
    ];
    for (const change of quiet) assert.equal(await harness.edit(change), 'accepted');
    assert.deepEqual(harness.jobs.map(({ id }) => id), [ROOT_ID]);
    assert.deepEqual((await harness.pending()).map(({ id }) => id), [ROOT_ID]);

    await harness.stores.slackState.markTurnDelivered!(ROOT_ID);
    await harness.edit({ ts: ROOT_TS, previousText: ROOT_TEXT, text: EDITED_TEXT, editedTs: EDITED_TS });
    assert.deepEqual(harness.jobs.map(({ id }) => id), [ROOT_ID], 'its answer is done: nothing to steer');
    assert.deepEqual(await harness.pending(), []);
    assert.deepEqual(await publicRootText(harness), { text: EDITED_TEXT, contentVersionTs: EDITED_TS });
  });
});

test('an edit the store fails to admit fails its delivery, and the inbox retry queues it once', async () => {
  await withHarness(async (harness) => {
    await startRun(harness);
    const admit = harness.stores.slackState.admitEdit!.bind(harness.stores.slackState);
    let fail = true;
    harness.stores.slackState.admitEdit = async (edit) => {
      if (fail) {
        fail = false;
        throw new Error('state store unavailable');
      }
      return admit(edit);
    };
    const change = { ts: ROOT_TS, previousText: ROOT_TEXT, text: EDITED_TEXT, editedTs: EDITED_TS };
    await assert.rejects(harness.edit(change), (error: unknown) =>
      error instanceof Error && error.name === 'SlackDurableEnqueueError');
    assert.deepEqual((await harness.pending()).map(({ id }) => id), [ROOT_ID]);
    assert.equal(await harness.edit(change), 'accepted');
    assert.equal(await harness.edit(change), 'accepted');
    assert.deepEqual((await harness.pending()).map(({ id }) => id), [ROOT_ID, EDIT_ID]);
  });
});

test('the Node path admits an edit the same way', async () => {
  await stopNodeTurnRelay();
  await withHarness(async (harness) => {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true, value: { userAgent: 'Cloudflare-Workers' },
    });
    await startRun(harness);
    Reflect.deleteProperty(globalThis, 'navigator');
    assert.equal(await harness.edit({ ts: ROOT_TS, previousText: ROOT_TEXT, text: EDITED_TEXT, editedTs: EDITED_TS }), 'accepted');
    assert.deepEqual(harness.jobs.map(({ id }) => id), [ROOT_ID], 'Node wakes its own relay instead');
    assert.deepEqual((await harness.pending()).map(({ id }) => id), [ROOT_ID, EDIT_ID]);
    assert.equal(await harness.edit({
      ts: ROOT_TS, previousText: ROOT_TEXT, text: `${OPS} Investigate it again.`, editedTs: '1800000006.000000', app: { bot_id: 'BBOT' },
    }), 'accepted');
    assert.deepEqual((await harness.pending()).map(({ id }) => id), [ROOT_ID, EDIT_ID],
      'Node\'s gateway does not filter Chickpea\'s own updates; the parse does');
  }, { target: 'node' });
});

test('each edit delivery logs one content-free edit_admission outcome', async (t) => {
  const records: Array<Record<string, unknown>> = [];
  const info = console.info;
  t.mock.method(console, 'info', (record: unknown, ...rest: unknown[]) => {
    if (record && typeof record === 'object' && (record as Record<string, unknown>).op === 'edit_admission') {
      records.push(record as Record<string, unknown>);
    } else {
      info(record, ...rest);
    }
  });
  await withHarness(async (harness) => {
    await startRun(harness);
    const canary = `${OPS} CANARY_EDIT_TEXT_7f3a`;
    const change = { ts: ROOT_TS, previousText: ROOT_TEXT, text: canary, editedTs: EDITED_TS };
    await harness.edit(change);
    await harness.edit(change);
    await harness.edit({ ts: ROOT_TS, previousText: canary, text: canary, eventId: 'EvPreviewOnly' });
    await harness.edit({
      ts: '1800000002.000100', threadTs: ROOT_TS, user: 'U2', previousText: 'lunch?', text: 'lunch at 1?', editedTs: EDITED_TS,
    });
  });
  assert.deepEqual(records, [
    { component: 'runtime', event: 'turn_fold', op: 'edit_admission', outcome: 'admitted' },
    { component: 'runtime', event: 'turn_fold', op: 'edit_admission', outcome: 'already_admitted' },
    { component: 'runtime', event: 'turn_fold', op: 'edit_admission', outcome: 'no_live_turn' },
  ], 'a link preview is no edit and logs nothing');
  assert.doesNotMatch(JSON.stringify(records), /CANARY|lunch|C1|U1|U2|180000/, 'no text, ids or times');
});
