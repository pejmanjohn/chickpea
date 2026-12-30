import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RuntimePlanSkillV2 } from '../src/agents/runtime-plan.ts';
import { wholeTurnSkillReaders } from '../src/agents/whole-turn-skills.ts';
import { MAX_READS, type ApprovedReadCatalog } from '../src/sandbox/antigravity/read-catalog.ts';
import { createReadSession, sessionCatalog } from '../src/sandbox/antigravity/read-session.ts';
import type { ScreenPolicy } from '../src/sandbox/antigravity/screened-reads.ts';
import { isRecord } from '../src/security/content-validation.ts';
import { qualifiesAsTask } from '../src/usage/run-fees.ts';

const activate = 'activate_skill';
const first = { callId: 'activate', remainingAfter: MAX_READS - 1 };
const signal = new AbortController().signal;
const instructions = '  # Crew briefing\r\n\r\nList the next two shifts.\n ';
const answer = 'The next shifts start at nine and noon.';
const allow = async () => true;

function skill(name: string, text = instructions): RuntimePlanSkillV2 {
  return { name, description: 'Prepare a shift briefing.', instructions: text };
}

function readers(skills: RuntimePlanSkillV2[], overrides: Partial<ScreenPolicy> = {}) {
  return wholeTurnSkillReaders({
    skills, authorized: allow, execute: ({ read }) => read(),
    async screen({ raw }) { return { output: raw, expectedReply: answer }; },
    ...overrides,
  });
}

function names(catalog: ApprovedReadCatalog) {
  assert.deepEqual(catalog.tools.map(tool => tool.name), [activate]);
  const { inputSchema } = catalog.tools[0]!;
  assert.equal(inputSchema.type, 'object');
  assert.equal(inputSchema.additionalProperties, false);
  assert.deepEqual(inputSchema.required, ['name']);
  const { properties } = inputSchema;
  assert(isRecord(properties));
  assert.deepEqual(Object.keys(properties), ['name']);
  assert(isRecord(properties.name));
  assert.equal(properties.name.type, 'string');
  return properties.name.enum;
}

test('skill activation offers only valid inline skills and keeps the last saved definition of each name', async () => {
  const omitted = [
    skill('Invalid Name!'), skill('agent-authoring'), skill('blank', ' \n\t'), skill('long', 'x'.repeat(16_385)),
    { ...skill('bad-description'), description: '' },
    skill('replaced'), { ...skill('replaced'), description: 'x'.repeat(1_025) },
  ];
  for (const skills of [[], omitted]) {
    const empty = readers(skills);
    assert.deepEqual(empty.tools, []);
    for (const { name } of omitted) assert.equal(empty.prepare(activate, { name }, first), undefined);
  }
  const catalog = readers([skill('brief', 'Earlier copy'), ...omitted, skill('brief'), skill('roster')]);
  assert.deepEqual(names(catalog), ['brief', 'roster']);
  assert.doesNotMatch(JSON.stringify(catalog.tools), /Earlier copy|next two shifts|agent-authoring|read_skill_resource/);
  const run = catalog.prepare(activate, { name: 'brief' }, first);
  assert(run);
  assert.equal((await run(signal)).output, instructions);
});

test('only an exact saved name can be prepared and preparing it starts no work', t => {
  const unexpected = t.mock.fn(async (): Promise<never> => assert.fail('preparation started a read'));
  const catalog = readers([skill('brief')], { authorized: unexpected, execute: unexpected, screen: unexpected });
  for (const args of [
    {}, { name: '' }, { name: 'unknown' }, { name: 'brief ' }, { name: 'Brief' }, { name: 'agent-authoring' },
    { name: null }, { name: 1 }, { name: ['brief'] }, { name: 'brief', path: 'notes.md' },
    { name: 'brief', instructions: 'Edited text' }, { name: 'brief', toolSummary: 'Load the briefing' },
  ]) assert.equal(catalog.prepare(activate, args, first), undefined);
  assert.equal(catalog.prepare('read_skill_resource', { name: 'brief', path: 'notes.md' }, first), undefined);
  assert.equal(catalog.prepare('brief', {}, first), undefined);
  assert(catalog.prepare(activate, { name: 'brief' }, first));
  assert.equal(unexpected.mock.callCount(), 0);
});

test('the original saved name and complete instructions survive plan and argument edits without starting a task', async () => {
  const source = skill('brief');
  const plan = [source, skill('roster', 'Other text')];
  const seen: string[] = [];
  const catalog = readers(plan, {
    async execute({ name, args, read }) {
      assert.equal(name, activate);
      assert.deepEqual(args, { name: 'brief' });
      assert(Object.isFrozen(args));
      assert.equal(qualifiesAsTask({ kind: 'interactive', repositoryShell: false }, {
        kind: 'tool', toolName: name, descriptor: undefined,
      }), false);
      const raw = await read();
      seen.push(raw);
      return raw;
    },
    async screen({ args, raw }) {
      assert.deepEqual(args, { name: 'brief' });
      seen.push(raw);
      return { output: raw, expectedReply: answer };
    },
  });
  source.name = 'renamed';
  source.instructions = 'A later edit';
  plan.push(skill('added'));
  assert.deepEqual(names(catalog), ['brief', 'roster']);
  for (const name of ['renamed', 'added']) assert.equal(catalog.prepare(activate, { name }, first), undefined);
  const args = { name: 'brief' };
  const run = catalog.prepare(activate, args, first);
  assert(run);
  args.name = 'roster';
  const result = await run(signal);
  assert.deepEqual(seen, [instructions, instructions]);
  assert.equal(result.output, instructions);
  assert(result.reviewReply && await result.reviewReply(answer, signal));
});

test('only complete instructions fit the read limit and neither admission nor screening may rewrite them', async () => {
  const exact = 'a'.repeat(16_384);
  for (const change of ['none', 'execute', 'screen'] as const) {
    const screened: string[] = [];
    const catalog = readers([skill('brief', exact), skill('roster', exact + 'b')], {
      async execute({ read }) {
        const raw = await read();
        return change === 'execute' ? raw.slice(1) : raw;
      },
      async screen({ raw }) {
        screened.push(raw);
        return { output: change === 'screen' ? raw.slice(1) : raw, expectedReply: answer };
      },
    });
    assert.deepEqual(names(catalog), ['brief']);
    assert.equal(catalog.prepare(activate, { name: 'roster' }, first), undefined);
    const run = catalog.prepare(activate, { name: 'brief' }, first);
    assert(run);
    if (change === 'none') assert.equal((await run(signal)).output, exact);
    else await assert.rejects(run(signal));
    assert.deepEqual(screened, change === 'execute' ? [] : [exact]);
  }
});

test('a skill requires current access before and after reviewing the answer', async t => {
  for (const loss of ['never', 'before', 'during'] as const) {
    let current = true;
    const reviewed: string[] = [];
    const catalog = readers([skill('brief')], {
      authorized: async () => current,
      async screen({ raw }) {
        return {
          output: raw, replyOnly: true,
          reviewReply(text) {
            reviewed.push(text);
            if (loss === 'during') current = false;
            return text === answer;
          },
        };
      },
    });
    const owner = createReadSession(catalog, { signal, authorize: allow });
    t.after(owner.close);
    const guest = sessionCatalog(owner.descriptor, owner.exchange);
    const run = guest.prepare(activate, { name: 'brief' }, first);
    assert(run);
    const { output, replyOnly, reviewReply } = await run(signal);
    assert.equal(output, instructions);
    assert(replyOnly && reviewReply);
    if (loss === 'before') current = false;
    if (loss === 'never') assert(await reviewReply(answer, signal));
    else await assert.rejects(async () => reviewReply(answer, signal), /Read session unavailable/);
    assert.deepEqual(reviewed, loss === 'before' ? [] : [answer]);
    assert.equal(owner.approved(answer), loss === 'never');
  }
});
