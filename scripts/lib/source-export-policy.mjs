// Public source export policy: which tracked paths and contents may leave this
// repository, and the fast checks that prove a commit is release-clean before
// anything is installed or built. Shared by `verify:hygiene` (seconds, before
// every merge) and `verify:oss-export` (the immutable archive gate).
import { verifyEngineModels } from './engine-models.mjs';
import { runtimeErrorLogFindings } from './runtime-error-logs.mjs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, posix } from 'node:path';
import { NODE_BASELINE, NODE_ENGINE } from './node-version.mjs';
import { validateReleaseManifest } from './release-manifest.mjs';
import { additiveMigrationFindings, isMigrationSource } from './additive-migrations.mjs';
import { engineDaemonFindings } from './engine-daemon-bundle.mjs';
import { lockfileIntegrityReport } from './lockfile-integrity.mjs';
import { QA_LANES } from './qa-lanes.mjs';

const term = (...parts) => parts.join('');
const exportPath = (...parts) => posix.join(...parts);
const localUserPathPattern = new RegExp(
  term(
    '(?<![-A-Za-z0-9._/])',
    '\\/',
    'users',
    '\\/',
    '(?!me(?:\\/|$)|\\{)',
    '[^\\/\\s]+',
    '\\/',
  ),
  'i',
);

export const denyPatterns = [
  ['private source project', new RegExp(term('ski', 'llet'), 'i')],
  ['deleted source path', new RegExp(term('docs', '\\/', 'sou', 'rce'), 'i')],
  ['internal product name', new RegExp(term('claude', '[- ]?', 'tag'), 'i')],
  ['private workspace name', new RegExp(term('paper', 'plane'), 'i')],
  ['private company name', new RegExp(term('mag', 'oosh'), 'i')],
  ['private channel name', new RegExp(term('all-', 'paper', 'plane-', 'labs'), 'i')],
  // Require both a home-directory owner and a following path segment. This
  // catches case-insensitive macOS paths while allowing `/users/...` API route
  // segments whose preceding character is part of a URL path, and templated
  // routes such as `/users/{user_id}/` in vendor API docs.
  ['local user path', localUserPathPattern],
];

export const liveVerifierDenyPatterns = [
  ['Slack token', /xox(?:b|p|a|r|s)-[A-Za-z0-9-]{12,}/i],
  ['provider API key', /\bsk-[A-Za-z0-9_-]{16,}\b/],
  ['Slack coordinate', /"(?:workspaceId|teamId|appId|channelId|userId)"\s*:\s*"[A-Z][A-Z0-9]{8,}"/],
];

// `canary` is public rollout vocabulary used by the ledger authority contract,
// so it cannot also serve as a generic private rehearsal marker.

for (const value of [
  term('/', 'Users', '/', 'alice', '/', 'code/project'),
  term('/', 'users', '/', 'bob', '/', '.codex/state'),
]) {
  if (!localUserPathPattern.test(value)) {
    throw new Error(`Local user path deny fixture did not match: ${value}`);
  }
}
for (const value of [
  term('/api/1.0/', 'users', '/', 'me'),
  term('/api/v2/', 'users', '/', 'me.json'),
  term('https://gmail.googleapis.com/gmail/v1/', 'users', '/', 'me/messages'),
  term('/', 'users', '/', 'me', '/messages/send'),
  term(' /', 'users', '/', '{user_id}', '/onlineMeetings'),
]) {
  if (localUserPathPattern.test(value)) {
    throw new Error(`API route allow fixture matched local user path pattern: ${value}`);
  }
}

// These paths are local agent/tool state or internal working material, not
// public source. `.github/` and `design/` are deliberately absent: both are
// tracked parts of the public repository even though npm does not package them.
export const forbiddenSourcePathRoots = [
  exportPath('.agents'),
  exportPath('.claude'),
  exportPath('.codex'),
  exportPath('.gstack'),
  exportPath('.superpowers'),
  exportPath('evidence'),
  exportPath('logs'),
  exportPath('outputs'),
  exportPath('screenshots'),
  exportPath('transcripts'),
  exportPath('tmp'),
];

export const allowedAgentSkillPaths = new Set([
  exportPath('.agents', 'skills', 'chickpea-live-verification', 'SKILL.md'),
  exportPath('.claude', 'skills', 'chickpea-live-verification', 'SKILL.md'),
]);

export const liveVerifierExportPolicy = Object.freeze({
  requiredPaths: new Set([
    exportPath('.claude', 'skills', 'chickpea-live-verification', 'SKILL.md'),
    exportPath('.agents', 'skills', 'chickpea-live-verification', 'SKILL.md'),
    exportPath('AGENTS.md'),
    exportPath('docs', 'runbooks', 'live-contract-verification.md'),
    exportPath('docs', 'runbooks', 'live-contract-acceptance-v1.md'),
    exportPath('qa', 'live', 'README.md'),
    exportPath('qa', 'live', 'attestation.ts'),
    exportPath('qa', 'live', 'cases', '_shared.ts'),
    exportPath('qa', 'live', 'cases', 'agent-lifecycle.live.ts'),
    exportPath('qa', 'live', 'cases', 'agent-memory.live.ts'),
    exportPath('qa', 'live', 'cases', 'avatar-parity.live.ts'),
    exportPath('qa', 'live', 'cases', 'channel-schedule.live.ts'),
    exportPath('qa', 'live', 'cases', 'connector-ownership-revocation.live.ts'),
    exportPath('qa', 'live', 'cases', 'connector-setup.live.ts'),
    exportPath('qa', 'live', 'cases', 'dm-schedule-privacy.live.ts'),
    exportPath('qa', 'live', 'cases', 'index.ts'),
    exportPath('qa', 'live', 'cases', 'installation-app-home-auth.live.ts'),
    exportPath('qa', 'live', 'cases', 'skill-management.live.ts'),
    exportPath('qa', 'live', 'cases', 'slack-routing.live.ts'),
    exportPath('qa', 'live', 'cli.ts'),
    exportPath('qa', 'live', 'compiler.ts'),
    exportPath('qa', 'live', 'computer-use.ts'),
    exportPath('qa', 'live', 'coordinator.ts'),
    exportPath('qa', 'live', 'doctor.ts'),
    exportPath('qa', 'live', 'drivers', 'operator.ts'),
    exportPath('qa', 'live', 'features', 'README.md'),
    exportPath('qa', 'live', 'features', 'activity-status.md'),
    exportPath('qa', 'live', 'features', 'admin.md'),
    exportPath('qa', 'live', 'features', 'agent-conversations.md'),
    exportPath('qa', 'live', 'features', 'agents.md'),
    exportPath('qa', 'live', 'features', 'browser.md'),
    exportPath('qa', 'live', 'features', 'coding.md'),
    exportPath('qa', 'live', 'features', 'connections.md'),
    exportPath('qa', 'live', 'features', 'installation.md'),
    exportPath('qa', 'live', 'features', 'management-mcp.md'),
    exportPath('qa', 'live', 'features', 'memory.md'),
    exportPath('qa', 'live', 'features', 'models.md'),
    exportPath('qa', 'live', 'features', 'schedules.md'),
    exportPath('qa', 'live', 'features', 'skills.md'),
    exportPath('qa', 'live', 'features', 'slack-conversations.md'),
    exportPath('qa', 'live', 'features', 'slack-reading.md'),
    exportPath('qa', 'live', 'features', 'steering.md'),
    exportPath('qa', 'live', 'fixtures', 'skills', 'qa-style-guard', 'SKILL.md'),
    exportPath('qa', 'live', 'generated', 'feature-map.md'),
    exportPath('qa', 'live', 'lessons', 'agent-and-routing.md'),
    exportPath('qa', 'live', 'lessons', 'connectors.md'),
    exportPath('qa', 'live', 'lessons', 'installation-and-auth.md'),
    exportPath('qa', 'live', 'lessons', 'scenario-index.md'),
    exportPath('qa', 'live', 'lessons', 'schedules.md'),
    exportPath('qa', 'live', 'lessons', 'skills-and-memory.md'),
    exportPath('qa', 'live', 'manifest.ts'),
    exportPath('qa', 'live', 'observers', 'capabilities.ts'),
    exportPath('qa', 'live', 'observers', 'chickpea.ts'),
    exportPath('qa', 'live', 'observers', 'cloudflare.ts'),
    exportPath('qa', 'live', 'observers', 'provider.ts'),
    exportPath('qa', 'live', 'observers', 'slack.ts'),
    exportPath('qa', 'live', 'operator', 'SKILL.md'),
    exportPath('qa', 'live', 'operator', 'modes.md'),
    exportPath('qa', 'live', 'operator', 'cloud.md'),
    exportPath('qa', 'live', 'operator', 'environments.md'),
    exportPath('qa', 'live', 'operator', 'slack-readback-app.json'),
    exportPath('qa', 'live', 'operator', 'records.md'),
    exportPath('qa', 'live', 'operator', 'recovery.md'),
    exportPath('qa', 'live', 'operator', 'host-checks.md'),
    exportPath('qa', 'live', 'operator', 'hosts.md'),
    exportPath('qa', 'live', 'operator', 'fixtures.md'),
    exportPath('qa', 'live', 'operator', 'model-diagnosis.md'),
    exportPath('qa', 'live', 'operator', 'rest-probe.md'),
    exportPath('qa', 'live', 'operator', 'runner-matrix.md'),
    exportPath('qa', 'live', 'operator', 'smoke.md'),
    exportPath('qa', 'live', 'operator', 'profiles', 'standalone.md'),
    exportPath('qa', 'live', 'privacy.ts'),
    exportPath('qa', 'live', 'private-config.ts'),
    exportPath('qa', 'live', 'probes', 'slack-agent-bot-invites.ts'),
    exportPath('qa', 'live', 'probes', 'slack-canvases.ts'),
    exportPath('qa', 'live', 'probes', 'slack-channels.ts'),
    exportPath('qa', 'live', 'probes', 'slack-lists.ts'),
    exportPath('qa', 'live', 'public-sources.ts'),
    exportPath('qa', 'live', 'report.ts'),
    exportPath('qa', 'live', 'runner.ts'),
    exportPath('qa', 'live', 'runner-matrix', 'analysis.ts'),
    exportPath('qa', 'live', 'runner-matrix', 'cli.ts'),
    exportPath('qa', 'live', 'runner-matrix', 'fake.ts'),
    exportPath('qa', 'live', 'runner-matrix', 'hooks.ts'),
    exportPath('qa', 'live', 'runner-matrix', 'page.ts'),
    exportPath('qa', 'live', 'runner-matrix', 'plan.ts'),
    exportPath('qa', 'live', 'runner-matrix', 'record.ts'),
    exportPath('qa', 'live', 'runner-matrix', 'spec.json'),
    exportPath('qa', 'live', 'runner-matrix', 'tail.ts'),
    exportPath('qa', 'live', 'runner-matrix', 'types.ts'),
    exportPath('qa', 'live', 'safety', 'cleanup.ts'),
    exportPath('qa', 'live', 'safety', 'errors.ts'),
    exportPath('qa', 'live', 'safety', 'evidence.ts'),
    exportPath('qa', 'live', 'safety', 'journal.ts'),
    exportPath('qa', 'live', 'safety', 'lock.ts'),
    exportPath('qa', 'live', 'schema.ts'),
    exportPath('qa', 'live', 'state.ts'),
    exportPath('qa', 'live', 'suites.ts'),
    exportPath('qa', 'live', 'target.example.json'),
  ]),
});

export const forbiddenLiveVerifierArtifactPaths = [
  /^qa\/live\/(?:artifacts|evidence|logs|output|outputs|private|resolved|runs|screenshots|transcripts)(?:\/|$)/i,
  /^qa\/live\/.*(?:\.journal\.jsonl|\.log|\.snapshot\.json|\.target\.json|\.transcript\.txt)$/i,
  /(?:^|\/)(?:doctor-snapshot|private-target|resolved-target|run-journal|target-overlay)(?:[./-]|$)/i,
];


// `docs/` is default-denied by `.gitignore`; every public document is
// un-ignored there deliberately. Private roots and private artifact shapes are
// refused here regardless, and private content is caught by the leak scan.
export const privateDocPathPatterns = [
  ['private plans', /^docs\/plans(?:\/|$)/i],
  ['deleted source tree', /^docs\/source(?:\/|$)/i],
  ['private evidence', /^docs\/(?:evidence|private|notes)(?:\/|$)/i],
  ['private artifact', /^docs\/.*(?:\.journal\.jsonl|\.log|\.snapshot\.json|\.target\.json|\.transcript\.txt)$/i],
];

export const forbiddenSourcePaths = new Set([
  exportPath('.worktreeinclude'),
  exportPath('design-qa.md'),
]);

export const forbiddenBinaryExtensions = new Set([
  '.avif',
  '.gif',
  '.heic',
  '.jpeg',
  '.jpg',
  '.mov',
  '.mp4',
  '.pdf',
  '.png',
  '.webp',
  '.woff2',
  '.zip',
]);

export const allowedBinaryFiles = new Map([
  [exportPath('assets', 'onboarding', 'ready.webp'), '8e3f24211d5a790cdcd13226fe93689e0a15a286e49d0130d5e4ab4e9aa25601'],
  [exportPath('assets', 'onboarding', 'allow.webp'), '0af3c02803cf862412ac528e0d5ec8d2316b2b48b8ef05014d5474e6b6efa031'],
  [exportPath('assets', 'onboarding', 'bot-token.webp'), 'f17555dcb503bfe75ef50657c106f498950e47a0c374bdaa02d3e6ec099e3e83'],
  [exportPath('assets', 'onboarding', 'create-review.webp'), '2a1f04a89c10933a30555787926cdb7e0407dd77ecc5a630d3f3e6e828f32f78'],
  [exportPath('assets', 'onboarding', 'create-workspace.webp'), '5e02d8aaf0e3727b07e88f4be409ef04b0139ba8796394ce1d075d05349776bd'],
  [exportPath('assets', 'onboarding', 'events.webp'), '3d277865452406913f4ce77cd0dbf40d5218c2d93cfe194d0cb69458a1722986'],
  [exportPath('assets', 'onboarding', 'reinstall.webp'), '25e05848d4c6c284435d225dc9a6424d460bf3c4c210cb292dcda3a5b6d04ad2'],
  [exportPath('assets', 'onboarding', 'signing-secret.webp'), 'f1b05edc9b64c2b598f6ac6b5da26c6d831c77c7434eebacf3589ca777103346'],
  [exportPath('assets', 'onboarding', 'events-retry.webp'), '9a2549d158fba8f6edc9bbee0199585370eeeee8d9a8bfd1b18415ac1a489f8f'],
  [exportPath('assets', 'onboarding', 'pose-hello.webp'), '41409e5b0ae65f7d6c8c228e22baf8cc5a9131774ee5af20c521158395a09dfb'],
  [exportPath('assets', 'onboarding', 'pose-moving-in.webp'), 'd72c1a49e6ddb43da6629a83eb8327fbbd5947cf60bf7d11accf6988190b3679'],
  [exportPath('assets', 'onboarding', 'pose-setup.webp'), '79638572e987ac9dfd6db03d82c5b7b3a0601d0d7d0a09b6dff467ed3f3f8a35'],
  [exportPath('assets', 'onboarding', 'pose-coding.webp'), '841a59a6190948b8a91a912de2730d1908af855af41916ce8cb808120ffc2285'],
  [exportPath('assets', 'onboarding', 'pose-coding-done.webp'), 'c0ef3ec1a6fa4cd5c49ff75fe43cfb16da65e7bde3bbf79691c13582c645b6ba'],
  [exportPath('assets', 'onboarding', 'pose-chat.webp'), 'b46f5490680416fb0dd7a69227618d7c77092ad16e55330e7391b764aa9487d7'],
  [exportPath('assets', 'onboarding', 'pose-celebrate.webp'), '54ded9a6cf84380fb51de436d3fe8a0bbd3c3d773156df04ee62120c756ac99a'],
  [exportPath('assets', 'onboarding', 'team.webp'), '8edb31dee5d5f5b61bce8d4e88dbd5b7a02ad8d661e66751138c587c40cfcac6'],
  [exportPath('assets', 'fonts', 'baloo-2', 'devanagari.woff2'), '553cb078f5c5ea1c80a013ca273ba33ff4fd089c91fe99d3c0e84cd4e15914ee'],
  [exportPath('assets', 'fonts', 'baloo-2', 'vietnamese.woff2'), 'c802450781f0420d12d7655dcd3d4ee30130f444e4dd6ba6d039686b69d0798e'],
  [exportPath('assets', 'fonts', 'baloo-2', 'latin-ext.woff2'), '77f82a2cdec619cea53db60cf87ff74a195304e589617fbb3bbdf5c566669ee1'],
  [exportPath('assets', 'fonts', 'baloo-2', 'latin.woff2'), '2e9420db49d01d76a7b8a38ef22ec9c45305d9f15fafa370389b7bf467658fc3'],
  [exportPath('assets', 'fonts', 'quicksand', 'quicksand.woff2'), 'ea843f5402c11a24ea4c07cf03d55d76cedd8c6bac1184795a4cfe80bc4f8ed3'],
  [exportPath('assets', 'fonts', 'jetbrains-mono', 'cyrillic-ext.woff2'), '9343de2ca5d9549f792e7962375af8efb0f320c7643bfd36c884b5a30e5c396f'],
  [exportPath('assets', 'fonts', 'jetbrains-mono', 'cyrillic.woff2'), '4995a9a43ac659ec32fcd8b463755cd6a07b31a6e6b3894a6a153b661cf490e2'],
  [exportPath('assets', 'fonts', 'jetbrains-mono', 'greek.woff2'), '49c3da6c9a2b279b0f1f860f5cfb1f5dc38d88a5c7be9c9b1837bbc4e3db6111'],
  [exportPath('assets', 'fonts', 'jetbrains-mono', 'vietnamese.woff2'), 'd44eb1936043a56038eb02dd70b243f379bef65783f94ec12f277550720411f1'],
  [exportPath('assets', 'fonts', 'jetbrains-mono', 'latin-ext.woff2'), '9c38cb2d0d2d93c1ee6e21fa78db76f13ea7e15e15cc64214c7ca89b6aaa35c4'],
  [exportPath('assets', 'fonts', 'jetbrains-mono', 'latin.woff2'), '2c32b9b3ee358c119e210f6f5195f9bd34894d78a785ff2e95d60e718e400af4'],
  [exportPath('assets', 'connectors', 'bugsnag.png'), '3ae8846f2b32c318a4d88e47d862d961d7e33e44c1d9611118de4e4c868c722f'],
  [exportPath('assets', 'connectors', 'exa.png'), '277c9f6801afffd060b6891522b7a75062e7da677e439ea1bb7c2e697b35d770'],
  [exportPath('assets', 'connectors', 'fireflies.png'), 'de55a51173478c6412190b6af4867a7e2134a961aa423b569421f33674b714ac'],
  [exportPath('assets', 'connectors', 'gamma.png'), '535376ea3fb0ad62fdb1b6b1c8e0bb3eb51768e988972f8cd8c4455f98af437c'],
  [exportPath('assets', 'connectors', 'granola.png'), 'b33d9874ca62fb40a5070213b6dbd69333a74a8f1b78ffd86093770b468b2b6c'],
  [exportPath('assets', 'connectors', 'incident-io.png'), '900cf222c3221911a4d11397835fd1b262aa37fe62d50a692b2e4f2709621785'],
  [exportPath('assets', 'connectors', 'lunarcrush.png'), '5f68f28ef02527d4918b87efe4076e2725f7363292060a45d225768561e2d482'],
  [exportPath('assets', 'connectors', 'google-search-console.png'), '97db2ff60097307843a6f9bfc5b936735873d3cde4262cb0283f327d3040fa46'],
  [exportPath('assets', 'connectors', 'google-analytics.png'), '424f3b1b23f36f435f3382363bf6482bfb63d3ce36a4e7ac0536b8698453502f'],
  [exportPath('assets', 'connectors', 'google-ads.png'), '5b26cc372386e3fd3cde4fd27e7edbb8d1ef53631456f27f6607880c41110e35'],
  [exportPath('assets', 'connectors', 'honeycomb.png'), 'a5b12eddcc62b3f4739b67f68f65633f24caf18ca7b811f4e09347cb851748ba'],
  [exportPath('assets', 'connectors', 'motherduck.png'), 'ff5203442f0da13122fd95d64e68f6949d10f7686aaf2ee9a04f39a8b9e61da1'],
  [exportPath('assets', 'connectors', 'statsig.png'), '326e420db748304465618e09a827d194c1b56f0dc385441e4bf41b9ebdf1c0da'],
  [exportPath('assets', 'connectors', 'amplitude.png'), 'baeef57da0019e2a25cfb8f033bc501d7660c2fc03acb8c88f0d3e61ddf373e6'],
  [exportPath('assets', 'connectors', 'clay.png'), 'c62a3475f0a75de9ec9f14bc59168056deb1fe51f636e9aa1b009afdee0b9b19'],
  [exportPath('assets', 'connectors', 'close.png'), '95f6770978fe1b20f1f1e809169579db085330e4a1473be3e88dfd84070bc415'],
  [exportPath('assets', 'connectors', 'customer-io.png'), '392c7fd16f5d8b198b5493231b7d4fb7bd80e22d8d4f4fcff453a79e0f214f3d'],
  [exportPath('assets', 'connectors', 'mercury.png'), 'f7edf495198e57f6bcdcdebf10e2a974c59a86c87ca37bba7d2923a3bc045904'],
  [exportPath('assets', 'connectors', 'plain.png'), '03169d9e56a5fa53deebd29ed4bb65cfe465f43779559775d166a800cc5c81b9'],
  [exportPath('assets', 'connectors', 'pylon.png'), '992c08f0be8a53a1ab041e5f284357087aa85ed672c2a65b198b2e3bc3fff722'],
  [exportPath('assets', 'connectors', 'pandadoc.png'), '414c407b846cb7914c22f04f32c5518191c5d8ec5e1fd7d58d119941b8098cf4'],
  [exportPath('assets', 'connectors', 'fathom.png'), '6c724fc21164caa5262adc675db0410af3324f45dce3c35bc6755bb2ed495446'],
  [exportPath('assets', 'connectors', 'otter.png'), 'c3c1e1bd914136b91d541da523a65b0ae02bfe4602530356b5187f1139adacae'],
  [exportPath('assets', 'connectors', 'read-ai.png'), 'fe8f0534b7675156e58b7985bf3a6c3ca5337dcac444235b022183cd57f4a69c'],
  [exportPath('assets', 'connectors', 'attio.png'), '9264485c51b8be828781a2ee9e14a596552d0e9a4371d53e215fa990e5dbac29'],
  [exportPath('assets', 'connectors', 'apollo.png'), '25ae17edffd848672eceaca705a64de7e7e5226db6d81a8a89208c8def07064f'],
  [exportPath('assets', 'connectors', 'googlebigquery.png'), '3c8e74ebbca6314d4ba786450414f9a1e695fe7a0baa9588ea95040d6ed9ddfa'],
  [exportPath('assets', 'connectors', 'mailchimp.png'), '794278c5093177663748e4a179a7eedf815063f5ccfe0e86b42fee3a5a907901'],
  [exportPath('assets', 'connectors', 'pipedrive.png'), '32005547b7dae4c70db57eb3541de15e8a20ab020ac501aef84e3fc8c3566a7b'],
  [exportPath('assets', 'connectors', 'quickbooks.png'), 'fbb9a774485736d868563505d849ce6fb080cf6019bc0161402f3df7f4616095'],
  [exportPath('assets', 'connectors', 'cal.png'), '5f5f79b1641128e25ce931f66b54bae1451bdd0bab3b7aee426635c0d03a36e4'],
  [exportPath('assets', 'connectors', 'webex.png'), 'fbb6c31d602642c5988b82f52ec0819ca7b99e71c1da91323192a8b56a71a1bc'],
  [exportPath('assets', 'connectors', 'adzviser.png'), '6d64f55d2a791ffe98dc174d735849b86ca88e8c24e19669929a875bdb39e915'],
  [exportPath('assets', 'connectors', 'supermetrics.png'), 'e6b3e5ca95dad5a3f01d02598e05bfb2082ece46362ae3d64438086b7e6f06b6'],
  [exportPath('assets', 'connectors', 'windsor-ai.png'), '0fd54d0fe1df834bbf86e1f738d7bdf1a26a89da9fc4e7d3b7c61e2ab2d81c57'],
  [exportPath('assets', 'connectors', 'canva.png'), '9424d7dafd5821f7dd2ea789179bcb65d8687457c350a6fbf2667601e6f8278f'],
  [exportPath('assets', 'connectors', 'trello.png'), '1e63d58fa5a2d236d7030ff0aed03f6945bc89bdc622096cd254929bd2fbafd2'],
  [exportPath('assets', 'connectors', 'zoom.png'), 'f03ede1b1edb4c247a066b7c1372b0cb358669693515dcdc109bf7f4e5c85c90'],
  [exportPath('assets', 'connectors', 'reddit_ads.png'), 'a78c0db19fdb5aaf079423f9151a09743a5240dbaf7bbef0211d8033db6f0840'],
  [
    exportPath('assets', 'chickpea-mark.png'),
    '84864d6d3323f7d9d5491a139c0e9e0b0d92b1e076c742d5f4d50e75148b65fb',
  ],
  [
    exportPath('assets', 'chickpea-mark-128.png'),
    'bf7cc48a855350e04559c13ec5736f7ca8eceff6ae4d562ee86009540413924e',
  ],
  [
    exportPath('assets', 'chickpea-favicon-32.png'),
    '201aece87c3bfeb89cb98b61d22a5593b0b862076683d5cd177a7d129c374bb9',
  ],
  [
    exportPath('assets', 'chickpea-wordmark-mask.png'),
    '28bcd4897b6a7dc9513024c206648e21618c0d4a1adaa6608cfca24678e23dbb',
  ],
  [
    exportPath('assets', 'chickpea-wordmark-512.png'),
    'f29e8f737ea742dc0cdf3410f8d59a2159c802abd98bc0d82693ac3a694b1799',
  ],
  [
    exportPath('assets', 'chickpea-wordmark-512-dark.png'),
    '04d4e57a100b3c3eee5215a20de4b74a239df1dd09a8cfe6213b9b9d01a9b22d',
  ],
  [
    exportPath('assets', 'bot-avatar.png'),
    '7f0be0ca98c55c387533ac9d72a6e54382d683c4f9a5d015dbcf3eb0367f83e4',
  ],
  [
    exportPath('assets', 'chickpea-avatars', 'install-default.png'),
    '7f0be0ca98c55c387533ac9d72a6e54382d683c4f9a5d015dbcf3eb0367f83e4',
  ],
  [
    exportPath('assets', 'chickpea-avatars', 'agent-defaults', '01-sage.png'),
    'e2bb3da74917a7aa0be107eb91e6b3f5e863ecfcd9920c27f965a01eebfb5c66',
  ],
  [
    exportPath('assets', 'chickpea-avatars', 'agent-defaults', '02-coral.png'),
    '4a996c1a4c78ebe9f414b9c847ce9a028109bde2f9aba1f749cac66bed61d766',
  ],
  [
    exportPath('assets', 'chickpea-avatars', 'agent-defaults', '03-lilac.png'),
    'c977611ef6e7a938ae1fa63b80b65e72584e3ee74026de55123bb7f55dfa4ec8',
  ],
  [
    exportPath('assets', 'chickpea-avatars', 'agent-defaults', '04-mineral-blue.png'),
    '0150c6d49c9eae7f6eefa8f51507483b351cdfc1d7f6b8118f9111837dab629c',
  ],
  [
    exportPath('assets', 'chickpea-avatars', 'agent-defaults', '05-dusty-rose.png'),
    '71717ab350d142638a9c151fc93166f1033824241f22e57b4246fc16e28e9445',
  ],
  [
    exportPath('assets', 'chickpea-avatars', 'agent-defaults', '06-deep-moss.png'),
    '01d43684babfe9cc2f4a990508fe8d22d00f4fd2e122ae4297131fc1b3bbefa0',
  ],
  [
    exportPath('assets', 'chickpea-avatars', 'agent-defaults', '07-periwinkle.png'),
    '4e9d520f7886e67466c58691f10a8a9fd52cffb25d7bd41010e713c1cde2847b',
  ],
  [
    exportPath('assets', 'chickpea-avatars', 'agent-defaults', '08-seafoam.png'),
    '42400866e0298fbc469e34cb040d98a09c8c76800c2d64d13fc6d36bfe2785df',
  ],
  [
    exportPath('assets', 'chickpea-avatars', 'agent-defaults', '09-warm-oat.png'),
    '46fe38c615dc330eac3a949af2ba205e4140e431a690c35508be730cb5e3ca53',
  ],
  [
    exportPath('assets', 'chickpea-avatars', 'agent-defaults', '10-midnight-indigo.png'),
    '4147759426f1fb1bd70966116fc1372bf25b767cf0cd2f87050dca998a152391',
  ],
  [
    exportPath('assets', 'chickpea-avatars', 'agent-defaults', '11-apricot.png'),
    '6896865cf64e7ec2db2da30beec3aae37b4384df937e3960c4347fc77d724fcc',
  ],
  [
    exportPath('assets', 'chickpea-avatars', 'agent-defaults', '12-muted-berry.png'),
    '04653890b4cf6ffed29cec436ee32733dc014d87f0601988ef602b957d145b8c',
  ],
  [
    exportPath('assets', 'admin-agent.png'),
    'f8a4c44962a044fb8caea27aa24e55f74ba60e47994bab8db3ada886a2428e16',
  ],
  [
    exportPath('docs', 'design', 'agent-first-admin-prototype', 'qa-agent-first-channel.png'),
    '19f8f0824462b9c564904436894b601c78784356773333141b0eb3ceacec079d',
  ],
  [
    exportPath('docs', 'design', 'agent-first-admin-prototype', 'qa-agent-first-comparison.png'),
    'ec8b9087540753cbca840527a174f9b439e44d6b8b80abd120dcdf89e66f01f1',
  ],
  [
    exportPath('docs', 'design', 'agent-first-admin-prototype', 'qa-agent-first-memory.png'),
    'dbf5740d62cc52b0ba2766afe633c0cac34fe206d6e1fa9abe44724e0a958e1d',
  ],
  [
    exportPath('docs', 'design', 'agent-first-admin-prototype', 'qa-agent-memory-files.png'),
    'e33cc0a7755986711421cbd03cef39f033c6719d5ce0a2ed4058ed1f0b88112d',
  ],
  [
    exportPath('docs', 'design', 'agent-first-admin-prototype', 'qa-channel-always-on-capabilities.png'),
    'b2f884b47867cd9feb01fdb96ce97e5f65e2da596346c2c025a933b82b99361b',
  ],
  [
    exportPath('docs', 'design', 'agent-first-admin-prototype', 'qa-channel-annotated.png'),
    '49a257c9b7f8864a640a80ac75acd64f37b4c12cf905446ff1ee86e2d670573a',
  ],
  [
    exportPath('docs', 'design', 'agent-first-admin-prototype', 'qa-channel.png'),
    '9c76d9c17862dad9b7c5a8c024529396d7bad6e5860ce815105b1198f41effd6',
  ],
  [
    exportPath('docs', 'design', 'agent-first-admin-prototype', 'qa-channels-index.png'),
    '1b693a6819588b11b01d1bcf134622bef766f5392849eb6ad9f44911ca47f3e6',
  ],
  [
    exportPath('docs', 'design', 'agent-first-admin-prototype', 'qa-comparison.png'),
    '07a93bd6065a419a073d280bd50c6aa252e5068002c7b26a3cb58e137f58aac7',
  ],
  [
    exportPath('docs', 'design', 'agent-first-admin-prototype', 'qa-profile-rows.png'),
    '3b7e1988271ba9d16ca7c329bd50572745b50bcb45082797fc23126893c9101d',
  ],
  [
    exportPath('docs', 'design', 'agent-first-admin-prototype', 'qa-profile-tabs-annotated.png'),
    '870c869362645b1600c767052e529c5bae058cc15471cda00373a79b51b8ed63',
  ],
  [
    exportPath('docs', 'design', 'agent-first-admin-prototype', 'qa-profile-tabs.png'),
    '347a7c4fcca8d82640c0524c4dfc10b550c22f8560e8d294257c0a78f0247f5e',
  ],
  [
    exportPath('docs', 'design', 'agent-first-admin-prototype', 'qa-production-agent-instructions.png'),
    '9f742e1a293e6b585a4b811e94c96f17e7e2bdd22fe2639612c096f8d8ba5347',
  ],
  [
    exportPath('docs', 'design', 'agent-first-admin-prototype', 'qa-production-agent-memory.png'),
    '10b5d06bdbcf074b24cf71ac4409eed28d813580ca4008876d6149249f82b18c',
  ],
  [
    exportPath('docs', 'design', 'agent-first-admin-prototype', 'qa-production-channel-advanced-diagnostics.png'),
    '675d363689f99bb6426ef3aa5219fa03e613e9760fae65929916fcebfc61ec36',
  ],
  [
    exportPath('docs', 'design', 'agent-first-admin-prototype', 'qa-production-channel-advanced.png'),
    'bb178b61b20cef765ac7c97cfe1b414bc997bb42a8d6cfe71e3c0f6fe4fa06d1',
  ],
  [
    exportPath('docs', 'design', 'agent-first-admin-prototype', 'qa-production-channel-detail.png'),
    'd4a8aa09081c309f5c3157c57097c89f34a882c84f2a8c3925d37fb4102c66a1',
  ],
  [
    exportPath('docs', 'design', 'agent-first-admin-prototype', 'qa-production-channels-index.png'),
    'ca22e88250ca6d2d54358dbd241fef2f9c10eb5d38eef7b5bb5275aaff618a68',
  ],
  [
    exportPath('docs', 'design', 'agent-first-admin-prototype', 'qa-production-responsive-1000-agent.png'),
    '110344553fd10f862ad3028317170cf720f2dae6f36c879d7449f4a04e734e27',
  ],
  [
    exportPath('docs', 'design', 'agent-first-admin-prototype', 'qa-production-responsive-1000-channels.png'),
    '90e60a6924866d58df6c749d0a70ef56f63cd256640d8129e649c45db2ae411d',
  ],
  [
    exportPath('docs', 'design', 'agent-first-admin-prototype', 'qa-production-responsive-200-percent-channel.png'),
    '0dec9a89afe8fb1533dca0544d49b390804babefe2a4ceb885229fec149d196b',
  ],
  [
    exportPath('docs', 'design', 'agent-first-admin-prototype', 'qa-production-responsive-740-agent.png'),
    'af34d5a59d64b9edf97b9a225f417c0eacc28ece190f65a3f1c7f2580cee515b',
  ],
  [
    exportPath('docs', 'design', 'agent-first-admin-prototype', 'qa-production-responsive-phone-agent.png'),
    'b8bc2f6b022e89c834befe1652368c47d07fbf460943ab61416cee374e1507e9',
  ],
  [
    exportPath('docs', 'design', 'agent-first-admin-prototype', 'qa-production-responsive-phone-channel.png'),
    '3ada83213e769030cab6525eb67b6b28e171dd8c9df8ba054d89435bf41d7978',
  ],
  // The Chickpea art kit; regenerate with scripts/art/build-masters.mjs, which prints these lines.
  [exportPath('assets', 'chickpea', 'faces', 'line.png'), '253b2fce2ac20ebdaa40e68c6ca1f9bb8ab15836c24cfc52950585dbfc1a44f9'],
  [exportPath('assets', 'chickpea', 'faces', 'o.png'), 'b681bb2f61dfb3abc92a0c35faec6244184e77e590e5dc6d0106bf41a848d107'],
  [exportPath('assets', 'chickpea', 'faces', 'smile.png'), '1515018aa521df2d4e757c409ed462c29a261075dbbea84d1ec764ad279665b7'],
  [exportPath('assets', 'chickpea', 'masters', 'pose-celebrate.body.png'), 'e7556c19a4d69aa2519a7397c90213eb759290d50b7ada1378cd75084955105f'],
  [exportPath('assets', 'chickpea', 'masters', 'pose-celebrate.face.png'), '326484147522b30e63b943fe9b14dc5a70039bb2fcb60a1e8fefd296c203db64'],
  [exportPath('assets', 'chickpea', 'masters', 'pose-celebrate.png'), 'e17aa5d3d5af8abf3b2bca32401f086e541b7f536cc3fedc4169d5a32cc815b7'],
  [exportPath('assets', 'chickpea', 'masters', 'pose-chat.body.png'), '2e3d68814ed33966684c618eb019e122bc96698d6f1071881e0f84510deb077e'],
  [exportPath('assets', 'chickpea', 'masters', 'pose-chat.face.png'), 'cfce3fade8f3047723cbff8cde2d8dad23e57a6a161726f1f8a80ccfcf222843'],
  [exportPath('assets', 'chickpea', 'masters', 'pose-chat.png'), '077a06d99d5dfd6a27e9dd60a71ec648fd9056071a55788c8a16a1c870fea40b'],
  [exportPath('assets', 'chickpea', 'masters', 'pose-coding-done.body.png'), '4041cabb78886548992e317e5f099bfee6fdf92a8beb70020034c54dadff57da'],
  [exportPath('assets', 'chickpea', 'masters', 'pose-coding-done.face.png'), 'd3d16f210f6797085e8d47e5f18f6512c3d9dd41a6780a871826782e71ed1f56'],
  [exportPath('assets', 'chickpea', 'masters', 'pose-coding-done.png'), 'af60d78c400bd7d7052f907de34cab91bd56eb3d3695d4885160b9a4d64e35c9'],
  [exportPath('assets', 'chickpea', 'masters', 'pose-coding.body.png'), '8d769792b2cf9c026f5bf34407ab46af6035f61e7aacf53ac578cf25b7c33fe0'],
  [exportPath('assets', 'chickpea', 'masters', 'pose-coding.face.png'), '89f6b35595662d5fd84ef5897b10a185ff8dff8bcba44a24e9fbf7972bf06e39'],
  [exportPath('assets', 'chickpea', 'masters', 'pose-coding.png'), '16ac1121f028ad2cbf0e9102b7c938d70503fa6db88593106cc3303c84cb4d67'],
  [exportPath('assets', 'chickpea', 'masters', 'pose-hello.body.png'), 'd11c6e8661142cb595fb13f3c273649039d89a8cd9cbf34b1ab01e0971087b1b'],
  [exportPath('assets', 'chickpea', 'masters', 'pose-hello.face.png'), '6792a9c034a2ef63e90e258ae84887ee04cd409b742b46c950d1316c7a091f3d'],
  [exportPath('assets', 'chickpea', 'masters', 'pose-hello.png'), '97d80e7ba2b1011eef76cc5172d7962e6149f860d668926840a3c77270d9f09f'],
  [exportPath('assets', 'chickpea', 'masters', 'pose-moving-in.body.png'), '7462e5070fd905a89beb1cd55b71732e766031160c3f8313392346ee68a116aa'],
  [exportPath('assets', 'chickpea', 'masters', 'pose-moving-in.face.png'), 'd8b4c4124a57e935c94b7351bbafc9be08efad8ed89ff9391c47ffe5b28f7d96'],
  [exportPath('assets', 'chickpea', 'masters', 'pose-moving-in.png'), '9ece8de4db7494b7ada3a38c3fad98c250e2a5f0819170ffebd17b9cbf87dfb2'],
  [exportPath('assets', 'chickpea', 'masters', 'pose-setup.body.png'), '803538408ec9dd387f1f525accd9487bbfe86264230a61b53b8e0a7cdf2c9171'],
  [exportPath('assets', 'chickpea', 'masters', 'pose-setup.face.png'), 'b5646b1e4db50719ae89671e2b1dc1203e7220c08a90f055762eb3032e32a818'],
  [exportPath('assets', 'chickpea', 'masters', 'pose-setup.png'), '717c184e9b5432594e31a16850bc6a9f0760bc8042c56c0fc74c0691722212aa'],
  [exportPath('assets', 'chickpea', 'masters', 'stand-01-sage.body.png'), '5663dd25db85c2a6925ce13e5acb602e145e61308f9fa1349e4a10aced64694c'],
  [exportPath('assets', 'chickpea', 'masters', 'stand-01-sage.png'), 'febea1a2e747c04f59d2c361964818d735a43660dd580c5abbff5bbf8edd6fbf'],
  [exportPath('assets', 'chickpea', 'masters', 'stand-02-coral.body.png'), '4290465b48af3f9621a1ab152214cd16331d7b19d9ec8ad077818c37e72b1f69'],
  [exportPath('assets', 'chickpea', 'masters', 'stand-02-coral.png'), '5908b0bef90a4065045694019bf631e70e59a93ea12bc248c97b80afe8a04031'],
  [exportPath('assets', 'chickpea', 'masters', 'stand-03-lilac.body.png'), 'c900d183c1243ffa07c78ae70c40ca2fc198f4bd111b1086b5cddadea8f6297f'],
  [exportPath('assets', 'chickpea', 'masters', 'stand-03-lilac.png'), 'aa759743ce876ab3fbbf6da2b55646f454bba7d47003b7d2b068e5b5dfcc73de'],
  [exportPath('assets', 'chickpea', 'masters', 'stand-04-mineral-blue.body.png'), '1aeee43b0812c828833b4e5881fb54bf20cd798251c6302ce7ee069f5d6a6e0e'],
  [exportPath('assets', 'chickpea', 'masters', 'stand-04-mineral-blue.png'), 'e0297af425064349fa07ef2e066a968fbffebcebf9aea961b8329bddc7a0a914'],
  [exportPath('assets', 'chickpea', 'masters', 'stand-05-dusty-rose.body.png'), 'bd579b4132f759bdf7b82bfa25d8cd16c01ab7bfc6205c52de17144035241f20'],
  [exportPath('assets', 'chickpea', 'masters', 'stand-05-dusty-rose.png'), 'ffe5093446001ed03488b9c2d405d833cd63e711365f595f467a51f21bcf2fb1'],
  [exportPath('assets', 'chickpea', 'masters', 'stand-06-deep-moss.body.png'), '4ea6d21e9347daab9fc793f345c90415555582604af13461612093a4a087cdac'],
  [exportPath('assets', 'chickpea', 'masters', 'stand-06-deep-moss.png'), 'bb4b42acee9d5dfb112e48193a95ba169062c2711e72e831a6b2263028237c87'],
  [exportPath('assets', 'chickpea', 'masters', 'stand-07-periwinkle.body.png'), '97bdf1fd154c177b05929aa28f6ac140c9861c9c194d5440807ba55bac2c731f'],
  [exportPath('assets', 'chickpea', 'masters', 'stand-07-periwinkle.png'), 'c6c8101700eee87078243490ff00791c59118910917087b39dc13042daccce94'],
  [exportPath('assets', 'chickpea', 'masters', 'stand-08-seafoam.body.png'), '618c3bd17123ff912818be80112afb0be6d2ef472ffe5422e5e39f36d5092baa'],
  [exportPath('assets', 'chickpea', 'masters', 'stand-08-seafoam.png'), '69e6e72439e010a5692544b509a2e9de7bb4778f03bb24ab7f6bd12d456e2773'],
  [exportPath('assets', 'chickpea', 'masters', 'stand-09-warm-oat.body.png'), '45b4b5bd5a3129c012e1f229788a7ac99a6c510d0284b346fc6aabd55ba43c42'],
  [exportPath('assets', 'chickpea', 'masters', 'stand-09-warm-oat.png'), 'fd6b3bec2cd499967717806682d8815767e95351eebf8688eaa3fbd450a95e01'],
  [exportPath('assets', 'chickpea', 'masters', 'stand-10-midnight-indigo.body.png'), '3d00405d16da84dca75f1a767dc5d4b2786893ad3303fa5f28ece724ceb0c4ad'],
  [exportPath('assets', 'chickpea', 'masters', 'stand-10-midnight-indigo.png'), '42ad5cfd41a1d01bb0be91a117a0ab9c641242fedb464c2990c6e31f256f7f53'],
  [exportPath('assets', 'chickpea', 'masters', 'stand-11-apricot.body.png'), '8f560d6fb4bee971386ac6680215d557dffcac691f347504760554a4a9ab663a'],
  [exportPath('assets', 'chickpea', 'masters', 'stand-11-apricot.png'), '9ab6061c9aed1f84133fbd9d19ad9d0cfa7283669916bd689bd16c3d6d588bb8'],
  [exportPath('assets', 'chickpea', 'masters', 'stand-12-muted-berry.body.png'), 'fef3513ba62c6a9a4479891615ca9722b038d7d70c4232330f9e9519fc0be9ed'],
  [exportPath('assets', 'chickpea', 'masters', 'stand-12-muted-berry.png'), 'bb4a295b88eac49df9d6a66f7cea3fed511bbdefab9731d180390f1fd21bb7b4'],
  // Synthetic archives from real tools; regenerate with scripts/build-zip-fixtures.mjs, which prints these lines.
  [exportPath('tests', 'fixtures', 'zip', 'ditto.zip'), '67934b4887449fbb62eef9bb4a1ee9365bd98bf8fdbae108afa636b2298d7813'],
  [exportPath('tests', 'fixtures', 'zip', 'python-comment.zip'), 'ced772f7828f0590992acb4ef7906a0228ac7bc2ec629d97bc8682a252714cdc'],
  [exportPath('tests', 'fixtures', 'zip', 'python-deflated.zip'), 'ffed4645c598b91cb03508dfc4a522daa86fae72cbe05c9cf9a43d251777a5f9'],
  [exportPath('tests', 'fixtures', 'zip', 'python-empty.zip'), '8739c76e681f900923b900c9df0ef75cf421d39cabb54650c4b9ad19b6a76d85'],
  [exportPath('tests', 'fixtures', 'zip', 'python-stored.zip'), 'fc033dc97a8cace0c1fc8f367de2d79c5d1b5507c7c94d396b2b1975e95fb426'],
  [exportPath('tests', 'fixtures', 'zip', 'zip-encrypted.zip'), '851e8d397c8e431731b39c1ce6d18238c76ac5701f34c7757236a556bd4105eb'],
  [exportPath('tests', 'fixtures', 'zip', 'zip-r.zip'), '055c319dfcfcaea9750c251bc44a1b4228a937d8dcbdd5ce0fd30d25e550a8e4'],
]);

export const allowedLargeTextFiles = new Map();

const MAX_BUFFER = 256 * 1024 * 1024;
const OBJECT_ID = /^[0-9a-f]{40,64}$/;

function git(root, args, { input } = {}) {
  const result = spawnSync('git', ['-C', root, ...args], {
    input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: MAX_BUFFER,
  });
  if (result.error || result.status !== 0) {
    const detail = result.error?.message ?? result.stderr?.toString('utf8') ?? '';
    throw new Error(`git ${args[0]} failed with exit ${result.status}: ${detail.trim()}`);
  }
  return result.stdout;
}

function decodeRecords(output, label) {
  const decoded = output.toString('utf8');
  if (!Buffer.from(decoded, 'utf8').equals(output)) throw new Error(`${label} contains a non-UTF-8 path`);
  const records = decoded.split('\0');
  if (records.pop() !== '') throw new Error(`${label} is not NUL-terminated`);
  return records;
}

function assertSafeEntries(entries, label) {
  const seen = new Set();
  const aliases = new Map();
  for (const { mode, type, object, path } of entries) {
    if (!OBJECT_ID.test(object)) throw new Error(`Malformed git object id for ${path || '<empty path>'}: ${object}`);
    if (type !== 'blob' || (mode !== '100644' && mode !== '100755')) throw new Error(`${path}: unsupported tracked entry (${mode} ${type})`);
    if (
      path.length === 0 ||
      path.includes('\\') ||
      posix.normalize(path) !== path ||
      path.split('/').some((part) => part === '' || part === '.' || part === '..')
    ) throw new Error(`${label} contains an unsafe path: ${path}`);
    if (seen.has(path)) throw new Error(`${label} contains a duplicate path: ${path}`);
    seen.add(path);
    const alias = path.normalize('NFC').toLowerCase().normalize('NFC');
    const existing = aliases.get(alias);
    if (existing && existing !== path) throw new Error(`Tracked source paths alias on common filesystems: ${existing} and ${path}`);
    aliases.set(alias, path);
  }
}

/** Every blob a commit tracks, from `git ls-tree`; structural problems throw. */
export function readTrackedManifest(root, revision = 'HEAD') {
  const sourceCommit = git(root, ['rev-parse', '--verify', `${revision}^{commit}`]).toString('utf8').trim();
  if (!OBJECT_ID.test(sourceCommit)) throw new Error(`git rev-parse returned an invalid commit id: ${sourceCommit}`);
  const entries = decodeRecords(git(root, ['ls-tree', '-r', '-z', '--full-tree', sourceCommit]), 'Tracked source manifest').map((record) => {
    const separator = record.indexOf('\t');
    if (separator < 0) throw new Error(`Malformed git ls-tree record: ${record}`);
    const [mode, type, object, ...extra] = record.slice(0, separator).split(' ');
    const path = record.slice(separator + 1);
    if (!mode || !type || !object || extra.length > 0) throw new Error(`Malformed git ls-tree metadata for ${path || '<empty path>'}`);
    return { mode, type, object, path };
  });
  assertSafeEntries(entries, 'Tracked source manifest');
  return { entries, sourceCommit };
}

/**
 * The commit whose migrations a candidate may only add to: where it leaves
 * `origin/main`, or the first parent of a commit `main` already holds. The
 * working tree adds to the same point, or to HEAD without `origin/main`.
 * Undefined for a root commit.
 */
function migrationBase(root, revision, workingTree) {
  const attempt = (args) => { try { return git(root, args).toString('utf8').trim() || undefined; } catch { return undefined; } };
  const commit = attempt(['rev-parse', '--verify', `${revision}^{commit}`]);
  if (!commit) return undefined;
  const shipped = attempt(['merge-base', commit, 'origin/main']);
  if (workingTree) return shipped ?? commit;
  return shipped && shipped !== commit ? shipped : attempt(['rev-parse', '--verify', '--quiet', `${commit}^`]);
}

function additiveMigrationCheck(root, { revision, workingTree, contents }) {
  const base = migrationBase(root, revision, workingTree);
  if (!base) return [];
  const entries = readTrackedManifest(root, base).entries.filter(({ type, path }) => type === 'blob' && isMigrationSource(path));
  const blobs = readBlobs(root, entries);
  const text = (pairs) => new Map(pairs.map(([path, bytes]) => [path, bytes.toString('utf8')]));
  return additiveMigrationFindings(
    text(entries.map(({ path, object }) => [path, blobs.get(object)])),
    text([...contents].filter(([path]) => isMigrationSource(path))),
  );
}

/** Every path the index tracks, for scanning uncommitted work in place. */
export function readIndexManifest(root) {
  const entries = decodeRecords(git(root, ['ls-files', '-z', '--stage']), 'Index manifest').map((record) => {
    const separator = record.indexOf('\t');
    if (separator < 0) throw new Error(`Malformed git ls-files record: ${record}`);
    const [mode, object, stage, ...extra] = record.slice(0, separator).split(' ');
    const path = record.slice(separator + 1);
    if (!mode || !object || stage === undefined || extra.length > 0) throw new Error(`Malformed git ls-files metadata for ${path || '<empty path>'}`);
    if (stage !== '0') throw new Error(`${path}: unmerged index entry; resolve the conflict first`);
    const type = mode === '160000' ? 'commit' : mode === '120000' ? 'symlink' : 'blob';
    return { mode, type, object, path };
  });
  assertSafeEntries(entries, 'Index manifest');
  return { entries, sourceCommit: null };
}

/** Blob bytes for every entry in one `git cat-file --batch` round trip. */
export function readBlobs(root, entries) {
  const objects = [...new Set(entries.map(({ object }) => object))];
  const blobs = new Map();
  if (objects.length === 0) return blobs;
  const output = git(root, ['cat-file', '--batch'], { input: `${objects.join('\n')}\n` });
  let offset = 0;
  while (offset < output.length) {
    const newline = output.indexOf(0x0a, offset);
    if (newline < 0) throw new Error('git cat-file --batch returned a truncated header');
    const header = output.toString('utf8', offset, newline);
    const [object, kind, sizeText] = header.split(' ');
    if (kind === 'missing' || kind === undefined) throw new Error(`git cat-file --batch cannot read ${object}`);
    const size = Number(sizeText);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error(`git cat-file --batch returned an invalid size for ${object}`);
    const start = newline + 1;
    blobs.set(object, output.subarray(start, start + size));
    offset = start + size + 1; // Each object is followed by a newline.
  }
  return blobs;
}

/** Contents by path: the working tree when present, otherwise the index blob. */
export function readContents(root, entries, { workingTree = false } = {}) {
  const contents = new Map();
  const fromBlobs = [];
  for (const entry of entries) {
    if (entry.type !== 'blob') continue;
    if (workingTree) {
      const file = join(root, entry.path);
      let stat;
      try { stat = lstatSync(file); } catch { /* deleted in the working tree */ }
      if (stat?.isFile()) { contents.set(entry.path, readFileSync(file)); continue; }
    }
    fromBlobs.push(entry);
  }
  const blobs = readBlobs(root, fromBlobs);
  for (const entry of fromBlobs) contents.set(entry.path, blobs.get(entry.object));
  return contents;
}

export function isLiveVerifierPublicPath(path) {
  return liveVerifierExportPolicy.requiredPaths.has(path);
}

export function isForbiddenLiveVerifierArtifact(path) {
  return forbiddenLiveVerifierArtifactPaths.some((pattern) => pattern.test(path));
}

export function privateDocReason(path) {
  return privateDocPathPatterns.find(([, pattern]) => pattern.test(path))?.[0];
}

/** Paths that may never leave the repository, plus the live verifier's exact inventory. */
export function publicSourceManifestFindings(entries) {
  const findings = [];
  for (const { path } of entries) {
    const normalizedPath = path.toLowerCase();
    if (forbiddenSourcePaths.has(normalizedPath)) findings.push(`${path}: forbidden public-source path`);
    const privateDoc = privateDocReason(normalizedPath);
    if (privateDoc) findings.push(`${path}: ${privateDoc} under docs/ is not public`);
    if (forbiddenSourcePathRoots.some((root) => (normalizedPath === root || normalizedPath.startsWith(`${root}/`)) && !allowedAgentSkillPaths.has(path))) {
      findings.push(`${path}: forbidden public-source path`);
    }
  }
  const paths = new Set(entries.map(({ path }) => path));
  for (const path of liveVerifierExportPolicy.requiredPaths) if (!paths.has(path)) findings.push(`missing public verifier file: ${path}`);
  for (const { path } of entries) {
    if (isForbiddenLiveVerifierArtifact(path)) findings.push(`forbidden private verifier artifact: ${path}`);
    else if (path.startsWith('qa/live/') && !liveVerifierExportPolicy.requiredPaths.has(path)) findings.push(`unreviewed verifier file: ${path}`);
  }
  return findings;
}

/**
 * The one tracked MCP client config. It may define only the lane browser
 * servers of qa/live/operator/cloud.md, each launched through the repository
 * script with the opt-in root variable, so a cloud session gets the lane
 * browsers and no other host ever runs something else from this file.
 */
export const repositoryMcpConfigPath = exportPath('.mcp.json');
export const repositoryMcpLauncherPath = exportPath('scripts', 'lane-browser.mjs');
const REPOSITORY_MCP_ROOT_REFERENCE = '${CHICKPEA_LANE_CHROME_ROOT}';

export function repositoryMcpConfigFindings(entries, contents) {
  if (!entries.some(({ path }) => path === repositoryMcpConfigPath)) return [`missing repository MCP config: ${repositoryMcpConfigPath}`];
  const bytes = contents.get(repositoryMcpConfigPath);
  if (!bytes) return [`${repositoryMcpConfigPath}: no content available for scanning`];
  let config;
  try { config = JSON.parse(bytes.toString('utf8')); } catch { return [`${repositoryMcpConfigPath}: not valid JSON`]; }
  const servers = config?.mcpServers;
  if (typeof config !== 'object' || config === null || Array.isArray(config) || Object.keys(config).some((key) => key !== 'mcpServers')
    || typeof servers !== 'object' || servers === null || Array.isArray(servers)) {
    return [`${repositoryMcpConfigPath}: must hold only an mcpServers object`];
  }
  const findings = [];
  const expected = new Map(QA_LANES.map((lane) => [`chrome-${lane}`, lane]));
  for (const name of expected.keys()) if (!(name in servers)) findings.push(`${repositoryMcpConfigPath}: missing lane browser server ${name}`);
  for (const [name, server] of Object.entries(servers)) {
    const lane = expected.get(name);
    if (!lane) { findings.push(`${repositoryMcpConfigPath}: server ${name} is not a lane browser`); continue; }
    const shape = typeof server === 'object' && server !== null && !Array.isArray(server) ? server : {};
    const args = Array.isArray(shape.args) && shape.args.every((value) => typeof value === 'string') ? shape.args : [];
    const expectedArgs = [repositoryMcpLauncherPath, 'serve', lane, '--root', REPOSITORY_MCP_ROOT_REFERENCE];
    if (Object.keys(shape).sort().join(',') !== 'args,command,type' || shape.type !== 'stdio' || shape.command !== 'node'
      || args.join('\0') !== expectedArgs.join('\0')) {
      findings.push(`${repositoryMcpConfigPath}: server ${name} must be exactly {type: stdio, command: node, args: [${expectedArgs.join(', ')}]}`);
    }
  }
  return findings;
}

/** The live-verification skill entrypoints; each must reference its workflow. */
export const skillEntrypointPaths = Object.freeze([
  '.agents/skills/chickpea-live-verification/SKILL.md',
  '.claude/skills/chickpea-live-verification/SKILL.md',
]);
const OPERATOR_DOCS_ROOT = 'qa/live/operator/';
// Inline-code references (`x.md`) and Markdown link targets (](x.md)), with an
// optional #fragment. Private `~/...` paths match too: they cannot resolve to a
// tracked file, so they must stay out of backticks in these files.
const MARKDOWN_REFERENCE = /(?:`|\]\()([^\s`()]+\.md)(?:#[^\s`()]*)?(?:`|\))/g;

/**
 * Every backticked or linked `.md` reference in the skill entrypoints and the
 * operator docs must name a tracked file, resolved from the referencing file.
 */
export function docsReferenceFindings(entries, contents) {
  const tracked = new Set(entries.filter(({ type }) => type === 'blob').map(({ path }) => path));
  const findings = [];
  const sources = [
    ...skillEntrypointPaths,
    ...[...tracked].filter((path) => path.startsWith(OPERATOR_DOCS_ROOT) && path.endsWith('.md')).sort(),
  ];
  for (const source of sources) {
    const bytes = contents.get(source);
    if (!bytes) { findings.push(`${source}: missing skill entrypoint`); continue; }
    const references = [...bytes.toString('utf8').matchAll(MARKDOWN_REFERENCE)].map(([, reference]) => reference);
    if (skillEntrypointPaths.includes(source) && references.length === 0) {
      findings.push(`${source}: has no workflow references`);
    }
    for (const reference of new Set(references)) {
      const resolved = posix.normalize(posix.join(posix.dirname(source), reference));
      if (reference.startsWith('/') || resolved === '..' || resolved.startsWith('../')) {
        findings.push(`${source}: reference ${reference} points outside the repository`);
      } else if (!tracked.has(resolved)) {
        findings.push(`${source}: reference ${reference} does not resolve to a tracked file`);
      }
    }
  }
  return findings;
}

/** Tracked `docs/` files must be deliberately un-ignored, never force-added. */
export function docsIgnoreFindings(root, entries) {
  const docs = entries.map(({ path }) => path).filter((path) => path.startsWith('docs/'));
  if (docs.length === 0) return [];
  const result = spawnSync('git', ['-C', root, 'check-ignore', '--no-index', '-z', '--stdin'], {
    input: `${docs.join('\0')}\0`, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: MAX_BUFFER,
  });
  if (result.error || (result.status !== 0 && result.status !== 1)) {
    throw new Error(`git check-ignore failed with exit ${result.status}: ${result.stderr?.toString('utf8').trim() ?? result.error?.message}`);
  }
  return decodeRecords(result.stdout, 'check-ignore output').map((path) => `${path}: tracked although .gitignore denies it; un-ignore it deliberately or keep it private`);
}

export function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

/** Binary allowlist, size ceiling, NUL bytes, and denied private terms. */
export function leakScanFindings(entries, contents) {
  const findings = [];
  for (const { path: rel, type } of entries) {
    if (type !== 'blob') { findings.push(`${rel}: unsupported non-file entry (${type})`); continue; }
    const buffer = contents.get(rel);
    if (!buffer) { findings.push(`${rel}: no content available for scanning`); continue; }
    const extension = extname(rel).toLowerCase();
    if (forbiddenBinaryExtensions.has(extension)) {
      const expectedHash = allowedBinaryFiles.get(rel);
      if (!expectedHash) { findings.push(`${rel}: forbidden binary/image extension ${extension}`); continue; }
      const actualHash = sha256(buffer);
      if (actualHash !== expectedHash) findings.push(`${rel}: allowed binary hash mismatch (${actualHash})`);
      continue;
    }
    if (buffer.length > 5_000_000) {
      const expectedHash = allowedLargeTextFiles.get(rel);
      if (!expectedHash) { findings.push(`${rel}: file is too large for text leak scanning (${buffer.length} bytes)`); continue; }
      if (sha256(buffer) !== expectedHash) { findings.push(`${rel}: allowed large-text hash mismatch`); continue; }
    }
    if (buffer.includes(0)) { findings.push(`${rel}: binary content is not allowed in the OSS export`); continue; }
    const text = buffer.toString('utf8');
    for (const [label, pattern] of denyPatterns) if (pattern.test(text)) findings.push(`${rel}: matched denied term ${label}`);
    if (isLiveVerifierPublicPath(rel)) {
      for (const [label, pattern] of liveVerifierDenyPatterns) if (pattern.test(text)) findings.push(`${rel}: matched denied verifier value ${label}`);
    }
  }
  return findings;
}

/** Extract `git archive` of a commit; the caller removes the directory. */
export function extractArchive(root, sourceCommit) {
  const scratch = mkdtempSync(join(tmpdir(), 'chickpea-export-'));
  const result = spawnSync('sh', ['-c', 'git -C "$1" archive --format=tar "$2" | tar -x -C "$3"', 'source-export-policy', root, sourceCommit, scratch], { stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.error || result.status !== 0) {
    rmSync(scratch, { recursive: true, force: true });
    throw new Error(`git archive extraction failed: ${result.stderr?.toString('utf8').trim() ?? result.error?.message}`);
  }
  return scratch;
}

/** The archive must contain exactly the tracked bytes, plus the substituted commit. */
export function archiveFindings(scratch, entries, contents, sourceCommit) {
  const findings = [];
  for (const { path: rel } of entries) {
    const file = join(scratch, rel);
    let stat;
    try { stat = lstatSync(file); } catch (error) { findings.push(`${rel}: tracked archive entry is missing (${error.code ?? error.message})`); continue; }
    if (!stat.isFile()) { findings.push(`${rel}: unsupported non-file archive entry`); continue; }
    const tracked = contents.get(rel);
    if (!tracked) continue;
    const expected = rel === 'release-source.json' ? Buffer.from(tracked.toString('utf8').replace('$Format:%H$', sourceCommit)) : tracked;
    if (!readFileSync(file).equals(expected)) findings.push(`${rel}: archived bytes differ from the tracked blob`);
  }
  return findings;
}

/** Node baseline, engine ranges, and package identity of the tree at `root`. */
export function packageMetadataFindings(root) {
  const findings = [];
  const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const cliPackage = JSON.parse(readFileSync(join(root, 'packages/cli/package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  // The native renderer and Flue must project identical tool schemas.
  const converter = 'node_modules/@valibot/to-json-schema';
  if (!lock.packages[converter] || Object.keys(lock.packages).some(key => key.endsWith('/' + converter))) {
    findings.push('Flue and the native renderer require one root copy of @valibot/to-json-schema');
  }
  if (readFileSync(join(root, '.nvmrc'), 'utf8').trim() !== NODE_BASELINE
    || [packageJson, cliPackage, lock.packages[''], lock.packages['packages/cli']].some((pkg) => pkg?.engines?.node !== NODE_ENGINE)) {
    findings.push('Node baseline and root/CLI engine ranges must match the verifying runtime policy');
  }
  if (packageJson.private !== true || !packageJson.description || packageJson.license !== 'Apache-2.0' || !packageJson.repository) {
    findings.push('package.json must remain private and include its source metadata');
  }
  for (const file of ['LICENSE', 'NOTICE']) if (!existsSync(join(root, file))) findings.push(`missing ${file}`);
  return findings;
}

export const sandboxDockerfilePath = 'Dockerfile';
const SANDBOX_BASE_IMAGE = 'docker.io/cloudflare/sandbox';

/** `name:tag@sha256:<64 hex>` as its name and tag, or why the reference is not one. */
function digestPinnedImage(reference) {
  if (reference.includes('$')) return { problem: 'names a build variable' };
  const at = reference.indexOf('@');
  if (at < 0 || !/^sha256:[a-f0-9]{64}$/.test(reference.slice(at + 1))) return { problem: 'is not pinned by digest' };
  const tagged = reference.slice(0, at);
  const colon = tagged.lastIndexOf(':');
  if (colon <= tagged.lastIndexOf('/')) return { problem: 'is missing a tag' };
  const tag = tagged.slice(colon + 1);
  return /^\w[\w.-]{0,127}$/.test(tag) ? { name: tagged.slice(0, colon), tag } : { problem: 'has an invalid tag' };
}

/**
 * The coding-sandbox image builds only from immutable bases: every `FROM`
 * names `image:tag@sha256:<64 hex>` (or an earlier stage), and the final
 * stage, through its stage aliases, builds on Cloudflare's Sandbox base at
 * the exact `@cloudflare/sandbox` version the Worker ships, which the SDK
 * checks when a container starts.
 */
export function sandboxDockerfileFindings(contents) {
  const dockerfile = contents.get(sandboxDockerfilePath)?.toString('utf8');
  if (dockerfile === undefined) return [`${sandboxDockerfilePath}: missing coding-sandbox Dockerfile`];
  const sdkVersion = JSON.parse(contents.get('package.json')?.toString('utf8') ?? '{}')
    .dependencies?.['@cloudflare/sandbox'];
  const findings = [];
  // Each stage alias maps to the pinned base it resolves to (undefined when unpinned).
  const stages = new Map();
  let sawFrom = false;
  let finalBase;
  for (const line of dockerfile.split(/\r?\n/)) {
    const words = line.trim().split(/\s+/);
    if (words[0]?.toUpperCase() !== 'FROM') continue;
    const [image, as, stage] = words.slice(1).filter((word) => !word.startsWith('--'));
    if (!image) continue;
    sawFrom = true;
    if (stages.has(image.toLowerCase())) {
      finalBase = stages.get(image.toLowerCase());
    } else {
      const pinned = digestPinnedImage(image);
      if (pinned.problem) findings.push(`${sandboxDockerfilePath}: FROM ${image} ${pinned.problem} (image:tag@sha256:<64 hex>)`);
      finalBase = pinned.problem ? undefined : pinned;
    }
    if (as?.toUpperCase() === 'AS' && stage) stages.set(stage.toLowerCase(), finalBase);
  }
  if (!sawFrom) return [`${sandboxDockerfilePath}: no FROM names a base image`];
  if (typeof sdkVersion !== 'string' || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(sdkVersion)) {
    findings.push(`package.json: the ${sandboxDockerfilePath} base image tag needs an exact @cloudflare/sandbox version to match (found ${sdkVersion ?? 'none'})`);
  } else if (finalBase && (finalBase.name !== SANDBOX_BASE_IMAGE || finalBase.tag !== sdkVersion)) {
    findings.push(`${sandboxDockerfilePath}: the final stage must build on ${SANDBOX_BASE_IMAGE}:${sdkVersion} ` +
      `(the @cloudflare/sandbox version in package.json), not ${finalBase.name}:${finalBase.tag}`);
  }
  return findings;
}

/** Public setup material must never prompt for, embed, or transport a credential. */
export function authExportContractFindings(root) {
  const findings = [];
  const read = (...parts) => readFileSync(join(root, ...parts), 'utf8');
  const packageJson = JSON.parse(read('package.json'));
  const bindings = packageJson.cloudflare?.bindings ?? {};
  if (Object.keys(bindings).length !== 0) findings.push('Consumer Deploy metadata must not prompt for a Chickpea credential');
  const recovery = read('scripts', 'recover-auth.mjs');
  if (/\bfetch\s*\(/.test(recovery) || /node:https/.test(recovery)) findings.push('Slack recovery preflight must remain read-only with no HTTP transport');
  const identityTypes = read('src', 'identity', 'types.ts');
  if (!identityTypes.includes("Omit<Invitation, 'locatorHash'>") ||
      !identityTypes.includes("Omit<PersonalTokenRecord, 'tokenHash'>") ||
      !identityTypes.includes("Omit<BrowserSessionRecord, 'sessionHash'>") ||
      !identityTypes.includes("Omit<AuthOperation, 'capabilityHash'>") ||
      !identityTypes.includes("Omit<SlackSetupTransaction, 'locatorHash'>")) {
    findings.push('Identity export summary must omit invitation, operation, setup, token, and session locators');
  }
  const example = read('.dev.vars.example');
  const environmentExample = read('.env.example');
  const activeExampleKeys = example.split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && /^[A-Z][A-Z0-9_]*=/.test(line));
  if (activeExampleKeys.length !== 0) findings.push('Cloudflare Deploy example must expose no active secret prompt');
  if (!/^COMPOSIO_API_KEY=$/m.test(environmentExample) || /^COMPOSIO_API_KEY=.+$/m.test(environmentExample)) {
    findings.push('OSS environment example must keep the Composio project key optional and empty');
  }
  for (const key of ['DO_NOT_TRACK', 'CHICKPEA_DISABLE_TELEMETRY', 'CHICKPEA_TELEMETRY_ENVIRONMENT']) {
    if (!new RegExp(`^${key}=$`, 'm').test(environmentExample) || new RegExp(`^${key}=.+$`, 'm').test(environmentExample)) {
      findings.push(`OSS environment example must expose ${key} as an optional empty value`);
    }
  }
  const wrangler = read('wrangler.jsonc');
  if (/"vars"\s*:/.test(wrangler)) findings.push('Cloudflare Deploy config must not expose runtime defaults as customer-editable fields');
  if (!/"binding"\s*:\s*"AUTH_DB"/.test(wrangler) || !/"migrations_dir"\s*:\s*"migrations\/better-auth"/.test(wrangler)) {
    findings.push('Cloudflare config must bind AUTH_DB to the reviewed Better Auth migrations');
  }
  const publicAuthCopy = [read('README.md'), read('docs', 'authentication.md')].join('\n');
  const managedConnectorCopy = read('docs', 'runbooks', 'composio-managed-connectors.md');
  if (!/Self-hosters opt in by supplying their own Composio project key/i.test(managedConnectorCopy)
    || !/Without that key the adapter is dormant/i.test(managedConnectorCopy)) {
    findings.push('OSS managed-connector docs must explain BYOK setup and no-key fallback');
  }
  if (/Cloudflare Access is the default|Choose \*\*new Zero Trust organization\*\*/i.test(publicAuthCopy)) {
    findings.push('Public authentication copy still describes Access as the fresh-install default');
  }
  if (/BETTER_AUTH_SECRET\s*=/.test(publicAuthCopy + example)) findings.push('Public setup material must not expose or request a Better Auth secret');
  return findings;
}

const REQUIRED_PACKAGE_ENTRIES = [
  'release.json',
  'release-source.json',
  '.agents/skills/chickpea-live-verification',
  'AGENTS.md',
  'qa/live',
  'docs/runbooks/live-contract-acceptance-v1.md',
  'docs/runbooks/live-contract-verification.md',
];

export const REQUIRED_PACKAGED_FILES = [
  '.agents/skills/chickpea-live-verification/SKILL.md',
  '.dev.vars.example',
  '.env.example',
  'AGENTS.md',
  'LICENSE',
  'NOTICE',
  'README.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'SETUP_AGENT.md',
  'INSTALL_CHICKPEA_CLOUDFLARE.md',
  'INSTALL_CHICKPEA_NODE.md',
  'UPDATE_CHICKPEA_CLOUDFLARE.md',
  'UNINSTALL_CHICKPEA_CLOUDFLARE.md',
  'TELEMETRY.md',
  'assets/admin-agent.png',
  'assets/bot-avatar.png',
  'assets/chickpea-favicon-32.png',
  'assets/chickpea-mark-128.png',
  'assets/chickpea-mark.png',
  'assets/chickpea-wordmark-512.png',
  'assets/chickpea-wordmark-mask.png',
  'config/environments/qa/desired-state.json',
  'config/environments/qa/workspace-recipe.json',
  'scripts/cloudflare-deployment-profile.mjs',
  'scripts/verify-product-telemetry.mjs',
  'scripts/lib/product-telemetry-preflight.mjs',
  'scripts/lib/cf-smoke-telemetry.mjs',
  'scripts/deploy-with-epilogue.mjs',
  'scripts/recover-auth.mjs',
  'scripts/install-node.sh',
  'scripts/chickpea-node.mjs',
  'scripts/lib/node-installation.mjs',
  'scripts/lib/node-ngrok.mjs',
  'docs/authentication.md',
  'docs/shared-gateway-data-handling.md',
  'docs/runbooks/agent-authoring-evaluation.md',
  'docs/runbooks/auth-db-deployment.md',
  'docs/runbooks/operations.md',
  'docs/runbooks/releasing.md',
  'docs/runbooks/upgrading.md',
  'docs/runbooks/agent-first-acceptance-2026-08-21.md',
  'docs/runbooks/coding-sandbox-deployment.md',
  'docs/runbooks/composio-managed-connectors.md',
  'docs/runbooks/meta-ads-connector.md',
  'docs/runbooks/product-telemetry.md',
  'docs/runbooks/runtime-observability.md',
  'docs/runbooks/slack-message-identity.md',
  'docs/runbooks/gateway-http-delivery.md',
  'docs/runbooks/local-worker-development.md',
  'docs/runbooks/parallel-live-test-environments.md',
  'docs/runbooks/slack-auth-recovery.md',
  'docs/runbooks/workspace-management-mcp.md',
  'docs/runbooks/live-contract-acceptance-v1.md',
  'docs/runbooks/live-contract-verification.md',
  'migrations/better-auth/0001_better_auth.sql',
  'qa/live/manifest.ts',
  'qa/live/schema.ts',
  'qa/live/doctor.ts',
  'qa/live/attestation.ts',
  'qa/live/private-config.ts',
  'qa/live/safety/lock.ts',
  'scripts/lib/environment-baseline.mjs',
  'qa/live/generated/feature-map.md',
  'qa/live/operator/SKILL.md',
  'qa/live/target.example.json',
  'scripts/flue-build-cf.mjs',
  'scripts/chickpea-local-worker.mjs',
  'scripts/lib/local-worker-lane.mjs',
  'slack-app-manifest.json',
  'hosted-capabilities.json',
  'src/app.ts',
  'src/cloudflare.ts',
  'vite.config.ts',
  'vite.node.config.ts',
  'wrangler.jsonc',
];

/** What `npm pack` would ship from `cwd`: required public files present, private shapes absent. */
export function packManifestFindings(cwd, entries) {
  const result = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd, encoding: 'utf8', maxBuffer: MAX_BUFFER });
  if (result.error || result.status !== 0) return [`npm pack manifest failed: ${(result.stderr || result.stdout || result.error?.message || '').trim()}`];
  let manifest;
  try { manifest = JSON.parse(result.stdout); } catch { return [`npm pack returned invalid JSON: ${result.stdout.trim()}`]; }
  const packageJson = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
  const files = new Set((manifest[0]?.files ?? []).map((entry) => entry.path));
  const declaredFiles = new Set(packageJson.files ?? []);
  const publicVerifierFiles = entries.map(({ path }) => path).filter(isLiveVerifierPublicPath);
  const missing = [...new Set([...REQUIRED_PACKAGED_FILES, ...publicVerifierFiles])].filter((path) => !files.has(path));
  const forbidden = [...files].filter((path) =>
    path === '.worktreeinclude' ||
    (path.startsWith('.claude/') && path !== '.claude/skills/chickpea-live-verification/SKILL.md') ||
    path.startsWith('.github/') ||
    path.startsWith('.githooks/') ||
    path.startsWith('design/') ||
    (path.startsWith('config/environments/qa/') && !['config/environments/qa/desired-state.json', 'config/environments/qa/workspace-recipe.json'].includes(path)) ||
    (path.startsWith('docs/') && privateDocReason(path.toLowerCase()) !== undefined) ||
    isForbiddenLiveVerifierArtifact(path) ||
    path.startsWith('tmp/'));
  return [
    ...REQUIRED_PACKAGE_ENTRIES.filter((path) => !declaredFiles.has(path)).map((path) => `missing package.json files entry: ${path}`),
    ...missing.map((path) => `missing required packaged file: ${path}`),
    ...forbidden.map((path) => `forbidden packaged file: ${path}`),
  ];
}

/**
 * Run every pre-install hygiene check against one commit (`revision`, via a
 * fresh `git archive`) or the index plus working tree (`workingTree`). Each
 * check reports findings and its duration; the first structural failure ends
 * the run. With `keepScratch`, the extracted archive is returned for callers
 * that continue with install/build/test and remove it themselves.
 */
export function inspectSource({ root, revision = 'HEAD', workingTree = false, keepScratch = false } = {}) {
  const checks = [];
  const state = { sourceCommit: null, entries: [], contents: new Map(), scratch: null, treeRoot: root };
  const check = (name, body) => {
    const started = performance.now();
    let findings;
    try { findings = body() ?? []; } catch (error) { findings = [error instanceof Error ? error.message : String(error)]; }
    checks.push({ name, findings, durationMs: Math.round(performance.now() - started) });
    return findings.length === 0;
  };
  const cleanup = () => { if (state.scratch && !keepScratch) rmSync(state.scratch, { recursive: true, force: true }); };
  try {
    const manifestOk = check(workingTree ? 'index manifest' : 'tracked manifest', () => {
      const manifest = workingTree ? readIndexManifest(root) : readTrackedManifest(root, revision);
      state.entries = manifest.entries;
      state.sourceCommit = manifest.sourceCommit;
    });
    if (!manifestOk) return finish(state, checks, keepScratch);
    check('public source manifest', () => publicSourceManifestFindings(state.entries));
    check('tracked docs un-ignored', () => docsIgnoreFindings(root, state.entries));
    const contentsOk = check('source contents', () => { state.contents = readContents(root, state.entries, { workingTree }); });
    if (!contentsOk) return finish(state, checks, keepScratch);
    if (!workingTree) {
      const archiveOk = check('archive integrity', () => {
        state.scratch = extractArchive(root, state.sourceCommit);
        state.treeRoot = state.scratch;
        return archiveFindings(state.scratch, state.entries, state.contents, state.sourceCommit);
      });
      if (!archiveOk) return finish(state, checks, keepScratch);
    }
    check('leak scan', () => leakScanFindings(state.entries, state.contents));
    check('runtime error logs', () => runtimeErrorLogFindings(state.contents));
    check('docs references', () => docsReferenceFindings(state.entries, state.contents));
    check('repository MCP config', () => repositoryMcpConfigFindings(state.entries, state.contents));
    check('release manifest', () => { validateReleaseManifest(state.treeRoot); });
    check('additive migrations', () => additiveMigrationCheck(root, { revision: workingTree ? 'HEAD' : state.sourceCommit, workingTree, contents: state.contents }));
    check('lockfile integrity', () => lockfileIntegrityReport(join(state.treeRoot, 'package-lock.json')).unverified
      .map((name) => `${name}: package-lock entry has no integrity hash`));
    check('package metadata', () => packageMetadataFindings(state.treeRoot));
    check('sandbox base image', () => sandboxDockerfileFindings(state.contents));
    check('engine model lists', () => { verifyEngineModels(root, state.treeRoot); });
    check('native engine image', () => engineDaemonFindings(state.treeRoot, root));
    check('authentication export contract', () => authExportContractFindings(state.treeRoot));
    check('npm pack manifest', () => packManifestFindings(state.treeRoot, state.entries));
    return finish(state, checks, keepScratch);
  } catch (error) {
    cleanup();
    throw error;
  }
}

function finish(state, checks, keepScratch) {
  const ok = checks.every(({ findings }) => findings.length === 0);
  if (state.scratch && (!keepScratch || !ok)) {
    rmSync(state.scratch, { recursive: true, force: true });
    state.scratch = null;
  }
  return { ...state, checks, ok, durationMs: checks.reduce((total, { durationMs }) => total + durationMs, 0) };
}
