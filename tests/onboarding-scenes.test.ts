import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

import { ONBOARDING_SCENE_CSS, ONBOARDING_SCENES, onboardingSceneCaption, onboardingSceneHtml, onboardingSceneId } from '../src/admin/onboarding-scenes.ts';
import { onboardingSteps } from '../src/admin/onboarding-steps.ts';
import { renderSlackJourneyPage, renderSlackManualSetupPage } from '../src/admin/page.ts';
import { buildSlackAppManifest } from '../src/slack/app-manifest.ts';
import { isPublicAssetPath } from '../src/assets/public-assets.ts';
// @ts-expect-error Executable helpers are JavaScript, shared with the verifiers.
import { allowedBinaryFiles } from '../scripts/lib/source-export-policy.mjs';

test('each onboarding stage has its scene: Chickpea setting up, coding, chatting, then celebrating', () => {
  const scene = (stage: string, onChickpeaModels = true) => onboardingSceneId({ stage, onChickpeaModels });
  assert.equal(scene('choose_provider'), 'setting-up');
  assert.equal(scene('choose_model'), 'setting-up');
  assert.equal(scene('choose_provider', false), 'own-model');
  assert.equal(scene('choose_model', false), 'own-model');
  assert.equal(scene('connect_agent'), 'connect-agent');
  assert.equal(scene('agent_setup'), 'agent-setup');
  assert.equal(scene('try'), 'try');
  assert.equal(scene('complete'), 'ready');
  assert.equal(scene('connect_slack', false), 'add-to-slack');
  assert.equal(scene(undefined as unknown as string), 'add-to-slack');
  for (const retired of ['slack_apps', 'connect_github']) assert.equal(scene(retired), 'add-to-slack', retired);
  assert.deepEqual(
    [ONBOARDING_SCENES['connect-agent'], ONBOARDING_SCENES['agent-setup']],
    [
      { pose: 'coding', tone: 'sage', caption: 'Let’s build together.' },
      { pose: 'coding-done', tone: 'sage', caption: 'Your coding agent is on it.' },
    ],
  );
});

test('while the companion shows, an app Chickpea names takes the place of "Your coding agent"', () => {
  assert.equal(onboardingSceneCaption('agent-setup', 'Claude Code'), 'Claude Code is on it.');
  assert.equal(onboardingSceneCaption('agent-setup', null), 'Your coding agent is on it.');
  assert.equal(onboardingSceneCaption('connect-agent', 'Claude Code'), 'Let’s build together.', 'only the companion scene names it');
  assert.ok(onboardingSceneHtml('agent-setup', 'Codex').includes('<p class="onboarding-caption">Codex is on it.</p>'));
  assert.ok(onboardingSceneHtml('agent-setup', '<b>x</b>').includes('&lt;b&gt;x&lt;/b&gt; is on it.'), 'escaped');
});

test('a skipped step reads as skipped in the bar', () => {
  assert.ok(ONBOARDING_SCENE_CSS.includes('.onboarding-orientation li.skipped::before { background: rgba(59, 50, 32, .22); }'));
});

test('a scene is a decorative pose under the arch and a caption in text; only Ready throws confetti', () => {
  for (const [id, { caption }] of Object.entries(ONBOARDING_SCENES)) {
    const html = onboardingSceneHtml(id as keyof typeof ONBOARDING_SCENES);
    const images = html.match(/<img [^>]*>/g) ?? [];
    assert.equal(images.length, 1, id);
    assert.match(images[0]!, / alt=""/, `${id}: the pose is decorative`);
    assert.ok(html.includes(`<p class="onboarding-caption">${caption}</p>`), `${id}: the caption is text`);
    assert.equal(html.includes('onboarding-confetti'), id === 'ready', id);
  }
  assert.match(onboardingSceneHtml('ready'), /<div class="onboarding-confetti" aria-hidden="true">(<i><\/i>)+<\/div>/);
});

test('every pose a scene shows ships as a public WebP the source export allows', () => {
  for (const { pose } of Object.values(ONBOARDING_SCENES)) {
    const path = `onboarding/pose-${pose}.webp`;
    assert.ok(existsSync(new URL(`../assets/${path}`, import.meta.url)), path);
    assert.ok(isPublicAssetPath(path), `${path} is served on Node`);
    assert.ok((allowedBinaryFiles as Map<string, string>).has(`assets/${path}`), `${path} is allowed in the export`);
  }
});

test('the scene and step bar are written once: Admin, the Slack journey pages and the Slack app guide all carry ONBOARDING_SCENE_CSS', () => {
  const steps = onboardingSteps({ selfHosted: false, onChickpeaModels: true });
  const pages = {
    'admin.css': readFileSync('assets/admin-ui/admin.css', 'utf8'),
    'journey page': renderSlackJourneyPage({ surface: 's', eyebrow: 'E', title: 'T', body: '', scene: 'add-to-slack', progress: { steps, current: 'slack' } }),
    'Slack app guide': renderSlackManualSetupPage({
      state: 'awaiting_app_creation', destination: '/admin', manifestPrefillUrl: 'https://api.slack.com/apps?new_app=1',
      manifest: buildSlackAppManifest({ kind: 'workspace_app', origin: 'https://chickpea.example' }),
    }),
  };
  for (const [name, text] of Object.entries(pages)) {
    assert.equal(text.split(ONBOARDING_SCENE_CSS).length - 1, 1, `${name} carries it once`);
    assert.doesNotMatch(text.replace(ONBOARDING_SCENE_CSS, ''), /\.onboarding-(tone-[a-z]+|arch|pose|caption|step-label|step-note)\b[^{}]*\{/,
      `${name} adds only its layout, no second copy of a scene or step-bar rule`);
  }
});
