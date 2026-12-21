import { activityStatus } from '../src/activity/status.ts';
import * as activity from '../src/slack/admission-activity.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

import ts from 'typescript';

import { wakeSlackAgentObject } from '../src/agents/turn-input.ts';
import { installationOwnershipOf } from '../src/config/installation-scope.ts';
import type { ConfigStoreLogic } from '../src/config/store.ts';
import { admissionAgentInstance } from '../src/slack/admission-agent-wake.ts';
import { CHICKPEA_SLACK_AGENT_BINDING } from '../src/slack/bounded-agent-observation.ts';
import {
  carriedGatewayIdentity,
  effectiveTurnSlackInstallationId,
  turnJobRunSpeaker,
} from '../src/slack/installation-execution.ts';
import { localSlackPresentationStatePort } from '../src/slack/presentation-state-port.ts';
import {
  SlackRunPresentationStoreLogic,
  type SlackRunPresentation,
  type SlackRunPresentationV3,
} from '../src/slack/run-presentations.ts';
import { slackAgentThreadKey } from '../src/slack/thread-key.ts';
import type { ThreadRunnerJob } from '../src/slack/thread-runner-jobs.ts';
import { threadRunnerStub, type ThreadRunnerJobPayload } from '../src/slack/thread-runner-rpc.ts';
import { isWebConversationId } from '../src/slack/web-conversation-id.ts';
import { runnerBeginView, logWebTurnNotRunnable, webTurnSupport, WEB_CONVERSATION_SUPPORT_WAIT_MS } from '../src/slack/web-conversation-support.ts';
import * as planReads from '../src/slack/turn-plan-reads.ts';
import { slackTurnExecutor } from '../src/slack/turn-executor-flag.ts';
import type { TurnJob } from '../src/slack/turn-job-types.ts';
import { turnStopThreadKey, TurnJobStoreLogic, type PendingTurnJob } from '../src/slack/turn-jobs.ts';
import type { SlackEvent } from '../src/slack/types.ts';
import { openStateDb } from '../src/state/node-state-db.ts';
import { ResidencyHold, storeResidencyHoldMs } from '../src/state/residency-hold.ts';
import { AGENT_MENTION, message, withLane, delivery, type Lane } from './helpers/gateway-admission-lane.ts';

// The production hand-off methods of TagStateStore, not copies.
const cloudflare = ts.createSourceFile(
  'cloudflare.ts',
  readFileSync(new URL('../src/cloudflare.ts', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest,
  true,
);
const stateClass = cloudflare.statements.find((node): node is ts.ClassDeclaration =>
  ts.isClassDeclaration(node) && node.name?.text === 'TagStateStore');
assert.ok(stateClass);
const stateMethod = (name: string) => {
  const method = stateClass.members.find((member) =>
    ts.isMethodDeclaration(member) && member.name.getText(cloudflare) === name);
  assert.ok(method, `production method ${name} exists`);
  return method.getText(cloudflare);
};
const moduleStatement = (name: string) => {
  const statement = cloudflare.statements.find((node) =>
    (ts.isFunctionDeclaration(node) && node.name?.text === name) ||
    (ts.isVariableStatement(node) && node.declarationList.declarations.some((declaration) =>
      declaration.name.getText(cloudflare) === name)));
  assert.ok(statement, `production ${name} exists`);
  return statement.getText(cloudflare);
};
type HandoffProbeClass = new () => {
  threadRunnerTurn(op: { kind: 'begin'; id: string; openingFence?: true }): Promise<{ value: { opening?: ReadableStream<Uint8Array> } }>;
  admitSlackTurn(input: { turnJob: TurnJob }): Promise<{ ok: boolean }>;
  dispatchToRunners(stores: unknown, newTurns: boolean, readmitHandoffs?: boolean): Promise<number>;
  admitToRunner(job: PendingTurnJob, firstHandoff?: boolean): Promise<boolean>;
};

/** The hand-off methods over their production collaborators, or `collaborators` in their place. */
const handoffProbe = (collaborators: Record<string, unknown> = {}) => vm.runInNewContext(
  ts.transpileModule(
    `${['RELAY_BATCH_WINDOW_MS', 'KEEP_WARM_WINDOW_MS', 'KEEP_WARM_TICK_MS', 'localSlackPresentationState'].map(moduleStatement).join('\n')}
class HandoffProbe { ${[
      'admitSlackTurn', 'afterSlackAdmission', 'dispatchToRunners', 'admitToRunner', 'showStatusAtHandoff', 'wakeAgentAtHandoff', 'engineBackground', 'threadRunnerTurn',
      'armAlarmNoLaterThan', 'setAlarmNoLaterThan', 'admissionWakeAt', 'runnerMode', 'keepWarmTickAt', 'hold',
    ].map(stateMethod).join('\n')} }\nHandoffProbe`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } },
  ).outputText,
  {
    Date,
    Promise,
    ReadableStream,
    cloudflareWorkerVersionId: () => undefined,
    applyThreadRunnerTurnOp: () => ({ view: {} }),
    ResidencyHold,
    storeResidencyHoldMs,
    emitResidencyHold: () => undefined,
    console: { warn() {} },
    MAX_TURN_DRAIN_BATCH: 16,
    RUNNER_DISPATCH_MAX_PAGES: 4,
    slackTurnExecutor: (env: Record<string, unknown>) => slackTurnExecutor(env, {}),
    slackAgentThreadKey,
    installationOwnershipOf,
    effectiveTurnSlackInstallationId,
    turnJobRunSpeaker,
    carriedGatewayIdentity,
    webTurnSupport,
    logWebTurnNotRunnable,
    threadRunnerStub,
    admissionAgentInstance,
    wakeSlackAgentObject,
    CHICKPEA_SLACK_AGENT_BINDING,
    localSlackPresentationStatePort,
    isWebConversationId,
    require: (name: string) => name.endsWith('admission-activity.ts') ? activity : planReads,
    ...collaborators,
  },
) as HandoffProbeClass;
const HandoffProbe = handoffProbe();

/** A value made in the probe's context, as plain data. */
function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** How Slack answers the status: at once, never, with a rejection, or once `landing` settles (with a rejection when `reject`). */
type SlackAnswer = 'ok' | 'never' | 'reject' | { landing: Promise<void>; reject?: boolean };

/**
 * A state store over its own turn rows and presentations, the lane's config,
 * a Slack client answering `answer`, and runners that admit every hand-off.
 * `sent` lists Slack calls and runner hand-offs in the order they were made,
 * and Agent wakes too when `options.agentWakes` binds the Agent objects.
 */
function handoffStore(
  config: ConfigStoreLogic,
  answer: SlackAnswer = 'ok',
  onStatus?: () => void,
  options: { startAt?: number; agentWakes?: boolean; Probe?: HandoffProbeClass } = {},
) {
  const db = openStateDb(':memory:');
  let clock = options.startAt ?? 1_000;
  let clientsResolved = 0;
  const turnJobs = new TurnJobStoreLogic(db, () => clock++);
  const presentations = new SlackRunPresentationStoreLogic(db);
  const sent: string[] = [];
  const statuses: Array<Record<string, unknown>> = [];
  const handed: ThreadRunnerJob[] = [];
  const client = {
    apiCall: async (method: string, input: Record<string, unknown>) => {
      sent.push(`${method}:${String(input.status)}`);
      return { ok: true };
    },
    assistant: { threads: { setStatus: async (input: Record<string, unknown>) => {
      sent.push('assistant.threads.setStatus');
      statuses.push(input);
      onStatus?.();
      if (answer === 'never') return new Promise(() => undefined);
      if (typeof answer === 'object') await answer.landing;
      if (answer === 'reject' || (typeof answer === 'object' && answer.reject)) {
        throw Object.assign(new Error('An API error occurred: not_allowed'), {
          code: 'slack_webapi_platform_error', data: { ok: false, error: 'not_allowed' },
        });
      }
      return { ok: true };
    } } },
  };
  const stores = {
    turnJobs,
    presentations,
    config,
    objectInventory: { recordAgentInstance() {} },
    slack: {
      admitCanonical: (input: { turnJob: TurnJob }) => {
        turnJobs.enqueue(input.turnJob);
        return { claimed: true, admission: {} };
      },
    },
  };
  const env = {
    SLACK_THREAD_RUNNER: {
      getByName: () => ({
        admit: async (job: ThreadRunnerJob) => {
          sent.push('runner.admit');
          handed.push(plain(job));
          return { admitted: true };
        },
      }),
    },
    ...(options.agentWakes
      ? {
          [CHICKPEA_SLACK_AGENT_BINDING]: {
            idFromName: (name: string) => name,
            get: () => ({ chickpeaWake: async () => { sent.push('agent.wake'); } }),
          },
        }
      : {}),
  };
  const probe = Object.assign(new (options.Probe ?? HandoffProbe)(), {
    stores,
    env,
    firstHandoffs: new Set<string>(),
    pendingOpenings: new Map<string, Promise<void>>(),
    call(run: (value: typeof stores) => unknown) {
      try {
        return { ok: true, value: run(stores) };
      } catch {
        return { ok: false, error: { code: 'internal', message: 'failed' } };
      }
    },
    ctx: { waitUntil() {}, storage: { getAlarm: async () => null, setAlarm: async () => undefined } },
    createAlarmIdentityResolver: () => async () => {
      clientsResolved += 1;
      return { client };
    },
  });
  const payload = (index = 0) => handed[index]?.payload as ThreadRunnerJobPayload;
  return {
    probe, stores, turnJobs, presentations, sent, statuses, payload,
    clientsResolved: () => clientsResolved, close: () => db.close(),
  };
}

/** A turn admitted by production admission, with the presentation admission froze for it. */
async function admittedTurn(lane: Lane, event: SlackEvent): Promise<{ job: TurnJob; presentation: SlackRunPresentationV3 }> {
  lane.jobs.length = 0;
  await lane.admit(delivery(event));
  const [job] = lane.jobs;
  assert.ok(job?.runId, 'the delivery became a turn with a Run');
  const presentation = await lane.stores.slackState.getRunPresentation!(job.runId);
  assert.equal(presentation?.schemaVersion, 3);
  return { job, presentation: presentation as SlackRunPresentationV3 };
}

/** The built-in Agent answers DMs with the workspace's model. */
function withWorkspaceModel(lane: Lane): void {
  lane.config.putWorkspaceModelDefault({
    workspaceId: 'T1', modelId: 'local-stub/chickpea', provenance: 'admin_selected',
    lastChangedByMembershipId: lane.help.creatorMembershipId!,
  }, lane.config.getWorkspaceModelDefault('T1')?.revision ?? 0);
}

function pending(job: TurnJob, overrides: Partial<PendingTurnJob> = {}): PendingTurnJob {
  return { ...job, attempts: 0, progress: {}, ...overrides } as PendingTurnJob;
}

/** A presentation admitted with semantic status off: no activity to show. */
function withoutActivity(presentation: SlackRunPresentationV3): SlackRunPresentation {
  const { currentActivity: _activity, ...rest } = presentation;
  return rest as SlackRunPresentation;
}

/** The phrase the runner writes for the admitted activity (run-turn's showAdmittedStatus). */
function activityText(presentation: SlackRunPresentationV3): string {
  const activity = presentation.currentActivity!;
  return activityStatus(activity.kind, activity.action, activity.object, activity.family, activity.phase).text;
}

// Defects caught: no status before the hand-off (the writer never called, or
// called after it), a hand-off that reads the presentation before the write
// (the runner's copy then misses the status and writes it again), a write
// that shows native processing instead (which hides custom text), a status
// under another sender or avatar than the turn's owner, and a hand-off that
// carries no mark of it for turn_latency.
test("a turn that will dispatch shows its status as its Agent before its first hand-off, which carries it shown", async () => {
  await withLane(async (lane) => {
    withWorkspaceModel(lane);
    // The owner admission froze when the Agent's Slack presence and avatar are live.
    const support = { kind: 'selected_agent' as const, persona: {
      name: 'Support', avatarUrl: 'https://chickpea.example/assets/agents/agent_help/avatar/1', avatarRevision: 1,
    } };
    const cases: Array<[
      string, SlackEvent, 'admitSlackTurn' | 'dispatchToRunners',
      SlackRunPresentationV3['owner'] | undefined, Record<string, unknown>,
    ]> = [
      // The selected Agent's name and avatar, from the owner record the runner reads too.
      ['a user Agent mentioned in a Channel', AGENT_MENTION, 'admitSlackTurn', support,
        { username: support.persona.name, icon_url: support.persona.avatarUrl }],
      // Chickpea's own bot, with no persona override.
      ['the built-in Agent in a DM', message({ channel: 'D1', ts: '6000.000100', text: 'hello' }), 'dispatchToRunners',
        undefined, {}],
    ];
    for (const [name, event, entry, owner, persona] of cases) {
      const admitted = await admittedTurn(lane, event);
      const { job } = admitted;
      const presentation = owner ? { ...admitted.presentation, owner } : admitted.presentation;
      if (!owner) assert.equal(presentation.owner.kind, 'chickpea');
      const h = handoffStore(lane.config);
      try {
        h.presentations.putSnapshot(presentation);
        if (entry === 'admitSlackTurn') {
          assert.equal((await h.probe.admitSlackTurn({ turnJob: job })).ok, true);
        } else {
          h.turnJobs.enqueue(job);
          assert.equal(await h.probe.dispatchToRunners(h.stores, true), 1);
        }
        assert.deepEqual(h.sent, ['assistant.threads.setStatus', 'runner.admit'],
          `${name}: the custom status first, with no native processing, then the hand-off`);
        const text = activityText(presentation);
        assert.deepEqual(plain(h.statuses[0]), {
          channel_id: presentation.root.channelId,
          thread_ts: presentation.root.threadTs,
          status: text,
          loading_messages: [text],
          ...persona,
        }, `${name}: as the turn's Agent`);
        const handed = h.payload().presentation as SlackRunPresentationV3;
        assert.deepEqual(handed.activityProjection, { surface: 'assistant_status', state: 'visible' },
          `${name}: the runner's copy shows the status written`);
        assert.equal(handed.currentActivity?.operation.certainty, 'acknowledged');
        assert.equal(handed.currentActivity?.operation.operationId, presentation.currentActivity?.operation.operationId,
          `${name}: admission's own operation, not a new activity`);
        assert.deepEqual(handed, plain(h.presentations.get(presentation.runId)), `${name}: as this store recorded it`);
        const mark = h.payload().admissionStatus;
        assert.ok(mark?.shownAt !== undefined && mark.sentAt !== undefined && mark.ackAt !== undefined, `${name}: ${JSON.stringify(mark)}`);
      } finally { h.close(); }
    }
  });
});

// Defects caught: a status shown for a turn that will not dispatch (stopped,
// held, already dispatched, judged react_only, a command, an approval, an
// Agent with no model), for an Agent with its own Slack app, over a turn
// that runs or waits ahead in the conversation (it would replace that turn's
// status, and that turn's clear would then remove this one's), on a hand-off
// made again, or for an activity whose write already began.
test('a turn that will not dispatch, waits behind another, has its own Slack app or is handed over again shows nothing first', async () => {
  await withLane(async (lane) => {
    const { job, presentation } = await admittedTurn(lane, AGENT_MENTION);
    const handOver = async (
      candidate: PendingTurnJob,
      options: { presentation?: SlackRunPresentation; ahead?: TurnJob; again?: boolean } = {},
    ) => {
      const h = handoffStore(lane.config);
      try {
        const admitted = options.presentation ?? presentation;
        h.presentations.putSnapshot(admitted);
        if (options.ahead) h.turnJobs.enqueue(options.ahead);
        h.turnJobs.enqueue(candidate as TurnJob);
        if (options.again) {
          // An unconfirmed hand-off, admitted again by the alarm.
          assert.equal(h.turnJobs.assignRunner(candidate.id), true);
          assert.equal(await h.probe.dispatchToRunners(h.stores, false), 1);
        } else {
          assert.equal(await h.probe.admitToRunner(candidate, true), true, 'the turn is handed over');
        }
        const shown = h.sent.includes('assistant.threads.setStatus');
        if (!shown) {
          assert.deepEqual(h.sent, ['runner.admit']);
          assert.deepEqual(h.payload().presentation, plain(admitted), 'the runner gets the presentation as admitted');
          assert.equal(h.payload().admissionStatus, undefined);
        }
        return shown;
      } finally { h.close(); }
    };
    assert.equal(await handOver(pending(job)), true, 'eligible turn');
    const stop = { schemaVersion: 1, role: 'stopped', source: 'typed', stopperUserId: 'U1', cutoffTs: '5000.000900', stoppedAt: 1 } as const;
    const reactOnly = { disposition: 'react_only', reason: 'pure_ack', reaction: 'seen', target: 'thread_root' } as const;
    const { model: _model, ...noModel } = job.assignment;
    const ahead: TurnJob = {
      ...job, id: 'msg:C1:4999.000100', evtKey: 'evt:ahead', msgKey: 'msg:C1:4999.000100',
      turn: { ...job.turn, eventId: 'Ev_ahead', messageTs: '4999.000100' },
    };
    const silent: Array<[string, PendingTurnJob, Parameters<typeof handOver>[1]?]> = [
      ['stopped before its dispatch', pending(job, { stop })],
      ['held by a stop', pending(job, { stop: { schemaVersion: 1, role: 'held', headId: 'msg:C1:4000.000100' } as NonNullable<PendingTurnJob['stop']> })],
      ['with its plan frozen', pending(job, { runtimePlan: {} as NonNullable<PendingTurnJob['runtimePlan']>, agentInstanceId: `agent_${'a'.repeat(40)}` })],
      ['judged react_only at admission', pending({ ...job, turn: { ...job.turn, interactionIntent: reactOnly } })],
      ['judged react_only by an earlier attempt', pending(job, { progress: { interactionIntent: reactOnly } })],
      ['a memory command', pending({ ...job, turn: { ...job.turn, text: '<@UBOT> !memory help' } })],
      ['an approval', pending({ ...job, turn: { ...job.turn, managementApprovalProposalId: 'proposal_1' } })],
      ['an Agent with no model', pending({ ...job, assignment: noModel as TurnJob['assignment'] })],
      ['an Agent with its own Slack app', pending(job), { presentation: { ...presentation, owner: { kind: 'agent_app', agentName: 'Support' } } }],
      ['semantic status off', pending(job), { presentation: withoutActivity(presentation) }],
      ['an activity whose write already began', pending(job), {
        presentation: { ...presentation, activityProjection: { surface: 'assistant_status', state: 'selected' } },
      }],
      ['behind a turn ahead in its conversation', pending(job), { ahead }],
      ['handed over again', pending(job), { again: true }],
    ];
    for (const [name, candidate, options] of silent) {
      assert.equal(await handOver(candidate, options), false, `${name}: no status before the hand-off`);
    }
  });
});

// Defects caught: a web turn on a build below the level it needs waking its
// Agent object, resolving a Slack client for its status (a cold direct
// installation then calls auth.test), reaching a runner, or staying a
// hand-off past its wait.
test("a web turn's hand-off below the level it needs wakes nothing, shows nothing and reaches no runner, and ends once its wait is over", async (t) => {
  await withLane(async (lane) => {
    withWorkspaceModel(lane);
    const admitted = await admittedTurn(lane, message({ channel: 'D1', ts: '6100.000100', text: 'hello' }));
    const NOW = Date.now();
    const handOver = async (channelId: string, Probe?: HandoffProbeClass) => {
      const h = handoffStore(lane.config, 'ok', undefined, { startAt: NOW, agentWakes: true, ...(Probe ? { Probe } : {}) });
      const job: TurnJob = {
        ...admitted.job,
        turn: { ...admitted.job.turn, channelId },
        assignment: { ...admitted.job.assignment, channelId },
      };
      h.presentations.putSnapshot({ ...admitted.presentation, root: { ...admitted.presentation.root, channelId } });
      h.turnJobs.enqueueInTransaction(job);
      return { h, job, dispatched: await h.probe.dispatchToRunners(h.stores, true) };
    };
    const slack = await handOver('D1');
    try {
      assert.equal(slack.dispatched, 1);
      assert.deepEqual(slack.h.sent, ['agent.wake', 'assistant.threads.setStatus', 'runner.admit'],
        'a Slack turn wakes its Agent, shows its status and hands over');
    } finally { slack.h.close(); }

    // On this build, which runs web turns: the runner decides the chat rule before any Agent wakes or any status shows.
    const supported = await handOver('Dweb_abcdefghijklmnop');
    try {
      assert.equal(supported.dispatched, 1);
      assert.deepEqual([supported.h.sent, supported.h.clientsResolved()], [['runner.admit'], 0],
        'handed over with no Agent wake and no status');
    } finally { supported.h.close(); }

    t.mock.method(console, 'warn', () => undefined);
    const below = handoffProbe({ webTurnSupport: (job: Parameters<typeof webTurnSupport>[0], now: number) => webTurnSupport(job, now, 0) });
    const web = await handOver('Dweb_abcdefghijklmnop', below);
    try {
      const row = () => web.h.turnJobs.runnerView(web.job.id);
      assert.equal(web.dispatched, 0);
      assert.deepEqual([web.h.sent, web.h.clientsResolved()], [[], 0], 'no Agent wake, no Slack client or status, no runner');
      assert.deepEqual([row().status, row().job?.attempts], ['pending', 0], 'the turn waits with no attempt spent');
      assert.equal(web.h.turnJobs.hasHandoffs(), true, 'as an unconfirmed hand-off the alarm asks about again');

      t.mock.method(Date, 'now', () => NOW + WEB_CONVERSATION_SUPPORT_WAIT_MS + 1_000);
      assert.equal(await web.h.probe.dispatchToRunners(web.h.stores, false), 0);
      assert.deepEqual([web.h.sent, web.h.clientsResolved()], [[], 0]);
      assert.equal(row().status, 'error', 'once its wait is over the hand-off ends the turn');
      assert.equal(web.h.turnJobs.hasHandoffs(), false, 'and it holds the alarm armed no longer');
    } finally { web.h.close(); }
  });
});

test('begin validates reads only for one pending, unstopped runner job', async () => {
  const Probe = vm.runInNewContext(ts.transpileModule(
    `class Probe { ${stateMethod('threadRunnerTurn')} }\nProbe`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } },
  ).outputText, {
    require: (name: string) => { assert.equal(name, './slack/turn-plan-reads.ts'); return planReads; },
    cloudflareWorkerVersionId: () => undefined,
    applyThreadRunnerTurnOp: (stores: { turnJobs: TurnJobStoreLogic }, op: { id: string }) =>
      ({ view: runnerBeginView(stores.turnJobs, op.id, 1, Date.now()) }),
  }) as new () => {
    threadRunnerTurn(op: { kind: 'begin'; id: string; checkReads: boolean }): Promise<{ value: { readVersions?: string[] } }>;
  };
  await withLane(async lane => {
    withWorkspaceModel(lane);
    const { job } = await admittedTurn(lane, AGENT_MENTION);
    for (const mode of ['clean', 'unchecked', 'store', 'sibling', 'stop', 'done'] as const) {
      const h = handoffStore(lane.config);
      try {
        h.turnJobs.enqueue(job);
        if (mode !== 'store') assert.ok(h.turnJobs.assignRunner(job.id));
        if (mode === 'sibling') {
          h.turnJobs.enqueue({
            ...job, id: 'msg:C1:5000.000200', evtKey: 'evt:sibling', msgKey: 'msg:C1:5000.000200',
            turn: { ...job.turn, eventId: 'Ev_sibling', messageTs: '5000.000200' },
          });
          assert.ok(h.turnJobs.hasFoldCandidate(job.id));
        }
        if (mode === 'stop') {
          assert.equal(h.turnJobs.steer({
            kind: 'stop', threadKey: turnStopThreadKey(job.turn, job.assignment), source: 'typed',
            stopperUserId: job.turn.userId!, cutoffTs: '9000.000900',
          }).outcome, 'stopped');
          assert.ok(h.turnJobs.runnerView(job.id).job?.stop);
        }
        if (mode === 'done') {
          // A completed row can still carry a job for interaction cleanup.
          h.turnJobs.recordSlackInteractionProgress(job.id, {
            acknowledgment: { channelId: job.turn.channelId, messageTs: job.turn.messageTs, name: 'eyes', created: true, cleanup: 'pending' },
          });
          h.turnJobs.markDelivered(job.id);
          assert.ok(h.turnJobs.runnerView(job.id).job);
        }
        let batches = 0;
        const probe = Object.assign(new Probe(), {
          env: {}, stores: h.stores, call: h.probe.call,
          stateReadBatch: async () => { batches++; return [{ ok: true, value: { kind: 'ordinary' } }]; },
        });
        const { value } = await probe.threadRunnerTurn({ kind: 'begin', id: job.id, checkReads: mode !== 'unchecked' });
        assert.equal(!!value.readVersions?.length, mode === 'clean', mode);
        assert.equal(batches, mode === 'clean' ? 1 : 0, mode);
      } finally { h.close(); }
    }
  });
});

test('the hand-off takes the latest presentation after awaiting the bundle', async () => {
  await withLane(async lane => {
    withWorkspaceModel(lane);
    const { job, presentation } = await admittedTurn(lane, AGENT_MENTION);
    let newer: SlackRunPresentation;
    const Probe = handoffProbe({
      require: (name: string) => name.endsWith('admission-activity.ts') ? activity : ({
        bundleTurnReads: async () => {
          const current = h.presentations.get(presentation.runId)!;
          newer = { ...current, projectionVersion: current.projectionVersion + 1 };
          h.presentations.putSnapshot(newer);
          return { version: 1, jobId: job.id, at: Date.now(), answers: [] };
        },
      }),
    });
    const h = handoffStore(lane.config, 'ok', undefined, { Probe });
    try {
      h.presentations.putSnapshot(presentation);
      h.turnJobs.enqueue(job);
      assert.ok(await h.probe.admitToRunner(pending(job), true));
      assert.ok(h.payload().reads);
      assert.deepEqual(h.payload().presentation, plain(newer!));
    } finally { h.close(); }
  });
});

// Defect caught: the alarm admitting a turn again while its first hand-off
// waits for Slack. The runner would take the presentation from before the
// status, start the turn, then take the later one over the copy it runs on.
test('no re-admission overtakes a first hand-off that waits for its status', async () => {
  await withLane(async (lane) => {
    const { job, presentation } = await admittedTurn(lane, AGENT_MENTION);
    let land!: () => void;
    const landing = new Promise<void>((resolve) => { land = resolve; });
    const started = Promise.withResolvers<void>();
    const h = handoffStore(lane.config, { landing }, started.resolve);
    try {
      h.presentations.putSnapshot(presentation);
      const first = h.probe.admitSlackTurn({ turnJob: job });
      await started.promise;
      const claimed = h.presentations.get(presentation.runId) as SlackRunPresentationV3;
      assert.equal(claimed.activityProjection.surface, 'assistant_status');
      assert.equal(claimed.currentActivity?.operation.certainty, 'pending');
      assert.equal(activity.admissionStatusPresentation(pending(job), claimed, undefined), undefined);
      assert.equal(await h.probe.admitToRunner(pending(job), true), false);
      assert.deepEqual(h.sent, ['assistant.threads.setStatus'], 'the first hand-off waits for Slack');
      assert.equal(await h.probe.dispatchToRunners(h.stores, false), 0, 'the alarm admits nothing again meanwhile');
      land();
      assert.equal((await first).ok, true);
      assert.deepEqual(h.sent, ['assistant.threads.setStatus', 'runner.admit']);
      assert.equal((h.payload().presentation as SlackRunPresentationV3).activityProjection.state, 'visible');
      assert.equal(await h.probe.admitToRunner(pending(job)), true);
      assert.deepEqual(h.payload(1).presentation, h.payload().presentation);
      assert.equal(h.statuses.length, 1);
    } finally { h.close(); }
  });
});

test('a pending Slack status releases the first hand-off at 1.5 seconds', async t => {
  await withLane(async lane => {
    const { job, presentation } = await admittedTurn(lane, AGENT_MENTION);
    const started = Promise.withResolvers<void>();
    const late = Promise.withResolvers<void>();
    const h = handoffStore(lane.config, { landing: late.promise }, started.resolve);
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    try {
      h.presentations.putSnapshot(presentation);
      const first = h.probe.admitSlackTurn({ turnJob: job });
      await started.promise;
      t.mock.timers.tick(1499);
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(h.sent, ['assistant.threads.setStatus']);
      t.mock.timers.tick(1);
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(h.sent, ['assistant.threads.setStatus', 'runner.admit']);
      assert.equal(h.payload().admissionStatus?.waitedMs, 1500);
      assert.equal(h.payload().admissionStatus?.shownAt, undefined);
      assert.equal((await first).ok, true);
      const snapshot = h.payload().presentation as SlackRunPresentationV3;
      assert.equal(snapshot.currentActivity?.operation.certainty, 'unknown');
      assert.equal(snapshot.activityProjection.state, 'unavailable');
      const { value } = await h.probe.threadRunnerTurn({ kind: 'begin', id: job.id, openingFence: true });
      assert.ok(value.opening);
      const finished: string[] = [];
      const barrier = new Response(value.opening).arrayBuffer().then(() => finished.push('new'));
      const old = h.probe.threadRunnerTurn({ kind: 'begin', id: job.id }).then(() => finished.push('old'));
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(finished, []);
      late.resolve();
      await Promise.all([barrier, old]);
      assert.deepEqual(finished.sort(), ['new', 'old']);
      assert.deepEqual(plain(h.presentations.get(presentation.runId)), snapshot, 'late receipt cannot republish over the runner');
      assert.deepEqual(h.sent, ['assistant.threads.setStatus', 'runner.admit']);
    } finally {
      late.resolve();
      await new Promise(resolve => setImmediate(resolve));
      h.close();
    }
  });
});
