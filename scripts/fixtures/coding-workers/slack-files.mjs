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

export async function slackFiles({ lane, timestamp, register, deliver, check, mention, resultText }, paged, refresh) {
  const suffix = refresh ? '03' : paged ? '02' : '01';
  const file = { id: 'F0ORDERS' + suffix, name: 'deliveries.csv', mimetype: 'text/csv', filetype: 'csv' };
  const download = 'https://files.slack.com/files-pri/' + TEAM + '-' + file.id + '/' + file.name;
  const outputId = 'F0REPORT' + suffix;
  const permalink = 'https://fixture.slack.com/files/' + BOT + '/' + outputId + '/' + filename;
  const root = timestamp();
  const marker = randomUUID();
  const header = 'city,dock,crates,private\n';
  const rows = paged ? ('Other,west,0,'.padEnd(49_999 - header.length, 'x') + '🚚\n' + 'Other,west,0,none\n'.repeat(900)) : '';
  const source = header + rows + 'Montréal,east,42,' + marker + '\n';
  const steps = [
    { name: 'read_slack_file', args: { file: 'file:1' } },
    ...(paged ? [{ name: 'read_slack_file', args: (body) => ({ file: 'file:1', offset: page(body, 0).nextOffset }) }] : []),
    { name: 'write', args: { path: '/home/user/' + filename, content: report } },
    { name: 'post_artifact', args: { path: '/home/user/' + filename, filename } },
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
  assert.equal(route.requests.length, paged ? 5 : 4);
  const read = page(route.requests[1], 0);
  assert.equal(read.nextOffset, paged ? 49_999 : undefined);
  const rest = paged ? page(route.requests[2], 1) : undefined;
  assert.equal(rest?.nextOffset, undefined);
  assert.equal(read.text + (rest?.text ?? ''), source);
  assert.deepEqual(transfers, ['metadata', 'download', 'metadata', 'download', 'ticket', 'bytes', 'complete']);
  const writes = lane.slack.wireLog.slice(mark).filter(({ method }) => method.startsWith('chat.'));
  assert.ok(!JSON.stringify(writes).includes(marker));
  assert.deepEqual(writes.map(({ method, ok }) => [method, ok]), [['chat.postMessage', true]]);
  const { body } = writes[0];
  assert.equal(body.channel, channel);
  assert.equal(body.thread_ts, root);
  assert.equal(body.username, 'Sprout');
  assert.match(body.icon_url, /\/agent_sprout\/avatar\/\d+$/);
  const link = '<' + permalink + '|' + filename + '>';
  assert.equal(body.text, route.answer + '\n\n' + link);
  assert.equal(body.blocks[1].text.text, link);
  assert.equal(body.blocks.at(-1).elements[0].text,
    'Sprout | local-stub/web-chat-e2e | <https://chickpea.example/admin/agents/agent_sprout|Configure>');
  assert.deepEqual(JSON.parse(resultText(route.requests.at(-1))),
    { attached: true, filename, byteLength: Buffer.byteLength(report) });
  const ledger = await lane.stores.config.listSlackPublicContext(TEAM, channel, root);
  assert.equal(ledger.length, 2);
  assert.ok(!JSON.stringify(ledger).includes(marker));
  const followUp = timestamp();
  const next = register(followUp, 'I attached an east dock report.');
  await deliver({ type: 'message', channel, channel_type: 'channel', user: OWNER, ts: followUp,
    thread_ts: root, text: 'What did you attach?' });
  check(next);
  assert.equal(next.instance, route.instance);
  const carried = JSON.stringify(next.requests[0].input);
  assert.ok(carried.includes(route.answer) && !carried.includes(marker));
  console.log('PASS Slack attachment, report, replay and follow-up', route.harness, { pages: paged ? 2 : 1, bytes: Buffer.byteLength(source) });
}
