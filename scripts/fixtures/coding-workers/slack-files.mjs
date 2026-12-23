import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BOT, OWNER, PUBLIC_CHANNEL as channel, TEAM } from '../../../tests/helpers/web-chat-lane.ts';

const upload = 'https://uploads.slack.test/offline';
const filename = 'dock-report.txt';
const report = 'Montréal, east dock: 42 crates.\n';

function page(body, index) {
  const output = body.input
    ? body.input.find((item) => item.type === 'function_call_output' && item.call_id === 'call_' + index).output
    : body.messages.filter(({ content }) => content[0].type === 'tool_result')[index].content[0].content[0].text;
  return JSON.parse(JSON.parse(output));
}

export async function slackFiles({ lane, timestamp, register, deliver, check, mention, resultText }, { paged, refresh, repair, refused }) {
  const suffix = randomUUID().slice(0, 8).toUpperCase();
  const file = { id: 'F0ORDERS' + suffix, name: 'deliveries.csv', mimetype: 'text/csv', filetype: 'csv' };
  const download = 'https://files.slack.com/files-pri/' + TEAM + '-' + file.id + '/' + file.name;
  const outputId = 'F0REPORT' + suffix;
  const permalink = 'https://fixture.slack.com/files/' + BOT + '/' + outputId + '/' + filename;
  const root = timestamp();
  const marker = randomUUID();
  const header = 'city,dock,crates,private\n';
  const rows = paged ? ('Other,west,0,'.padEnd(49_999 - header.length, 'x') + '🚚\n' + 'Other,west,0,none\n'.repeat(900)) : '';
  const source = header + rows + 'Montréal,east,42,' + marker + '\n';
  const draft = 'The unchecked report is ready in the sandbox.';
  const document = { path: '/home/user/' + filename, filename };
  const steps = [
    { name: 'read_slack_file', args: { file: 'file:1' } },
    ...(paged ? [{ name: 'read_slack_file', args: (body) => ({ file: 'file:1', offset: page(body, 0).nextOffset }) }] : []),
    { name: 'write', args: { path: document.path, content: report } },
    ...(repair ? [{ draft }, { name: 'glob', args: { pattern: '*.txt' } },
      { name: 'complete_file_delivery', args: (body) => {
        assert.ok(resultText(body).includes(filename));
        return { files: [document] };
      } }]
      : [{ name: 'post_artifact', args: document }]),
  ];
  const route = register(root, 'I attached the dock report.', steps);
  route.analysis = [];
  route.observations = 'The shipment sheet contains a row for an east dock.';
  const event = { type: 'message', subtype: 'file_share', channel, channel_type: 'channel', user: OWNER, ts: root,
    text: mention + 'Read the attached spreadsheet and attach an east dock report without the private column.',
    files: [{ ...file, size: Buffer.byteLength(source) }] };
  const mark = lane.slack.wireLog.length;
  const transfers = [];
  const original = globalThis.fetch;
  const api = new URL(process.env.SLACK_API_URL);
  assert.equal(api.hostname, '127.0.0.1');
  const errors = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(input.url ?? input);
    try {
      const headers = new Headers(init?.headers);
      if (url.href === upload) {
        assert.equal(headers.has('authorization'), false);
        const body = Buffer.from(await new Response(init.body).arrayBuffer());
        assert.equal(Number(headers.get('content-length')), body.length);
        assert.deepEqual(body, Buffer.from(report));
        transfers.push('bytes');
        return new Response('OK');
      }
      if ([download, 'https://slack.com/api/files.info'].includes(url.href)) {
        assert.equal(headers.get('authorization'), 'Bearer xoxb-offline-bot-token');
        if (url.href === download) {
          transfers.push('download');
          return new Response(source, { headers: { 'content-type': file.mimetype } });
        }
        assert.equal(init.body.get('file'), file.id);
        transfers.push('metadata');
        return Response.json({ ok: true, file: { ...file, url_private_download: download, size: Buffer.byteLength(source) } });
      }
      assert.equal(url.origin, api.origin);
      if (!url.pathname.startsWith('/api/files.')) return original(input, init);
      assert.equal(headers.get('authorization'), 'Bearer xoxb-offline-bot-token');
      const fields = new URLSearchParams(init.body);
      if (url.pathname === '/api/files.getUploadURLExternal') {
        assert.equal(fields.get('filename'), filename);
        assert.equal(Number(fields.get('length')), Buffer.byteLength(report));
        transfers.push('ticket');
        return Response.json({ ok: true, file_id: outputId, upload_url: upload });
      }
      assert.equal(url.pathname, '/api/files.completeUploadExternal');
      assert.equal(fields.has('channel_id'), false);
      assert.deepEqual(JSON.parse(fields.get('files')).map(({ id }) => id), [outputId]);
      transfers.push('complete');
      if (refused) return Response.json({ ok: false, error: 'missing_scope', needed: 'files:write' });
      return Response.json({ ok: true, files: [{ id: outputId, permalink, size: Buffer.byteLength(report) }] });
    } catch (error) {
      errors.push(error);
      throw error;
    }
  };
  try {
    if (refresh) await refresh(route, steps, () => deliver(event));
    else await deliver(event);
    await deliver(event);
  } finally {
    globalThis.fetch = original;
  }
  if (errors.length) throw errors[0];
  if (!refresh) check(route);
  assert.equal(route.analysis.length, paged ? 0 : 1);
  assert.equal(JSON.stringify(route.analysis).includes(marker), !paged);
  const opening = JSON.stringify(route.requests[0]);
  assert.ok(opening.includes('file:1') && !opening.includes(marker));
  assert.ok(opening.includes(paged ? 'attachment_character_limit_exceeded' : route.observations));
  assert.equal(route.requests.length, steps.length + 1);
  const read = page(route.requests[1], 0);
  assert.equal(read.nextOffset, paged ? 49_999 : undefined);
  const rest = paged ? page(route.requests[2], 1) : undefined;
  assert.equal(rest?.nextOffset, undefined);
  assert.equal(read.text + (rest?.text ?? ''), source);
  assert.deepEqual(transfers, ['metadata', 'download', 'metadata', 'download', 'ticket', 'bytes', 'complete']);
  const writes = lane.slack.wireLog.slice(mark).filter(({ method }) => method.startsWith('chat.'));
  assert.ok(!JSON.stringify(writes).includes(marker));
  const receipt = JSON.parse(resultText(route.requests.at(-1)));
  const ledger = await lane.stores.config.listSlackPublicContext(TEAM, channel, root);
  assert.equal(ledger.length, 2);
  assert.ok(!JSON.stringify(ledger).includes(marker));
  if (refused) {
    assert.deepEqual(receipt, { attached: false, reason: 'missing-scope' });
    const finals = lane.slack.finals().filter((entry) => entry.threadTs === root);
    assert.equal(finals.length, 1);
    const [final] = finals;
    assert.match(final.text, /couldn't attach dock-report.txt because this workspace does not permit uploads/);
    assert.ok(final.text.includes(report.trim()));
    assert.equal(ledger.at(-1).text, final.text);
    assert.deepEqual(writes.map(({ method, ok }) => [method, ok]), [['chat.startStream', true], ['chat.stopStream', true]]);
    assert.ok(!JSON.stringify(writes).includes(permalink) && !JSON.stringify(writes).includes(route.answer));
  } else {
    assert.deepEqual(writes.map(({ method, ok }) => [method, ok]), [['chat.postMessage', true]]);
    const link = '<' + permalink + '|' + filename + '>';
    assert.equal(writes[0].body.text, route.answer + '\n\n' + link);
    assert.equal(writes[0].body.blocks[1].text.text, link);
  }
  const { body } = writes[0];
  assert.equal(body.channel, channel);
  assert.equal(body.thread_ts, root);
  assert.equal(body.username, 'Sprout');
  assert.match(body.icon_url, /\/agent_sprout\/avatar\/\d+$/);
  assert.equal(writes.at(-1).body.blocks.at(-1).elements[0].text,
    'Sprout | local-stub/web-chat-e2e | <https://chickpea.example/admin/agents/agent_sprout|Configure>');
  const expected = { attached: true, filename, byteLength: Buffer.byteLength(report) };
  if (repair) {
    const resumed = route.requests[3];
    const input = resumed.input ?? resumed.messages;
    assert.ok(JSON.stringify(input).includes('<slack_file_delivery_check '));
    if (resumed.messages) {
      assert.ok(JSON.stringify(input).includes(marker));
      assert.deepEqual(input.at(-2), { role: 'assistant', content: [{ type: 'text', text: draft }] });
      assert.ok(resumed.tools.some(({ name }) => name === 'mcp__practice__bash'));
    } else {
      assert.ok(!JSON.stringify(input).includes(draft));
      assert.ok(!JSON.stringify(input).includes(marker));
      assert.ok(input.every((item) => ['developer', 'user'].includes(item.role)));
      assert.ok(resumed.tools.every(({ name }) => ['message_user', 'glob', 'grep', 'read', 'complete_file_delivery',
        'post_artifact', 'stream_answer', 'present_table'].includes(name)));
    }
    assert.equal(receipt.checked, true);
    assert.deepEqual(receipt.files, [expected]);
  } else if (!refused) assert.deepEqual(receipt, expected);
  const followUp = timestamp();
  const next = register(followUp, refused ? 'The upload was refused.' : 'I attached an east dock report.');
  await deliver({ type: 'message', channel, channel_type: 'channel', user: OWNER, ts: followUp,
    thread_ts: root, text: 'What did you attach?' });
  check(next);
  assert.equal(next.instance, route.instance);
  const carried = JSON.stringify(next.requests[0].input);
  assert.ok(!carried.includes(marker) && !carried.includes(draft));
  if (refused) assert.ok(carried.includes("couldn't attach") && !carried.includes(route.answer));
  else assert.ok(carried.includes(route.answer));
  console.log(refused ? 'PASS refused upload' : repair ? 'PASS missing export repaired' : 'PASS Slack attachment, report, replay and follow-up',
    route.harness, { pages: paged ? 2 : 1, bytes: Buffer.byteLength(source) });
}
