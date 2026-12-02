import { test } from 'node:test';
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { addArguments, defaultName, location, matches, parseEntry } from '../../src/config/marketplaces';
import { copyBlocked, describeMarketplaces } from '../../src/config/marketplaceRows';
import {
  addDeclaredMarketplace, declaredMarketplaceOffset, declaredMarketplaces, removeDeclaredMarketplace, setDeclaredMarketplaceRef,
  validateDeclaredRef, validateDeclaredSource
} from '../../src/config/projectMarketplaces';
import { cliSettings, direction, normalize, pushArguments, sameCliValue, settingValue } from '../../src/config/cliConfig';
import { parseMessage } from '../../src/protocol';
import type { Marketplace } from '../../src/apm/types';

const gh = (owner: string, repo: string, extra: Partial<Marketplace> = {}): Marketplace =>
  ({ name: repo, source: `https://github.com/${owner}/${repo}`, url: `https://github.com/${owner}/${repo}`, owner, repo, host: 'github.com', ref: 'main', ...extra });

test('marketplace entries accept the chat marketplace syntax plus APM name and marketplace.json forms', () => {
  assert.deepEqual(addArguments(parseEntry('github/awesome-copilot')), ['marketplace', 'add', 'github/awesome-copilot']);
  assert.deepEqual(addArguments(parseEntry('owner/repo#v1.2')), ['marketplace', 'add', 'owner/repo', '--ref', 'v1.2']);
  assert.deepEqual(addArguments(parseEntry('https://git.example.com/team/catalog.git#release')), ['marketplace', 'add', 'https://git.example.com/team/catalog.git', '--ref', 'release']);
  assert.deepEqual(addArguments(parseEntry('ssh://git@host:2222/org/repo.git#dev')), ['marketplace', 'add', 'ssh://git@host:2222/org/repo.git', '--ref', 'dev']);
  assert.deepEqual(addArguments(parseEntry('custom=git@host:org/repo.git#v2')), ['marketplace', 'add', 'git@host:org/repo.git', '--name', 'custom', '--ref', 'v2']);
  assert.deepEqual(addArguments(parseEntry('catalog=https://catalog.example.com/marketplace.json')), ['marketplace', 'add', 'https://catalog.example.com/marketplace.json', '--name', 'catalog']);
  assert.deepEqual(addArguments(parseEntry('gitlab.com/group/repo')), ['marketplace', 'add', 'gitlab.com/group/repo']);
  assert.deepEqual(addArguments(parseEntry('~/code/market')), ['marketplace', 'add', join(homedir(), 'code/market')]);
  assert.deepEqual(addArguments(parseEntry('/tmp/a marketplace')), ['marketplace', 'add', '/tmp/a marketplace']);
  assert.deepEqual(addArguments(parseEntry('local=/tmp/a marketplace')), ['marketplace', 'add', '/tmp/a marketplace', '--name', 'local']);
  const local = join(homedir(), 'a#b');
  assert.deepEqual(addArguments(parseEntry(pathToFileURL(local).href)), ['marketplace', 'add', local]);
  assert.throws(() => parseEntry('./vendor'), /exactly one local workspace/);
  const relative = parseEntry('named=./vendor', join(homedir(), 'project'));
  assert.deepEqual(addArguments(relative), ['marketplace', 'add', join(homedir(), 'project', 'vendor'), '--name', 'named']);
  assert.deepEqual(addArguments(parseEntry(`${pathToFileURL(local).href}#release%2Fstable`)),
    ['marketplace', 'add', local, '--ref', 'release/stable']);
  assert.equal(defaultName(parseEntry('/tmp/a marketplace')), 'a-marketplace');
  assert.throws(() => parseEntry('--evil'), /not a valid/);
  assert.throws(() => parseEntry('named=-evil'), /not a valid/);
  assert.throws(() => parseEntry('owner/repo#'), /empty/);
  assert.throws(() => parseEntry('https://x.example/marketplace.json#v1'), /do not accept/);
  assert.throws(() => parseEntry('https://%'), /not a valid/);
  assert.throws(() => parseEntry('https://user:secret@host/org/repo.git'), /passwords/);
});

test('marketplace sources and MCP settings reject URL credentials and unsafe registrations cannot be copied', () => {
  for (const source of ['https://example-user@host.test/org/repo', 'named=HTTP://example-user@host.test/repo',
    'ssh://git:example-value@host.test/repo', 'https://host.test/marketplace.json?api_key=synthetic-value']) {
    assert.throws(() => parseEntry(source), /passwords or access tokens/);
  }
  assert.equal(copyBlocked({ name: 'unsafe', source: 'https://example-user@host.test/org/repo' }), 'Its source contains credentials.');
  assert.match(validateDeclaredSource('https://host.test/marketplace.json?api_key=synthetic-value') ?? '', /passwords or access tokens/);
  const registry = cliSettings.find(setting => setting.key === 'mcp-registry-url')!;
  assert.throws(() => normalize(registry, 'https://example-user@host.test/registry'), /Do not put credentials/);
  assert.throws(() => normalize(registry, 'https://host.test/registry?api_key=synthetic-value'), /Do not put credentials/);
  assert.equal(normalize(registry, 'https://host.test/registry'), 'https://host.test/registry');
});

test('non-GitHub hosts, non-default ports and JSON URLs retain distinct source identities', () => {
  assert.notEqual(location('ssh://git@git.example.com:2222/Team/Repo.git'), location('ssh://git@git.example.com/Team/Repo.git'));
  assert.equal(location('ssh://git@git.example.com:22/Team/Repo.git'), location('ssh://git@git.example.com/Team/Repo.git'));
  assert.equal(location('git://git.example.com:9418/Team/Repo.git'), location('git://git.example.com/Team/Repo.git'));
  assert.notEqual(location('git://git.example.com:9419/Team/Repo.git'), location('git://git.example.com/Team/Repo.git'));
  assert.notEqual(location('https://git.example.com/Team/Repo'), location('https://git.example.com/team/repo'));
  assert.notEqual(location('http://catalog.example/marketplace.json'), location('https://catalog.example/marketplace.json'));
  assert.notEqual(location('https://catalog.example/marketplace.json?channel=one'), location('https://catalog.example/marketplace.json?channel=two'));
});

test('equivalent spellings of one source normalize to the same location', () => {
  for (const spelling of ['github/awesome-copilot', 'https://github.com/github/awesome-copilot.git', 'git@github.com:github/awesome-copilot.git', 'ssh://git@github.com/github/Awesome-Copilot', 'github.com/github/awesome-copilot/']) {
    assert.equal(location(spelling), 'github.com/github/awesome-copilot', spelling);
  }
  assert.ok(matches(parseEntry('github/awesome-copilot'), gh('github', 'awesome-copilot')));
  assert.ok(matches(parseEntry('Awesome-Copilot=github/awesome-copilot'), gh('github', 'awesome-copilot')));
  assert.ok(!matches(parseEntry('git@github.com:github/awesome-copilot.git'), gh('github', 'awesome-copilot')));
  assert.ok(!matches(parseEntry('github/awesome-copilot#v2'), gh('github', 'awesome-copilot')));
  assert.ok(!matches(parseEntry('other=github/awesome-copilot'), gh('github', 'awesome-copilot')));
});

test('marketplace replacement preserves and verifies the registered catalog path', () => {
  const entry = { ...parseEntry('catalog=acme/catalog#v2'), path: 'catalogs/custom.json' };
  assert.deepEqual(addArguments(entry), ['marketplace', 'add', 'acme/catalog', '--name', 'catalog', '--ref', 'v2', '--path', 'catalogs/custom.json']);
  assert.equal(matches(entry, gh('acme', 'catalog', { ref: 'v2', path: 'catalogs/custom.json' })), true);
  assert.equal(matches(entry, gh('acme', 'catalog', { ref: 'v2', path: 'marketplace.json' })), false);
  assert.equal(matches(entry, gh('acme', 'catalog', { ref: 'v2' })), false);
});

test('CLI configuration keys exclude self-update and map values in both directions', () => {
  assert.ok(!cliSettings.some(s => s.key.startsWith('self-update')));
  const target = cliSettings.find(s => s.key === 'target')!, temp = cliSettings.find(s => s.key === 'temp-dir')!, auto = cliSettings.find(s => s.key === 'auto-integrate')!;
  assert.deepEqual(normalize(target, ['vscode', 'claude']), normalize(target, 'vscode, claude'));
  assert.deepEqual(pushArguments(target, ['vscode', 'claude']), ['config', 'set', 'target', 'vscode,claude']);
  const equalsTarget = (a: unknown, b: unknown) => sameCliValue(target, a, b);
  assert.equal(equalsTarget(['vscode', 'claude'], ['copilot', 'claude']), true);
  assert.equal(direction(['vscode', 'claude'], ['copilot', 'claude'], ['copilot', 'claude'], true, equalsTarget), 'none');
  assert.deepEqual(pushArguments(target, []), ['config', 'unset', 'target']);
  assert.deepEqual(pushArguments(temp, ''), ['config', 'unset', 'temp-dir']);
  assert.deepEqual(pushArguments(auto, true), ['config', 'set', 'auto-integrate', 'true']);
  assert.equal(normalize(auto, undefined), true);
  assert.throws(() => normalize(auto, 'false'), /must be a boolean/);
  assert.throws(() => normalize(target, ['vscode', 5]), /only strings/);
  assert.equal(settingValue(auto, true), undefined);
  assert.equal(settingValue(auto, false), false);
});

test('CLI configuration sync pushes setting edits and pulls CLI edits', () => {
  assert.equal(direction(true, true, undefined), 'none');
  assert.equal(direction(false, true, undefined), 'pull');
  assert.equal(direction(false, true, undefined, true), 'push');
  assert.equal(direction(false, true, true), 'push');
  assert.equal(direction(true, false, true), 'pull');
});

test('webview protocol accepts scoped marketplace actions and rejects removed page requests', () => {
  for (const type of ['previewSettings', 'applySettings', 'importSettings']) assert.throws(() => parseMessage({ type }));
  assert.throws(() => parseMessage({ type: 'removeMarketplace', name: 'x' }));
  assert.deepEqual(parseMessage({ type: 'marketplaces' }), { type: 'marketplaces' });
  assert.deepEqual(parseMessage({ type: 'marketplace', action: 'add' }), { type: 'marketplace', action: 'add' });
  assert.deepEqual(parseMessage({ type: 'marketplace', action: 'copy', scope: 'user', name: 'team.catalog' }),
    { type: 'marketplace', action: 'copy', scope: 'user', name: 'team.catalog' });
  assert.deepEqual(parseMessage({ type: 'marketplace', action: 'accounts' }), { type: 'marketplace', action: 'accounts' });
  assert.deepEqual(parseMessage({ type: 'marketplace', action: 'checkAccess', scope: 'project', name: 'team' }),
    { type: 'marketplace', action: 'checkAccess', scope: 'project', name: 'team' });
  assert.throws(() => parseMessage({ type: 'marketplace', action: 'checkAccess', name: 'team' }));
  assert.throws(() => parseMessage({ type: 'marketplace', action: 'auth', scope: 'project' }));
  assert.throws(() => parseMessage({ type: 'marketplace', action: 'remove', scope: 'user' }));
  assert.throws(() => parseMessage({ type: 'marketplace', action: 'remove', scope: 'other', name: 'x' }));
  assert.throws(() => parseMessage({ type: 'marketplace', action: 'remove', scope: 'user', name: '../x' }));
  assert.throws(() => parseMessage({ type: 'marketplace', action: 'run', scope: 'user', name: 'x' }));
});

const home = join(tmpdir(), 'apm-home');
const manifest = [
  '# Project manifest',
  'name: demo',
  'marketplaces:',
  '  # Shared catalog',
  '  - name: team',
  '    source: acme/catalog # pinned below',
  '    ref: v1',
  'dependencies:',
  '  apm: []',
  ''
].join('\n');

test('project marketplace edits preserve comments and unrelated fields', () => {
  assert.deepEqual(declaredMarketplaces(manifest, home), [{ name: 'team', source: 'acme/catalog', ref: 'v1' }]);
  const added = addDeclaredMarketplace(manifest, { name: 'docs', source: 'https://example.test/marketplace.json' }, home);
  assert.match(added, /# Project manifest/);
  assert.match(added, /# Shared catalog/);
  assert.match(added, /dependencies:\n {2}apm: \[\]/);
  assert.deepEqual(declaredMarketplaces(added, home).map(entry => entry.name), ['team', 'docs']);
  assert.throws(() => addDeclaredMarketplace(manifest, { name: 'TEAM', source: 'acme/other' }, home), /already declares/);
  const replaced = addDeclaredMarketplace(manifest, { name: 'team', source: 'acme/other' }, home, true);
  assert.deepEqual(declaredMarketplaces(replaced, home), [{ name: 'team', source: 'acme/other' }]);
  const retargeted = setDeclaredMarketplaceRef(manifest, 'team', 'release/2', home);
  assert.deepEqual(declaredMarketplaces(retargeted, home)[0].ref, 'release/2');
  assert.equal(declaredMarketplaces(setDeclaredMarketplaceRef(manifest, 'team', ' ', home), home)[0].ref, undefined);
  const removed = removeDeclaredMarketplace(manifest, 'team', home);
  assert.doesNotMatch(removed, /marketplaces:/);
  assert.match(removed, /name: demo/);
  assert.equal(manifest.slice(declaredMarketplaceOffset(manifest, 'team')).startsWith('name: team'), true);
});

test('changing or clearing an inline project marketplace ref preserves the source comment', () => {
  const inline = manifest.replace('source: acme/catalog # pinned below\n    ref: v1', 'source: acme/catalog#v1 # pinned below');
  const changed = setDeclaredMarketplaceRef(inline, 'team', 'release/2', home);
  assert.deepEqual(declaredMarketplaces(changed, home), [{ name: 'team', source: 'acme/catalog', ref: 'release/2' }]);
  assert.match(changed, /source: acme\/catalog # pinned below/);
  const cleared = setDeclaredMarketplaceRef(inline, 'team', '', home);
  assert.deepEqual(declaredMarketplaces(cleared, home), [{ name: 'team', source: 'acme/catalog' }]);
  assert.match(cleared, /source: acme\/catalog # pinned below/);
});

test('project marketplace edits keep CRLF line endings and create the list when absent', () => {
  const text = 'name: demo\r\n';
  const added = addDeclaredMarketplace(text, { name: 'local', source: '~/catalogs/team' }, home);
  assert.ok(!/[^\r]\n/.test(added), 'every line ending stays CRLF');
  assert.deepEqual(declaredMarketplaces(added, home), [{ name: 'local', source: '~/catalogs/team' }]);
  assert.equal(declaredMarketplaces('', home).length, 0);
});

test('project marketplace input follows APM declaration rules', () => {
  assert.match(validateDeclaredSource('./vendor') ?? '', /absolute path or a ~\/ path/);
  assert.match(validateDeclaredSource('https://user:secret@host.test/org/repo') ?? '', /passwords or access tokens/);
  assert.match(validateDeclaredSource('--evil') ?? '', /not a valid/);
  assert.equal(validateDeclaredSource('acme/catalog'), undefined);
  assert.match(validateDeclaredRef('https://example.test/marketplace.json', 'v1') ?? '', /do not accept a ref/);
  assert.match(validateDeclaredRef('acme/catalog#main', 'v1') ?? '', /Remove the #ref suffix/);
  assert.equal(validateDeclaredRef('acme/catalog', ''), undefined);
  assert.throws(() => addDeclaredMarketplace('name: demo\n', { name: 'bad/name', source: 'acme/catalog' }, home));
  assert.throws(() => addDeclaredMarketplace('marketplaces: oops\n', { name: 'x', source: 'acme/catalog' }, home), /must be a list/);
});

test('marketplace rows mark manifest origins, project overrides, and copy restrictions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-marketplace-rows-'));
  try {
    await writeFile(join(root, 'apm.yml'), manifest);
    const config = await describeMarketplaces([
      { name: 'Team', source: 'https://github.com/acme/catalog', ref: 'main', origin: 'manifest' },
      { name: 'custom', source: 'https://github.com/acme/custom', path: 'catalogs/custom.json' },
      { name: 'probed', source: 'https://github.com/acme/probed', ref: 'v2', path: '.github/plugin/marketplace.json' }
    ], { kind: 'workspace', label: 'demo', path: root }, home);
    assert.deepEqual(config.project, { label: 'demo', manifest: true, entries: [{ name: 'team', source: 'acme/catalog', ref: 'v1' }] });
    assert.deepEqual(config.user[0], { name: 'Team', source: 'https://github.com/acme/catalog', manifest: true, shadowed: true });
    assert.match(config.user[1].copyBlocked ?? '', /custom catalog path catalogs\/custom\.json/);
    assert.deepEqual(config.user[2], { name: 'probed', source: 'https://github.com/acme/probed', ref: 'v2' });
    const withAuth = await describeMarketplaces([{ name: 'probed', source: 'https://github.com/acme/probed' }, { name: 'broken', source: 'acme/broken' }],
      { kind: 'workspace', label: 'demo', path: root }, home, async marketplace => {
        if (marketplace.name === 'broken') throw new Error('unavailable');
        return { status: 'none', repository: `https://github.com/${marketplace.source.replace(/^https:\/\/github\.com\//, '')}`, provider: 'github', github: true };
      });
    assert.deepEqual(withAuth.project?.entries[0].auth, { status: 'none', repository: 'https://github.com/acme/catalog', provider: 'github', github: true });
    assert.deepEqual(withAuth.user.map(row => row.auth?.status), ['none', undefined]);
    await writeFile(join(root, 'apm.yml'), 'marketplaces: [\n');
    const broken = await describeMarketplaces([], { kind: 'workspace', label: 'demo', path: root }, home);
    assert.ok(broken.project?.error);
    await rm(join(root, 'apm.yml'));
    assert.deepEqual((await describeMarketplaces([], { kind: 'workspace', label: 'demo', path: root }, home)).project,
      { label: 'demo', manifest: false, entries: [] });
    assert.equal((await describeMarketplaces([], undefined, home)).project, undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});
