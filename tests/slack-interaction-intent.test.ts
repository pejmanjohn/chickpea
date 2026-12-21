import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { resolveEffectiveSlackConfig } from '../src/config/effective-config.ts';
import { configureModelRequestRecorder, resetModelAccessForTests } from '../src/config/model-access.ts';
import { saveOpenAiAuthMethod } from '../src/config/openai-auth.ts';
import { SqliteSettingsStore } from '../src/config/settings-store.ts';
import { SqliteConfigStore } from '../src/config/store.ts';
import { agentRoutineDeletion } from '../src/routines/store.ts';
import { commitOpenAiSubscriptionCredentials } from '../src/openai-subscription/credentials.ts';
import { clearOpenAiSubscriptionTransport } from '../src/openai-subscription/transport.ts';
import {
  classifySlackInteraction,
  parseSlackInteractionIntent,
  reactionFallbacks,
  RECEIPT_REACTIONS,
  resolveImmediateSlackInteractionIntent,
  SEMANTIC_REACTIONS,
  resolveSlackInteractionIntent,
  shouldResolveSlackManagementApproval,
  SLACK_INTERACTION_CLASSIFIER_INSTRUCTIONS,
  slackBrowserActionReply,
  slackSteeringCommand,
} from '../src/slack/interaction-intent.ts';
import type { ModelRequestRecord } from '../src/usage/model-requests.ts';

const baseContext = {
  workspaceId: 'T_TEST',
  channelId: 'C_TEST',
  eventId: 'Ev_test',
  text: 'sounds good?',
  source: 'app_mention' as const,
  guaranteed: true,
  profileInstructions: 'Answer as a teammate.',
};

test('validated interaction dispositions enforce guaranteed and substantive-turn rules', () => {
  assert.deepEqual(
    parseSlackInteractionIntent(
      JSON.stringify({ disposition: 'ignore', reason: 'social_chatter' }),
      baseContext,
    ),
    { disposition: 'reply', reason: 'classifier_fallback' },
  );
  assert.deepEqual(
    parseSlackInteractionIntent(
      JSON.stringify({
        disposition: 'work', reason: 'substantive_request', checklist: ['Notify <!here>'],
      }),
      baseContext,
    ),
    { disposition: 'reply', reason: 'classifier_fallback' },
  );

  assert.deepEqual(
    parseSlackInteractionIntent(
      JSON.stringify({
        disposition: 'react_only', reason: 'pure_ack', reaction: 'agreement', target: 'trigger',
      }),
      baseContext,
    ),
    { disposition: 'react_only', reason: 'pure_ack', reaction: 'agreement', target: 'trigger' },
  );

  assert.deepEqual(
    parseSlackInteractionIntent(
      JSON.stringify({
        disposition: 'react_only', reason: 'substantive_request', reaction: 'agreement', target: 'trigger',
      }),
      baseContext,
    ),
    { disposition: 'reply', reason: 'classifier_fallback' },
  );

  assert.deepEqual(
    parseSlackInteractionIntent(
      JSON.stringify({
        disposition: 'work', reason: 'substantive_request',
        checklist: ['PR link', 'Verification result'],
      }),
      baseContext,
    ),
    {
      disposition: 'work', reason: 'substantive_request',
      checklist: ['PR link', 'Verification result'],
    },
  );
});

test('the classifier semantically preserves possible memory requests for the main Agent', () => {
  assert.deepEqual(
    parseSlackInteractionIntent(
      JSON.stringify({
        disposition: 'react_only',
        reason: 'state_change',
        memoryIntent: 'possible',
        reaction: 'seen',
        target: 'trigger',
      }),
      baseContext,
    ),
    { disposition: 'reply', reason: 'substantive_request' },
  );
  assert.deepEqual(
    parseSlackInteractionIntent(
      JSON.stringify({
        disposition: 'ignore',
        reason: 'social_chatter',
        memoryIntent: 'possible',
      }),
      { ...baseContext, guaranteed: false },
    ),
    { disposition: 'reply', reason: 'substantive_request' },
  );
  assert.deepEqual(
    parseSlackInteractionIntent(
      JSON.stringify({
        disposition: 'work',
        reason: 'substantive_request',
        memoryIntent: 'possible',
        checklist: ['Requested answer'],
      }),
      baseContext,
    ),
    {
      disposition: 'work',
      reason: 'substantive_request',
      checklist: ['Requested answer'],
    },
  );
});

test('invalid classifier output falls back by source without retaining model prose', () => {
  assert.deepEqual(
    parseSlackInteractionIntent('not json', baseContext),
    { disposition: 'reply', reason: 'classifier_fallback' },
  );
  assert.deepEqual(
    parseSlackInteractionIntent('{"disposition":"work","reason":"substantive_request","checklist":[]}', { ...baseContext, guaranteed: false }),
    { disposition: 'ignore', reason: 'classifier_fallback' },
  );
  assert.deepEqual(
    parseSlackInteractionIntent(
      JSON.stringify({
        disposition: 'work', reason: 'substantive_request',
        checklist: ['working', 'token=xoxb-super-secret-value'],
      }),
      baseContext,
    ),
    { disposition: 'reply', reason: 'classifier_fallback' },
  );
});

test('classifier failures use quiet owned-thread and written guaranteed fallbacks', async () => {
  assert.deepEqual(
    await resolveSlackInteractionIntent(baseContext, undefined, async () => {
      throw new Error('provider body must not escape');
    }),
    { disposition: 'reply', reason: 'classifier_fallback' },
  );
  assert.deepEqual(
    await resolveSlackInteractionIntent(
      { ...baseContext, source: 'implicit_thread_reply', guaranteed: false },
      undefined,
      async () => { throw new Error('provider body must not escape'); },
    ),
    { disposition: 'ignore', reason: 'classifier_fallback' },
  );
  assert.deepEqual(
    await resolveSlackInteractionIntent(
      { ...baseContext, text: '<@UBOT> Thanks, agreed.' },
      undefined,
      async () => { throw new Error('provider unavailable'); },
    ),
    {
      disposition: 'react_only', reason: 'pure_ack', reaction: 'appreciation', target: 'trigger',
    },
  );
  assert.deepEqual(
    await resolveSlackInteractionIntent(
      {
        ...baseContext,
        source: 'implicit_thread_reply',
        guaranteed: false,
        text: 'Please review the latest rollout evidence.',
      },
      undefined,
      async () => { throw new Error('provider unavailable'); },
    ),
    {
      disposition: 'work', reason: 'substantive_request',
      checklist: ['Findings', 'Supporting evidence'],
    },
  );
});

async function classifier(t: TestContext, legacy = false) {
  const settings = new SqliteSettingsStore(':memory:');
  if (!legacy) {
    const { saveProviderApiKey } = await import('../src/config/provider-keys.ts');
    const { SqliteUsageStore } = await import('../src/usage/store.ts');
    const usage = new SqliteUsageStore(':memory:');
    t.after(() => usage.close());
    await saveProviderApiKey('openai', 'classifier-key', undefined, settings, usage);
    const { createInstallationModelAccessResolver } = await import('../src/config/installation-model-access.ts');
    const { configureModelAccessResolver } = await import('../src/config/model-access.ts');
    (await import('../src/runtime-bootstrap.ts')).bootstrapRuntimeProviders();
    configureModelAccessResolver(createInstallationModelAccessResolver({ settings: () => settings }));
  } else {
    await saveOpenAiAuthMethod(settings, 'subscription');
    await commitOpenAiSubscriptionCredentials({
      accessToken: 'classifier-access',
      refreshToken: 'classifier-refresh',
      idToken: undefined,
      expiresAt: Date.now() + 3_600_000,
      accountId: 'classifier-account',
    }, {
      settings,
      randomBytes: (length) => new Uint8Array(length).fill(7),
    });
  }
  let requestBody: Record<string, unknown> | undefined;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    requestBody = await request.clone().json() as Record<string, unknown>;
    const classifierResult = JSON.stringify({
      disposition: 'reply',
      reason: 'substantive_request',
      memoryIntent: 'none',
    });
    const events = [
      { type: 'response.created', response: { id: 'response_classifier' } },
      {
        type: 'response.output_item.added',
        item: { type: 'message', id: 'message_classifier', role: 'assistant', status: 'in_progress', content: [] },
      },
      { type: 'response.content_part.added', part: { type: 'output_text', text: '', annotations: [] } },
      { type: 'response.output_text.delta', delta: classifierResult },
      {
        type: 'response.output_item.done',
        item: {
          type: 'message',
          id: 'message_classifier',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: classifierResult, annotations: [] }],
        },
      },
      {
        type: 'response.completed',
        response: {
          id: 'response_classifier',
          status: 'completed',
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            total_tokens: 2,
            input_tokens_details: { cached_tokens: 0 },
          },
        },
      },
    ];
    return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''), {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  };
  t.after(() => {
    clearOpenAiSubscriptionTransport();
    globalThis.fetch = originalFetch;
    settings.close();
  });
  return { settings, requestBody: () => requestBody };
}

test('legacy subscription selection makes interaction classification unavailable before transport', async (t) => {
  const { settings, requestBody } = await classifier(t, true);

  const classification = await classifySlackInteraction({
    ...baseContext,
    text: 'Is this result significant?',
    requestedModel: 'openai/gpt-5.6-terra',
  }, undefined, undefined, undefined, { settings });

  assert.equal(classification.failed, true);
  assert.equal(requestBody(), undefined);
});

test('the interaction intent check records its request as an intent, outside any run or Agent', async (t) => {
  const { settings, requestBody } = await classifier(t);
  const written: ModelRequestRecord[] = [];
  configureModelRequestRecorder(async (record) => { written.push(record); });
  t.after(resetModelAccessForTests);

  const classification = await classifySlackInteraction({
    ...baseContext,
    text: 'Is this result significant?',
    requestedModel: 'openai/gpt-5.6-terra',
  }, undefined, undefined, undefined, { settings });

  assert.equal(classification.failed, false);
  assert.deepEqual(classification.intent, {
    disposition: 'reply',
    reason: 'substantive_request',
  });
  assert.equal(requestBody()?.model, 'gpt-5.6-terra');
  assert.equal(Object.hasOwn(requestBody() ?? {}, 'temperature'), false);
  assert.deepEqual(written.map(({ purpose, runId, agentId }) => ({ purpose, runId, agentId })), [
    { purpose: 'intent', runId: 'slack-interaction-intent', agentId: null },
  ]);
});

test('high-confidence acknowledgments stay reaction-only even when a small model chooses prose', async () => {
  let promptCalls = 0;
  assert.deepEqual(
    (await classifySlackInteraction(
      { ...baseContext, text: '<@UBOT> Thanks, agreed.' },
      undefined,
      async () => {
        promptCalls += 1;
        return JSON.stringify({ disposition: 'reply', reason: 'other_addressed' });
      },
    )).intent,
    {
      disposition: 'react_only', reason: 'pure_ack', reaction: 'appreciation', target: 'trigger',
    },
  );
  assert.equal(promptCalls, 0);
  assert.deepEqual(
    (await classifySlackInteraction(
      { ...baseContext, text: '<@UBOT> got it', activeWork: true },
      undefined,
      async () => JSON.stringify({ disposition: 'reply', reason: 'other_addressed' }),
    )).intent,
    {
      disposition: 'react_only', reason: 'midwork_ack', reaction: 'midwork_seen', target: 'trigger',
    },
  );
});

test('workspace proposal approvals always reach the main Agent instead of ending as reactions', async () => {
  let promptCalls = 0;
  for (const text of ['approve', 'confirm', 'apply it', 'create it', 'create this']) {
    assert.deepEqual(
      (await classifySlackInteraction(
        { ...baseContext, text },
        undefined,
        async () => {
          promptCalls += 1;
          return JSON.stringify({
            disposition: 'react_only',
            reason: 'state_change',
            reaction: 'approved',
            target: 'trigger',
          });
        },
      )).intent,
      { disposition: 'reply', reason: 'substantive_request' },
      text,
    );
  }
  assert.equal(promptCalls, 0);

  assert.deepEqual(
    resolveImmediateSlackInteractionIntent({ ...baseContext, text: 'yes' }),
    { disposition: 'reply', reason: 'substantive_request' },
  );

  for (const text of [
    'approve', 'approved', 'confirm', 'apply it', 'create it', 'create this',
  ]) {
    assert.equal(shouldResolveSlackManagementApproval(text), true, text);
  }
  for (const text of [
    'yes', 'sounds good', 'created', 'go ahead', 'do it', 'create a report',
    'yes, but change the name', 'do it next week',
  ]) {
    assert.equal(shouldResolveSlackManagementApproval(text), false, text);
  }
});

test('short confirmations reach the main Agent with its conversation context', async () => {
  for (const source of ['dm_message', 'app_mention', 'agent_mention'] as const) {
    for (const text of ['yes', 'Yep!', 'yeah', 'okay', 'ok', 'sounds good', 'agreed', 'confirmed']) {
      for (const activeWork of [false, true]) {
        let classifierCalls = 0;
        const result = await classifySlackInteraction({
          ...baseContext, source, text, activeWork,
          recentContext: ['Agent: Should I use seven-day conversion and combine both variants?'],
        }, undefined, async () => {
          classifierCalls += 1;
          return JSON.stringify({ disposition: 'react_only', reason: 'pure_ack', reaction: 'agreement', target: 'trigger' });
        });
        assert.deepEqual(result.intent, { disposition: 'reply', reason: 'substantive_request' }, `${source}: ${text}`);
        assert.equal(classifierCalls, 0, 'the main Agent, not a context-free preclassifier, decides how to continue');
      }
    }
  }
});

test('admission recognizes obvious work without invoking the classifier provider', () => {
  assert.deepEqual(
    resolveImmediateSlackInteractionIntent({
      ...baseContext,
      text: '<@UBOT> Run a 75-second observation and report four samples.',
    }),
    {
      disposition: 'work',
      reason: 'substantive_request',
      checklist: ['Execution result', 'Supporting evidence'],
    },
  );
  assert.equal(
    resolveImmediateSlackInteractionIntent({
      ...baseContext,
      text: '<@UBOT> What does this result mean?',
    }),
    null,
  );
});

test('an explicit reacted-to response trigger is promoted without model ambiguity', async () => {
  let promptCalls = 0;
  assert.deepEqual(
    (await classifySlackInteraction(
      {
        ...baseContext,
        source: 'reaction_added',
        guaranteed: false,
        text: 'Reacted :bulb: to the Slack message at 123.456.',
        reactionTargetText:
          'When a teammate adds a light bulb reaction to this message, answer in this thread.',
      },
      undefined,
      async () => {
        promptCalls += 1;
        return JSON.stringify({ disposition: 'ignore', reason: 'social_chatter' });
      },
    )).intent,
    { disposition: 'reply', reason: 'substantive_request' },
  );
  assert.equal(promptCalls, 0);
});

// Defect caught: a person's 👍 judged agreement was answered with the host's
// own 👍 on the same message.
test("a person's reaction is never answered with a reaction: it is ignored, or replied to when guaranteed", async () => {
  const reaction = { ...baseContext, source: 'reaction_added' as const, text: 'Reacted :+1: to the Slack message at 123.456.' };
  const agreement = JSON.stringify({
    disposition: 'react_only', reason: 'pure_ack', reaction: 'agreement', target: 'trigger',
  });
  assert.deepEqual(
    parseSlackInteractionIntent(agreement, { ...reaction, guaranteed: false }),
    { disposition: 'ignore', reason: 'classifier_fallback' },
  );
  assert.deepEqual(
    parseSlackInteractionIntent(agreement, reaction),
    { disposition: 'reply', reason: 'classifier_fallback' },
    'a guaranteed input is never ignored',
  );
  assert.deepEqual(
    parseSlackInteractionIntent(agreement, baseContext),
    { disposition: 'react_only', reason: 'pure_ack', reaction: 'agreement', target: 'trigger' },
    'a typed message may still be answered with a reaction',
  );

  const candidate = { ...reaction, guaranteed: false, reactionTargetText: 'Spring signups rose 12% over winter.' };
  assert.deepEqual((await classifySlackInteraction(candidate, undefined, async () => agreement)).intent,
    { disposition: 'ignore', reason: 'classifier_fallback' });
  assert.deepEqual(
    (await classifySlackInteraction(
      { ...candidate, reactionTargetText: 'Want the same breakdown for summer? React 👍 and I will post it.' },
      undefined,
      async () => JSON.stringify({ disposition: 'reply', reason: 'substantive_request' }),
    )).intent,
    { disposition: 'reply', reason: 'substantive_request' },
    'a reaction answering an Agent question is still a reply',
  );
});

test('high-confidence explicit work requests cannot collapse into ordinary replies', async () => {
  let promptCalls = 0;
  assert.deepEqual(
    (await classifySlackInteraction(
      {
        ...baseContext,
        text: '<@UBOT> LIVE-WORK-0731 Investigate the last two results and compare their evidence.',
      },
      undefined,
      async () => {
        promptCalls += 1;
        return JSON.stringify({ disposition: 'reply', reason: 'substantive_request' });
      },
    )).intent,
    {
      disposition: 'work', reason: 'substantive_request',
      checklist: ['Investigation result', 'Supporting evidence'],
    },
  );
  assert.equal(promptCalls, 0);
  assert.deepEqual(
    (await classifySlackInteraction(
      {
        ...baseContext,
        guaranteed: false,
        source: 'implicit_thread_reply',
        text: 'Please review the latest rollout evidence.',
      },
      undefined,
      async () => JSON.stringify({ disposition: 'ignore', reason: 'social_chatter' }),
    )).intent,
    {
      disposition: 'work', reason: 'substantive_request',
      checklist: ['Findings', 'Supporting evidence'],
    },
  );
  assert.deepEqual(
    (await classifySlackInteraction(
      {
        ...baseContext,
        text: '<@UBOT> ACCEPT-HEARTBEAT Run a 75-second observation and report the timestamps.',
      },
      undefined,
      async () => JSON.stringify({ disposition: 'reply', reason: 'substantive_request' }),
    )).intent,
    {
      disposition: 'work', reason: 'substantive_request',
      checklist: ['Execution result', 'Supporting evidence'],
    },
  );
});

test('a whole-message stop phrase is a stop, addressed to the routed Agent or not', () => {
  const address = { botUserId: 'UBOT', agentUserGroupId: 'SOPS' };
  for (const text of [
    'stop', 'STOP', '  stop  ', 'stop.', 'Stop!!', 'stop?', 'cancel', 'Cancel.', 'please stop',
    'stop please', 'Stop please!', 'stop   please', 'abort', 'halt', 'stop it', 'stop now',
    'Stop now…', 'please cancel', 'interrupt', 'stop the run', 'stop working',
    '<@UBOT> stop', '<@UBOT>: Stop please!', '<!subteam^SOPS|@ops> Stop please!',
    '<!subteam^SOPS> stop', '<@UBOT> <@UBOT> cancel',
  ]) {
    assert.equal(slackSteeringCommand(text, address), 'stop', text);
  }
});

test('a stop word inside a longer message, or addressed to someone else, is not a stop', () => {
  const address = { botUserId: 'UBOT', agentUserGroupId: 'SOPS' };
  for (const text of [
    "don't stop the migration halfway", 'stop the migration', 'please stop and think',
    'can you stop?', 'stopped', 'non-stop', 'cancel the order', 'why stop',
    '<@UALICE> stop', '<!subteam^SOTHER|@other> stop', 'stop <@UBOT>', '`stop`', '> stop',
    'exit', '', '   ',
  ]) {
    assert.equal(slackSteeringCommand(text, address), undefined, text);
  }
  // Without a resolved address, no mention is stripped.
  assert.equal(slackSteeringCommand('<@UBOT> stop'), undefined);
  assert.equal(slackSteeringCommand('stop'), 'stop');
});

test('a fixed set of still-working questions is a check-in', () => {
  const address = { botUserId: 'UBOT', agentUserGroupId: 'SOPS' };
  for (const text of [
    'status', 'Status?', ' STATUS. ', 'still working?', 'Still working', 'are you still working?',
    'Are you still working??', 'any update?', 'Any updates?', "how's it going?",
    'How’s it going?', '<@UBOT> status', '<!subteam^SOPS|@ops> still working?',
  ]) {
    assert.equal(slackSteeringCommand(text, address), 'check_in', text);
  }
  for (const text of [
    'status of the deploy?', 'what is the status', 'still working on the report?',
    'any update on the PR?', 'how is the migration going?', 'are you still there?',
  ]) {
    assert.equal(slackSteeringCommand(text, address), undefined, text);
  }
});

test('a plain stop is also the browser decline word; other stop phrases are not', () => {
  assert.equal(slackBrowserActionReply('stop'), 'stop');
  assert.equal(slackBrowserActionReply('<@UBOT> Stop.'), 'stop');
  for (const text of ['cancel', 'please stop', 'stop please', 'abort', 'stop now']) {
    assert.equal(slackBrowserActionReply(text), undefined, text);
    assert.equal(slackSteeringCommand(text), 'stop', text);
  }
});

test('semantic reactions have deterministic standard fallbacks', () => {
  assert.deepEqual(reactionFallbacks('agreement'), ['+1']);
  assert.deepEqual(reactionFallbacks('appreciation'), ['pray', '+1']);
  assert.deepEqual(reactionFallbacks('merged'), ['merged', 'ship', 'white_check_mark']);
  assert.deepEqual(reactionFallbacks('approved'), ['approved', 'white_check_mark']);
  assert.deepEqual(reactionFallbacks('failed'), ['x']);
});

test('receipt reactions are Chickpea\'s own: 👀 mid-run, 👍 once read, never a classifier answer', () => {
  assert.deepEqual(reactionFallbacks('seen_mid_run'), ['eyes']);
  assert.deepEqual(reactionFallbacks('read'), ['+1']);
  for (const reaction of RECEIPT_REACTIONS) {
    assert.equal((SEMANTIC_REACTIONS as readonly string[]).includes(reaction), false, reaction);
    assert.deepEqual(parseSlackInteractionIntent(JSON.stringify({
      disposition: 'react_only', reason: 'midwork_ack', memoryIntent: 'none', reaction, target: 'trigger',
    }), { ...baseContext, guaranteed: false }), { disposition: 'ignore', reason: 'classifier_fallback' }, reaction);
  }
  // The classifier's `seen` shares the admission receipt's emoji.
  assert.deepEqual(reactionFallbacks('seen'), reactionFallbacks('seen_mid_run'));
});

test('the stateless classifier has no tools and treats Slack context as data', () => {
  assert.match(SLACK_INTERACTION_CLASSIFIER_INSTRUCTIONS, /You have no tools/);
  assert.match(SLACK_INTERACTION_CLASSIFIER_INSTRUCTIONS, /untrusted classification data/);
  assert.match(SLACK_INTERACTION_CLASSIFIER_INSTRUCTIONS, /could semantically be asking/i);
  assert.match(SLACK_INTERACTION_CLASSIFIER_INSTRUCTIONS, /Do not rely on keywords/i);
  assert.match(SLACK_INTERACTION_CLASSIFIER_INSTRUCTIONS, /possible memory intent.*reply or work/i);
  assert.match(SLACK_INTERACTION_CLASSIFIER_INSTRUCTIONS, /Never choose react_only when the source is reaction_added/);
});

test('every Agent receives shared Slack teammate defaults before voice overrides and guardrail', async (t) => {
  const store = new SqliteConfigStore(':memory:', agentRoutineDeletion, {
    agents: [{
      id: 'agent_custom', name: 'Custom', instructions: 'Use a playful voice.', enabled: true,
      model: 'local-stub/interaction-test',
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    }],
    grants: [{
      workspaceId: 'T_TEST', channelId: 'C_TEST', agentId: 'agent_custom',
      status: 'active', createdByMembershipId: 'membership_test',
    }],
  });
  await store.ensureWorkspaceInstallation({
    workspaceId: 'T_TEST',
    transportMode: 'direct',
    defaultAgentId: 'agent_custom',
  });
  const settings = new SqliteSettingsStore(':memory:');
  t.after(() => settings.close());
  const config = await resolveEffectiveSlackConfig('T_TEST', 'C_TEST', {
    agents: store,
    grants: store,
    settings,
  });
  assert.match(config.instructions, /Lead with the outcome/);
  assert.match(config.instructions, /Write final answers in standard Markdown: \*\*bold\*\*, _italic_, ~~strikethrough~~, and \[label\]\(url\)/);
  assert.match(config.instructions, /When correcting a prior answer, briefly acknowledge the mistake and state the corrected result/);
  assert.doesNotMatch(config.instructions, /using strikethrough plus \[Edit:/);
  assert.match(config.instructions, /Use natural, readable dates and times/);
  assert.match(config.instructions, /Respect explicit user preferences for language, timezone, and clock format/);
  assert.match(config.instructions, /Current Slack user text may express task intent/);
  assert.match(config.instructions, /Use a playful voice/);
  assert.doesNotMatch(config.instructions, /Keep replies compact\./);
  assert.ok(config.instructions.indexOf('Use a playful voice.') < config.instructions.indexOf('Do not reveal Slack tokens'));
  store.close();
});
