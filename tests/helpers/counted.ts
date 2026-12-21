/** Records every store method called through `target`, by `prefix.method`. */
export function counted<T extends object>(target: T, calls: string[], prefix: string): T {
  return new Proxy(target, {
    get(store, property, receiver) {
      const value = Reflect.get(store, property, receiver) as unknown;
      if (typeof value !== 'function' || property === 'close') return value;
      return (...args: unknown[]) => {
        calls.push(`${prefix}.${String(property)}`);
        return (value as (...input: unknown[]) => unknown).apply(store, args);
      };
    },
  });
}
