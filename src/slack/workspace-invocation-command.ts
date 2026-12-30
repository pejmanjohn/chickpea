import { shadowRunExecutionId } from '../work/lifecycle.ts';
import type { RunId } from '../work/types.ts';

/** Only the receipt ID is new. The remaining fields must match an
 * existing installation reservation. No grant travels with this RPC. */
export interface WorkspaceInvocationCommand {
  installationId: string;
  runId: string;
  executionId: string;
  fence: 1;
  targetDigest: string;
  receiptId: string;
}

const fields = ['installationId', 'runId', 'executionId', 'fence', 'targetDigest', 'receiptId'] as const;
const receipt = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export type ParsedWorkspaceInvocation = NonNullable<ReturnType<typeof parseWorkspaceInvocation>>;

export function parseWorkspaceInvocation(input: unknown) {
  if (!input || typeof input !== 'object' || Object.getPrototypeOf(input) !== Object.prototype ||
      Reflect.ownKeys(input).length !== fields.length) return;
  for (const field of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(input, field);
    if (!descriptor?.enumerable || !('value' in descriptor)) return;
  }
  const { installationId, runId, executionId, fence, targetDigest, receiptId } = input as WorkspaceInvocationCommand;
  if (typeof installationId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(installationId) ||
      typeof runId !== 'string' || !/^run_[a-f0-9]{40}$/.test(runId) || fence !== 1 ||
      typeof targetDigest !== 'string' || !/^[0-9a-f]{64}$/.test(targetDigest) ||
      typeof receiptId !== 'string' || !receipt.test(receiptId)) return;
  const run = runId as RunId;
  const execution = shadowRunExecutionId(run, 1);
  if (executionId !== execution) return;
  return Object.freeze({ installationId, runId: run, executionId: execution, fence, targetDigest, receiptId } as const);
}
