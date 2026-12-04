import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';

import { hostedSignUpOnboardingSteps, onboardingStepIndex, onboardingSteps } from '../src/admin/onboarding-steps.ts';
import { configureHostedGithub, configureHostedGithubConnect } from '../src/config/hosted-github.ts';
import { configurePlatformBilling, type PlatformBillingPort } from '../src/config/platform-billing.ts';
import { configureAgentSlackApps } from '../src/slack/agent-apps/host.ts';

const labels = (steps: ReadonlyArray<{ label: string }>) => steps.map((step) => step.label);
const ids = (steps: ReadonlyArray<{ id: string }>) => steps.map((step) => step.id);
const notes = (steps: ReadonlyArray<{ note?: string }>) => steps.map((step) => step.note ?? null);

test('on Chickpea\'s models the bar is the three steps of the sign-in pages', () => {
  const steps = onboardingSteps({ selfHosted: false, onChickpeaModels: true });
  assert.deepEqual(labels(steps), ['Add to Slack', 'Connect agent', 'First teammate']);
  assert.deepEqual(ids(steps), ['slack', 'agent', 'try']);
  assert.deepEqual(notes(steps), [null, 'Optional', null]);
});

test('with a provider and a model to choose there are five; standalone connects Slack instead of adding it', () => {
  assert.deepEqual(labels(onboardingSteps({ selfHosted: false, onChickpeaModels: false })),
    ['Add to Slack', 'Choose provider', 'Choose model', 'Connect agent', 'First teammate']);
  const standalone = onboardingSteps({ selfHosted: true, onChickpeaModels: false });
  assert.deepEqual(labels(standalone), ['Connect Slack', 'Choose provider', 'Choose model', 'Connect agent', 'First teammate']);
  assert.deepEqual(notes(standalone), [null, null, null, 'Optional', null]);
});

test('Connect agent is its own step; the companion and Try are both the first teammate', () => {
  const three = onboardingSteps({ selfHosted: false, onChickpeaModels: true });
  const five = onboardingSteps({ selfHosted: true, onChickpeaModels: false });
  assert.equal(onboardingStepIndex(three, 'connect_agent', true), 1);
  assert.equal(onboardingStepIndex(three, 'agent_setup', true), 2);
  assert.equal(onboardingStepIndex(three, 'try', true), 2);
  assert.equal(onboardingStepIndex(three, 'choose_model', true), 0, 'on Chickpea\'s models setting up is still Add to Slack');
  assert.equal(onboardingStepIndex(three, 'complete', true), 3);
  assert.equal(onboardingStepIndex(five, 'choose_model', false), 2);
  assert.equal(onboardingStepIndex(five, 'connect_agent', false), 3);
  assert.equal(onboardingStepIndex(five, 'agent_setup', false), 4);
  for (const retired of ['slack_apps', 'connect_github']) {
    assert.equal(onboardingStepIndex(three, retired, true), 0, `${retired} is no step of this bar`);
  }
});

const BILLING: PlatformBillingPort = {
  async summary() { throw new Error('not read'); },
  async checkout() { throw new Error('not read'); },
  async portal() { throw new Error('not read'); },
  async chooseFunding() { throw new Error('not read'); },
};
const APP = { appId: '900100', appSlug: 'chickpea-test', privateKeyPem: '-----BEGIN PRIVATE KEY-----\nkey\n-----END PRIVATE KEY-----', botUserId: 900_200 };
const bindings = { list: async () => [], disconnect: async () => false, reportGone() {} };

function host(t: TestContext, input: { billing: boolean }) {
  configurePlatformBilling(input.billing ? BILLING : undefined);
  configureHostedGithub({ app: () => APP, bindings });
  configureHostedGithubConnect({ path: '/github/connect' });
  configureAgentSlackApps({ requestUrls: () => ({ events: 'https://h/e', interactions: 'https://h/i' }), redirectUri: 'https://h/cb', allowUrl: () => 'https://h/allow', addUrl: () => 'https://h/add' });
  t.after(() => {
    configurePlatformBilling(undefined);
    configureHostedGithub(undefined);
    configureHostedGithubConnect(undefined);
    configureAgentSlackApps(undefined);
  });
}

test('the host\'s sign-in pages read the same bar, with no GitHub or Slack apps step whatever the host offers', async (t) => {
  host(t, { billing: true });
  assert.deepEqual(labels(await hostedSignUpOnboardingSteps()), ['Add to Slack', 'Connect agent', 'First teammate']);
  configurePlatformBilling(undefined);
  assert.deepEqual(labels(await hostedSignUpOnboardingSteps()),
    ['Add to Slack', 'Choose provider', 'Choose model', 'Connect agent', 'First teammate']);
});
