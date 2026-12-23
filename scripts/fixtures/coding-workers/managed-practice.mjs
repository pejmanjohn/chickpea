import { codexEndpoint } from './outbound-practice.mjs';

const mount = process.argv[2];
const record = (event, value) => process.send({ event, value });
const pending = new Map();
let receive;
process.on('message', async ({ id, message, response }) => {
  if (response) {
    const write = pending.get(response.seq);
    if (!write) throw new Error('Unexpected managed response.');
    write(response);
    if (response.done || response.error) pending.delete(response.seq);
    return;
  }
  receive ??= codexEndpoint(mount, message.job.hostId, record, {
    question: 'When will order 42 ship?',
    retries: process.argv[3] === '--provider-check' ? 0 : 2,
    proxy(body, seq, write) {
      pending.set(seq, write);
      process.send({ model: { seq, body } });
    },
  });
  const reply = await receive(message);
  process.send({ id, reply });
});
