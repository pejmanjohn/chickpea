import { engineIds, specs } from '../sandbox/native/engine-spec.ts';
import type { UsageOperationDetail } from './types.ts';

// The ledger records the route. Customer reports identify the model's vendor.
export const engineVendors: ReadonlyMap<string, string> = new Map(
  engineIds.map((id) => [id, specs[id].provider.slice(0, -1)]),
);

export function customerProvider(provider: string | null): string | null {
  return provider === null ? null : engineVendors.get(provider) ?? provider;
}

export function customerModel(model: string | null): string | null {
  if (!model) return model;
  const slash = model.indexOf('/');
  if (slash < 0) return model;
  return customerProvider(model.slice(0, slash)) + model.slice(slash);
}

/** Match activity attribution: last returned pair, then last requested, then admission. */
export function customerUsageModel({ operation, measurements }: UsageOperationDetail): string | null {
  const last = measurements.at(-1);
  const pair = (provider: string | null | undefined, model: string | null | undefined) =>
    provider && model ? `${customerProvider(provider)}/${model}` : null;
  return pair(last?.returnedProvider, last?.returnedModel) ?? pair(last?.requestedProvider, last?.requestedModel) ??
    pair(operation.requestedProvider, operation.requestedModel);
}
