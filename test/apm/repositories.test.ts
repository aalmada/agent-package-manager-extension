import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultGithubOrigin, repositoryForRequest, repositoryFromPackageSource, repositoryFromSource, repositoryKey, repositoryProbeUrl, sourceOrigin } from '../../src/auth/repositories';

test('repository sources normalize transport and preserve provider-specific paths', () => {
  for (const source of ['owner/repo', 'github.com/owner/repo', 'https://github.com/owner/repo.git#main', 'git@github.com:owner/repo.git', 'ssh://git@github.com/owner/repo']) {
    assert.deepEqual(repositoryFromSource(source), { provider: 'github', origin: 'https://github.com', path: 'owner/repo' });
  }
  assert.equal(repositoryFromSource('https://gitlab.com/group/subgroup/repo')?.path, 'group/subgroup/repo');
  const azure = repositoryFromSource('https://dev.azure.com/org/project/_git/repo')!;
  assert.deepEqual(repositoryFromSource('dev.azure.com/org/project/repo'), azure);
  assert.deepEqual(repositoryFromSource('https://dev.azure.com/org/project/repo'), azure);
  assert.equal(repositoryProbeUrl(azure), 'https://dev.azure.com/org/project/_apis/git/repositories/repo?api-version=7.1');
  assert.deepEqual(repositoryFromSource('git@ssh.dev.azure.com:v3/org/project/repo.git'), azure);
  assert.deepEqual(repositoryFromSource('ssh://git@ssh.dev.azure.com/v3/org/project/repo'), azure);
  const hosts = [{ origin: 'https://org.visualstudio.com', provider: 'azure' as const }];
  const legacy = repositoryFromSource('https://org.visualstudio.com/project/_git/repo', hosts)!;
  assert.equal(repositoryProbeUrl(legacy), 'https://org.visualstudio.com/project/_apis/git/repositories/repo?api-version=7.1');
  const spaces = repositoryFromSource('https://dev.azure.com/org/my%20project/_git/my%20repo')!;
  assert.equal(spaces.path, 'org/my project/_git/my repo');
  assert.equal(repositoryProbeUrl(spaces), 'https://dev.azure.com/org/my%20project/_apis/git/repositories/my%20repo?api-version=7.1');
});

test('Azure package subdirectories use the parent repository without accepting unsafe paths', () => {
  const expected = { provider: 'azure', origin: 'https://dev.azure.com', path: 'org/project/_git/repo' };
  for (const source of ['dev.azure.com/org/project/_git/repo/skills/security#v2',
    'https://dev.azure.com/org/project/_git/repo.git/skills/security']) {
    assert.deepEqual(repositoryFromPackageSource(source), expected);
  }
  for (const suffix of ['../other', '%2e%2e/other', 'a%2fb', 'a//b']) {
    assert.equal(repositoryFromPackageSource(`https://dev.azure.com/org/project/_git/repo/${suffix}`), undefined);
  }
  assert.equal(repositoryFromSource('https://dev.azure.com/org/_git/repo'), undefined);
});

test('repository parsing rejects credentials, traversal and unapproved origins', () => {
  for (const source of ['https://user:token@github.com/a/b', 'https://user@github.com/a/b',
    'https://github.com/a/../b', 'https://github.com/a/%2e%2e/b', 'https://github.com/a/b?token=secret',
    'http://github.com/a/b', 'https://github.com.evil.test/a/b', 'https://github.com:444/a/b',
    'https://gitlab.com/a/./b', 'https://enterprise.test/a/b', 'ssh://token@github.com/a/b']) {
    assert.equal(repositoryFromSource(source), undefined, source);
  }
  assert.equal(repositoryFromSource('https://enterprise.test/a/b', [{ origin: 'https://enterprise.test', provider: 'github' }])?.origin, 'https://enterprise.test');
});

test('source origins retain ports on host-qualified shorthand', () => {
  assert.equal(sourceOrigin('git.example.test:8443/team/repo#main'), 'https://git.example.test:8443');
  assert.equal(sourceOrigin('git.example.test/team/repo'), 'https://git.example.test');
  assert.equal(sourceOrigin('git.example.test.:8443/team/repo'), 'https://git.example.test.:8443');
  assert.equal(sourceOrigin('owner/repo'), undefined);
});

test('GitHub credential identities ignore path casing without merging origins or other providers', () => {
  for (const origin of ['https://github.com', 'https://enterprise.test']) {
    const repository = { provider: 'github' as const, origin, path: 'Team/Private' };
    assert.equal(repositoryKey(repository), repositoryKey({ ...repository, path: 'team/private' }));
    assert.notEqual(repositoryKey(repository), repositoryKey({ ...repository, path: 'team/other' }));
    assert.notEqual(repositoryKey(repository), repositoryKey({ ...repository, origin: `${origin}:8443` }));
    assert.notEqual(repositoryKey(repository), repositoryKey({ ...repository, origin: 'https://other.test' }));
    assert.notEqual(repositoryKey(repository), repositoryKey({ ...repository, provider: 'gitlab' }));
  }
  for (const provider of ['gitlab', 'azure'] as const) {
    const repository = { provider, origin: 'https://example.test', path: 'Team/Private' };
    assert.notEqual(repositoryKey(repository), repositoryKey({ ...repository, path: 'team/private' }));
  }
});

test('direct GitHub package paths resolve to their validated repository root', () => {
  const expected = { provider: 'github', origin: 'https://github.com', path: 'owner/repo' };
  for (const source of ['owner/repo/plugins/one#release', 'github.com/owner/repo/plugins/one',
    'https://github.com/owner/repo.git/plugins/one#v1', 'git@github.com:owner/repo/plugins/one',
    'ssh://git@github.com/owner/repo/plugins/one']) {
    assert.deepEqual(repositoryFromPackageSource(source), expected, source);
  }
  for (const source of ['https://user@github.com/owner/repo/plugin', 'owner/repo/../other',
    'owner/repo/%2e%2e/other', 'owner/repo/a%2fb', 'owner/repo/a//b',
    'https://github.com.evil.test/owner/repo/plugin', 'unapproved.example/owner/repo/plugin', 'owner/repo/plugin?token=secret']) {
    assert.equal(repositoryFromPackageSource(source), undefined, source);
  }
  assert.deepEqual(repositoryFromPackageSource('enterprise.example/owner/repo/plugin', [{ origin: 'https://enterprise.example', provider: 'github' }]),
    { provider: 'github', origin: 'https://enterprise.example', path: 'owner/repo' });
  assert.equal(repositoryFromPackageSource('https://gitlab.com/group/subgroup/repo')?.path, 'group/subgroup/repo');
});

test('metadata request routes identify exactly one contained repository', () => {
  assert.equal(repositoryForRequest(new URL('https://api.github.com/repos/org/a/contents/apm.yml'))?.path, 'org/a');
  assert.equal(repositoryForRequest(new URL('https://api.github.com/repos/org/ab/git/trees/HEAD'))?.path, 'org/ab');
  assert.equal(repositoryForRequest(new URL('https://raw.githubusercontent.com/org/a/main/apm.yml'))?.path, 'org/a');
  assert.equal(repositoryForRequest(new URL('https://gitlab.com/api/v4/projects/group%2Fsub%2Frepo/repository/files/apm.yml/raw'))?.path, 'group/sub/repo');
  assert.equal(repositoryForRequest(new URL('https://dev.azure.com/org/project/_apis/git/repositories/repo/items?path=/apm.yml'))?.path, 'org/project/_git/repo');
  for (const url of ['https://api.github.com/user', 'https://api.github.com/repos/org/a/issues',
    'https://evil.test/repos/org/a', 'https://user@api.github.com/repos/org/a',
    'https://api.github.com/repos/org/a%2Fb', 'http://api.github.com/repos/org/a']) {
    assert.equal(repositoryForRequest(new URL(url)), undefined, url);
  }
});

test('enterprise cloud API requests map only to the explicitly approved repository host', () => {
  const hosts = [{ origin: 'https://company.ghe.com', provider: 'github' as const }];
  const repository = repositoryFromSource('https://company.ghe.com/org/private', hosts)!;
  assert.equal(repositoryProbeUrl(repository), 'https://api.company.ghe.com/repos/org/private');
  for (const suffix of ['', '/contents/README.md', '/git/trees/HEAD', '/readme']) {
    const url = new URL(`https://api.company.ghe.com/repos/org/private${suffix}`);
    assert.deepEqual(repositoryForRequest(url, hosts), repository);
    assert.equal(repositoryForRequest(url), undefined);
  }
  for (const url of ['https://company.ghe.com/api/v3/repos/org/private', 'https://api.other.ghe.com/repos/org/private',
    'https://api.company.ghe.com.evil.test/repos/org/private', 'https://api.company.ghe.com:444/repos/org/private',
    'https://api.company.ghe.com/repos/org/private/issues', 'https://user@api.company.ghe.com/repos/org/private']) {
    assert.equal(repositoryForRequest(new URL(url), hosts), undefined, url);
  }
});

test('GITHUB_HOST accepts APM-normalized origins without accepting paths or credentials', () => {
  const previous = process.env.GITHUB_HOST;
  try {
    for (const [value, expected] of [
      ['', 'https://github.com'], ['  HTTPS://Company.GHE.Com./  ', 'https://company.ghe.com'],
      ['http://Company.GHE.Com:8443/', 'https://company.ghe.com:8443'], ['company.ghe.com.', 'https://company.ghe.com']
    ]) {
      process.env.GITHUB_HOST = value;
      assert.equal(defaultGithubOrigin(), expected);
    }
    for (const value of ['https://user:token@company.ghe.com/', 'https://company.ghe.com/path',
      'https://company.ghe.com/?token=x', 'https://company.ghe.com/#ref', 'ssh://company.ghe.com',
      'company.ghe.com:0', 'company.ghe.com:65536', 'company.ghe.com:', 'company..ghe.com']) {
      process.env.GITHUB_HOST = value;
      assert.throws(defaultGithubOrigin, /GITHUB_HOST/);
    }
  } finally {
    if (previous === undefined) delete process.env.GITHUB_HOST; else process.env.GITHUB_HOST = previous;
  }
});
