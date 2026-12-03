import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cacheShard, hasProjectManifest, marketplaceManifest, mergeProjectMarketplaces, parseProjectMarketplaces, projectManifestPath, readContained, readProjectManifest, readProjectMarketplaces } from '../../src/apm/manifest';

test('versioned cache identities match upstream URL normalization without auth material', () => {
  const hash = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 16);
  assert.equal(cacheShard('https://GitHub.com/Owner/Repo.git'), hash('https://github.com/owner/repo'));
  assert.equal(cacheShard('git@gitea.example:Team/Repo.git'), hash('ssh://git@gitea.example/Team/Repo'));
  assert.equal(cacheShard('https://user:password@gitlab.com:443/Team/Repo.git'), hash('https://user@gitlab.com/team/repo'));
  assert.notEqual(cacheShard('https://gitea.example/Team/Repo'), cacheShard('https://gitea.example/team/repo'));
  assert.equal(cacheShard('ssh://git@gitea.example:22/Team/Repo'), cacheShard('ssh://git@gitea.example/Team/Repo'));
  assert.equal(cacheShard('git://gitea.example:9418/Team/Repo'), cacheShard('git://gitea.example/Team/Repo'));
  assert.notEqual(cacheShard('git://gitea.example:9419/Team/Repo'), cacheShard('git://gitea.example/Team/Repo'));
});
test('local manifest adapters retain unknown fields and reject escapes and oversized metadata', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-manifest-test-'));
  try {
    const root = join(home, 'market'); await mkdir(root);
    await writeFile(join(root, 'marketplace.json'), JSON.stringify({ plugins: [{ name: 'one', futureField: 42 }] }));
    const snapshot = await marketplaceManifest({ name: 'local', source: root }, home);
    assert.equal((snapshot.manifest?.plugins as Record<string, unknown>[])[0].futureField, 42);
    await assert.rejects(readContained(root, '../secret'), /escapes/);
    await writeFile(join(home, 'outside.txt'), 'private');
    if (process.platform !== 'win32') {
      await symlink(join(home, 'outside.txt'), join(root, 'linked.txt'));
      await assert.rejects(readContained(root, 'linked.txt'), /symlink escapes/);
    }
    await writeFile(join(root, 'oversized.json'), Buffer.alloc(10 * 1024 * 1024 + 1));
    await assert.rejects(readContained(root, 'oversized.json'), /10 MB/);
  } finally { await rm(home, { recursive: true }); }
});

test('project manifest helpers read apm.yml freshly from the scope root', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-project-'));
  try {
    assert.equal(projectManifestPath(root), join(root, 'apm.yml'));
    assert.equal(await hasProjectManifest(root), false);
    assert.equal(await readProjectManifest(root), undefined);
    await writeFile(join(root, 'apm.yml'), 'name: project\n');
    assert.equal(await hasProjectManifest(root), true);
    assert.equal(await readProjectManifest(root), 'name: project\n');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('project marketplace declarations are read without registering them', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-project-marketplaces-'));
  try {
    const catalog = join(root, 'catalog'); await mkdir(catalog);
    await writeFile(join(root, 'apm.yml'), `name: project\nmarketplaces:\n  - name: team\n    source: ${catalog}\n    ref: release\n`);
    assert.deepEqual(await readProjectMarketplaces(root, root), [{
      name: 'team', source: catalog, ref: 'release', host: 'github.com', projectDeclared: true
    }]);
    await writeFile(join(root, 'apm.yml'), `name: project\nmarketplaces:\n  - name: team\n    source: ${catalog}\n  - name: TEAM\n    source: ${catalog}\n`);
    await assert.rejects(readProjectMarketplaces(root, root), /Duplicate project marketplace name/);
    await writeFile(join(root, 'apm.yml'), 'name: project\nmarketplaces:\n  - name: team\n    source: ./catalog\n');
    await assert.rejects(readProjectMarketplaces(root, root), /must use an absolute path/);
    await writeFile(join(root, 'apm.yml'), 'name: project\nmarketplaces:\n  - name: team\n    source: ~other/catalog\n');
    await assert.rejects(readProjectMarketplaces(root, root), /invalid local source/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('project marketplace shorthand uses the normalized GITHUB_HOST origin', () => {
  const previous = process.env.GITHUB_HOST;
  process.env.GITHUB_HOST = ' HTTPS://Company.GHE.Com./ ';
  try {
    const [marketplace] = parseProjectMarketplaces(JSON.stringify({
      marketplaces: [{ name: 'team', source: 'org/catalog' }]
    }), '/home/example');
    assert.equal(marketplace.source, 'https://company.ghe.com/org/catalog');
  } finally {
    if (previous === undefined) delete process.env.GITHUB_HOST; else process.env.GITHUB_HOST = previous;
  }
});

test('Windows marketplace paths do not produce an empty host', () => {
  const manifest = JSON.stringify({ marketplaces: [
    { name: 'local', source: 'C:\\Users\\Public\\catalog' },
    { name: 'remote', source: 'https://Git.Example/team/catalog' }
  ] });
  const [local, remote] = parseProjectMarketplaces(manifest, '/home/example');
  assert.equal(local.host, 'github.com');
  assert.equal(remote.host, 'git.example');
});

test('project catalogs shadow same-named registrations and read the matching APM cache', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-project-catalog-cache-'));
  try {
    await writeFile(join(root, 'apm.yml'), 'name: project\nmarketplaces:\n  - name: shared\n    source: contoso/catalog\n');
    const [project] = await readProjectMarketplaces(root, root);
    const registered = { name: 'shared', source: 'other/catalog' };
    const merged = mergeProjectMarketplaces([registered], [project]);
    assert.deepEqual(merged, [project]);
    const cache = join(root, '.apm', 'cache', 'marketplace');
    await mkdir(cache, { recursive: true });
    const key = createHash('sha256').update('github\0https://github.com/contoso/catalog\0main\0marketplace.json').digest('hex').slice(0, 16);
    await writeFile(join(cache, `project__${key}.json`), JSON.stringify({ plugins: [{ name: 'sample' }] }));
    const snapshot = await marketplaceManifest(project, root);
    assert.equal((snapshot.manifest?.plugins as Record<string, unknown>[])[0].name, 'sample');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('uncached legacy marketplace registrations accept owner/repo sources', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-legacy-marketplace-'));
  const cache = process.env.APM_CACHE_DIR, noCache = process.env.APM_NO_CACHE;
  process.env.APM_CACHE_DIR = join(root, 'cache');
  delete process.env.APM_NO_CACHE;
  try {
    const snapshot = await marketplaceManifest({ name: 'legacy', source: 'team/catalog', host: 'github.com' }, root);
    assert.match(snapshot.notice ?? '', /No persistent marketplace manifest snapshot/);
  } finally {
    if (cache === undefined) delete process.env.APM_CACHE_DIR; else process.env.APM_CACHE_DIR = cache;
    if (noCache === undefined) delete process.env.APM_NO_CACHE; else process.env.APM_NO_CACHE = noCache;
    await rm(root, { recursive: true, force: true });
  }
});

test('project catalog cache identities include detected manifest paths', async t => {
  const root = await mkdtemp(join(tmpdir(), 'apm-project-catalog-identities-'));
  try {
    const cache = join(root, '.apm', 'cache', 'marketplace');
    await mkdir(cache, { recursive: true });
    const cases = [
      { name: 'github-path', source: 'https://github.com/contoso/github-catalog', kind: 'github', path: '.github/plugin/marketplace.json' },
      { name: 'claude-path', source: 'https://github.com/contoso/claude-catalog', kind: 'github', path: '.claude-plugin/marketplace.json' },
      { name: 'direct', source: 'https://example.test/marketplace.json?channel=stable', kind: 'url', ref: '', path: '' }
    ];
    for (const entry of cases) await t.test(entry.name, async () => {
      const [marketplace] = parseProjectMarketplaces(JSON.stringify({ marketplaces: [{ name: entry.name, source: entry.source }] }), root);
      const identity = [entry.kind, entry.source, entry.ref ?? 'main', entry.path].join('\0');
      const key = createHash('sha256').update(identity).digest('hex').slice(0, 16);
      await writeFile(join(cache, `project__${key}.json`), JSON.stringify({ plugins: [{ name: entry.name }] }));
      const snapshot = await marketplaceManifest(marketplace, root);
      assert.deepEqual(snapshot.manifest?.plugins, [{ name: entry.name }]);
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('project Git catalogs require an unambiguous checkout for their source and ref', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-project-git-cache-'));
  const cache = process.env.APM_CACHE_DIR, noCache = process.env.APM_NO_CACHE;
  const cacheRoot = join(home, 'git-cache');
  process.env.APM_CACHE_DIR = cacheRoot;
  delete process.env.APM_NO_CACHE;
  try {
    const source = 'ssh://git@gitea.example/team/marketplace.json';
    const [marketplace] = parseProjectMarketplaces(JSON.stringify({ marketplaces: [{ name: 'shared', source }] }), home);
    const shard = cacheShard(source), first = 'a'.repeat(40), second = 'b'.repeat(40);
    const checkouts = join(cacheRoot, 'git', 'checkouts_v1', shard);
    const bare = join(cacheRoot, 'git', 'db_v1', shard);
    await mkdir(join(checkouts, first, 'full'), { recursive: true });
    await mkdir(bare, { recursive: true });
    await writeFile(join(bare, 'packed-refs'), `# pack-refs with: peeled\n${first} refs/heads/main\n`);
    await writeFile(join(checkouts, first, 'full', 'marketplace.json'), JSON.stringify({ plugins: [{ name: 'first' }] }));
    const sidecars = join(home, '.apm', 'cache', 'marketplace');
    await mkdir(sidecars, { recursive: true });
    const wrongUrlKey = createHash('sha256').update(['url', source, '', ''].join('\0')).digest('hex').slice(0, 16);
    await writeFile(join(sidecars, `project__${wrongUrlKey}.json`), JSON.stringify({ plugins: [{ name: 'wrong-url' }] }));
    await writeFile(join(sidecars, 'shared.json'), JSON.stringify({ plugins: [{ name: 'wrong-user' }] }));

    assert.deepEqual((await marketplaceManifest(marketplace, home)).manifest?.plugins, [{ name: 'first' }]);
    process.env.APM_NO_CACHE = ' true ';
    assert.match((await marketplaceManifest(marketplace, home)).notice ?? '', /caching disabled/);
    delete process.env.APM_NO_CACHE;

    await mkdir(join(checkouts, second, 'full'), { recursive: true });
    await writeFile(join(checkouts, second, 'full', 'marketplace.json'), JSON.stringify({ plugins: [{ name: 'second' }] }));
    const ambiguous = await marketplaceManifest(marketplace, home);
    assert.equal(ambiguous.manifest, undefined);
    assert.match(ambiguous.notice ?? '', /multiple|commit SHA/i);
    assert.deepEqual((await marketplaceManifest({ ...marketplace, ref: second }, home)).manifest?.plugins, [{ name: 'second' }]);

    const receipt = join(cacheRoot, 'git', 'db_v1', `${shard}-${createHash('sha256').update('main').digest('hex')}.ref`);
    await writeFile(receipt, second);
    assert.deepEqual((await marketplaceManifest(marketplace, home)).manifest?.plugins, [{ name: 'second' }]);
    await writeFile(receipt, 'invalid');
    await rm(join(checkouts, second), { recursive: true });
    assert.equal((await marketplaceManifest(marketplace, home)).manifest, undefined);
  } finally {
    if (cache === undefined) delete process.env.APM_CACHE_DIR; else process.env.APM_CACHE_DIR = cache;
    if (noCache === undefined) delete process.env.APM_NO_CACHE; else process.env.APM_NO_CACHE = noCache;
    await rm(home, { recursive: true, force: true });
  }
});

test('project Git checkout lookup handles peeled tags and sparse catalog paths', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-project-git-tag-'));
  const cache = process.env.APM_CACHE_DIR, noCache = process.env.APM_NO_CACHE;
  const cacheRoot = join(home, 'git-cache');
  process.env.APM_CACHE_DIR = cacheRoot;
  delete process.env.APM_NO_CACHE;
  try {
    const source = 'git@github.com:example/catalog.git';
    const [marketplace] = parseProjectMarketplaces(JSON.stringify({
      marketplaces: [{ name: 'team', source, ref: 'v1' }]
    }), home);
    const shard = cacheShard(source), commit = 'a'.repeat(40), tag = 'b'.repeat(40);
    const checkout = join(cacheRoot, 'git', 'checkouts_v1', shard, commit);
    const bare = join(cacheRoot, 'git', 'db_v1', shard);
    const sparse = join(checkout, `sparse-${'c'.repeat(16)}`);
    await mkdir(join(sparse, '.claude-plugin'), { recursive: true });
    await mkdir(join(checkout, 'full.tmp-unfinished'), { recursive: true });
    await mkdir(bare, { recursive: true });
    await writeFile(join(checkout, 'full.lock'), '');
    await writeFile(join(checkout, 'full.tmp-unfinished', 'marketplace.json'), JSON.stringify({ plugins: [{ name: 'unfinished' }] }));
    await writeFile(join(sparse, '.github'), 'not a directory');
    await writeFile(join(sparse, '.claude-plugin', 'marketplace.json'), JSON.stringify({ plugins: [{ name: 'sample' }] }));
    await writeFile(join(bare, 'packed-refs'), [
      '# pack-refs with: peeled',
      `${tag} refs/tags/v1`, `^${commit}`,
      `${commit} refs/heads/ambiguous`, `${commit} refs/tags/ambiguous`, ''
    ].join('\n'));
    assert.deepEqual((await marketplaceManifest(marketplace, home)).manifest?.plugins, [{ name: 'sample' }]);
    assert.equal((await marketplaceManifest({ ...marketplace, ref: 'ambiguous' }, home)).manifest, undefined);
    await assert.rejects(marketplaceManifest({ ...marketplace, ref: 'refs/heads/../other' }, home), /Unsafe marketplace ref/);
  } finally {
    if (cache === undefined) delete process.env.APM_CACHE_DIR; else process.env.APM_CACHE_DIR = cache;
    if (noCache === undefined) delete process.env.APM_NO_CACHE; else process.env.APM_NO_CACHE = noCache;
    await rm(home, { recursive: true, force: true });
  }
});
