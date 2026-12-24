// Keep the class identity out of the error's enumerable fields and wire format.
// A deserialized object cannot opt into Core codes by setting name or constructor.
const classes = new WeakMap<object, string>();
const names = new Set<string>();
export const coreErrorNames: ReadonlySet<string> = names;

export function registerCoreError(error: Error): void {
  const kind = Object.getPrototypeOf(error).constructor.name;
  classes.set(error, kind);
  names.add(kind);
}

export class CoreError extends Error {
  constructor(message?: string, options?: ErrorOptions) {
    super(message, options);
    registerCoreError(this);
  }
}

export function coreErrorKind(value: object): string | undefined {
  return classes.get(value);
}

// For classes that already exposed their class name as Error.name.
export class NamedError extends CoreError {
  constructor(message?: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}
