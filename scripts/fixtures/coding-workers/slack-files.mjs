import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BOT, OWNER, PUBLIC_CHANNEL as channel, TEAM } from '../../../tests/helpers/web-chat-lane.ts';

const file = { id: 'F0ORDERS01', name: 'deliveries.csv', mimetype: 'text/csv', filetype: 'csv' };
const download = 'https://files.slack.com/files-pri/' + TEAM + '-' + file.id + '/' + file.name;
const upload = 'https://uploads.slack.test/offline';
const outputId = 'F0REPORT01';
const filename = 'dock-report.txt';
const permalink = 'https://fixture.slack.com/files/' + BOT + '/' + outputId + '/' + filename;
const report = 'Montréal, east dock: 42 crates.\n';

export async function slackFiles({ lane, timestamp, register, deliver, check, mention }) {
  const root = timestamp();
  const marker = randomUUID();
  const source = 'city,dock,crates,private\nMontréal,east,42,' + marker + '\n';
  const route = register(root, 'I attached the dock report.', [
    { name: 'read_slack_file', args: { file: 'file:1' } },
    { name: 'write', args: { path: '/home/user/' + filename, content: report } },
    { name: 'post_artifact', args: { path: '/home/user/' + filename, filename } },
  ]);
  route.analysis = [];
  route.observations = 'The shipment sheet contains a row for an east dock.';
  const event = { type: 'message', subtype: 'file_share', channel, channel_type: 'channel', user: OWNER, ts: root,
    text: mention + 'Read the attached spreadsheet and attach a dock report without the private column.',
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
    await deliver(event);
    await deliver(event);
  } finally {
    globalThis.fetch = original;
  }
  if (errors.length) throw errors[0];
  check(route);
  assert.equal(route.analysis.length, 1);
  assert.ok(JSON.stringify(route.analysis).includes(marker));
  const opening = JSON.stringify(route.requests[0]);
  assert.ok(opening.includes('file:1') && opening.includes(route.observations) && !opening.includes(marker));
  assert.equal(route.requests.length, 4);
  const read = JSON.parse(JSON.parse(route.requests[1].input.at(-1).output));
  assert.equal(read.text, source);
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
  assert.deepEqual(JSON.parse(route.requests.at(-1).input.at(-1).output),
    { attached: true, filename, byteLength: Buffer.byteLength(report) });
  const ledger = await lane.stores.config.listSlackPublicContext(TEAM, channel, root);
  assert.equal(ledger.length, 2);
  assert.ok(!JSON.stringify(ledger).includes(marker));
  console.log('PASS Slack attachment, file read, report and replay');
}
