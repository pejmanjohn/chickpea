import { createHash } from 'node:crypto';

import { codexEndpoint, shipping } from './outbound-practice.mjs';

const [, , mount, scenario] = process.argv;
const record = (event, value) => process.send({ event, value });
let receive;
process.on('message', async ({ id, message }) => {
  receive ??= codexEndpoint(mount, message.job.hostId, record, {
    question: 'When will order 42 ship?',
    retries: 1,
    measure: true,
    followUp(body, n) {
      record('followUp', createHash('sha256').update(JSON.stringify(body)).digest('hex'));
      if (scenario === 'loss') return;
      if (['retry', 'revoked'].includes(scenario) && n === 2) return { httpStatus: 503 };
      if (scenario === 'refused') return { httpStatus: 403 };
      return { type: 'message', role: 'assistant', phase: 'final_answer', id: 'msg_answer',
        content: [{ type: 'output_text', text: shipping }] };
    },
  });
  const reply = await receive(message);
  process.send({ id, reply });
});
