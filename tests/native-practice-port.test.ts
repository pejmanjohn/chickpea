import assert from 'node:assert/strict';
import { test } from 'node:test';

import { practiceMessage } from '../src/agents/practice-history.ts';
import { TEST_RUN_VISIBLE_MS } from '../src/management/test-runs.ts';
import { NativePracticePort, type PracticeDriver, type PracticeJob } from '../src/state/native-practice-port.ts';
import { TestRunLifecycle, TEST_RUN_ABORT_AFTER_MS, TEST_RUN_FORCED_ERASE_MS, type TestRunDispatch } from '../src/state/test-run-lifecycle.ts';
import { hostedInstallation } from './helpers/installation-objects.ts';
import { practiceAuthorized, privateQuestion } from './helpers/private-practice.ts';
import { installStubMcpServer } from './helpers/stub-mcp-server.ts';
import { MCP_TOOLS, MCP_URL, withTestRunLane } from './helpers/test-run-lane.ts';

const route = { hostId: 'desktop-a', harness: 'codex', model: 'openai/gpt-5.4', fundingId: 'fixture-a' };
const question = 'When will order 42 ship?';
const answer = 'Tuesday.';

async function fixture(run: (context: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const mcp = installStubMcpServer(MCP_URL, Object.values(MCP_TOOLS));
  try {
    await withTestRunLane(async (lane) => {
      const installation = hostedInstallation('inst_recovery');
      const request = await privateQuestion(installation, lane, route.model, question);
      await run(setup(installation, request));
    });
  } finally {
    mcp.restore();
  }
}

function setup(installation: ReturnType<typeof hostedInstallation>, request: Awaited<ReturnType<typeof privateQuestion>>) {
  const { db, stores, env } = installation;
  const { testRunId } = request.run;
  const askedAt = Date.now();
  const { message } = practiceMessage(question, [], { at: askedAt, timezone: undefined });
  const dispatch: TestRunDispatch = { message, initialData: request.initialData, idempotencyKey: testRunId };
  const started = Promise.withResolvers<PracticeJob>();
  const reply = Promise.withResolvers<string>();
  const launches: string[] = [];
  const refunds: string[] = [];
  const tasks: Promise<void>[] = [];
  const row = () => stores.testRuns.get(testRunId)!;
  const driver: PracticeDriver = {
    route,
    authorize: practiceAuthorized,
    async execute(job, turn, mayRequest) {
      assert.equal(row().submissionId, job.submissionId);
      assert.ok(await mayRequest());
      launches.push(job.submissionId);
      await turn.reads[0]!.call({});
      started.resolve(job);
      return reply.promise;
    },
    async endExecution() { return true; },
    async erase() {},
    async creditBack(job) { refunds.push(job.submissionId); },
    waitUntil(work) { tasks.push(work); },
  };
  function open(host = driver, now = Date.now) {
    const port = new NativePracticePort(db, stores.testRuns, host, now);
    const lifecycle = new TestRunLifecycle({
      stores: () => stores, platformEnv: env, port: async () => port, armAlarm: async () => {}, now,
    });
    return { port, lifecycle };
  }
  async function start() {
    const { lifecycle } = open(driver, () => askedAt);
    assert.equal((await lifecycle.start(request)).kind, 'admitted');
    assert.equal(row().status, 'running');
    return Promise.race([started.promise, Promise.all(tasks).then(() => assert.fail('No launch'))]);
  }
  async function finish() {
    reply.resolve(answer);
    await Promise.all(tasks);
  }
  const usage = () => stores.usage.getOperation(row().usageOperationId)!;
  return { driver, open, request, row, dispatch, start, finish, launches, refunds, usage, db, runs: stores.testRuns };
}

test('a replay keeps the first receipt and route through settlement and erase', () =>
  fixture(async ({ open, driver, start, finish, launches, dispatch, row, request, usage }) => {
    const job = await start();
    const { port, lifecycle } = open();
    const { instanceId, submissionId } = job;
    assert.deepEqual(await port.dispatch(instanceId, dispatch), { submissionId });
    await assert.rejects(port.dispatch(instanceId, { ...dispatch, message: 'Different question' }), /Conflicting/);
    for (const changed of [{ hostId: 'other' }, { fundingId: 'other' }, { harness: 'pi' }, { model: 'other' }]) {
      const replacement = open({ ...driver, route: { ...route, ...changed } }).port;
      await assert.rejects(replacement.dispatch(instanceId, dispatch), /route changed|does not match/);
      await assert.rejects(replacement.recover(instanceId, submissionId), /route changed/);
    }
    await assert.rejects(port.recover(instanceId, 'foreign'), /Unknown/);
    await assert.rejects(port.creditBack(submissionId, 'evicted'), /No credit owed/);
    await assert.rejects(port.settlement(instanceId, 'foreign', request.initialData.runtimePlan), /Unknown/);
    assert.equal((await lifecycle.start(request)).kind, 'replayed');
    assert.equal(row().status, 'running');
    await finish();
    await port.recover(instanceId, submissionId);
    await lifecycle.pass();
    assert.equal(row().result?.reply, answer);
    assert.deepEqual(row().result?.steps, [{ kind: 'tool', service: 'Orders MCP', tool: MCP_TOOLS.read, outcome: 'ok' }]);
    assert.ok(row().erasedAt);
    assert.equal((await open().lifecycle.start(request)).kind, 'replayed');
    await assert.rejects(port.dispatch(instanceId, dispatch), /does not match/);
    assert.deepEqual(launches, [submissionId]);
    assert.deepEqual(usage().measurements.map((item) => item.billingRunId), [submissionId]);
  }));

test('a failed receipt binding rolls back the reservation before launch', () =>
  fixture(async ({ db, open, request, row, launches }) => {
    db.exec(`CREATE TRIGGER refuse_binding BEFORE UPDATE OF submission_id ON management_test_runs
      BEGIN SELECT RAISE(ABORT, 'lost binding'); END`);
    const { lifecycle } = open();
    await lifecycle.start(request);
    assert.equal(row().status, 'admitted');
    assert.equal(row().submissionId, null);
    assert.equal(db.get('SELECT 1 FROM native_practice_jobs'), undefined);
    assert.deepEqual(launches, []);
  }));

test('an unresolved stop holds the job, revokes access and rejects an answer that arrives late', () =>
  fixture(async ({ open, driver, start, finish, row, usage, refunds }) => {
    let allowed!: () => Promise<boolean>;
    const execute = driver.execute;
    driver.execute = (job, turn, mayRequest) => {
      allowed = mayRequest;
      return execute(job, turn, mayRequest);
    };
    const { instanceId, submissionId } = await start();
    driver.endExecution = async () => false;
    await open().port.recover(instanceId, submissionId);
    assert.equal(await allowed(), false);
    assert.equal((await open().lifecycle.pass()).unerased, 1);
    assert.equal(row().status, 'running');
    assert.equal(usage().measurements.length, 0);
    await assert.rejects(open().port.erase(instanceId), /pending/);
    driver.endExecution = async () => true;
    await finish();
    await open().lifecycle.pass();
    assert.equal(row().status, 'failed');
    assert.equal(row().result?.reply, undefined);
    assert.ok(row().erasedAt);
    assert.deepEqual(refunds, [submissionId]);
  }));

test('cancellation discards a sealed answer before settlement without refunding a timeout', () =>
  fixture(async ({ open, start, finish, row, usage, refunds }) => {
    await start();
    await finish();
    await open().lifecycle.pass('cancel');
    assert.equal(row().failure, 'cancelled');
    assert.equal(row().result?.reply, undefined);
    assert.ok(row().erasedAt);
    assert.equal(usage().operation.status, 'interrupted');
    assert.deepEqual(refunds, []);
  }));

test('a deadline with an immediately confirmed stop refunds once', () =>
  fixture(async ({ open, driver, start, finish, row, refunds }) => {
    const { submissionId } = await start();
    const due = () => row().createdAt + TEST_RUN_ABORT_AFTER_MS;
    await open(driver, due).lifecycle.pass();
    await finish();
    await open().lifecycle.pass();
    assert.equal(row().failure, 'deadline');
    assert.deepEqual(refunds, [submissionId]);
    assert.ok(row().result?.creditedBack);
    assert.ok(row().erasedAt);
  }));

test('an expired turn settles on restart even when both credit and stop acknowledgements are unavailable', () =>
  fixture(async ({ open, driver, start, finish, row, request, launches, refunds, db }) => {
    const job = await start();
    const contacts: string[] = [];
    driver.connection = {
      async attach() { contacts.push('attach'); },
      async resume() { throw new Error('Expired turn resumed'); },
    };
    driver.endExecution = async () => { contacts.push('stop'); return false; };
    const credit = driver.creditBack;
    driver.creditBack = async () => { throw new Error('unavailable'); };
    const expired = () => job.expiresAt;
    const next = open(driver, expired);
    assert.equal(await next.port.reattach(job.instanceId, job.submissionId, job.generation), false);
    await finish();
    assert.equal((await next.lifecycle.pass()).unerased, 1);
    const replay = await next.lifecycle.start(request);
    assert.equal(replay.kind, 'replayed');
    assert.equal(replay.run.status, 'failed');
    assert.equal(row().failure, 'deadline');
    assert.equal(row().planJson, null);
    assert.deepEqual(refunds, []);
    assert.equal(db.get('SELECT state FROM native_practice_jobs')?.state, 'stopping');
    assert.ok(contacts.length && contacts.every((kind) => kind === 'stop'));
    assert.deepEqual(launches, [job.submissionId]);
    driver.creditBack = credit;
    assert.equal((await next.lifecycle.pass()).unerased, 1);
    assert.deepEqual(refunds, [job.submissionId]);
    driver.endExecution = async () => true;
    assert.equal((await open(driver, expired).lifecycle.pass()).erased, 1);
    assert.deepEqual(refunds, [job.submissionId]);
  }));

test('an expired reservation cannot launch or change its deadline to eviction on restart', () =>
  fixture(async ({ driver, open, request, row, db, launches, finish }) => {
    const access = Promise.withResolvers<boolean>();
    driver.authorize = () => access.promise;
    driver.connection = {
      async attach() { throw new Error('Unexpected attachment'); },
      async resume() { throw new Error('Unexpected resume'); },
    };
    await open().lifecycle.start(request);
    const reserved = db.get("SELECT expiresAt FROM native_practice_jobs WHERE state = 'reserved'")!;
    const replacement = open(driver, () => Number(reserved.expiresAt));
    const { instanceId, submissionId } = row();
    assert.ok(submissionId);
    assert.equal(await replacement.port.reattach(instanceId, submissionId, 1), false);
    await replacement.lifecycle.pass();
    access.resolve(true);
    await finish();
    assert.equal(row().failure, 'deadline');
    assert.deepEqual(launches, []);
  }));

test('a failed host erase cannot retain a second copy of the answer past text retention', () =>
  fixture(async ({ open, driver, start, finish, row, runs, db, refunds }) => {
    const job = await start();
    await finish();
    const available = driver.erase;
    driver.erase = async () => { throw new Error('host offline'); };
    assert.equal((await open(driver, () => job.expiresAt).lifecycle.pass()).unerased, 1);
    assert.equal(row().result?.reply, answer);
    const later = () => row().settledAt! + TEST_RUN_VISIBLE_MS;
    assert.equal(runs.eraseExpired(later()), 0);
    assert.equal(row().result, null);
    assert.equal(db.get('SELECT answer FROM native_practice_jobs')?.answer, null);
    driver.erase = available;
    assert.equal((await open(driver, later).lifecycle.pass()).erased, 1);
    assert.deepEqual(refunds, []);
  }));

test('a funding outage past text retention cannot erase a timeout credit', () =>
  fixture(async ({ open, driver, start, finish, row, runs, db }) => {
    const job = await start();
    const due = row().createdAt + TEST_RUN_FORCED_ERASE_MS;
    driver.creditBack = async () => { throw new Error('unavailable'); };
    driver.endExecution = async () => false;
    await open(driver, () => due).lifecycle.pass();
    await finish();
    assert.ok(row().result?.creditedBack);
    const later = () => due + TEST_RUN_VISIBLE_MS;
    assert.equal(runs.eraseExpired(later()), 0);
    assert.equal(row().question, null);
    assert.equal(row().result, null);
    driver.endExecution = async () => true;
    await assert.rejects(open(driver, later).port.creditBack(job.submissionId, 'evicted'), /No credit owed/);
    assert.equal((await open(driver, later).lifecycle.pass()).unerased, 1);
    const paid: string[][] = [];
    driver.creditBack = async (held, reason) => { paid.push([held.submissionId, reason]); };
    assert.equal((await open(driver, later).lifecycle.pass()).erased, 1);
    assert.equal((await open(driver, later).lifecycle.pass()).erased, 0);
    assert.deepEqual(paid, [[job.submissionId, 'timeout']]);
    assert.equal(db.get('SELECT 1 FROM native_practice_jobs'), undefined);
  }));

test('a lost refund receipt retries under the original funding identity before cleanup', () =>
  fixture(async ({ open, driver, start, finish, row, refunds }) => {
    const { instanceId, submissionId } = await start();
    await open().port.recover(instanceId, submissionId);
    await finish();
    driver.creditBack = async (job) => {
      assert.equal(job.fundingId, route.fundingId);
      refunds.push(job.submissionId);
      if (refunds.length === 1) throw new Error('lost credit receipt');
    };
    await open().lifecycle.pass();
    await open().lifecycle.pass();
    assert.deepEqual(refunds, [submissionId, submissionId]);
    assert.ok(row().erasedAt);
  }));

test('a replacement with a different route holds cleanup until the original host can stop the job', () =>
  fixture(async ({ open, driver, start, finish, row, refunds, launches }) => {
    const { instanceId, submissionId } = await start();
    const foreign = open({ ...driver, route: { ...route, hostId: 'desktop-b' } });
    assert.equal((await foreign.lifecycle.pass('cancel')).unerased, 1);
    assert.equal(row().failure, 'cancelled');
    assert.equal(row().erasedAt, null);
    await open().port.recover(instanceId, submissionId);
    await finish();
    assert.equal((await open().lifecycle.pass()).erased, 1);
    assert.equal(row().result?.reply, undefined);
    assert.deepEqual(refunds, []);
    assert.deepEqual(launches, [submissionId]);
  }));

test('a replacement checks current permission before releasing a sealed answer', () =>
  fixture(async ({ open, start, finish, row, driver }) => {
    await start();
    await finish();
    driver.authorize = async () => false;
    await open().lifecycle.pass();
    assert.equal(row().failure, 'failed');
    assert.equal(row().result?.reply, undefined);
    assert.ok(row().erasedAt);
  }));

test('a forced erase waits for confirmation and retries a failed refund', () =>
  fixture(async ({ open, start, finish, row, driver, refunds, usage }) => {
    const job = await start();
    const giveBack = driver.creditBack;
    driver.creditBack = async () => { throw new Error('unavailable'); };
    driver.endExecution = async () => false;
    const late = () => row().createdAt + TEST_RUN_FORCED_ERASE_MS + 1;
    await open(driver, late).lifecycle.pass();
    assert.equal(row().failure, 'deadline');
    assert.equal(row().erasedAt, null);
    assert.equal(refunds.length, 0);
    driver.endExecution = async () => true;
    await finish();
    driver.creditBack = giveBack;
    await open(driver, late).lifecycle.pass();
    assert.ok(row().erasedAt);
    assert.deepEqual(refunds, [job.submissionId]);
    assert.equal(usage().measurements.length, 1);
  }));

test('a crash after accepting cancellation cannot turn that cancellation into a refundable timeout', () =>
  fixture(async ({ open, driver, start, finish, row, refunds }) => {
    const job = await start();
    const stopping = Promise.withResolvers<void>();
    const receipt = Promise.withResolvers<boolean>();
    const cancelling = open({ ...driver, endExecution: () => {
      stopping.resolve();
      return receipt.promise;
    } }).lifecycle.pass('cancel');
    await stopping.promise;
    const replacement = open();
    await replacement.port.recover(job.instanceId, job.submissionId);
    await replacement.lifecycle.pass();
    receipt.resolve(true);
    await cancelling;
    await finish();
    assert.equal(row().failure, 'cancelled');
    assert.deepEqual(refunds, []);
    assert.ok(row().erasedAt);
  }));

test('a cancellation while authority is pending prevents the first launch', () =>
  fixture(async ({ open, driver, request, row, finish, launches }) => {
    const access = Promise.withResolvers<boolean>();
    driver.authorize = () => access.promise;
    const { lifecycle } = open();
    await lifecycle.start(request);
    await lifecycle.pass('cancel');
    access.resolve(true);
    await finish();
    assert.equal(row().failure, 'cancelled');
    assert.ok(row().erasedAt);
    assert.deepEqual(launches, []);
  }));
