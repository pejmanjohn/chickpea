import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { fauxAssistantMessage, fauxProvider, type Context } from '@earendil-works/pi-ai';
import { init, instrument, useModel } from '@flue/runtime';
import { start } from '@flue/runtime/node';

import { withEngineTurn } from '../../src/agents/native-engine-provider.ts';
import type { RuntimePlanV2 } from '../../src/agents/runtime-plan.ts';
import type { SlackHarnessTurn } from '../../src/agents/slack-harness.ts';
import { serializeCurrentRequestEnvelope } from '../../src/memory/tool-policy.ts';
import { useSlackAttachmentContext } from '../../src/slack/attachment-context.ts';
import type { GatewayAttachmentClient, GatewayAttachmentRead } from '../../src/slack/gateway/client.ts';

export const uploadConversation = { workspaceId: 'T1', channelId: 'C1', threadTs: '123.000001' };
export const uploadJob = 'msg:C1:123.000001';

export function textFile(fileId: string, text: string): GatewayAttachmentRead {
  return { fileId, filename: 'brief.txt', representation: 'text_original', contentType: 'text/plain',
    bytes: new TextEncoder().encode(text) };
}

/** Run the real start hook and capture the unprojected Flue request before dispatch to the harness. */
export async function uploadMessages(harness: SlackHarnessTurn, ids: string[], readAttachment: GatewayAttachmentClient['readAttachment'],
  options: { installationId?: string; body?: string; threadImages?: string; threadFileIds?: string; engine?: 'codex' | 'claude-code' } = {}) {
  const plan = {
    ...(options.installationId && { installation: { version: 1, installationId: options.installationId } }),
    conversation: uploadConversation, runtimeModelRoute: { source: 'native_engine', engine: options.engine ?? 'codex' },
  } as RuntimePlanV2;
  let preparations = 0;
  function UploadListing() {
    useModel('faux/upload');
    useSlackAttachmentContext(plan, async () => undefined, async () => {
      preparations++;
      throw new Error('Unexpected model preparation');
    }, () => ({ readAttachment }));
    return 'Answer the request.';
  }
  const faux = fauxProvider({ models: [{ id: 'upload' }] });
  const requests: Context[] = [];
  faux.setResponses([context => { requests.push(context); return fauxAssistantMessage('Done.'); },
    () => { throw new Error('Unexpected extra request'); }]);
  const flue = await start({ agents: [UploadListing], providers: [faux.provider] });
  const dispose = instrument({
    interceptor: (op, _ctx, next) => op.type === 'agent'
      ? withEngineTurn({ harness, takeReport: () => undefined, close: async () => {} }, next) : next(),
    observe() {}, dispose() {},
  });
  try {
    const handle = init(UploadListing, { id: randomUUID() });
    const request = 'Please check the files.';
    await handle.read(await handle.dispatch({ message: {
      kind: 'signal', type: 'slack.message', tagName: 'slack_message',
      attributes: {
        ...uploadConversation, slackUserId: 'U1', messageTs: '123.000001', eventId: 'E1',
        turnJobId: uploadJob, requesterText: request, attachmentFileIds: ids.join(','),
        attachmentIntakeStatus: 'ok', attachmentCount: String(ids.length),
        ...(options.threadFileIds && { threadFileIds: options.threadFileIds }),
        ...(options.threadImages && { threadImages: options.threadImages }),
      },
      body: (options.body ?? request) + '\n' + serializeCurrentRequestEnvelope(request, false, 'U1', '123.000001'),
    } }));
    assert.equal(requests.length, 1);
    return requests[0]!.messages.filter(item => item.role === 'user');
  } finally {
    await dispose();
    await flue.stop();
    assert.equal(preparations, 0, 'no workspace model preparation');
  }
}
