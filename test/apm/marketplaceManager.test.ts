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
    dropPath: false,
    failExecute: false,
    failPreflight: false
  };
  const prompts: Input[] = [], warnings: string[] = [], commands: string[][] = [];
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
    supports: async () => true,
    execute: async (args: string[]) => {
      commands.push(args);
      if (state.failExecute) return { stdout: '', stderr: 'authentication required', exitCode: 1 };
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
  const host = {
    home: projects[0].path, project: () => state.selected, client: () => client,
    serialize: async (operation: () => Promise<void>) => operation(),
    log() {}, changed() {},
    authenticate: async (marketplace: Marketplace) => { authenticated.push(marketplace); },
    checkAccess: async (marketplace: Marketplace) => { checked.push(marketplace); },
    preflight: async () => { if (state.failPreflight) throw new Error('No authorized account can access this repository.'); },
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
  return { manager, state, prompts, warnings, commands, authenticated, checked };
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

test('changing a user ref preserves and verifies its registered catalog path', async () => {
  const { root, first, second } = await projects();
  try {
    for (const dropPath of [false, true]) {
      const h = harness([first, second], [{ name: 'team', source: 'https://github.com/acme/catalog', ref: 'v1', path: 'catalogs/custom.json' }]);
      h.state.inputs = ['v2']; h.state.dropPath = dropPath;
      if (dropPath) await assert.rejects(h.manager.run('ref', 'user', 'team'), /Could not register marketplace/);
      else await h.manager.run('ref', 'user', 'team');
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
      assert.match(failure.message, /Could not register marketplace "private"/);
      return true;
    });
    assert.equal(h.commands.length, 1);
    h.state.failExecute = false;
    await h.manager.retryPendingRegistration();
    assert.equal(h.commands.length, 2);
    assert.ok(h.state.registrations.some(entry => entry.name === 'private'));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('project marketplace add preflights authentication and retries its declaration', async () => {
  const { root, first } = await projects();
  try {
    const h = harness([first]);
    h.state.failPreflight = true;
    h.state.inputs = ['https://github.com/acme/private', 'private', ''];
    await assert.rejects(h.manager.run('add', 'project'), error => {
      const failure = error as MarketplaceRegistrationError;
      assert.equal(failure.marketplace.source, 'https://github.com/acme/private');
      assert.match(failure.message, /No authorized account/);
      return true;
    });
    assert.equal(declaredMarketplaces(await readFile(join(first.path, 'apm.yml'), 'utf8'), root).length, 1);
    h.state.failPreflight = false;
    await h.manager.retryPendingRegistration();
    const declarations = declaredMarketplaces(await readFile(join(first.path, 'apm.yml'), 'utf8'), root);
    assert.deepEqual(declarations.map(entry => entry.name), ['team', 'private']);
  } finally { await rm(root, { recursive: true, force: true }); }
});
