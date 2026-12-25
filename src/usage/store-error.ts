import { NamedError } from '../core-error.ts';
export class UsageStateError extends NamedError {
  constructor(
    readonly code: string,
    message: string,
    readonly details: Record<string, string> = {},
  ) {
    super(message);
  }
}
