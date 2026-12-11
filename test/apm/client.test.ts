import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ApmClient } from '../../src/apm/client';
import { record } from '../../src/apm/adapters';
import { applyCatalogVersions, applyUpdateRows, findInstalledPackage, withCatalogInfo, withInstallations } from '../../src/apm/packageState';
import { redact } from '../../src/apm/redact';
import { packageIdentity } from '../../src/apm/actions';
import { sectionPackages } from '../../src/webview/filter';

test('process runner keeps exact arguments, separates streams and preserves exit codes', async () => {
  const client = new ApmClient({ executable: process.execPath, cwd: process.cwd() });
  const result = await client.execute(['-e', 'console.log(JSON.stringify(process.argv.slice(1))); console.error("diagnostic"); process.exitCode=3;', 'one value', ';echo nope']);
  assert.deepEqual(JSON.parse(result.stdout), ['one value', ';echo nope']); assert.match(result.stderr, /diagnostic/); assert.equal(result.exitCode, 3);
});
test('process runner surfaces startup errors, timeouts and cancellation', async () => {
  const client = new ApmClient({ executable: process.execPath, cwd: process.cwd() });
  await assert.rejects(client.execute(['-e', 'setTimeout(()=>{},10000)'], { timeoutMs: 40 }), /timed out/);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(client.execute(['-e', ''], { signal: controller.signal }), /cancelled/);
  await assert.rejects(new ApmClient({ executable: '/missing-apm-executable', cwd: process.cwd() }).execute([]), /Could not start/);
});
test('streamed diagnostics are line-buffered so chunk boundaries cannot bypass redaction', async () => {
  const output: string[] = [];
  const client = new ApmClient({ executable: process.execPath, cwd: process.cwd(), onOutput: text => output.push(redact(text)) });
  await client.execute(['-e', 'process.stdout.write("Authorization: Bear");setTimeout(()=>process.stdout.write("er privatevalue\\n"),10)']);
  assert.ok(!output.join('').includes('privatevalue'));
});
test('process runner answers APM variable prompts through the prompt handler', async () => {
  const output: string[] = [];
  const client = new ApmClient({ executable: process.execPath, cwd: process.cwd(), onOutput: text => output.push(text) });
  const script = 'console.log("Environment variables needed:");process.stdout.write("  CONTEXT7_API_KEY (API key): ");' +
    'process.stdin.once("data",d=>{const value=String(d).trim();process.stdout.write("got="+value.slice(0,4));' +
    'console.error("diagnostic");setTimeout(()=>{console.log(value.slice(4));console.error("echo="+value);process.exit(0)},10)});process.stdin.once("end",()=>process.exit(5));';
  const asked: string[] = [];
  const answered = await client.execute(['-e', script], { onPrompt: async prompt => { asked.push(`${prompt.name}:${prompt.secret}`); return 'example-value'; } });
  assert.deepEqual(asked, ['CONTEXT7_API_KEY:true']);
  assert.match(answered.stdout, /got=\[redacted\]/);
  assert.match(answered.stderr, /echo=\[redacted\]/);
  assert.ok(!output.join('').includes('example-value'));
  assert.ok(!output.join('').includes('exam'));
  const skipped = await client.execute(['-e', script], { onPrompt: async () => undefined });
  assert.equal(skipped.exitCode, 5);
  await assert.rejects(client.execute(['-e', script], { onPrompt: async () => { throw new Error('prompt unavailable'); } }),
    /APM prompt failed: prompt unavailable/);
});
test('process runner handles split multiline and hyphenated MCP prompts without leaking answers', async () => {
  const script = `
    const rl = require('node:readline').createInterface({input: process.stdin});
    process.stdout.write('Registry runtime variables needed:\\n  workspace-');
    setTimeout(() => process.stdout.write('path (Choose a directory\\n'), 10);
    setTimeout(() => process.stdout.write('for the server): '), 20);
    let count = 0;
    rl.on('line', value => {
      process.stdout.write('received=' + value + '\\n');
      if (++count === 1) process.stdout.write('  region.name (Choose a region) [default]: ');
      else process.exit(0);
    });
  `;
  for (const captureOutput of [true, false]) {
    const output: string[] = [], prompts: string[] = [];
    const client = new ApmClient({ executable: process.execPath, cwd: process.cwd(), onOutput: text => output.push(text) });
    const result = await client.execute(['-e', script], {
      captureOutput, timeoutMs: 2000, onPrompt: async prompt => {
        prompts.push(`${prompt.name}:${prompt.description}`);
        return prompts.length === 1 ? 'first-secret' : 'second-secret';
      }
    });
    assert.deepEqual(prompts, ['workspace-path:Choose a directory\nfor the server', 'region.name:Choose a region']);
    assert.equal(result.exitCode, 0);
    for (const value of ['first-secret', 'second-secret']) {
      assert.ok(!result.stdout.includes(value));
      assert.ok(!output.join('').includes(value));
    }
  }
});
test('process runner refuses URL credentials without starting the executable', async () => {
  const client = new ApmClient({ executable: process.execPath, cwd: process.cwd() });
  await assert.rejects(client.execute(['https://example-user@host.test/repo']), /Do not put credentials in URLs/);
  await assert.rejects(client.execute(['https://host.test/repo?api_key=synthetic-value']), /Do not put credentials in URLs/);
});
test('marketplace registry reads both current and legacy shapes without writing', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-registry-test-'));
  try {
    const client = new ApmClient({ executable: process.execPath, cwd: home, home });
    assert.deepEqual(await client.getMarketplaces(), []);
    await mkdir(join(home, '.apm'));
    await writeFile(join(home, '.apm', 'marketplaces.json'), JSON.stringify({ marketplaces: [
      { name: 'legacy', owner: 'org', repo: 'repo', branch: 'stable' },
      { name: 'local', url: '/tmp/local market' },
      { name: 'remote', url: 'https://catalog.example/marketplace.json' }
    ] }));
    const rows = await client.getMarketplaces();
    assert.equal(rows[0].source, 'org/repo'); assert.equal(rows[1].source, '/tmp/local market');
    await writeFile(join(home, '.apm', 'marketplaces.json'), 'invalid');
    await assert.rejects(client.getMarketplaces(), /JSON/);
  } finally { await rm(home, { recursive: true }); }
});

test('command marketplace registry follows the CLI APM_HOME and working directory', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-command-registry-'));
  try {
    const cwd = join(home, 'project');
    for (const [directory, name] of [
      [home, 'home-root'], [join(home, '.apm'), 'default'], [join(home, 'custom'), 'home-custom'], [join(cwd, 'custom'), 'project-custom']
    ]) {
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, 'marketplaces.json'), JSON.stringify({ marketplaces: [{ name, url: `/catalog/${name}` }] }));
    }
    let apmHome = '';
    const client = new ApmClient({ executable: '/must-not-start', cwd, home, environment: async () => ({ APM_HOME: apmHome }) });
    for (const [configured, expected] of [
      ['', 'default'], ['~', 'home-root'], [join(home, 'custom'), 'home-custom'], ['custom', 'project-custom'], ['~/custom', 'home-custom']
    ]) {
      apmHome = configured;
      assert.equal((await client.getCommandMarketplaces(['marketplace', 'validate']))[0].name, expected);
    }
    apmHome = '~another-user/custom';
    await assert.rejects(client.getCommandMarketplaces(['marketplace', 'audit']), /Use an absolute path/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('command marketplace registry preserves symlink traversal in APM_HOME', { skip: process.platform === 'win32' }, async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-command-registry-symlink-'));
  try {
    const cwd = join(home, 'project'), actual = join(home, 'actual');
    await mkdir(join(actual, 'child'), { recursive: true });
    await mkdir(join(actual, 'registry'), { recursive: true });
    await mkdir(join(cwd, 'registry'), { recursive: true });
    await symlink(join(actual, 'child'), join(cwd, 'link'), 'dir');
    for (const [directory, name] of [
      [join(actual, 'registry'), 'symlink-target'], [join(cwd, 'registry'), 'normalized-path']
    ]) {
      await writeFile(join(directory, 'marketplaces.json'), JSON.stringify({ marketplaces: [{ name, url: `/catalog/${name}` }] }));
    }

    let apmHome = '';
    const client = new ApmClient({
      executable: '/must-not-start', cwd, home,
      environment: async () => ({ APM_HOME: apmHome })
    });
    for (apmHome of ['link/../registry', '~/project/link/../registry']) {
      assert.equal((await client.getCommandMarketplaces(['marketplace', 'validate']))[0].name, 'symlink-target');
    }
  } finally { await rm(home, { recursive: true }); }
});

test('catalog snapshots follow the effective APM_HOME for the selected registry', async t => {
  const home = await mkdtemp(join(tmpdir(), 'apm-catalog-registry-home-'));
  try {
    const apmHome = join(home, 'custom-apm-home');
    for (const [root, plugin] of [[join(home, '.apm'), 'default'], [apmHome, 'custom']] as const) {
      await mkdir(join(root, 'cache', 'marketplace'), { recursive: true });
      await writeFile(join(root, 'cache', 'marketplace', 'shared.json'),
        JSON.stringify({ plugins: [{ name: plugin }] }));
    }
    const client = new ApmClient({
      executable: '/must-not-start', cwd: home, home, environment: async () => ({ APM_HOME: apmHome })
    });
    t.mock.method(client, 'execute', async () => ({ stdout: '', stderr: '', exitCode: 0 }));
    const result = await client.getCatalog([{ name: 'shared', source: 'https://github.com/org/catalog' }]);
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.items.map(item => item.name), ['custom']);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('catalog details retain the effective registry and APM_HOME', async t => {
  const home = await mkdtemp(join(tmpdir(), 'apm-catalog-details-registry-home-'));
  try {
    const apmHome = join(home, 'custom-apm-home');
    for (const [root, description] of [[join(home, '.apm'), 'default'], [apmHome, 'custom']] as const) {
      await mkdir(join(root, 'cache', 'marketplace'), { recursive: true });
      await writeFile(join(root, 'marketplaces.json'), JSON.stringify({ marketplaces: [
        { name: 'shared', url: `https://github.com/org/${description}` }
      ] }));
      await writeFile(join(root, 'cache', 'marketplace', 'shared.json'),
        JSON.stringify({ description: `${description}-catalog`, plugins: [{ name: 'sample', description }] }));
    }
    const client = new ApmClient({
      executable: '/must-not-start', cwd: home, home, environment: async () => ({ APM_HOME: apmHome })
    });
    t.mock.method(client, 'execute', async () => ({ stdout: '', stderr: '', exitCode: 0 }));
    const catalog = await client.getCatalog([{ name: 'shared', source: 'https://github.com/org/custom' }]);
    assert.ok(!JSON.stringify(catalog.items[0]).includes(apmHome), 'Effective APM home must not reach the webview');
    const details = await client.getDetails(catalog.items[0], { kind: 'global', label: 'Global', path: home });
    assert.equal((details.plugin as { description: string }).description, 'custom');
    assert.equal((details.marketplace as { description: string }).description, 'custom-catalog');
    const [installed] = withCatalogInfo([{
      ...catalog.items[0], installed: true,
      metadata: { cliIdentity: 'sample' }
    }], catalog.items);
    const installedDetails = await client.getDetails(installed, { kind: 'global', label: 'Global', path: home });
    assert.equal((installedDetails.plugin as { description: string }).description, 'custom');
    assert.equal((installedDetails.marketplace as { description: string }).description, 'custom-catalog');
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('catalog details use the plugin repository fetcher without requiring a globally authenticated CLI view', async t => {
  const home = await mkdtemp(join(tmpdir(), 'apm-private-details-'));
  try {
    await mkdir(join(home, '.apm', 'cache', 'marketplace'), { recursive: true });
    await writeFile(join(home, '.apm', 'marketplaces.json'), JSON.stringify({ marketplaces: [
      { name: 'catalog', owner: 'team', repo: 'catalog', url: 'https://github.com/team/catalog' }
    ] }));
    const plugin = { name: 'private-plugin', source: { source: 'github', repo: 'different/private', path: 'plugins/example', ref: 'release' } };
    await writeFile(join(home, '.apm', 'cache', 'marketplace', 'catalog.json'), JSON.stringify({ plugins: [plugin] }));
    const requests: string[] = [];
    const client = new ApmClient({ executable: '/must-not-start', cwd: home, home, fetcher: async input => {
      const url = new URL(String(input));
      requests.push(url.href);
      assert.match(url.pathname, /^\/repos\/different\/private\//);
      if (url.pathname.includes('/git/trees/')) return new Response(JSON.stringify({
        tree: [{ type: 'blob', path: 'plugins/example/skills/review/SKILL.md' }], truncated: false
      }));
      if (url.pathname.endsWith('/README.md')) return new Response('# Private plugin');
      if (url.pathname.endsWith('/SKILL.md')) return new Response('---\nname: review\ndescription: Private review skill\n---\n');
      return new Response(null, { status: 404 });
    } });
    t.mock.method(client, 'execute', async () => assert.fail('Catalog metadata must not require CLI-wide account selection'));
    const details = await client.getDetails({ id: 'catalog::private-plugin', name: 'private-plugin', marketplace: 'catalog',
      installed: false, version: '1.0', metadata: { plugin } }, { kind: 'workspace', label: 'project', path: home });
    assert.equal(details.readme, '# Private plugin');
    assert.match(JSON.stringify(details.contents), /Private review skill/);
    assert.ok(requests.length >= 6);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('installed package details use the marketplace for their workspace or global scope', async t => {
  const home = await mkdtemp(join(tmpdir(), 'apm-scoped-details-'));
  try {
    const project = join(home, 'project'), projectCatalog = join(home, 'project-catalog'), userCatalog = join(home, 'user-catalog');
    await Promise.all([project, projectCatalog, userCatalog, join(home, '.apm')].map(path => mkdir(path)));
    await writeFile(join(project, 'apm.yml'), `marketplaces:\n  - name: shared\n    source: ${projectCatalog}\n`);
    await writeFile(join(home, '.apm', 'marketplaces.json'), JSON.stringify({ marketplaces: [{ name: 'shared', url: userCatalog }] }));
    await writeFile(join(projectCatalog, 'marketplace.json'), JSON.stringify({ plugins: [{ name: 'sample', description: 'Project metadata', keywords: ['project'] }] }));
    await writeFile(join(userCatalog, 'marketplace.json'), JSON.stringify({ plugins: [{ name: 'sample', description: 'User metadata', keywords: ['user'] }] }));
    const client = new ApmClient({ executable: '/must-not-start', cwd: project, home });
    t.mock.method(client, 'execute', async () => ({ stdout: '', stderr: '', exitCode: 0 }));
    const item = { id: 'shared::sample', name: 'sample', marketplace: 'shared', version: '1', installed: true };
    const workspace = await client.getDetails(item, { kind: 'workspace', label: 'project', path: project });
    assert.equal((workspace.plugin as { description: string }).description, 'Project metadata');
    assert.deepEqual((workspace.plugin as { keywords: string[] }).keywords, ['project']);
    const global = await client.getDetails({ ...item, metadata: { projectMarketplace: {
      name: 'shared', source: projectCatalog, projectDeclared: true
    } } }, { kind: 'global', label: 'Global', path: join(home, '.apm') });
    assert.equal((global.plugin as { description: string }).description, 'User metadata');
    assert.deepEqual((global.plugin as { keywords: string[] }).keywords, ['user']);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('local catalogs read live manifests without APM calls while remote catalogs still update', async t => {
  const home = await mkdtemp(join(tmpdir(), 'apm-local-catalog-test-'));
  try {
    const path = join(home, 'marketplace.json');
    const write = (version: string) => writeFile(path, JSON.stringify({ plugins: [{ name: 'sample', version }] }));
    await write('1.0');
    const client = new ApmClient({ executable: '/must-not-start', cwd: home, home });
    const execute = t.mock.method(client, 'execute', async (args: string[]) => {
      assert.deepEqual(args, ['marketplace', 'update', 'remote']);
      return { stdout: '', stderr: '', exitCode: 0 };
    });
    for (const source of [home, pathToFileURL(path).href]) {
      const result = await client.getCatalog([{ name: 'local', source }]);
      assert.deepEqual(result.errors, []);
      assert.equal(result.items[0].version, '1.0');
    }
    await write('2.0');
    const refreshed = await client.getCatalog([{ name: 'local', source: home }]);
    assert.equal(refreshed.items[0].version, '2.0');
    assert.equal(execute.mock.callCount(), 0);
    await mkdir(join(home, '.apm/cache/marketplace'), { recursive: true });
    await writeFile(join(home, '.apm/cache/marketplace/remote.json'), JSON.stringify({ plugins: [{ name: 'sample' }] }));
    const remote = await client.getCatalog([{ name: 'remote', source: 'https://github.com/team/catalog' }]);
    assert.deepEqual(remote.errors, []);
    assert.equal(remote.items.length, 1);
    assert.equal(execute.mock.callCount(), 1);
  } finally { await rm(home, { recursive: true }); }
});

test('cached-only catalogs never run APM and report missing or malformed snapshots', async t => {
  const home = await mkdtemp(join(tmpdir(), 'apm-cached-catalog-'));
  try {
    const client = new ApmClient({ executable: '/must-not-start', cwd: home, home });
    t.mock.method(client, 'execute', async () => assert.fail('Cache previews must not run APM'));
    const marketplace = { name: 'remote', source: 'https://github.com/org/catalog' };
    const missing = await client.getCatalog([marketplace], { cachedOnly: true });
    assert.equal(missing.items.length, 0);
    assert.match(missing.errors[0], /No cached plugin manifest/);
    const cache = join(home, '.apm/cache/marketplace');
    await mkdir(cache, { recursive: true });
    await writeFile(join(cache, 'remote.json'), JSON.stringify({ plugins: [{ name: 'sample', version: '1.2.3' }] }));
    const cached = await client.getCatalog([marketplace], { cachedOnly: true });
    assert.deepEqual(cached.errors, []);
    assert.equal(cached.items[0].version, '1.2.3');
    await writeFile(join(cache, 'remote.json'), 'invalid json');
    const malformed = await client.getCatalog([marketplace], { cachedOnly: true });
    assert.equal(malformed.items.length, 0);
    assert.equal(malformed.errors.length, 1);
    assert.match(malformed.errors[0], /Invalid marketplace manifest JSON/);
    assert.match(malformed.errors[0], /^remote:/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('malformed marketplace entries never publish partial catalogs', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-atomic-catalog-'));
  try {
    const good = join(home, 'good'), bad = join(home, 'bad');
    await Promise.all([mkdir(good), mkdir(bad)]);
    await writeFile(join(good, 'marketplace.json'), JSON.stringify({ plugins: [{ name: 'good' }] }));
    const client = new ApmClient({ executable: '/must-not-start', cwd: home, home });
    for (const plugins of [
      [{ name: 'first' }, { name: 'FIRST' }, { name: 'later' }],
      [{ name: 'first' }, { name: '' }]
    ]) {
      await writeFile(join(bad, 'marketplace.json'), JSON.stringify({ plugins }));
      const result = await client.getCatalog([{ name: 'good', source: good }, { name: 'bad', source: bad }]);
      assert.deepEqual(result.items.map(item => item.name), ['good']);
      assert.equal(result.errors.length, 1);
      assert.match(result.errors[0], /^bad: (?:Duplicate plugin name|Invalid plugin name)/);
    }
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('uncached project marketplaces are an expected empty catalog, not an error', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-project-catalog-cache-'));
  try {
    const client = new ApmClient({ executable: '/must-not-start', cwd: home, home });
    const result = await client.getCatalog([{
      name: 'project-private', source: 'https://github.com/org/private-marketplace', projectDeclared: true
    }]);
    assert.deepEqual(result, { items: [], errors: [] });
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('direct repository installations match their catalog source without marketplace lock metadata', async t => {
  const home = await mkdtemp(join(tmpdir(), 'apm-source-identity-'));
  try {
    await mkdir(join(home, '.apm/cache/marketplace'), { recursive: true });
    await mkdir(join(home, 'apm_modules'));
    await writeFile(join(home, '.apm/cache/marketplace/catalog.json'), JSON.stringify({ plugins: [
      { name: 'authoring', source: './plugins/authoring', version: '1.2.0' },
      { name: 'same-source', source: { source: 'github', repo: 'team/catalog', path: 'plugins/authoring', ref: 'other' } },
      { name: 'normalized-path', source: { type: 'github', repo: 'team/catalog', subdir: '/plugins//authoring/', path: 'wrong' } },
      { name: 'url-path', source: { type: 'url', url: 'https://github.com/team/catalog', path: 'plugins//authoring', subdir: 'wrong' } },
      { name: 'other-path', source: './plugins/other' },
      { name: 'other-repository', source: { source: 'github', repo: 'other/catalog', path: 'plugins/authoring' } },
      { name: 'other-host', source: { source: 'git', url: 'https://gitlab.com/team/catalog', path: 'plugins/authoring' } }
    ] }));
    const identity = 'team/catalog/plugins/authoring';
    await writeFile(join(home, 'apm.lock.yaml'), JSON.stringify({ dependencies: [{
      name: 'authoring', repo_url: 'team/catalog', host: 'github.com', version: '1.1.0',
      is_virtual: true, virtual_path: 'plugins/authoring', package_type: 'apm_package'
    }] }));
    const client = new ApmClient({ executable: '/must-not-start', cwd: home, home });
    t.mock.method(client, 'execute', async (args: string[]) => {
      if (args.join(' ') === 'marketplace update catalog') return { stdout: '', stderr: '', exitCode: 0 };
      assert.deepEqual(args, ['deps', 'list']);
      return { stdout: `| Package | Version | Source |\n| ${identity} | 1.1.0 | github |`, stderr: '', exitCode: 0 };
    });
    const catalog = await client.getCatalog([{ name: 'catalog', source: 'https://github.com/Team/Catalog.git', ref: 'main' }]);
    assert.deepEqual(catalog.errors, []);
    const installed = await client.getInstalled({ kind: 'workspace', path: home, label: 'project' });
    assert.equal(installed[0].marketplace, '');
    assert.notEqual(installed[0].id, catalog.items[0].id);
    const matched = withInstallations(catalog.items, installed);
    assert.deepEqual(matched.map(item => item.installed), [true, true, true, true, false, false, false]);
    assert.equal(matched[0].installations?.[0], installed[0]);
    assert.equal(findInstalledPackage(catalog.items[0], installed), installed[0]);
    assert.equal(packageIdentity(catalog.items[0], installed[0], false), identity);
    assert.equal(packageIdentity(installed[0], installed[0], true), identity);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('installed transitive packages name the parents that require them', async t => {
  const home = await mkdtemp(join(tmpdir(), 'apm-required-by-'));
  try {
    await mkdir(join(home, 'apm_modules'));
    await writeFile(join(home, 'apm.lock.yaml'), JSON.stringify({ dependencies: [
      { repo_url: 'team/parent', name: 'parent', version: '1.0.0' },
      { repo_url: 'team/child', name: 'child', version: '2.0.0', depth: 2, resolved_by: 'team/parent' },
      { repo_url: 'team/shared', name: 'shared', version: '3.0.0', depth: 2,
        replacement: { source: 'fork/shared', requests: [{ parent: null }, { parent: 'team/parent' }, { parent: 'team/missing' }] } },
      { repo_url: 'team/mono', is_virtual: true, virtual_path: 'a' },
      { repo_url: 'team/mono', is_virtual: true, virtual_path: 'b' },
      { repo_url: 'team/leaf', name: 'leaf', version: '4.0.0', depth: 2, resolved_by: 'team/mono' }
    ] }));
    const client = new ApmClient({ executable: '/must-not-start', cwd: home, home });
    t.mock.method(client, 'execute', async () => ({ stdout: [
      '| Package | Version | Source |',
      ...['parent@1.0.0', 'child@2.0.0', 'shared@3.0.0', 'leaf@4.0.0'].map(entry => {
        const [name, version] = entry.split('@');
        return `| team/${name} | ${version} | github |`;
      })
    ].join('\n'), stderr: '', exitCode: 0 }));
    const installed = await client.getInstalled({ kind: 'workspace', path: home, label: 'project' });
    const byName = new Map(installed.map(item => [item.name, item]));
    const parent = byName.get('parent')!;
    assert.equal(parent.requiredBy, undefined);
    assert.deepEqual(byName.get('child')?.requiredBy, [{ name: 'parent', id: parent.id }]);
    assert.deepEqual(byName.get('shared')?.requiredBy, [{ name: 'parent', id: parent.id }, { name: 'team/missing' }]);
    assert.deepEqual(byName.get('leaf')?.requiredBy, [{ name: 'team/mono' }]);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('missing package stores skip dependency-list calls but newly created stores are read immediately in both scopes', async t => {
  const home = await mkdtemp(join(tmpdir(), 'apm-store-scan-test-'));
  try {
    const client = new ApmClient({ executable: '/must-not-start', cwd: home, home });
    const execute = t.mock.method(client, 'execute', async (args: string[]) => {
      assert.equal(args.join(' '), args.includes('--global') ? 'deps list --global' : 'deps list');
      return { stdout: '| Package | Version | Source |\n| team/sample | 1.0 | github |', stderr: '', exitCode: 0 };
    });
    const scopes = [
      { kind: 'workspace' as const, path: join(home, 'project'), label: 'project' },
      { kind: 'global' as const, path: join(home, '.apm'), label: 'Global' }
    ];
    for (const scope of scopes) {
      await mkdir(scope.path);
      assert.deepEqual(await client.getInstalled(scope), []);
    }
    assert.equal(execute.mock.callCount(), 0);
    for (const scope of scopes) {
      await mkdir(join(scope.path, 'apm_modules'));
      assert.equal((await client.getInstalled(scope))[0].name, 'team/sample');
    }
    assert.equal(execute.mock.callCount(), 2);
  } finally { await rm(home, { recursive: true }); }
});

test('installed list recovers deployed standalone skills and opens their local details without a CLI view', async t => {
  const home = await mkdtemp(join(tmpdir(), 'apm-deployed-skill-test-'));
  try {
    const identity = 'anthropics/skills/skills/skill-creator';
    const path = '.agents/skills/skill-creator/SKILL.md';
    await mkdir(join(home, '.agents/skills/skill-creator'), { recursive: true });
    await writeFile(join(home, path), '---\nname: skill-creator\ndescription: Create and improve skills\n---\nSkill documentation.');
    await writeFile(join(home, 'apm.lock.yaml'), JSON.stringify({
      dependencies: [
        { repo_url: 'anthropics/skills', name: 'skills', host: 'github.com', version: 'unknown', virtual_path: 'skills/skill-creator',
          is_virtual: true, package_type: 'claude_skill', deployed_files: ['.agents/skills/skill-creator', path] },
        { repo_url: 'org/missing', package_type: 'claude_skill', deployed_files: ['.agents/skills/missing/SKILL.md'] },
        { repo_url: 'org/not-deployed', package_type: 'claude_skill' }
      ],
      deployments: [{ kind: 'project-relative', value: path, active_owner: identity }]
    }));
    await writeFile(join(home, 'apm.yml'), 'dependencies:\n  apm:\n  - org/manifest-only\n');
    await mkdir(join(home, 'apm_modules'));
    const client = new ApmClient({ executable: process.execPath, cwd: home, home });
    const execute = t.mock.method(client, 'execute', async (args: string[]) => {
      assert.deepEqual(args, ['deps', 'list']);
      return { stdout: 'apm_modules/ directory exists but contains no valid packages (Project scope)', stderr: '', exitCode: 0 };
    });
    const scope = { kind: 'workspace' as const, path: home, label: 'project' };
    const items = await client.getInstalled(scope);
    assert.equal(items.length, 1);
    assert.equal(items[0].name, 'skill-creator');
    assert.equal(items[0].version, 'Not specified');
    assert.equal(items[0].installed, true);
    assert.equal(items[0].metadata?.cliIdentity, identity);
    assert.equal(items[0].metadata?.lockIdentity, identity);
    assert.equal(items[0].direct, true);
    assert.equal(items[0].updateStatus, 'unchecked');
    const details = await client.getDetails(items[0], scope);
    assert.ok(Array.isArray(details.contents) && details.contents.some(group =>
      record(group) && group.kind === 'skills' && Array.isArray(group.items) &&
      group.items.some(item => record(item) && item.name === 'skill-creator' && item.description === 'Create and improve skills')
    ));
    assert.ok(Array.isArray(details.contentsNotes) && details.contentsNotes.some(note => /deployed skill/.test(String(note))));
    assert.equal(execute.mock.callCount(), 1);
    execute.mock.mockImplementation(async (args: string[]) => {
      assert.deepEqual(args, ['outdated']);
      return { stdout: `| Package | Current | Latest | Status | Source |\n| ${identity} | unknown | - | unknown | github |`, stderr: '', exitCode: 0 };
    });
    const updates = await client.checkUpdates(scope, items);
    assert.equal(updates[0].package, items[0].metadata?.lockIdentity);
    assert.equal(updates[0].status, 'unknown');
  } finally { await rm(home, { recursive: true }); }
});

test('deployed-skill recovery preserves aliases, hosts and marketplaces without duplicating CLI-listed packages', async t => {
  const home = await mkdtemp(join(tmpdir(), 'apm-deployed-skill-test-'));
  try {
    const identity = 'git.example.com/org/repo/skills/sample', path = '.github/skills/sample/SKILL.md';
    await mkdir(join(home, '.github/skills/sample'), { recursive: true });
    await writeFile(join(home, path), '# Sample');
    const dep = {
      repo_url: 'org/repo', host: 'git.example.com', alias: 'sample-alias', virtual_path: 'skills/sample',
      is_virtual: true, package_type: 'claude_skill', version: '1.2.3', depth: 2, deployed_files: [path]
    };
    const lockfile = join(home, 'apm.lock.yaml');
    await writeFile(lockfile, JSON.stringify({ dependencies: [dep] }));
    const client = new ApmClient({ executable: process.execPath, cwd: home, home });
    const execute = t.mock.method(client, 'execute', async () => ({ stdout: 'No dependencies installed.', stderr: '', exitCode: 0 }));
    const scope = { kind: 'workspace' as const, path: home, label: 'project' };
    const direct = await client.getInstalled(scope);
    assert.equal(direct.length, 1);
    assert.equal(direct[0].id, 'installed::sample-alias');
    assert.equal(direct[0].metadata?.cliIdentity, 'sample-alias');
    assert.equal(direct[0].metadata?.lockIdentity, identity);
    await writeFile(lockfile, JSON.stringify({ dependencies: [{ ...dep, discovered_via: 'test', marketplace_plugin_name: 'sample' }] }));
    const recovered = await client.getInstalled(scope);
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].id, 'test::sample');
    assert.equal(recovered[0].version, '1.2.3');
    assert.equal(recovered[0].direct, false);
    assert.equal(recovered[0].metadata?.installExpression, 'sample@test');
    await mkdir(join(home, 'apm_modules'));
    execute.mock.mockImplementation(async () => ({
      stdout: '| Package | Version | Source |\n| sample-alias | 1.2.3 | github |', stderr: '', exitCode: 0
    }));
    const listed = await client.getInstalled(scope);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, recovered[0].id);
    assert.equal(listed[0].metadata?.deployedSkillPath, undefined);
  } finally { await rm(home, { recursive: true }); }
});

test('installed recovery matches GitHub repository casing without folding virtual paths', async t => {
  const home = await mkdtemp(join(tmpdir(), 'apm-installed-case-test-'));
  try {
    const repo = 'Example-Org/Private-Repo';
    const dependencies = ['Review', 'review'].map(name => ({
      repo_url: repo, host: 'github.com', name, virtual_path: `plugins/${name}`, is_virtual: true,
      package_type: 'skill_bundle', version: '1.0.0', discovered_via: 'catalog', marketplace_plugin_name: name,
      deployed_files: [`.agents/skills/${name}/SKILL.md`]
    }));
    for (const dep of dependencies) {
      await mkdir(join(home, '.agents/skills', dep.name), { recursive: true });
      await writeFile(join(home, dep.deployed_files[0]), '# Skill');
    }
    await mkdir(join(home, 'apm_modules'));
    await writeFile(join(home, 'apm.lock.yaml'), JSON.stringify({ dependencies }));
    const client = new ApmClient({ executable: '/must-not-start', cwd: home, home });
    t.mock.method(client, 'execute', async () => ({
      stdout: `| Package | Version | Source |\n| example-org/private-repo/plugins/Review | 1.0.0 | github |`,
      stderr: '', exitCode: 0
    }));
    const scope = { kind: 'workspace' as const, path: home, label: 'project' };
    const installed = await client.getInstalled(scope);
    assert.deepEqual(installed.map(item => item.id), ['catalog::Review', 'catalog::review']);
    assert.equal(installed[0].metadata?.cliIdentity, 'example-org/private-repo/plugins/Review');
    assert.equal(installed[0].metadata?.lockIdentity, `${repo}/plugins/Review`);
    assert.equal(installed[0].metadata?.deployedPackagePaths, undefined);
    assert.ok(Array.isArray(installed[1].metadata?.deployedPackagePaths));
    const catalog = dependencies.map(dep => ({
      id: `catalog::${dep.name}`, name: dep.name, marketplace: 'catalog', version: '2.0.0', installed: false
    }));
    const updates = applyUpdateRows(applyCatalogVersions(installed, catalog), []);
    assert.equal(sectionPackages('installed', { installed: updates, catalog }).length, 2);
    assert.equal(sectionPackages('updates', { installed: updates, catalog }).length, 2);
    assert.ok(withInstallations(catalog, updates).every(item => item.installations?.length === 1));
  } finally { await rm(home, { recursive: true }); }
});

test('installed recovery keeps local and non-GitHub repository identities case-sensitive', async t => {
  const home = await mkdtemp(join(tmpdir(), 'apm-installed-case-sensitive-test-'));
  try {
    const path = '.agents/skills/sample/SKILL.md';
    await mkdir(join(home, '.agents/skills/sample'), { recursive: true });
    await mkdir(join(home, 'apm_modules'));
    await writeFile(join(home, path), '# Skill');
    await writeFile(join(home, 'apm.lock.yaml'), JSON.stringify({ dependencies: [
      { repo_url: 'Team/Private', host: 'git.example.com', package_type: 'skill_bundle', deployed_files: [path] },
      { repo_url: '_local/Local', source: 'local', local_path: '/packages/Local', package_type: 'skill_bundle', deployed_files: [path] }
    ] }));
    const client = new ApmClient({ executable: '/must-not-start', cwd: home, home });
    t.mock.method(client, 'execute', async () => ({
      stdout: '| Package | Version | Source |\n| team/private | 1.0 | git |\n| _local/local | 1.0 | local |',
      stderr: '', exitCode: 0
    }));
    const items = await client.getInstalled({ kind: 'workspace', path: home, label: 'project' });
    assert.equal(items.length, 4);
    assert.deepEqual(items.map(item => item.metadata?.lockIdentity), [undefined, undefined, 'git.example.com/Team/Private', '/packages/Local']);
  } finally { await rm(home, { recursive: true }); }
});

test('global installed recovery recognizes configured GitHub hosts with case-preserving CLI paths', async t => {
  const home = await mkdtemp(join(tmpdir(), 'apm-installed-enterprise-case-test-'));
  try {
    const root = join(home, '.apm'), path = '.github/agents/sample.agent.md';
    await mkdir(join(root, '.github/agents'), { recursive: true });
    await mkdir(join(root, 'apm_modules'));
    await writeFile(join(root, path), '# Sample');
    await writeFile(join(root, 'apm.lock.yaml'), JSON.stringify({ dependencies: [{
      repo_url: 'team/private', host: 'github.example.com', virtual_path: 'plugins/Sample', is_virtual: true,
      package_type: 'marketplace_plugin', discovered_via: 'catalog', marketplace_plugin_name: 'Sample', deployed_files: [path]
    }] }));
    const client = new ApmClient({ executable: '/must-not-start', cwd: home, home,
      repositoryHosts: () => [{ origin: 'https://github.example.com', provider: 'github' }] });
    t.mock.method(client, 'execute', async () => ({
      stdout: '| Package | Version | Source |\n| Team/Private/plugins/Sample | 1.0 | github |', stderr: '', exitCode: 0
    }));
    const items = await client.getInstalled({ kind: 'global', path: root, label: 'Global' });
    assert.equal(items.length, 1);
    assert.equal(items[0].id, 'catalog::Sample');
    assert.equal(items[0].metadata?.cliIdentity, 'Team/Private/plugins/Sample');
    assert.equal(items[0].metadata?.lockIdentity, 'github.example.com/team/private/plugins/Sample');
  } finally { await rm(home, { recursive: true }); }
});

test('deployed-skill recovery excludes inactive owners and rejects escaping paths and symlinks', async t => {
  const home = await mkdtemp(join(tmpdir(), 'apm-deployed-skill-test-'));
  try {
    const project = join(home, 'project'), path = '.agents/skills/sample/SKILL.md';
    await mkdir(join(project, '.agents/skills/sample'), { recursive: true });
    await writeFile(join(project, path), '# Sample');
    const dep = { repo_url: 'org/repo', package_type: 'claude_skill', deployed_files: [path] };
    const lockfile = join(project, 'apm.lock.yaml');
    await writeFile(lockfile, JSON.stringify({
      dependencies: [dep], deployments: [{ kind: 'project-relative', value: path, active_owner: 'other/repo' }]
    }));
    const client = new ApmClient({ executable: process.execPath, cwd: project, home });
    t.mock.method(client, 'execute', async () => ({ stdout: 'No dependencies installed.', stderr: '', exitCode: 0 }));
    const scope = { kind: 'workspace' as const, path: project, label: 'project' };
    assert.deepEqual(await client.getInstalled(scope), []);
    await writeFile(lockfile, JSON.stringify({ dependencies: [{ ...dep, deployed_files: ['../outside/SKILL.md'] }] }));
    await assert.rejects(client.getInstalled(scope), /escapes/);
    await mkdir(join(home, 'outside'));
    await writeFile(join(home, 'outside/SKILL.md'), '# Outside');
    await symlink(join(home, 'outside'), join(project, 'linked'), 'dir');
    await writeFile(lockfile, JSON.stringify({ dependencies: [{ ...dep, deployed_files: ['linked/SKILL.md'] }] }));
    await assert.rejects(client.getInstalled(scope), /symlink escapes/);
  } finally { await rm(home, { recursive: true }); }
});

test('installed list recovers four deployed private bundles without authentication or stale plugin duplicates', async t => {
  const home = await mkdtemp(join(tmpdir(), 'apm-deployed-bundles-test-'));
  try {
    const names = ['development', 'analysis', 'automation', 'integration'];
    const dependencies = names.map(name => ({
      repo_url: 'team/private', name, virtual_path: `plugins/${name}`, is_virtual: true,
      package_type: 'skill_bundle', version: '1.2.3', discovered_via: 'catalog', marketplace_plugin_name: name,
      deployed_files: [`.agents/skills/${name}/SKILL.md`, `.github/agents/${name}.agent.md`]
    }));
    for (const dep of dependencies) {
      for (const path of dep.deployed_files) {
        await mkdir(join(home, path, '..'), { recursive: true });
        await writeFile(join(home, path), `---\nname: ${dep.name}\ndescription: ${dep.name} description\n---\n`);
      }
    }
    const reference = '.agents/skills/development/references/old.md';
    await mkdir(join(home, reference, '..'), { recursive: true });
    await writeFile(join(home, reference), '# Old reference');
    await mkdir(join(home, '.agents/skills/unrelated'), { recursive: true });
    await writeFile(join(home, '.agents/skills/unrelated/SKILL.md'), '# Unrelated');
    const deployments = dependencies.flatMap(dep => dep.deployed_files.map(value => ({
      kind: 'project-relative', value, active_owner: `${dep.repo_url}/${dep.virtual_path}`
    })));
    await writeFile(join(home, 'apm.yml'), 'dependencies:\n  apm:\n  - team/private/plugins/not-installed\n');
    await writeFile(join(home, 'apm.lock.yaml'), JSON.stringify({
      dependencies: [
        { repo_url: '_local/development', name: 'development', source: 'local', local_path: '/old/development',
          package_type: 'marketplace_plugin', deployed_files: [...dependencies[0].deployed_files, reference] },
        ...dependencies,
        { repo_url: 'team/missing', package_type: 'skill_bundle', deployed_files: ['.agents/skills/missing/SKILL.md'] }
      ], deployments
    }));
    const client = new ApmClient({ executable: '/must-not-start', cwd: home, home,
      fetcher: async () => assert.fail('Deployed contents must not require private repository access'),
      environment: async () => assert.fail('Local discovery must not request credentials') });
    const execute = t.mock.method(client, 'execute', async (args: string[]) => {
      assert.deepEqual(args, ['deps', 'list']);
      return { stdout: 'No APM dependencies installed (Project scope)', stderr: '', exitCode: 0 };
    });
    const scope = { kind: 'workspace' as const, path: home, label: 'project' };
    const items = await client.getInstalled(scope);
    assert.deepEqual(items.map(item => item.name), names);
    for (const item of items) {
      assert.equal(item.id, `catalog::${item.name}`);
      assert.equal(item.version, '1.2.3');
      assert.equal(item.metadata?.cliIdentity, `team/private/plugins/${item.name}`);
      assert.equal(item.metadata?.installExpression, `${item.name}@catalog`);
      const details = await client.getDetails(item, scope);
      assert.deepEqual(details.contents, [
        { kind: 'skills', items: [{ name: item.name, path: `.agents/skills/${item.name}/SKILL.md`, description: `${item.name} description` }] },
        { kind: 'agents', items: [{ name: item.name, path: `.github/agents/${item.name}.agent.md`, description: `${item.name} description` }] }
      ]);
      assert.equal(details.localContentRoot, await realpath(home));
      assert.match(JSON.stringify(details.contentsNotes), /verified deployed contents/);
    }
    assert.equal(execute.mock.callCount(), 0, 'Deployed bundles do not need a CLI scan without a package store');
    await mkdir(join(home, 'apm_modules'));
    execute.mock.mockImplementation(async () => ({
      stdout: '| Package | Version | Source |\n' + dependencies.map(dep =>
        `| ${dep.repo_url}/${dep.virtual_path} | 1.2.3 | github |`).join('\n'), stderr: '', exitCode: 0
    }));
    const listed = await client.getInstalled(scope);
    assert.equal(listed.length, 4);
    assert.ok(listed.every(item => item.metadata?.deployedPackagePaths === undefined));
    assert.equal(execute.mock.callCount(), 1);
  } finally { await rm(home, { recursive: true }); }
});

test('deployed plugin recovery supports global agent-only packages and rejects escaping symlinks', async t => {
  const home = await mkdtemp(join(tmpdir(), 'apm-deployed-plugin-test-'));
  try {
    const root = join(home, '.apm'), path = '.github/agents/review.agent.md';
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), '# Review');
    const lock = { dependencies: [{
      repo_url: 'team/review', name: 'review', alias: 'review-alias', package_type: 'marketplace_plugin', deployed_files: [path]
    }] };
    await writeFile(join(root, 'apm.lock.yaml'), JSON.stringify(lock));
    const client = new ApmClient({ executable: '/must-not-start', cwd: home, home });
    t.mock.method(client, 'execute', async (args: string[], options: { cwd?: string }) => {
      assert.deepEqual(args, ['deps', 'list', '--global']);
      assert.equal(options.cwd, home);
      return { stdout: 'No dependencies installed.', stderr: '', exitCode: 0 };
    });
    const scope = { kind: 'global' as const, path: root, label: 'Global' };
    const items = await client.getInstalled(scope);
    assert.equal(items.length, 1);
    assert.equal(items[0].metadata?.cliIdentity, 'review-alias');
    assert.equal(items[0].metadata?.lockIdentity, 'team/review');
    const details = await client.getDetails(items[0], scope);
    assert.deepEqual(details.contents, [{ kind: 'agents', items: [{ name: 'review', path }] }]);
    await writeFile(join(home, 'outside.agent.md'), '# Outside');
    await symlink(join(home, 'outside.agent.md'), join(root, '.github/agents/outside.agent.md'));
    lock.dependencies[0].deployed_files = ['.github/agents/outside.agent.md'];
    await writeFile(join(root, 'apm.lock.yaml'), JSON.stringify(lock));
    await assert.rejects(client.getInstalled(scope), /symlink escapes/);
  } finally { await rm(home, { recursive: true }); }
});
