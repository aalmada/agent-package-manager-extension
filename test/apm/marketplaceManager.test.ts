import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { buildSync } from 'esbuild';
import type { MarketplaceManager, MarketplaceRegistrationError } from '../../src/marketplaceManager';
import type { Marketplace, Scope } from '../../src/apm/types';
import { declaredMarketplaces } from '../../src/config/projectMarketplaces';

const source = buildSync({
  entryPoints: ['src/marketplaceManager.ts'], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode']
}).outputFiles[0].text;
const nodeRequire = createRequire(resolve('test/apm/marketplaceManager.test.ts'));

interface Input {
  title: string;
  value?: string;
  validateInput?: (value: string) => string | undefined;
}

function harness(projects: Scope[], registrations: Marketplace[] = []) {
  const state = {
    selected: projects[0], folders: [...projects], registrations, inputs: [] as (string | undefined)[],
    onInput: undefined as ((input: Input) => void) | undefined,
    onPick: undefined as (() => void) | undefined,
    onWarning: undefined as (() => void) | undefined,
    onRegistryRead: undefined as (() => void) | undefined,
    onApplyEdit: undefined as (() => void) | undefined,
    onSupports: undefined as (() => Promise<void>) | undefined,
    onExecute: undefined as ((args: string[]) => Promise<void>) | undefined,
    dropPath: false,
    cancelExecute: false,
    failExecute: false,
    executeStderr: 'authentication required',
    failExecuteSources: new Set<string>()
  };
  const prompts: Input[] = [], warnings: string[] = [], commands: string[][] = [], registryCommands: string[][] = [];
  const authenticated: Marketplace[] = [], checked: Marketplace[] = [];
  const documents = new Map<string, { setText(text: string): void }>();
  const vscode = {
    Uri: { file: (fsPath: string) => ({ scheme: 'file', fsPath }) },
    Range: class {},
    WorkspaceEdit: class {
      changes: { uri: { fsPath: string }; text: string }[] = [];
      replace(uri: { fsPath: string }, _range: object, text: string) { this.changes.push({ uri, text }); }
    },
    ProgressLocation: { Notification: 1 },
    workspace: {
      isTrusted: true,
      get workspaceFolders() { return state.folders.map(project => ({ uri: { scheme: 'file', fsPath: project.path } })); },
      openTextDocument: async (uri: { fsPath: string }) => {
        let text = await readFile(uri.fsPath, 'utf8');
        const document = {
          isDirty: false, getText: () => text, positionAt: (offset: number) => offset,
          setText: (next: string) => { text = next; },
          save: async () => { await writeFile(uri.fsPath, text); return true; }
        };
        documents.set(uri.fsPath, document);
        return document;
      },
      applyEdit: async (edit: { changes: { uri: { fsPath: string }; text: string }[] }) => {
        for (const change of edit.changes) documents.get(change.uri.fsPath)!.setText(change.text);
        state.onApplyEdit?.();
        return true;
      }
    },
    window: {
      showQuickPick: async (items: { scope: string }[]) => { state.onPick?.(); return items.find(item => item.scope === 'project'); },
      showInputBox: async (input: Input) => {
        prompts.push(input);
        state.onInput?.(input);
        const value = state.inputs.shift();
        if (value !== undefined) assert.equal(input.validateInput?.(value), undefined);
        return value;
      },
      showWarningMessage: async (message: string, action: string) => {
        warnings.push(message); state.onWarning?.(); return action;
      },
      showInformationMessage: async () => undefined,
      withProgress: async (_options: object, operation: () => Promise<void>) => operation()
    }
  };
  const client = {
    getMarketplaces: async () => { state.onRegistryRead?.(); return state.registrations; },
    getCommandMarketplaces: async (args: readonly string[]) => {
      registryCommands.push([...args]);
      state.onRegistryRead?.();
      return state.registrations;
    },
    supports: async () => { await state.onSupports?.(); return true; },
    execute: async (args: string[]) => {
      commands.push(args);
      await state.onExecute?.(args);
      if (state.failExecute || state.failExecuteSources.has(args[2])) return { stdout: '', stderr: state.executeStderr, exitCode: 1 };
      const option = (name: string) => args[args.indexOf(name) + 1];
      if (args[0] === 'marketplace' && args[1] === 'add') {
        const name = option('--name');
        const source = args[2];
        if (name && source) {
          state.registrations = [...state.registrations.filter(entry => entry.name !== name),
            { name, source, ref: args.includes('--ref') ? option('--ref') : 'main',
              ...(args.includes('--path') ? { path: option('--path') } : {}) }];
        }
        if (!args.includes('--yes')) return { stdout: 'ok', stderr: '', exitCode: 0 };
      }
      state.registrations = state.registrations.map(entry => ({
        ...entry,
        ...(args.includes('--ref') ? { ref: option('--ref') } : {}),
        ...(args.includes('--path') ? { path: state.dropPath ? 'marketplace.json' : option('--path') } : {})
      }));
      return { stdout: 'ok', stderr: '', exitCode: 0 };
    }
  };
  const outcomes: unknown[] = [];
  const host = {
    home: projects[0].path, project: () => state.selected, client: () => client,
    execute: async (_title: string, args: string[]) => {
      const result = await client.execute(args);
      return {
        ...result,
        command: `apm ${args.join(' ')}`,
        scope: 'User',
        status: state.cancelExecute ? 'cancelled' as const :
          result.exitCode === 0 ? 'success' as const : 'failed' as const,
        ...(state.cancelExecute ? { error: 'APM operation cancelled.' } : {})
      };
    },
    showResult: async (_title: string, outcome: unknown) => { outcomes.push(outcome); },
    serialize: async (operation: () => Promise<void>) => operation(),
    log() {}, changed() {},
    authenticate: async (marketplace: Marketplace) => { authenticated.push(marketplace); },
    checkAccess: async (marketplace: Marketplace) => { checked.push(marketplace); },
    accounts: async () => {}
  };
  const module: { exports: Record<string, unknown> } = { exports: {} };
  runInNewContext(source, {
    module, exports: module.exports, require: (id: string) => id === 'vscode' ? vscode : nodeRequire(id),
    process, Buffer, console, setTimeout, clearTimeout, AbortController, URL
  });
  const constructor = module.exports.MarketplaceManager;
  if (typeof constructor !== 'function') throw new Error('MarketplaceManager was not exported.');
  const manager = Reflect.construct(constructor, [host]) as MarketplaceManager;
  return { manager, state, prompts, warnings, commands, registryCommands, authenticated, checked, outcomes };
}

test('project authentication and access checks use the effective marketplace source', async () => {
  const { root, first, second } = await projects();
  const previous = process.env.GITHUB_HOST;
  process.env.GITHUB_HOST = 'git.enterprise.test';
  try {
    const h = harness([first, second]);
    await h.manager.run('auth', 'project', 'team');
    await h.manager.run('checkAccess', 'project', 'team');
    for (const marketplace of [h.authenticated[0], h.checked[0]]) {
      assert.equal(marketplace.source, 'https://git.enterprise.test/acme/catalog');
      assert.equal(marketplace.host, 'git.enterprise.test');
      assert.equal(marketplace.ref, 'v1');
    }
  } finally {
    if (previous === undefined) delete process.env.GITHUB_HOST; else process.env.GITHUB_HOST = previous;
    await rm(root, { recursive: true, force: true });
  }
});

async function projects() {
  const root = await mkdtemp(join(tmpdir(), 'apm-marketplace-manager-'));
  const first: Scope = { kind: 'workspace', label: 'first', path: join(root, 'first') };
  const second: Scope = { kind: 'workspace', label: 'second', path: join(root, 'second') };
  await Promise.all([mkdir(first.path), mkdir(second.path)]);
  const text = 'name: project\nmarketplaces:\n  - name: team\n    source: acme/catalog#v1 # pinned\n';
  await Promise.all([writeFile(join(first.path, 'apm.yml'), text), writeFile(join(second.path, 'apm.yml'), text)]);
  return { root, first, second, text };
}

test('project removal stays in the confirmed project and refuses a closed folder', async () => {
  for (const close of [false, true]) {
    const { root, first, second, text } = await projects();
    try {
      const h = harness([first, second]);
      h.state.onWarning = () => {
        h.state.selected = second;
        if (close) h.state.folders = [second];
      };
      if (close) await assert.rejects(h.manager.run('remove', 'project', 'team'), /original marketplace project is no longer open/i);
      else await h.manager.run('remove', 'project', 'team');
      assert.match(h.warnings[0], /first\/apm\.yml/);
      assert.equal(await readFile(join(second.path, 'apm.yml'), 'utf8'), text);
      const firstText = await readFile(join(first.path, 'apm.yml'), 'utf8');
      if (close) assert.equal(firstText, text);
      else assert.deepEqual(declaredMarketplaces(firstText, root), []);
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test('a project closed while applying an edit is not saved', async () => {
  const { root, first, second, text } = await projects();
  try {
    const h = harness([first, second]);
    h.state.onApplyEdit = () => { h.state.folders = [second]; };
    await assert.rejects(h.manager.run('remove', 'project', 'team'), /original marketplace project is no longer open/i);
    assert.equal(await readFile(join(first.path, 'apm.yml'), 'utf8'), text);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('adding or copying a marketplace retains the originally selected project', async () => {
  for (const action of ['add', 'copy'] as const) {
    const { root, first, second, text } = await projects();
    try {
      const h = harness([first, second], [{ name: 'other', source: 'https://github.com/acme/other', ref: 'main' }]);
      if (action === 'add') {
        h.state.onPick = () => { h.state.selected = second; };
        h.state.inputs = ['acme/other', 'other', ''];
        await h.manager.run('add');
      } else {
        h.state.onRegistryRead = () => { h.state.selected = second; };
        await h.manager.run('copy', 'user', 'other');
      }
      assert.equal(await readFile(join(second.path, 'apm.yml'), 'utf8'), text);
      const entries = declaredMarketplaces(await readFile(join(first.path, 'apm.yml'), 'utf8'), root);
      assert.deepEqual(entries.map(entry => entry.name), ['team', 'other']);
    } finally { await rm(root, { recursive: true, force: true }); }
  }
});

test('changing an inline project ref displays it and edits the captured project', async () => {
  const { root, first, second, text } = await projects();
  try {
    const h = harness([first, second]);
    h.state.inputs = ['v2'];
    h.state.onInput = input => { assert.equal(input.value, 'v1'); h.state.selected = second; };
    await h.manager.run('ref', 'project', 'team');
    assert.equal(await readFile(join(second.path, 'apm.yml'), 'utf8'), text);
    const edited = await readFile(join(first.path, 'apm.yml'), 'utf8');
    assert.deepEqual(declaredMarketplaces(edited, root), [{ name: 'team', source: 'acme/catalog', ref: 'v2' }]);
    assert.match(edited, /source: acme\/catalog # pinned/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('user marketplace removal verifies registry state before reporting success', async () => {
  const { root, first, second } = await projects();
  try {
    const h = harness([first, second], [
      { name: 'central', source: 'https://github.com/acme/catalog', ref: 'main' }
    ]);
    await assert.rejects(h.manager.run('remove', 'user', 'central'), /Could not remove marketplace central/);
    assert.equal((h.outcomes[0] as { status: string }).status, 'failed');
    assert.match((h.outcomes[0] as { error: string }).error, /still registered/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('user marketplace removal preserves cancelled execution outcomes', async () => {
  const { root, first, second } = await projects();
  try {
    const h = harness([first, second], [
      { name: 'central', source: 'https://github.com/acme/catalog', ref: 'main' }
    ]);
    h.state.cancelExecute = true;
    await assert.rejects(h.manager.run('remove', 'user', 'central'), /Could not remove marketplace central/);
    assert.equal((h.outcomes[0] as { status: string }).status, 'cancelled');
    assert.equal((h.outcomes[0] as { error: string }).error, 'APM operation cancelled.');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('changing a user ref preserves and verifies its registered catalog path', async () => {
  const { root, first, second } = await projects();
  try {
    for (const dropPath of [false, true]) {
      const h = harness([first, second], [{ name: 'team', source: 'https://github.com/acme/catalog', ref: 'v1', path: 'catalogs/custom.json' }]);
      h.state.inputs = ['v2']; h.state.dropPath = dropPath;
      if (dropPath) await assert.rejects(h.manager.run('ref', 'user', 'team'), /Could not register marketplace/);
      else await h.manager.run('ref', 'user', 'team');
      assert.equal((h.outcomes[0] as { command: string }).command,
        'apm marketplace add https://github.com/acme/catalog --name team --ref v2 --path catalogs/custom.json --yes');
      assert.deepEqual(Array.from(h.commands[0]), [
        'marketplace', 'add', 'https://github.com/acme/catalog', '--name', 'team', '--ref', 'v2', '--path', 'catalogs/custom.json', '--yes'
      ]);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('successful sign-in retries a failed user marketplace registration', async () => {
  const { root, first, second } = await projects();
  try {
    const h = harness([first, second]);
    h.state.failExecute = true;
    h.state.inputs = ['https://github.com/acme/private', 'private', ''];
    await assert.rejects(h.manager.run('add', 'user'), error => {
      const failure = error as MarketplaceRegistrationError;
      assert.equal(failure.name, 'MarketplaceRegistrationError');
      assert.equal(failure.marketplace.source, 'https://github.com/acme/private');
      assert.equal(typeof failure.registrationId, 'number');
      assert.match(failure.message, /Could not register marketplace "private"/);
      return true;
    });
    assert.equal(h.commands.length, 1);
    const recovery = h.manager.pendingRegistration([]);
    assert.ok(recovery);
    assert.deepEqual(JSON.parse(JSON.stringify(recovery.repository)), {
      provider: 'github', origin: 'https://github.com', path: 'acme/private'
    });
    h.state.failExecute = false;
    assert.equal(await h.manager.retryPendingUserRegistration(recovery), true);
    assert.equal(h.commands.length, 2);
    assert.deepEqual(h.registryCommands, [
      ['marketplace', 'list'], ['marketplace', 'add', 'https://github.com/acme/private', '--name', 'private'],
      ['marketplace', 'add', 'https://github.com/acme/private', '--name', 'private']
    ]);
    assert.ok(h.state.registrations.some(entry => entry.name === 'private'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('marketplace recovery qualifies shorthand with GITHUB_HOST', async () => {
  const previous = process.env.GITHUB_HOST;
  process.env.GITHUB_HOST = 'github.enterprise.test';
  const { root, first, second } = await projects();
  try {
    const h = harness([first, second]);
    h.state.failExecute = true;
    h.state.inputs = ['acme/private', 'private', ''];
    await assert.rejects(h.manager.run('add', 'user'), /Could not register marketplace "private"/);
    const hosts = [{ origin: 'https://github.enterprise.test', provider: 'github' as const }];
    const recovery = h.manager.pendingRegistration(hosts);
    assert.deepEqual(JSON.parse(JSON.stringify(recovery?.repository)), {
      provider: 'github', origin: 'https://github.enterprise.test', path: 'acme/private'
    });
    assert.equal(await h.manager.retryPendingUserRegistration({ ...recovery!, id: recovery!.id + 1 }), false);
  } finally {
    if (previous === undefined) delete process.env.GITHUB_HOST; else process.env.GITHUB_HOST = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test('failed registration keeps recovery for missing private marketplace manifests', async () => {
  const { root, first, second } = await projects();
  try {
    const h = harness([first, second]);
    h.state.failExecute = true;
    h.state.executeStderr = "No marketplace.json found in 'acme/private'";
    h.state.inputs = ['acme/private', 'private', ''];
    await assert.rejects(h.manager.run('add', 'user'), /No marketplace\.json found/);
    assert.ok(h.manager.pendingRegistration([]));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('registration errors preserve explicit SSO recovery data', async () => {
  const { root, first, second } = await projects();
  try {
    const h = harness([first, second]);
    h.state.inputs = ['https://github.com/acme/private', 'private', ''];
    h.state.onExecute = async () => {
      const error = new Error('SSO authorization required') as Error & {
        repository: { provider: 'github'; origin: string; path: string }; authorizationUrl: string
      };
      error.name = 'RepositorySsoAuthorizationError';
      error.repository = { provider: 'github', origin: 'https://github.com', path: 'acme/private' };
      error.authorizationUrl = 'https://github.com/orgs/acme/sso?authorization_request=opaque-request';
      throw error;
    };
    await assert.rejects(h.manager.run('add', 'user'), error => {
      const failure = error as MarketplaceRegistrationError;
      assert.equal(failure.authorizationUrl, 'https://github.com/orgs/acme/sso?authorization_request=opaque-request');
      assert.equal(failure.authenticationRepository?.path, 'acme/private');
      return true;
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a successful newer registration supersedes stale recovery for the same name', async () => {
  const { root, first, second } = await projects();
  try {
    const h = harness([first, second]);
    h.state.failExecute = true;
    h.state.inputs = ['https://github.com/acme/private', 'private', 'v2'];
    await assert.rejects(h.manager.run('add', 'user'), /Could not register marketplace "private"/);
    const stale = h.manager.pendingRegistration([]);
    assert.ok(stale);
    h.state.failExecute = false;
    h.state.inputs = ['https://github.com/acme/private', 'private', 'v3'];
    await h.manager.run('add', 'user');
    assert.equal(await h.manager.retryPendingUserRegistration(stale), false);
    assert.equal(h.manager.pendingRegistration([]), undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('retry revalidates superseded recovery after capability probes', async () => {
  const { root, first, second } = await projects();
  let probe!: () => void, release!: () => void;
  const probing = new Promise<void>(resolve => { probe = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const h = harness([first, second], [{ name: 'private', source: 'https://github.com/acme/private', ref: 'v1' }]);
    h.state.failExecute = true;
    h.state.inputs = ['v2'];
    await assert.rejects(h.manager.run('ref', 'user', 'private'), /Could not register marketplace "private"/);
    const stale = h.manager.pendingRegistration([]);
    assert.ok(stale);

    h.state.onSupports = async () => { probe(); await gate; };
    h.state.failExecute = false;
    const retry = h.manager.retryPendingUserRegistration(stale);
    await probing;
    h.state.onSupports = undefined;
    h.state.inputs = ['v3'];
    await h.manager.run('ref', 'user', 'private');
    release();
    assert.equal(await retry, false);
    assert.equal(h.commands.filter(args => args.includes('v2')).length, 1, 'The stale retry must not rerun v2');
    assert.equal(h.commands.filter(args => args.includes('v3')).length, 1);
  } finally {
    release();
    await rm(root, { recursive: true, force: true });
  }
});

test('a later pending registration is not cleared by an earlier successful registration', async () => {
  const { root, first, second } = await projects();
  let start!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const h = harness([first, second]);
    h.state.onExecute = async args => {
      if (args[2] !== 'https://github.com/acme/first') return;
      start();
      await gate;
    };
    h.state.inputs = ['https://github.com/acme/first', 'first', ''];
    const firstRun = h.manager.run('add', 'user');
    await started;
    h.state.failExecuteSources.add('https://github.com/acme/second');
    h.state.inputs = ['https://github.com/acme/second', 'second', ''];
    await assert.rejects(h.manager.run('add', 'user'), /Could not register marketplace "second"/);
    release();
    await firstRun;
    const recovery = h.manager.pendingRegistration([]);
    assert.equal(recovery?.repository.path, 'acme/second');
  } finally {
    release();
    await rm(root, { recursive: true, force: true });
  }
});
