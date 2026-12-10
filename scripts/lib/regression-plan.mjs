// Bounded, credential-free checks. Live Slack and real-model evaluation are
// deliberately separate so this command never needs a browser or consent.
// The clean HEAD export executes these checks under the runner's Node and
// isolated environment. Keep this inventory shared with receipt coverage.
export const SOURCE_EXPORT_CHECKS = [
  'npm:test', 'npm:typecheck', 'scripts/verify-flue-offline-turn.mjs',
  'npm:verify:durability', 'npm:verify:providers',
];
export const REGRESSION_AREAS = Object.freeze({
  releases: ['release-manifest', 'additive-migrations', 'config-storage-contract', 'build-identity', 'release-update-check', 'support-report', 'installation-routes', 'upgrade-source', 'upgrade-installation', 'upgrade-receipt', 'upgrade', 'upgrade-baseline'],
  delivery: ['slack-admission', 'slack-thread-context', 'gateway-inbox', 'gateway-session-runner', 'flue-v2-runtime-regressions', 'file-delivery-completion', 'file-delivery-completion-runtime', 'file-delivery-streaming-runtime', 'slack-presentation-eval', 'slack-approval-intent-eval', 'slack-typed-approval', 'hosted-admission', 'hosted-object-inventory', 'hosted-object-export-erase', 'hosted-object-storage-workerd', 'hosted-pending-work'],
  agents: ['slack-approval-from-person', 'slack-typed-approval', 'management-policy', 'management-security-regression', 'management-agent-creation-welcome', 'management-agent-parity', 'slack-proposal-approval-readback', 'agent-authoring-guide', 'hosted-admission'],
  routines: ['routine-schedule', 'routine-scheduler', 'environment-routine-due', 'routine-delivery', 'routine-workflow', 'routine-channel-destination', 'schedule-contract-evaluation', 'hosted-object-inventory', 'hosted-pending-work'],
  connections: ['connection-accounts', 'managed-authorization-flow', 'api-connection-runtime', 'managed-connections', 'hosted-managed-connections', 'hosted-connection-reconcile', 'hosted-feature-guards', 'hosted-connection-revocation'],
  memory: ['agent-memory', 'memory-runtime', 'memory-validation'],
  skills: ['skill-import', 'management-skill-import', 'connector-skills'],
  auth: ['slack-install-oauth', 'slack-oidc', 'auth-principal', 'admin-authorization', 'better-auth-backend-contract', 'better-auth-postgres', 'slack-credentials', 'slack-auth-recovery', 'deployment-recovery', 'auth-recovery', 'hosted-slack-recovery', 'hosted-credential-operations', 'hosted-identity-retention', 'hosted-owner-assignment'],
  admin: ['admin-page', 'agent-admin-routes', 'admin-authorization'],
  providers: ['provider-runtime-models', 'cloudflare-provider', 'runtime-model-route-evidence'],
  // These four areas name test groups for run records and --area. They have no
  // source rules on purpose: a change under src/sandbox, src/browser, src/usage
  // or src/activity stays unclassified and still runs the full suite.
  sandbox: ['sandbox-artifact-tool', 'sandbox-cloudflare-policy', 'sandbox-coding-task-stop', 'sandbox-deploy-preflight', 'sandbox-egress-handler', 'sandbox-git-identity', 'sandbox-lifecycle', 'sandbox-progress', 'sandbox-reconnect', 'sandbox-select', 'sandbox-session-cap', 'sandbox-settings', 'sandbox-workspace-lifecycle', 'sandbox-workspace-skill', 'sandbox-workspace-task', 'sandbox-workspace-tools', 'agent-guest-sandbox', 'runtime-plan-sandbox', 'admin-sandbox-status', 'slack-coding-task-progress'],
  browser: ['browser-actions', 'browser-cdp', 'browser-logins', 'browser-mounting', 'browser-page', 'browser-provider', 'browser-settings', 'browser-tools', 'browser-totp', 'browser-turn-session', 'admin-browser-settings', 'slack-browser-action-admission'],
  usage: ['usage-cloudflare-proxy', 'usage-store-contract', 'usage-telemetry-contract', 'usage-validation', 'admin-usage-routes', 'usage/connector-usage', 'usage/interaction-capture', 'usage/interactive-capture', 'usage/pricing-catalog', 'usage/pricing-estimate', 'price-review', 'usage/provider-guidance', 'usage/retention', 'usage/routine-capture'],
  activity: ['activity-lifecycle', 'activity-status', 'activity-telemetry', 'admission-activity'],
  verification: ['node-version', 'kickoff-doctor', 'lane-readiness', 'lane-selection', 'lane-slack', 'lane-browser-tab', 'verify-smoke', 'smoke-ledger-shared', 'verification-record', 'verification-regression', 'verification-offline', 'verification-transition', 'verification-host', 'verification-fixtures', 'environment-registry', 'environment-preflight', 'environment-preflight-2', 'environment-preflight-3', 'environment-wait', 'environment-capabilities', 'lane-lease', 'lane-lease-commands', 'qa-candidate', 'live-contract-coordinator', 'live-contract-lock', 'schedule-contract-evaluation', 'deploy-with-epilogue', 'deploy-with-epilogue-2', 'local-worker-lane', 'live-contract-schema', 'live-contract-runner', 'oss-export'],
});

const rules = [
  [/^scripts\/(?:upgrade\.mjs|lib\/(?:upgrade-[a-z-]+|inspect-deployment|auth-schema)\.mjs)/, ['releases']],
  [/^(?:release(?:-source)?\.json|src\/release\/|scripts\/(?:verify-release|lib\/(?:build-identity|release-manifest|additive-migrations))\.mjs)/, ['releases']],
  [/^(?:evals\/schedule-contract\/|scripts\/(?:evaluate-schedule-contract|lib\/schedule-contract-evaluation)\.mjs)/, ['routines', 'verification']],
  [/^(?:evals\/slack-presentation\/|scripts\/(?:evaluate-slack-presentation|lib\/slack-presentation-evaluation)\.mjs)/, ['delivery']],
  [/^(?:evals\/slack-approval-intent\/|scripts\/evaluate-slack-approval-intent\.mjs)/, ['delivery']],
  [/^scripts\/(?:verify-host|lib\/verification-(?:host|scope))\.mjs$/, ['verification']],
  [/^src\/slack\/(?:install-oauth|installation-credentials|credential-keyring|setup|gateway\/installation-authority)/, ['auth', 'delivery']],
  [/^src\/slack\//, ['delivery']],
  [/^src\/agents\//, ['agents', 'delivery']],
  [/^src\/management\//, ['agents', 'routines', 'connections', 'skills']],
  [/^src\/routines\//, ['routines']],
  [/^src\/connections\//, ['connections']],
  [/^src\/memory\//, ['memory']],
  [/^src\/(?:auth|identity)\//, ['auth']],
  [/^(?:src\/admin\/|assets\/admin-ui\/)/, ['admin']],
  [/^src\/(?:cloudflare-provider\.ts|model-compat\/|model-catalog\/)/, ['providers']],
  [/^(?:qa\/live\/|\.(?:agents|claude)\/skills\/chickpea-live-verification\/|scripts\/(?:verify-regression\.mjs|verification-(?:record|fixtures)\.mjs|verify-qa-candidate\.mjs|verify-live-kickoff\.mjs|verify-smoke\.mjs|lane-slack\.mjs|live-test-resource-ledger\.mjs|deploy-with-epilogue\.mjs|chickpea-(?:environment|local-worker)\.mjs|lib\/(?:verification-[a-z-]+|kickoff-doctor|lane-browser-probe|lane-browser-tab|lane-readiness(?:-probe)?|lane-selection|smoke-(?:cases|ledger(?:-shared)?)|slack-readback|qa-candidate|private-evidence|regression-plan|environment-[^/]+|lane-lease(?:-commands)?|local-worker-(?:lane|inspection))\.mjs))/, ['verification']],
];

// The checks after the suite use reserved ports and their own temporary state,
// so they run together as one group. The Node proofs share one Node build
// instead of each rebuilding dist/. The clean export stays last and alone.
const SERIAL_STEPS = new Set([
  'verify:hygiene', 'build', 'verify:worker-closure', 'test', 'typecheck', 'verify:cf-smoke:alarm', 'verify:oss-export',
]);
const NODE_BUILD_SCRIPTS = new Set(['verify:node-scheduler-capability', 'verify:providers', 'verify:durability', 'verify:node-scheduler-offline']);
function groupProofs(steps) {
  const isProof = (step) => step.kind === 'node' || (step.kind === 'npm' && !SERIAL_STEPS.has(step.script));
  const proofs = steps.filter(isProof);
  if (proofs.length === 0) return steps;
  const first = steps.indexOf(proofs[0]);
  const nodeBuild = proofs.some((step) => step.kind === 'node' || NODE_BUILD_SCRIPTS.has(step.script))
    ? [{ kind: 'npm', script: 'flue:build' }] : [];
  return [...steps.slice(0, first), ...nodeBuild, ...proofs.map((step) => ({ ...step, group: 'proofs' })),
    ...steps.slice(first).filter((step) => !isProof(step))];
}

const nodeRuntimeFiles = /^(?:src\/(?:db\.node|node-background)\.ts|vite\.node\.config\.ts|scripts\/(?:start-node|chickpea-node|verify-node-scheduler-[a-z]+)\.mjs|scripts\/lib\/offline-harness\.mjs|package(?:-lock)?\.json|\.nvmrc)$/;

export function createRegressionPlan({ mode = 'changed', areas = [], files = [], testFiles = [] } = {}) {
  if (!['changed', 'regression', 'release'].includes(mode)) throw new Error('mode must be changed, regression, or release');
  for (const area of areas) {
    if (!Object.hasOwn(REGRESSION_AREAS, area)) throw new Error(`Unknown area: ${area}`);
  }
  const selected = new Set(areas);
  const directlyChangedTests = new Set();
  const unclassified = [];
  // This composition module owns setup/auth, connection callbacks, and Agent
  // configuration as well as Admin. A UI-only selection would miss regressions.
  const broadChanges = files.filter((file) => file === 'src/admin/routes.ts');
  for (const file of files) {
    const match = rules.find(([pattern]) => pattern.test(file));
    if (match) match[1].forEach((area) => selected.add(area));
    else if (/^tests\/(?:usage\/)?[^/]+\.test\.ts$/.test(file)) {
      if (testFiles.includes(file)) directlyChangedTests.add(file);
      else unclassified.push(file); // Deleting a test cannot produce an empty pass.
      for (const [area, names] of Object.entries(REGRESSION_AREAS)) {
        if (names.some((name) => file === `tests/${name}.test.ts`)) selected.add(area);
      }
    } else if (!/^(?:docs\/.*\.(?:md|txt)$|[^/]+\.(?:md|txt)$|LICENSE$|NOTICE$)/.test(file)) unclassified.push(file);
  }
  const noSelection = areas.length === 0 && files.length === 0;
  // The Node scheduler proof spends most of its time waiting out a crash
  // recovery lease, so a changed plan runs it only when the change can reach
  // the Node runtime or routines, not for every unclassified file.
  const nodeScheduler = mode !== 'changed' || noSelection || selected.has('routines')
    || files.some((file) => nodeRuntimeFiles.test(file));
  const fullTests = mode === 'release' || unclassified.length > 0 || broadChanges.length > 0;
  if (mode !== 'changed' || noSelection || fullTests) {
    Object.keys(REGRESSION_AREAS).forEach((area) => selected.add(area));
  }
  const requestedTests = [...new Set([
    ...[...selected].flatMap((area) => REGRESSION_AREAS[area].map((name) => `tests/${name}.test.ts`)),
    ...directlyChangedTests,
  ])].sort();
  const missing = requestedTests.filter((file) => !testFiles.includes(file));
  if (missing.length) throw new Error(`Regression inventory is stale: ${missing.join(', ')}`);
  const steps = [];
  const npm = (script, args) => steps.push(args ? { kind: 'npm', script, args } : { kind: 'npm', script });
  // Cheapest and most likely to fail first: source hygiene (manifest policy,
  // leak scan, release manifest, lockfile) takes seconds and runs in every
  // plan, including documentation-only changes. Release scans committed HEAD;
  // iteration scans the index and working tree.
  npm('verify:hygiene', mode === 'release' ? undefined : ['--working-tree']);
  const hasChecks = fullTests || requestedTests.length > 0;
  if (hasChecks) {
    // Typecheck starts no server, port or database, so it runs right after
    // hygiene, before the runner takes the host reservation for the build.
    // The full suite typechecks beside its tests instead.
    if (!fullTests) npm('typecheck');
    npm('build');
    // Reads the build the previous step left in dist-cf; later steps rebuild it.
    npm('verify:worker-closure');
    if (fullTests) npm('test');
    else steps.push({ kind: 'tests', files: requestedTests });
  }
  const broad = mode !== 'changed' || noSelection || fullTests;
  const includes = (...values) => values.some((area) => selected.has(area));
  // Then the evaluators that finish in seconds, the offline runtime checks,
  // and finally the two long process-level proofs.
  if (broad || includes('routines')) npm('verify:node-scheduler-capability');
  if (broad || includes('agents', 'routines', 'skills')) npm('evaluate:agent-authoring');
  if (broad || includes('routines')) npm('evaluate:schedule-contract');
  if (broad || includes('admin')) npm('verify:admin-ui');
  if (broad || includes('providers', 'connections')) npm('verify:providers');
  if (broad || includes('delivery')) steps.push({ kind: 'node', file: 'scripts/verify-flue-offline-turn.mjs' });
  if (broad || includes('delivery', 'memory')) npm('verify:durability');
  if (nodeScheduler) npm('verify:node-scheduler-offline', mode === 'release' ? undefined : ['--expire-lease']);
  if (fullTests || includes('auth')) {
    // The default (thread runner) executor, then the SLACK_TAG_TURN_EXECUTOR
    // =alarm emergency fallback. Both rebuild dist-cf, so the second runs
    // alone after the proofs group.
    npm('verify:cf-smoke');
    npm('verify:cf-smoke:alarm');
  }
  if (mode === 'release') npm('verify:oss-export');
  // Retain hygiene, artifact restoration, workerd, Admin and authoring checks.
  // The export installs/builds/tests HEAD and runs these offline checks once.
  const selectedSteps = mode === 'release' ? steps.filter((step) => !SOURCE_EXPORT_CHECKS.includes(
    step.kind === 'npm' ? `npm:${step.script}` : step.file,
  )) : steps;
  return {
    mode, areas: [...selected].sort(), fullTests, unclassified, broadChanges, steps: groupProofs(selectedSteps),
    coverage: 'Deterministic and fake-service checks only. No real-model, Slack, OAuth, or deployed acceptance.',
  };
}
