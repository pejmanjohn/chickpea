import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ResolvedAssignment } from '../src/config/types.ts';
import { DEFAULT_EGRESS_POLICY } from '../src/config/egress.ts';
import {
  LEDGER_CANARY_CHANNELS_KEY,
  selectSlackExecutionAuthority,
} from '../src/work/authority.ts';

test('the scoped selector defaults legacy and matches only an exact workspace/channel pair', () => {
  const input = {
    workspaceId: 'T_acme',
    channelId: 'C_canary',
    assignment: assignment(),
    egressPolicy: DEFAULT_EGRESS_POLICY,
  };
  assert.deepEqual(selectSlackExecutionAuthority(input), {
    authority: 'legacy', coordinatorKind: 'interactive', authorityEpoch: 1,
  });
  assert.deepEqual(selectSlackExecutionAuthority({
    ...input,
    env: { [LEDGER_CANARY_CHANNELS_KEY]: 'T_other/C_canary,T_acme/C_canary' },
  }), {
    authority: 'ledger', coordinatorKind: 'interactive', authorityEpoch: 1,
  });
  assert.equal(selectSlackExecutionAuthority({
    ...input,
    workspaceId: 'T_other',
    env: { [LEDGER_CANARY_CHANNELS_KEY]: 'T_acme/C_canary' },
  }).authority, 'legacy');
  assert.equal(selectSlackExecutionAuthority({
    ...input,
    env: { [LEDGER_CANARY_CHANNELS_KEY]: '*' },
  }).authority, 'legacy');
});

// Defect caught: a deployment naming a web conversation's id as a canary
// channel, whose turns then ran on the ledger where the conversation's Stop
// does not look.
test('a web conversation is never placed on the ledger canary, even when the deployment names its id', () => {
  const channelId = 'Dweb_abcdefghijklmnop';
  const input = {
    workspaceId: 'T_acme', assignment: assignment(), egressPolicy: DEFAULT_EGRESS_POLICY,
    env: { [LEDGER_CANARY_CHANNELS_KEY]: `T_acme/${channelId},T_acme/D_canary` },
  };
  assert.equal(selectSlackExecutionAuthority({ ...input, channelId }).authority, 'legacy');
  assert.equal(selectSlackExecutionAuthority({ ...input, channelId: 'D_canary' }).authority, 'ledger');
});

test('tool-capable profiles stay on legacy until paired action receipts are enforced', () => {
  const selected = { [LEDGER_CANARY_CHANNELS_KEY]: 'T_acme/C_canary' };
  const base = {
    workspaceId: 'T_acme', channelId: 'C_canary', env: selected,
    egressPolicy: DEFAULT_EGRESS_POLICY,
  };
  assert.equal(selectSlackExecutionAuthority({ ...base, assignment: assignment() }).authority, 'ledger');
  assert.equal(
    selectSlackExecutionAuthority({
      ...base,
      assignment: assignment(),
      legacyOnlyTurn: true,
    }).authority,
    'legacy',
    'explicit Memory/Routine controls retain their established coordinator',
  );
  assert.equal(selectSlackExecutionAuthority({
    ...base,
    assignment: {
      ...assignment(),
      agent: {
        ...assignment().agent,
        mcpServers: [{
          id: 'linear', displayName: 'Linear', url: 'https://mcp.linear.app/mcp',
          transport: 'streamable-http', authMode: 'oauth', headerNames: [], enabled: true,
          lifecycleStatus: 'ready', statusText: 'Connected', discoveredTools: [],
          allowedTools: ['create_issue'],
        }],
      },
    },
  }).authority, 'legacy');
  assert.equal(selectSlackExecutionAuthority({
    ...base,
    assignment: assignment(),
    egressPolicy: { mode: 'open', domains: [] },
  }).authority, 'legacy');
  assert.equal(selectSlackExecutionAuthority({
    ...base,
    assignment: assignment(),
    egressPolicy: { mode: 'allowlist', domains: ['example.com'] },
  }).authority, 'legacy');
});

test('selector rollback changes only future admission decisions', () => {
  const input = {
    workspaceId: 'T_acme', channelId: 'C_canary', assignment: assignment(),
    egressPolicy: DEFAULT_EGRESS_POLICY,
  };
  const enabled = selectSlackExecutionAuthority({
    ...input,
    env: { [LEDGER_CANARY_CHANNELS_KEY]: 'T_acme/C_canary' },
  });
  const rolledBack = selectSlackExecutionAuthority(input);
  assert.equal(enabled.authority, 'ledger');
  assert.equal(rolledBack.authority, 'legacy');
  assert.equal(enabled.authorityEpoch, rolledBack.authorityEpoch);
});

function assignment(): ResolvedAssignment {
  return {
    workspaceId: 'T_acme', channelId: 'C_canary', agentId: 'agent_default',
    model: 'local-stub/canary',
    agent: {
      id: 'agent_default', kind: 'user', revision: 1, name: 'Default', instructions: 'Help.', enabled: true,
      skills: [], mcpServers: [], apiConnections: [], repositories: [],
    },
  };
}
