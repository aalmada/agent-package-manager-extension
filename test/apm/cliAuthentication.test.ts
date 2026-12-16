import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cliEnvironment as buildCliEnvironment, type CliAuthentication, type CliCredential } from '../../src/auth/cli';
import type { Repository, RepositoryHost } from '../../src/auth/repositories';
import { ApmClient } from '../../src/apm/client';

const repository = (path: string, origin = 'https://github.com', provider: Repository['provider'] = 'github'): Repository =>
  ({ path, origin, provider });

function authentication(entries: readonly CliCredential[] = [], bindings = entries.map(entry => entry.repository),
  hosts: readonly RepositoryHost[] = []) {
  const calls: Repository[][] = [];
  const auth: CliAuthentication = {
    hosts: () => [{ origin: 'https://git.example.test', provider: 'gitlab' }, ...hosts],
    knownRepositories: async () => bindings,
    credentials: async repositories => {
      calls.push([...repositories]);
      return entries.filter(entry => repositories.some(repository => repository.origin === entry.repository.origin &&
        repository.path === entry.repository.path));
    }
  };
  return { auth, calls };
}
const credential = (path: string, token: string): CliCredential =>
  ({ repository: repository(path), token, scheme: 'basic', username: 'token' });

const cliEnvironment: typeof buildCliEnvironment = (auth, args, cwd, home, signal, pass, version = async () => '0.39.2') =>
  buildCliEnvironment(auth, args, cwd, home, signal, pass, version);
const githubEnvironment = (token: string) => ({ APM_STRICT_HOST_CREDENTIALS: '1', GITHUB_APM_PAT: token });

async function fixture(operation: (home: string) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), 'apm-cli-auth-'));
  const cache = process.env.APM_CACHE_DIR;
  const githubHost = process.env.GITHUB_HOST;
  const apmHome = process.env.APM_HOME;
  process.env.APM_CACHE_DIR = join(home, 'cache');
  delete process.env.GITHUB_HOST;
  delete process.env.APM_HOME;
  try {
    await mkdir(join(home, '.apm'));
    await writeFile(join(home, '.apm', 'marketplaces.json'), JSON.stringify({ marketplaces: [
      { name: 'first', owner: 'team', repo: 'repo-a' },
      { name: 'second', owner: 'team', repo: 'repo-b' }
    ] }));
    await operation(home);
  } finally {
    if (cache === undefined) delete process.env.APM_CACHE_DIR; else process.env.APM_CACHE_DIR = cache;
    if (githubHost === undefined) delete process.env.GITHUB_HOST; else process.env.GITHUB_HOST = githubHost;
    if (apmHome === undefined) delete process.env.APM_HOME; else process.env.APM_HOME = apmHome;
    await rm(home, { recursive: true, force: true });
  }
}

test('help, local tasks and scripts never enumerate or inject repository credentials', async () => {
  const { auth, calls } = authentication([credential('team/repo-a', 'opaque-private-value')]);
  for (const args of [['--version'], ['install', '--help'], ['compile', '--watch'], ['deps', 'list'], ['run', 'script'],
    ['find', '.agents/skills/example/SKILL.md', '--path', '--source'], ['view', 'installed-package'],
    ['config', 'set', 'target', 'copilot'], ['marketplace', 'list']]) {
    assert.deepEqual(await cliEnvironment(auth, args, '/missing', '/missing'), {});
  }
  assert.equal(calls.length, 0);
});

test('remote version views use repository credentials and retain resolver safety checks', async () => {
  await fixture(async home => {
    const direct = authentication([credential('team/repo-a', 'version-lookup-token')]);
    for (const args of [
      ['view', 'team/repo-a/plugins/example', 'versions'],
      ['view', '--global', 'team/repo-a', 'versions'],
      ['view', 'team/repo-a', 'versions', '--global'],
      ['view', 'team/repo-a', 'versions', '--registry', 'custom']
    ]) {
      assert.deepEqual(await cliEnvironment(direct.auth, args, home, home), githubEnvironment('version-lookup-token'));
      assert.deepEqual(direct.calls.at(-1), [repository('team/repo-a')]);
    }
    const count = direct.calls.length;
    assert.deepEqual(await cliEnvironment(direct.auth, ['view', 'team/repo-a'], home, home), {});
    assert.deepEqual(await cliEnvironment(direct.auth, ['view', '--global', 'versions'], home, home), {});
    assert.deepEqual(await cliEnvironment(direct.auth, ['view', '--file', 'team/repo-a', 'versions'], home, home), {});
    assert.deepEqual(await cliEnvironment(direct.auth, ['view', 'team/repo-a', 'versions', '--help'], home, home), {});
    assert.equal(direct.calls.length, count);
    await writeFile(join(home, 'apm.yml'), 'dependencies:\n  apm:\n    - team/repo-b\n');
    const mixed = authentication([credential('team/repo-a', 'first-token'), credential('team/repo-b', 'second-token')]);
    assert.deepEqual(await cliEnvironment(mixed.auth, ['view', 'team/repo-a', 'versions'], home, home),
      githubEnvironment('first-token'), 'A read-only version lookup authenticates only its requested repository');
    assert.deepEqual(mixed.calls.at(-1), [repository('team/repo-a')]);
  });
});

test('remote version views ignore unrelated manifest dependencies', async () => {
  await fixture(async home => {
    await writeFile(join(home, 'apm.yml'), 'dependencies:\n  apm:\n    - gitlab.com/group/private\n');
    await writeFile(join(home, 'apm.lock.yaml'), 'not: [valid');
    const direct = authentication([credential('team/repo-a', 'version-lookup-token')]);
    assert.deepEqual(await cliEnvironment(direct.auth, ['view', 'team/repo-a', 'versions'], home, home),
      githubEnvironment('version-lookup-token'));
    assert.deepEqual(direct.calls, [[repository('team/repo-a')]]);
  });
});

test('global resolver context follows APM_HOME', async () => {
  await fixture(async home => {
    const apmHome = join(home, 'custom-apm-home');
    await mkdir(apmHome);
    await writeFile(join(apmHome, 'apm.yml'), 'dependencies:\n  apm:\n    - gitlab.com/group/private\n');
    process.env.APM_HOME = apmHome;
    const auth = authentication([credential('team/repo-a', 'must-not-inject')]);
    const notices: string[] = [];
    assert.deepEqual(await buildCliEnvironment(auth.auth, ['install', 'team/repo-a', '--global'], home, home, undefined,
      undefined, { reportFallback: message => notices.push(message) }), {});
    assert.deepEqual(auth.calls, []);
    assert.ok(notices.some(message => /Using APM CLI authentication/.test(message)));
  });
});

test('hosted JSON marketplace URLs do not resolve as repository credentials', async () => {
  await fixture(async home => {
    const added = authentication([{
      repository: repository('org/project/_git/marketplace.json', 'https://dev.azure.com', 'azure'),
      token: 'must-not-inject', username: 'apm', scheme: 'basic'
    }]);
    assert.deepEqual(await cliEnvironment(added.auth,
      ['marketplace', 'add', 'https://dev.azure.com/org/project/marketplace.json/', '--name', 'catalog'], home, home), {});
    assert.deepEqual(added.calls, []);

    const catalogs = [
      { name: 'azure-json', source: 'https://dev.azure.com/org/project/marketplace.json/',
        repository: repository('org/project/_git/marketplace.json', 'https://dev.azure.com', 'azure'), username: 'apm' },
      { name: 'gitlab-json', source: 'https://gitlab.com/group/project/marketplace.json',
        repository: repository('group/project/marketplace.json', 'https://gitlab.com', 'gitlab'), username: 'oauth2' }
    ];
    for (const catalog of catalogs) {
      await writeFile(join(home, '.apm', 'marketplaces.json'), JSON.stringify({ marketplaces: [
        { name: catalog.name, url: catalog.source }
      ] }));
      const { auth, calls } = authentication([{
        repository: catalog.repository, token: 'must-not-inject', username: catalog.username, scheme: 'basic'
      }]);
      for (const command of ['update', 'check']) {
        assert.deepEqual(await cliEnvironment(auth, ['marketplace', command, catalog.name], home, home), {},
          `${command} must leave hosted JSON credentials to APM`);
      }
      assert.deepEqual(calls, [], `${catalog.name} must not be resolved as a Git repository`);
    }
  });
});

test('private JSON-named repositories retain managed marketplace credentials', async () => {
  await fixture(async home => {
    for (const name of ['catalog.json', 'Marketplace.JSON', 'marketplace.JSON']) {
      const source = `https://github.com/acme/${name}`;
      const catalogRepository = repository(`acme/${name}`);
      const entry = { repository: catalogRepository, token: 'private-catalog-token', username: 'token', scheme: 'basic' as const };
      const added = authentication([entry]);
      assert.deepEqual(await cliEnvironment(added.auth, ['marketplace', 'add', source, '--name', 'private'], home, home),
        githubEnvironment('private-catalog-token'));
      assert.deepEqual(added.calls, [[catalogRepository]]);

      await writeFile(join(home, '.apm', 'marketplaces.json'), JSON.stringify({ marketplaces: [
        { name: 'private', url: source }
      ] }));
      const registered = authentication([entry]);
      for (const command of ['update', 'check']) {
        assert.deepEqual(await cliEnvironment(registered.auth, ['marketplace', command, 'private'], home, home),
          githubEnvironment('private-catalog-token'));
      }
      assert.deepEqual(registered.calls, [[catalogRepository], [catalogRepository]]);
    }
  });
});

test('registered marketplace snapshots follow the resolved APM_HOME', async () => {
  const previous = process.env.APM_HOME;
  process.env.APM_HOME = '/inherited-apm-home-that-must-not-be-used';
  try {
    await fixture(async home => {
      assert.equal(process.env.APM_HOME, undefined, 'Fixtures clear inherited APM_HOME before using temporary state');
      const apmHome = join(home, 'custom-apm-home');
      const cache = join(apmHome, 'cache', 'marketplace');
      await mkdir(cache, { recursive: true });
      await writeFile(join(apmHome, 'marketplaces.json'), JSON.stringify({ marketplaces: [
        { name: 'catalog', url: 'https://github.com/team/repo-a' }
      ] }));
      await writeFile(join(cache, 'catalog.json'), JSON.stringify({ plugins: [
        { name: 'plugin', source: { source: 'gitlab', repo: 'group/private' } }
      ] }));
      process.env.APM_HOME = apmHome;
      const { auth, calls } = authentication([credential('team/repo-a', 'github-token')]);
      const notices: string[] = [];
      assert.deepEqual(await buildCliEnvironment(auth, ['install', 'plugin@catalog'], home, home, undefined,
        undefined, { reportFallback: message => notices.push(message) }), {});
      assert.deepEqual(calls, [], 'The GitLab plugin in the custom-home snapshot routes through APM');
      assert.ok(notices.some(message => /Using APM CLI authentication/.test(message)));
    });
  } finally {
    if (previous === undefined) delete process.env.APM_HOME; else process.env.APM_HOME = previous;
  }
});

test('authentication context preserves symlink traversal in APM_HOME', { skip: process.platform === 'win32' }, async () => {
  await fixture(async home => {
    const cwd = join(home, 'project'), actual = join(home, 'actual', 'registry'), normalized = join(cwd, 'registry');
    await mkdir(join(home, 'actual', 'child'), { recursive: true });
    for (const root of [actual, normalized]) await mkdir(join(root, 'cache', 'marketplace'), { recursive: true });
    await symlink(join(home, 'actual', 'child'), join(cwd, 'link'), 'dir');
    for (const root of [actual, normalized]) {
      await writeFile(join(root, 'marketplaces.json'), JSON.stringify({ marketplaces: [
        { name: 'catalog', url: 'https://github.com/team/repo-a' }
      ] }));
    }
    const gitlabPlugin = JSON.stringify({ plugins: [{ name: 'plugin', source: { source: 'gitlab', repo: 'group/private' } }] });
    const githubPlugin = JSON.stringify({ plugins: [{ name: 'plugin', source: { source: 'github', repo: 'team/repo-a' } }] });
    const projectKey = createHash('sha256').update('github\0https://github.com/team/repo-a\0main\0marketplace.json').digest('hex').slice(0, 16);
    for (const [root, content] of [[actual, gitlabPlugin], [normalized, githubPlugin]]) {
      await writeFile(join(root, 'cache', 'marketplace', 'catalog.json'), content);
      await writeFile(join(root, 'cache', 'marketplace', `project__${projectKey}.json`), content);
    }
    for (const configured of ['link/../registry', '~/project/link/../registry']) {
      process.env.APM_HOME = configured;
      const { auth, calls } = authentication([credential('team/repo-a', 'must-not-inject')]);
      const assertFallback = async (args: string[], root = cwd) => {
        const notices: string[] = [];
        assert.deepEqual(await buildCliEnvironment(auth, args, root, home, undefined, undefined,
          { reportFallback: message => notices.push(message) }), {});
        assert.ok(notices.some(message => /Using APM CLI authentication/.test(message)));
        assert.deepEqual(calls, []);
      };
      for (const name of ['apm.yml', 'apm.lock.yaml']) {
        await writeFile(join(actual, name), 'dependencies:\n  apm:\n    - gitlab.com/group/private\n');
        await writeFile(join(normalized, name), 'dependencies:\n  apm:\n    - team/repo-a\n');
        await assertFallback(['install', 'team/repo-a', '--global']);
        await rm(join(actual, name));
        await rm(join(normalized, name));
      }
      await writeFile(join(actual, 'apm.yml'), 'default_host: gitlab.com\n');
      await writeFile(join(normalized, 'apm.yml'), 'default_host: github.com\n');
      await assertFallback(['view', 'team/repo-a', 'versions', '--global']);
      await rm(join(actual, 'apm.yml'));
      await rm(join(normalized, 'apm.yml'));
      await assertFallback(['install', 'plugin@catalog', '--global']);
      await writeFile(join(cwd, 'apm.yml'), JSON.stringify({
        marketplaces: [{ name: 'catalog', source: 'team/repo-a' }]
      }));
      await assertFallback(['install', 'plugin@catalog']);
      await rm(join(cwd, 'apm.yml'));
    }
    process.env.APM_HOME = actual;
    await writeFile(join(actual, 'apm.yml'), JSON.stringify({
      marketplaces: [{ name: 'project-only', source: 'team/repo-a' }],
      dependencies: { apm: ['team/repo-a'] }
    }));
    await writeFile(join(normalized, 'apm.yml'), 'dependencies:\n  apm:\n    - team/repo-a\n');
    const { auth, calls } = authentication([credential('team/repo-a', 'must-not-inject')]);
    const notices: string[] = [];
    assert.deepEqual(await buildCliEnvironment(auth, ['install', 'plugin@project-only'], `${cwd}/link/../registry`, home,
      undefined, undefined, { reportFallback: message => notices.push(message) }), {});
    assert.deepEqual(calls, []);
    assert.ok(notices.some(message => /Using APM CLI authentication/.test(message)));
  });
});

test('separate marketplace refreshes select different credentials for the same organization', async () => {
  await fixture(async home => {
    const { auth } = authentication([credential('team/repo-a', 'first-opaque-value'), credential('team/repo-b', 'second-opaque-value')]);
    assert.deepEqual(await cliEnvironment(auth, ['marketplace', 'update', 'first'], home, home),
      githubEnvironment('first-opaque-value'));
    assert.deepEqual(await cliEnvironment(auth, ['marketplace', 'update', 'second'], home, home),
      githubEnvironment('second-opaque-value'));
    await assert.rejects(cliEnvironment(auth, ['marketplace', 'update'], home, home), /cannot safely route/);
  });
});

test('new marketplace registration preflights its concrete repository, not every saved account', async () => {
  await fixture(async home => {
    const { auth, calls } = authentication([credential('team/repo-b', 'second-opaque-value')]);
    assert.deepEqual(await cliEnvironment(auth, ['marketplace', 'add', 'https://github.com/team/repo-b.git', '--name', 'another'], home, home),
      githubEnvironment('second-opaque-value'));
    assert.deepEqual(calls, [[repository('team/repo-b')]]);
  });
});

test('direct GitHub subdirectory installs select the repository credential and preserve safety gates', async () => {
  await fixture(async home => {
    const { auth, calls } = authentication([credential('team/repo-a', 'first-opaque-value')]);
    assert.deepEqual(await cliEnvironment(auth, ['install', 'team/repo-a/plugins/example#main'], home, home),
      githubEnvironment('first-opaque-value'));
    assert.deepEqual(calls[0], [repository('team/repo-a')]);
    const conflicting = authentication([credential('team/repo-a', 'one'), credential('team/repo-b', 'two')]);
    await assert.rejects(cliEnvironment(conflicting.auth, ['install', 'team/repo-a/plugins/example', 'team/repo-b/skills/demo'], home, home),
      error => /Different credentials/.test(String(error)) && /team\/repo-a/.test(String(error)) && /team\/repo-b/.test(String(error)));
    const unrelated = authentication([credential('team/repo-a', 'one')], [repository('team/repo-a'), repository('team/repo-b')]);
    await assert.rejects(cliEnvironment(unrelated.auth, ['install', 'team/repo-a/plugins/example'], home, home),
      /Saved bindings outside this operation: https:\/\/github.com\/team\/repo-b/);
  });
});

test('scoped marketplace operations use raw provider tokens with the CLI-specific environment name', async () => {
  await fixture(async home => {
    const cases: { repository: Repository; scheme: CliCredential['scheme']; variable: string }[] = [
      { repository: repository('team/repo-a'), scheme: 'bearer', variable: 'GITHUB_APM_PAT' },
      { repository: repository('team/repo-a', 'https://gitlab.com', 'gitlab'), scheme: 'basic', variable: 'GITLAB_APM_PAT' },
      { repository: repository('org/project/_git/repo', 'https://dev.azure.com', 'azure'), scheme: 'basic', variable: 'ADO_APM_PAT' }
    ];
    for (const entry of cases) {
      const { auth } = authentication([{ repository: entry.repository, token: 'opaque-provider-token', username: 'token', scheme: entry.scheme }]);
      const expected = entry.variable === 'GITHUB_APM_PAT' ? githubEnvironment('opaque-provider-token') : { [entry.variable]: 'opaque-provider-token' };
      assert.deepEqual(await cliEnvironment(auth, ['marketplace', 'add', `${entry.repository.origin}/${entry.repository.path}`], home, home), expected);
    }
  });
});

test('non-GitHub resolver operations use APM authentication without reading managed tokens', async () => {
  await fixture(async home => {
    const sources = ['gitlab.com/group/subgroup/repo', 'dev.azure.com/org/project/repo',
      'dev.azure.com/org/project/_git/repo/skills/example', 'https://git.example.test/group/repo',
      'https://bitbucket.org/team/repo.git', 'git@gitea.example.test:team/repo.git',
      'deploy@git.example.test:team/repo.git',
      'ssh://deploy@git.example.test/team/repo.git'];
    for (const source of sources) {
      const { auth, calls } = authentication();
      auth.credentials = async () => { throw new Error('Must not read managed tokens'); };
      const notices: string[] = [];
      for (const command of ['install', 'update', 'outdated']) {
        assert.deepEqual(await buildCliEnvironment(auth, [command, source], home, home, undefined, undefined,
          { reportFallback: message => notices.push(message) }), {});
      }
      assert.equal(calls.length, 0);
      assert.equal(notices.length, 3);
      assert.ok(notices.every(message => /Using APM CLI authentication/.test(message) && /not injected/.test(message)));
    }
    await writeFile(join(home, 'apm.yml'), 'dependencies:\n  apm:\n    - team/repo-a\n    - gitlab.com/group/repo\n');
    const mixed = authentication([credential('team/repo-a', 'managed-github-token')]);
    assert.deepEqual(await cliEnvironment(mixed.auth, ['install'], home, home), {});
    assert.equal(mixed.calls.length, 0, 'Mixed-provider operations must not inject a GitHub token either');
  });
});

test('HTTP and non-git SCP sources in mixed operations bypass managed credentials', async () => {
  await fixture(async home => {
    for (const source of ['http://github.com/team/repo-b.git', 'HTTP://git.example.test/team/repo.git',
      'deploy@git.example.test:team/repo.git']) {
      const { auth, calls } = authentication([credential('team/repo-a', 'managed-github-token')],
        [repository('team/repo-a'), repository('team/unrelated')]);
      const notices: string[] = [];
      await writeFile(join(home, 'apm.yml'), `dependencies:\n  apm:\n    - team/repo-a\n    - ${source}\n`);
      for (const args of [['install'], ['update']]) {
        assert.deepEqual(await buildCliEnvironment(auth, args, home, home, undefined, undefined,
          { reportFallback: message => notices.push(message) }), {});
      }
      await writeFile(join(home, 'apm.yml'), 'dependencies:\n  apm:\n    - team/repo-a\n');
      assert.deepEqual(await buildCliEnvironment(auth, ['install', source], home, home, undefined, undefined,
        { reportFallback: message => notices.push(message) }), {});
      assert.deepEqual(calls, []);
      assert.equal(notices.length, 3);
      assert.ok(notices.every(message => /Using APM CLI authentication/.test(message)));
    }
  });
});

test('git transport in a mixed-provider manifest bypasses managed credentials', async () => {
  await fixture(async home => {
    const { auth, calls } = authentication([
      credential('team/repo-a', 'first-token'),
      credential('team/repo-b', 'second-token')
    ]);
    const notices: string[] = [];
    for (const source of ['git://gitlab.com/group/repo.git', 'GIT://github.com/team/repo.git']) {
      await writeFile(join(home, 'apm.yml'),
        `dependencies:\n  apm:\n    - team/repo-a\n    - team/repo-b\n    - ${source}\n`);
      for (const command of ['install', 'update']) {
        assert.deepEqual(await buildCliEnvironment(auth, [command], home, home, undefined, undefined,
          { reportFallback: message => notices.push(message) }), {});
      }
    }
    assert.deepEqual(calls, []);
    assert.equal(notices.length, 4);
    assert.ok(notices.every(message => /Using APM CLI authentication/.test(message)));
  });
});

test('port-qualified remote sources in mixed operations bypass managed credentials', async () => {
  await fixture(async home => {
    for (const source of ['git.example.test:8443/team/repo', 'github.com:8443/team/repo',
      'git.example.test.:8443/team/repo', 'ssh://git@github.com:443/team/repo']) {
      const { auth, calls } = authentication([credential('team/repo-a', 'managed-github-token')],
        [repository('team/repo-a'), repository('team/unrelated')]);
      const notices: string[] = [];
      await writeFile(join(home, 'apm.yml'), `dependencies:\n  apm:\n    - team/repo-a\n    - ${source}\n`);
      assert.deepEqual(await buildCliEnvironment(auth, ['install'], home, home, undefined, undefined,
        { reportFallback: message => notices.push(message) }), {}, source);
      await writeFile(join(home, 'apm.yml'), 'dependencies:\n  apm:\n    - team/repo-a\n');
      assert.deepEqual(await buildCliEnvironment(auth, ['install', source], home, home, undefined, undefined,
        { reportFallback: message => notices.push(message) }), {}, source);
      await writeFile(join(home, 'apm.lock.yaml'), `dependencies:\n  apm:\n    - ${source}\n`);
      assert.deepEqual(await buildCliEnvironment(auth, ['update'], home, home, undefined, undefined,
        { reportFallback: message => notices.push(message) }), {}, source);
      await rm(join(home, 'apm.lock.yaml'));
      assert.deepEqual(calls, []);
      assert.equal(notices.length, 3);
    }
  });
});

test('non-GitHub installs preserve inherited CLI authentication through process startup', async () => {
  await fixture(async home => {
    const previous = process.env.GITLAB_APM_PAT;
    process.env.GITLAB_APM_PAT = 'synthetic-cli-token';
    try {
      const target = repository('group/repo', 'https://gitlab.com', 'gitlab');
      const { auth, calls } = authentication([{ repository: target, token: 'managed-token-must-not-be-injected', username: 'oauth2', scheme: 'basic' }]);
      const client = new ApmClient({ executable: process.execPath, cwd: home, home,
        environment: (args, cwd, signal) => cliEnvironment(auth, args, cwd, home, signal) });
      const result = await client.execute(['-e', 'console.log(process.env.GITLAB_APM_PAT)', 'install', 'gitlab.com/group/repo']);
      assert.equal(result.exitCode, 0);
      assert.equal(result.stdout.trim(), 'synthetic-cli-token');
      assert.equal(calls.length, 0);
    } finally {
      if (previous === undefined) delete process.env.GITLAB_APM_PAT;
      else process.env.GITLAB_APM_PAT = previous;
    }
  });
});

test('mixed-account resolver operations fail before process startup, without retrying mutations', async () => {
  await fixture(async home => {
    await writeFile(join(home, 'apm.yml'), 'dependencies:\n  apm:\n    - team/repo-a\n    - team/repo-b\n');
    const { auth } = authentication([credential('team/repo-a', 'first-opaque-value'), credential('team/repo-b', 'second-opaque-value')]);
    const client = new ApmClient({ executable: '/must-not-start', cwd: home, home,
      environment: (args, cwd, signal) => cliEnvironment(auth, args, cwd, home, signal) });
    await assert.rejects(client.execute(['install']), /upstream APM repository-credential routing/);
    await assert.rejects(client.execute(['update', '--dry-run']), /cannot safely route/);
  });
});

test('one GitHub account can cover multiple explicitly declared repositories', async () => {
  await fixture(async home => {
    await writeFile(join(home, 'apm.yml'), 'dependencies:\n  apm:\n    - team/repo-a\n    - team/repo-b\n');
    const { auth } = authentication([credential('team/repo-a', 'shared-account'), credential('team/repo-b', 'shared-account')]);
    assert.deepEqual(await cliEnvironment(auth, ['install'], home, home), githubEnvironment('shared-account'));
  });
});

test('managed GitHub credentials require verified strict-host support and override an inherited opt-out', async () => {
  await fixture(async home => {
    const previous = process.env.APM_STRICT_HOST_CREDENTIALS;
    process.env.APM_STRICT_HOST_CREDENTIALS = '0';
    try {
      const { auth } = authentication([credential('team/repo-a', 'account-token')]);
      const args = ['install', 'team/repo-a'];
      assert.deepEqual(await cliEnvironment(auth, args, home, home), githubEnvironment('account-token'));
      await assert.rejects(buildCliEnvironment(auth, args, home, home), /Cannot verify APM supports strict host credentials/);
      for (const version of ['0.28.0', '0.39.1', '0.39.2-rc.1', 'unknown']) {
        const client = new ApmClient({ executable: '/must-not-start', cwd: home, home,
          environment: (command, cwd, signal) => buildCliEnvironment(auth, command, cwd, home, signal, undefined, async () => version) });
        await assert.rejects(client.execute(args), /0\.39\.2 or newer/);
      }
      assert.deepEqual(await cliEnvironment(auth, args, home, home, undefined, undefined, async () => '0.40.0'),
        githubEnvironment('account-token'));
    } finally {
      if (previous === undefined) delete process.env.APM_STRICT_HOST_CREDENTIALS;
      else process.env.APM_STRICT_HOST_CREDENTIALS = previous;
    }
  });
});

test('a managed GitHub credential is not sent when the configured CLI host differs', async () => {
  await fixture(async home => {
    process.env.GITHUB_HOST = 'git.enterprise.test';
    const { auth } = authentication([credential('team/repo-a', 'account-token')]);
    await assert.rejects(cliEnvironment(auth, ['marketplace', 'add', 'https://github.com/team/repo-a'], home, home), /does not match GITHUB_HOST/);
  });
});

test('marketplace shorthand and legacy registrations use their actual GitHub host', async () => {
  await fixture(async home => {
    process.env.GITHUB_HOST = 'git.enterprise.test';
    const enterprise = repository('team/repo-a', 'https://git.enterprise.test');
    const hosts: RepositoryHost[] = [{ origin: enterprise.origin, provider: 'github' }];
    const entry: CliCredential = { repository: enterprise, token: 'enterprise-token', username: 'token', scheme: 'basic' };
    const { auth, calls } = authentication([entry], undefined, hosts);
    assert.deepEqual(await cliEnvironment(auth, ['marketplace', 'add', 'team/repo-a'], home, home), githubEnvironment('enterprise-token'));
    assert.deepEqual(calls.at(-1), [enterprise]);
    await writeFile(join(home, '.apm', 'marketplaces.json'), JSON.stringify({ marketplaces: [
      { name: 'enterprise', url: 'team/repo-a', host: 'git.enterprise.test' }
    ] }));
    assert.deepEqual(await cliEnvironment(auth, ['marketplace', 'update', 'enterprise'], home, home), githubEnvironment('enterprise-token'));
    assert.deepEqual(calls.at(-1), [enterprise]);

    const publicAccount = authentication([credential('team/repo-a', 'public-token')], undefined, hosts);
    assert.deepEqual(await cliEnvironment(publicAccount.auth, ['marketplace', 'add', 'team/repo-a'], home, home), {});
    assert.deepEqual(publicAccount.calls[0], [enterprise]);
  });
});

test('package shorthand honors the manifest default_host without using public GitHub credentials', async () => {
  await fixture(async home => {
    const enterprise = repository('team/repo-a', 'https://git.enterprise.test');
    const hosts: RepositoryHost[] = [{ origin: enterprise.origin, provider: 'github' }];
    await writeFile(join(home, 'apm.yml'), 'default_host: git.enterprise.test\ndependencies:\n  apm:\n    - team/repo-a/plugins/tool\n');
    const publicAccount = authentication([credential('team/repo-a', 'public-token')], undefined, hosts);
    assert.deepEqual(await cliEnvironment(publicAccount.auth, ['install', 'team/repo-a'], home, home), {});
    assert.equal(publicAccount.calls.length, 0, 'Enterprise sources use APM authentication without looking up public GitHub accounts');
    const account = authentication([{ repository: enterprise, token: 'enterprise-token', username: 'token', scheme: 'basic' }], undefined, hosts);
    assert.deepEqual(await cliEnvironment(account.auth, ['install', 'team/repo-a'], home, home), {});
    assert.equal(account.calls.length, 0, 'Enterprise repositories can use APM authentication without managed token injection');
    for (const host of ['https://git.enterprise.test', '" git.enterprise.test "']) {
      await writeFile(join(home, 'apm.yml'), `default_host: ${host}\n`);
      await assert.rejects(cliEnvironment(account.auth, ['install', 'team/repo-a'], home, home), /Invalid default_host/);
    }
  });
});

test('package shorthand resolves GitLab subgroups under a manifest default_host', async () => {
  await fixture(async home => {
    await writeFile(join(home, 'apm.yml'), 'default_host: gitlab.com\ndependencies:\n  apm:\n    - group/subgroup/repo\ndevDependencies:\n  apm:\n    - group/dev/repo\n');
    const { auth, calls } = authentication();
    assert.deepEqual(await cliEnvironment(auth, ['install'], home, home), {});
    assert.equal(calls.length, 0, 'APM owns authentication for the non-GitHub manifest');
  });
});

test('lockfile hosts and marketplace-qualified dependencies contribute authentication context', async () => {
  await fixture(async home => {
    await writeFile(join(home, 'apm.yml'), 'dependencies:\n  apm:\n    - plugin@first\n');
    await mkdir(join(home, '.apm', 'cache', 'marketplace'), { recursive: true });
    await writeFile(join(home, '.apm', 'cache', 'marketplace', 'first.json'), JSON.stringify({
      plugins: [{ name: 'plugin', source: { source: 'github', repo: 'other/plugin' } }]
    }));
    await writeFile(join(home, 'apm.lock.yaml'), JSON.stringify({
      dependencies: [{ host: 'git.example.test', repo_url: 'group/repo' }]
    }));
    const { auth, calls } = authentication();
    assert.deepEqual(await cliEnvironment(auth, ['outdated'], home, home), {});
    assert.equal(calls.length, 0, 'A non-GitHub lockfile entry preserves APM authentication for the whole operation');
  });
});

test('workspace installs use project marketplace credentials before same-named registrations', async () => {
  await fixture(async home => {
    const marketplaces = [
      { name: 'private', source: 'team/private-catalog' },
      { name: 'FIRST', source: 'team/project-catalog' }
    ];
    await writeFile(join(home, 'apm.yml'), JSON.stringify({ marketplaces }));
    const cold = authentication([credential('team/private-catalog', 'project-only-token')]);
    assert.deepEqual(await cliEnvironment(cold.auth, ['install', 'plugin@private'], home, home),
      githubEnvironment('project-only-token'));
    assert.deepEqual(cold.calls[0], [repository('team/private-catalog')]);
    await writeFile(join(home, 'apm.yml'), JSON.stringify({ marketplaces, dependencies: { apm: [{ name: 'plugin', marketplace: 'first' }] } }));
    const shadowed = authentication([credential('team/project-catalog', 'project-token')]);
    assert.deepEqual(await cliEnvironment(shadowed.auth, ['install'], home, home), githubEnvironment('project-token'));
    assert.deepEqual(shadowed.calls[0], [repository('team/project-catalog')]);
  });
});

test('all plugins from one project marketplace contribute their repository credentials', async () => {
  await fixture(async home => {
    await writeFile(join(home, 'apm.yml'), JSON.stringify({
      marketplaces: [{ name: 'private', source: 'team/catalog' }],
      dependencies: { apm: ['first@private', 'second@private'] }
    }));
    const cache = join(home, '.apm', 'cache', 'marketplace');
    await mkdir(cache, { recursive: true });
    const key = createHash('sha256').update('github\0https://github.com/team/catalog\0main\0marketplace.json').digest('hex').slice(0, 16);
    await writeFile(join(cache, `project__${key}.json`), JSON.stringify({ plugins: [
      { name: 'first', source: { source: 'github', repo: 'other/first' } },
      { name: 'second', source: { source: 'github', repo: 'other/second' } }
    ] }));
    const { auth, calls } = authentication();
    assert.deepEqual(await cliEnvironment(auth, ['install'], home, home), {});
    assert.deepEqual(calls[0], [repository('team/catalog'), repository('other/first'), repository('other/second')]);
    const mixed = authentication([credential('other/first', 'first-token'), credential('other/second', 'second-token')]);
    await assert.rejects(cliEnvironment(mixed.auth, ['install'], home, home), /Different credentials.*other\/first.*other\/second/);
  });
});

test('packed URL and inferred marketplace sources participate in mixed-account checks', async () => {
  await fixture(async home => {
    const cache = join(home, '.apm', 'cache', 'marketplace');
    await mkdir(cache, { recursive: true });
    for (const source of [
      { type: 'url', url: 'https://github.com/other/plugin', path: 'plugins/tool' },
      { repo: 'other/plugin', subdir: 'plugins/tool' }
    ]) {
      await writeFile(join(cache, 'first.json'), JSON.stringify({ plugins: [{ name: 'plugin', source }] }));
      const mixed = authentication([credential('team/repo-a', 'catalog-token'), credential('other/plugin', 'plugin-token')], []);
      await assert.rejects(cliEnvironment(mixed.auth, ['install', 'plugin@first'], home, home),
        /Different credentials.*team\/repo-a.*other\/plugin/);
      assert.deepEqual(mixed.calls[0], [repository('team/repo-a'), repository('other/plugin')]);
    }
  });
});

test('cached marketplace plugin SSH ports use APM authentication', async () => {
  await fixture(async home => {
    const cache = join(home, '.apm', 'cache', 'marketplace');
    await mkdir(cache, { recursive: true });
    for (const source of [
      { type: 'url', url: 'ssh://git@github.com:443/team/repo-b' },
      { source: 'github', repo: 'ssh://git@github.com:443/team/repo-b', url: 'https://github.com/team/ignored' }
    ]) {
      await writeFile(join(cache, 'first.json'), JSON.stringify({ plugins: [{ name: 'plugin', source }] }));
      const { auth, calls } = authentication([credential('team/repo-a', 'managed-token')]);
      const notices: string[] = [];
      for (const args of [['install', 'plugin@first'], ['view', 'plugin@first', 'versions']]) {
        assert.deepEqual(await buildCliEnvironment(auth, args, home, home, undefined, undefined,
          { reportFallback: message => notices.push(message) }), {});
      }
      assert.deepEqual(calls, []);
      assert.equal(notices.length, 2);
    }
    await writeFile(join(cache, 'first.json'), JSON.stringify({ plugins: [{
      name: 'plugin', source: { source: 'github', repo: 'ssh://git@github.com/team/repo-b',
        url: 'ssh://git@github.com:443/team/ignored' }
    }] }));
    const managed = authentication([credential('team/repo-a', 'managed-token')], []);
    assert.deepEqual(await cliEnvironment(managed.auth, ['install', 'plugin@first'], home, home),
      githubEnvironment('managed-token'));
    assert.deepEqual(managed.calls[0], [repository('team/repo-a'), repository('team/repo-b')]);
  });
});

test('an unverified remote marketplace source never receives a managed resolver credential', async () => {
  await fixture(async home => {
    const cache = join(home, '.apm', 'cache', 'marketplace');
    await mkdir(cache, { recursive: true });
    await writeFile(join(cache, 'first.json'), JSON.stringify({
      plugins: [{ name: 'plugin', source: { type: 'url', url: 'https://unapproved.example/org/plugin' } }]
    }));
    const managed = authentication([credential('team/repo-a', 'catalog-token')], []);
    assert.deepEqual(await cliEnvironment(managed.auth, ['install', 'plugin@first'], home, home), {});
    assert.equal(managed.calls.length, 0, 'APM must handle the source without receiving a managed catalog credential');
    const unmanaged = authentication();
    assert.deepEqual(await cliEnvironment(unmanaged.auth, ['install', 'plugin@first'], home, home), {});
  });
});

test('global installs ignore project declarations when collecting marketplace credentials', async () => {
  await fixture(async home => {
    await writeFile(join(home, 'apm.yml'), 'marketplaces: [\n');
    const { auth, calls } = authentication([credential('team/repo-a', 'user-token')]);
    for (const flag of ['--global', '-g']) {
      assert.deepEqual(await cliEnvironment(auth, ['install', 'plugin@first', flag], home, home),
        githubEnvironment('user-token'));
      assert.deepEqual(calls.at(-1), [repository('team/repo-a')]);
    }
  });
});

test('local lockfile identities never contribute CLI repository credentials', async () => {
  await fixture(async home => {
    await writeFile(join(home, 'apm.yml'), 'dependencies:\n  apm:\n    - team/repo-a/plugins/example\n');
    await writeFile(join(home, 'apm.lock.yaml'), JSON.stringify({ dependencies: [
      { source: 'local', repo_url: '_local/example', local_path: '/old/example' },
      { source: 'local', host: 'github.com', repo_url: 'team/local-copy', local_path: '/old/copy' },
      { host: 'github.com', repo_url: '_local/legacy' },
      { host: 'github.com', repo_url: 'team/repo-a', is_virtual: true, virtual_path: 'plugins/example' }
    ] }));
    const { auth, calls } = authentication([credential('team/repo-a', 'opaque-account-token')]);
    assert.deepEqual(await cliEnvironment(auth, ['outdated'], home, home), githubEnvironment('opaque-account-token'));
    assert.deepEqual(calls, [[repository('team/repo-a')]]);
  });
});

test('public and unmanaged repositories preserve CLI authentication fallback', async () => {
  await fixture(async home => {
    const { auth } = authentication();
    assert.deepEqual(await cliEnvironment(auth, ['install', 'team/public'], home, home), {});
  });
});

test('cancellation and malformed context stop credential lookup and process launch', async () => {
  await fixture(async home => {
    const { auth, calls } = authentication();
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(cliEnvironment(auth, ['install'], home, home, controller.signal), /abort/i);
    await writeFile(join(home, 'apm.yml'), '[]');
    await assert.rejects(cliEnvironment(auth, ['install'], home, home), /expected an object/);
    assert.equal(calls.length, 0);
  });
});

test('legacy marketplace registrations on approved hosts resolve the same repository as the client', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-cli-auth-host-'));
  try {
    await mkdir(join(home, '.apm'));
    await writeFile(join(home, '.apm', 'marketplaces.json'), JSON.stringify({ marketplaces: [
      { name: 'hosted', host: 'git.example.test', owner: 'team', repo: 'catalog' }
    ] }));
    const { auth, calls } = authentication([]);
    await cliEnvironment(auth, ['marketplace', 'update', 'hosted'], home, home);
    assert.deepEqual(calls.at(-1), [repository('team/catalog', 'https://git.example.test', 'gitlab')]);
    const [registered] = await new ApmClient({ executable: process.execPath, cwd: home, home }).getMarketplaces();
    assert.equal(registered.source, 'git.example.test/team/catalog');
    assert.equal(registered.ref, 'main');
  } finally { await rm(home, { recursive: true, force: true }); }
});
