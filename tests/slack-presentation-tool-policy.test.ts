import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { activityStatusForObservation, registerActivityContext } from '../src/activity/status.ts';
import { modelAccessRequest, withDeploymentLane } from '../src/config/model-access.ts';

import type {
  FlueEventContext,
  FlueExecutionContext,
  FlueExecutionOperation,
  FlueObservation,
  LlmMessage,
} from '@flue/runtime';

import { CHICKPEA_SLACK_AGENT_NAME, CHICKPEA_TEST_TURN_AGENT_NAME } from '../src/agents/names.ts';
import { serializeCurrentRequestEnvelope } from '../src/memory/tool-policy.ts';
import {
  bindFileDeliveryCheck, canBatchAnswer, FILE_REPAIR_TOOLS,
  observePresentationToolPolicy,
  presentationToolPolicyInterceptor,
  SlackAnswerOnlyToolDeniedError,
  SlackPresentationToolUnavailableError,
} from '../src/slack/presentation-tool-policy.ts';
import { GENERATE_IMAGE_TOOL_NAME } from '../src/sandbox/image-tool.ts';
import { SLACK_STREAM_ANSWER_TOOL_NAME } from '../src/slack/presentation-intent.ts';
import { SLACK_PRESENT_TABLE_TOOL_NAME } from '../src/slack/table-presentation.ts';

const EXECUTION_CONTEXT = {
  agentName: CHICKPEA_SLACK_AGENT_NAME,
  instanceId: 'instance_presentation_policy',
  submissionId: 'submission_presentation_policy',
} satisfies FlueExecutionContext;

const OBSERVATION_CONTEXT = {
  agentName: CHICKPEA_SLACK_AGENT_NAME,
} as unknown as FlueEventContext;

function currentPrompt(offered = true, mode: 'early' | 'final_answer' = 'early'): string {
  return [
    'Current request: explain the tradeoffs.',
    serializeCurrentRequestEnvelope(
      'Explain the tradeoffs.',
      false,
      'U_POLICY',
      '1785700300.000100',
      { schemaVersion: 2, progressiveStreamingOffered: offered, progressiveStreamingMode: mode },
    ),
  ].join('\n');
}

function observeTurn(messages: LlmMessage[]): void {
  observePresentationToolPolicy({
    type: 'turn_request',
    purpose: 'agent',
    request: {
      input: { messages },
    },
  } as unknown as FlueObservation, OBSERVATION_CONTEXT);
}

function executeTool<T>(toolName: string, toolCallId: string, next: () => Promise<T>): Promise<T> {
  return presentationToolPolicyInterceptor(
    { type: 'tool', toolName, toolCallId },
    EXECUTION_CONTEXT,
    next,
  );
}

function withSubmission<T>(run: () => Promise<T>): Promise<T> {
  const operation: FlueExecutionOperation = {
    type: 'agent',
    operationId: 'submission_presentation_policy',
    operationKind: 'prompt',
  };
  return presentationToolPolicyInterceptor(operation, EXECUTION_CONTEXT, run);
}

test('a replayed file check denies every non-export call before activity or tool work', async () => {
  assert.deepEqual(FILE_REPAIR_TOOLS, new Set([
    'read', 'glob', 'grep', 'post_artifact', 'complete_file_delivery', 'submit_routine_result', 'present_table', 'stream_answer',
  ]));
  const instanceId = EXECUTION_CONTEXT.instanceId;
  registerActivityContext(instanceId, { skills: [], mcpConnections: [], apiConnections: [], toolDescriptors: [] });
  await withSubmission(async () => {
    bindFileDeliveryCheck(() => false, () => false, () => true);
    const ran: string[] = [];
    for (const toolName of [
      'mcp__sample__lookup', 'connection_request', 'attach_file_to_connection', 'authorize_personal_connection',
      'read_web_page', 'web_search', 'browser_sign_in', 'browser_act', 'workspace_exec', 'workspace_task',
      'generate_image', 'recover_image', 'task', 'activate_skill', 'inspect_workspace', 'apply_workspace_changes',
      'inspect_memory', 'update_agent_memory', 'read_slack_thread', 'read_slack_file', 'create_slack_channel',
      'reply_in_thread', 'manage_scheduled_work', 'bash', 'write', 'edit', 'future_tool',
    ]) {
      const event = { instanceId, submissionId: 'file-check', toolName, toolCallId: toolName };
      assert.equal(activityStatusForObservation({ ...event, type: 'tool_start' }), undefined, toolName);
      await assert.rejects(executeTool(toolName, toolName, async () => ran.push(toolName)), /File delivery/, toolName);
      assert.equal(activityStatusForObservation({ ...event, type: 'tool', isError: true }), undefined, toolName);
    }
    assert.deepEqual(ran, []);
    for (const tool of ['read', 'glob', 'grep', 'post_artifact', 'complete_file_delivery', 'submit_routine_result', 'present_table']) {
      assert.equal(await executeTool(tool, tool, async () => 'allowed'), 'allowed');
    }
  });
});

test("a test run's ask offers no progressive delivery, even when it carries an envelope", async () => {
  const context = { ...EXECUTION_CONTEXT, agentName: CHICKPEA_TEST_TURN_AGENT_NAME };
  await presentationToolPolicyInterceptor({ type: 'agent', operationId: 'submission_test_run', operationKind: 'prompt' }, context, async () => {
    observePresentationToolPolicy({
      type: 'turn_request', purpose: 'agent', request: { input: { messages: [{ role: 'user', content: currentPrompt(true) }] } },
    } as unknown as FlueObservation, { agentName: CHICKPEA_TEST_TURN_AGENT_NAME } as unknown as FlueEventContext);
    await assert.rejects(presentationToolPolicyInterceptor(
      { type: 'tool', toolName: SLACK_STREAM_ANSWER_TOOL_NAME, toolCallId: 'call_stream' }, context, async () => 'noted',
    ), SlackPresentationToolUnavailableError);
  });
});

test('a successful declaration arms answer-only authority before later tools execute', async () => {
  await withSubmission(async () => {
    observeTurn([{ role: 'user', content: currentPrompt(true) }]);
    assert.equal(
      await executeTool(SLACK_STREAM_ANSWER_TOOL_NAME, 'call_stream', async () => 'noted'),
      'noted',
    );

    for (const toolName of [
      'read',
      'write',
      'remember_memory',
      'manage_slack_workspace',
      'bash',
      'post_artifact',
      GENERATE_IMAGE_TOOL_NAME,
      'mcp__docs__search',
    ]) {
      let executed = false;
      await assert.rejects(
        () => executeTool(toolName, `call_denied_${toolName}`, async () => {
          executed = true;
          return 'must not execute';
        }),
        (error: unknown) => {
          assert.ok(error instanceof SlackAnswerOnlyToolDeniedError);
          if (toolName === 'post_artifact' ||
              toolName === GENERATE_IMAGE_TOOL_NAME) {
            assert.match(error.message, /Do not claim a denied tool ran or attached a file/);
          }
          return true;
        },
      );
      assert.equal(executed, false, toolName);
    }
  });
});

test('an envelope without the frozen offer cannot execute the declaration tool', async () => {
  await withSubmission(async () => {
    observeTurn([{ role: 'user', content: currentPrompt(false) }]);
    let executed = false;
    await assert.rejects(
      () => executeTool(SLACK_STREAM_ANSWER_TOOL_NAME, 'call_unavailable', async () => {
        executed = true;
        return 'must not execute';
      }),
      SlackPresentationToolUnavailableError,
    );
    assert.equal(executed, false);
  });
});

for (const toolName of ['post_artifact', GENERATE_IMAGE_TOOL_NAME]) {
  test(`${toolName} blocks a declaration while the upload is still pending`, async () => {
    await withSubmission(async () => {
      observeTurn([{ role: 'user', content: currentPrompt() }]);
      let release!: () => void;
      const pending = new Promise<void>((resolve) => { release = resolve; });
      const upload = executeTool(toolName, 'file', async () => {
        await pending;
        return 'staged';
      });
      try {
        await assert.rejects(
          executeTool(SLACK_STREAM_ANSWER_TOOL_NAME, 'stream', async () => 'noted'),
          SlackPresentationToolUnavailableError,
        );
      } finally {
        release();
        assert.equal(await upload, 'staged');
      }
    });
  });

  test(`${toolName} attempts prevent later streaming even without a successful upload`, async () => {
    for (const failed of [false, true]) {
      await withSubmission(async () => {
        observeTurn([{ role: 'user', content: currentPrompt() }]);
        const upload = executeTool(toolName, 'file', async () => {
          if (failed) throw new Error('uncertain upload');
          return 'staged';
        });
        if (failed) await assert.rejects(upload, /uncertain upload/);
        else assert.equal(await upload, 'staged');
        await assert.rejects(
          executeTool(SLACK_STREAM_ANSWER_TOOL_NAME, 'stream', async () => 'noted'),
          SlackPresentationToolUnavailableError,
        );
        assert.equal(await executeTool('read', 'continue', async () => 'allowed'), 'allowed');
      });
    }
  });

  test(`${toolName} in a concurrent batch prevents a pending declaration from succeeding`, async () => {
    await withSubmission(async () => {
      observeTurn([{ role: 'user', content: currentPrompt() }]);
      let release!: () => void;
      const pending = new Promise<void>((resolve) => { release = resolve; });
      const declaration = executeTool(SLACK_STREAM_ANSWER_TOOL_NAME, 'stream', async () => {
        await pending;
        return 'noted';
      });
      const rejected = assert.rejects(declaration, SlackPresentationToolUnavailableError);
      assert.equal(await executeTool(toolName, 'file', async () => 'staged'), 'staged');
      release();
      await rejected;
      assert.equal(await executeTool('read', 'continue', async () => 'allowed'), 'allowed');
    });
  });

  test(`${toolName} attempts rehydrate only from the current response, including missing results`, async () => {
    const history: LlmMessage[] = [
      { role: 'user', content: currentPrompt() },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'file', name: toolName, arguments: {} }] },
    ];
    for (const newerRequest of [false, true]) {
      await withSubmission(async () => {
        observeTurn([...history, ...(newerRequest
          ? [{ role: 'user' as const, content: currentPrompt() }]
          : [])]);
        const declaration = executeTool(SLACK_STREAM_ANSWER_TOOL_NAME, 'stream', async () => 'noted');
        if (newerRequest) assert.equal(await declaration, 'noted');
        else await assert.rejects(declaration, SlackPresentationToolUnavailableError);
      });
    }
  });
}

test('a failed declaration does not arm the answer-only lock', async () => {
  await withSubmission(async () => {
    observeTurn([{ role: 'user', content: currentPrompt(true) }]);
    await assert.rejects(
      () => executeTool(SLACK_STREAM_ANSWER_TOOL_NAME, 'call_stream_failed', async () => {
        throw new Error('synthetic declaration failure');
      }),
      /synthetic declaration failure/,
    );
    assert.equal(
      await executeTool('read', 'call_read_after_failure', async () => 'allowed'),
      'allowed',
    );
  });
});

test('a successful table presentation locks later data-changing tools', async () => {
  await withSubmission(async () => {
    observeTurn([{ role: 'user', content: currentPrompt(true) }]);
    assert.equal(
      await executeTool(SLACK_PRESENT_TABLE_TOOL_NAME, 'call_table', async () => 'recorded'),
      'recorded',
    );
    await assert.rejects(
      () => executeTool('mcp__docs__search', 'call_after_table', async () => 'must not execute'),
      SlackAnswerOnlyToolDeniedError,
    );
  });
});

test('resumed turns rehydrate a successful table presentation as answer-only', async () => {
  await withSubmission(async () => {
    observeTurn([
      { role: 'user', content: currentPrompt(true) },
      {
        role: 'assistant',
        content: [{
          type: 'toolCall', id: 'call_durable_table', name: SLACK_PRESENT_TABLE_TOOL_NAME,
          arguments: {},
        }],
      },
      {
        role: 'toolResult',
        toolCallId: 'call_durable_table',
        toolName: SLACK_PRESENT_TABLE_TOOL_NAME,
        content: [{ type: 'text', text: 'Table recorded.' }],
        isError: false,
      },
    ]);
    await assert.rejects(
      () => executeTool('write', 'call_after_resumed_table', async () => 'must not execute'),
      SlackAnswerOnlyToolDeniedError,
    );
  });
});

test('same-batch tools may start concurrently, but later tool work is denied', async () => {
  await withSubmission(async () => {
    observeTurn([{ role: 'user', content: currentPrompt(true) }]);
    let releaseDeclaration!: () => void;
    const declarationGate = new Promise<void>((resolve) => {
      releaseDeclaration = resolve;
    });
    const declaration = executeTool(
      SLACK_STREAM_ANSWER_TOOL_NAME,
      'call_stream_batch',
      async () => {
        await declarationGate;
        return 'noted';
      },
    );
    assert.equal(
      await executeTool('read', 'call_same_batch', async () => 'same batch executed'),
      'same batch executed',
    );
    releaseDeclaration();
    await declaration;

    await assert.rejects(
      () => executeTool('write', 'call_later_batch', async () => 'must not execute'),
      SlackAnswerOnlyToolDeniedError,
    );
  });
});

test('resumed turns rehydrate only a successful declaration after the newest user message', async () => {
  const successfulHistory: LlmMessage[] = [
    { role: 'user', content: currentPrompt(true) },
    {
      role: 'assistant',
      content: [{
        type: 'toolCall', id: 'call_durable_stream', name: SLACK_STREAM_ANSWER_TOOL_NAME,
        arguments: {},
      }],
    },
    {
      role: 'toolResult',
      toolCallId: 'call_durable_stream',
      toolName: SLACK_STREAM_ANSWER_TOOL_NAME,
      content: [{ type: 'text', text: 'Delivery preference noted.' }],
      isError: false,
    },
  ];

  await withSubmission(async () => {
    observeTurn(successfulHistory);
    await assert.rejects(
      () => executeTool('mcp__docs__search', 'call_after_resume', async () => 'must not execute'),
      SlackAnswerOnlyToolDeniedError,
    );
  });

  await withSubmission(async () => {
    observeTurn([
      ...successfulHistory,
      { role: 'user', content: currentPrompt(true) },
    ]);
    assert.equal(
      await executeTool('mcp__docs__search', 'call_new_response', async () => 'new response'),
      'new response',
    );
  });
});

for (const declaration of [SLACK_STREAM_ANSWER_TOOL_NAME, SLACK_PRESENT_TABLE_TOOL_NAME]) {
  test(`${declaration} cannot lock tools while sandbox delivery is unchecked`, async () => {
    await withSubmission(async () => {
      observeTurn([{ role: 'user', content: currentPrompt(true) }]);
      let pending = true;
      bindFileDeliveryCheck(() => pending);
      let executed = false;
      await assert.rejects(() => executeTool(declaration, 'call_pending', async () => { executed = true; }), /complete_file_delivery/);
      assert.equal(executed, false);
      pending = false;
      await executeTool(declaration, 'call_checked', async () => { executed = true; });
      assert.equal(executed, true);
    });
  });
}

test('final-answer mode declares after settled tool work and then locks every later tool', async () => {
  const finalHistory: LlmMessage[] = [
    { role: 'user', content: currentPrompt(true, 'final_answer') },
    {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'call_lookup', name: 'mcp__docs__search', arguments: {} }],
    },
    {
      role: 'toolResult', toolCallId: 'call_lookup', toolName: 'mcp__docs__search',
      content: [{ type: 'text', text: 'result' }], isError: false,
    },
    {
      role: 'assistant',
      content: [{
        type: 'toolCall', id: 'call_final_stream', name: SLACK_STREAM_ANSWER_TOOL_NAME,
        arguments: {},
      }],
    },
    {
      role: 'toolResult', toolCallId: 'call_final_stream', toolName: SLACK_STREAM_ANSWER_TOOL_NAME,
      content: [{ type: 'text', text: 'Delivery preference noted.' }], isError: false,
    },
  ];
  await withSubmission(async () => {
    observeTurn([finalHistory[0]!]);
    assert.equal(
      await executeTool('mcp__docs__search', 'call_lookup', async () => 'result'),
      'result',
    );
    assert.equal(
      await executeTool(SLACK_STREAM_ANSWER_TOOL_NAME, 'call_final_stream', async () => 'noted'),
      'noted',
    );
    let executed = false;
    await assert.rejects(
      () => executeTool('mcp__docs__search', 'call_after', async () => { executed = true; }),
      SlackAnswerOnlyToolDeniedError,
    );
    assert.equal(executed, false);
  });

  // A resumed render rehydrates the lock from durable history.
  await withSubmission(async () => {
    observeTurn(finalHistory);
    await assert.rejects(
      () => executeTool('mcp__docs__search', 'call_after_resume', async () => 'must not execute'),
      SlackAnswerOnlyToolDeniedError,
    );
  });
});

test('final-answer mode refuses a declaration while another tool is running', async () => {
  await withSubmission(async () => {
    observeTurn([{ role: 'user', content: currentPrompt(true, 'final_answer') }]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const running = executeTool('mcp__docs__search', 'call_running', async () => {
      await gate;
      return 'done';
    });
    await assert.rejects(
      executeTool(SLACK_STREAM_ANSWER_TOOL_NAME, 'call_beside', async () => 'noted'),
      SlackPresentationToolUnavailableError,
    );
    release();
    assert.equal(await running, 'done');

    // A tool that starts while the declaration runs also refuses it.
    let releaseDeclaration!: () => void;
    const declarationGate = new Promise<void>((resolve) => { releaseDeclaration = resolve; });
    const declaration = executeTool(SLACK_STREAM_ANSWER_TOOL_NAME, 'call_racing', async () => {
      await declarationGate;
      return 'noted';
    });
    let releaseSibling!: () => void;
    const siblingGate = new Promise<void>((resolve) => { releaseSibling = resolve; });
    const sibling = executeTool('mcp__docs__search', 'call_sibling', async () => {
      await siblingGate;
      return 'sibling';
    });
    releaseDeclaration();
    await assert.rejects(declaration, SlackPresentationToolUnavailableError);
    releaseSibling();
    assert.equal(await sibling, 'sibling');

    // Once nothing else runs, the declaration is available again.
    assert.equal(
      await executeTool(SLACK_STREAM_ANSWER_TOOL_NAME, 'call_settled', async () => 'noted'),
      'noted',
    );
  });
});

for (const toolName of [
  'apply_workspace_changes',
  'undo_workspace_change',
  'hand_off_to_agent',
]) {
  test(`a declaration after ${toolName} is refused, live and on resume`, async () => {
    for (const mode of ['early', 'final_answer'] as const) {
      await withSubmission(async () => {
        observeTurn([{ role: 'user', content: currentPrompt(true, mode) }]);
        await executeTool(toolName, 'call_memory', async () => 'updated');
        let executed = false;
        await assert.rejects(
          executeTool(SLACK_STREAM_ANSWER_TOOL_NAME, 'call_stream', async () => { executed = true; }),
          SlackPresentationToolUnavailableError,
        );
        assert.equal(executed, false, mode);
      });
      await withSubmission(async () => {
        observeTurn([
          { role: 'user', content: currentPrompt(true, mode) },
          {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'call_memory', name: toolName, arguments: {} }],
          },
          {
            role: 'toolResult', toolCallId: 'call_memory', toolName,
            content: [{ type: 'text', text: 'updated' }], isError: false,
          },
        ]);
        await assert.rejects(
          executeTool(SLACK_STREAM_ANSWER_TOOL_NAME, 'call_stream', async () => 'noted'),
          SlackPresentationToolUnavailableError,
        );
      });
    }
  });
}

test('a declaration after update_agent_memory is accepted, live and on resume', async () => {
  for (const mode of ['early', 'final_answer'] as const) {
    await withSubmission(async () => {
      observeTurn([{ role: 'user', content: currentPrompt(true, mode) }]);
      await executeTool('update_agent_memory', 'call_memory', async () => 'updated');
      assert.equal(
        await executeTool(SLACK_STREAM_ANSWER_TOOL_NAME, 'call_stream', async () => 'noted'),
        'noted',
        mode,
      );
    });
    await withSubmission(async () => {
      observeTurn([
        { role: 'user', content: currentPrompt(true, mode) },
        {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'call_memory', name: 'update_agent_memory', arguments: {} }],
        },
        {
          role: 'toolResult', toolCallId: 'call_memory', toolName: 'update_agent_memory',
          content: [{ type: 'text', text: 'updated' }], isError: false,
        },
      ]);
      assert.equal(
        await executeTool(SLACK_STREAM_ANSWER_TOOL_NAME, 'call_stream', async () => 'noted'),
        'noted',
        mode,
      );
    });
  }
});

test('a held browser step that staged its screenshot keeps the reply terminal', async () => {
  for (const staged of [true, false]) {
    await withSubmission(async () => {
      observeTurn([{ role: 'user', content: currentPrompt(true, 'final_answer') }]);
      bindFileDeliveryCheck(() => false, () => staged);
      // The held step returns awaitingApproval; nothing acts until a later
      // turn claims the person's approval.
      assert.deepEqual(
        await executeTool('browser_act', 'call_held', async () => ({ awaitingApproval: true })),
        { awaitingApproval: true },
      );
      if (staged) {
        await assert.rejects(
          executeTool(SLACK_STREAM_ANSWER_TOOL_NAME, 'call_stream', async () => 'noted'),
          SlackPresentationToolUnavailableError,
        );
        return;
      }
      // Without a staged file the approval prompt may stream, and the lock
      // refuses any further browser step in this response.
      assert.equal(
        await executeTool(SLACK_STREAM_ANSWER_TOOL_NAME, 'call_stream', async () => 'noted'),
        'noted',
      );
      let executed = false;
      await assert.rejects(
        executeTool('browser_act', 'call_again', async () => { executed = true; }),
        SlackAnswerOnlyToolDeniedError,
      );
      assert.equal(executed, false);
    });
  }
});

test('batching requires a frozen offer and either host mode or a successful declaration', async () => {
  assert.equal(canBatchAnswer(true), false);
  await withSubmission(async () => {
    observeTurn([{ role: 'user', content: currentPrompt(false) }]);
    assert.equal(canBatchAnswer(true), false);
    observeTurn([{ role: 'user', content: currentPrompt() }]);
    assert.equal(canBatchAnswer(true), true);
    assert.equal(canBatchAnswer(false), false);
    await executeTool(SLACK_STREAM_ANSWER_TOOL_NAME, 'stream', async () => 'noted');
    assert.equal(canBatchAnswer(false), true);
    bindFileDeliveryCheck(() => true);
    assert.equal(canBatchAnswer(true), false);
  });
});

test('ordinary model access batches only offered host or declared Slack reply steps', async () => {
  const model = fauxProvider().getModel();
  for (const mode of ['host', 'declared', 'disabled', 'unoffered']) {
    await withSubmission(async () => {
      observeTurn([{ role: 'user', content: currentPrompt(mode !== 'unoffered') }]);
      if (mode === 'declared') await executeTool(SLACK_STREAM_ANSWER_TOOL_NAME, 'declare', async () => 'ok');
      const env = { CHICKPEA_SLACK_ANSWER_RELEASE: mode === 'host' || mode === 'unoffered' ? 'host' : 'declared' };
      await withDeploymentLane(env, 'first-word', 'reply', async () => {
        const source = createAssistantMessageEventStream();
        const stream = modelAccessRequest(model.provider, model, {}).send(() => source);
        const partial = fauxAssistantMessage('Morning light.');
        for (const delta of ['Mor', 'ning ', 'light.']) source.push({ type: 'text_delta', contentIndex: 0, partial, delta });
        source.push({ type: 'done', reason: 'stop', message: partial });
        source.end();
        const parts: string[] = [];
        for await (const event of stream) if (event.type === 'text_delta') parts.push(event.delta);
        assert.deepEqual(parts, mode === 'host' || mode === 'declared' ? ['Morning ', 'light.'] : ['Mor', 'ning ', 'light.'], mode);
      });
    });
  }
});

for (const fault of ['pending', 'attempted', 'repairing', 'formatter'] as const) {
  for (const started of [false, true]) {
    test(`a throwing ${fault} ${started ? 'after' : 'before'} the first push settles the provider stream`,
      { timeout: 3000 }, async t => {
        const model = fauxProvider().getModel();
        await withSubmission(async () => {
          observeTurn([{ role: 'user', content: currentPrompt() }]);
          await executeTool(SLACK_STREAM_ANSWER_TOOL_NAME, 'declare', async () => 'ok');
          let failures = 0;
          const fail = () => { failures++; throw new Error('batch fault'); };
          const pass = () => false;
          bindFileDeliveryCheck(fault === 'pending' ? fail : pass, fault === 'attempted' ? fail : pass,
            fault === 'repairing' ? fail : pass);
          if (fault === 'formatter') {
            // Throw inside the formatter's first normalization, only for this fixture.
            const replace = String.prototype.replace;
            t.mock.method(String.prototype, 'replace', function (this: string, ...args: Parameters<typeof replace>) {
              if (String(this) === 'Batchfixture ') fail();
              return replace.apply(this, args);
            });
          }
          await withDeploymentLane({}, 'first-word', 'reply', async () => {
            const source = createAssistantMessageEventStream();
            const stream = modelAccessRequest(model.provider, model, {}).send(() => source);
            const partial = fauxAssistantMessage('Batchfixture tail');
            const events = [
              ...(started ? [{ type: 'start' as const, partial }] : []),
              ...['Batch', 'fixture ', 'tail'].map(delta => ({ type: 'text_delta' as const, contentIndex: 0, delta, partial })),
              { type: 'done' as const, reason: 'stop' as const, message: partial },
            ];
            for (const event of events) source.push(event);
            source.end();
            const seen = [];
            for await (const event of stream) seen.push(event);
            assert.equal(failures, 1);
            const final = await stream.result();
            if (started) {
              assert.deepEqual(seen, [events[0], { type: 'error', reason: 'error', error: final }]);
              assert.equal(final.stopReason, 'error');
              assert.equal(final.errorMessage, 'batch fault');
              assert.equal(final.model, model.id);
            } else {
              assert.deepEqual(seen, events);
              assert.deepEqual(final, partial);
            }
          });
        });
      });
  }
}

for (const reason of ['aborted', 'error'] as const) {
  test('a declared step preserves the original held events when ' + reason, async () => {
    const model = fauxProvider().getModel();
    await withSubmission(async () => {
      observeTurn([{ role: 'user', content: currentPrompt() }]);
      await executeTool(SLACK_STREAM_ANSWER_TOOL_NAME, 'declare', async () => 'ok');
      await withDeploymentLane({ CHICKPEA_SLACK_ANSWER_RELEASE: 'declared' }, 'first-word', 'reply', async () => {
        const source = createAssistantMessageEventStream();
        const abort = new AbortController();
        const stream = modelAccessRequest(model.provider, model, { signal: abort.signal }).send(() => source);
        const partial = fauxAssistantMessage('fragment');
        const events = ['frag', 'ment'].map(delta => ({ type: 'text_delta' as const, contentIndex: 0, delta, partial }));
        for (const event of events) source.push(event);
        await new Promise(resolve => setImmediate(resolve));
        if (reason === 'aborted') abort.abort();
        const terminal = { type: 'error' as const, reason, error: { ...partial, stopReason: reason } };
        source.push(terminal);
        source.end();
        const seen = [];
        for await (const event of stream) seen.push(event);
        assert.deepEqual(seen, [...events, terminal]);
        assert.deepEqual(await stream.result(), terminal.error);
      });
    });
  });
}
