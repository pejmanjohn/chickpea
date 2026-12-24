import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** A connection turned off says why: only connections/store.ts writes needs_attention, beside its reason. */
const OWNER = 'src/connections/store.ts';

const WRITES_NEEDS_ATTENTION =
  /\blifecycle\s*:\s*(?:[^,;\n]*\?[^,;\n]*)?['"`]needs_attention['"`]|['"`]needs_attention['"`]\s+as\s+const\b/;

const ALLOWED = new Map<string, string>([
  ['src/config/store.ts', 'Reserves an unused account for disconnect in the same transaction that checks for attachments. It does not diagnose a sign-in failure.'],
  ['src/connections/slack-authorization.ts',
    'Creates a personal account waiting for its first sign-in; it was never on, so there is no reason to give.'],
  ['src/management/mcp-v5/reads.ts', 'An Agent\'s own Slack app status, not a connection lifecycle.'],
  ['src/slack/agent-presence/reconciler.ts', 'An Agent\'s own lifecycle when its Slack user group fails, not a connection\'s.'],
]);

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(?:[cm]?[jt]s|tsx)$/.test(entry.name) ? [path] : [];
  });
}

function writers(): Map<string, string> {
  const found = new Map<string, string>();
  for (const path of sourceFiles(join(ROOT, 'src'))) {
    const line = readFileSync(path, 'utf8').split('\n').find((text) => WRITES_NEEDS_ATTENTION.test(text));
    if (line !== undefined) found.set(relative(ROOT, path).split(sep).join('/'), line.trim());
  }
  return found;
}

test('only connections/store.ts and the modules listed with a reason write needs_attention', () => {
  const found = writers();
  const unlisted = [...found].filter(([path]) => path !== OWNER && !ALLOWED.has(path)).map(([path, line]) => `${path}: ${line}`);
  assert.deepEqual(unlisted, [],
    'turn a connection off with demoteConnectionAccount or another helper in src/connections/store.ts, which records why');
  const stale = [...ALLOWED.keys()].filter((path) => !found.has(path));
  assert.deepEqual(stale, [], 'an allowed module no longer writes needs_attention; remove its entry');
});

test('the scan finds needs_attention written as a literal or as const', () => {
  for (const line of [
    "{ ...account, lifecycle: 'needs_attention' },",
    'lifecycle: "needs_attention",',
    "const updated = { ...account, lifecycle: 'needs_attention' as const };",
    ": 'needs_attention' as const,",
    "lifecycle: failed ? 'needs_attention' : 'ready',",
    "lifecycle: !token || expired ? 'needs_attention' : 'ready',",
  ]) assert.match(line, WRITES_NEEDS_ATTENTION, line);
  for (const line of [
    "if (account.lifecycle === 'needs_attention') return;",
    "account.lifecycle !== 'needs_attention'",
    "lifecycle: 'pending' | 'ready' | 'needs_attention';",
  ]) assert.doesNotMatch(line, WRITES_NEEDS_ATTENTION, line);
});
