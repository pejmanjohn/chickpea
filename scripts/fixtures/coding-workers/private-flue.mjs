import { init } from '@flue/runtime';
import { practiceReply, practiceSteps } from '../../../src/agents/practice-steps.ts';
import { ChickpeaTestTurn } from '../../../src/agents/test-turn.ts';

export async function flueTurn(id, dispatch, signal) {
  const handle = init(ChickpeaTestTurn, { id });
  const receipt = await handle.dispatch(dispatch);
  return readFlueTurn(handle, receipt, dispatch.initialData.runtimePlan, signal);
}

export async function readFlueTurn(handle, receipt, plan, signal) {
  const calls = new Map();
  const reply = await handle.read(receipt, { signal, onEvent(chunk) {
    if (chunk.type === 'tool-input') calls.set(chunk.toolCallId, { toolName: chunk.toolName, input: chunk.input });
    if (chunk.type === 'tool-output') calls.get(chunk.toolCallId).output = chunk.output;
  } });
  return { kind: 'answered', ...practiceReply(reply.text), ...practiceSteps(plan, [...calls.values()]) };
}
