import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import test from 'node:test';

/**
 * Every account write ends in config/store.ts `writeConnectionAccount`, which
 * drops `keySending` or `hostPaths` when the legacy fields beside them no
 * longer say what they stand for. A ready v2 row that lost them would keep a
 * key no build reads, so the only write allowed to change the legacy key
 * fields is Admin's switch to a sign-in, whose tombstone clears every slot.
 * This walk classifies each site; a new one fails here until it is classified.
 */
const CALL = /\b(putConnectionAccount|putConnectionAccountIfCurrent|switchConnectionAccountToSignIn)\(/g;

type Site = { file: string; callee: string; args: string };

/** The fields keySending and hostPaths project to, set by name or shorthand. */
const LEGACY_KEY_FIELD = /\b(?:headerName|headerValuePrefix|authMode|credentialHeaderName|credentialValuePrefix|credentialOptional|allowedHosts|pathPrefixes|keySending|hostPaths)\s*[:,}]/;

/** The written policy literal, `policy: { ... }`, or '' when the policy is not an object literal. */
function policyLiteral(args: string): string {
  const start = args.indexOf('policy: {');
  if (start < 0) return '';
  let depth = 0;
  for (let index = start + 'policy: '.length; index < args.length; index += 1) {
    if (args[index] === '{') depth += 1;
    else if (args[index] === '}' && (depth -= 1) === 0) return args.slice(start, index + 1);
  }
  return args.slice(start);
}

/** Sets no legacy key field, and spreads no variable but the stored policy into the written one. */
function keepsKeyFields(args: string): boolean {
  return !LEGACY_KEY_FIELD.test(args) && !/, \.\.\.[A-Za-z_]/.test(policyLiteral(args));
}

const CLASSES: ReadonlyArray<{ why: string; matches: (site: Site) => boolean }> = [
  {
    why: 'switches to a sign-in: the store drops the new fields and the caller tombstones every slot',
    matches: ({ callee }) => callee === 'switchConnectionAccountToSignIn',
  },
  {
    why: 'writes the policy it read, unchanged',
    matches: ({ args }) => !/\bpolicy\b/.test(args),
  },
  {
    why: 'spreads the policy it read and changes no legacy key field',
    matches: ({ args }) => keepsKeyFields(args) && (
      /policy: \{ \.\.\.(?:account|withoutIdentity|selected\.account)\.policy\b/.test(args) ||
      /policy: withAttention\((?:account\.)?policy\b/.test(args) ||
      // management/mcp-listing.ts: spreads the policy and sets only discoveredTools and toolsListed.
      /policy: \{ \.\.\.withListing\(policy, /.test(args) ||
      /policy: withoutPendingKey\(changes\.policy \?\? account\.policy\)/.test(args)),
  },
  {
    why: 'a pending MCP sign-in re-request: spreads the policy it read (`const policy = withoutIdentity.policy`)',
    matches: ({ file, args }) => file === 'src/admin/routes.ts' && keepsKeyFields(args) &&
      /policy: \{ \.\.\.policy, allowedTools, toolPolicies\b/.test(args),
  },
  {
    why: 'an Agent write: its policy comes from agentConnectionWrites, which the *AfterWrite functions carried',
    matches: ({ file, args }) => file === 'src/connections/store.ts' && /policy: input\.policy\b/.test(args),
  },
  {
    why: 'a catalog connection\'s policy, from a preset that has no new fields',
    matches: ({ file, args }) => file === 'src/management/setup-routes.ts' && /policy: nextPolicy\b/.test(args),
  },
  {
    why: 'a typed key saved as pending: the policy spreads the check\'s or the stored one',
    matches: ({ file, args }) => file === 'src/management/typed-key.ts' && args.startsWith('{ ...account, policy }'),
  },
  {
    why: 'a client-credentials setup\'s attempt and pending reason: the policy spreads the stored one, and a custom sign-in holds neither field',
    matches: ({ file, args }) => file === 'src/management/setup-routes.ts' &&
      /^\{ \.\.\.(?:account|working\.account), policy: \{ \.\.\.policy, oauthAttemptId: /.test(args),
  },
  {
    why: 'an authorization-code setup\'s new attempt and pending reason: the policy spreads the stored one, and a custom sign-in holds neither field',
    matches: ({ file, args }) => file === 'src/management/setup-routes.ts' &&
      (/^\{ \.\.\.withoutIdentity, lifecycle: 'pending', policy: \{ \.\.\.policy, oauthAttemptId: /.test(args) ||
        /^\{ \.\.\.entry\.account, policy: \{ \.\.\.policy, pendingKey: /.test(args)),
  },
  {
    why: 'a managed account\'s resource choice: managed policies hold neither field',
    matches: ({ file, args }) => file === 'src/connections/store.ts' && args.startsWith('{ ...account, policy, lifecycle }'),
  },
];

function sites(): Site[] {
  return globSync('src/**/*.ts').flatMap((file) => {
    const text = readFileSync(file, 'utf8');
    return [...text.matchAll(CALL)].flatMap((match): Site[] => {
      const open = match.index + match[0].length - 1;
      let depth = 0;
      let end = open;
      for (; end < text.length; end += 1) {
        if (text[end] === '(') depth += 1;
        else if (text[end] === ')' && (depth -= 1) === 0) break;
      }
      const args = text.slice(open + 1, end).replace(/\s+/g, ' ').trim();
      const definition = /(?:function|async)\s*$/.test(text.slice(Math.max(0, match.index - 16), match.index)) || /^\w+\??:/.test(args);
      return definition ? [] : [{ file, callee: match[1]!, args }];
    });
  });
}

test('every connection account write keeps keySending and hostPaths, except Admin\'s switch to a sign-in', () => {
  const found = sites();
  assert.ok(found.length >= 30, `found ${found.length} write sites`);
  const unclassified = found.filter((site) => !CLASSES.some(({ matches }) => matches(site)));
  assert.deepEqual(unclassified.map(({ file, args }) => `${file}: ${args.slice(0, 100)}`), [],
    'classify each new account write in tests/key-sending-writers.test.ts');
  const switches = found.filter(({ callee }) => callee === 'switchConnectionAccountToSignIn');
  assert.deepEqual(switches.map(({ file }) => file), ['src/admin/routes.ts']);
  assert.match(switches[0]!.args, /authMode: 'oauth', headerNames: \[\]/);
});
