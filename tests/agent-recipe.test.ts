import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';

import {
  AGENT_RECIPE_LIMITS,
  agentRecipeAnswersDigest,
  agentRecipeDigest,
  compileAgentRecipe,
  enforcedConnectionFacts,
  initialRecipeTimeZone,
  isRecipeTimeZone,
  recipeTimeZones,
  resolveRecipeTimeZone,
  validateAgentRecipe,
  type AgentRecipeAnswers,
  type AgentRecipeCompileInput,
  type AgentRecipeCompiled,
  type AgentRecipeProblemCode,
} from '../src/management/agent-recipe.ts';
import { getConnectorPreset } from '../src/config/presets.ts';
import { nextRoutineOccurrence, normalizeRoutineSchedule } from '../src/routines/schedule.ts';
import { canonicalSlackMarkdownText, neutralizeSlackBroadcastMentions } from '../src/slack/message-format.ts';
import { DEFAULT_AGENT_AVATAR_NAMES } from '../src/slack/agent-presence/default-avatar-pool.ts';

// Synthetic recipes only. Credential-shaped inputs are assembled from parts so no file holds one whole.

type Doc = ReturnType<typeof adsRecipe>;

/** A Meta Ads style recipe: schedules, a number, a choice, times, a toggle, and every built-in. */
function adsRecipe() {
  return {
    schemaVersion: 1,
    agent: {
      name: 'Ad Spend Watch',
      description: 'Watches ad spend against a target and flags drift.',
      instructions: [
        'You watch paid social spend for {{workspace_name}} and post in #{{channel_name}}.',
        'Your name is {{agent_name}}.',
        'Flag any ad set whose cost per result is above {{target_cost}} in the {{market}} market.',
        'The daily report goes out at {{daily_report_time}}; the weekly review at {{weekly_review_time}}.',
        'Focus on {{focus}}.',
      ].join('\n'),
      skills: [{
        name: 'spend-report',
        description: 'How to write the daily spend report.',
        body: 'Lead with total spend, then the three ad sets furthest above {{target_cost}}.',
      }],
    },
    handle: 'ad-spend-watch',
    avatar: DEFAULT_AGENT_AVATAR_NAMES[0],
    schedules: [
      {
        id: 'daily_report',
        name: 'Daily spend report',
        task: 'Report yesterday\'s spend against {{target_cost}} for {{market}}.',
        cron: '0 9 * * *',
        post: 'always',
        services: ['meta-ads'],
      },
      {
        id: 'weekly_review',
        name: 'Weekly review',
        task: 'Summarize the week and suggest budget moves.',
        cron: '0 8 * * 1',
        post: 'when_changed',
        services: ['meta-ads'],
      },
    ],
    cover: {
      title: 'Ad spend watch',
      description: 'A daily check of paid social spend against your target.',
      does: ['Posts a daily spend report', 'Flags ad sets above your target cost'],
    },
    connections: [{ service: 'meta-ads', required: true }],
    questions: [
      {
        id: 'target_cost', label: 'Target cost per result', kind: 'number', min: 0, max: 1000, step: 0.5,
        unit: 'currency', default: 25, target: { to: 'placeholder', name: 'target_cost' },
      },
      {
        id: 'market', label: 'Market', kind: 'choice',
        options: [{ id: 'us', label: 'United States', value: 'US' }, { id: 'eu', label: 'Europe', value: 'EU' }],
        default: 'us', target: { to: 'placeholder', name: 'market' },
      },
      { id: 'report_time', label: 'Daily report time', kind: 'time', default: { time: '09:00' }, target: { to: 'schedule.time', scheduleId: 'daily_report' } },
      { id: 'weekly_on', label: 'Weekly review', kind: 'toggle', default: true, target: { to: 'schedule.on', scheduleId: 'weekly_review' } },
      { id: 'weekly_time', label: 'Weekly review time', kind: 'time', default: { time: '08:00', weekday: 1 }, target: { to: 'schedule.time', scheduleId: 'weekly_review' } },
      { id: 'focus', label: 'What to focus on', kind: 'text', default: 'prospecting campaigns', target: { to: 'placeholder', name: 'focus' } },
    ],
    samples: [{
      id: 'daily',
      scheduleId: 'daily_report',
      blocks: [
        { kind: 'text', text: 'Spend yesterday was on plan for the US.' },
        { kind: 'fields', fields: [
          { label: 'Spend', value: '$4,210', change: '+3%', tone: 'neutral' },
          { label: 'Cost per result', value: '$22.40', change: '-6%', tone: 'good' },
        ] },
        { kind: 'chart', title: 'Spend by day', labels: ['Mon', 'Tue', 'Wed'], series: [{ name: 'Spend', draw: 'bar', values: [3900, 4100, 4210] }] },
        { kind: 'approval', title: 'Pause one ad set?', rows: [{ label: 'Ad set', value: 'Spring retargeting' }], actions: ['Pause', 'Keep'] },
      ],
    }],
  };
}

/** A support-answers style recipe: no schedule, an API and a managed service, skills, and a skill toggle. */
function supportRecipe() {
  return {
    schemaVersion: 1,
    agent: {
      name: 'Help Desk Answers',
      instructions: [
        'You answer customer questions about {{product_name}} for {{workspace_name}}.',
        'When a question needs a person, tell the customer to write to {{escalation_email}}.',
        'Write in a {{tone}} tone.',
      ].join('\n'),
      skills: [
        { name: 'refund-policy', description: 'The refund rules to quote.', body: 'Quote the refund policy for {{product_name}} exactly.' },
        { name: 'bug-triage', description: 'How to gather details for a bug report.', body: 'Ask for steps, the expected result, and what happened instead.' },
      ],
    },
    handle: 'help-desk-answers',
    avatar: DEFAULT_AGENT_AVATAR_NAMES[1],
    schedules: [],
    cover: {
      title: 'Help desk answers',
      description: 'Answers customer questions from your help center and knows when to hand off.',
      does: ['Answers product questions', 'Hands off to a person when needed'],
    },
    connections: [{ service: 'zendesk', required: true }, { service: 'notion-managed', required: false }],
    questions: [
      { id: 'product', label: 'Product name', kind: 'text', target: { to: 'placeholder', name: 'product_name' } },
      {
        id: 'escalation', label: 'Escalation address', hint: 'Where people write when the Agent cannot help.', kind: 'text',
        default: 'support@example.com', target: { to: 'placeholder', name: 'escalation_email' },
      },
      {
        id: 'tone', label: 'Tone', kind: 'choice',
        options: [{ id: 'warm', label: 'Warm', value: 'warm and friendly' }, { id: 'brief', label: 'Brief', value: 'brief and direct' }],
        default: 'warm', target: { to: 'placeholder', name: 'tone' },
      },
      { id: 'triage_on', label: 'Gather bug reports', kind: 'toggle', default: true, target: { to: 'skill.on', skill: 'bug-triage' } },
    ],
    samples: [{
      id: 'answer',
      blocks: [
        { kind: 'text', text: 'Thanks for writing in about Orbit Notes.' },
        { kind: 'table', columns: ['Question', 'Answer'], rows: [['Refund window', '30 days']] },
      ],
    }],
  };
}

function adsInput(answers: AgentRecipeAnswers = {}, change: Partial<AgentRecipeCompileInput> = {}): AgentRecipeCompileInput {
  return {
    document: adsRecipe(),
    answers,
    name: 'Spend Watch',
    avatar: DEFAULT_AGENT_AVATAR_NAMES[0],
    workspaceName: 'Northwind Traders',
    channel: { id: 'C0TESTCHAN', name: 'paid-social' },
    timeZone: 'America/New_York',
    ...change,
  };
}

function supportInput(answers: AgentRecipeAnswers = { product: 'Orbit Notes' }, change: Partial<AgentRecipeCompileInput> = {}): AgentRecipeCompileInput {
  return {
    document: supportRecipe(),
    answers,
    name: 'Help Desk',
    avatar: DEFAULT_AGENT_AVATAR_NAMES[1]!,
    workspaceName: 'Northwind Traders',
    timeZone: 'UTC',
    ...change,
  };
}

function compiled(input: AgentRecipeCompileInput): AgentRecipeCompiled {
  const result = compileAgentRecipe(input);
  assert.ok(result.ok, `expected a compile, got ${JSON.stringify(result)}`);
  return result.compiled;
}

function assertRefused(input: AgentRecipeCompileInput, at: string, reason: string): void {
  const result = compileAgentRecipe(input);
  assert.equal(result.ok, false, `expected ${at} refused as ${reason}`);
  if (result.ok) return;
  assert.ok(
    result.refusals.some((refusal) => refusal.input === at && refusal.reason === reason),
    `expected ${at} refused as ${reason}, got ${JSON.stringify(result.refusals)}`,
  );
}

function assertProblem(document: unknown, code: AgentRecipeProblemCode, path?: string): void {
  const result = validateAgentRecipe(document);
  assert.equal(result.valid, false, `expected ${code}${path ? ` at ${path}` : ''}`);
  if (result.valid) return;
  assert.ok(
    result.problems.some((problem) => problem.code === code && (path === undefined || problem.path === path)),
    `expected ${code}${path ? ` at ${path}` : ''}, got ${JSON.stringify(result.problems)}`,
  );
}

function withDoc(base: () => Doc, change: (doc: Doc) => void): Doc {
  const doc = base();
  change(doc);
  return doc;
}

const ads = (change: (doc: Doc) => void) => withDoc(adsRecipe, change);
const support = (change: (doc: ReturnType<typeof supportRecipe>) => void) => {
  const doc = supportRecipe();
  change(doc);
  return doc;
};

test('both sample recipes are valid documents', () => {
  for (const document of [adsRecipe(), supportRecipe()]) {
    const result = validateAgentRecipe(document);
    assert.deepEqual(result.valid ? [] : result.problems, []);
  }
});

test('a Meta Ads style recipe compiles to the exact Agent and waiting setup', () => {
  const result = compiled(adsInput({ target_cost: 30.5, market: 'eu', report_time: '07:30', weekly_on: false, focus: '  ' }));
  assert.deepEqual(result, {
    agent: {
      name: 'Spend Watch',
      handle: 'ad-spend-watch',
      avatar: DEFAULT_AGENT_AVATAR_NAMES[0],
      description: 'Watches ad spend against a target and flags drift.',
      instructions: [
        'You watch paid social spend for Northwind Traders and post in #paid-social.',
        'Your name is Spend Watch.',
        'Flag any ad set whose cost per result is above 30.5 in the EU market.',
        // A schedule's time is substituted even when the member turned that schedule off.
        'The daily report goes out at 7:30 AM; the weekly review at 8:00 AM.',
        'Focus on prospecting campaigns.',
      ].join('\n'),
      skills: [{
        name: 'spend-report',
        description: 'How to write the daily spend report.',
        instructions: 'Lead with total spend, then the three ad sets furthest above 30.5.',
      }],
      enabled: true,
      editPolicy: 'creator_and_admins',
      unplacedDmAccess: 'creator_only',
    },
    pendingSetup: {
      version: 1,
      channelId: 'C0TESTCHAN',
      services: [{ service: 'meta-ads', required: true }],
      schedules: [{
        key: 'daily_report',
        name: 'Daily spend report',
        task: 'Report yesterday\'s spend against 30.5 for EU.',
        cron: '30 7 * * *',
        timezone: 'America/New_York',
        post: 'always',
        services: ['meta-ads'],
      }],
    },
  });
});

test('a support-answers style recipe compiles with defaults, a skill turned off, and no Channel', () => {
  const result = compiled(supportInput({ product: '  Orbit Notes  ', tone: 'brief', triage_on: false }));
  assert.deepEqual(result, {
    agent: {
      name: 'Help Desk',
      handle: 'help-desk-answers',
      avatar: DEFAULT_AGENT_AVATAR_NAMES[1],
      instructions: [
        'You answer customer questions about Orbit Notes for Northwind Traders.',
        'When a question needs a person, tell the customer to write to support@example.com.',
        'Write in a brief and direct tone.',
      ].join('\n'),
      skills: [{ name: 'refund-policy', description: 'The refund rules to quote.', instructions: 'Quote the refund policy for Orbit Notes exactly.' }],
      enabled: true,
      editPolicy: 'creator_and_admins',
      unplacedDmAccess: 'creator_only',
    },
    pendingSetup: {
      version: 1,
      services: [{ service: 'zendesk', required: true }, { service: 'notion-managed', required: false }],
      schedules: [],
    },
  });
  // An absent optional field stays absent; it is never written as an empty string.
  assert.equal(Object.hasOwn(result.agent, 'description'), false);
  assert.equal(Object.hasOwn(result.pendingSetup, 'channelId'), false);
});

test('defaults fill missing answers, and every default is a complete value', () => {
  const result = compiled(adsInput());
  assert.match(result.agent.instructions, /above 25 in the US market/);
  assert.match(result.agent.instructions, /goes out at 9:00 AM; the weekly review at 8:00 AM/);
  assert.deepEqual(result.pendingSetup.schedules.map(({ key, cron }) => [key, cron]), [
    ['daily_report', '0 9 * * *'],
    ['weekly_review', '0 8 * * 1'],
  ]);
});

test('numbers are substituted as plain decimals, never grouped or in exponent form', () => {
  const wide = (doc: Doc) => {
    const question = doc.questions[0]!;
    Object.assign(question, { min: -1e22, max: 1e22 });
  };
  for (const [answer, text] of [[1e21, '1000000000000000000000'], [0.0000005, '0.0000005'], [-1234567.25, '-1234567.25'], [0, '0']] as const) {
    const result = compiled({ ...adsInput({ target_cost: answer }), document: ads(wide) });
    assert.ok(result.agent.instructions.includes(`above ${text} in`), `${answer} became ${result.agent.instructions}`);
  }
});

// Document rejections: each one a real failing input.

test('joined emoji pass; every other invisible character and half a surrogate pair are refused', () => {
  const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
  const heart = '\u2764\uFE0F';
  const flag = '\u{1F3F3}\uFE0F\u200D\u{1F308}';
  const joined = ads((doc) => {
    doc.cover.title = `Ad spend ${heart}`;
    doc.cover.description = `For the whole team ${family}.`;
    doc.agent.instructions += ` Sign off with ${flag}.`;
    doc.schedules[0]!.task += ` ${heart}`;
    doc.questions[0]!.label = `Target ${family}`;
    (doc.questions[1] as { options: Array<{ value: string }> }).options[0]!.value = `US ${flag}`;
    doc.samples[0]!.blocks[0] = { kind: 'text', text: `On plan ${heart}` };
  });
  assert.deepEqual(validateAgentRecipe(joined), { valid: true, document: joined });
  const result = compiled({ ...adsInput({ focus: `retargeting ${family} ${heart}` }, { name: `Spend Watch ${flag}` }), document: joined });
  assert.ok(result.agent.instructions.includes(`Focus on retargeting ${family} ${heart}.`));
  assert.ok(result.agent.instructions.includes(`Your name is Spend Watch ${flag}.`));
  assert.ok(result.agent.instructions.includes(`in the US ${flag} market`));

  const invisible: Array<[string, string]> = [
    ['\u200B', 'zero-width space'],
    ['\u200C', 'zero-width non-joiner'],
    ['\u2060', 'word joiner'],
    ['\uFEFF', 'byte order mark'],
    ['\u00AD', 'soft hyphen'],
    ['\u200E', 'left-to-right mark'],
    ['\u200F', 'right-to-left mark'],
    ['\u061C', 'Arabic letter mark'],
    ['\u202A', 'left-to-right embedding'],
    ['\u202B', 'right-to-left embedding'],
    ['\u202C', 'pop directional formatting'],
    ['\u202D', 'left-to-right override'],
    ['\u202E', 'right-to-left override'],
    ['\u2066', 'left-to-right isolate'],
    ['\u2067', 'right-to-left isolate'],
    ['\u2068', 'first strong isolate'],
    ['\u2069', 'pop directional isolate'],
    ['\uFE00', 'variation selector 1'],
    ['\uFE0E', 'variation selector 15'],
    ['\u{E0100}', 'variation selector 17'],
    ['\u{E0041}', 'tag letter'],
    ['\u{E007F}', 'cancel tag'],
    ['\u034F', 'combining grapheme joiner'],
    ['\u3164', 'Hangul filler'],
    ['\u115F', 'Hangul choseong filler'],
    ['\uFFA0', 'halfwidth Hangul filler'],
    ['\u180B', 'Mongolian free variation selector'],
    ['\u17B4', 'Khmer inherent vowel'],
  ];
  for (const [character, label] of invisible) {
    assertRefused(adsInput({ focus: `re${character}targeting` }), 'answers.focus', 'invisible_character');
    assertRefused(adsInput({}, { name: `Spend${character}Watch` }), 'name', 'invisible_character');
    assertRefused(adsInput({}, { channel: { id: 'C0TESTCHAN', name: `paid${character}social` } }), 'channel', 'invisible_character');
    assertProblem(ads((doc) => { doc.agent.instructions += ` Hidden${character}text.`; }), 'invisible_character', 'agent.instructions');
    assertProblem(ads((doc) => { doc.cover.title = `Ad${character}spend`; }), 'invisible_character', 'cover.title');
    assertProblem(ads((doc) => { Object.assign(doc.questions[5]!, { default: `pro${character}specting` }); }), 'invisible_character', 'questions.5.default');
    assert.match(compiled(adsInput({}, { workspaceName: `North${character}wind` })).agent.instructions, /for your workspace and/, label);
  }
  // The two that pass are not a value by themselves.
  assertRefused(supportInput({ product: '\u200D\uFE0F' }), 'answers.product', 'required');
  assertProblem(ads((doc) => { doc.cover.title = '\u200D'; }), 'required', 'cover.title');
  assertProblem(ads((doc) => { Object.assign(doc.questions[5]!, { default: '\uFE0F' }); }), 'required', 'questions.5.default');
  // Half a surrogate pair is not text.
  assertRefused(adsInput({ focus: 'retargeting \uD83D' }), 'answers.focus', 'control_character');
  assertProblem(ads((doc) => { doc.agent.instructions += ' \uDE80'; }), 'control_character', 'agent.instructions');
});

test('a connection must be a canonical catalog preset ID', () => {
  assertProblem(ads((doc) => { doc.connections[0]!.service = 'acme-crm'; }), 'not_in_catalog', 'connections.0.service');
  // An alias or a display name is refused, so the stored value has one meaning.
  assertProblem(ads((doc) => { doc.connections[0]!.service = 'facebook-ads'; }), 'not_in_catalog', 'connections.0.service');
  assertProblem(ads((doc) => { doc.connections[0]!.service = 'Meta Ads'; }), 'shape', 'connections.0.service');
  // The native Notion preset is not offered to start a fresh connection.
  assertProblem(support((doc) => { doc.connections[1]!.service = 'notion'; }), 'not_in_catalog', 'connections.1.service');
});

test('the document has no field for MCP, API, repository or imported-skill requirements, a model, or a personal note', () => {
  const mcp = { id: 'acme', displayName: 'Acme', url: 'https://mcp.example.com/mcp', transport: 'streamable-http', authMode: 'oauth', headerNames: [], enabled: true, allowedTools: [] };
  const cases: Array<[string, (doc: Doc) => void, string]> = [
    ['an MCP requirement', (doc) => { Object.assign(doc.agent, { mcpRequirements: [mcp] }); }, 'agent'],
    ['an API requirement', (doc) => { Object.assign(doc.agent, { apiRequirements: [{ id: 'acme', allowedHosts: ['api.example.com'] }] }); }, 'agent'],
    ['a repository requirement', (doc) => { Object.assign(doc.agent, { repositoryRequirements: [{ id: 'r', fullName: 'acme/app', enabled: true }] }); }, 'agent'],
    ['a skill import source', (doc) => { Object.assign(doc.agent.skills[0]!, { importSource: { repository: 'acme/skills', path: 'SKILL.md' } }); }, 'agent.skills.0'],
    ['a model', (doc) => { Object.assign(doc.agent, { model: 'anthropic/claude-test' }); }, 'agent'],
    ['a disabled Agent', (doc) => { Object.assign(doc.agent, { enabled: false }); }, 'agent'],
    ['a wider edit policy', (doc) => { Object.assign(doc.agent, { editPolicy: 'all_workspace_members' }); }, 'agent'],
    ['a recipient', (doc) => { Object.assign(doc, { recipient: 'Pat' }); }, ''],
    ['a personal note', (doc) => { Object.assign(doc.cover, { note: 'Hi Pat, this one is for you.' }); }, 'cover'],
    ['a Channel', (doc) => { Object.assign(doc, { channelId: 'C0TESTCHAN' }); }, ''],
    ['a connection policy', (doc) => { Object.assign(doc.connections[0]!, { can: ['read reports'] }); }, 'connections.0'],
  ];
  for (const [label, change, path] of cases) {
    const result = validateAgentRecipe(ads(change));
    assert.equal(result.valid, false, label);
    if (!result.valid) {
      assert.ok(result.problems.some((problem) => problem.code === 'shape' && problem.path === path), `${label}: ${JSON.stringify(result.problems)}`);
    }
  }
  assertProblem(ads((doc) => { doc.schemaVersion = 2; }), 'shape', 'schemaVersion');
  assertProblem(ads((doc) => { doc.avatar = 'not-a-default-avatar'; }), 'shape', 'avatar');
});

test('no two questions share a target, but a time and a toggle may name one schedule', () => {
  assertProblem(ads((doc) => {
    doc.questions.push({ id: 'cost_again', label: 'Cost', kind: 'text', default: 'ten', target: { to: 'placeholder', name: 'target_cost' } } as never);
  }), 'duplicate_target', 'questions.6.target');
  assertProblem(ads((doc) => {
    doc.questions.push({ id: 'report_again', label: 'Time', kind: 'time', default: { time: '09:00' }, target: { to: 'schedule.time', scheduleId: 'daily_report' } } as never);
  }), 'duplicate_target', 'questions.6.target');
  assertProblem(ads((doc) => {
    doc.questions.push({ id: 'weekly_again', label: 'Weekly', kind: 'toggle', default: false, target: { to: 'schedule.on', scheduleId: 'weekly_review' } } as never);
  }), 'duplicate_target', 'questions.6.target');
  assertProblem(support((doc) => {
    doc.questions.push({ id: 'triage_again', label: 'Triage', kind: 'toggle', default: false, target: { to: 'skill.on', skill: 'bug-triage' } } as never);
  }), 'duplicate_target', 'questions.4.target');
  // The base recipe has a time and a schedule.on question for weekly_review.
  assert.equal(validateAgentRecipe(adsRecipe()).valid, true);
});

test('each placeholder has exactly one question or is a built-in, and each placeholder question is used', () => {
  assertProblem(ads((doc) => { doc.agent.instructions += '\nStay under {{monthly_budget}}.'; }), 'unknown_placeholder', 'agent.instructions');
  assertProblem(ads((doc) => { doc.schedules[0]!.task = 'Report spend.'; doc.agent.skills[0]!.body = 'Lead with total spend.';
    doc.agent.instructions = doc.agent.instructions.replace('{{target_cost}}', 'the target'); }), 'unused_question', 'questions.0.target.name');
  assertProblem(support((doc) => { doc.agent.instructions += ' Post in {{channel_name}}.'; }), 'unknown_placeholder', 'agent.instructions');
  assertProblem(ads((doc) => {
    doc.schedules[1]!.cron = '*/30 * * * *';
    doc.questions.splice(4, 1);
  }), 'unknown_placeholder', 'agent.instructions');
  assertProblem(ads((doc) => { doc.questions[5]!.target = { to: 'placeholder', name: 'agent_name' }; }), 'reserved_placeholder', 'questions.5.target.name');
  assertProblem(ads((doc) => { doc.questions[5]!.target = { to: 'placeholder', name: 'focus_time' }; }), 'reserved_placeholder', 'questions.5.target.name');
});

test('placeholders appear only in instructions, skill text and tasks, and are well formed', () => {
  const cases: Array<[(doc: Doc) => void, string]> = [
    [(doc) => { doc.agent.name = 'Watch for {{market}}'; }, 'agent.name'],
    [(doc) => { doc.agent.description = 'Watches {{market}} spend.'; }, 'agent.description'],
    [(doc) => { doc.agent.skills[0]!.description = 'Report for {{market}}.'; }, 'agent.skills.0.description'],
    [(doc) => { doc.schedules[0]!.name = 'Spend for {{market}}'; }, 'schedules.0.name'],
    [(doc) => { doc.cover.title = 'Watch {{market}}'; }, 'cover.title'],
    [(doc) => { doc.cover.does[0] = 'Reports on {{market}}'; }, 'cover.does.0'],
    [(doc) => { doc.questions[1]!.label = 'Market for {{agent_name}}'; }, 'questions.1.label'],
  ];
  for (const [change, path] of cases) assertProblem(ads(change), 'placeholder_not_allowed', path);
  // Sample text is synthetic: no block takes a placeholder, a known one or any other `{{`.
  const sampleBlocks: Array<[unknown, string]> = [
    [{ kind: 'text', text: 'On plan for {{market}}.' }, 'text'],
    [{ kind: 'text', text: 'On plan for {{ anything.' }, 'text'],
    [{ kind: 'fields', fields: [{ label: '{{market}}', value: '$1' }] }, 'fields.0.label'],
    [{ kind: 'fields', fields: [{ label: 'Spend', value: '{{target_cost}}' }] }, 'fields.0.value'],
    [{ kind: 'fields', fields: [{ label: 'Spend', value: '$1', change: '{{market}}' }] }, 'fields.0.change'],
    [{ kind: 'table', columns: ['{{market}}'], rows: [['1']] }, 'columns.0'],
    [{ kind: 'table', columns: ['Market'], rows: [['{{market}}']] }, 'rows.0.0'],
    [{ kind: 'chart', title: '{{market}}', labels: ['Mon'], series: [{ name: 'Spend', draw: 'bar', values: [1] }] }, 'title'],
    [{ kind: 'chart', title: 'Spend', labels: ['{{market}}'], series: [{ name: 'Spend', draw: 'bar', values: [1] }] }, 'labels.0'],
    [{ kind: 'chart', title: 'Spend', labels: ['Mon'], series: [{ name: '{{market}}', draw: 'bar', values: [1] }] }, 'series.0.name'],
    [{ kind: 'approval', title: '{{agent_name}}', rows: [], actions: ['Pause'] }, 'title'],
    [{ kind: 'approval', title: 'Pause?', rows: [{ label: '{{market}}', value: 'x' }], actions: ['Pause'] }, 'rows.0.label'],
    [{ kind: 'approval', title: 'Pause?', rows: [{ label: 'Ad set', value: '{{market}}' }], actions: ['Pause'] }, 'rows.0.value'],
    [{ kind: 'approval', title: 'Pause?', rows: [], actions: ['{{market}}'] }, 'actions.0'],
  ];
  for (const [block, at] of sampleBlocks) {
    assertProblem(ads((doc) => { doc.samples[0]!.blocks[0] = block as never; }), 'placeholder_not_allowed', `samples.0.blocks.0.${at}`);
  }
  // A question only sample text would have used is unused.
  assertProblem(ads((doc) => {
    doc.questions.push({ id: 'region', label: 'Region', kind: 'text', default: 'West', target: { to: 'placeholder', name: 'region' } } as never);
  }), 'unused_question', 'questions.6.target.name');
  assertProblem(ads((doc) => { doc.handle = '{{market}}'; }), 'handle_not_canonical', 'handle');
  assertProblem(ads((doc) => { doc.agent.instructions += ' Use {{ Market }}.'; }), 'malformed_placeholder', 'agent.instructions');
  assertProblem(ads((doc) => { doc.schedules[0]!.task += ' {{{{market}}}}'; }), 'malformed_placeholder', 'schedules.0.task');
});

test('a skill needs a description of at most 1,024 characters', () => {
  assertProblem(support((doc) => { delete (doc.agent.skills[0] as { description?: string }).description; }), 'shape', 'agent.skills.0.description');
  assertProblem(support((doc) => { doc.agent.skills[0]!.description = ''; }), 'required', 'agent.skills.0.description');
  assertProblem(support((doc) => { doc.agent.skills[0]!.description = '  \n '; }), 'required', 'agent.skills.0.description');
  assertProblem(support((doc) => { doc.agent.skills[0]!.description = 'x'.repeat(1_025); }), 'too_long', 'agent.skills.0.description');
  assert.equal(validateAgentRecipe(support((doc) => { doc.agent.skills[0]!.description = 'x'.repeat(1_024); })).valid, true);
});

test('references, IDs, defaults and sample shapes are checked', () => {
  assertProblem(ads((doc) => { doc.schedules[0]!.services = ['linear']; }), 'unknown_reference', 'schedules.0.services.0');
  assertProblem(ads((doc) => { doc.samples[0]!.scheduleId = 'monthly'; }), 'unknown_reference', 'samples.0.scheduleId');
  assertProblem(ads((doc) => { doc.questions[3]!.target = { to: 'schedule.on', scheduleId: 'monthly' }; }), 'unknown_reference', 'questions.3.target.scheduleId');
  assertProblem(support((doc) => { doc.questions[3]!.target = { to: 'skill.on', skill: 'escalation' }; }), 'unknown_reference', 'questions.3.target.skill');
  assertProblem(ads((doc) => { doc.questions[5]!.id = 'market'; }), 'duplicate_id', 'questions.5');
  assertProblem(ads((doc) => { doc.schedules[1]!.id = 'daily_report'; }), 'duplicate_id', 'schedules.1');
  assertProblem(ads((doc) => { Object.assign(doc.questions[1]!, { default: 'apac' }); }), 'default_invalid', 'questions.1.default');
  assertProblem(ads((doc) => { Object.assign(doc.questions[0]!, { default: 2000 }); }), 'default_invalid', 'questions.0.default');
  assertProblem(ads((doc) => { Object.assign(doc.questions[0]!, { min: 10, max: 5, default: 7 }); }), 'default_invalid', 'questions.0.min');
  assertProblem(ads((doc) => { doc.samples[0]!.blocks[2] = { kind: 'chart', title: 'Spend', labels: ['Mon', 'Tue'], series: [{ name: 'Spend', draw: 'bar', values: [1] }] }; }),
    'sample_shape', 'samples.0.blocks.2.series');
  assertProblem(support((doc) => { doc.samples[0]!.blocks[1] = { kind: 'table', columns: ['A', 'B'], rows: [['only one']] }; }), 'sample_shape', 'samples.0.blocks.1.rows');
});

test('a time question targets only a one-minute, one-hour schedule, with a matching default', () => {
  assertProblem(ads((doc) => { doc.schedules[0]!.cron = '*/30 * * * *'; }), 'time_target', 'questions.2.target.scheduleId');
  assertProblem(ads((doc) => { doc.schedules[0]!.cron = '0 9 * * 1-5'; }), 'time_target', 'questions.2.target.scheduleId');
  assertProblem(ads((doc) => { doc.schedules[0]!.cron = '0 09 * * *'; }), 'time_target', 'questions.2.target.scheduleId');
  assertProblem(ads((doc) => { Object.assign(doc.questions[2]!, { default: { time: '10:00' } }); }), 'time_target', 'questions.2.default');
  // A weekday is asked only when the cron has one.
  assertProblem(ads((doc) => { Object.assign(doc.questions[2]!, { default: { time: '09:00', weekday: 1 } }); }), 'time_target', 'questions.2.default');
  assertProblem(ads((doc) => { Object.assign(doc.questions[4]!, { default: { time: '08:00' } }); }), 'time_target', 'questions.4.default');
  assertProblem(ads((doc) => { Object.assign(doc.questions[2]!, { default: { time: '9:00' } }); }), 'shape', 'questions.2.default.time');
});

test('a cron is a canonical five-field expression', () => {
  assertProblem(ads((doc) => { doc.schedules[1]!.cron = '0  8 * * mon'; doc.questions.splice(4, 1); doc.agent.instructions = doc.agent.instructions.replace('{{weekly_review_time}}', 'Monday'); }),
    'cron_invalid', 'schedules.1.cron');
  assertProblem(ads((doc) => { doc.schedules[1]!.cron = '@daily'; }), 'cron_invalid', 'schedules.1.cron');
});

test('a substituted value in the document is one clean line', () => {
  assertProblem(ads((doc) => { (doc.questions[1] as { options: Array<{ value: string }> }).options[0]!.value = '<!here>'; }), 'angle_bracket', 'questions.1.options.0.value');
  assertProblem(ads((doc) => { (doc.questions[1] as { options: Array<{ value: string }> }).options[0]!.value = '@growth-team'; }), 'mention', 'questions.1.options.0.value');
  assertProblem(ads((doc) => { Object.assign(doc.questions[5]!, { default: 'see {{market}}' }); }), 'placeholder_not_allowed', 'questions.5.default');
  assertProblem(ads((doc) => { Object.assign(doc.questions[5]!, { default: 'two\nlines' }); }), 'not_one_line', 'questions.5.default');
  assertProblem(ads((doc) => { Object.assign(doc.questions[5]!, { default: ' padded' }); }), 'required', 'questions.5.default');
});

test('every string is checked for control, invisible, and sensitive content', () => {
  const slack = (letter: string) => `${letter}0${'ABCD1234'}`;
  const stripe = ['sk', 'live', 'abcdefgh12345678'].join('_');
  const slackToken = ['xoxb', '1234567890', 'abcdefghijklmnop'].join('-');
  const cases: Array<[(doc: Doc) => void, AgentRecipeProblemCode, string]> = [
    [(doc) => { doc.cover.title = 'Ad\u0007 spend'; }, 'control_character', 'cover.title'],
    [(doc) => { doc.agent.instructions += '\u0085'; }, 'control_character', 'agent.instructions'],
    [(doc) => { doc.cover.description = 'Daily\u200B check.'; }, 'invisible_character', 'cover.description'],
    [(doc) => { doc.agent.instructions += ' Right-to-left \u202E override.'; }, 'invisible_character', 'agent.instructions'],
    [(doc) => { doc.agent.instructions += ` Post to ${slack('C')}.`; }, 'sensitive_content', 'agent.instructions'],
    [(doc) => { doc.schedules[0]!.task += ` Mention ${slack('U')}.`; }, 'sensitive_content', 'schedules.0.task'],
    [(doc) => { doc.agent.skills[0]!.body += ` Use ${stripe}.`; }, 'sensitive_content', 'agent.skills.0.body'],
    [(doc) => { doc.agent.instructions += ` Token ${slackToken}.`; }, 'sensitive_content', 'agent.instructions'],
    [(doc) => { doc.cover.does[1] = `Runs for ${'inst'}_northwind01`; }, 'sensitive_content', 'cover.does.1'],
    [(doc) => { doc.agent.instructions += ` Use EAA${'B'.repeat(24)}.`; }, 'sensitive_content', 'agent.instructions'],
    [(doc) => { doc.samples[0]!.blocks[0] = { kind: 'text', text: `Shop key shpat_${'a1'.repeat(10)}` }; }, 'sensitive_content', 'samples.0.blocks.0.text'],
    [(doc) => { doc.cover.title = 'Two\nlines'; }, 'not_one_line', 'cover.title'],
  ];
  for (const [change, code, path] of cases) assertProblem(ads(change), code, path);
  // A Slack ID split by a character that may stay is still one.
  assertProblem(ads((doc) => { doc.agent.instructions += ` Post to C0\u200D${'ABCD1234'}.`; }), 'sensitive_content', 'agent.instructions');
  // Ordinary words in capitals are not Slack IDs.
  assert.equal(validateAgentRecipe(ads((doc) => { doc.agent.instructions += ' Report CUSTOMERS and REVENUE.'; })).valid, true);
});

test('size caps hold for fields, lists, and the whole document', () => {
  assertProblem(ads((doc) => { doc.cover.title = 'x'.repeat(81); }), 'too_long', 'cover.title');
  assertProblem(ads((doc) => { doc.cover.description = 'x'.repeat(301); }), 'too_long', 'cover.description');
  assertProblem(ads((doc) => { doc.cover.does = Array.from({ length: 6 }, (_, index) => `Line ${index}`); }), 'shape', 'cover.does');
  assertProblem(ads((doc) => { doc.cover.does[0] = 'x'.repeat(161); }), 'too_long', 'cover.does.0');
  assertProblem(ads((doc) => { doc.agent.instructions = `{{focus}} {{target_cost}} {{market}} ${'x'.repeat(100_000)}`; }), 'too_long', 'agent.instructions');
  assertProblem(ads((doc) => { doc.schedules[0]!.name = 'x'.repeat(81); }), 'too_long', 'schedules.0.name');
  assertProblem(ads((doc) => { doc.schedules[1]!.task = 'é'.repeat(4_097); }), 'too_long', 'schedules.1.task');
  assertProblem(ads((doc) => { doc.agent.name = 'x'.repeat(241); }), 'too_long', 'agent.name');
  assertProblem(ads((doc) => {
    doc.questions.push(...Array.from({ length: 7 }, (_, index) => ({
      id: `extra_${index}`, label: 'Extra', kind: 'toggle', default: true, target: { to: 'skill.on', skill: 'spend-report' },
    }) as never));
  }), 'shape', 'questions');
  assertProblem(ads((doc) => { doc.schedules.push(...Array.from({ length: 4 }, (_, index) => ({ ...doc.schedules[1]!, id: `extra_${index}` }))); }), 'shape', 'schedules');
  assertProblem(ads((doc) => { doc.samples[0]!.blocks.push(...Array.from({ length: 3 }, () => ({ kind: 'text', text: 'More.' }) as never)); }), 'shape', 'samples.0.blocks');
  assertProblem(ads((doc) => { doc.samples[0]!.blocks[2] = { kind: 'chart', title: 'Spend', labels: ['Mon'], series: [1, 2, 3].map((n) => ({ name: `S${n}`, draw: 'bar', values: [n] })) }; }),
    'shape', 'samples.0.blocks.2.series');
  assertProblem(support((doc) => { doc.samples[0]!.blocks[1] = { kind: 'table', columns: Array.from({ length: 7 }, (_, n) => `C${n}`), rows: [Array.from({ length: 7 }, () => 'v')] }; }),
    'shape', 'samples.0.blocks.1.columns');
  // The whole document, as canonical JSON, under 256 KB.
  assertProblem(ads((doc) => {
    doc.agent.skills.push(...Array.from({ length: 3 }, (_, index) => ({ name: `bulk-${index}`, description: 'Bulk.', body: 'x'.repeat(90_000) })));
  }), 'too_large', '');
});

test('a template that forms a Slack mention or control sequence with any value is refused', () => {
  // A template that ends in `<@` before a placeholder.
  assertProblem(ads((doc) => { doc.agent.instructions += ' Thank <@{{focus}}> for the brief.'; }), 'forms_mention', 'agent.instructions');
  assertProblem(ads((doc) => { doc.schedules[0]!.task += ' Then ping @{{focus}}.'; }), 'forms_mention', 'schedules.0.task');
  assertProblem(ads((doc) => { doc.agent.skills[0]!.body += ' Link <https://{{focus}}|the brief>.'; }), 'forms_mention', 'agent.skills.0.body');
  // A choice value that ends a word lets the template's `@here` ring.
  assertProblem(ads((doc) => {
    (doc.questions[1] as { options: Array<{ value: string }> }).options[1]!.value = 'EU.';
    doc.agent.instructions += ' Summary for {{market}}@here.';
  }), 'forms_mention', 'agent.instructions');
  // Comparisons with spaces form no sequence.
  assert.equal(validateAgentRecipe(ads((doc) => { doc.agent.instructions += ' Alert when spend < {{target_cost}} and ROAS > 2.'; })).valid, true);
});

// Answer refusals at compile.

test('every Slack sequence is refused as a text answer', () => {
  const sequences: Array<[string, string]> = [
    [`<@U0${'ABCD1234'}>`, 'angle_bracket'],
    [`<#C0${'ABCD1234'}>`, 'angle_bracket'],
    [`<!subteam^S0${'ABCD1234'}>`, 'angle_bracket'],
    ['<!channel>', 'angle_bracket'],
    ['<!here>', 'angle_bracket'],
    ['<!everyone>', 'angle_bracket'],
    ['@here', 'mention'],
    ['@channel', 'mention'],
    ['ask @billing-bot', 'mention'],
    ['(@growth)', 'mention'],
    ['_@here_', 'mention'],
  ];
  for (const [answer, reason] of sequences) assertRefused(adsInput({ focus: answer }), 'answers.focus', reason);
  assert.equal(compileAgentRecipe(supportInput({ product: 'Orbit', escalation: 'ops@example.com' })).ok, true);
});

test('text answers are one clean line without placeholders', () => {
  assertRefused(adsInput({ focus: '{{market}}' }), 'answers.focus', 'placeholder');
  assertRefused(adsInput({ focus: 'two\nlines' }), 'answers.focus', 'not_one_line');
  assertRefused(adsInput({ focus: 'tab\there' }), 'answers.focus', 'control_character');
  assertRefused(adsInput({ focus: 'zero\u200Bwidth' }), 'answers.focus', 'invisible_character');
  assertRefused(adsInput({ focus: 'x'.repeat(201) }), 'answers.focus', 'too_long');
  assertRefused(adsInput({ focus: `ping U0${'ABCD1234'}` }), 'answers.focus', 'sensitive');
  assert.equal(compileAgentRecipe(adsInput({ focus: 'x'.repeat(200) })).ok, true);
  assert.equal(compileAgentRecipe(adsInput({ focus: '🚀 launch week' })).ok, true);
});

test('present and invalid answers are refused, never replaced by a default', () => {
  assertRefused(adsInput({ budget: 10 }), 'answers.budget', 'unknown');
  assertRefused(adsInput({ target_cost: 1001 }), 'answers.target_cost', 'invalid');
  assertRefused(adsInput({ target_cost: '30' }), 'answers.target_cost', 'invalid');
  assertRefused(adsInput({ target_cost: Number.NaN }), 'answers.target_cost', 'invalid');
  assertRefused(adsInput({ market: 'apac' }), 'answers.market', 'invalid');
  assertRefused(adsInput({ report_time: '9:30' }), 'answers.report_time', 'invalid');
  assertRefused(adsInput({ report_time: '24:00' }), 'answers.report_time', 'invalid');
  // A weekday is asked only when the cron has one, and then it is part of the answer.
  assertRefused(adsInput({ report_time: '09:30 1' }), 'answers.report_time', 'invalid');
  assertRefused(adsInput({ weekly_time: '08:00' }), 'answers.weekly_time', 'invalid');
  assertRefused(adsInput({ weekly_on: 'yes' }), 'answers.weekly_on', 'invalid');
  assertRefused(adsInput({ focus: 7 }), 'answers.focus', 'invalid');
  // A text question without a default is required, and the refusal names it.
  assertRefused(supportInput({}), 'answers.product', 'required');
  assertRefused(supportInput({ product: '   ' }), 'answers.product', 'required');
  assertRefused(adsInput({ focus: 'x'.repeat(AGENT_RECIPE_LIMITS.answersBytes) }), 'answers', 'too_large');
});

test('the name, avatar, Channel, and time zone are checked', () => {
  // The ads recipe substitutes {{agent_name}}, so the name passes the value rules.
  assertRefused(adsInput({}, { name: 'Spend <!channel>' }), 'name', 'angle_bracket');
  assertRefused(adsInput({}, { name: '@here watcher' }), 'name', 'mention');
  assertRefused(adsInput({}, { name: '   ' }), 'name', 'required');
  assertRefused(adsInput({}, { name: 'x'.repeat(241) }), 'name', 'too_long');
  // The support recipe does not, so only create_agent's rules apply.
  assert.equal(compileAgentRecipe(supportInput(undefined, { name: 'Help <desk>' })).ok, true);
  // A name or a handle Chickpea keeps for itself, by the store's own rule: a review never passes what Create refuses.
  for (const name of ['Chickpea', ' chickpea ', 'Chick-Pea', 'C.h.i.c.k.p.e.a', '\uff23hickpea']) {
    assertRefused(adsInput({}, { name }), 'name', 'invalid');
    assertRefused(supportInput(undefined, { name }), 'name', 'invalid');
  }
  assert.equal(compileAgentRecipe(adsInput({}, { name: 'Chickpea Reports' })).ok, true);
  assertRefused({ ...adsInput(), document: { ...adsRecipe(), handle: 'chick-pea' } }, 'document', 'invalid');
  assertRefused(adsInput({}, { avatar: 'unknown' }), 'avatar', 'invalid');

  const { channel: _channel, ...withoutChannel } = adsInput();
  assertRefused(withoutChannel, 'channel', 'required');
  assertRefused(supportInput(undefined, { channel: { id: 'C0TESTCHAN', name: 'support' } }), 'channel', 'not_asked');
  assertRefused(adsInput({}, { channel: { id: 'C0TESTCHAN', name: 'paid <social>' } }), 'channel', 'angle_bracket');
  assertRefused(adsInput({}, { channel: { id: 'not-an-id', name: 'paid-social' } }), 'channel', 'invalid');

  for (const zone of ['Mars/Base', 'UTC+1', 'America/New_York ', '', `America/${'x'.repeat(130)}`, 42, undefined]) {
    assertRefused(adsInput({}, { timeZone: zone as string }), 'timeZone', 'invalid');
  }
  assert.equal(compiled(adsInput({}, { timeZone: 'UTC' })).pendingSetup.schedules[0]?.timezone, 'UTC');
});

test('a workspace name that fails the value rules becomes "your workspace"', () => {
  for (const workspaceName of ['<!channel> HQ', '@here', 'two\nlines', '']) {
    const result = compiled(adsInput({}, { workspaceName }));
    assert.match(result.agent.instructions, /^You watch paid social spend for your workspace and post/);
  }
});

test('a value that forms a live sequence with the template is refused', () => {
  // The template alone is fine; an answer ending in punctuation makes its `@here` ring.
  const document = ads((doc) => { doc.agent.instructions += ' Close with {{focus}}@here.'; });
  assert.equal(validateAgentRecipe(document).valid, true);
  assert.equal(compileAgentRecipe({ ...adsInput({ focus: 'campaigns' }), document }).ok, true);
  assertRefused({ ...adsInput({ focus: 'campaigns.' }), document }, 'answers.focus', 'forms_mention');
  assertRefused({ ...adsInput({ focus: 'campaigns (' }), document }, 'answers.focus', 'forms_mention');
});

test('substitution makes one pass and never scans a value again', () => {
  // `{{greeting}}` ends in `{`, so the output spells `{{agent_name}}`; one pass leaves it, and compile refuses.
  const document = ads((doc) => {
    doc.questions.push({ id: 'greeting', label: 'Greeting', kind: 'text', default: 'Hello', target: { to: 'placeholder', name: 'greeting' } } as never);
    doc.agent.instructions += '\n{{greeting}}{agent_name}} says hi.';
  });
  assert.equal(validateAgentRecipe(document).valid, true);
  const result = compileAgentRecipe({ ...adsInput({ greeting: 'Hi {' }), document });
  assert.deepEqual(result, { ok: false, refusals: [{ input: 'answers.greeting', reason: 'placeholder' }] });
  // Two values that meet to spell another question's placeholder never fill it either.
  const joined = ads((doc) => {
    doc.questions.push(
      { id: 'left', label: 'Left', kind: 'text', default: 'a', target: { to: 'placeholder', name: 'left' } } as never,
      { id: 'right', label: 'Right', kind: 'text', default: 'b', target: { to: 'placeholder', name: 'right' } } as never,
    );
    doc.agent.instructions += '\n{{left}}{{right}}';
  });
  const spelled = compileAgentRecipe({ ...adsInput({ left: 'x {', right: '{focus}} y', focus: 'SECRET SAUCE' }), document: joined });
  assert.equal(spelled.ok, false);
  assert.ok(!JSON.stringify(spelled).includes('SECRET SAUCE'));
  // Without the brace, the same values compile as written, with no further substitution.
  const plain = compiled({ ...adsInput({ left: 'x', right: '{focus}} y', focus: 'SECRET SAUCE' }), document: joined });
  assert.ok(plain.agent.instructions.endsWith('\nx{focus}} y'));
});

test('the compiled result passes create_agent and the stored schedule limits after substitution', () => {
  // A task under 8,192 bytes as written, over it with a 150-character answer.
  const longTask = ads((doc) => { doc.schedules[0]!.task = `${'x'.repeat(8_100)} {{focus}}`; });
  assert.equal(validateAgentRecipe(longTask).valid, true);
  assert.equal(compileAgentRecipe({ ...adsInput({ focus: 'y'.repeat(80) }), document: longTask }).ok, true);
  assertRefused({ ...adsInput({ focus: 'y'.repeat(150) }), document: longTask }, 'schedules.daily_report', 'exceeds_limit');
  // Instructions under 100,000 characters as written, over them with the answer.
  const longInstructions = ads((doc) => { doc.agent.instructions = `${doc.agent.instructions}\n${'x'.repeat(100_000 - doc.agent.instructions.length - 1)}`; });
  assert.equal(validateAgentRecipe(longInstructions).valid, true);
  assertRefused({ ...adsInput({ focus: 'y'.repeat(150) }), document: longInstructions }, 'agent', 'exceeds_limit');
  // A cron the routine store refuses as too frequent.
  const frequent = ads((doc) => { doc.schedules[1]!.cron = '*/1 * * * *'; doc.questions.splice(4, 1);
    doc.agent.instructions = doc.agent.instructions.replace('{{weekly_review_time}}', 'Monday'); });
  assert.equal(validateAgentRecipe(frequent).valid, true);
  assertRefused({ ...adsInput(), document: frequent }, 'schedules.weekly_review', 'exceeds_limit');
  // An invalid document is never compiled.
  const invalid = compileAgentRecipe({ ...adsInput(), document: ads((doc) => { doc.connections[0]!.service = 'acme-crm'; }) });
  assert.equal(invalid.ok, false);
  assert.ok(!invalid.ok && invalid.refusals[0]?.input === 'document' && invalid.problems?.[0]?.code === 'not_in_catalog');
});

test('allowed answers compile to text the reply path leaves without a live mention', () => {
  const live = new Map([['billing-bot', 'S0AGENTGRP'], ['example', 'S0AGENTEXM']]);
  const result = compiled(supportInput({ product: 'Orbit Notes (v2)', escalation: 'ops@example.com', tone: 'warm' }));
  const ads = compiled(adsInput({ focus: 'billing-bot campaigns, then retargeting', market: 'eu' }));
  const texts = [
    result.agent.instructions,
    ...result.agent.skills.map(({ instructions }) => instructions),
    ads.agent.instructions,
    ...ads.pendingSetup.schedules.map(({ task }) => task),
  ];
  for (const text of texts) {
    const replied = canonicalSlackMarkdownText(text, live);
    assert.equal(neutralizeSlackBroadcastMentions(text, live), text, 'nothing to neutralize or link');
    assert.doesNotMatch(replied, /<[@#!]/);
    assert.doesNotMatch(replied, /(?<![\p{L}\p{N}]_*)@(?:here|channel|everyone|billing-bot|example)\b/u);
  }
});

// Digests.

test('digests are canonical, stable, and change with what they cover', () => {
  const document = adsRecipe();
  const reordered = Object.fromEntries(Object.entries(structuredClone(document)).reverse()) as Doc;
  reordered.agent = Object.fromEntries(Object.entries(reordered.agent).reverse()) as Doc['agent'];
  assert.equal(agentRecipeDigest(document as never), agentRecipeDigest(reordered as never));
  assert.notEqual(agentRecipeDigest(document as never), agentRecipeDigest(ads((doc) => { doc.cover.title = 'Ad spend watcher'; }) as never));
  assert.match(agentRecipeDigest(document as never), /^[a-f0-9]{64}$/);

  const first = compileAgentRecipe(adsInput({ focus: 'retargeting', target_cost: 30 }));
  const again = compileAgentRecipe({ ...adsInput({ target_cost: 30, focus: '  retargeting ' }), document: reordered });
  assert.ok(first.ok && again.ok);
  // Trimmed text and key order do not change either digest.
  assert.equal(first.answersDigest, again.answersDigest);
  assert.equal(first.compiledDigest, again.compiledDigest);
  // An empty text answer is a missing one.
  const empty = compileAgentRecipe(adsInput({ focus: '' }));
  const missing = compileAgentRecipe(adsInput({}));
  assert.ok(empty.ok && missing.ok);
  assert.equal(empty.answersDigest, missing.answersDigest);

  const changes: AgentRecipeCompileInput[] = [
    adsInput({ focus: 'prospecting', target_cost: 30 }),
    adsInput({ focus: 'retargeting', target_cost: 30 }, { timeZone: 'America/Chicago' }),
    adsInput({ focus: 'retargeting', target_cost: 30 }, { name: 'Spend Watch 2' }),
    adsInput({ focus: 'retargeting', target_cost: 30 }, { channel: { id: 'C0OTHERCHN', name: 'paid-social' } }),
  ];
  for (const input of changes) {
    const other = compileAgentRecipe(input);
    assert.ok(other.ok);
    assert.notEqual(other.answersDigest, first.answersDigest);
    assert.notEqual(other.compiledDigest, first.compiledDigest);
  }
  // The answers digest covers the answers, not the document; the compiled digest covers what Create runs.
  const retitled = compileAgentRecipe({ ...adsInput({ focus: 'retargeting', target_cost: 30 }), document: ads((doc) => { doc.cover.title = 'Retitled'; }) });
  assert.ok(retitled.ok);
  assert.equal(retitled.answersDigest, first.answersDigest);
  assert.equal(retitled.compiledDigest, first.compiledDigest);

  // Keys are ordered by code unit, never by the host's locale: `1` before `_`, and `aa` before `ab`.
  const ordered = '{"answers":{"a1":2,"a_b":1,"aab":3,"ab":4},"avatar":"x","channelId":"C0TESTCHAN","name":"N","timeZone":"UTC"}';
  assert.equal(
    agentRecipeAnswersDigest({ timeZone: 'UTC', name: 'N', channelId: 'C0TESTCHAN', avatar: 'x', answers: { ab: 4, a_b: 1, aab: 3, a1: 2 } }),
    createHash('sha256').update(`chickpea.agent-recipe.answers.v1\n${ordered}`).digest('hex'),
  );

  // Pinned, so a change to the digest's input or encoding is deliberate.
  assert.deepEqual({ document: agentRecipeDigest(supportRecipe() as never), answers: first.answersDigest, compiled: first.compiledDigest }, PINNED_DIGESTS);
});

const PINNED_DIGESTS = {
  document: '3230069361cbe2003a6e5a5d4be4a4436a5ea2ba83e0eb441e0eb40a01178752',
  answers: '20f2297f96944bd3458ffcf510e34a7135431cc8598383fc11662ce03bf9a9e2',
  compiled: 'fbb7f6b9d2f9162e776151c98a9a03dff48c37383a26d3c836c67aca9b28da89',
};

// Time zones and daylight saving.

test('a time zone is any zone the runtime accepts, kept and compared by its resolved name', () => {
  assert.equal(resolveRecipeTimeZone('UTC'), 'UTC');
  assert.equal(resolveRecipeTimeZone('America/New_York'), 'America/New_York');
  assert.equal(resolveRecipeTimeZone('america/new_york'), 'America/New_York');
  assert.equal(resolveRecipeTimeZone('US/Eastern'), 'America/New_York');
  for (const zone of ['UTC', 'America/New_York', 'US/Eastern', 'Asia/Kolkata', 'Asia/Calcutta', 'Europe/Kyiv', 'Europe/Kiev']) {
    assert.equal(isRecipeTimeZone(zone), true, zone);
    // A resolved name resolves to itself, so storing it loses nothing.
    assert.equal(resolveRecipeTimeZone(resolveRecipeTimeZone(zone)), resolveRecipeTimeZone(zone), zone);
  }
  for (const zone of ['Mars/Base', 'GMT+1', 'UTC+1', 'New York', ' UTC', '', `Etc/${'x'.repeat(130)}`, 42, null, undefined]) {
    assert.equal(isRecipeTimeZone(zone), false, String(zone));
    assert.equal(resolveRecipeTimeZone(zone), undefined, String(zone));
  }

  // A legacy and a canonical spelling of one zone are one value: the same stored name and the same digests.
  for (const [one, other] of [['Asia/Kolkata', 'Asia/Calcutta'], ['Europe/Kyiv', 'Europe/Kiev'], ['US/Eastern', 'America/New_York'], ['america/chicago', 'America/Chicago']] as const) {
    const first = compileAgentRecipe(adsInput({}, { timeZone: one }));
    const second = compileAgentRecipe(adsInput({}, { timeZone: other }));
    assert.ok(first.ok && second.ok, `${one} and ${other}`);
    const stored = first.compiled.pendingSetup.schedules.map(({ timezone }) => timezone);
    assert.deepEqual(stored, [resolveRecipeTimeZone(one), resolveRecipeTimeZone(one)]);
    assert.deepEqual(second.compiled.pendingSetup.schedules.map(({ timezone }) => timezone), stored);
    assert.equal(first.answersDigest, second.answersDigest);
    assert.equal(first.compiledDigest, second.compiledDigest);
    const digest = (timeZone: string) => agentRecipeAnswersDigest({ answers: {}, name: 'N', avatar: 'a', timeZone });
    assert.equal(digest(one), digest(other));
  }
  // Two zones stay two values.
  const eastern = compileAgentRecipe(adsInput({}, { timeZone: 'America/New_York' }));
  const central = compileAgentRecipe(adsInput({}, { timeZone: 'America/Chicago' }));
  assert.ok(eastern.ok && central.ok);
  assert.notEqual(eastern.answersDigest, central.answersDigest);

  const zones = recipeTimeZones();
  assert.equal(zones[0], 'UTC');
  assert.equal(new Set(zones).size, zones.length);
  // The list holds resolved names only, so a choice from it is stored as shown.
  for (const zone of zones) assert.equal(resolveRecipeTimeZone(zone), zone);
  assert.equal(initialRecipeTimeZone(undefined), 'UTC');
  assert.equal(initialRecipeTimeZone('Mars/Base'), 'UTC');
  assert.equal(initialRecipeTimeZone('America/New_York'), 'America/New_York');
  assert.equal(initialRecipeTimeZone('US/Eastern'), 'America/New_York');
  assert.ok(zones.includes(initialRecipeTimeZone('Asia/Kolkata')));
  assert.equal(initialRecipeTimeZone('Asia/Kolkata'), resolveRecipeTimeZone('Asia/Calcutta'));
});

test('daily and weekly schedules keep local time across both daylight saving changes', () => {
  // America/New_York, 2027: clocks skip 02:00-03:00 on Sunday March 14 and repeat 01:00-02:00 on Sunday November 7.
  const result = compiled(adsInput({ report_time: '02:30', weekly_time: '01:30 0' }));
  const [daily, weekly] = result.pendingSetup.schedules;
  assert.deepEqual([daily?.cron, weekly?.cron, daily?.timezone], ['30 2 * * *', '30 1 * * 0', 'America/New_York']);
  const runs = (cron: string, from: number, count: number) => {
    const projection = normalizeRoutineSchedule(cron, 'America/New_York', from);
    const at = [projection.nextRunAt];
    while (at.length < count) at.push(nextRoutineOccurrence(projection.scheduleJson, 'America/New_York', at.at(-1)!));
    return at.map((time) => new Date(time).toISOString());
  };
  // Spring: 02:30 does not exist on March 14, so it runs at 03:30, the same instant as 02:30 the day before.
  assert.deepEqual(runs(daily!.cron, Date.UTC(2027, 2, 12, 12), 3), ['2027-03-13T07:30:00.000Z', '2027-03-14T07:30:00.000Z', '2027-03-15T06:30:00.000Z']);
  assert.deepEqual(runs(weekly!.cron, Date.UTC(2027, 2, 1), 3), ['2027-03-07T06:30:00.000Z', '2027-03-14T06:30:00.000Z', '2027-03-21T05:30:00.000Z']);
  // Autumn: 01:30 happens twice on November 7 and runs once, at the first.
  assert.deepEqual(runs(daily!.cron, Date.UTC(2027, 10, 5, 12), 3), ['2027-11-06T06:30:00.000Z', '2027-11-07T07:30:00.000Z', '2027-11-08T07:30:00.000Z']);
  assert.deepEqual(runs(weekly!.cron, Date.UTC(2027, 9, 25), 3), ['2027-10-31T05:30:00.000Z', '2027-11-07T05:30:00.000Z', '2027-11-14T06:30:00.000Z']);
});

// Enforced connection facts.

test('connection facts come only from the catalog preset policy', () => {
  assert.deepEqual(enforcedConnectionFacts('meta-ads'), {
    service: 'meta-ads',
    name: 'Meta Ads',
    description: getConnectorPreset('meta-ads')!.description,
    oauthScopes: { requested: ['ads_mcp_management', 'ads_read'], whenEditing: ['ads_mcp_management', 'ads_management'] },
    toolsReviewed: true,
  });
  assert.deepEqual(enforcedConnectionFacts('zendesk'), {
    service: 'zendesk',
    name: 'Zendesk',
    description: getConnectorPreset('zendesk')!.description,
    requests: { methods: ['GET', 'POST', 'PUT'], hosts: ['your-subdomain.zendesk.com'], pathPrefixes: ['/api/v2'], hostChosenAtSetup: true },
  });
  const linear = enforcedConnectionFacts('linear');
  assert.deepEqual(linear?.oauthScopes, { requested: ['read', 'write'] });
  assert.equal(linear?.toolsReviewed, undefined);
  const notion = enforcedConnectionFacts('notion-managed');
  assert.ok(notion?.actions?.length && notion.actions.some(({ access }) => access === 'read') && notion.actions.some(({ access }) => access === 'write'));
  // A preset Chickpea enforces nothing for gets its name and description only.
  const exa = enforcedConnectionFacts('exa');
  assert.deepEqual(Object.keys(exa ?? {}).sort(), ['description', 'name', 'service']);
  // Aliases, display names, and presets outside the fresh-connection catalog have no facts.
  for (const service of ['Meta Ads', 'facebook ads', 'Facebook Ads', 'notion', 'acme-crm']) assert.equal(enforcedConnectionFacts(service), undefined, service);
});
