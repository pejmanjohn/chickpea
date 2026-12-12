import assert from 'node:assert/strict';
import { test } from 'node:test';

import { withoutWebConversationLinks } from '../src/slack/web-conversation-id.ts';

const ID = 'Dweb_abcdefghijklmnop';
const SHOWN = 'this chat';

test('a web conversation is named nowhere in quoted text, as written or percent-encoded, and other text stays', () => {
  const cases: Array<[string, string]> = [
    [`See ${ID}.`, 'See this chat.'],
    [`Open https://example.com/admin/chat/${ID}.`, 'Open this chat.'],
    [`Open <https://example.com/x/${ID}|the chat> now`, 'Open this chat now'],
    [`Open https://example.com/a?c=Dweb%5Fabcdefghijklmnop, then`, 'Open this chat, then'],
    [`Open HTTPS://EXAMPLE.COM/a?c=Dweb%255Fabcdefghijklmnop`, 'Open this chat'],
    [`Open <https://example.com/a?c=%44%77%65%62%5F%61%62%63%64%65%66%67%68%69%6A%6B%6C%6D%6E%6F%70|here>`, 'Open this chat'],
    [`token Dweb%5Fabcdefghijklmnop!`, 'token this chat!'],
    [`a bad escape %E0%A4%A then ${encodeURIComponent(ID)}`, 'a bad escape %E0%A4%A then this chat'],
  ];
  for (const [text, expected] of cases) assert.equal(withoutWebConversationLinks(text, SHOWN), expected, text);
  for (const kept of ['Revenue rose 50% in Q3.', 'See https://example.com/report?q=50%25 today.', 'C0ABCDEF1 in https://slack.com/archives/C0ABCDEF1']) {
    assert.equal(withoutWebConversationLinks(kept, SHOWN), kept, kept);
  }
});
