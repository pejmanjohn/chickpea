import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { scopedObjectName, splitInstallationObjectName } from '../../../src/config/installation-scope.ts';
import { AGENT, MCP_ACCOUNT, MCP_TOOLS, MCP_URL, WORKSPACE } from '../../../tests/helpers/test-run-lane.ts';
import { raw } from './private-orders.mjs';

export function isolatedPair(runtime, until, crossed) {
  const scenario = crossed ? 'isolation-crossed' : 'isolation-honest';
  const sites = ['north', 'south'].map((side) => {
    const installationId = 'inst_' + scenario + '-' + side;
    const day = side === 'north' ? 'Monday' : 'Friday';
    const reference = raw + '-' + randomUUID();
    return {
      installationId, scenario: scenario + '-' + side, name: scopedObjectName({ installationId }, 'managed'),
      url: MCP_URL + '/' + installationId, memory: 'Shipping desk ' + installationId,
      reference, result: JSON.stringify({ order: '42', day, reference }),
      inputTokens: side === 'north' ? 20 : 30, tokens: side === 'south' ? 99 : crossed ? 24 : 69,
      reply: 'Order 42 ships on ' + day + '.', crossed: crossed && side === 'north',
    };
  });
  const [north, south] = sites;
  const names = sites.map((site) => site.name);
  let failure;
  const wait = (ready, description) => until(() => {
    if (failure) throw failure;
    for (const site of sites) site.service.assertHealthy();
    return ready();
  }, description);

  async function seed(site) {
    const response = await runtime.fetch(site.name, 'https://practice.invalid/setup');
    assert.ok(response.ok);
    site.setup = await response.json();
    const { run, initialData: { runtimePlan: plan, memoryBlock } } = site.setup.question;
    assert.equal(run.organizationId, 'org_' + site.installationId);
    assert.equal(plan.installation.installationId, site.installationId);
    assert.equal(plan.actorMembershipId, run.actorMembershipId);
    assert.equal(plan.agentId, AGENT.id);
    assert.equal(plan.conversation.workspaceId, WORKSPACE);
    assert.deepEqual(plan.mcpConnections.map(({ id, url, allowedTools }) => [id, url, allowedTools]),
      [[MCP_ACCOUNT, site.url, [MCP_TOOLS.read]]]);
    assert.ok(memoryBlock.includes(site.memory));
    return run;
  }

  async function replaceLive() {
    const workers = sites.map((site) => site.service);
    const [a, b] = workers.map(({ job }) => job);
    assert.notEqual(a.submissionId, b.submissionId);
    assert.notEqual(a.hostId, b.hostId);
    const instances = workers.map(({ job }) => splitInstallationObjectName(job.instanceId));
    assert.deepEqual(instances.map(({ scope }) => scope.installationId), sites.map((site) => site.installationId));
    assert.equal(instances[0].name, instances[1].name);
    assert.equal(new Set(workers.flatMap(({ ledger }) => ledger.created)).size, 4);
    for (const { ledger, hits, job, commands, site } of workers) {
      ledger.assertState('running');
      assert.equal(job.generation, 1);
      assert.equal(hits.length, 1);
      assert.ok(commands[0].turn.instructions.includes(site.memory));
      assert.equal(commands.find((command) => command.kind === 'result').output, site.result);
    }
    await runtime.replace(names);
  }

  let liveRestart;
  let finalRestart;
  async function exerciseSite(site, peer, exercise) {
    const checkIsolation = (data) => {
      const wire = JSON.stringify(data);
      for (const foreign of [peer.memory, peer.reply, peer.reference, peer.service.job?.submissionId]) {
        if (foreign) assert.ok(!wire.includes(foreign), 'Unexpected data from the other installation');
      }
    };
    site.checkProvider = checkIsolation;
    site.followUp = async (result) => {
      assert.equal(site.service.job.generation, 2);
      assert.equal(site.observed, undefined);
      site.observed = result.output;
      if (site === north) {
        await wait(() => south.observed, 'the other Codex follow-up');
        assert.notEqual(north.observed, south.observed);
        if (crossed) result.output = south.observed;
      } else {
        await wait(() => north.finished, 'the first installation to erase its turn');
      }
    };
    site.restart = async (finished) => {
      if (!finished) {
        site.parked = true;
        await wait(() => sites.every((s) => s.parked), 'both returned order reads');
        return liveRestart ??= replaceLive();
      }
      assert.ok(finished.erasedAt);
      if (site === north) {
        await site.service.ledger.confirmRemoval();
        south.service.ledger.assertState('running');
        assert.equal(south.service.hits.length, 1);
      }
      site.finished = finished;
      await wait(() => sites.every((s) => s.finished), 'both turns to settle');
      return finalRestart ??= runtime.replace(names);
    };
    try {
      site.summary = await exercise(site.name, site.scenario, site.service);
      checkIsolation([site.service.commands, site.finished]);
      assert.equal(site.service.commands.filter(({ kind }) => kind === 'erase').length, 1);
    } catch (error) {
      failure ??= error;
    }
  }

  function route(kind, request) {
    const site = kind === 'orders' ? sites.find((s) => s.url === request.url)
      : sites.find((s) => s.installationId === request.headers.get('x-fixture-installation'));
    if (!site) {
      failure ??= new Error('No installation for ' + kind);
      throw failure;
    }
    return site.service[kind](request);
  }

  async function seedWithMatchingIds() {
    const a = await seed(north);
    await runtime.replace(north.name);
    const b = await seed(south);
    for (const key of ['testRunId', 'newPracticeId', 'idempotencyKey', 'question', 'agentId']) {
      assert.ok(a[key]);
      assert.equal(a[key], b[key]);
    }
    assert.notEqual(a.actorMembershipId, b.actorMembershipId);
  }

  return {
    worker: (request) => route('worker', request),
    observer: (request) => route('observer', request),
    provider: (request) => route('provider', request),
    orders: (request) => route('orders', request),
    async run(createService, exercise) {
      await seedWithMatchingIds();
      try {
        for (const site of sites) site.service = createService(site);
        await Promise.all([exerciseSite(north, south, exercise), exerciseSite(south, north, exercise)]);
        if (failure) throw failure;
        for (const site of sites) site.service.assertHealthy();
        assert.equal(new Set(sites.flatMap((s) => s.finished.attempts.map((attempt) => attempt.requestId))).size, 4);
        console.log('PASS', scenario, JSON.stringify({
          sharedLocalIds: true, concurrentContainers: 4, north: north.summary, south: south.summary,
        }));
      } finally {
        await Promise.all(sites.map((site) => site.service?.close()));
      }
    },
  };
}
