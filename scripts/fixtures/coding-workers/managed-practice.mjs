import { codexEndpoint } from './outbound-practice.mjs';

const mount = process.argv[2];
const record = (event, value) => process.send({ event, value });
const pending = new Map();
let receive;
process.on('message', async ({ id, message, response }) => {
  if (response) {
    pending.get(response.seq)?.(response);
    pending.delete(response.seq);
    return;
  }
  receive ??= codexEndpoint(mount, message.job.hostId, record, {
    question: 'When will order 42 ship?',
    retries: 1,
    proxy(body, seq) {
      const { promise, resolve } = Promise.withResolvers();
      pending.set(seq, resolve);
      process.send({ model: { seq, body } });
      return promise;
    },
  });
  const reply = await receive(message);
  process.send({ id, reply });
});
