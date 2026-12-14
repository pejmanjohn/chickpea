import * as v from 'valibot';

import { sha256HexNode } from '../security/digest.ts';
import type { PracticeModelRequest } from './practice-model-request.ts';

const id = v.pipe(v.string(), v.startsWith('msg_'), v.transform((id) => id.slice(4)), v.uuid(), v.toLowerCase());
const part = v.pipe(v.object({ type: v.literal('input_text'), text: v.string() }), v.transform(({ text }) => text));
const developer = { type: v.literal('message'), id, role: v.literal('developer') };
const user = v.object({ type: v.literal('message'), id, role: v.literal('user'), content: v.strictTuple([part]) });
const opening = v.strictTuple([
  v.object({ ...developer, content: v.strictTuple([part]) }),
  v.object({ ...developer, content: v.strictTuple([part, part]) }),
  user, user,
]);

function environment(at: number) {
  const day = new Date(at).toISOString().slice(0, 10);
  return '<environment_context>\n  <current_date>' + day + '</current_date>\n  <timezone>Etc/UTC</timezone>\n</environment_context>';
}

export function codexOpening(input: PracticeModelRequest['input'], contextDigest: string, openedAt: number) {
  const parsed = v.safeParse(opening, input, { abortEarly: true });
  if (!parsed.success || new Set(parsed.output.map(({ id }) => id)).size !== 4) return;
  const [instructions, policy, clock, question] = parsed.output;
  if (sha256HexNode(JSON.stringify(policy.content)) !== contextDigest) return;
  const now = Date.now();
  if (openedAt > now || (clock.content[0] !== environment(openedAt) && clock.content[0] !== environment(now))) return;
  return { instructions: instructions.content[0], message: question.content[0] };
}
