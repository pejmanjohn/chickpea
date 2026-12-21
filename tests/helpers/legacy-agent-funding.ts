import type { StateDb } from '../../src/state/state-db.ts';

/** The abandoned schema can still be present when an older installation opens. */
export function installLegacyAgentFunding(db: StateDb): void {
  db.exec(`CREATE TABLE IF NOT EXISTS config_agent_funding (
    agent_id TEXT NOT NULL PRIMARY KEY REFERENCES config_agents(id) ON DELETE CASCADE,
    credential_incarnation TEXT NOT NULL,
    engine_id TEXT NOT NULL,
    model_pin TEXT NOT NULL,
    owner_membership_id TEXT NOT NULL,
    agent_revision INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
}
