/**
 * The claimed QA lanes, as one dependency-free list for scripts.
 *
 * The deploy wrapper reads it on every path, including ordinary production
 * deploys, so this module must stay free of imports. src/config/qa-targets.ts
 * holds the same list for TypeScript; tests/qa-lanes.test.ts keeps them equal.
 */
export const QA_LANES = Object.freeze(['amber', 'cobalt', 'violet']);

// Shared imports and each machine's evidence must agree on what identifies an installation.
export const LANE_INSTALLATION_FIELDS = Object.freeze([
  'workerName', 'workspaceId', 'authDatabaseId', 'slackAppId', 'botUserId', 'bindingIdentities.TAG_STATE',
]);

export function isQaLane(value) {
  return typeof value === 'string' && QA_LANES.includes(value);
}

// The registry validates historical revisions as well as the current one.
export function isCobaltGrid(target, coordinates) {
  return target === 'cobalt' && coordinates?.workerName === `chickpea-${target}-grid`
    && coordinates.authDatabaseName === `chickpea-auth-db-${target}-grid`;
}
