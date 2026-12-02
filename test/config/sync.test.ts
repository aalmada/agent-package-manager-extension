import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { buildSync } from 'esbuild';

const bundle = buildSync({
  entryPoints: ['src/config/sync.ts'], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode']
}).outputFiles[0].text;
const nodeRequire = createRequire(resolve('test/config/sync.test.ts'));
type Result = { stdout: string; stderr: string; exitCode: number };
type Registry = { name: string }[];

function harness(home: string, initial: Record<string, unknown> = {},
  settings: Record<string, { globalValue?: unknown; workspaceValue?: unknown; defaultValue?: unknown }> = {}) {
  const values = new Map(Object.entries(initial)), logs: string[] = [], calls: string[] = [];
  let registry: Registry = [];
  let execute = async (): Promise<Result> => {
    registry = [{ name: 'intelligentium' }];
    return { stdout: '', stderr: '', exitCode: 0 };
  };
  const state = {
    get: (key: string, fallback?: unknown) => values.has(key) ? values.get(key) : fallback,
    update: async (key: string, value: unknown) => { if (value === undefined) values.delete(key); else values.set(key, value); }
  };
  const client = {
    home, getMarketplaces: async () => registry,
    execute: async (args: string[]) => { calls.push(args.join(' ')); return execute(); }
  };
  const vscode = { workspace: {
    isTrusted: true, getConfiguration: () => ({ get: () => undefined, inspect: (key: string) => settings[key], update: async () => {} })
  } };
  const module: { exports: unknown } = { exports: {} };
  runInNewContext(bundle, {
    module, exports: module.exports, require: (id: string) => id === 'vscode' ? vscode : nodeRequire(id),
    process, Buffer, URL, URLSearchParams
  });
  const { SettingsSync } = module.exports as { SettingsSync: new (
    memory: typeof state, createClient: () => typeof client, log: (text: string) => void,
    report: (text: string) => void, serialize: (operation: () => Promise<void>) => Promise<void>
  ) => { sync(): Promise<void>; retry(): Promise<void> } };
  const sync = new SettingsSync(state, () => client, text => logs.push(text), text => assert.fail(text), operation => operation());
  return {
    sync, calls, logs, values,
    setRegistry: (value: Registry) => { registry = value; },
    setExecute: (value: () => Promise<Result>) => { execute = value; },
    succeed: async () => { registry = [{ name: 'intelligentium' }]; return { stdout: '', stderr: '', exitCode: 0 }; }
  };
}

test('default marketplace retries only on request and never returns after removal', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-seed-'));
  try {
    const host = harness(home);
    host.setExecute(async () => ({ stdout: '', stderr: 'network unavailable', exitCode: 1 }));
    await host.sync.sync();
    await host.sync.sync();
    assert.equal(host.calls.length, 1);
    assert.match(host.logs.join(''), /network unavailable/);
    host.setExecute(host.succeed);
    await host.sync.retry();
    assert.equal(host.calls.length, 2);
    assert.equal(host.values.get('apm.marketplaces.defaultSeeded'), true);
    host.setRegistry([]);
    await host.sync.retry();
    assert.equal(host.calls.length, 2, 'Removing a seeded default must remain intentional');
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('default marketplace always targets GitHub.com when GITHUB_HOST is set', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-seed-host-'));
  const previous = process.env.GITHUB_HOST;
  process.env.GITHUB_HOST = 'git.enterprise.test';
  try {
    const host = harness(home);
    await host.sync.sync();
    assert.deepEqual(host.calls, ['marketplace add https://github.com/netfabric/intelligentium --name intelligentium']);
  } finally {
    if (previous === undefined) delete process.env.GITHUB_HOST; else process.env.GITHUB_HOST = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test('an explicit retry waits for an in-flight attempt and queued automatic sync', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-seed-race-'));
  try {
    const host = harness(home);
    let started!: () => void, release!: () => void;
    const inProgress = new Promise<void>(resolve => { started = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    host.setExecute(async () => {
      if (host.calls.length > 1) return host.succeed();
      started();
      await blocked;
      return { stdout: '', stderr: 'CLI unavailable', exitCode: 1 };
    });
    const first = host.sync.sync();
    await inProgress;
    const automatic = host.sync.sync();
    const retry = host.sync.retry();
    release();
    await Promise.all([first, automatic, retry]);
    assert.equal(host.calls.length, 2);
    assert.equal(host.values.get('apm.marketplaces.defaultSeeded'), true);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('existing and retired marketplace choices suppress default registration', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-seed-existing-'));
  try {
    const existing = harness(home);
    existing.setRegistry([{ name: 'custom' }]);
    await existing.sync.sync();
    existing.setRegistry([]);
    await existing.sync.retry();
    assert.equal(existing.calls.length, 0);
    assert.equal(existing.values.get('apm.marketplaces.defaultSeeded'), true);
    for (const key of ['apm.sync.marketplaces', 'apm.sync.legacyMarketplacesMigrated']) {
      const retired = harness(home, { [key]: false });
      await retired.sync.retry();
      assert.equal(retired.calls.length, 0);
      assert.equal(retired.values.get('apm.marketplaces.defaultSeeded'), true);
      assert.equal(retired.values.has(key), false);
    }
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('saved retired user settings prevent seeding even without extension state', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-seed-legacy-setting-'));
  try {
    for (const key of ['marketplaces', 'marketplaceEntries']) {
      const settings: Record<string, { globalValue?: unknown }> = { [key]: { globalValue: [] } };
      const host = harness(home, {}, settings);
      await host.sync.sync();
      assert.equal(host.calls.length, 0);
      assert.equal(host.values.get('apm.marketplaces.defaultSeeded'), true);
      delete settings[key];
      await host.sync.retry();
      assert.equal(host.calls.length, 0, 'Removing a retired setting must not undo the remembered choice');
    }
    const defaults = harness(home, {}, { marketplaces: { defaultValue: ['netfabric/intelligentium'] } });
    await defaults.sync.sync();
    assert.equal(defaults.calls.length, 1, 'A default without a saved user value is not evidence of prior use');
    const workspaceOnly = harness(home, {}, { marketplaces: { workspaceValue: [] } });
    await workspaceOnly.sync.sync();
    assert.equal(workspaceOnly.calls.length, 1, 'The retired machine-scoped setting did not apply at workspace scope');
  } finally { await rm(home, { recursive: true, force: true }); }
});
