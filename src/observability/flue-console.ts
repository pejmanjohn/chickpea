import { errorWithFrames, isException, knownErrorKind } from './error-facts.ts';

// Flue 2.3.1 logs before notifying subscribers. Its renderer has already
// flattened the exception, so keep only its reference and known error type.
const notices = [
  'Startup submission reconciliation failed:', 'Terminating malformed submission (sequence %d):',
  'Skipping invalid workspace skill', 'Skipping MCP tool', 'Model', 'Conversation fold checkpoint',
  'SandboxFactory.createSessionEnv is deprecated',
];

function label(line: string): string {
  if (line.startsWith('[flue]')) {
    const [, ref, type] = /^\[flue\]( \[err_[A-Z0-9]{26}\])?(?: \[(\w+)\])?/.exec(line)!;
    if (ref || type) return '[flue]' + (ref ?? '') + (knownErrorKind(type) ? ' [' + type + ']' : '');
    const notice = notices.find(text => line.startsWith('[flue] ' + text));
    return notice ? '[flue] ' + notice : '[flue]';
  }
  const colon = line.indexOf(':', line.indexOf(']') + 1);
  return colon < 0 ? line : line.slice(0, colon + 1);
}

function project(value: unknown) {
  try {
    return isException(value) ? errorWithFrames(value) : value;
  } catch {
    return { kind: 'unknown' };
  }
}

for (const level of ['error', 'warn', 'info', 'debug', 'log'] as const) {
  const write = console[level].bind(console);
  console[level] = (...args: unknown[]) => {
    const first = args[0];
    if (typeof first !== 'string' || !first.startsWith('[flue')) return write(...args);
    try {
      write(label(first), ...args.slice(1).map(project));
    } catch {
      // A hostile exception or a failing console must not break recovery.
      try { write('[flue]', { kind: 'unknown' }); } catch { /* unavailable sink */ }
    }
  };
}
