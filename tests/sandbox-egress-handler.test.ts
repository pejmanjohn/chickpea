import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';

import {
  getCachedInstallationToken,
  type GithubConnection,
} from '../src/config/github-app.ts';
import type { RepositoryGrant } from '../src/config/types.ts';
import {
  decideSandboxEgress,
  githubRequestEffect,
  REPOSITORY_PERMISSIONS,
  resolveRepositoryInstallationScope,
  type SandboxEgressDecision,
} from '../src/sandbox/egress-handler.ts';

function repositoryGrant(overrides: Partial<RepositoryGrant> = {}): RepositoryGrant {
  return {
    id: 'repo-alpha',
    installationId: 50_001,
    accountLogin: 'Acme',
    fullName: 'Acme/Alpha',
    enabled: true,
    ...overrides,
  };
}

function allowedRepositories(decision: SandboxEgressDecision): string[] {
  assert.equal(decision.allowed, true);
  return decision.repositories;
}

test('sandbox GitHub egress identifies and enforces exact repository grants', () => {
  const grants = [repositoryGrant()];

  assert.deepEqual(
    allowedRepositories(
      decideSandboxEgress({
        url: 'https://api.github.com/repos/Acme/Alpha/contents/src/index.ts',
        method: 'GET',
        grants,
        allowedHosts: [],
      }),
    ),
    ['Acme/Alpha'],
  );
  assert.deepEqual(
    allowedRepositories(
      decideSandboxEgress({
        url: 'https://github.com/Acme/Alpha.git/info/refs?service=git-upload-pack',
        method: 'GET',
        grants,
        allowedHosts: [],
      }),
    ),
    ['Acme/Alpha'],
  );
  assert.equal(
    decideSandboxEgress({
      url: 'https://api.github.com/repos/Acme/Private/contents/README.md',
      method: 'GET',
      grants,
      allowedHosts: [],
    }).allowed,
    false,
  );
});

test('sandbox GitHub egress accepts account-wide grants without widening other accounts', () => {
  const grants = [
    repositoryGrant({
      id: 'all-acme',
      fullName: '',
      allRepos: true,
    }),
  ];

  assert.deepEqual(
    allowedRepositories(
      decideSandboxEgress({
        url: 'https://api.github.com/repos/acme/Beta/pulls',
        method: 'POST',
        grants,
        allowedHosts: [],
      }),
    ),
    ['acme/Beta'],
  );
  assert.equal(
    decideSandboxEgress({
      url: 'https://api.github.com/repos/Other/Beta/pulls',
      method: 'POST',
      grants,
      allowedHosts: [],
    }).allowed,
    false,
  );
});

test('sandbox GitHub egress denies protected Actions endpoints but keeps reruns', () => {
  const grants = [repositoryGrant()];
  const base = 'https://api.github.com/repos/Acme/Alpha';
  for (const url of [
    `${base}/dispatches`,
    `${base}/%64ispatches`,
    `${base}/actions/workflows/ci.yml/dispatches`,
    `${base}/actions/workflows/ci.yml/enable`,
    `${base}/actions/workflows/ci.yml/disable`,
    `${base}/actions/runs/7/approve`,
    `${base}/actions/runs/7/pending_deployments`,
    `${base}/actions/runs/7/pending_deployments/`,
    `${base}/actions/runs/7/deployment_protection_rule`,
  ]) {
    assert.equal(
      decideSandboxEgress({ url, method: 'POST', grants, allowedHosts: [] }).allowed,
      false,
      url,
    );
  }

  for (const url of [
    `${base}/actions/runs/7/rerun`,
    `${base}/actions/runs/7/rerun-failed-jobs`,
    `${base}/actions/runs/7/cancel`,
  ]) {
    assert.equal(
      decideSandboxEgress({ url, method: 'POST', grants, allowedHosts: [] }).allowed,
      true,
      url,
    );
  }
});

test('sandbox GitHub compare egress confines cross-fork owners to the grant scope', () => {
  const grants = [repositoryGrant()];
  const base = 'https://api.github.com/repos/Acme/Alpha/compare';

  for (const range of [
    'main...dev',
    'main...feature%2Fhardening',
    'main...acme:feature',
    'main...Acme%2FBeta%3Afeature%2Fhardening',
    'Acme:main..ACME:feature',
  ]) {
    assert.deepEqual(
      allowedRepositories(
        decideSandboxEgress({
          url: `${base}/${range}`,
          method: 'GET',
          grants,
          allowedHosts: [],
        }),
      ),
      ['Acme/Alpha'],
      range,
    );
  }

  for (const range of [
    'main...Other:secret',
    'main...OtherOwner:branch',
    'main...OtherOwner%3Abranch',
    'base...Other%2FRepo%3Aref',
    'main%2E%2E%2EOtherOwner%3Abranch',
    'Acme:main...OtherOwner:branch',
    'main....dev',
    'main...OtherOwner%ZZbranch',
  ]) {
    assert.equal(
      decideSandboxEgress({
        url: `${base}/${range}`,
        method: 'GET',
        grants,
        allowedHosts: [],
      }).allowed,
      false,
      range,
    );
  }

  const accountWide = [
    repositoryGrant({
      id: 'all-acme',
      fullName: '',
      allRepos: true,
    }),
  ];
  assert.equal(
    decideSandboxEgress({
      url: 'https://api.github.com/repos/acme/Beta/compare/main...AcMe:feature',
      method: 'GET',
      grants: accountWide,
      allowedHosts: [],
    }).allowed,
    true,
  );
  assert.equal(
    decideSandboxEgress({
      url: 'https://api.github.com/repos/acme/Beta/compare/main...Other:feature',
      method: 'GET',
      grants: accountWide,
      allowedHosts: [],
    }).allowed,
    false,
  );
});

test('sandbox code search requires one q parameter and only granted repo qualifiers', () => {
  const grants = [repositoryGrant()];
  const granted = 'https://api.github.com/search/code?q=secret+repo%3AAcme%2FAlpha';

  assert.deepEqual(
    allowedRepositories(
      decideSandboxEgress({
        url: granted,
        method: 'GET',
        grants,
        allowedHosts: [],
      }),
    ),
    ['Acme/Alpha'],
  );
  assert.equal(
    decideSandboxEgress({
      url: `${granted}&q=secret+repo%3AAcme%2FPrivate`,
      method: 'GET',
      grants,
      allowedHosts: [],
    }).allowed,
    false,
  );
  assert.equal(
    decideSandboxEgress({
      url: 'https://api.github.com/search/code?q=secret',
      method: 'GET',
      grants,
      allowedHosts: [],
    }).allowed,
    false,
  );
  assert.equal(
    decideSandboxEgress({
      url: 'https://api.github.com/search/code?q=secret+repo%3AAcme%2FPrivate',
      method: 'GET',
      grants,
      allowedHosts: [],
    }).allowed,
    false,
  );
});

test('sandbox code search rejects GitHub query grammar that can widen repository scope', () => {
  const grants = [repositoryGrant()];
  const deniedQueries = [
    'needle repo:Acme/Alpha OR needle org:Other',
    '(repo:Other/Private OR repo:Acme/Alpha)',
    'needle repo:Acme/Alpha AND path:src',
    'needle repo:Acme/Alpha NOT language:markdown',
    'needle repo:Acme/Alpha user:Other',
    'needle repo:Acme/Alpha in:path',
    '(needle repo:Acme/Alpha)',
  ];

  for (const query of deniedQueries) {
    const decision = decideSandboxEgress({
      url: `https://api.github.com/search/code?q=${encodeURIComponent(query)}`,
      method: 'GET',
      grants,
      allowedHosts: [],
    });
    assert.equal(decision.allowed, false, query);
  }

  assert.deepEqual(
    allowedRepositories(
      decideSandboxEgress({
        url: `https://api.github.com/search/code?q=${encodeURIComponent(
          'needle exact phrase repo:Acme/Alpha',
        )}`,
        method: 'GET',
        grants,
        allowedHosts: [],
      }),
    ),
    ['Acme/Alpha'],
  );
});

test('sandbox token scope stays within one installation and only names explicit repositories', () => {
  const grants = [
    repositoryGrant(),
    repositoryGrant({
      id: 'repo-beta',
      fullName: 'Acme/Beta',
    }),
    repositoryGrant({
      id: 'all-other',
      installationId: 60_001,
      accountLogin: 'Other',
      fullName: '',
      allRepos: true,
    }),
  ];

  assert.deepEqual(resolveRepositoryInstallationScope(grants, ['Acme/Beta', 'Acme/Alpha']), {
    id: 50_001,
    repositories: ['Alpha', 'Beta'],
  });
  assert.deepEqual(resolveRepositoryInstallationScope(grants, ['Other/Private']), {
    id: 60_001,
  });
  assert.equal(
    resolveRepositoryInstallationScope(grants, ['Acme/Alpha', 'Other/Private']),
    undefined,
  );
});

test('many allRepos paths share exactly one installation-wide token mint', async () => {
  const privateKeyPem = String(
    generateKeyPairSync('rsa', { modulusLength: 2_048 }).privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    }),
  );
  const connection: GithubConnection = {
    mode: 'app',
    appId: 'all-repos-collapse-app',
    privateKeyPem,
  };
  const grants = [
    repositoryGrant({
      id: 'all-acme',
      installationId: 80_001,
      fullName: '',
      allRepos: true,
    }),
    repositoryGrant({
      id: 'explicit-alpha',
      installationId: 80_001,
      fullName: 'Acme/Alpha',
    }),
  ];
  let mints = 0;
  const fetchImpl: typeof fetch = async (_input, init) => {
    mints += 1;
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    assert.equal(body.repositories, undefined);
    return Response.json({
      token: 'installation-wide-token',
      expires_at: new Date(Date.now() + 60 * 60 * 1_000).toISOString(),
    });
  };

  const tokens = await Promise.all(
    Array.from({ length: 32 }, async (_, index) => {
      const repositoryName = index === 0 ? 'Alpha' : `Probe${index}`;
      const decision = decideSandboxEgress({
        url: `https://api.github.com/repos/Acme/${repositoryName}/contents/README.md`,
        method: 'GET',
        grants,
        allowedHosts: [],
      });
      const scope = resolveRepositoryInstallationScope(
        grants,
        allowedRepositories(decision),
      );
      assert.ok(scope);
      assert.deepEqual(scope, { id: 80_001 });
      return getCachedInstallationToken(
        connection,
        scope.id,
        { permissions: REPOSITORY_PERMISSIONS },
        fetchImpl,
      );
    }),
  );

  assert.equal(mints, 1);
  assert.deepEqual(new Set(tokens.map(({ token }) => token)), new Set(['installation-wide-token']));
});

test('sandbox package egress is limited to operator-enabled supported registries', () => {
  const allowedHosts = ['registry.npmjs.org', 'files.pythonhosted.org', 'packages.example.com'];

  for (const url of [
    'https://registry.npmjs.org/typescript',
    'https://files.pythonhosted.org/packages/example.whl',
  ]) {
    const decision = decideSandboxEgress({
      url,
      method: 'GET',
      grants: [],
      allowedHosts,
    });
    assert.equal(decision.allowed, true, url);
    assert.deepEqual(decision.repositories, []);
  }

  for (const url of [
    'https://pypi.org/simple/pytest/',
    'https://packages.example.com/private.tgz',
    'https://example.com/',
  ]) {
    assert.equal(
      decideSandboxEgress({
        url,
        method: 'GET',
        grants: [],
        allowedHosts,
      }).allowed,
      false,
      url,
    );
  }
});

test('sandbox egress rejects unsupported methods, plaintext URLs, and URL credentials', () => {
  const grants = [repositoryGrant()];
  for (const input of [
    {
      url: 'https://api.github.com/repos/Acme/Alpha',
      method: 'DELETE',
    },
    {
      url: 'http://api.github.com/repos/Acme/Alpha',
      method: 'GET',
    },
    {
      url: 'https://token@github.com/Acme/Alpha.git',
      method: 'GET',
    },
    {
      url: 'https://api.github.com:8443/repos/Acme/Alpha',
      method: 'GET',
    },
  ]) {
    assert.equal(
      decideSandboxEgress({ ...input, grants, allowedHosts: [] }).allowed,
      false,
      input.url,
    );
  }
});

test('a practice run\'s egress passes only what surely reads: fetches and API reads, never a push, a write or a registry upload', () => {
  const grants = [repositoryGrant()];
  const decide = (method: string, url: string, headers?: Record<string, string>) => decideSandboxEgress({
    url, method, grants, allowedHosts: ['registry.npmjs.org'], readOnly: true,
    ...(headers ? { headers: new Headers(headers) } : {}),
  });
  const allowed: Array<[string, string]> = [
    ['GET', 'https://api.github.com/repos/Acme/Alpha/contents/src/index.ts'],
    ['GET', 'https://api.github.com/repos/Acme/Alpha/issues?state=open'],
    ['GET', 'https://github.com/Acme/Alpha.git/info/refs?service=git-upload-pack'],
    ['POST', 'https://github.com/Acme/Alpha.git/git-upload-pack'],
    ['GET', 'https://api.github.com/search/code?q=parseOrder+repo:Acme/Alpha'],
    ['GET', 'https://registry.npmjs.org/left-pad'],
    ['HEAD', 'https://registry.npmjs.org/left-pad'],
  ];
  for (const [method, url] of allowed) {
    const decision = decide(method, url);
    assert.equal(decision.allowed, true, `${method} ${url}`);
    if (decision.allowed && decision.kind === 'github') assert.equal(decision.effect, 'read', `${method} ${url} reads`);
  }
  const denied: Array<[string, string, Record<string, string>?]> = [
    ['POST', 'https://github.com/Acme/Alpha.git/git-receive-pack'],
    ['GET', 'https://github.com/Acme/Alpha.git/info/refs?service=git-receive-pack'],
    ['GET', 'https://github.com/Acme/Alpha.git/info/refs?service=git-rec%65ive-pack'],
    ['GET', 'https://github.com/Acme/Alpha/info/refs?service=GIT-RECEIVE-PACK'],
    ['POST', 'https://api.github.com/repos/Acme/Alpha/issues/1/comments'],
    ['PATCH', 'https://api.github.com/repos/Acme/Alpha/issues/1'],
    ['PUT', 'https://api.github.com/repos/Acme/Alpha/contents/README.md'],
    ['POST', 'https://api.github.com/repos/Acme/Alpha/pulls'],
    ['POST', 'https://api.github.com/repos/Acme/Alpha/git/refs'],
    ['GET', 'https://api.github.com/repos/Acme/Alpha/issues/1', { 'X-HTTP-Method-Override': 'PATCH' }],
    ['GET', 'https://api.github.com/repos/Acme/Alpha/issues/1?_method=DELETE'],
    ['POST', 'https://github.com/Acme/Alpha.git/git-upload-pack?_method=PUT'],
    ['POST', 'https://github.com/Acme/Alpha.git/info/lfs/objects/batch'],
    ['POST', 'https://registry.npmjs.org/-/v1/login'],
    ['PUT', 'https://registry.npmjs.org/left-pad'],
  ];
  for (const [method, url, headers] of denied) {
    assert.equal(decide(method, url, headers).allowed, false, `${method} ${url} ${JSON.stringify(headers ?? {})}`);
  }
  assert.deepEqual(decide('POST', 'https://api.github.com/repos/Acme/Alpha/issues'),
    { allowed: false, reason: 'read-only', repositories: ['Acme/Alpha'] });

  // Without readOnly, a Slack turn's container keeps every write it had.
  for (const [method, url] of [
    ['POST', 'https://github.com/Acme/Alpha.git/git-receive-pack'],
    ['POST', 'https://api.github.com/repos/Acme/Alpha/pulls'],
    ['POST', 'https://registry.npmjs.org/-/v1/login'],
  ] as const) {
    const host = new URL(url).hostname;
    assert.equal(decideSandboxEgress({ url, method, grants, allowedHosts: host === 'registry.npmjs.org' ? [host] : [] }).allowed, true, `${method} ${url}`);
  }
  assert.equal(githubRequestEffect(new URL('https://api.github.com/repos/Acme/Alpha'), 'HEAD', undefined), 'read');
  assert.equal(githubRequestEffect(new URL('https://api.github.com/repos/Acme/Alpha'), 'HEAD', new Headers({ 'X-HTTP-Method-Override': 'POST' })), 'write');
});
