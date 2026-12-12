import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { hostname, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { buildSync } from 'esbuild';
import { lock as acquireFileLock } from 'proper-lockfile';
import { ApmClient } from '../../src/apm/client';
import { recoveryActions } from '../../src/apm/workflows';
import { cliEnvironment as buildCliEnvironment } from '../../src/auth/cli';
import type { Repository } from '../../src/auth/repositories';
import type { Marketplace } from '../../src/apm/types';

const source = buildSync({
  entryPoints: ['src/authentication.ts'], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode', 'proper-lockfile']
}).outputFiles[0].text;
const nodeRequire = createRequire(resolve('test/apm/repositoryAuthentication.test.ts'));
type Api = typeof import('../../src/authentication');
const repo = (name: string): Repository => ({ provider: 'github', origin: 'https://github.com', path: `org/${name}` });
const authNamespaceFor = (remoteName = 'test-remote') => `apm.authentication.${remoteName}.${hostname()}`;
const authNamespace = authNamespaceFor();
const bindingStateFile = (namespace: string) =>
  `repository-authentication-bindings-${createHash('sha256').update(namespace).digest('hex')}.json`;
type PersistedBinding = { repository: Repository; account?: string; secret?: string };
async function readBindingSnapshot(path: string): Promise<{ bindings: PersistedBinding[]; pendingCleanup: string[] }> {
  const stored: unknown = JSON.parse(await readFile(path, 'utf8'));
  return Array.isArray(stored) ? { bindings: stored as PersistedBinding[], pendingCleanup: [] } :
    stored as { bindings: PersistedBinding[]; pendingCleanup: string[] };
}
const cliEnvironment: typeof buildCliEnvironment = (auth, args, cwd, home, signal, pass, version = async () => '0.39.2') =>
  buildCliEnvironment(auth, args, cwd, home, signal, pass, version);
const harnessStorageDirectories = new Set<string>();
after(async () => Promise.all([...harnessStorageDirectories].map(path => rm(path, { recursive: true, force: true }))));

type SharedStorage = {
  initialValues: Map<string, unknown>;
  secrets: Map<string, string>;
  globalStorageUri: { fsPath: string };
  secretListeners: Set<(event: { key: string }) => void>;
  pendingSecretEvents?: { key: string }[];
  delaySecretNotifications?: boolean;
  failInitialSnapshotWrite?: boolean;
  failSnapshotRename?: boolean;
  failMementoUpdate?: boolean;
  remoteName?: string;
  fileLock?: typeof acquireFileLock;
  now?: () => number;
};

function harness(shared?: SharedStorage) {
  const storage: SharedStorage = shared ?? (() => {
    const globalStoragePath = join(tmpdir(), `apm-auth-${process.pid}-${randomUUID()}`);
    harnessStorageDirectories.add(globalStoragePath);
    return {
      initialValues: new Map<string, unknown>(),
      secrets: new Map<string, string>(),
      globalStorageUri: { fsPath: globalStoragePath },
      secretListeners: new Set<(event: { key: string }) => void>()
    };
  })();
  const state = {
    trusted: true, enterprise: '', accounts: [{ id: 'one', label: 'One' }, { id: 'two', label: 'Two' }],
    tokens: new Map([['one', 'token-one'], ['two', 'token-two']]), providerError: undefined as Error | undefined,
    respond: (() => new Response('', { status: 404 })) as (url: string, headers: Headers) => Response | Promise<Response>,
    picks: [] as (string | undefined)[], inputs: [] as string[], sessionWait: undefined as Promise<void> | undefined,
    registered: [] as Marketplace[],
    shownChoices: [] as string[][], warnings: [] as string[], warningChoice: undefined as string | undefined
  };
  const calls: { provider: string; options: {
    silent?: boolean; account?: { id: string }; createIfNone?: boolean; clearSessionPreference?: boolean; forceNewSession?: boolean
  } }[] = [];
  const requests: { url: string; headers: Headers; options: RequestInit }[] = [];
  const values = new Map(storage.initialValues);
  const { secrets } = storage;
  const fireSecretChange = (key: string) => {
    if (storage.delaySecretNotifications) {
      (storage.pendingSecretEvents ??= []).push({ key });
      return;
    }
    for (const listener of storage.secretListeners) listener({ key });
  };
  const context = {
    globalStorageUri: storage.globalStorageUri,
    globalState: {
      get: <T>(key: string, fallback: T) => values.get(key) ?? fallback,
      update: async (key: string, value: unknown) => {
        if (storage.failMementoUpdate) {
          storage.failMementoUpdate = false;
          throw new Error('Injected Memento update failure');
        }
        values.set(key, value);
      }
    },
    secrets: {
      get: async (key: string) => secrets.get(key),
      store: async (key: string, value: string) => { secrets.set(key, value); fireSecretChange(key); },
      delete: async (key: string) => { secrets.delete(key); fireSecretChange(key); },
      onDidChange: (listener: (event: { key: string }) => void) => {
        storage.secretListeners.add(listener);
        return { dispose() { storage.secretListeners.delete(listener); } };
      }
    }
  };
  const module = { exports: {} };
  const RuntimeDate = class extends Date {
    static now(): number { return storage.now?.() ?? Date.now(); }
  };
  runInNewContext(source, {
    module, exports: module.exports, URL, Headers, Buffer, Date: RuntimeDate, AbortSignal,
    process: { ...process, env: { ...process.env, GITHUB_HOST: 'github.com' } },
    require: (id: string) => id === 'proper-lockfile' ? {
      lock: storage.fileLock ?? nodeRequire(id).lock
    } : id === 'vscode' ? {
      EventEmitter: class {
        listeners = new Set<() => void>();
        event = (listener: () => void) => { this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) }; };
        fire() { for (const listener of this.listeners) listener(); }
        dispose() { this.listeners.clear(); }
      },
      env: { remoteName: storage.remoteName ?? 'test-remote' },
      workspace: { get isTrusted() { return state.trusted; }, getConfiguration: () => ({ get: () => state.enterprise }) },
      authentication: {
        getAccounts: async () => state.accounts,
        getSession: async (provider: string, _scopes: string[], options: {
          silent?: boolean; account?: { id: string }; createIfNone?: boolean; clearSessionPreference?: boolean; forceNewSession?: boolean
        }) => {
          calls.push({ provider, options });
          await state.sessionWait;
          if (state.providerError) throw state.providerError;
          const account = options.account ?? state.accounts[0];
          const accessToken = state.tokens.get(account.id);
          return accessToken ? { accessToken, account } : undefined;
        }
      },
      window: {
        showQuickPick: async (items: (string | { label: string })[]) => {
          state.shownChoices.push(Array.from(items, item => typeof item === 'string' ? item : item.label));
          const selection = state.picks.shift();
          return items.find(item => (typeof item === 'string' ? item : item.label) === selection);
        },
        showInputBox: async () => state.inputs.shift(),
        showInformationMessage: async () => undefined,
        showWarningMessage: async (message: string) => { state.warnings.push(message); return state.warningChoice; }
      }
    } : id === 'node:fs/promises' ? (() => {
      const fs = nodeRequire(id) as typeof import('node:fs/promises');
      const target = join(storage.globalStorageUri.fsPath, bindingStateFile(authNamespaceFor(storage.remoteName ?? 'test-remote')));
      return {
        ...fs,
        writeFile: async (path: string, data: string | Uint8Array, options?: { mode?: number }) => {
          if (storage.failInitialSnapshotWrite && path.startsWith(`${target}.`) && path.endsWith('.tmp')) {
            storage.failInitialSnapshotWrite = false;
            await fs.writeFile(path, '{"partial":', options);
            throw new Error('Injected initial snapshot write failure');
          }
          return fs.writeFile(path, data, options);
        },
        rename: async (source: string, destination: string) => {
          if (storage.failSnapshotRename && destination === target) {
            storage.failSnapshotRename = false;
            throw new Error('Injected snapshot rename failure');
          }
          return fs.rename(source, destination);
        }
      } as typeof import('node:fs/promises');
    })() : nodeRequire(id),
    fetch: async (url: string, options: RequestInit) => {
      const headers = new Headers(options.headers);
      requests.push({ url, headers, options });
      return state.respond(url, headers);
    }
  });
  const api = module.exports as Api;
  const auth = new api.RepositoryAuthentication(context as unknown as ConstructorParameters<Api['RepositoryAuthentication']>[0],
    async () => ({ marketplaces: state.registered }));
  return { api, auth, state, calls, requests, values, secrets, context, shared: storage };
}

function pauseSecretDelete(host: ReturnType<typeof harness>, secret: string) {
  let started!: () => void, release!: () => void;
  const deleting = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const deleteSecret = host.context.secrets.delete;
  host.context.secrets.delete = async key => {
    if (key === secret) {
      started();
      await gate;
    }
    await deleteSecret(key);
  };
  return { deleting, release };
}

function waitForSecretStore(host: ReturnType<typeof harness>, token: string) {
  let stored!: () => void;
  const completed = new Promise<void>(resolve => { stored = resolve; });
  const storeSecret = host.context.secrets.store;
  host.context.secrets.store = async (key, value) => {
    await storeSecret(key, value);
    if (value === token) stored();
  };
  return completed;
}

async function waitFor(condition: () => boolean | Promise<boolean>, message: string): Promise<void> {
  for (let attempt = 0; attempt < 100 && !await condition(); attempt++) {
    await new Promise<void>(resolve => setTimeout(resolve, 10));
  }
  assert.ok(await condition(), message);
}

async function marketplaceFixture(pluginRepository: string, operation: (home: string) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), 'apm-rate-limit-'));
  try {
    const cache = join(home, '.apm', 'cache', 'marketplace');
    await mkdir(cache, { recursive: true });
    await writeFile(join(home, '.apm', 'marketplaces.json'), JSON.stringify({
      marketplaces: [{ name: 'intelligentium', owner: 'org', repo: 'a' }]
    }));
    await writeFile(join(cache, 'intelligentium.json'), JSON.stringify({
      plugins: [{ name: 'agent-authoring', source: { source: 'github', repo: pluginRepository } }]
    }));
    await operation(home);
  } finally { await rm(home, { recursive: true, force: true }); }
}

for (const kind of ['account', 'token'] as const) {
  test(`saved GitHub ${kind} authentication survives marketplace repository casing differences`, async () => {
    const host = harness();
    host.state.respond = (_url, headers) => new Response('', {
      status: headers.get('Authorization') === 'Bearer token-one' ? 200 : 404
    });
    host.state.picks = [kind === 'account' ? 'Connect GitHub account' : 'Add repository token'];
    host.state.inputs = ['token-one'];
    await host.auth.manage(repo('a'));
    if (kind === 'token') host.state.accounts = [];
    const marketplace = { name: 'private', source: 'https://github.com/ORG/A' };
    await marketplaceFixture('Org/A', async home => {
      await writeFile(join(home, 'apm.yml'), JSON.stringify({
        marketplaces: [marketplace], dependencies: { apm: ['agent-authoring@private'] }
      }));
      for (const args of [
        ['install', 'agent-authoring@private'], ['update'], ['outdated'],
        ['view', 'ORG/A/plugins/agent-authoring', 'versions'],
        ['marketplace', 'update', 'intelligentium']
      ]) {
        assert.deepEqual(await cliEnvironment(host.auth, args, home, home),
          { APM_STRICT_HOST_CREDENTIALS: '1', GITHUB_APM_PAT: 'token-one' });
        assert.equal((await host.auth.knownRepositories()).length, 1);
      }
      assert.equal((await host.auth.marketplaceAuthentication(marketplace))?.status, kind);
      const start = host.requests.length;
      await host.auth.fetch('https://api.github.com/repos/Org/A/contents/README.md');
      assert.ok(host.requests.slice(start).every(request => request.headers.get('Authorization') === 'Bearer token-one'));
      host.state.picks = ['Remove saved authentication'];
      await host.auth.manageMarketplace(marketplace);
      await waitFor(() => host.secrets.size === 0, 'disconnected token should be cleaned up');
      assert.equal((await host.auth.knownRepositories()).length, 0);
      assert.equal(host.secrets.size, 0);
    });
  });
}

test('saving and disconnecting reconciles legacy case-variant token bindings', async () => {
  const host = harness();
  const repository = repo('a');
  const lowerSecret = `${authNamespace}.token.legacy-lowercase`;
  const upperSecret = `${authNamespace}.token.legacy-uppercase`;
  host.values.set(`${authNamespace}.bindings`, [
    { repository, secret: lowerSecret },
    { repository: { ...repository, path: 'ORG/A' }, secret: upperSecret }
  ]);
  host.secrets.set(lowerSecret, 'old-token-one');
  host.secrets.set(upperSecret, 'old-token-two');
  host.state.respond = (_url, headers) => new Response('', {
    status: headers.get('Authorization') === 'Bearer selected-token' ? 200 : 404
  });
  host.state.inputs = ['selected-token'];
  host.state.picks = ['Add repository token'];

  const marketplace = { name: 'private', source: 'https://github.com/Org/A' };
  await host.auth.manageMarketplace(marketplace);

  assert.equal((await host.auth.knownRepositories()).length, 1);
  await waitFor(() => host.secrets.size === 1, 'legacy tokens should be cleaned up after replacement');
  assert.deepEqual([...host.secrets.values()], ['selected-token']);
  const start = host.requests.length;
  await host.auth.fetch('https://api.github.com/repos/Org/A/contents/README.md');
  assert.ok(host.requests.slice(start).every(request => request.headers.get('Authorization') === 'Bearer selected-token'));

  host.state.picks = ['Remove saved authentication'];
  await host.auth.manageMarketplace(marketplace);
  await waitFor(() => host.secrets.size === 0, 'legacy tokens should be cleaned up');
  assert.equal((await host.auth.knownRepositories()).length, 0);
  assert.equal(host.secrets.size, 0);
});

test('disconnecting legacy case-variant bindings deletes every associated token', async () => {
  const host = harness();
  const repository = repo('a');
  const lowerSecret = `${authNamespace}.token.legacy-lowercase`;
  const upperSecret = `${authNamespace}.token.legacy-uppercase`;
  host.values.set(`${authNamespace}.bindings`, [
    { repository, secret: lowerSecret },
    { repository: { ...repository, path: 'ORG/A' }, secret: upperSecret }
  ]);
  host.secrets.set(lowerSecret, 'old-token-one');
  host.secrets.set(upperSecret, 'old-token-two');
  host.state.picks = ['Remove saved authentication'];

  await host.auth.manageMarketplace({ name: 'private', source: 'https://github.com/Org/A' });

  await waitFor(() => host.secrets.size === 0, 'legacy tokens should be cleaned up');
  assert.equal((await host.auth.knownRepositories()).length, 0);
  assert.equal(host.secrets.size, 0);
});

test('automatic selection tries every legacy case-variant token before reconciling bindings', async () => {
  const host = harness();
  const repository = repo('a');
  const expiredSecret = `${authNamespace}.token.legacy-expired`;
  const validSecret = `${authNamespace}.token.legacy-valid`;
  host.values.set(`${authNamespace}.bindings`, [
    { repository, secret: expiredSecret },
    { repository: { ...repository, path: 'ORG/A' }, secret: validSecret }
  ]);
  host.secrets.set(expiredSecret, 'expired-token');
  host.secrets.set(validSecret, 'valid-token');
  host.state.accounts = [];
  host.state.respond = (_url, headers) => new Response('', {
    status: headers.get('Authorization') === 'Bearer valid-token' ? 200 : 404
  });
  const generation = host.auth.generation;

  const [credential] = await host.auth.credentials([repository]);

  assert.equal(credential?.token, 'valid-token');
  assert.equal(host.auth.generation, generation);
  await waitFor(() => host.secrets.size === 1, 'discarded legacy token should be cleaned up');
  assert.deepEqual([...host.secrets.values()], ['valid-token']);
  assert.equal((await host.auth.knownRepositories()).length, 1);
  assert.deepEqual(host.requests.map(request => request.headers.get('Authorization')), [
    'Bearer expired-token', 'Bearer valid-token'
  ]);
});

test('overlapping selections reject a token removed by a newer selection', async () => {
  const host = harness();
  const repository = repo('a');
  const firstSecret = `${authNamespace}.token.legacy-first`;
  const secondSecret = `${authNamespace}.token.legacy-second`;
  host.values.set(`${authNamespace}.bindings`, [
    { repository, secret: firstSecret },
    { repository: { ...repository, path: 'ORG/A' }, secret: secondSecret }
  ]);
  host.secrets.set(firstSecret, 'token-a');
  host.secrets.set(secondSecret, 'token-b');
  let probeFirstToken!: () => void, resolveFirstProbe!: (response: Response) => void;
  const firstProbeStarted = new Promise<void>(resolve => { probeFirstToken = resolve; });
  const delayedFirstProbe = new Promise<Response>(resolve => { resolveFirstProbe = resolve; });
  let firstTokenRequests = 0;
  host.state.respond = (_url, headers) => {
    const authorization = headers.get('Authorization');
    if (authorization === 'Bearer token-a') {
      firstTokenRequests++;
      if (firstTokenRequests === 1) {
        probeFirstToken();
        return delayedFirstProbe;
      }
      return new Response('', { status: 404 });
    }
    return new Response('', { status: authorization === 'Bearer token-b' ? 200 : 404 });
  };
  const firstSelection = host.auth.credentials([repository], new AbortController().signal).then(
    value => ({ value }),
    error => ({ error: error as Error })
  );
  await firstProbeStarted;

  const [newerCredential] = await host.auth.credentials([repository], new AbortController().signal);
  assert.equal(newerCredential?.token, 'token-b');
  resolveFirstProbe(new Response('', { status: 200 }));
  const staleSelection = await firstSelection;

  assert.ok('error' in staleSelection);
  if ('error' in staleSelection) assert.match(staleSelection.error.message, /authentication changed/i);
  assert.deepEqual([...host.secrets.values()], ['token-b']);
});

test('overlapping account and token selections reject a stale account binding', async () => {
  const host = harness();
  const repository = repo('a');
  const firstSecret = `${authNamespace}.token.legacy-first`;
  const secondSecret = `${authNamespace}.token.legacy-second`;
  host.values.set(`${authNamespace}.bindings`, [
    { repository, secret: firstSecret },
    { repository: { ...repository, path: 'ORG/A' }, secret: secondSecret }
  ]);
  host.secrets.set(firstSecret, 'token-a');
  host.secrets.set(secondSecret, 'token-b');
  let probeAccount!: () => void, resolveAccountProbe!: (response: Response) => void;
  const accountProbeStarted = new Promise<void>(resolve => { probeAccount = resolve; });
  const delayedAccountProbe = new Promise<Response>(resolve => { resolveAccountProbe = resolve; });
  let tokenBRequests = 0;
  host.state.respond = (_url, headers) => {
    const authorization = headers.get('Authorization');
    if (authorization === 'Bearer token-a') return new Response('', { status: 404 });
    if (authorization === 'Bearer token-b') {
      tokenBRequests++;
      return new Response('', { status: tokenBRequests === 1 ? 404 : 200 });
    }
    if (authorization === 'Bearer token-one') {
      probeAccount();
      return delayedAccountProbe;
    }
    return new Response('', { status: 404 });
  };
  const firstSelection = host.auth.credentials([repository], new AbortController().signal).then(
    value => ({ value }),
    error => ({ error: error as Error })
  );
  await accountProbeStarted;

  const [newerCredential] = await host.auth.credentials([repository], new AbortController().signal);
  assert.equal(newerCredential?.token, 'token-b');
  resolveAccountProbe(new Response('', { status: 200 }));
  const staleSelection = await firstSelection;

  assert.ok('error' in staleSelection);
  if ('error' in staleSelection) assert.match(staleSelection.error.message, /authentication changed/i);
  assert.deepEqual([...host.secrets.values()], ['token-b']);
});

test('cleanup of a discarded token follows the committed binding for later selections', async () => {
  const host = harness();
  const repository = repo('a');
  const firstSecret = `${authNamespace}.token.legacy-first`;
  const secondSecret = `${authNamespace}.token.legacy-second`;
  host.values.set(`${authNamespace}.bindings`, [
    { repository, secret: firstSecret },
    { repository: { ...repository, path: 'ORG/A' }, secret: secondSecret }
  ]);
  host.secrets.set(firstSecret, 'token-a');
  host.secrets.set(secondSecret, 'token-b');
  const deletion = pauseSecretDelete(host, secondSecret);
  let tokenARequests = 0, tokenBRequests = 0;
  host.state.respond = (_url, headers) => {
    const authorization = headers.get('Authorization');
    if (authorization === 'Bearer token-a') {
      tokenARequests++;
      return new Response('', { status: tokenARequests === 2 ? 404 : 200 });
    }
    if (authorization === 'Bearer token-b') {
      tokenBRequests++;
      return new Response('', { status: 200 });
    }
    return new Response('', { status: 404 });
  };
  const firstSelection = host.auth.credentials([repository]).then(
    value => ({ value }),
    error => ({ error: error as Error })
  );
  await deletion.deleting;

  const secondSelection = host.auth.credentials([repository], new AbortController().signal).then(
    value => ({ value }),
    error => ({ error: error as Error })
  );
  const secondResult = await secondSelection;
  assert.ok('error' in secondResult);
  assert.equal(tokenBRequests, 0);
  deletion.release();
  const firstResult = await firstSelection;

  assert.ok('value' in firstResult);
  if ('value' in firstResult) assert.equal(firstResult.value[0]?.token, 'token-a');
  await waitFor(() => host.secrets.size === 1, 'discarded token should be deleted after the binding commit');
  assert.deepEqual([...host.secrets.values()], ['token-a']);
  host.state.respond = (_url, headers) => new Response('', {
    status: headers.get('Authorization') === 'Bearer token-a' ? 200 : 404
  });
  const [credential] = await host.auth.credentials([repository], new AbortController().signal);
  assert.equal(credential?.token, 'token-a');
});

test('binding mutations serialize across authentication instances sharing global storage', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-auth-shared-'));
  const repository = repo('a');
  const shared: SharedStorage = {
    initialValues: new Map(),
    secrets: new Map(),
    globalStorageUri: { fsPath: home },
    secretListeners: new Set()
  };
  const firstSecret = `${authNamespace}.token.legacy-first`;
  const secondSecret = `${authNamespace}.token.legacy-second`;
  shared.initialValues.set(`${authNamespace}.bindings`, [
    { repository, secret: firstSecret },
    { repository: { ...repository, path: 'ORG/A' }, secret: secondSecret }
  ]);
  shared.secrets.set(firstSecret, 'token-a');
  shared.secrets.set(secondSecret, 'token-b');
  const first = harness(shared), second = harness(shared);
  first.state.respond = (_url, headers) => new Response('', {
    status: headers.get('Authorization') === 'Bearer token-a' ? 200 : 404
  });

  test('long repository identities use bounded lock filenames', async () => {
    const host = harness();
    const long = `${'a'.repeat(100)}/${'b'.repeat(100)}`;
    host.state.picks.push('Add repository token');
    host.state.inputs.push('token-one');
    host.state.respond = () => new Response('', { status: 200 });
    await host.auth.manage({ provider: 'github', origin: 'https://github.com', path: long });
    assert.equal((await host.auth.knownRepositories())[0].path, long);
  });
  second.state.respond = (_url, headers) => new Response('', {
    status: headers.get('Authorization') === 'Bearer replacement-token' ? 200 : 404
  });
  const deletion = pauseSecretDelete(first, secondSecret);
  const selection = first.auth.credentials([repository], new AbortController().signal).then(
    value => ({ value }),
    error => ({ error: error as Error })
  );
  try {
    await deletion.deleting;
    second.state.picks = ['Add repository token'];
    second.state.inputs = ['replacement-token'];
    const tokenStored = waitForSecretStore(second, 'replacement-token');
    const reconnect = second.auth.manageMarketplace({ name: 'private', source: 'https://github.com/ORG/A' });
    await tokenStored;
    await new Promise<void>(resolve => setImmediate(resolve));
    deletion.release();
    await reconnect;
    const selectionResult = await selection;

    if ('error' in selectionResult) assert.match(selectionResult.error.message, /cancelled or changed/i);
    else assert.equal(selectionResult.value[0]?.token, 'token-a');
    await waitFor(() => shared.secrets.size === 1, 'discarded token should be removed after reconnect');
    await second.auth.knownRepositories();
    assert.deepEqual([...shared.secrets.values()], ['replacement-token']);
    const [credential] = await second.auth.credentials([repository], new AbortController().signal);
    assert.equal(credential?.token, 'replacement-token');
    await waitFor(async () =>
      (await readBindingSnapshot(join(home, bindingStateFile(authNamespace)))).pendingCleanup.length === 0,
    'all pending cleanup state should be committed');
    await second.auth.knownRepositories();
  } finally {
    deletion.release();
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
  }
});

test('binding writes merge authoritative state when extension windows have stale Memento caches', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-auth-stale-cache-'));
  try {
    const shared: SharedStorage = {
      initialValues: new Map(),
      secrets: new Map(),
      globalStorageUri: { fsPath: home },
      secretListeners: new Set()
    };
    const first = harness(shared), second = harness(shared);
    first.state.picks = ['Add repository token'];
    first.state.inputs = ['token-a'];
    second.state.picks = ['Add repository token'];
    second.state.inputs = ['token-b'];
    first.state.respond = (_url, headers) => new Response('', {
      status: headers.get('Authorization') === 'Bearer token-a' ? 200 : 404
    });
    second.state.respond = (_url, headers) => new Response('', {
      status: headers.get('Authorization') === 'Bearer token-b' ? 200 : 404
    });
    await Promise.all([
      first.auth.manageMarketplace({ name: 'first', source: 'https://github.com/org/a' }),
      second.auth.manageMarketplace({ name: 'second', source: 'https://github.com/org/b' })
    ]);
    const persisted = await readBindingSnapshot(join(home, bindingStateFile(authNamespace)));
    assert.deepEqual(persisted.bindings.map(binding => binding.repository.path).sort(), ['org/a', 'org/b']);
    assert.deepEqual([...shared.secrets.values()].sort(), ['token-a', 'token-b']);
    assert.notDeepEqual(first.values.get(`${authNamespace}.bindings`), second.values.get(`${authNamespace}.bindings`),
      'each window retains its own Memento cache until VS Code propagates updates');
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('resolver credential guard reads bindings saved by another window', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-auth-cross-window-guard-'));
  try {
    const shared: SharedStorage = {
      initialValues: new Map(),
      secrets: new Map(),
      globalStorageUri: { fsPath: home },
      secretListeners: new Set()
    };
    const first = harness(shared), second = harness(shared);
    first.state.respond = (_url, headers) => headers.has('Authorization')
      ? new Response('', { status: 200 })
      : new Response('', { status: 429 });
    second.state.respond = (_url, headers) => new Response('', {
      status: headers.get('Authorization') === 'Bearer token-b' ? 200 : 404
    });
    second.state.picks = ['Add repository token'];
    second.state.inputs = ['token-b'];
    await second.auth.manageMarketplace({ name: 'other', source: 'https://github.com/org/b' });
    assert.equal(first.values.get(`${authNamespace}.bindings`), undefined,
      'the first window has not received the second window Memento update');

    await marketplaceFixture('Org/A', async project => {
      await writeFile(join(project, 'apm.yml'), JSON.stringify({
        marketplaces: [{ name: 'private', source: 'https://github.com/org/a' }],
        dependencies: { apm: ['agent-authoring@private'] }
      }));
      await assert.rejects(cliEnvironment(first.auth, ['install'], project, project), /Saved bindings outside this operation/);
    });
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('marketplace authentication status follows committed state after Memento update failures', async () => {
  const host = harness();
  const marketplace = { name: 'private', source: 'https://github.com/ORG/A' };
  host.state.respond = (_url, headers) => new Response('', {
    status: headers.get('Authorization') === 'Bearer saved-token' ? 200 : 404
  });
  host.state.picks = ['Add repository token'];
  host.state.inputs = ['saved-token'];
  host.shared.failMementoUpdate = true;

  await assert.rejects(host.auth.manageMarketplace(marketplace), /Injected Memento update failure/);
  assert.equal((await host.auth.marketplaceAuthentication(marketplace))?.status, 'token');
  host.state.picks = [];
  await host.auth.manageMarketplace(marketplace);
  assert.ok(host.state.shownChoices.at(-1)?.includes('Remove saved authentication'));

  const bindingsKey = `${authNamespace}.bindings`;
  host.values.set(bindingsKey, (await readBindingSnapshot(join(
    host.shared.globalStorageUri.fsPath, bindingStateFile(authNamespace)
  ))).bindings);
  host.state.picks = ['Remove saved authentication'];
  host.shared.failMementoUpdate = true;
  await assert.rejects(host.auth.manageMarketplace(marketplace), /Injected Memento update failure/);
  assert.equal((host.values.get(bindingsKey) as PersistedBinding[]).length, 1,
    'the local Memento still reflects the binding after the disconnect commit');
  assert.equal((await host.auth.marketplaceAuthentication(marketplace))?.status, 'none');

  host.state.picks = [];
  await host.auth.manageMarketplace(marketplace);
  assert.ok(!host.state.shownChoices.at(-1)?.includes('Remove saved authentication'));
});

test('automatic selection refreshes stale Memento after an identical cross-window save', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-auth-identical-selection-'));
  try {
    const shared: SharedStorage = {
      initialValues: new Map(),
      secrets: new Map(),
      globalStorageUri: { fsPath: home },
      secretListeners: new Set()
    };
    const first = harness(shared), second = harness(shared);
    const repositoryA = repo('a');
    let pauseProbe!: () => void, releaseProbe!: () => void;
    const probeStarted = new Promise<void>(resolve => { pauseProbe = resolve; });
    const probeGate = new Promise<void>(resolve => { releaseProbe = resolve; });
    first.state.respond = async (_url, headers) => {
      if (headers.get('Authorization') === 'Bearer token-one') {
        pauseProbe();
        await probeGate;
        return new Response('', { status: 200 });
      }
      return new Response('', { status: 404 });
    };
    second.state.respond = (_url, headers) => new Response('', {
      status: headers.get('Authorization') === 'Bearer token-one' ? 200 : 404
    });
    second.state.picks = ['Connect GitHub account', 'Connect GitHub account'];

    const selection = first.auth.credentials([repositoryA]);
    await probeStarted;
    try {
      await second.auth.manageMarketplace({ name: 'first', source: 'https://github.com/org/a' });
      await second.auth.manageMarketplace({ name: 'second', source: 'https://github.com/org/b' });
    } finally { releaseProbe(); }
    const [credential] = await selection;

    assert.equal(credential?.token, 'token-one');
    assert.equal((await first.auth.knownRepositories()).map(repository => repository.path).sort().join(','), 'org/a,org/b');
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('binding snapshots isolate host namespaces in shared extension storage', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-auth-namespace-'));
  try {
    const oldNamespace = authNamespaceFor('remote-one');
    const newNamespace = authNamespaceFor('remote-two');
    const repository = repo('a');
    const oldBinding = { repository, secret: `${oldNamespace}.token.existing` };
    const shared: SharedStorage = {
      initialValues: new Map([[`${oldNamespace}.bindings`, [oldBinding]]]),
      secrets: new Map([[oldBinding.secret, 'existing-token']]),
      globalStorageUri: { fsPath: home },
      secretListeners: new Set()
    };
    await writeFile(join(home, bindingStateFile(oldNamespace)), JSON.stringify([oldBinding]));
    const newHost = harness({ ...shared, remoteName: 'remote-two' });
    assert.equal((await newHost.auth.knownRepositories()).length, 0);
    newHost.state.picks = ['Add repository token'];
    newHost.state.inputs = ['replacement-token'];
    newHost.state.respond = (_url, headers) => new Response('', {
      status: headers.get('Authorization') === 'Bearer replacement-token' ? 200 : 404
    });

    await newHost.auth.manageMarketplace({ name: 'private', source: 'https://github.com/ORG/A' });

    const oldPersisted = await readBindingSnapshot(join(home, bindingStateFile(oldNamespace)));
    const newPersisted = await readBindingSnapshot(join(home, bindingStateFile(newNamespace)));
    assert.deepEqual(oldPersisted.bindings, [oldBinding]);
    assert.equal(shared.secrets.get(oldBinding.secret), 'existing-token');
    assert.equal(newPersisted.bindings.length, 1);
    assert.equal(newPersisted.bindings[0].secret && shared.secrets.get(newPersisted.bindings[0].secret), 'replacement-token');
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('binding state lock retries beyond the stale-lock recovery window', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-auth-stale-lock-'));
  try {
    let now = 0;
    let attempts = 0;
    const shared: SharedStorage = {
      initialValues: new Map(),
      secrets: new Map(),
      globalStorageUri: { fsPath: home },
      secretListeners: new Set(),
      now: () => now,
      fileLock: async (_path, options) => {
        attempts++;
        assert.equal(options?.stale, 60_000);
        if (now < 60_000) {
          now += 30_000;
          throw Object.assign(new Error('Lock file is already being held'), { code: 'ELOCKED' });
        }
        return async () => {};
      }
    };
    const host = harness(shared);

    assert.equal((await host.auth.knownRepositories()).length, 0);
    assert.equal(attempts, 3);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('binding state lock retries transient Windows lock removal errors', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-auth-windows-lock-'));
  try {
    let attempts = 0;
    const shared: SharedStorage = {
      initialValues: new Map(),
      secrets: new Map(),
      globalStorageUri: { fsPath: home },
      secretListeners: new Set(),
      fileLock: async () => {
        attempts++;
        if (attempts === 1) throw Object.assign(new Error('Lock directory is still being removed'), { code: 'EACCES' });
        if (attempts === 2) throw Object.assign(new Error('Lock directory removal is not permitted yet'), { code: 'EPERM' });
        return async () => {};
      }
    };
    const host = harness(shared);
    assert.equal((await host.auth.knownRepositories()).length, 0);
    assert.equal(attempts, 3);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('cancellation while waiting for binding state does not start cleanup', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-auth-cancel-state-'));
  let releaseStateLock: (() => Promise<void>) | undefined;
  try {
    const repository = repo('a');
    const secret = `${authNamespace}.token.legacy`;
    const shared: SharedStorage = {
      initialValues: new Map([[`${authNamespace}.bindings`, [{ repository, secret }]]]),
      secrets: new Map([[secret, 'expired-token']]),
      globalStorageUri: { fsPath: home },
      secretListeners: new Set()
    };
    const stateLockPath = join(home, bindingStateFile(authNamespace).replace(/\.json$/, ''));
    await writeFile(stateLockPath, '');
    const host = harness(shared);
    let stateLockAcquired!: () => void;
    const acquired = new Promise<void>(resolve => { stateLockAcquired = resolve; });
    host.state.respond = async (_url, headers) => {
      if (headers.get('Authorization') === 'Bearer expired-token') return new Response('', { status: 404 });
      if (headers.get('Authorization') === 'Bearer token-one') {
        releaseStateLock = await acquireFileLock(stateLockPath);
        stateLockAcquired();
        return new Response('', { status: 200 });
      }
      return new Response('', { status: 404 });
    };
    const controller = new AbortController();
    const selection = host.auth.credentials([repository], controller.signal);
    await acquired;
    await new Promise<void>(resolve => setImmediate(resolve));
    controller.abort();
    const outcome = selection.then(() => 'completed', error => (error as Error).message);
    const result = await Promise.race([
      outcome,
      new Promise<string>(resolve => setTimeout(() => resolve('timed out'), 1_000))
    ]);
    assert.match(result, /cancelled or changed/i);
    assert.equal(shared.secrets.get(secret), 'expired-token');
    const persisted = await readBindingSnapshot(join(home, bindingStateFile(authNamespace)));
    assert.equal(persisted.bindings[0]?.secret, secret);
  } finally {
    await releaseStateLock?.();
    await rm(home, { recursive: true, force: true });
  }
});

test('partial cleanup failure is reported without blocking a committed selection change', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-auth-delayed-events-'));
  let releaseDelete!: () => void, releaseSelectedProbe!: () => void;
  const deletionGate = new Promise<void>(resolve => { releaseDelete = resolve; });
  const selectedProbeGate = new Promise<void>(resolve => { releaseSelectedProbe = resolve; });
  try {
    const repository = repo('a');
    const secrets = ['legacy-first', 'legacy-selected', 'legacy-last'].map(name => `${authNamespace}.token.${name}`);
    const bindings = secrets.map(secret => ({ repository, secret }));
    const shared: SharedStorage = {
      initialValues: new Map([[`${authNamespace}.bindings`, bindings]]),
      secrets: new Map(secrets.map((secret, index) => [secret, ['expired-token', 'selected-token', 'remaining-token'][index]])),
      globalStorageUri: { fsPath: home },
      secretListeners: new Set(),
      delaySecretNotifications: true
    };
    await writeFile(join(home, bindingStateFile(authNamespace)), JSON.stringify(bindings));
    const first = harness(shared), second = harness(shared);
    first.state.picks = ['Add repository token'];
    first.state.inputs = ['replacement-token'];
    first.state.respond = (_url, headers) => new Response('', {
      status: headers.get('Authorization') === 'Bearer replacement-token' ? 200 : 404
    });

    let pauseDelete!: () => void, pauseSelectedProbe!: () => void;
    const deleteStarted = new Promise<void>(resolve => { pauseDelete = resolve; });
    const selectedProbeStarted = new Promise<void>(resolve => { pauseSelectedProbe = resolve; });
    const deleteSecret = first.context.secrets.delete;
    first.context.secrets.delete = async key => {
      if (key === secrets[1]) {
        pauseDelete();
        await deletionGate;
      }
      if (key === secrets[2]) throw new Error('Storage unavailable');
      await deleteSecret(key);
    };
    second.state.respond = (_url, headers) => {
      if (headers.get('Authorization') === 'Bearer selected-token') {
        pauseSelectedProbe();
        return selectedProbeGate.then(() => new Response('', { status: 200 }));
      }
      return new Response('', { status: 404 });
    };
    const selection = second.auth.credentials([repository], new AbortController().signal).then(
      value => ({ value }),
      error => ({ error: error as Error })
    );
    await selectedProbeStarted;
    const mutation = first.auth.manageMarketplace({ name: 'private', source: 'https://github.com/ORG/A' }).then(
      () => ({ value: true }),
      error => ({ error: error as Error })
    );
    await deleteStarted;
    releaseSelectedProbe();
    await new Promise<void>(resolve => setImmediate(resolve));
    releaseDelete();
    const mutationResult = await mutation;
    const selectionResult = await selection;

    assert.ok('value' in mutationResult);
    assert.ok('error' in selectionResult);
    if ('error' in selectionResult) assert.match(selectionResult.error.message, /authentication changed/i);
    await waitFor(() => first.state.warnings.length > 0, 'cleanup failure should be reported separately');
    assert.match(first.state.warnings[0] ?? '', /cleanup remains pending/i);
    assert.deepEqual([...shared.secrets.values()].sort(), ['remaining-token', 'replacement-token']);
    const persisted = await readBindingSnapshot(join(home, bindingStateFile(authNamespace)));
    assert.equal(persisted.bindings.length, 1);
    assert.equal(persisted.bindings[0]?.secret && shared.secrets.get(persisted.bindings[0].secret), 'replacement-token');
    assert.deepEqual(persisted.pendingCleanup, [secrets[2]]);
    for (const event of shared.pendingSecretEvents ?? []) {
      for (const listener of shared.secretListeners) listener(event);
    }
  } finally {
    releaseDelete();
    releaseSelectedProbe();
    await rm(home, { recursive: true, force: true });
  }
});

test('failed initial binding snapshot write leaves the target intact for retry', async () => {
  const storagePath = join(tmpdir(), `apm-auth-init-${process.pid}-${randomUUID()}`);
  const host = harness({
    initialValues: new Map(),
    secrets: new Map(),
    globalStorageUri: { fsPath: storagePath },
    secretListeners: new Set(),
    failInitialSnapshotWrite: true
  });
  const path = join(host.shared.globalStorageUri.fsPath, bindingStateFile(authNamespace));
  try {
    host.state.respond = () => new Response('', { status: 200 });
    await assert.rejects(host.auth.credentials([repo('a')]), /Injected initial snapshot write failure/);
    await assert.rejects(readFile(path), { code: 'ENOENT' });
    assert.equal((await host.auth.credentials([repo('a')])).length, 0);
    assert.deepEqual(await readBindingSnapshot(path), { bindings: [], pendingCleanup: [] });
  } finally { await rm(storagePath, { recursive: true, force: true }); }
});

test('disconnect retries persisted secret cleanup after a partial deletion failure', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-auth-cleanup-retry-'));
  try {
    const repository = repo('a');
    const secrets = ['cleanup-first', 'cleanup-second'].map(name => `${authNamespace}.token.${name}`);
    const bindings = secrets.map(secret => ({ repository, secret }));
    const shared: SharedStorage = {
      initialValues: new Map([[`${authNamespace}.bindings`, bindings]]),
      secrets: new Map(secrets.map((secret, index) => [secret, `token-${index}`])),
      globalStorageUri: { fsPath: home },
      secretListeners: new Set()
    };
    await writeFile(join(home, bindingStateFile(authNamespace)), JSON.stringify(bindings));
    const host = harness(shared);
    host.state.picks = ['Remove saved authentication', 'Remove saved authentication'];
    const deleteSecret = host.context.secrets.delete;
    let failOnce = true;
    host.context.secrets.delete = async key => {
      if (key === secrets[1] && failOnce) {
        failOnce = false;
        throw new Error('Storage unavailable');
      }
      await deleteSecret(key);
    };
    const marketplace = { name: 'private', source: 'https://github.com/ORG/A' };

    await host.auth.manageMarketplace(marketplace);
    await waitFor(() => host.state.warnings.length > 0, 'cleanup failure should be reported');
    const interrupted = await readBindingSnapshot(join(home, bindingStateFile(authNamespace)));
    assert.deepEqual(interrupted.bindings, []);
    assert.deepEqual(interrupted.pendingCleanup, [secrets[1]]);
    assert.deepEqual([...shared.secrets.values()], ['token-1']);

    await host.auth.manageMarketplace(marketplace);
    await waitFor(async () => shared.secrets.size === 0 &&
      (await readBindingSnapshot(join(home, bindingStateFile(authNamespace)))).pendingCleanup.length === 0,
    'retry should remove and clear the pending secret');
    const recovered = await readBindingSnapshot(join(home, bindingStateFile(authNamespace)));
    assert.deepEqual(recovered.bindings, []);
    assert.deepEqual(recovered.pendingCleanup, []);
    assert.equal(shared.secrets.size, 0);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('pending cleanup failures do not block unrelated authentication or management actions', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-auth-unrelated-cleanup-'));
  let releaseDelete!: () => void;
  const deleteGate = new Promise<void>(resolve => { releaseDelete = resolve; });
  try {
    const repository = repo('b');
    const pendingSecret = `${authNamespace}.token.pending`;
    const savedSecret = `${authNamespace}.token.saved`;
    const binding = { repository, secret: savedSecret };
    const shared: SharedStorage = {
      initialValues: new Map([[`${authNamespace}.bindings`, [binding]]]),
      secrets: new Map([[pendingSecret, 'obsolete-token'], [savedSecret, 'token-b']]),
      globalStorageUri: { fsPath: home },
      secretListeners: new Set()
    };
    await writeFile(join(home, bindingStateFile(authNamespace)), JSON.stringify({
      bindings: [binding], pendingCleanup: [pendingSecret]
    }));
    const host = harness(shared);
    const deleteSecret = host.context.secrets.delete;
    let firstAttempt = true, deleteStarted!: () => void;
    const started = new Promise<void>(resolve => { deleteStarted = resolve; });
    host.context.secrets.delete = async key => {
      if (key === pendingSecret && firstAttempt) {
        firstAttempt = false;
        deleteStarted();
        await deleteGate;
        throw new Error('Storage unavailable');
      }
      await deleteSecret(key);
    };
    host.state.respond = (_url, headers) => new Response('', {
      status: headers.get('Authorization') === 'Bearer token-b' ? 200 : 404
    });

    const [credential] = await host.auth.credentials([repository]);
    assert.equal(credential?.token, 'token-b');
    await started;

    host.state.picks = [];
    await host.auth.manageMarketplace({ name: 'private', source: 'https://github.com/org/b' });
    assert.ok(host.state.shownChoices.at(-1)?.includes('Remove saved authentication'));

    host.state.picks = ['Approve repository host', 'github'];
    host.state.inputs = ['https://new.example.test'];
    await host.auth.manage();
    assert.ok(host.state.shownChoices.some(choices => choices.includes('Approve repository host')));
    assert.ok(host.auth.hosts().some(item => item.origin === 'https://new.example.test'));
    releaseDelete();
    await waitFor(() => host.state.warnings.length > 0, 'unrelated cleanup failure should be reported');
    host.state.picks = [];
    await host.auth.manageMarketplace({ name: 'private', source: 'https://github.com/org/b' });
    await waitFor(() => !shared.secrets.has(pendingSecret), 'a later management action should retry cleanup');
  } finally {
    releaseDelete();
    await rm(home, { recursive: true, force: true });
  }
});

test('snapshot rename failure preserves the old token while rejecting a replacement', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-auth-precommit-failure-'));
  try {
    const repository = repo('a');
    const secret = `${authNamespace}.token.legacy`;
    const binding = { repository, secret };
    const shared: SharedStorage = {
      initialValues: new Map([[`${authNamespace}.bindings`, [binding]]]),
      secrets: new Map([[secret, 'old-token']]),
      globalStorageUri: { fsPath: home },
      secretListeners: new Set(),
      failSnapshotRename: true
    };
    await writeFile(join(home, bindingStateFile(authNamespace)), JSON.stringify([binding]));
    const host = harness(shared);
    host.state.picks = ['Add repository token'];
    host.state.inputs = ['replacement-token'];
    host.state.respond = (_url, headers) => new Response('', {
      status: headers.get('Authorization') === 'Bearer replacement-token' ? 200 : 404
    });

    await assert.rejects(
      host.auth.manageMarketplace({ name: 'private', source: 'https://github.com/ORG/A' }),
      /Injected snapshot rename failure/
    );

    assert.deepEqual([...shared.secrets.values()], ['old-token']);
    assert.deepEqual(JSON.parse(await readFile(join(home, bindingStateFile(authNamespace)), 'utf8')), [binding]);
    host.state.respond = (_url, headers) => new Response('', {
      status: headers.get('Authorization') === 'Bearer old-token' ? 200 : 404
    });
    const [credential] = await host.auth.credentials([repository]);
    assert.equal(credential?.token, 'old-token');
  } finally { await rm(home, { recursive: true, force: true }); }
});

for (const operation of ['save', 'disconnect', 'binding write'] as const) {
  test(`${operation} failure invalidates a lookup that already read a discarded token`, async () => {
    const host = harness();
    const repository = repo('a');
    const bindingsKey = `${authNamespace}.bindings`;
    const [staleSecret, survivingSecret] = ['stale', 'surviving'].map(name => `${authNamespace}.token.${name}`);
    host.values.set(bindingsKey, [
      { repository, secret: staleSecret },
      { repository: { ...repository, path: 'ORG/A' }, secret: survivingSecret }
    ]);
    host.secrets.set(staleSecret, 'stale-token');
    host.secrets.set(survivingSecret, 'surviving-token');
    let startProbe!: () => void, finishProbe!: (response: Response) => void;
    const probeStarted = new Promise<void>(resolve => { startProbe = resolve; });
    const probe = new Promise<Response>(resolve => { finishProbe = resolve; });
    host.state.respond = (_url, headers) => {
      if (headers.get('Authorization') === 'Bearer stale-token') {
        startProbe();
        return probe;
      }
      return new Response('', { status: headers.has('Authorization') ? 200 : 404 });
    };
    const lookup = host.auth.credentials([repository]);
    const lookupRejected = assert.rejects(lookup, /authentication cancelled or changed/i);
    await probeStarted;

    const deleteSecret = host.context.secrets.delete;
    const updateState = host.context.globalState.update;
    const failure = new Error('Storage unavailable');
    let startFailure!: () => void, finishFailure!: () => void;
    const failureStarted = new Promise<void>(resolve => { startFailure = resolve; });
    const failMutation = new Promise<void>(resolve => { finishFailure = resolve; });
    const rejectMutation = async () => {
      startFailure();
      await failMutation;
      throw failure;
    };
    host.context.secrets.delete = async key => {
      if (operation !== 'binding write' && key === survivingSecret) await rejectMutation();
      await deleteSecret(key);
    };
    host.context.globalState.update = async (key, value) => {
      if (operation === 'binding write' && key === bindingsKey) await rejectMutation();
      await updateState(key, value);
    };
    host.state.picks = [operation === 'disconnect' ? 'Remove saved authentication' : 'Add repository token'];
    host.state.inputs = ['replacement-token'];
    const mutation = host.auth.manageMarketplace({ name: 'private', source: 'https://github.com/ORG/A' }).then(
      () => ({ value: true }),
      error => ({ error: error as Error })
    );
    await failureStarted;
    finishProbe(new Response('', { status: 200 }));
    await new Promise<void>(resolve => setImmediate(resolve));
    host.context.secrets.delete = deleteSecret;
    host.context.globalState.update = updateState;
    finishFailure();
    const [mutationResult] = await Promise.all([mutation, lookupRejected]);
    assert.equal('error' in mutationResult, operation === 'binding write');
    if (operation !== 'binding write') {
      await waitFor(() => host.state.warnings.length > 0, 'cleanup failure should be reported separately');
    }

    assert.equal(host.secrets.has(staleSecret), operation === 'binding write');
    const expectedSecrets = operation === 'binding write' ? ['replacement-token', 'stale-token', 'surviving-token'] :
      operation === 'save' ? ['replacement-token', 'surviving-token'] : ['surviving-token'];
    if (operation !== 'binding write') {
      await waitFor(() => host.secrets.size === expectedSecrets.length, 'cleanup attempt should finish');
    }
    assert.deepEqual([...host.secrets.values()].sort(), expectedSecrets);
    if (operation === 'binding write') {
      const persisted = await readBindingSnapshot(join(host.shared.globalStorageUri.fsPath, bindingStateFile(authNamespace)));
      const [binding] = persisted.bindings;
      assert.equal(binding?.secret && host.secrets.get(binding.secret), 'replacement-token');
    } else if (operation === 'disconnect') {
      assert.equal((await host.auth.knownRepositories()).length, 0);
    } else {
      const [credential] = await host.auth.credentials([repository]);
      assert.equal(credential?.token, 'replacement-token');
    }
  });
}

test('automatic account fallback reconciles namespaced legacy tokens without invalidating selection', async () => {
  const host = harness();
  const repository = repo('a');
  const expiredSecret = `${authNamespace}.token.legacy-expired`;
  host.values.set(`${authNamespace}.bindings`, [
    { repository, secret: expiredSecret },
    { repository: { ...repository, path: 'ORG/A' }, account: 'one' }
  ]);
  host.secrets.set(expiredSecret, 'expired-token');
  host.state.respond = (_url, headers) => new Response('', {
    status: headers.get('Authorization') === 'Bearer token-one' ? 200 : 404
  });
  const generation = host.auth.generation;

  const [credential] = await host.auth.credentials([repository]);

  assert.equal(credential?.token, 'token-one');
  assert.equal(host.auth.generation, generation);
  await waitFor(() => host.secrets.size === 0, 'expired legacy token should be cleaned up');
  assert.equal(host.secrets.size, 0);
  const [knownRepository] = await host.auth.knownRepositories();
  assert.equal(knownRepository?.path, repository.path);
});

test('saving a credential preserves bindings written during asynchronous secret cleanup', async () => {
  const host = harness();
  const firstRepository = repo('a'), secondRepository = repo('b');
  const expiredSecret = `${authNamespace}.token.legacy-expired`;
  host.values.set(`${authNamespace}.bindings`, [{ repository: firstRepository, secret: expiredSecret }]);
  host.secrets.set(expiredSecret, 'expired-token');
  host.state.respond = (_url, headers) => new Response('', {
    status: headers.get('Authorization') === 'Bearer token-two' ? 200 : 404
  });
  const deletion = pauseSecretDelete(host, expiredSecret);
  const firstSelection = host.auth.credentials([firstRepository]);
  await deletion.deleting;

  try {
    const [credential] = await host.auth.credentials([secondRepository]);
    assert.equal(credential?.token, 'token-two');
  } finally {
    deletion.release();
  }
  const [credential] = await firstSelection;

  assert.equal(credential?.token, 'token-two');
  assert.equal((await host.auth.knownRepositories()).map(repository => repository.path).sort().join(','), 'org/a,org/b');
});

test('disconnect preserves bindings written during asynchronous secret cleanup', async () => {
  const host = harness();
  const firstRepository = repo('a'), secondRepository = repo('b');
  const expiredSecret = `${authNamespace}.token.legacy-expired`;
  host.values.set(`${authNamespace}.bindings`, [{ repository: firstRepository, secret: expiredSecret }]);
  host.secrets.set(expiredSecret, 'expired-token');
  host.state.respond = (_url, headers) => new Response('', {
    status: headers.get('Authorization') === 'Bearer token-two' ? 200 : 404
  });
  host.state.picks = ['Remove saved authentication'];
  const deletion = pauseSecretDelete(host, expiredSecret);
  const disconnect = host.auth.manageMarketplace({ name: 'private', source: 'https://github.com/ORG/A' });
  await deletion.deleting;

  try {
    const [credential] = await host.auth.credentials([secondRepository]);
    assert.equal(credential?.token, 'token-two');
  } finally {
    deletion.release();
  }
  await disconnect;

  assert.equal((await host.auth.knownRepositories()).map(repository => repository.path).join(','), 'org/b');
});

test('reconnect is preserved when automatic selection is cleaning up an expired token', async () => {
  const host = harness();
  const repository = repo('a');
  const expiredSecret = `${authNamespace}.token.legacy-expired`;
  host.values.set(`${authNamespace}.bindings`, [{ repository, secret: expiredSecret }]);
  host.secrets.set(expiredSecret, 'expired-token');
  host.state.respond = (_url, headers) => new Response('', {
    status: ['Bearer token-two', 'Bearer replacement-token'].includes(headers.get('Authorization') ?? '') ? 200 : 404
  });
  const deletion = pauseSecretDelete(host, expiredSecret);
  const selection = host.auth.credentials([repository]).then(
    value => ({ value }),
    error => ({ error: error as Error })
  );
  await deletion.deleting;

  host.state.picks = ['Add repository token'];
  host.state.inputs = ['replacement-token'];
  const tokenStored = waitForSecretStore(host, 'replacement-token');
  const reconnect = host.auth.manageMarketplace({ name: 'private', source: 'https://github.com/ORG/A' });
  try { await tokenStored; }
  finally { deletion.release(); }
  const selectionResult = await selection;
  await reconnect;

  if ('error' in selectionResult) {
    assert.match(selectionResult.error.message, /authentication cancelled or changed/i);
  }
  assert.deepEqual([...host.secrets.values()], ['replacement-token']);
  assert.equal((await host.auth.marketplaceAuthentication({ name: 'private', source: 'https://github.com/ORG/A' }))?.status, 'token');
});

test('reconnect invalidates queued selections before releasing its mutation lock', async () => {
  const host = harness();
  const repository = repo('a');
  const oldSecret = `${authNamespace}.token.legacy-current`;
  host.values.set(`${authNamespace}.bindings`, [{ repository, secret: oldSecret }]);
  host.secrets.set(oldSecret, 'old-token');
  host.state.respond = (_url, headers) => new Response('', {
    status: ['Bearer old-token', 'Bearer replacement-token'].includes(headers.get('Authorization') ?? '') ? 200 : 404
  });
  host.state.picks = ['Add repository token'];
  host.state.inputs = ['replacement-token'];
  const deletion = pauseSecretDelete(host, oldSecret);
  const reconnect = host.auth.manageMarketplace({ name: 'private', source: 'https://github.com/ORG/A' });
  await deletion.deleting;

  let probeReplacementToken!: () => void, oldTokenProbes = 0;
  const replacementProbeSeen = new Promise<void>(resolve => { probeReplacementToken = resolve; });
  host.state.respond = (_url, headers) => {
    if (headers.get('Authorization') === 'Bearer old-token') oldTokenProbes++;
    if (headers.get('Authorization') === 'Bearer replacement-token') probeReplacementToken();
    return new Response('', {
      status: ['Bearer old-token', 'Bearer replacement-token'].includes(headers.get('Authorization') ?? '') ? 200 : 404
    });
  };
  const selection = host.auth.credentials([repository]).then(
    value => ({ value }),
    error => ({ error: error as Error })
  );
  await replacementProbeSeen;
  await new Promise<void>(resolve => setImmediate(resolve));
  deletion.release();
  await reconnect;
  const selectionResult = await selection;

  if ('error' in selectionResult) {
    assert.match(selectionResult.error.message, /authentication cancelled or changed/i);
  }
  assert.equal(oldTokenProbes, 0);
  assert.deepEqual([...host.secrets.values()], ['replacement-token']);
  assert.equal((await host.auth.marketplaceAuthentication({ name: 'private', source: 'https://github.com/ORG/A' }))?.status, 'token');
});

test('disconnect is not overwritten by automatic selection cleaning an expired token', async () => {
  const host = harness();
  const repository = repo('a');
  const expiredSecret = `${authNamespace}.token.legacy-expired`;
  host.values.set(`${authNamespace}.bindings`, [{ repository, secret: expiredSecret }]);
  host.secrets.set(expiredSecret, 'expired-token');
  host.state.respond = (_url, headers) => new Response('', {
    status: headers.get('Authorization') === 'Bearer token-two' ? 200 : 404
  });
  host.state.picks = ['Remove saved authentication'];
  const deletion = pauseSecretDelete(host, expiredSecret);
  const selection = host.auth.credentials([repository]).then(
    value => ({ value }),
    error => ({ error: error as Error })
  );
  await deletion.deleting;

  const disconnect = host.auth.manageMarketplace({ name: 'private', source: 'https://github.com/ORG/A' });
  while (!host.state.shownChoices.length) await new Promise<void>(resolve => setImmediate(resolve));
  await Promise.resolve();
  deletion.release();
  const selectionResult = await selection;
  await disconnect;

  if ('error' in selectionResult) {
    assert.match(selectionResult.error.message, /authentication cancelled or changed/i);
  }
  assert.equal((await host.auth.knownRepositories()).length, 0);
  assert.equal(host.secrets.size, 0);
});

test('reconnect survives a same-repository disconnect waiting for secret cleanup', async () => {
  const host = harness();
  const repository = repo('a');
  const expiredSecret = `${authNamespace}.token.legacy-expired`;
  host.values.set(`${authNamespace}.bindings`, [{ repository, secret: expiredSecret }]);
  host.secrets.set(expiredSecret, 'expired-token');
  host.state.respond = (_url, headers) => new Response('', {
    status: headers.get('Authorization') === 'Bearer replacement-token' ? 200 : 404
  });
  host.state.picks = ['Remove saved authentication', 'Add repository token'];
  const deletion = pauseSecretDelete(host, expiredSecret);
  const disconnect = host.auth.manageMarketplace({ name: 'private', source: 'https://github.com/ORG/A' });
  await deletion.deleting;

  host.state.inputs = ['replacement-token'];
  const tokenStored = waitForSecretStore(host, 'replacement-token');
  const reconnect = host.auth.manageMarketplace({ name: 'private', source: 'https://github.com/ORG/A' });
  try { await tokenStored; }
  finally { deletion.release(); }
  await Promise.all([disconnect, reconnect]);

  assert.deepEqual([...host.secrets.values()], ['replacement-token']);
  assert.equal((await host.auth.marketplaceAuthentication({ name: 'private', source: 'https://github.com/ORG/A' }))?.status, 'token');
});

test('two repositories in one organization select different Accounts using repository-root probes', async () => {
  const host = harness();
  const generation = host.auth.generation;
  let changes = 0;
  host.auth.onDidChange(() => { changes++; });
  host.state.respond = (url, headers) => {
    const token = headers.get('Authorization');
    return new Response('', { status: (url.endsWith('/a') ? token === 'Bearer token-one' : token === 'Bearer token-two') ? 200 : 404 });
  };
  const credentials = await host.auth.credentials([repo('a'), repo('b'), repo('a')]);
  assert.deepEqual(Array.from(credentials, item => item.token), ['token-one', 'token-two']);
  assert.equal((await host.auth.knownRepositories()).length, 2);
  assert.equal(host.auth.generation, generation);
  assert.equal(changes, 0);
  assert.ok(host.calls.every(call => call.options.silent === true && !call.options.createIfNone && call.options.account));
  assert.ok([...host.values.values()].every(value => !JSON.stringify(value).includes('token-')));
  const count = host.requests.length;
  await host.auth.credentials([repo('b')]);
  assert.equal(host.requests[count].headers.get('Authorization'), 'Bearer token-two');
});

test('permission denial and unavailable silent consent rotate to the next authorized account', async () => {
  const host = harness();
  host.state.respond = (_url, headers) => new Response('', { status: headers.get('Authorization') === 'Bearer token-two' ? 200 : headers.has('Authorization') ? 403 : 401 });
  assert.equal((await host.auth.credentials([repo('a')]))[0].token, 'token-two');
  host.state.tokens.delete('one');
  assert.equal((await host.auth.credentials([repo('b')]))[0].token, 'token-two');
  assert.ok(host.calls.every(call => call.options.silent));
});

test('an SSO challenge on one account does not hide a later authorized account', async () => {
  const host = harness();
  host.state.respond = (_url, headers) => {
    if (headers.get('Authorization') === 'Bearer token-one') {
      return new Response('', {
        status: 403, headers: { 'x-github-sso': 'required; url=https://github.com/orgs/org/sso?authorization_request=opaque-request' }
      });
    }
    return new Response('', { status: headers.get('Authorization') === 'Bearer token-two' ? 200 : 404 });
  };
  assert.equal((await host.auth.credentials([repo('private')]))[0].token, 'token-two');
});

test('bound account is verified first without looking up sessions for other accounts', async () => {
  const host = harness();
  host.state.accounts = [{ id: 'one', label: 'One' }, { id: 'two', label: 'Two' }, { id: 'three', label: 'Three' }];
  host.state.tokens.set('three', 'token-three');
  host.state.respond = (_url, headers) => new Response('', { status: headers.get('Authorization') === 'Bearer token-two' ? 200 : 404 });
  await host.auth.credentials([repo('a')]);
  host.calls.length = 0;
  host.requests.length = 0;
  assert.equal((await host.auth.credentials([repo('a')]))[0].token, 'token-two');
  assert.deepEqual(host.calls.map(call => call.options.account?.id), ['two']);
  assert.equal(host.requests.length, 1);
});

test('a refresh access pass verifies each repository once and never outlives its pass or generation', async () => {
  const host = harness();
  host.state.respond = (_url, headers) => new Response('', { status: headers.get('Authorization') === 'Bearer token-one' ? 200 : 404 });
  const pass = host.auth.accessPass();
  assert.equal((await host.auth.credentials([repo('a')], undefined, pass))[0].token, 'token-one');
  const requests = host.requests.length, calls = host.calls.length;
  assert.equal((await host.auth.credentials([repo('a')], undefined, pass))[0].token, 'token-one');
  assert.equal(host.requests.length, requests);
  assert.equal(host.calls.length, calls);
  await host.auth.credentials([repo('a')]);
  assert.equal(host.requests.length, requests + 1);
  await host.auth.credentials([repo('a')], undefined, host.auth.accessPass());
  assert.equal(host.requests.length, requests + 2);
  host.auth.invalidate();
  await host.auth.credentials([repo('a')], undefined, pass);
  assert.equal(host.requests.length, requests + 3);
});

test('a definitively private repository skips repeated anonymous probes but rechecks before failing', async () => {
  const host = harness();
  host.state.accounts = [];
  let allowed = false;
  host.state.respond = () => new Response('', { status: allowed ? 200 : 404 });
  assert.equal((await host.auth.credentials([repo('a')])).length, 0);
  assert.equal(host.requests.length, 1);
  assert.equal((await host.auth.credentials([repo('a')])).length, 0);
  assert.equal(host.requests.length, 1);
  host.state.accounts = [{ id: 'one', label: 'One' }];
  allowed = true;
  host.state.respond = (_url, headers) => new Response('', { status: headers.has('Authorization') ? 404 : 200 });
  assert.equal((await host.auth.credentials([repo('a')])).length, 0);
  assert.deepEqual(host.requests.slice(1).map(request => request.headers.has('Authorization')), [true, false]);
  host.auth.invalidate();
  host.state.accounts = [];
  host.state.respond = () => new Response('', { status: 404 });
  await host.auth.credentials([repo('a')]);
  assert.equal(host.requests.length, 4);
});

test('repository picker offers registered and project marketplaces and known repositories without network discovery', async () => {
  const host = harness();
  host.state.respond = (_url, headers) => new Response('', { status: headers.has('Authorization') ? 200 : 404 });
  await host.auth.credentials([repo('known')]);
  host.requests.length = 0;
  host.state.registered = [
    { name: 'catalog', source: 'https://github.com/org/catalog.git' },
    { name: 'other', source: 'org/other' },
    { name: 'json', source: 'https://example.test/marketplace.json' },
    { name: 'private', source: 'https://github.com/NTT-EMEAL-COPILOT-IBIOL/sdlc-plugins', ref: 'main', projectDeclared: true },
    { name: 'local', source: '/tmp/local-marketplace', projectDeclared: true }
  ];
  host.state.picks.push('Connect GitHub account', 'https://github.com/NTT-EMEAL-COPILOT-IBIOL/sdlc-plugins');
  await host.auth.manage();
  const choices = host.state.shownChoices[1];
  assert.deepEqual(choices, [
    'https://github.com/org/known', 'https://github.com/org/catalog', 'https://github.com/org/other',
    'https://github.com/NTT-EMEAL-COPILOT-IBIOL/sdlc-plugins', 'Enter another repository...'
  ]);
  assert.equal(host.requests.length, 1, 'Only the chosen credential is probed');
  assert.equal(host.requests[0].url, 'https://api.github.com/repos/NTT-EMEAL-COPILOT-IBIOL/sdlc-plugins');
  assert.equal(host.state.warnings.length, 0);
  assert.equal(host.state.inputs.length, 0);
});

test('repository picker cancellation never requests credentials or probes access', async () => {
  const host = harness();
  host.state.registered = [{ name: 'catalog', source: 'org/catalog' }];
  host.state.picks.push('Add repository token', undefined);
  await host.auth.manage();
  assert.equal(host.requests.length, 0);
  assert.equal(host.calls.length, 0);
  assert.equal(host.secrets.size, 0);
});

test('repository picker discovers remote dependencies but excludes local lockfile identities', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-auth-picker-'));
  try {
    await writeFile(join(home, 'apm.yml'), 'dependencies:\n  apm:\n    - org/direct/plugins/one#main\n    - plugin@market\n');
    await writeFile(join(home, 'apm.lock.yaml'), JSON.stringify({ dependencies: [
      { host: 'github.com', repo_url: 'org/locked' },
      { source: 'local', repo_url: '_local/plugin', local_path: '/old/plugin' },
      { source: 'local', host: 'github.com', repo_url: 'org/local-copy', local_path: '/old/copy' },
      { host: 'github.com', repo_url: '_local/legacy' }
    ] }));
    const host = harness();
    host.state.picks.push('Connect GitHub account', undefined);
    await host.auth.manage(undefined, home);
    assert.deepEqual(host.state.shownChoices[1], ['https://github.com/org/direct', 'https://github.com/org/locked', 'Enter another repository...']);
    assert.equal(host.requests.length, 0);
    assert.equal(host.calls.length, 0);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('contextual recovery selects the failed repository without another repository prompt', async () => {
  const host = harness();
  host.state.picks.push('Connect GitHub account');
  host.state.respond = (_url, headers) => new Response('', { status: headers.has('Authorization') ? 200 : 404 });
  assert.deepEqual(await host.auth.manage(repo('direct')), repo('direct'));
  assert.equal(host.state.shownChoices.length, 1);
  assert.equal(host.requests[0].url, 'https://api.github.com/repos/org/direct');
  assert.equal(host.calls[0].options.forceNewSession, true);
  assert.equal(host.calls[0].options.createIfNone, undefined);
});

test('cancelled account management does not report successful authentication', async () => {
  const host = harness();
  host.state.picks.push(undefined);
  assert.equal(await host.auth.manage(repo('direct')), undefined);
  assert.equal(host.requests.length, 0);
});

test('ordinary denied account access offers permission and repository-token recovery', async () => {
  const host = harness();
  host.state.picks.push('Connect GitHub account');
  host.state.respond = () => new Response('', { status: 404 });
  await assert.rejects(host.auth.manage(repo('private')), error => {
    assert.match(String(error), /GitHub account "One" cannot access https:\/\/github\.com\/org\/private/);
    assert.match(String(error), /Verify repository membership and permissions/);
    assert.match(String(error), /APM: Manage Repository Accounts.*repository token/);
    assert.equal(Reflect.get(error as object, 'authorizationUrl'), undefined);
    assert.ok(recoveryActions(String(error)).includes('authentication'));
    return true;
  });
});

test('GitHub SSO response preserves its one-hour authorization URL', async () => {
  const host = harness();
  host.state.picks.push('Connect GitHub account');
  const authorizationUrl = 'https://github.com/orgs/org/sso?authorization_request=opaque-request';
  host.state.respond = () => new Response('', {
    status: 403,
    headers: { 'x-github-sso': `required; url=${authorizationUrl}` }
  });
  await assert.rejects(host.auth.manage(repo('private')), error => {
    assert.equal(Reflect.get(error as object, 'authorizationUrl'), authorizationUrl);
    return true;
  });
});

test('notification sign-in connects and verifies the exact repository account', async () => {
  const host = harness();
  host.state.respond = (_url, headers) => new Response('', { status: headers.has('Authorization') ? 200 : 404 });
  await host.auth.connect(repo('private'));
  assert.equal(host.calls.at(-1)?.options.createIfNone, undefined);
  assert.equal(host.calls.at(-1)?.options.clearSessionPreference, undefined);
  assert.equal(host.calls.at(-1)?.options.forceNewSession, true);
  assert.equal(host.requests[0].url, 'https://api.github.com/repos/org/private');
  assert.equal((await host.auth.marketplaceAuthentication({ name: 'private', source: 'org/private' }))?.status, 'account');
});

test('repository picker supports tokens for registered non-GitHub marketplaces', async () => {
  const host = harness();
  host.state.registered = [{ name: 'catalog', source: 'https://gitlab.com/group/catalog' }];
  host.state.picks.push('Add repository token', 'https://gitlab.com/group/catalog');
  host.state.inputs.push('private-pat');
  host.state.respond = (_url, headers) => new Response('', { status: headers.get('PRIVATE-TOKEN') === 'private-pat' ? 200 : 401 });
  await host.auth.manage();
  assert.equal(host.requests.length, 1);
  assert.equal(host.requests[0].url, 'https://gitlab.com/api/v4/projects/group%2Fcatalog');
  assert.equal(host.secrets.size, 1);
});

/** Compares values created in the module's separate realm. */
const same = (actual: unknown, expected: unknown) => assert.equal(JSON.stringify(actual), JSON.stringify(expected));

test('marketplace authentication status reads local bindings without network or secrets', async () => {
  const host = harness();
  const status = (source: string) => host.auth.marketplaceAuthentication({ name: 'm', source });
  same(await status('org/catalog'), { status: 'none', repository: 'https://github.com/org/catalog', provider: 'github', github: true });
  same(await status('https://gitlab.com/group/catalog'), { status: 'none', repository: 'https://gitlab.com/group/catalog', provider: 'gitlab', github: false });
  same(await status('git@git.example.test:team/catalog.git'), { status: 'host', host: 'https://git.example.test' });
  same(await status('git.example.test/team/catalog'), { status: 'host', host: 'https://git.example.test' });
  assert.equal(await status('https://example.test/marketplace.json'), undefined);
  assert.equal(await status('/tmp/local-marketplace'), undefined);
  assert.equal(await status('https://user:secret@git.example.test/team/catalog'), undefined);
  host.state.respond = (_url, headers) => new Response('', { status: headers.has('Authorization') ? 200 : 404 });
  host.state.picks.push('Connect GitHub account');
  await host.auth.manage(repo('catalog'));
  host.state.picks.push('Add repository token');
  host.state.inputs.push('pat');
  await host.auth.manage(repo('tokened'));
  const requests = host.requests.length;
  same(await status('org/catalog'), { status: 'account', repository: 'https://github.com/org/catalog', provider: 'github', account: 'One' });
  same(await status('https://github.com/org/tokened.git'), { status: 'token', repository: 'https://github.com/org/tokened', provider: 'github', github: true });
  assert.equal(host.requests.length, requests);
});

test('explicit marketplace access checks probe fresh access without prompting or CLI fallback', async () => {
  const host = harness();
  const marketplace = { name: 'team', source: 'org/team' };
  host.state.respond = () => new Response('', { status: 200 });
  assert.match(await host.auth.checkMarketplaceAccess(marketplace), /anonymous/);
  assert.match(await host.auth.checkMarketplaceAccess(marketplace), /anonymous/);
  const anonymous = await host.auth.marketplaceAuthentication(marketplace);
  assert.ok(anonymous && anonymous.status !== 'host' && anonymous.checked?.via === 'anonymous');
  assert.equal(host.requests.length, 2);
  host.state.respond = (_url, headers) => new Response('', { status: headers.get('Authorization') === 'Bearer token-two' ? 200 : 404 });
  assert.match(await host.auth.checkMarketplaceAccess(marketplace), /account: Two/);
  const checked = await host.auth.marketplaceAuthentication(marketplace);
  assert.ok(checked && checked.status === 'none' && checked.checked?.via === 'account: Two');
  assert.equal((await host.auth.knownRepositories()).length, 0, 'Checking access must not save an account binding');
  assert.ok(host.calls.every(call => call.options.silent && !call.options.createIfNone));
  host.auth.invalidate();
  const invalidated = await host.auth.marketplaceAuthentication(marketplace);
  assert.ok(invalidated && invalidated.status !== 'host' && !invalidated.checked);
  await host.auth.checkMarketplaceAccess(marketplace);
  host.state.tokens.clear();
  await assert.rejects(host.auth.checkMarketplaceAccess(marketplace), /No authorized account/);
  const failed = await host.auth.marketplaceAuthentication(marketplace);
  assert.ok(failed && failed.status !== 'host' && !failed.checked);
  await assert.rejects(host.auth.checkMarketplaceAccess({ name: 'external', source: 'https://unknown.example/org/team' }), /Approve/);
  await assert.rejects(host.auth.checkMarketplaceAccess({ name: 'local', source: '/tmp/catalog' }), /supported repository/);
  host.state.trusted = false;
  await assert.rejects(host.auth.checkMarketplaceAccess(marketplace), /Trust/);
});

test('checking marketplace access does not replace a saved account when another account succeeds', async () => {
  const host = harness();
  const marketplace = { name: 'team', source: 'org/team' };
  host.state.respond = (_url, headers) => new Response('', { status: headers.get('Authorization') === 'Bearer token-one' ? 200 : 404 });
  host.state.picks.push('Connect GitHub account');
  await host.auth.manageMarketplace(marketplace);
  host.state.respond = (_url, headers) => new Response('', { status: headers.get('Authorization') === 'Bearer token-two' ? 200 : 404 });
  assert.match(await host.auth.checkMarketplaceAccess(marketplace), /account: Two/);
  const status = await host.auth.marketplaceAuthentication(marketplace);
  assert.ok(status && status.status === 'account' && status.account === 'One' && status.checked?.via === 'account: Two');
});

test('marketplace authentication offers repository-specific actions and removes only its binding', async () => {
  const host = harness();
  host.state.respond = (_url, headers) => new Response('', { status: headers.has('Authorization') || headers.has('PRIVATE-TOKEN') ? 200 : 404 });
  host.state.picks.push('Add repository token');
  host.state.inputs.push('pat');
  await host.auth.manageMarketplace({ name: 'gitlab', source: 'https://gitlab.com/group/catalog' });
  assert.deepEqual(host.state.shownChoices[0], ['Add repository token']);
  assert.equal(host.secrets.size, 1);
  host.state.picks.push('Connect GitHub account');
  await host.auth.manageMarketplace({ name: 'other', source: 'org/other' });
  host.state.picks.push('Remove saved authentication');
  await host.auth.manageMarketplace({ name: 'gitlab', source: 'https://gitlab.com/group/catalog' });
  assert.deepEqual(host.state.shownChoices.at(-1), ['Add repository token', 'Remove saved authentication']);
  await waitFor(() => host.secrets.size === 0, 'removed marketplace token should be cleaned up');
  assert.equal(host.secrets.size, 0);
  same((await host.auth.knownRepositories()).map(item => `${item.origin}/${item.path}`), ['https://github.com/org/other']);
  await assert.rejects(host.auth.manageMarketplace({ name: 'local', source: '/tmp/local-marketplace' }), /without repository authentication/);
});

test('marketplace on an unapproved host approves only that origin', async () => {
  const host = harness();
  host.state.picks.push('gitlab');
  await host.auth.manageMarketplace({ name: 'team', source: 'https://git.example.test/team/catalog' });
  assert.deepEqual(host.state.shownChoices[0], ['github', 'gitlab', 'azure']);
  same(host.auth.hosts().at(-1), { origin: 'https://git.example.test', provider: 'gitlab' });
  same(await host.auth.marketplaceAuthentication({ name: 'team', source: 'https://git.example.test/team/catalog' }),
    { status: 'none', repository: 'https://git.example.test/team/catalog', provider: 'gitlab', github: false });
  assert.equal(host.requests.length, 0);
});

test('custom host approval can be reviewed and revoked without losing dormant credentials', async () => {
  const host = harness();
  const marketplace = { name: 'team', source: 'https://git.example.test/team/catalog' };
  host.state.picks.push('gitlab');
  await host.auth.manageMarketplace(marketplace);
  host.state.respond = (_url, headers) => new Response('', { status: headers.has('PRIVATE-TOKEN') || headers.has('Authorization') ? 200 : 404 });
  host.state.picks.push('Add repository token');
  host.state.inputs.push('custom-token');
  await host.auth.manageMarketplace(marketplace);
  host.state.picks.push('Manage approved hosts', 'https://github.com');
  await host.auth.manage();
  assert.ok(host.auth.hosts().some(item => item.origin === 'https://github.com'), 'Built-in hosts remain available');
  host.state.picks.push('Manage approved hosts', 'https://git.example.test');
  await host.auth.manage();
  assert.ok(host.auth.hosts().some(item => item.origin === 'https://git.example.test'), 'Cancellation keeps approval');
  host.state.warningChoice = 'Revoke approval';
  host.state.picks.push('Manage approved hosts', 'https://git.example.test');
  await host.auth.manage();
  assert.match(host.state.warnings.at(-1)!, /bindings and tokens remain/);
  assert.equal((await host.auth.marketplaceAuthentication(marketplace))?.status, 'host');
  const requests = host.requests.length;
  await assert.rejects(host.auth.credentials([{ origin: 'https://git.example.test', path: 'team/catalog', provider: 'gitlab' }]), /approved repository host/);
  assert.equal(host.requests.length, requests);
  assert.equal(host.secrets.size, 1);
  host.state.picks.push('Add repository token');
  host.state.inputs.push('other-token');
  await host.auth.manage(repo('other'));
  host.state.picks.push('gitlab');
  await host.auth.manageMarketplace(marketplace);
  assert.equal((await host.auth.marketplaceAuthentication(marketplace))?.status, 'token');
  assert.equal(host.secrets.size, 2);
});

test('private marketplace credentials rotate on expiry and recover after reauthorization', async () => {
  const host = harness();
  await marketplaceFixture('org/a', async home => {
    host.state.respond = (_url, headers) => {
      const token = headers.get('Authorization');
      return new Response('', { status: token === 'Bearer token-one' || token === 'Bearer token-two' ? 200 : 404 });
    };
    const args = ['marketplace', 'update', 'intelligentium'];
    assert.equal((await cliEnvironment(host.auth, args, home, home)).GITHUB_APM_PAT, 'token-one');
    host.state.tokens.set('one', 'expired');
    assert.equal((await cliEnvironment(host.auth, args, home, home)).GITHUB_APM_PAT, 'token-two');
    host.state.tokens.set('two', 'expired');
    await assert.rejects(cliEnvironment(host.auth, args, home, home), error => {
      assert.match(String(error), /APM: Manage Repository Accounts/);
      assert.ok(recoveryActions(String(error)).includes('authentication'));
      return true;
    });
    host.state.tokens.set('one', 'token-one');
    host.auth.invalidate();
    assert.equal((await cliEnvironment(host.auth, args, home, home)).GITHUB_APM_PAT, 'token-one');
  });
});

test('direct private subdirectory installs select another authorized account after expiry', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-private-auth-'));
  try {
    const host = harness();
    host.state.respond = (_url, headers) => {
      const token = headers.get('Authorization');
      return new Response('', { status: token === 'Bearer token-one' || token === 'Bearer token-two' ? 200 : 404 });
    };
    const args = ['install', 'org/a/plugins/private#main'];
    assert.equal((await cliEnvironment(host.auth, args, home, home)).GITHUB_APM_PAT, 'token-one');
    host.state.tokens.set('one', 'expired');
    assert.equal((await cliEnvironment(host.auth, args, home, home)).GITHUB_APM_PAT, 'token-two');
    assert.ok(host.requests.every(request => request.url === 'https://api.github.com/repos/org/a'));
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('MCP server names, option values, and server command arguments do not select credentials or scope', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-mcp-auth-'));
  try {
    const host = harness();
    host.state.respond = () => new Response('', { status: 200 });
    for (const args of [
      ['install', '--mcp', 'org/a', '--transport', 'stdio', '--', 'npx', 'org/b', '-g'],
      ['install', '--mcp', 'remote', '--transport', 'http', '--url', 'https://github.com/org/c'],
      ['install', '--mcp=org/d', '--global']
    ]) assert.deepEqual(await cliEnvironment(host.auth, args, home, home), {}, args.join(' '));
    assert.deepEqual(host.requests, []);
    await writeFile(join(home, 'apm.yml'), 'name: demo\ndependencies:\n  apm: [org/a]\n');
    host.state.respond = (_url, headers) => new Response('', { status: headers.get('Authorization') === 'Bearer token-one' ? 200 : 404 });
    const environment = await cliEnvironment(host.auth, ['install', '--mcp', 'fetch', '--transport', 'stdio', '--', 'srv', '--version'], home, home);
    assert.equal(environment.GITHUB_APM_PAT, 'token-one', 'Server arguments cannot skip credential selection for manifest dependencies');
  } finally { await rm(home, { recursive: true, force: true }); }
});

test('known private metadata uses one authenticated file request and cached read-only probes', async t => {
  const host = harness();
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  host.state.respond = (_url, headers) => new Response('', { status: headers.has('Authorization') ? 200 : 404 });
  await host.auth.credentials([repo('a')]);
  const start = host.requests.length;
  for (let i = 0; i < 10; i++) {
    await host.auth.fetch(`https://api.github.com/repos/org/a/contents/file${i}`, { signal: new AbortController().signal });
  }
  assert.equal(host.requests.length - start, 10, 'Exactly one HTTP request per file, with no anonymous retries or access probes');
  assert.ok(host.requests.slice(start).every(request => request.headers.has('Authorization')));
  now += 5 * 60_000;
  await host.auth.fetch('https://api.github.com/repos/org/a/contents/next');
  assert.equal(host.requests.length - start, 12, 'Read-only probes expire after five minutes');
  const beforeMutation = host.requests.length;
  await host.auth.credentials([repo('a')]);
  assert.equal(host.requests.length - beforeMutation, 1, 'CLI credentials always run a fresh access probe');
  assert.ok(host.requests.at(-1)?.headers.has('Authorization'), 'Known private repositories do not probe the rate-limited anonymous API');
  host.auth.invalidate();
  const beforeInvalidation = host.requests.length;
  await host.auth.fetch('https://api.github.com/repos/org/a/contents/next');
  assert.equal(host.requests.length - beforeInvalidation, 2, 'Account changes invalidate cached access decisions');
});

test('changing a token bypasses cached access decisions and private denials are surfaced', async () => {
  const host = harness();
  host.state.accounts = [host.state.accounts[0]];
  host.state.respond = (_url, headers) => new Response('', { status: headers.has('Authorization') ? 200 : 404 });
  await host.auth.credentials([repo('a')]);
  host.state.tokens.set('one', 'changed-token');
  const count = host.requests.length;
  await host.auth.fetch('https://api.github.com/repos/org/a/contents/next');
  assert.equal(host.requests.length - count, 2, 'Token rotation requires another probe');
  host.state.respond = () => new Response('', { status: 401 });
  await assert.rejects(host.auth.fetch('https://api.github.com/repos/org/a/contents/next'), /access denied/);
});

test('anonymous rate limits use a verified account without persisting an unconfirmed binding', async () => {
  for (const response of [
    () => new Response('', { status: 429 }),
    () => new Response('', { status: 403, headers: { 'x-ratelimit-remaining': '0' } })
  ]) {
    const host = harness();
    host.state.respond = (_url, headers) => headers.has('Authorization') ? new Response('') : response();
    assert.equal((await host.auth.credentials([repo('a')]))[0].token, 'token-one');
    assert.equal(host.requests.length, 2);
    assert.equal(host.requests[0].headers.has('Authorization'), false);
    assert.equal(host.requests[1].headers.get('Authorization'), 'Bearer token-one');
    assert.ok(host.calls.every(call => call.options.silent && !call.options.createIfNone));
    assert.equal((await host.auth.knownRepositories()).length, 0);
    await host.auth.credentials([repo('a')]);
    assert.equal(host.requests.length, 4, 'CLI credential selection always probes access freshly');
  }
});

test('anonymous rate limits use verified credentials for metadata without repeating the anonymous probe', async () => {
  const host = harness();
  host.state.respond = (url, headers) => !headers.has('Authorization')
    ? new Response('', { status: 429, headers: { 'retry-after': '60' } })
    : new Response(url.includes('/contents/') ? 'metadata' : '');
  const url = 'https://api.github.com/repos/org/a/contents/apm.yml';
  assert.equal(await (await host.auth.fetch(url)).text(), 'metadata');
  assert.equal(host.requests.length, 3);
  assert.equal(host.requests[0].url, url);
  assert.equal(host.requests[0].headers.has('Authorization'), false);
  assert.equal(host.requests[1].url, 'https://api.github.com/repos/org/a');
  assert.equal(host.requests[1].headers.get('Authorization'), 'Bearer token-one');
  assert.equal(host.requests[2].url, url);
  assert.equal(host.requests[2].headers.get('Authorization'), 'Bearer token-one');
  assert.ok(host.requests.every(request => request.options.redirect === 'error' && request.options.credentials === 'omit'));
  assert.equal((await host.auth.knownRepositories()).length, 0);
  await host.auth.fetch('https://api.github.com/repos/org/a/contents/README.md');
  assert.equal(host.requests.length, 5, 'The authenticated read-only access probe is reused');
});

test('anonymous rate limits remain explicit when no account can be verified', async () => {
  const reset = Math.floor(Date.now() / 1000) + 3600;
  for (const accounts of [[], [{ id: 'one', label: 'One' }]]) {
    const host = harness();
    host.state.accounts = accounts;
    host.state.respond = (_url, headers) => headers.has('Authorization') ? new Response('', { status: 404 }) :
      new Response('', { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } });
    await assert.rejects(host.auth.credentials([repo('a')]), error => {
      assert.match(String(error), /anonymous requests/i);
      assert.match(String(error), /APM: Manage Repository Accounts/);
      assert.match(String(error), new RegExp(new Date(reset * 1000).toISOString().replaceAll('.', '\\.')));
      assert.ok(recoveryActions(String(error)).includes('authentication'));
      return true;
    });
    assert.equal(host.requests.length, accounts.length + 1);
    assert.equal((await host.auth.knownRepositories()).length, 0);
  }
  const host = harness();
  host.state.accounts = [];
  host.state.respond = () => new Response('', { status: 429 });
  await assert.rejects(host.auth.fetch('https://api.github.com/repos/org/a/contents/apm.yml'), /rate limit.*anonymous/i);
  assert.equal(host.requests.length, 1);
});

test('rate-limit diagnostics honor retry headers and reject invalid reset times', async t => {
  const now = Date.UTC(2030, 0, 1);
  t.mock.method(Date, 'now', () => now);
  const cases: { headers: Record<string, string>; expected: string }[] = [
    { headers: { 'retry-after': '60' }, expected: new Date(now + 60_000).toISOString() },
    { headers: { 'retry-after': new Date(now + 120_000).toUTCString() }, expected: new Date(now + 120_000).toISOString() },
    { headers: { 'retry-after': 'invalid', 'x-ratelimit-reset': String((now + 180_000) / 1000) }, expected: new Date(now + 180_000).toISOString() },
    { headers: { 'x-ratelimit-reset': 'invalid' }, expected: 'after the service limit resets' }
  ];
  for (const { headers, expected } of cases) {
    const host = harness();
    host.state.accounts = [];
    host.state.respond = () => new Response('', { status: 429, headers });
    await assert.rejects(host.auth.credentials([repo('a')]), error => {
      assert.ok(String(error).includes(expected));
      return true;
    });
  }
});

test('authenticated rate limits, service errors and provider errors do not rotate or silently downgrade', async () => {
  for (const response of [
    () => new Response('', { status: 429 }),
    () => new Response('', { status: 403, headers: { 'x-ratelimit-remaining': '0' } })
  ]) {
    const host = harness();
    host.state.respond = (_url, headers) => headers.has('Authorization') ? response() : new Response('', { status: 404 });
    await assert.rejects(host.auth.credentials([repo('a')]), /rate limit.*selected account/i);
    assert.equal(host.requests.length, 2);
    assert.equal(host.requests[1].headers.get('Authorization'), 'Bearer token-one');
  }
  const unavailable = harness();
  unavailable.state.respond = () => new Response('', { status: 503 });
  await assert.rejects(unavailable.auth.credentials([repo('a')]), /unavailable/);
  assert.equal(unavailable.requests.length, 1);
  assert.equal(unavailable.calls.length, 0);
  const host = harness();
  host.state.providerError = new Error('Authentication provider unavailable');
  await assert.rejects(host.auth.credentials([repo('a')]), /provider unavailable/);
  assert.equal(host.requests.length, 1);
});

test('marketplace installation selects a verified account when anonymous GitHub quota is exhausted', async () => {
  await marketplaceFixture('org/a', async home => {
    const host = harness();
    host.state.respond = (_url, headers) => headers.has('Authorization') ? new Response('') :
      new Response('', { status: 403, headers: { 'x-ratelimit-remaining': '0' } });
    const environment = await cliEnvironment(host.auth, ['install', 'agent-authoring@intelligentium'], home, home);
    assert.equal(environment.GITHUB_APM_PAT, 'token-one');
    assert.equal(host.requests.length, 2);
    assert.equal(host.requests[1].headers.get('Authorization'), 'Bearer token-one');
    assert.equal((await host.auth.knownRepositories()).length, 0);
  });
});

test('unverified or mixed-account installs still fail before the APM process starts', async () => {
  await marketplaceFixture('org/b', async home => {
    const host = harness();
    host.state.respond = (url, headers) => {
      const token = headers.get('Authorization');
      if (!token) return new Response('', { status: 429 });
      const expected = url.endsWith('/a') ? 'Bearer token-one' : 'Bearer token-two';
      return new Response('', { status: token === expected ? 200 : 404 });
    };
    const client = new ApmClient({ executable: join(home, 'must-not-start'), cwd: home, home,
      environment: (args, cwd, signal) => cliEnvironment(host.auth, args, cwd, home, signal) });
    await assert.rejects(client.execute(['install', 'agent-authoring@intelligentium']), /cannot safely route/);
    assert.equal(host.requests.length, 5);
  });
  await marketplaceFixture('org/a', async home => {
    const host = harness();
    host.state.accounts = [];
    host.state.respond = () => new Response('', { status: 429 });
    const client = new ApmClient({ executable: join(home, 'must-not-start'), cwd: home, home,
      environment: (args, cwd, signal) => cliEnvironment(host.auth, args, cwd, home, signal) });
    await assert.rejects(client.execute(['install', 'agent-authoring@intelligentium']), /rate limit.*anonymous/i);
    assert.equal(host.requests.length, 1);
  });
});

test('public access is first and missing files do not rotate authorized accounts', async () => {
  const host = harness();
  host.state.respond = (url, headers) => new Response('', { status: url.endsWith('/contents/missing') ? 404 : headers.has('Authorization') ? 200 : 401 });
  const response = await host.auth.fetch('https://api.github.com/repos/org/a/contents/missing', { headers: { Authorization: 'unsafe', Cookie: 'unsafe', Accept: 'application/json' } });
  assert.equal(response.status, 404);
  assert.equal(host.requests[0].headers.get('Authorization'), null);
  assert.equal(host.requests[0].headers.get('Cookie'), null);
  assert.equal(host.requests.at(-1)?.headers.get('Authorization'), 'Bearer token-one');
  assert.ok(host.requests.every(request => request.headers.get('Authorization') !== 'Bearer token-two'));
  assert.ok(host.requests.every(request => request.options.redirect === 'error' && request.options.credentials === 'omit'));
  const publicHost = harness();
  publicHost.state.respond = () => new Response('public');
  await publicHost.auth.fetch('https://api.github.com/repos/org/a');
  assert.equal(publicHost.calls.length, 0);
});

test('guards reject arbitrary URLs, methods, unapproved hosts and untrusted workspaces before credentials', async () => {
  const host = harness();
  for (const url of ['https://evil.test/repos/org/a', 'https://api.github.com/repos/org/a/issues',
    'https://user@api.github.com/repos/org/a', 'https://api.github.com/repos/org/a/../b',
    'https://api.github.com/repos/org/a/%2e%2e/b', 'https://api.github.com.evil.test/repos/org/a']) {
    await assert.rejects(host.auth.fetch(url), /approved repository/);
  }
  await assert.rejects(host.auth.fetch('https://api.github.com/repos/org/a', { method: 'POST' }), /read-only/);
  await assert.rejects(host.auth.credentials([{ ...repo('a'), origin: 'https://enterprise.test' }]), /approved repository/);
  assert.equal(host.requests.length, 0);
  host.state.trusted = false;
  await assert.rejects(host.auth.credentials([repo('a')]), /Trust this workspace/);
  await assert.rejects(host.auth.fetch('https://api.github.com/repos/org/a'), /Trust this workspace/);
  assert.equal(host.calls.length, 0);
});

test('cancellation and invalidation during session lookup prevent authenticated probes', async () => {
  for (const mode of ['abort', 'invalidate', 'dispose']) {
    const host = harness();
    let release!: () => void;
    host.state.sessionWait = new Promise<void>(resolve => { release = resolve; });
    const controller = new AbortController();
    const operation = host.auth.credentials([repo('a')], controller.signal);
    while (!host.calls.length) await new Promise(resolve => setImmediate(resolve));
    if (mode === 'abort') controller.abort();
    else if (mode === 'invalidate') host.auth.invalidate();
    else host.auth.dispose();
    release();
    await assert.rejects(operation, /cancelled or changed/);
    assert.equal(host.requests.length, 1);
  }
});

test('enterprise Accounts are never requested for a different configured enterprise origin', async () => {
  const host = harness();
  host.state.picks.push('Approve repository host', 'github');
  host.state.inputs.push('https://enterprise.test');
  await host.auth.manage();
  host.state.enterprise = 'https://other-enterprise.test';
  assert.equal((await host.auth.credentials([{ ...repo('a'), origin: 'https://enterprise.test' }])).length, 0);
  assert.equal(host.calls.length, 0);
  host.state.enterprise = 'https://enterprise.test';
  host.state.respond = (_url, headers) => new Response('', { status: headers.has('Authorization') ? 200 : 404 });
  await host.auth.credentials([{ ...repo('a'), origin: 'https://enterprise.test' }]);
  assert.ok(host.calls.every(call => call.provider === 'github-enterprise'));
});

test('private enterprise metadata uses a repository-specific account without changing generation', async () => {
  const host = harness();
  host.state.picks.push('Approve repository host', 'github');
  host.state.inputs.push('https://enterprise.test');
  await host.auth.manage();
  host.state.enterprise = 'https://enterprise.test';
  const generation = host.auth.generation;
  let changes = 0;
  host.auth.onDidChange(() => { changes++; });
  host.state.respond = (url, headers) => {
    const repository = url.includes('/repos/org/a') ? 'a' : 'b';
    const expected = repository === 'a' ? 'Bearer token-one' : 'Bearer token-two';
    const authorized = headers.get('Authorization') === expected;
    return new Response(authorized ? `private-${repository}` : '', { status: authorized ? 200 : 404 });
  };
  const a = await host.auth.fetch('https://enterprise.test/api/v3/repos/org/a/contents/apm.yml');
  const b = await host.auth.fetch('https://enterprise.test/api/v3/repos/org/b/contents/apm.yml');
  assert.equal(await a.text(), 'private-a');
  assert.equal(await b.text(), 'private-b');
  assert.equal(host.auth.generation, generation);
  assert.equal(changes, 0);
  assert.ok(host.calls.every(call => call.provider === 'github-enterprise' && call.options.silent === true));
  const authenticatedFiles = host.requests.filter(request => request.url.includes('/contents/') && request.headers.has('Authorization'));
  assert.equal(authenticatedFiles.length, 2);
  assert.equal(authenticatedFiles[0].headers.get('Authorization'), 'Bearer token-one');
  assert.equal(authenticatedFiles[1].headers.get('Authorization'), 'Bearer token-two');
  assert.ok(host.requests.every(request => request.url.startsWith('https://enterprise.test/api/v3/repos/org/')));
  const credentials = await host.auth.credentials([
    { ...repo('a'), origin: 'https://enterprise.test' },
    { ...repo('b'), origin: 'https://enterprise.test' }
  ]);
  assert.deepEqual(Array.from(credentials, item => item.scheme), ['bearer', 'bearer']);
  assert.equal(host.auth.generation, generation);
});

test('enterprise cloud credentials are routed only to the approved tenant API', async () => {
  const host = harness();
  host.state.picks.push('Approve repository host', 'github');
  host.state.inputs.push('https://company.ghe.com');
  await host.auth.manage();
  host.state.enterprise = 'https://company.ghe.com';
  host.state.respond = (_url, headers) => new Response('private', { status: headers.has('Authorization') ? 200 : 404 });
  const response = await host.auth.fetch('https://api.company.ghe.com/repos/org/a/contents/apm.yml');
  assert.equal(await response.text(), 'private');
  assert.ok(host.requests.every(request => request.url.startsWith('https://api.company.ghe.com/repos/org/a')));
  assert.equal(host.requests.at(-1)?.headers.get('Authorization'), 'Bearer token-one');
  const count = host.requests.length;
  await assert.rejects(host.auth.fetch('https://api.other.ghe.com/repos/org/a/contents/apm.yml'), /approved repository/);
  assert.equal(host.requests.length, count);
});

test('repository PATs stay in SecretStorage, expire explicitly, and are deleted only by native management', async () => {
  const host = harness();
  const repository: Repository = { provider: 'gitlab', origin: 'https://gitlab.com', path: 'group/repo' };
  host.state.picks.push('Add repository token', 'Enter another repository...');
  host.state.inputs.push('https://gitlab.com/group/repo', 'private-pat');
  host.state.respond = (_url, headers) => new Response('', { status: headers.get('PRIVATE-TOKEN') === 'private-pat' ? 200 : 401 });
  await host.auth.manage();
  assert.equal(host.secrets.size, 1);
  assert.ok([...host.values.values()].every(value => !JSON.stringify(value).includes('private-pat')));
  assert.equal((await host.auth.credentials([repository]))[0].token, 'private-pat');
  host.state.respond = () => new Response('', { status: 401 });
  await assert.rejects(host.auth.credentials([repository]), /update its token/);
  host.secrets.clear();
  await assert.rejects(host.auth.credentials([repository]), /No authorized account/);
});

test('legacy environment does not choose an arbitrary account when several exist', async () => {
  const host = harness();
  assert.equal(Object.keys(await host.api.githubEnvironment()).length, 0);
  assert.equal(host.calls.length, 0);
});

test('unmanaged repositories without a usable account preserve CLI fallback but metadata stays explicit', async () => {
  const host = harness();
  host.state.accounts = [];
  assert.equal((await host.auth.credentials([repo('a')])).length, 0);
  await assert.rejects(host.auth.fetch('https://api.github.com/repos/org/a/contents/apm.yml'), /No authorized account/);
});

test('secret changes and management notify listeners without exposing credentials', async () => {
  const host = harness();
  let changes = 0;
  const listener = host.auth.onDidChange(() => { changes++; });
  const generation = host.auth.generation;
  host.state.picks.push('Add repository token', 'Enter another repository...');
  host.state.inputs.push('https://dev.azure.com/org/project/_git/repo', 'azure-pat');
  host.state.respond = (_url, headers) => new Response('', { status: headers.has('Authorization') ? 200 : 401 });
  await host.auth.manage();
  assert.ok(host.auth.generation > generation);
  assert.ok(changes >= 1);
  const credentials = await host.auth.credentials([{ provider: 'azure', origin: 'https://dev.azure.com', path: 'org/project/_git/repo' }]);
  assert.equal(credentials[0].scheme, 'basic');
  assert.equal(host.requests.at(-1)?.headers.get('Authorization'), `Basic ${Buffer.from('apm:azure-pat').toString('base64')}`);
  const count = changes;
  listener.dispose();
  host.auth.invalidate();
  assert.equal(changes, count);
});

test('SecretStorage errors propagate rather than pretending a token was saved', async () => {
  const host = harness();
  host.state.picks.push('Add repository token', 'Enter another repository...');
  host.state.inputs.push('https://gitlab.com/group/repo', 'private-pat');
  host.state.respond = () => new Response('');
  host.context.secrets.store = async () => { throw new Error('SecretStorage unavailable'); };
  await assert.rejects(host.auth.manage(), /SecretStorage unavailable/);
  assert.equal((await host.auth.knownRepositories()).length, 0);
});
