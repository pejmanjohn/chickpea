import type { ModelConnection, Vendor } from './model-routing.ts';
import type { StateRpcResult, TagStateRpc } from './state-rpc.ts';
import type { StateRead } from './turn-reads.ts';

export const selectionKeys = (vendor: Vendor) => [
  'provider.' + vendor + '.connection', 'provider.' + vendor + '.authMethod',
];

export async function selectionFromSettings(vendor: Vendor, result: StateRpcResult<unknown>): Promise<StateRpcResult<ModelConnection>> {
  if (result.ok === false) return result;
  const pair = result.value;
  // Only explicit nulls mean absent settings. A short read must never grant an implicit key.
  if (result.ok !== true || !Array.isArray(pair) ||
      ![pair[0], pair[1]].every(value => value === null || typeof value === 'string')) {
    return { ok: false, error: { code: 'internal', message: 'Invalid model selection response.' } };
  }
  const { modelSelection } = await import('./workspace-connection-record.ts');
  return { ok: true, value: modelSelection(vendor, pair[0] ?? undefined, pair[1] ?? undefined) };
}

/** Older owners return null for an unknown batch slot. Carry its fallback in the
 * same round trip, without putting the raw settings in a handoff or read cache. */
export async function readSelectionBatch(stub: Pick<TagStateRpc, 'stateReadBatch'>, reads: readonly StateRead[], legacyOnly = false) {
  const queries = [...reads];
  const selections = [];
  for (const [index, read] of reads.entries()) {
    if (read.method !== 'configModelConnection') continue;
    const vendor = read.args[0] as Vendor;
    selections.push({ index, vendor, fallback: queries.length });
    queries.push({ method: 'settingGetMany', args: [selectionKeys(vendor)] });
  }
  const results = await stub.stateReadBatch(queries);
  const answers = results.slice(0, reads.length);
  for (const { index, vendor, fallback } of selections) {
    // Practice admission needs positive evidence of the old protocol for both vendors.
    if (legacyOnly && answers[index] !== null) return [];
    const pair = results[fallback];
    if (answers[index] === null && pair) answers[index] = await selectionFromSettings(vendor, pair);
  }
  return answers;
}
