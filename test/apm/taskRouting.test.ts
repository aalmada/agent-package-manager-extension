import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { runInNewContext } from 'node:vm';
import { buildSync } from 'esbuild';
import type { Message, PackageSection, State } from '../../src/protocol';
import type { PackageAction } from '../../src/apm/actions';
import type { Marketplace, PackageItem, Probe, Scope, UpdateRow } from '../../src/apm/types';
import type { Workflow, CommandRequest } from '../../src/apm/workflows';
import type { PackageInstallUri } from '../../src/packageInstallUri';
import { parseMessage } from '../../src/protocol';
import { withCatalogInfo } from '../../src/apm/packageState';

const bundle = buildSync({
  stdin: { contents: `${readFileSync('src/extension.ts', 'utf8')}\nexport { ApmExtension, ApmError, RepositoryAccessError };\nexport function setActiveExtensionForTest(value: ApmExtension) { activeExtension = value; }`, resolveDir: resolve('src'), loader: 'ts' },
  bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode', 'proper-lockfile', 'cross-spawn', '@modelcontextprotocol/sdk/*']
}).outputFiles[0].text;
const nodeRequire = createRequire(resolve('test/apm/taskRouting.test.ts'));
class ProcessExecution {
  constructor(readonly executable: string, readonly args: string[], readonly options: { cwd: string; env?: Record<string, string> }) {}
}
class Task {
  constructor(readonly definition: object, readonly scope: unknown, readonly name: string, readonly source: string, readonly execution: ProcessExecution) {}
}
interface Execution { task: Task; terminate(): void }
interface Panel { mode: 'native' | 'details' | 'browser' | 'gallery'; gallery?: boolean; panel?: unknown; extra: Partial<State>; item?: PackageItem; scope?: Scope; controller?: AbortController;
  detailsController?: AbortController; detailsRequest?: number; retry?: () => Promise<void>; authenticationRepository?: { provider: 'github' | 'gitlab' | 'azure'; origin: string; path: string };
  marketplaceRegistration?: { id: number; repository: { provider: 'github' | 'gitlab' | 'azure'; origin: string; path: string } };
  authorizationUrl?: string }
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
interface Harness {
  toggleSection(section: PackageSection): Promise<void>;
  state: State;
  broadcast(): void;
  updateBadge(): void;
  signIn(repository?: unknown, recovery?: unknown): Promise<void>;
  manageAccounts(repository?: unknown, scope?: Scope, recovery?: unknown): Promise<unknown>;
  refresh(): Promise<void>;
  refreshAll(): Promise<void>;
  scheduleRefresh(): void;
  refreshCatalog(client: (marketplace: Marketplace) => unknown, marketplaces: Marketplace[],
    onProgress?: unknown, prune?: boolean): Promise<{ items: PackageItem[]; errors: string[] }>;
  refreshProbe(client: unknown, scope: Scope): Promise<Probe>;
  refreshUpdates(client: unknown, scope: Scope, installed: PackageItem[], previous: PackageItem[]): Promise<{ items: PackageItem[]; checkedAt?: string; error?: string }>;
  authenticationChanged(): void;
  report(error: unknown, context?: Panel): void;
  panels: Map<string, Panel>;
  epoch: number;
  runCommand(message: CommandRequest, context: Panel): Promise<void>;
  handle(message: Message, context: Panel): Promise<void>;
  dispose(): void;
  packageAction(action: PackageAction, context: Panel, scopeChosen?: boolean): Promise<void>;
  workflow(workflow: Workflow, uri?: unknown, scope?: Scope): Promise<void>;
  installPackage(scope?: Scope, preview?: boolean, fixed?: boolean, development?: boolean): Promise<void>;
  installPackageFromUri(uri: PackageInstallUri): Promise<void>;
  showTargets(context?: Panel): Promise<void>;
  refreshPackageDetails(): Promise<void>;
  copyPackageReference(): Promise<void>;
  copyPackageInstallLink(): Promise<void>;
  showResultOutput(): void;
  copyResult(target?: unknown): Promise<void>;
  copyResultCommand(target?: unknown): Promise<void>;
  rerunResult(target?: unknown): Promise<void>;
  reviewExecutableTrust(): Promise<void>;
  manageExecutableTrust(): Promise<void>;
  marketplaceHealth(): Promise<void>;
  discoverMcpServers(): Promise<void>;
  installMcpServer(): Promise<void>;
  restoreDependencies(frozen: boolean, scope?: Scope): Promise<void>;
  lifecycleWorkflows(): Promise<void>;
  dependencyReports(): Promise<void>;
  auditWithOptions(): Promise<void>;
  auditFile(target?: unknown): Promise<void>;
  stripHiddenCharacters(target?: unknown): Promise<void>;
  refreshDependencyTree(scope?: Scope): Promise<void>;
  explainDependency(target?: unknown, scope?: Scope): Promise<void>;
  findDependencyFile(target?: unknown): Promise<void>;
  moreActions(): Promise<void>;
  compareDuplicateSkills(): Promise<void>;
  openPackageBrowser(): Promise<void>;
  resolvePackageBrowser(panel: object): void;
  setup(): Promise<void>;
}

function harness(options: { failStart?: boolean; finishDuringStart?: boolean; finishExitCode?: number; trusted?: boolean; root?: string;
  home?: string;
  cancelConfirmation?: boolean; confirmInformation?: boolean; onConfirmation?: () => Promise<void>; onSerialize?: () => Promise<void>;
  errorChoice?: string; errorWait?: Promise<void>;
  inputs?: (string | undefined)[]; picks?: (number | number[] | undefined)[]; scriptsEnabled?: boolean;
  scriptsEnabledByRoot?: Record<string, boolean>; token?: string;
  installed?: PackageItem[];
  catalog?: PackageItem[];
  marketplaces?: Marketplace[];
  registeredMarketplaces?: Marketplace[];
  registryReads?: Marketplace[][];
  tasks?: { definition: { workflow: string; script?: string }; scope: { uri: { fsPath: string } } }[];
  output?: (args: string[]) => { stdout: string; stderr: string; exitCode: number };
  supported?: boolean; rejectWithResult?: boolean;
  waitForVersions?: boolean; versionRef?: string;
  savePath?: string;
  activeFile?: string;
  scope?: Scope } = {}) {
  const processListeners = new Set<(event: { execution: Execution; exitCode?: number }) => void>();
  const endListeners = new Set<(event: { execution: Execution }) => void>();
  const executions: Execution[] = [], argv: string[][] = [], messages: Partial<State>[] = [];
  const confirmations: string[] = [];
  const confirmationDetails: string[] = [];
  const errors: string[] = [];
  const errorActions: string[][] = [];
  const progressLocations: unknown[] = [];
  const progressMessages: string[] = [];
  const pickers: { title: string; items: readonly { label: string }[] }[] = [];
  const prompts: string[] = [], inputValues: (string | undefined)[] = [], notices: string[] = [], previews: { title: string; content: string }[] = [];
  const previewStatuses: string[] = [], previewCommands: string[] = [], opened: string[] = [], commands: string[] = [];
  const externals: string[] = [];
  const outputFocus: (boolean | undefined)[] = [];
  const clipboard: string[] = [];
  const choices: { title: string; labels: string[]; details: (string | undefined)[] }[] = [];
  const tabGroups = { activeTabGroup: { activeTab: undefined as { input: unknown } | undefined },
    onDidChangeTabs: () => ({ dispose() {} }) };
  const executionScopes: (Scope | undefined)[] = [];
  const contexts = new Map<string, unknown>();
  const saved = new Map<string, unknown>();
  const inputs = [...options.inputs ?? []], picks = [...options.picks ?? []];
  let registryRead = 0;
  const root = options.root ?? '/project';
  const executionInputs: (readonly string[] | undefined)[] = [];
  const capabilityChecks: { command: string[]; flags: string[] }[] = [];
  const registryCommands: string[][] = [];
  let serializations = 0, refreshes = 0, terminations = 0;
  const finish = (execution: Execution, exitCode?: number) => {
    for (const listener of [...processListeners]) listener({ execution, exitCode });
    for (const listener of [...endListeners]) listener({ execution });
  };
  const subscribe = <T>(listeners: Set<(event: T) => void>, listener: (event: T) => void) => {
    listeners.add(listener);
    return { dispose: () => { listeners.delete(listener); } };
  };
  const vscode = {
    authentication: { getSession: async () => options.token ? { accessToken: options.token } : undefined },
    env: {
      remoteName: undefined,
      uriScheme: 'vscode',
      clipboard: { writeText: async (text: string) => { clipboard.push(text); } },
      openExternal: async (uri: { toString(): string }) => { externals.push(uri.toString()); return true; }
    },
    TreeItem: class { contextValue?: string; constructor(readonly label: string, readonly collapsibleState: number) {} },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1 },
    TabInputCustom: class { constructor(readonly uri: { scheme: string }, readonly viewType: string) {} },
    commands: { executeCommand: async (id: string, key?: string, value?: unknown) => {
      commands.push(id);
      if (id === 'setContext' && key) contexts.set(key, value);
    } },
    Task, ProcessExecution, TaskScope: { Project: 1, User: 2 }, ViewColumn: { Active: 1 },
    TaskRevealKind: { Always: 1 }, TaskPanelKind: { Dedicated: 2 }, ProgressLocation: { Notification: 1 },
    QuickPickItemKind: { Separator: -1 },
    Uri: class {
      private constructor(readonly scheme: string, readonly fsPath: string) {}
      toString() { return `${this.scheme}:${this.fsPath}`; }
      static file(path: string) { return new this('file', path); }
      static from(value: { scheme: string; path: string }) { return new this(value.scheme, value.path); }
      static parse(value: string) { return { toString: () => value, scheme: new URL(value).protocol.slice(0, -1) }; }
    },
    FileType: { File: 1 },
    workspace: {
      isTrusted: options.trusted !== false,
      workspaceFolders: [root, '/other'].map(path => ({ uri: { scheme: 'file', fsPath: path } })),
      fs: { stat: async () => ({ type: 1 }) },
      getConfiguration: (_section?: string, resource?: { fsPath: string }) => ({
        get: (key: string) => key === 'tasks.includeScripts'
          ? (resource && options.scriptsEnabledByRoot?.[resource.fsPath]) ?? options.scriptsEnabled ?? false : 'apm'
      }),
      getWorkspaceFolder: () => ({ name: 'project', uri: { fsPath: root } }),
      openTextDocument: async (uri: { fsPath: string }) => { opened.push(uri.fsPath); return { uri, getText: () => readFileSync(uri.fsPath, 'utf8') }; }
    },
    window: {
      tabGroups,
      activeTextEditor: options.activeFile
        ? { document: { uri: { scheme: 'file', fsPath: options.activeFile } } }
        : undefined,
      createWebviewPanel: () => assert.fail('Native commands must never create a Tools webview'),
      showTextDocument: async () => {},
      showInputBox: async (input: { title: string; value?: string; validateInput?: (value: string) => string | undefined }) => {
        prompts.push(input.title);
        inputValues.push(input.value);
        const answer = inputs.shift();
        if (answer !== undefined) assert.equal(input.validateInput?.(answer), undefined);
        return answer;
      },
      showSaveDialog: async (input: { title: string }) => {
        prompts.push(input.title);
        return options.savePath ? { scheme: 'file', fsPath: options.savePath } : undefined;
      },
      showQuickPick: async (items: { label?: string; detail?: string }[], input: { title: string }) => {
        prompts.push(input.title); choices.push({ title: input.title, labels: Array.from(items, item => item.label ?? ''), details: Array.from(items, item => item.detail) });
        const index = picks.shift(); return Array.isArray(index) ? index.map(i => items[i]) : index === undefined ? undefined : items[index];
      },
      showInformationMessage: async (message: string, ...actions: unknown[]) => {
        assert.ok(actions.every(action => typeof action === 'string'), 'Information messages must be non-modal notifications');
        notices.push(message); return options.confirmInformation ? actions[0] : undefined;
      },
      showErrorMessage: async (message: string, ...actions: unknown[]) => {
        assert.ok(actions.every(action => typeof action === 'string'), 'Errors must be non-modal notifications');
        errors.push(message);
        errorActions.push(actions.filter((action): action is string => typeof action === 'string'));
        await options.errorWait;
        return options.errorChoice;
      },
      createQuickPick: () => {
        const picker = {
          title: '', selectedItems: [{ ref: options.versionRef ?? 'v2' }], items: [], value: '', busy: false,
          show() {}, dispose() {},
          onDidAccept: (listener: () => void) => { if (options.waitForVersions) setImmediate(listener); else queueMicrotask(listener); return { dispose() {} }; },
          onDidHide: () => ({ dispose() {} })
        };
        pickers.push(picker); return picker;
      },
      showWarningMessage: async (message: string, ...actions: unknown[]) => {
        assert.ok(actions.every(action => typeof action === 'string'), 'Warnings must be non-modal notifications');
        confirmations.push(message); confirmationDetails.push(message);
        await options.onConfirmation?.();
        return options.cancelConfirmation ? undefined : actions[0];
      },
      withProgress: async (options: { location: unknown }, operation: (progress: object, cancellation: object) => Promise<object>) => {
        progressLocations.push(options.location);
        return operation({ report: (value: { message?: string }) => { if (value.message) progressMessages.push(value.message); } },
          { onCancellationRequested: () => ({ dispose() {} }) });
      }
    },
    tasks: {
      fetchTasks: async () => options.tasks ?? [],
      onDidEndTaskProcess: (listener: (event: { execution: Execution; exitCode?: number }) => void) => subscribe(processListeners, listener),
      onDidEndTask: (listener: (event: { execution: Execution }) => void) => subscribe(endListeners, listener),
      executeTask: async (task: Task) => {
        if (options.failStart) throw new Error('Task launch failed');
        const execution = { task, terminate: () => { terminations++; } };
        executions.push(execution);
        if (options.finishDuringStart) finish(execution, options.finishExitCode ?? 0);
        return execution;
      }
    }
  };
  const module = { exports: { ApmExtension: { prototype: {} } } };
  runInNewContext(bundle, {
    module, exports: module.exports,
    require: (id: string) => id === 'vscode' ? vscode : id === 'node:os' && options.home
      ? { ...nodeRequire(id), homedir: () => options.home } : nodeRequire(id),
    process, Buffer, console, setTimeout, clearTimeout, AbortController, AbortSignal, TextDecoder, URL, URLSearchParams, Date
  });
  const extension: Harness = Object.assign(Object.create(module.exports.ApmExtension.prototype), {
    context: { extension: { id: 'antao-almada.apm-package-manager' }, workspaceState: { get: (_key: string, fallback: unknown) => fallback, update: async (key: string, value: unknown) => { saved.set(key, value); } } },
    output: { appendLine() {}, show: (preserveFocus?: boolean) => { outputFocus.push(preserveFocus); } },
    diagnostics: { clear() {}, begin: (key: string) => ({ key, generation: 0, run: 1 }) },
    state: { scopeKey: `workspace:${root}`, installed: [], catalog: [], marketplaces: options.marketplaces ?? [], scopes: [
      { kind: 'workspace', label: 'project', path: root },
      { kind: 'workspace', label: 'other', path: '/other' },
      { kind: 'global', label: 'User', path: '/home/test/.apm' }
    ] },
    nativeOperations: new Set(), mcpChecks: new Set(), mcpCheckOperations: new Set(), mcpCheckKeys: new Set(), results: new Map(), search: '', refreshNotices: new Set(), readmeNotices: new Set(),
    catalogSnapshots: new Map(), marketplaceRecovery: new Map(), updateSnapshots: new Map(), probeSnapshots: new Map(), walkthroughContext: new Map(),
    authentication: { invalidate() {}, hosts: () => [], accessPass: () => ({ generation: 0, selections: new Map() }) },
    marketplaceManager: { retryPendingUserRegistration: async () => false, pendingRegistration: () => undefined },
    settingsSync: { retry() {}, settled: async () => {} },
    commandEnvironment: async () => options.token ? { GITHUB_APM_PAT: options.token } : {},
    containedFilePath: async (scope: Scope, uri: { scheme: string; fsPath: string }) => {
      const path = relative(scope.path, uri.fsPath);
      if (uri.scheme !== 'file' || !path || path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) {
        throw new Error('Choose a file inside the selected project.');
      }
      return path;
    },
    auditFileIdentity: async (scope: Scope, path: string) => join(scope.path, path),
    allowRemoteImages: () => false,
    showTextResult: async (title: string, content: string, options?: {
      status?: string; result?: { status?: string; command?: string }
    }) => {
      previews.push({ title, content });
      previewStatuses.push(options?.status ?? options?.result?.status ?? '');
      previewCommands.push(options?.result?.command ?? '');
    },
    publishAudit: async () => {},
    loadDetails: async () => {},
    commandTasks: new Map(), queues: new Map(), panels: new Map(), subscriptions: [],
    resultPageActions: new Map(),
    requireTrust: () => { if (options.trusted === false) throw new Error('Trust this workspace'); },
    scope: (panel?: Panel) => panel?.scope ?? options.scope ?? ({ kind: 'workspace', label: 'project', path: root }),
    client: (scope?: Scope) => ({
      home: '/home/test',
      supports: async (command: string[], flags: string[]) => { capabilityChecks.push({ command, flags }); return options.supported !== false; },
      getMarketplaces: async () => options.registryReads?.[registryRead++] ?? options.registeredMarketplaces ?? options.marketplaces ?? [],
      getCommandMarketplaces: async (args: string[]) => {
        registryCommands.push(Array.from(args));
        return options.registryReads?.[registryRead++] ?? options.registeredMarketplaces ?? options.marketplaces ?? [];
      },
      getCatalog: async () => ({ items: options.catalog ?? [], errors: [] }),
      getInstalled: async () => options.installed ?? [],
      getSkillCopies: async () => [],
      execute: async (args: string[], execution?: { inputLines?: readonly string[] }) => {
        argv.push(args); executionInputs.push(execution?.inputLines); executionScopes.push(scope);
        if (options.rejectWithResult) throw Reflect.construct(Reflect.get(module.exports, 'ApmError'), [
          'APM operation cancelled.', { stdout: 'Partial output', stderr: 'Cancelled', exitCode: -1 }
        ]);
        if (execution?.inputLines && args[0] === 'init') {
          const [name, version, description, author] = execution.inputLines;
          await writeFile(join(root, 'apm.yml'), JSON.stringify({ name, version: version || '1.0.0', description: description || 'Detected description', author: author || 'Detected author' }));
        }
        return options.output?.(args) ?? { stdout: args.join(' ') === 'compile --help' ? '  --target TEXT  Values: claude, copilot, cursor.\n  --help' : '', stderr: '', exitCode: 0 };
      }
    }),
    serialize: async <T>(_key: string, operation: () => Promise<T>): Promise<T> => { serializations++; await options.onSerialize?.(); return operation(); },
    send: (panel: Panel) => { messages.push({ ...panel.extra }); },
    scheduleRefresh: () => { refreshes++; }, refresh: async () => { refreshes++; }
  });
  const panel: Panel = { mode: 'native', extra: {} };
  const run = (id: string, commandOptions: Record<string, unknown> = {}) =>
    extension.runCommand({ type: 'command', id, args: {}, options: commandOptions }, panel);
  return {
    extension, panel, run, finish, executions, argv, executionInputs, executionScopes, capabilityChecks, registryCommands, choices, messages, confirmations, confirmationDetails, progressLocations, progressMessages, pickers, prompts, inputValues, notices, errors, errorActions, previews, previewStatuses, previewCommands, opened, commands, contexts, saved, vscode, externals, clipboard, outputFocus, tabGroups,
    setActive: () => (Reflect.get(module.exports, 'setActiveExtensionForTest') as (value: Harness) => void)(extension),
    deactivate: Reflect.get(module.exports, 'deactivate') as () => Promise<void>,
    ApmError: Reflect.get(module.exports, 'ApmError') as new (message: string, result?: { stdout: string; stderr: string; exitCode: number }) => Error,
    RepositoryAccessError: Reflect.get(module.exports, 'RepositoryAccessError') as new (repository: NonNullable<Panel['authenticationRepository']>) => Error,
    counts: () => ({ serializations, refreshes, terminations, processListeners: processListeners.size, endListeners: endListeners.size })
  };
}

function refreshUpdatedScope(host: ReturnType<typeof harness>) {
  Reflect.set(host.extension, 'refresh', async () => {
    const scope = host.executionScopes.at(-1);
    if (!scope) throw new Error('No update scope to refresh');
    const items = host.extension.state.installed.map(item => item.scope?.path === scope.path
      ? { ...item, updateStatus: 'current' as const, updateStale: undefined } : item);
    host.extension.state.installed = items;
    const snapshots: Map<string, unknown> = Reflect.get(host.extension, 'updateSnapshots');
    snapshots.set(`${scope.kind}:${scope.path}`, { at: Date.now(), items: items.filter(item => item.scope?.path === scope.path) });
  });
}

test('direct package authentication errors offer contextual repository management', async () => {
  const h = harness({ errorChoice: 'Manage Repository Accounts' });
  const scope: Scope = { kind: 'workspace', label: 'project', path: '/project' };
  const panel: Panel = { mode: 'details', scope, extra: {}, item: {
    id: 'direct', name: 'direct', source: 'org/repo/plugins/demo#main', marketplace: '', version: '', installed: false
  } };
  let selected: unknown, selectedScope: unknown;
  Reflect.set(h.extension, 'manageAccounts', async (repository: unknown, scope: unknown) => { selected = repository; selectedScope = scope; });
  h.extension.report(new Error('No authorized account can access this repository.'), panel);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(JSON.parse(JSON.stringify(selected)), { provider: 'github', origin: 'https://github.com', path: 'org/repo' });
  assert.equal(selectedScope, scope);
  panel.authenticationRepository = { provider: 'github', origin: 'https://github.com', path: 'other/dependency' };
  h.extension.report(new Error('No authorized account can access a dependency.'), panel);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(selected, panel.authenticationRepository);
});

test('global marketplace authentication failures retain the repository for sign-in retry', async () => {
  const h = harness({ errorChoice: 'Sign in to GitHub' });
  const repository = { provider: 'github' as const, origin: 'https://github.com', path: 'org/private-marketplace' };
  Reflect.set(h.extension, 'marketplaceManager', {
    run: async () => { throw new h.RepositoryAccessError(repository); }
  });
  let selected: unknown;
  Reflect.set(h.extension, 'signIn', async (repository: unknown) => { selected = repository; });
  const panel: Panel = { mode: 'gallery', gallery: true, extra: {} };
  await assert.rejects(h.extension.handle({ type: 'marketplace', action: 'add', scope: 'user' }, panel), /No authorized account/);
  assert.deepEqual(panel.authenticationRepository, repository);
  h.extension.report(new Error(`No authorized account can access ${repository.origin}/${repository.path}.`), panel);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(selected, repository);
  assert.equal(panel.authenticationRepository, undefined, 'Successful recovery clears stale context');
});

test('rate-limit recovery uses the pending global marketplace repository', async () => {
  const h = harness({ errorChoice: 'Sign in to GitHub' });
  const repository = { provider: 'github' as const, origin: 'https://github.com', path: 'org/private-marketplace' };
  const recovery = { id: 7, repository };
  Reflect.set(h.extension, 'marketplaceManager', {
    retryPendingUserRegistration: async () => false
  });
  let selected: unknown;
  Reflect.set(h.extension, 'signIn', async (repository: unknown) => { selected = repository; });
  const panel: Panel = {
    mode: 'gallery', gallery: true, extra: {}, authenticationRepository: repository, marketplaceRegistration: recovery
  };
  h.extension.report(new Error('Repository service rate limit reached for anonymous requests. Set up repository authentication.'), panel);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(selected, repository);
});

test('organization authorization opens the exact GitHub SSO URL', async () => {
  const h = harness({ errorChoice: 'Authorize Organization' });
  const repository = { provider: 'github' as const, origin: 'https://github.com', path: 'org/private' };
  const authorizationUrl = 'https://github.com/orgs/org/sso?authorization_request=opaque-request';
  const panel: Panel = {
    mode: 'gallery', gallery: true, extra: {},
    authenticationRepository: repository, authorizationUrl
  };
  h.extension.report(new Error(`GitHub account "One" cannot access ${repository.origin}/${repository.path}.`), panel);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(h.errorActions[0].includes('Authorize Organization'));
  assert.deepEqual(h.externals, [authorizationUrl]);
});

test('command palette SSO recovery retains the repository and authorization URL', async () => {
  const h = harness({ errorChoice: 'Authorize Organization' });
  const repository = { provider: 'github' as const, origin: 'https://github.com', path: 'org/private' };
  const authorizationUrl = 'https://github.com/orgs/org/sso?authorization_request=opaque-request';
  const error = Object.assign(new Error(`GitHub account "One" cannot access ${repository.origin}/${repository.path}.`), {
    name: 'RepositorySsoAuthorizationError', repository, authorizationUrl
  });
  h.extension.report(error);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(h.errorActions[0].includes('Authorize Organization'));
  assert.deepEqual(h.externals, [authorizationUrl]);
});

test('account management retries only after successful authentication for the matching repository', async () => {
  const h = harness();
  const repository = { provider: 'github' as const, origin: 'https://github.com', path: 'org/private' };
  const recovery = { id: 4, repository };
  let retried = 0;
  Reflect.set(h.extension, 'marketplaceManager', {
    retryPendingUserRegistration: async (selected: unknown) => { assert.deepEqual(selected, recovery); retried++; return true; }
  });
  Reflect.set(h.extension, 'refreshAll', async () => {});
  Reflect.set(h.extension, 'requireTrust', () => {});
  Reflect.set(h.extension, 'authentication', { manage: async () => undefined });
  await h.extension.manageAccounts(repository, { kind: 'workspace', label: 'project', path: '/project' }, recovery);
  assert.equal(retried, 0);
  Reflect.set(h.extension, 'authentication', { manage: async () => repository });
  await h.extension.manageAccounts(repository, { kind: 'workspace', label: 'project', path: '/project' }, recovery);
  assert.equal(retried, 1);
});

test('older recovery completion does not clear a newer marketplace failure', async () => {
  const gate = deferred<void>();
  const h = harness({ errorChoice: 'Sign in to GitHub' });
  const first = {
    id: 1,
    repository: { provider: 'github' as const, origin: 'https://github.com', path: 'org/first' }
  };
  const second = {
    id: 2,
    repository: { provider: 'github' as const, origin: 'https://github.com', path: 'org/second' }
  };
  Reflect.set(h.extension, 'signIn', async () => gate.promise);
  const panel: Panel = {
    mode: 'gallery', gallery: true, extra: {},
    authenticationRepository: first.repository, marketplaceRegistration: first
  };
  h.extension.report(new Error(`No authorized account can access ${first.repository.origin}/${first.repository.path}.`), panel);
  await new Promise(resolve => setImmediate(resolve));
  panel.authenticationRepository = second.repository;
  panel.marketplaceRegistration = second;
  gate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(panel.authenticationRepository, second.repository);
  assert.deepEqual(panel.marketplaceRegistration, second);
});

test('direct package recovery takes precedence over a pending marketplace', async () => {
  const h = harness({ errorChoice: 'Sign in to GitHub' });
  const pending = { provider: 'github' as const, origin: 'https://github.com', path: 'org/marketplace' };
  Reflect.set(h.extension, 'marketplaceManager', { retryPendingUserRegistration: async () => false });
  let selected: unknown;
  Reflect.set(h.extension, 'signIn', async (repository: unknown) => { selected = repository; });
  const panel: Panel = { mode: 'details', extra: {}, marketplaceRegistration: { id: 8, repository: pending }, item: {
      id: 'direct', name: 'direct', source: 'org/package/plugins/demo', marketplace: '', version: '', installed: false
    } };
  h.extension.report(new Error('No authorized account can access this repository.'), panel);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(JSON.parse(JSON.stringify(selected)),
    { provider: 'github', origin: 'https://github.com', path: 'org/package' });
});

test('catalog package failures use their originating repository instead of pending recovery', async () => {
  const h = harness({ errorChoice: 'Sign in to GitHub' });
  const pending = { provider: 'github' as const, origin: 'https://github.com', path: 'org/marketplace-a' };
  const actual = { provider: 'github' as const, origin: 'https://github.com', path: 'org/marketplace-b' };
  let selected: unknown;
  Reflect.set(h.extension, 'signIn', async (repository: unknown) => { selected = repository; });
  const panel: Panel = {
    mode: 'details', extra: {}, item: {
      id: 'sample@b', name: 'sample', marketplace: 'b', version: '1', installed: false
    },
    authenticationRepository: actual,
    marketplaceRegistration: { id: 9, repository: pending }
  };
  h.extension.report(new Error(`No authorized account can access ${actual.origin}/${actual.path}.`), panel);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(selected, actual);
});

test('non-GitHub authentication errors do not offer GitHub sign-in', async () => {
  const h = harness();
  const panel: Panel = {
    mode: 'details',
    scope: { kind: 'workspace', label: 'project', path: '/project' },
    extra: {},
    authenticationRepository: { provider: 'gitlab', origin: 'https://gitlab.example.test', path: 'group/private' }
  };
  h.extension.report(new Error('No authorized account can access this GitLab repository.'), panel);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.errorActions[0], ['Manage Repository Accounts', 'Show APM Output', 'Run Doctor', 'Authentication Help']);
  assert.ok(!h.errorActions[0].includes('Sign in to GitHub'));
});
test('account changes discard stale private details and invalidate pending detail requests', () => {
  const h = harness();
  const controller = new AbortController();
  const entry: Panel = { mode: 'details', detailsController: controller, detailsRequest: 3,
    extra: { details: { readme: 'Private documentation' }, readmeHtml: '<p>Private documentation</p>', busy: true } };
  h.extension.panels.set('private', entry);
  h.extension.epoch = 8;
  h.extension.authenticationChanged();
  assert.equal(controller.signal.aborted, true);
  assert.equal(entry.detailsRequest, 4);
  assert.equal(entry.extra.details, undefined);
  assert.equal(entry.extra.readmeHtml, undefined);
  assert.equal(entry.extra.busy, false);
  assert.equal(h.extension.epoch, 9);
  assert.equal(h.counts().refreshes, 1);
});
test('browser filters are persisted without CLI queries or filter echo loops', async () => {
  const h = harness();
  const controls: Panel = { mode: 'browser', extra: {} };
  await h.extension.handle({ type: 'filters', search: '@installed Two' }, controls);
  assert.equal(h.contexts.get('apm.filter.installed'), true);
  assert.equal(h.saved.get('browserSearch'), '@installed Two');
  await h.extension.handle({ type: 'filters', search: '@updates' }, controls);
  assert.equal(h.contexts.get('apm.filter.installed'), false);
  assert.equal(h.contexts.get('apm.filter.updates'), true);
  await h.extension.handle({ type: 'filters', search: '@dependencies' }, controls);
  assert.equal(h.contexts.get('apm.filter.dependencies'), true);
  assert.equal(h.argv.length, 0, 'Filters and section changes must not run additional CLI queries');
  const count = h.commands.length;
  await h.extension.handle({ type: 'filters', search: 'stale filter' }, { mode: 'details', extra: {} });
  await h.extension.handle({ type: 'filters', search: '@dependencies' }, controls);
  assert.equal(h.commands.length, count, 'Ignore detail-page filters and avoid search echo loops');
});
test('Views menu toggles persist independently from search and update native checkmarks', async () => {
  const h = harness();
  await h.extension.toggleSection('catalog');
  assert.equal(JSON.stringify(h.extension.state.hiddenSections), '["catalog"]');
  assert.equal(JSON.stringify(h.saved.get('hiddenSections')), '["catalog"]');
  assert.equal(h.contexts.get('apm.views.catalog'), false);
  assert.equal(h.contexts.get('apm.views.installed'), true);
  await h.extension.toggleSection('installed');
  await h.extension.toggleSection('updates');
  assert.equal(JSON.stringify(h.saved.get('hiddenSections')), '["catalog","installed","updates"]');
  await h.extension.toggleSection('catalog');
  assert.equal(h.contexts.get('apm.views.catalog'), true);
  assert.equal(h.contexts.get('apm.views.updates'), false);
  assert.equal(h.saved.has('browserSearch'), false);
  assert.equal(h.argv.length, 0);
});

test('refresh uses native view progress for its full lifetime and coalesces concurrent refreshes', async () => {
  const host = harness();
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let runs = 0;
  Reflect.set(host.extension, 'doRefresh', async () => { runs++; await pending; });
  const refresh = () => Object.getPrototypeOf(host.extension).refresh.call(host.extension) as Promise<void>;
  const first = refresh();
  const second = refresh();
  assert.equal(runs, 1);
  assert.equal(JSON.stringify(host.progressLocations), '[{"viewId":"apm.browser"}]');
  assert.ok(Reflect.get(host.extension, 'refreshing'));
  release();
  await Promise.all([first, second]);
  assert.equal(Reflect.get(host.extension, 'refreshing'), undefined);
});

test('a command refresh consumes pending watcher timers and waits for mutations', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const host = harness();
  const prototype = Object.getPrototypeOf(host.extension);
  Reflect.set(host.extension, 'refresh', prototype.refresh);
  Reflect.set(host.extension, 'scheduleRefresh', prototype.scheduleRefresh);
  let runs = 0;
  Reflect.set(host.extension, 'doRefresh', async () => { runs++; });
  host.extension.scheduleRefresh();
  host.extension.scheduleRefresh();
  await host.extension.refresh();
  t.mock.timers.tick(1000);
  assert.equal(runs, 1, 'The command refresh replaces the debounced watcher refresh');

  const queues: Map<string, Promise<void>> = Reflect.get(host.extension, 'queues');
  queues.set('apm-mutations', Promise.resolve());
  host.extension.scheduleRefresh();
  t.mock.timers.tick(400);
  assert.equal(runs, 1, 'Do not refresh half-written manifests during a mutation');
  queues.delete('apm-mutations');
  await host.extension.refresh();
  t.mock.timers.tick(1000);
  assert.equal(runs, 2);
  host.extension.dispose();
});

test('explicit refresh and successful CLI setup retry default marketplace registration', async () => {
  const host = harness({ picks: [0], confirmInformation: true });
  const operations: string[] = [];
  Reflect.set(host.extension, 'settingsSync', { retry: async () => { operations.push('retry'); } });
  Reflect.set(host.extension, 'refresh', async () => { operations.push('refresh'); });
  await host.extension.refreshAll();
  assert.deepEqual(operations, ['retry', 'refresh']);
  operations.length = 0;
  await host.extension.setup();
  assert.equal(host.executions.length, 1);
  host.finish(host.executions[0], 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(operations, ['retry', 'refresh']);
});

test('CLI setup observes immediate completion exactly once and disposes task listeners', async () => {
  const host = harness({ picks: [0], confirmInformation: true, finishDuringStart: true });
  let retries = 0;
  Reflect.set(host.extension, 'settingsSync', { retry: async () => { retries++; } });
  await host.extension.setup();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(retries, 1);
  assert.equal(host.counts().refreshes, 1);
  assert.equal(host.counts().processListeners, 0);
  assert.equal(host.counts().endListeners, 0);
});

test('CLI setup reports task failures and cleans up on launch failure or disposal', async () => {
  const failed = harness({ picks: [0], confirmInformation: true, finishDuringStart: true, finishExitCode: 17 });
  await failed.extension.setup();
  assert.match(failed.errors[0], /exited with code 17/);
  assert.equal(failed.counts().refreshes, 0);
  assert.equal(failed.counts().processListeners, 0);
  assert.equal(failed.counts().endListeners, 0);

  const noExit = harness({ picks: [0], confirmInformation: true });
  await noExit.extension.setup();
  noExit.finish(noExit.executions[0]);
  assert.match(noExit.errors[0], /ended without an exit code/);
  assert.equal(noExit.counts().processListeners, 0);
  assert.equal(noExit.counts().endListeners, 0);

  const launch = harness({ picks: [0], confirmInformation: true, failStart: true });
  await assert.rejects(launch.extension.setup(), /Task launch failed/);
  assert.equal(launch.counts().processListeners, 0);
  assert.equal(launch.counts().endListeners, 0);

  const disposed = harness({ picks: [0], confirmInformation: true });
  await disposed.extension.setup();
  disposed.extension.dispose();
  assert.equal(disposed.counts().processListeners, 0);
  assert.equal(disposed.counts().endListeners, 0);
});

test('automatic catalog refreshes reuse remote successes and failures for five minutes', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const host = harness();
  const marketplace: Marketplace = { name: 'catalog', source: 'org/catalog', ref: 'main' };
  const calls: string[] = [];
  const client = {
    getCatalog: async (entries: Marketplace[]) => {
      calls.push(entries[0].name);
      return { items: [], errors: entries[0].name === 'limited' ? ['limited: Repository service rate limit reached.'] : [] };
    }
  };
  const limited = { ...marketplace, name: 'limited' };
  const entries = [marketplace, limited];
  const clientFor = () => client;
  await host.extension.refreshCatalog(clientFor, entries);
  now += 5 * 60_000 - 1;
  for (let i = 0; i < 10; i++) {
    const result = await host.extension.refreshCatalog(clientFor, entries);
    assert.deepEqual(Array.from(result.errors), ['limited: Repository service rate limit reached.']);
  }
  assert.deepEqual(calls, ['catalog', 'limited']);
  now++;
  await host.extension.refreshCatalog(clientFor, entries);
  assert.deepEqual(calls, ['catalog', 'limited', 'catalog', 'limited']);
  await host.extension.refreshAll();
  await host.extension.refreshCatalog(clientFor, entries);
  assert.equal(calls.length, 6, 'Explicit Refresh bypasses the remote cache');
  await host.extension.refreshCatalog(clientFor, [{ ...marketplace, ref: 'release' }, limited]);
  assert.equal(calls.length, 7, 'Changed registrations refresh immediately');
  const local = { ...marketplace, name: 'local', source: '/local/catalog' };
  await host.extension.refreshCatalog(clientFor, [...entries, local]);
  await host.extension.refreshCatalog(clientFor, [...entries, local]);
  assert.equal(calls.filter(name => name === 'local').length, 2, 'Local catalogs are not throttled');
});

test('background CLI probes are scope-bound, expire after five minutes and do not cache failures', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const host = harness();
  const scope: Scope = { kind: 'workspace', path: '/project', label: 'project' };
  let calls = 0, fail = false;
  const client = { probe: async () => {
    calls++;
    if (fail) throw new Error('CLI unavailable');
    return { version: '0.35.0', commands: ['install'] };
  } };
  await host.extension.refreshProbe(client, scope);
  now += 5 * 60_000 - 1;
  await host.extension.refreshProbe(client, scope);
  assert.equal(calls, 1);
  await host.extension.refreshProbe(client, { ...scope, path: '/other' });
  assert.equal(calls, 2, 'Another scope may configure a different executable');
  now++;
  fail = true;
  await assert.rejects(host.extension.refreshProbe(client, scope), /CLI unavailable/);
  await assert.rejects(host.extension.refreshProbe(client, scope), /CLI unavailable/);
  assert.equal(calls, 4);
  fail = false;
  await host.extension.refreshProbe(client, scope);
  assert.equal(calls, 5, 'A failed probe does not delay recovery');
});

test('managed CLI credentials use the scoped version probe before an operation starts', async () => {
  const home = await mkdtemp(join(tmpdir(), 'apm-auth-probe-'));
  const previous = process.env.GITHUB_HOST;
  delete process.env.GITHUB_HOST;
  try {
    for (const version of ['0.39.1', '0.39.2']) {
      const host = harness({ root: home, home });
      let probes = 0;
      Reflect.set(host.extension, 'authentication', {
        generation: 1, hosts: () => [], knownRepositories: () => [],
        credentials: async (repositories: readonly { origin: string; path: string; provider: string }[]) =>
          repositories.map(repository => ({ repository, token: 'synthetic-token', username: 'token', scheme: 'bearer' }))
      });
      Reflect.set(host.extension, 'client', () => ({ probe: async () => { probes++; return { version, commands: ['install'] }; } }));
      const commandEnvironment = Reflect.get(Object.getPrototypeOf(host.extension), 'commandEnvironment')
        .bind(host.extension) as (args: string[], cwd: string) => Promise<Record<string, string>>;
      if (version === '0.39.1') {
        await assert.rejects(commandEnvironment(['install', 'team/private'], home), /0\.39\.2 or newer/);
      } else {
        assert.deepEqual(JSON.parse(JSON.stringify(await commandEnvironment(['install', 'team/private'], home))),
          { APM_STRICT_HOST_CREDENTIALS: '1', GITHUB_APM_PAT: 'synthetic-token' });
        await commandEnvironment(['install', 'team/private'], home);
        assert.equal(probes, 1, 'The successful per-scope probe is reused');
      }
    }
  } finally {
    if (previous === undefined) delete process.env.GITHUB_HOST; else process.env.GITHUB_HOST = previous;
    await rm(home, { recursive: true, force: true });
  }
});

test('automatic update checks are scoped, bounded and never reuse results for changed revisions', async t => {
  let now = 1000;
  t.mock.method(Date, 'now', () => now);
  const host = harness();
  const scope: Scope = { kind: 'workspace', label: 'project', path: '/project' };
  const item: PackageItem = { id: 'installed::org/pkg', name: 'org/pkg', marketplace: '', version: '1', installed: true,
    updateStatus: 'unchecked', metadata: { lock: { resolved_commit: 'old' } } };
  let calls = 0, fail = false;
  const client = {
    checkUpdates: async (): Promise<UpdateRow[]> => {
      calls++;
      if (fail) throw new Error('rate limit');
      return [{ package: item.name, current: '1', latest: '2', status: 'outdated', source: 'git' }];
    }
  };
  const first = await host.extension.refreshUpdates(client, scope, [item], []);
  for (let i = 0; i < 10; i++) {
    const cached = await host.extension.refreshUpdates(client, scope, [item], []);
    assert.equal(cached.items[0].updateStatus, 'outdated');
    assert.equal(cached.items[0].updateStale, undefined);
    assert.equal(cached.checkedAt, first.checkedAt);
  }
  assert.equal(calls, 1);
  const changed = { ...item, metadata: { lock: { resolved_commit: 'new' } } };
  const revised = await host.extension.refreshUpdates(client, scope, [changed], []);
  assert.equal(revised.items[0].updateStatus, 'unchecked');
  assert.equal(revised.items[0].latestVersion, undefined);
  await host.extension.refreshUpdates(client, { ...scope, path: '/other' }, [item], []);
  assert.equal(calls, 2);
  now += 5 * 60_000;
  fail = true;
  const failed = await host.extension.refreshUpdates(client, scope, [item], []);
  assert.match(failed.error ?? '', /rate limit/);
  assert.equal(failed.items[0].updateStale, true);
  await host.extension.refreshUpdates(client, scope, [item], []);
  assert.equal(calls, 3, 'Failed automatic checks also have a cooldown');
  await host.extension.refreshAll();
  await host.extension.refreshUpdates(client, scope, [item], []);
  assert.equal(calls, 4);
});

test('sign-in refreshes the browser', async () => {
  const host = harness({ token: 'opaque-account-credential' });
  const calls: string[] = [];
  Reflect.set(host.extension, 'refresh', async () => { calls.push('refresh'); });
  await host.extension.signIn();
  assert.deepEqual(calls, ['refresh']);
});

test('sign-in cannot report success when its marketplace recovery expired', async () => {
  const host = harness({ token: 'opaque-account-credential' });
  const repository = { provider: 'github' as const, origin: 'https://github.com', path: 'org/private' };
  Reflect.set(host.extension, 'marketplaceManager', { retryPendingUserRegistration: async () => false });
  Reflect.set(host.extension, 'authentication', { connect: async () => {}, invalidate() {} });
  await assert.rejects(host.extension.signIn(repository, { id: 9, repository }),
    /original marketplace add is no longer pending/i);
  assert.ok(host.notices.every(notice => notice !== 'Signed in to GitHub for APM.'));
});

test('catalog refresh cannot overlap registry mutations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-refresh-queue-'));
  const host = harness({ root });
  const prototype = Object.getPrototypeOf(host.extension);
  Reflect.set(host.extension, 'serialize', prototype.serialize);
  Reflect.set(host.extension, 'settingsSync', { sync: async () => {} });
  Reflect.set(host.extension, 'broadcast', () => {});
  const calls: string[] = [];
  let release!: () => void, started!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const catalogStarted = new Promise<void>(resolve => { started = resolve; });
  Reflect.set(host.extension, 'client', () => ({
    probe: async () => ({ version: '0.35.0', commands: [] }),
    getMarketplaces: async () => [{ name: 'catalog', source: 'org/catalog' }],
    getInstalled: async () => [],
    getCatalog: async (_entries: Marketplace[], options?: { cachedOnly?: boolean }) => {
      if (options?.cachedOnly) return { items: [], errors: [] };
      calls.push('catalog:start'); started();
      await pending;
      calls.push('catalog:end');
      return { items: [], errors: [] };
    }
  }));
  try {
    const refresh: Promise<void> = prototype.doRefresh.call(host.extension);
    await catalogStarted;
    const mutation: Promise<void> = prototype.serialize.call(host.extension, 'apm-mutations', async () => { calls.push('mutation'); });
    await Promise.resolve();
    assert.deepEqual(calls, ['catalog:start'], 'Registry mutations wait for marketplace update');
    release();
    await Promise.all([refresh, mutation]);
    assert.deepEqual(calls, ['catalog:start', 'catalog:end', 'mutation']);
  } finally { release(); await rm(root, { recursive: true, force: true }); }
});

test('repeated browser and command refreshes do not repeat remote marketplace or outdated checks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-refresh-counts-'));
  const host = harness({ root });
  const prototype = Object.getPrototypeOf(host.extension);
  Reflect.set(host.extension, 'serialize', prototype.serialize);
  Reflect.set(host.extension, 'settingsSync', { sync: async () => {}, retry() {} });
  Reflect.set(host.extension, 'broadcast', () => {});
  Reflect.set(host.extension, 'refresh', prototype.refresh);
  Reflect.set(host.extension, 'epoch', 0);
  const item: PackageItem = { id: 'installed::org/pkg', name: 'org/pkg', version: '1', marketplace: '', installed: true };
  const calls = { probe: 0, catalog: 0, installed: 0, outdated: 0 };
  let registryScope = '';
  Reflect.set(host.extension, 'client', (scope: Scope) => ({
    probe: async () => { calls.probe++; return { version: '0.35.0', commands: [] }; },
    getMarketplaces: async () => [{ name: 'catalog', source: 'org/catalog' }],
    getCommandMarketplaces: async () => { registryScope = scope.kind; return [{ name: 'catalog', source: 'org/catalog' }]; },
    commandApmHome: async () => scope.kind === 'global' ? '/home/test/.apm' : '/project/.apm',
    getInstalled: async () => { calls.installed++; return [item]; },
    getCatalog: async (_entries: Marketplace[], options?: { cachedOnly?: boolean }) => {
      if (!options?.cachedOnly) calls.catalog++;
      return { items: [], errors: [] };
    },
    checkUpdates: async () => {
      calls.outdated++;
      return [{ package: item.name, current: '1', latest: '1', status: 'current', source: 'git' }];
    }
  }));
  try {
    for (let i = 0; i < 10; i++) await host.extension.refresh();
    assert.equal(registryScope, 'global', 'User registrations resolve relative to the global APM working directory');
    assert.deepEqual(host.errors, []);
    assert.deepEqual(calls, { probe: 1, catalog: 1, installed: 10, outdated: 1 });
    assert.equal(host.extension.state.installed[0].updateStatus, 'current');
    assert.equal(host.extension.state.installed[0].updateStale, undefined);
    await host.extension.refreshAll();
    assert.deepEqual(calls, { probe: 2, catalog: 2, installed: 11, outdated: 2 });
  } finally { host.extension.dispose(); await rm(root, { recursive: true, force: true }); }
});

test('catalog snapshots are isolated by effective APM_HOME', async () => {
  const host = harness();
  Reflect.set(host.extension, 'epoch', 0);
  const marketplace = { name: 'shared', source: 'https://github.com/org/shared' };
  const catalog = (home: string, name: string) => ({
    commandApmHome: async () => home,
    getCatalog: async () => ({ items: [{
      id: `${name}::sample`, name, marketplace: 'shared', version: '1', installed: false
    }], errors: [] })
  });
  const first = await host.extension.refreshCatalog(() => catalog('/workspace-one/custom', 'first'), [marketplace], undefined, false);
  const second = await host.extension.refreshCatalog(() => catalog('/workspace-two/custom', 'second'), [marketplace], undefined, false);
  assert.deepEqual(first.items.map(item => item.name), ['first']);
  assert.deepEqual(second.items.map(item => item.name), ['second']);
});

test('refresh publishes cached catalogs, individual marketplaces, installations and updates without a shared barrier', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-progressive-refresh-'));
  const host = harness({ root });
  const prototype = Object.getPrototypeOf(host.extension);
  const first = deferred<void>(), second = deferred<void>(), globalScan = deferred<void>(), update = deferred<void>();
  const globalUpdate = deferred<void>(), globalChecking = deferred<void>();
  const started = deferred<void>(), workspaceShown = deferred<void>(), catalogShown = deferred<void>();
  const checking = deferred<void>(), refined = deferred<void>();
  const item: PackageItem = { id: 'one::sample', name: 'sample', marketplace: 'one', version: '1.0.0', installed: true };
  const global = host.extension.state.scopes.find(scope => scope.kind === 'global')!;
  host.extension.state.installed = [{ ...item, scope: global, updateStatus: 'outdated', latestVersion: '3.0.0' }];
  const published: { catalog: PackageItem[]; installed: PackageItem[]; loading?: PackageSection[] }[] = [];
  const checks: string[] = [];
  Reflect.set(host.extension, 'epoch', 0);
  Reflect.set(host.extension, 'serialize', prototype.serialize);
  Reflect.set(host.extension, 'settingsSync', { sync: async () => {} });
  Reflect.set(host.extension, 'broadcast', () => {
    const state = host.extension.state;
    published.push({ catalog: state.catalog, installed: state.installed, loading: state.loading });
    const workspace = state.installed.find(item => item.scope?.kind === 'workspace');
    if (workspace) workspaceShown.resolve();
    if (workspace?.updateStatus === 'outdated' && state.catalog.some(item => item.marketplace === 'one' && !item.metadata?.stale)) catalogShown.resolve();
    if (workspace?.updateStatus === 'current') refined.resolve();
  });
  Reflect.set(host.extension, 'client', (scope: Scope) => ({
    probe: async () => ({ version: '0.35.0', commands: [] }),
    getMarketplaces: async () => ['one', 'two'].map(name => ({ name, source: `org/${name}` })),
    getCatalog: async ([marketplace]: Marketplace[], options?: { cachedOnly?: boolean }) => {
      const entry = { ...item, id: `${marketplace.name}::sample`, marketplace: marketplace.name, installed: false, version: '2.0.0' };
      if (options?.cachedOnly) return { items: [entry], errors: [] };
      if (marketplace.name === 'one') {
        started.resolve(); await first.promise;
        return { items: [entry], errors: [] };
      }
      await second.promise;
      return { items: [], errors: ['two: network unavailable'] };
    },
    getInstalled: async () => {
      if (scope.kind === 'global') await globalScan.promise;
      return [item];
    },
    checkUpdates: async () => {
      checks.push(scope.kind);
      if (scope.kind === 'global') {
        globalChecking.resolve(); await globalUpdate.promise;
        throw new Error('Global update check unavailable');
      }
      checking.resolve(); await update.promise;
      return [{ package: item.name, current: '1.0.0', latest: '1.0.0', status: 'current', source: 'git' }];
    }
  }));
  let refresh: Promise<void> | undefined;
  try {
    await writeFile(join(root, 'apm.yml'), 'name: project\n');
    refresh = prototype.doRefresh.call(host.extension);
    await Promise.all([started.promise, workspaceShown.promise]);
    assert.equal(host.extension.state.catalog.length, 2, 'All cached marketplaces appear before network work finishes');
    assert.ok(host.extension.state.catalog.every(item => item.metadata?.stale));
    assert.equal(host.extension.state.installed.find(item => item.scope?.kind === 'workspace')?.updateStatus, undefined,
      'Unverified cached catalog versions must not imply a fresh update');
    assert.equal(checks.length, 0);
    first.resolve();
    await catalogShown.promise;
    assert.equal(host.extension.state.catalog.find(item => item.marketplace === 'two')?.metadata?.stale, true);
    assert.equal(checks.length, 0, 'Outdated cannot overlap the second marketplace update');
    second.resolve();
    await checking.promise;
    assert.deepEqual(checks, ['workspace'], 'A slow global installed scan does not delay workspace update checks');
    assert.ok(host.extension.state.loading?.includes('installed'));
    globalScan.resolve();
    await globalChecking.promise;
    update.resolve();
    await refined.promise;
    assert.deepEqual(checks, ['workspace', 'global']);
    assert.ok(!host.extension.state.loading?.includes('installed'));
    assert.ok(!host.extension.state.loading?.includes('catalog'));
    assert.ok(host.extension.state.loading?.includes('updates'), 'Workspace updates publish while the global update check is pending');
    assert.equal(host.extension.state.busy, true);
    globalUpdate.resolve();
    await refresh;
    assert.equal(host.extension.state.installed.find(item => item.scope?.kind === 'global')?.updateStale, true);
    assert.ok(host.extension.state.errors.some(error => error.includes('two: network unavailable')));
    const recovery: Map<string, { marketplace: Marketplace; scope: string }> = Reflect.get(host.extension, 'marketplaceRecovery');
    assert.equal(recovery.get('two: network unavailable')?.marketplace.name, 'two');
    assert.equal(recovery.get('two: network unavailable')?.scope, 'user');
    assert.ok(host.extension.state.errors.some(error => error.startsWith('Updates: User')));
    assert.equal(host.extension.state.loading, undefined);
    assert.equal(host.extension.state.busy, false);
    for (const snapshot of published) {
      for (const entry of snapshot.catalog) {
        const expected = snapshot.installed.filter(item => item.id === entry.id);
        assert.deepEqual(Array.from(entry.installations ?? [], item => [item.scope?.kind, item.updateStatus]),
          Array.from(expected, item => [item.scope?.kind, item.updateStatus]));
      }
    }
  } finally {
    first.resolve(); second.resolve(); globalScan.resolve(); update.resolve(); globalUpdate.resolve();
    await refresh;
    host.extension.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test('refresh enriches each installation from its scope-specific marketplace', async () => {
  for (const [selectedKind, knownSources] of [
    ['workspace', true], ['workspace', false], ['global', true], ['global', false]
  ] as const) {
    const root = await mkdtemp(join(tmpdir(), 'apm-scoped-catalog-'));
    const host = harness({ root });
    const prototype = Object.getPrototypeOf(host.extension);
    const global = host.extension.state.scopes.find(scope => scope.kind === 'global')!;
    const workspace = host.extension.state.scopes.find(scope => scope.path === root)!;
    const selected = selectedKind === 'global' ? global : workspace;
    const calls: string[] = [];
    Reflect.set(host.extension, 'scope', () => selected);
    host.extension.state.scopeKey = `${selected.kind}:${selected.path}`;
    Reflect.set(host.extension, 'epoch', 0);
    Reflect.set(host.extension, 'settingsSync', { sync: async () => {} });
    Reflect.set(host.extension, 'broadcast', () => {});
    Reflect.set(host.extension, 'client', (scope: Scope) => ({
      home: root,
      probe: async () => ({ version: '0.39.2', commands: [] }),
      getMarketplaces: async () => [{ name: 'shared', source: 'https://github.com/acme/user' }],
      getCatalog: async ([marketplace]: Marketplace[], options?: { cachedOnly?: boolean }) => {
        if (!options?.cachedOnly) calls.push(marketplace.projectDeclared ? 'project' : 'user');
        const project = marketplace.projectDeclared === true;
        return { items: [{
          id: 'shared::sample', name: 'sample', marketplace: 'shared', installed: false,
          version: project ? '4.0.0' : '2.0.0',
          ...(knownSources ? { sourceIdentity: project ? 'project-source' : 'user-source' } : {}),
          description: project ? 'Project catalog' : 'User catalog'
        }], errors: [] };
      },
      getInstalled: async () => [{
        id: 'shared::sample', name: 'sample', marketplace: 'shared', version: '1.0.0', installed: true,
        ...(knownSources ? { sourceIdentity: scope.kind === 'global' ? 'user-source' : 'project-source' } : {}),
        updateStatus: 'unchecked'
      }],
      checkUpdates: async () => [{ package: 'sample', current: '1.0.0', latest: '-', status: 'unknown', source: 'apm outdated' }]
    }));
    try {
      await writeFile(join(root, 'apm.yml'), 'marketplaces:\n  - name: shared\n    source: https://github.com/acme/project\n');
      await prototype.doRefresh.call(host.extension);
      const projectItem = host.extension.state.installed.find(item => item.scope?.kind === 'workspace')!;
      const globalItem = host.extension.state.installed.find(item => item.scope?.kind === 'global')!;
      assert.equal(projectItem.latestVersion, '4.0.0');
      assert.equal(projectItem.description, 'Project catalog');
      assert.equal((projectItem.metadata?.projectMarketplace as Marketplace).source, 'https://github.com/acme/project');
      assert.equal(globalItem.latestVersion, '2.0.0');
      assert.equal(globalItem.description, 'User catalog');
      assert.equal(globalItem.metadata?.projectMarketplace, undefined);
      assert.equal(host.extension.state.catalog[0].version, selectedKind === 'workspace' ? '4.0.0' : '2.0.0');
      assert.deepEqual(Array.from(host.extension.state.catalog[0].installations ?? [], item => item.scope?.kind), [selectedKind]);
      assert.deepEqual(calls.sort(), ['project', 'user']);
      const opened: PackageItem[] = [];
      Reflect.set(host.extension, 'openPackageDetails', async (item: PackageItem) => { opened.push(item); });
      await host.extension.handle({ type: 'details', id: 'shared::sample', scopeKey: `global:${global.path}` }, { mode: 'browser', extra: {} });
      await host.extension.handle({ type: 'details', id: 'shared::sample', scopeKey: `workspace:${root}` }, { mode: 'browser', extra: {} });
      assert.deepEqual(opened.map(item => [item.scope?.kind, item.description]), [['global', 'User catalog'], ['workspace', 'Project catalog']]);
    } finally { host.extension.dispose(); await rm(root, { recursive: true, force: true }); }
  }
});

test('invalid project marketplaces leave the project catalog unavailable without blocking global scans', async () => {
  for (const manifest of ['marketplaces: invalid\n', 'marketplaces: [\n']) {
    const root = await mkdtemp(join(tmpdir(), 'apm-invalid-catalog-'));
    const host = harness({ root });
    const prototype = Object.getPrototypeOf(host.extension);
    const reads: string[] = [], catalogs: string[] = [];
    Reflect.set(host.extension, 'epoch', 0);
    Reflect.set(host.extension, 'settingsSync', { sync: async () => {} });
    Reflect.set(host.extension, 'broadcast', () => {});
    Reflect.set(host.extension, 'client', (scope: Scope) => ({
      home: root,
      probe: async () => ({ version: '0.39.2', commands: [] }),
      getMarketplaces: async () => [{ name: 'shared', source: 'https://github.com/acme/user' }],
      getCatalog: async ([marketplace]: Marketplace[], options?: { cachedOnly?: boolean }) => {
        if (!options?.cachedOnly) catalogs.push(marketplace.source);
        return { items: [{ id: 'shared::sample', name: 'sample', marketplace: 'shared', version: '2.0.0',
          description: 'User catalog', installed: false }], errors: [] };
      },
      getInstalled: async () => {
        reads.push(scope.kind);
        return [{ id: 'shared::sample', name: 'sample', marketplace: 'shared', version: '1.0.0', installed: true }];
      },
      checkUpdates: async () => {
        if (scope.kind === 'workspace') throw new Error('Invalid project manifest');
        return [{ package: 'sample', current: '1.0.0', latest: '-', status: 'unknown', source: 'apm outdated' }];
      }
    }));
    try {
      await writeFile(join(root, 'apm.yml'), manifest);
      await prototype.doRefresh.call(host.extension);
      assert.ok(host.extension.state.marketplaceConfig?.project?.error);
      assert.deepEqual(reads.sort(), ['global', 'workspace']);
      assert.deepEqual(catalogs, ['https://github.com/acme/user']);
      assert.equal(host.extension.state.catalog.length, 0);
      assert.equal(host.extension.state.marketplaces.length, 0);
      const projectItem = host.extension.state.installed.find(item => item.scope?.kind === 'workspace')!;
      const globalItem = host.extension.state.installed.find(item => item.scope?.kind === 'global')!;
      assert.equal(projectItem.description, undefined);
      assert.equal(projectItem.latestVersion, undefined);
      assert.equal(globalItem.description, 'User catalog');
      assert.equal(globalItem.latestVersion, '2.0.0');
      assert.ok(host.extension.state.errors.some(error => error.includes('Invalid project manifest')));
    } finally { host.extension.dispose(); await rm(root, { recursive: true, force: true }); }
  }
});

test('changing a project marketplace cannot reuse its previous catalog-derived update', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-changed-catalog-'));
  const host = harness({ root });
  const prototype = Object.getPrototypeOf(host.extension);
  let checks = 0;
  Reflect.set(host.extension, 'epoch', 0);
  Reflect.set(host.extension, 'settingsSync', { sync: async () => {} });
  Reflect.set(host.extension, 'broadcast', () => {});
  Reflect.set(host.extension, 'client', (scope: Scope) => ({
    home: root,
    probe: async () => ({ version: '0.39.2', commands: [] }),
    getMarketplaces: async () => [{ name: 'shared', source: 'https://github.com/acme/user' }],
    getCatalog: async ([marketplace]: Marketplace[]) => marketplace.source.endsWith('/new')
      ? { items: [], errors: ['shared: project catalog is not cached'] }
      : { items: [{ id: 'shared::sample', name: 'sample', marketplace: 'shared', version: '2.0.0',
        sourceIdentity: 'package-source', installed: false }], errors: [] },
    getInstalled: async () => scope.kind === 'global' ? [] : [{
      id: 'shared::sample', name: 'sample', marketplace: 'shared', version: '1.0.0', installed: true,
      sourceIdentity: 'package-source', updateStatus: 'unchecked'
    }],
    checkUpdates: async () => {
      checks++;
      return [{ package: 'sample', current: '1.0.0', latest: '-', status: 'unknown', source: 'apm outdated' }];
    }
  }));
  try {
    const manifest = (source: string) => `marketplaces:\n  - name: shared\n    source: https://github.com/acme/${source}\n`;
    await writeFile(join(root, 'apm.yml'), manifest('old'));
    await prototype.doRefresh.call(host.extension);
    assert.equal(host.extension.state.installed[0].latestVersion, '2.0.0');
    await writeFile(join(root, 'apm.yml'), manifest('new'));
    await prototype.doRefresh.call(host.extension);
    assert.equal(host.extension.state.installed[0].latestVersion, undefined);
    assert.equal(host.extension.state.installed[0].updateStatus, 'unchecked');
    assert.equal(checks, 1, 'The previous CLI check remains cached without reusing the old catalog version');
  } finally { host.extension.dispose(); await rm(root, { recursive: true, force: true }); }
});

test('same-named marketplace errors keep their own recovery destinations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-marketplace-errors-'));
  const host = harness({ root });
  const prototype = Object.getPrototypeOf(host.extension);
  Reflect.set(host.extension, 'epoch', 0);
  Reflect.set(host.extension, 'settingsSync', { sync: async () => {} });
  Reflect.set(host.extension, 'broadcast', () => {});
  Reflect.set(host.extension, 'client', () => ({
    home: root,
    probe: async () => ({ version: '0.39.2', commands: [] }),
    getMarketplaces: async () => [{ name: 'shared', source: 'https://github.com/acme/user' }],
    getCatalog: async () => ({ items: [], errors: ['shared: repository unavailable'] }),
    getInstalled: async () => []
  }));
  try {
    await writeFile(join(root, 'apm.yml'), 'marketplaces:\n  - name: shared\n    source: https://github.com/acme/project\n');
    await prototype.doRefresh.call(host.extension);
    const recovery: Map<string, { scope: string; projectPath?: string }> = Reflect.get(host.extension, 'marketplaceRecovery');
    assert.equal(recovery.get('User marketplace: shared: repository unavailable')?.scope, 'user');
    assert.deepEqual(recovery.get('Project marketplace: shared: repository unavailable')?.projectPath, root);
    assert.equal(recovery.get('Project marketplace: shared: repository unavailable')?.scope, 'project');
    assert.equal(host.extension.state.errors.length, 2);
  } finally { host.extension.dispose(); await rm(root, { recursive: true, force: true }); }
});

test('a project manifest that becomes invalid during refresh does not block user catalogs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-marketplace-race-'));
  const host = harness({ root });
  const prototype = Object.getPrototypeOf(host.extension);
  let changed = false, globalScans = 0;
  const authentication = Reflect.get(host.extension, 'authentication');
  Reflect.set(authentication, 'marketplaceAuthentication', async () => {
    if (!changed) { changed = true; await writeFile(join(root, 'apm.yml'), 'marketplaces: invalid\n'); }
    return undefined;
  });
  Reflect.set(host.extension, 'epoch', 0);
  Reflect.set(host.extension, 'settingsSync', { sync: async () => {} });
  Reflect.set(host.extension, 'broadcast', () => {});
  Reflect.set(host.extension, 'client', (scope: Scope) => ({
    home: root,
    probe: async () => ({ version: '0.39.2', commands: [] }),
    getMarketplaces: async () => [{ name: 'shared', source: 'https://github.com/acme/user' }],
    getCatalog: async () => ({ items: [], errors: [] }),
    getInstalled: async () => { if (scope.kind === 'global') globalScans++; return []; }
  }));
  try {
    await writeFile(join(root, 'apm.yml'), 'marketplaces:\n  - name: shared\n    source: https://github.com/acme/project\n');
    await prototype.doRefresh.call(host.extension);
    assert.match(host.extension.state.marketplaceConfig?.project?.error ?? '', /marketplaces field must be a list/i);
    assert.equal(host.extension.state.marketplaceConfig?.project?.entries.length, 0);
    assert.equal(host.extension.state.marketplaces.length, 0);
    assert.equal(globalScans, 1);
  } finally { host.extension.dispose(); await rm(root, { recursive: true, force: true }); }
});

test('other workspace detail tabs do not inherit the selected project catalog', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-other-catalog-'));
  const otherRoot = await mkdtemp(join(tmpdir(), 'apm-other-detail-'));
  const host = harness({ root });
  const prototype = Object.getPrototypeOf(host.extension);
  const other: Scope = { kind: 'workspace', label: 'other', path: otherRoot };
  host.extension.state.scopes[1] = other;
  const panel: Panel = { mode: 'details', scope: other, extra: {}, item: {
    id: 'shared::sample', name: 'sample', marketplace: 'shared', version: '1.0.0', installed: true, scope: other
  } };
  host.extension.panels.set('other', panel);
  Reflect.set(host.extension, 'epoch', 0);
  Reflect.set(host.extension, 'settingsSync', { sync: async () => {} });
  Reflect.set(host.extension, 'broadcast', () => {});
  Reflect.set(host.extension, 'client', (scope: Scope) => ({
    home: root,
    probe: async () => ({ version: '0.39.2', commands: [] }),
    getMarketplaces: async () => [{ name: 'shared', source: 'https://github.com/acme/user' }],
    getCatalog: async () => ({ items: [{
      id: 'shared::sample', name: 'sample', marketplace: 'shared', version: '5.0.0',
      installed: false, description: 'Selected project catalog'
    }], errors: [] }),
    getInstalled: async () => scope.path === otherRoot ? [{
      id: 'shared::sample', name: 'sample', marketplace: 'shared', version: '1.0.0', installed: true
    }] : [],
    checkUpdates: async () => [{ package: 'sample', current: '1.0.0', latest: '-', status: 'unknown', source: 'apm outdated' }]
  }));
  try {
    await writeFile(join(root, 'apm.yml'), 'marketplaces:\n  - name: shared\n    source: https://github.com/acme/selected\n');
    await writeFile(join(otherRoot, 'apm.yml'), 'marketplaces:\n  - name: shared\n    source: https://github.com/acme/other\n');
    await prototype.doRefresh.call(host.extension);
    assert.equal(panel.item?.description, undefined);
    assert.equal(panel.item?.latestVersion, '-');
    await writeFile(join(otherRoot, 'apm.yml'), 'marketplaces: invalid\n');
    await prototype.doRefresh.call(host.extension);
    assert.equal(panel.item?.description, undefined);
    assert.ok(host.errors.some(error => error.includes('Project marketplaces (other)')));
  } finally {
    host.extension.dispose();
    await Promise.all([rm(root, { recursive: true, force: true }), rm(otherRoot, { recursive: true, force: true })]);
  }
});

test('authentication changes discard late progressive results and stop remaining marketplace refreshes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-progressive-cancel-'));
  const host = harness({ root });
  const prototype = Object.getPrototypeOf(host.extension);
  const pending = deferred<void>(), started = deferred<void>();
  const calls: string[] = [];
  Reflect.set(host.extension, 'epoch', 0);
  Reflect.set(host.extension, 'settingsSync', { sync: async () => {}, retry() {} });
  Reflect.set(host.extension, 'broadcast', () => {});
  Reflect.set(host.extension, 'client', () => ({
    probe: async () => ({ version: '0.35.0', commands: [] }),
    getMarketplaces: async () => ['one', 'two'].map(name => ({ name, source: `org/${name}` })),
    getInstalled: async () => { await pending.promise; return [{ id: 'late', name: 'late', version: '1', marketplace: '', installed: true }]; },
    getCatalog: async ([marketplace]: Marketplace[], options?: { cachedOnly?: boolean }) => {
      if (options?.cachedOnly) return { items: [], errors: [] };
      calls.push(marketplace.name); started.resolve(); await pending.promise;
      return { items: [], errors: ['one: obsolete failure'] };
    },
    checkUpdates: async () => assert.fail('Invalidated installations must not start update checks')
  }));
  const refresh: Promise<void> = prototype.doRefresh.call(host.extension);
  try {
    await started.promise;
    host.extension.authenticationChanged();
    pending.resolve();
    await refresh;
    assert.deepEqual(calls, ['one']);
    assert.equal(host.extension.state.installed.length, 0);
    assert.equal(host.extension.state.errors.length, 0);
    assert.equal(Reflect.get(host.extension, 'catalogSnapshots').size, 0);
  } finally {
    pending.resolve(); await refresh;
    host.extension.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

test('interactive APM tasks inherit the authorized VS Code account without putting tokens in arguments', async () => {
  const host = harness({ token: 'opaque-account-credential' });
  await host.run('compile', { '--watch': true });
  const execution = host.executions[0].task.execution;
  assert.equal(execution.options.env?.GITHUB_APM_PAT, 'opaque-account-credential');
  assert.ok(execution.args.every(arg => !arg.includes('opaque-account-credential')));
  host.extension.dispose();
});

test('refresh errors and compatibility warnings use deduplicated actionable notifications', () => {
  const host = harness();
  const state = Reflect.get(host.extension, 'state');
  state.errors = ['Catalog: network unavailable'];
  state.warning = 'Upgrade APM to the supported baseline.';
  const notify = () => Object.getPrototypeOf(host.extension).notifyRefresh.call(host.extension);
  notify(); notify();
  assert.deepEqual(host.errors, ['Catalog: network unavailable']);
  assert.deepEqual(host.confirmations, ['Upgrade APM to the supported baseline.']);
  state.errors = []; state.warning = undefined;
  notify();
  state.errors = ['Catalog: network unavailable'];
  notify();
  assert.equal(host.errors.length, 2, 'Failures that recur after recovery are reported again');
});

test('marketplace catalog errors offer scoped recovery and keep the original repository', async () => {
  const host = harness({ errorChoice: 'Check access' });
  const marketplace: Marketplace = { name: 'team', source: 'org/team', projectDeclared: true };
  host.extension.state.marketplaceConfig = { user: [], project: { label: 'project', manifest: true, entries: [{
    name: 'team', source: 'org/team', auth: { status: 'none', repository: 'https://github.com/org/team', provider: 'github', github: true }
  }] } };
  host.extension.state.errors = ['team: repository not found'];
  Reflect.get(host.extension, 'marketplaceRecovery').set(host.extension.state.errors[0], { marketplace, scope: 'project', projectPath: '/project' });
  let checked: Marketplace | undefined;
  Reflect.set(host.extension, 'checkMarketplaceAccess', async (entry: Marketplace) => { checked = entry; });
  Object.getPrototypeOf(host.extension).notifyRefresh.call(host.extension);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(checked, marketplace);
  assert.deepEqual(host.errorActions[0], ['Show catalog report', 'Check access', 'Manage authentication', 'Review marketplace', 'Show APM Output']);
});

test('multi-root recovery uses the original project after the selected scope changes', async () => {
  const pending = deferred<void>();
  const host = harness({ errorChoice: 'Check access', errorWait: pending.promise });
  const original: Marketplace = { name: 'team', source: 'original/team', projectDeclared: true };
  host.extension.state.marketplaceConfig = { user: [], project: { label: 'project', manifest: true, entries: [{
    name: 'team', source: original.source, auth: { status: 'none', repository: 'https://github.com/original/team', provider: 'github', github: true }
  }] } };
  host.extension.state.errors = ['team: repository not found'];
  Reflect.get(host.extension, 'marketplaceRecovery').set(host.extension.state.errors[0], { marketplace: original, scope: 'project', projectPath: '/project' });
  let checked: Marketplace | undefined;
  Reflect.set(host.extension, 'checkMarketplaceAccess', async (entry: Marketplace) => { checked = entry; });
  Object.getPrototypeOf(host.extension).notifyRefresh.call(host.extension);
  host.extension.state.scopeKey = 'workspace:/other';
  host.extension.state.marketplaceConfig = { user: [], project: { label: 'other', manifest: true, entries: [{
    name: 'team', source: 'other/team', auth: { status: 'none', repository: 'https://github.com/other/team', provider: 'github', github: true }
  }] } };
  pending.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(checked, original);
  assert.equal(host.extension.state.scopeKey, 'workspace:/other', 'Checking does not change the selected scope');
});

test('multi-root authentication recovery uses the original marketplace after a scope switch', async () => {
  for (const action of ['Manage authentication', 'Approve host']) {
    const pending = deferred<void>();
    const host = harness({ errorChoice: action, errorWait: pending.promise });
    const original: Marketplace = { name: 'team', source: 'original/team', projectDeclared: true };
    const auth = action === 'Approve host' ? { status: 'host' as const, host: 'https://git.example.test' } :
      { status: 'none' as const, repository: 'https://github.com/original/team', provider: 'github' as const, github: true };
    host.extension.state.marketplaceConfig = { user: [], project: { label: 'project', manifest: true,
      entries: [{ name: 'team', source: original.source, auth }] } };
    host.extension.state.errors = ['team: repository not found'];
    Reflect.get(host.extension, 'marketplaceRecovery').set(host.extension.state.errors[0], { marketplace: original, scope: 'project', projectPath: '/project' });
    let managed: Marketplace | undefined;
    Reflect.set(host.extension, 'authentication', { manageMarketplace: async (entry: Marketplace) => { managed = entry; } });
    Reflect.set(host.extension, 'refreshAll', async () => {});
    Object.getPrototypeOf(host.extension).notifyRefresh.call(host.extension);
    host.extension.state.scopeKey = 'workspace:/other';
    pending.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(managed, original);
    assert.equal(host.extension.state.scopeKey, 'workspace:/other');
  }
});

test('marketplace review returns to the original project and refuses a closed project', async () => {
  const pending = deferred<void>();
  const host = harness({ errorChoice: 'Review marketplace', errorWait: pending.promise });
  const marketplace: Marketplace = { name: 'team', source: 'original/team', projectDeclared: true };
  host.extension.state.errors = ['team: invalid reference: release'];
  Reflect.get(host.extension, 'marketplaceRecovery').set(host.extension.state.errors[0], { marketplace, scope: 'project', projectPath: '/project' });
  let opened = '';
  Reflect.set(host.extension, 'selectScope', async (key: string) => { host.extension.state.scopeKey = key; });
  Reflect.set(host.extension, 'openPackageBrowser', async (section: string) => { opened = `${host.extension.state.scopeKey}:${section}`; });
  Object.getPrototypeOf(host.extension).notifyRefresh.call(host.extension);
  host.extension.state.scopeKey = 'workspace:/other';
  pending.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(opened, 'workspace:/project:marketplaces');

  const closed = harness({ errorChoice: 'Review marketplace' });
  closed.extension.state.scopes = closed.extension.state.scopes.filter(item => item.path !== '/project');
  closed.extension.state.errors = ['team: invalid reference: release'];
  Reflect.get(closed.extension, 'marketplaceRecovery').set(closed.extension.state.errors[0], { marketplace, scope: 'project', projectPath: '/project' });
  let ran = false;
  Reflect.set(closed.extension, 'openPackageBrowser', async () => { ran = true; });
  Object.getPrototypeOf(closed.extension).notifyRefresh.call(closed.extension);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ran, false);
  assert.match(closed.errors.at(-1)!, /original marketplace project is no longer open/i);

  const raced = harness({ errorChoice: 'Review marketplace' });
  raced.extension.state.scopeKey = 'workspace:/other';
  raced.extension.state.errors = ['team: invalid reference: release'];
  Reflect.get(raced.extension, 'marketplaceRecovery').set(raced.extension.state.errors[0], { marketplace, scope: 'project', projectPath: '/project' });
  Reflect.set(raced.extension, 'selectScope', async () => { raced.extension.state.scopeKey = 'workspace:/other'; });
  let racedOpen = false;
  Reflect.set(raced.extension, 'openPackageBrowser', async () => { racedOpen = true; });
  Object.getPrototypeOf(raced.extension).notifyRefresh.call(raced.extension);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(racedOpen, false);
  assert.match(raced.errors.at(-1)!, /selected project changed or closed/i);
});

test('catalog recovery shows a read-only report and only evidence-relevant actions', async () => {
  const marketplace: Marketplace = { name: 'team', source: 'org/team', ref: 'release' };
  const scenarios = [
    { error: "team: fatal: couldn't find remote ref release", finding: 'Possible invalid Git ref' },
    { error: 'team: Invalid marketplace manifest JSON: Unexpected token', finding: 'Malformed marketplace catalog' },
    { error: 'team: network unavailable', finding: 'Cause not established' }
  ];
  for (const { error, finding } of scenarios) {
    const host = harness({ errorChoice: 'Show catalog report' });
    host.extension.state.marketplaceConfig = { user: [{ name: 'team', source: 'org/team',
      auth: { status: 'none', repository: 'https://github.com/org/team', provider: 'github', github: true } }] };
    host.extension.state.errors = [error];
    Reflect.get(host.extension, 'marketplaceRecovery').set(error, { marketplace, scope: 'user' });
    Object.getPrototypeOf(host.extension).notifyRefresh.call(host.extension);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(host.errorActions[0], ['Show catalog report', 'Review marketplace', 'Show APM Output']);
    assert.match(host.previews[0].content, new RegExp(finding));
    assert.match(host.previews[0].content, /Source: org\/team\nRef: release/);
    assert.ok(host.previews[0].content.includes(error));
    assert.match(host.previews[0].content, /does not run a new/);
  }
});

test('checking marketplace access updates matching rows without refreshing catalogs', async () => {
  const host = harness();
  const marketplace: Marketplace = { name: 'team', source: 'org/team' };
  const base = { status: 'none' as const, repository: 'https://github.com/org/team', provider: 'github' as const, github: true };
  host.extension.state.marketplaceConfig = {
    user: [{ name: 'team', source: 'org/team', auth: base }],
    project: { label: 'project', manifest: true, entries: [{ name: 'other', source: 'org/team', auth: base }] }
  };
  Reflect.set(host.extension, 'authentication', {
    checkMarketplaceAccess: async () => 'Repository access verified via anonymous.',
    marketplaceAuthentication: async () => ({ ...base, checked: { via: 'anonymous', at: '2026-01-01T12:00:00.000Z' } })
  });
  let broadcasts = 0;
  Reflect.set(host.extension, 'broadcast', () => { broadcasts++; });
  await Object.getPrototypeOf(host.extension).checkMarketplaceAccess.call(host.extension, marketplace);
  assert.equal(host.extension.state.marketplaceConfig.user[0].auth?.status, 'none');
  const userAuth = host.extension.state.marketplaceConfig.user[0].auth;
  const projectAuth = host.extension.state.marketplaceConfig.project?.entries[0].auth;
  assert.ok(userAuth?.status === 'none' && userAuth.checked?.via === 'anonymous');
  assert.ok(projectAuth?.status === 'none' && projectAuth.checked?.via === 'anonymous');
  assert.equal(broadcasts, 1);
  assert.equal(host.counts().refreshes, 0);
  Reflect.set(host.extension, 'authentication', {
    checkMarketplaceAccess: async () => { throw new Error('Repository unavailable'); },
    marketplaceAuthentication: async () => base
  });
  await assert.rejects(Object.getPrototypeOf(host.extension).checkMarketplaceAccess.call(host.extension, marketplace), /Repository unavailable/);
  const failedAuth = host.extension.state.marketplaceConfig.user[0].auth;
  assert.ok(failedAuth?.status === 'none' && !failedAuth.checked);
  assert.equal(host.counts().refreshes, 0);
});

test('package execution failures reach VS Code error notifications', async () => {
  const host = harness({ output: () => ({ stdout: '', stderr: 'Package install failed', exitCode: 1 }) });
  host.panel.mode = 'details';
  host.panel.item = { id: 'one::sample', name: 'sample', marketplace: 'one', version: '1.0.0', installed: false };
  await host.extension.packageAction('install', host.panel, true);
  assert.match(host.confirmations[0], /Install sample.*Scope: project/);
  assert.deepEqual(host.errors, ['Package install failed']);
  assert.equal(host.panel.extra.actionResult?.status, 'failed');
});

test('README privacy guidance uses native notifications without repeating on every render', () => {
  const host = harness();
  const setReadme = (text: string) => Object.getPrototypeOf(host.extension).setReadme.call(host.extension, host.panel, text);
  setReadme('![chart](https://images.example.test/chart.png)');
  setReadme('![chart](https://images.example.test/chart.png)');
  assert.equal(host.notices.length, 1);
  assert.match(host.notices[0], /blocked for privacy/);
  setReadme('![chart](http://images.example.test/chart.png)');
  setReadme('![chart](http://images.example.test/chart.png)');
  assert.equal(host.confirmations.length, 1);
  assert.match(host.confirmations[0], /insecure HTTP/);
});

test('native install failures produce one error notification, not an inline error and a duplicate notification', async () => {
  const host = harness({ picks: [0, 0], inputs: ['org/example'], output: () => ({ stdout: '', stderr: 'Installation denied', exitCode: 1 }) });
  await host.extension.installPackage();
  assert.deepEqual(host.errors, ['Installation denied']);
  assert.equal(host.notices.length, 0, 'Failure must not produce an installation success notification');
});

test('watch mode is a shell-free task outside the bounded mutation queue and supports cancellation', async () => {
  const host = harness();
  await host.run('compile', { '--watch': true });
  await assert.rejects(host.extension.handle({ type: 'scope', key: 'workspace:/other' }, host.panel), /Stop the current command/);
  assert.equal(host.argv.length, 0);
  assert.equal(host.counts().serializations, 0);
  assert.deepEqual(Array.from(host.executions[0].task.execution.args), ['compile', '--watch']);
  assert.equal(host.executions[0].task.execution.options.cwd, '/project');
  assert.equal(host.panel.extra.taskRunning, true);
  await assert.rejects(host.run('compile', { '--watch': true }), /already running/);
  await host.extension.handle({ type: 'cancel' }, host.panel);
  assert.equal(host.counts().terminations, 1);
  host.finish(host.executions[0], 143);
  assert.equal(host.panel.extra.busy, false);
  assert.equal(host.panel.extra.taskRunning, false);
  assert.match(host.panel.extra.result ?? '', /cancelled.*Partial changes may remain/);
  assert.equal(host.panel.extra.error, undefined);
  assert.equal(host.counts().processListeners, 0);
  assert.equal(host.counts().endListeners, 0);
  await host.run('compile', { '--dry-run': true });
  assert.equal(host.counts().serializations, 0);
});

test('initializers preserve the interactive wizard unless defaults or discovery are selected explicitly', async () => {
  for (const id of ['init', 'plugin init']) {
    const host = harness();
    await host.run(id);
    assert.equal(host.executions.length, 1);
    assert.equal(host.executions[0].task.execution.args.includes('--yes'), false);
    host.finish(host.executions[0], 0);
    assert.match(host.panel.extra.result ?? '', /exit code 0/);
    await host.run(id, { '--yes': true });
    assert.equal(host.argv[0].includes('--yes'), true);
    assert.equal(host.executions.length, 1);
  }
  for (const flag of ['--discover', '--apply']) {
    const host = harness();
    await host.run('init', { [flag]: true });
    assert.equal(host.executions.length, 0);
    assert.ok(host.argv[0].includes(flag));
  }
});

test('task lifecycle handles startup failure, quick exits, external termination and extension disposal', async () => {
  const failed = harness({ failStart: true });
  await assert.rejects(failed.run('init'), /Task launch failed/);
  assert.equal(failed.panel.extra.busy, false);
  assert.equal(failed.counts().processListeners + failed.counts().endListeners, 0);

  const fast = harness({ finishDuringStart: true });
  await fast.run('init');
  assert.equal(fast.panel.extra.busy, false);
  assert.match(fast.panel.extra.result ?? '', /exit code 0/);
  assert.equal(fast.counts().refreshes, 1);

  const concurrent = harness();
  const second: Panel = { mode: 'native', extra: {} };
  await concurrent.run('compile', { '--watch': true });
  await concurrent.extension.runCommand({ type: 'command', id: 'compile', args: {}, options: { '--watch': true } }, second);
  concurrent.finish(concurrent.executions[0], 0);
  assert.equal(concurrent.panel.extra.taskRunning, false);
  assert.equal(second.extra.taskRunning, true);
  assert.equal(concurrent.counts().processListeners, 1);
  concurrent.finish(concurrent.executions[1], 1);
  assert.equal(second.extra.taskRunning, false);
  assert.match(second.extra.error ?? '', /did not complete successfully/);
  assert.equal(concurrent.counts().processListeners + concurrent.counts().endListeners, 0);

  const terminated = harness();
  await terminated.run('compile', { '--watch': true });
  terminated.finish(terminated.executions[0]);
  assert.match(terminated.panel.extra.result ?? '', /without an exit code/);
  assert.match(terminated.panel.extra.error ?? '', /did not complete successfully/);

  const disposed = harness();
  await disposed.run('compile', { '--watch': true });
  disposed.extension.dispose();
  assert.equal(disposed.counts().terminations, 1);
  assert.equal(disposed.counts().processListeners + disposed.counts().endListeners, 0);

  const untrusted = harness({ trusted: false });
  await assert.rejects(untrusted.run('init'), /Trust this workspace/);
  assert.equal(untrusted.executions.length, 0);
});

test('simultaneous confirmations cannot launch duplicate tasks on one page', async () => {
  const host = harness();
  const results = await Promise.allSettled([host.run('init'), host.run('init')]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  assert.equal(host.executions.length, 1);
  host.finish(host.executions[0], 0);
  assert.equal(host.counts().processListeners + host.counts().endListeners, 0);
});

test('package previews do not mutate or refresh and applying preserves the preview options', async () => {
  const host = harness();
  host.panel.mode = 'details';
  host.panel.item = { id: 'one::sample', name: 'sample', marketplace: 'one', version: '1.0', installed: false };
  await host.extension.packageAction('previewInstall', host.panel, true);
  assert.deepEqual(Array.from(host.argv[0]), ['install', '--dry-run', 'sample@one']);
  assert.equal(host.counts().serializations, 0);
  assert.equal(host.counts().refreshes, 0);
  assert.equal(host.confirmations.length, 0);
  assert.equal(host.panel.extra.actionResult?.preview, true);
  assert.match(host.panel.extra.actionResult?.summary ?? '', /Preview only/);
  await host.extension.packageAction('applyPreview', host.panel);
  assert.deepEqual(Array.from(host.argv[1]), ['install', 'sample@one']);
  assert.equal(host.confirmations.length, 1);
  assert.equal(host.counts().serializations, 1);
  assert.equal(host.counts().refreshes, 1);
  await assert.rejects(host.extension.packageAction('applyPreview', host.panel), /successful preview/);
});

test('retry retains the original command scope and active commands reject scope changes', async () => {
  const host = harness();
  await host.run('compile', { '--dry-run': true });
  host.panel.scope = { kind: 'workspace', label: 'other', path: '/other' };
  await host.extension.handle({ type: 'retry' }, host.panel);
  assert.equal(host.panel.scope.path, '/project');
  await host.run('compile', { '--watch': true });
  await assert.rejects(host.run('compile'), /already running/);
  host.finish(host.executions[0], 0);
});

test('native initialization collects all CLI fields and initializes the selected directory, not a nested one', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-native-command-'));
  try {
    const host = harness({ root, inputs: ['my-project', '2.3.4', 'My description', 'Example Author'], picks: [[1]] });
    await host.extension.workflow('initialize');
    assert.deepEqual(Array.from(host.argv[0]), ['compile', '--help']);
    assert.deepEqual(Array.from(host.argv[1]), ['init', '--target', 'copilot', '.']);
    assert.deepEqual(Array.from(host.executionInputs[1]!), ['my-project', '2.3.4', 'My description', 'Example Author', 'y']);
    assert.deepEqual(host.prompts, Array.from({ length: 5 }, (_, i) => `Initialize APM project (${i + 1}/5)`));
    for (const value of ['my-project', '2.3.4', 'My description', 'Example Author', 'copilot']) assert.ok(host.confirmationDetails[0].includes(value));
    assert.match(await readFile(join(root, 'apm.yml'), 'utf8'), /My description/);
    assert.deepEqual(host.opened, [join(root, 'apm.yml')]);
    assert.equal(host.executions.length, 0, 'Initialization must not launch a CLI wizard');
    await writeFile(join(root, 'apm.yml'), 'name: existing\n');
    const existing = harness({ root });
    await existing.extension.workflow('initialize');
    assert.equal(existing.argv.length, 0, 'Existing manifests are opened, not overwritten');
    const cancelled = harness({ root: join(root, 'other') });
    await cancelled.extension.workflow('initialize');
    assert.equal(cancelled.argv.length, 0);
    assert.equal(cancelled.confirmations.length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('project context actions reject nested and external resources instead of using another project', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-context-scope-'));
  try {
    await writeFile(join(root, 'apm.yml'), 'name: root\n');
    const rootFolder = harness({ root });
    await rootFolder.extension.workflow('initialize', { scheme: 'file', fsPath: root });
    assert.deepEqual(rootFolder.opened, [join(root, 'apm.yml')]);

    const rootManifest = harness({ root });
    await rootManifest.extension.workflow('validate', { scheme: 'file', fsPath: join(root, 'apm.yml') });
    assert.deepEqual(Array.from(rootManifest.argv[0]), ['compile', '--validate']);
    assert.equal(rootManifest.executionScopes[0]?.path, root);

    for (const [workflow, path] of [
      ['initialize', join(root, 'nested')],
      ['validate', join(root, 'nested', 'apm.yml')],
      ['previewCompile', join(root, 'nested', 'apm.yml')],
      ['auditWorkspace', join(root, 'nested', 'apm.yml')]
    ] as const) {
      const host = harness({ root });
      await assert.rejects(host.extension.workflow(workflow, { scheme: 'file', fsPath: path }), /workspace folder root/);
      assert.equal(host.argv.length, 0);
      assert.equal(host.opened.length, 0);
    }

    const external = harness({ root });
    Reflect.set(external.vscode.workspace, 'getWorkspaceFolder', () => undefined);
    await assert.rejects(external.extension.workflow('validate', { scheme: 'file', fsPath: '/outside/apm.yml' }), /workspace folder root/);
    assert.equal(external.argv.length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('cancelling any initialization field or target choice never starts initialization', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-init-cancel-'));
  try {
    for (let step = 0; step < 5; step++) {
      const host = harness({ root, inputs: ['sample', '1.2.3', 'Description', 'Author'].slice(0, step) });
      await host.extension.workflow('initialize');
      assert.equal(host.argv.some(args => args[0] === 'init'), false);
      assert.equal(host.confirmations.length, 0);
    }
    const auto = harness({ root, inputs: ['sample', '1.2.3', 'Description', 'Author'], picks: [[]] });
    await auto.extension.workflow('initialize');
    assert.deepEqual(Array.from(auto.argv[1]), ['init', '.'], 'Empty selection leaves target detection to APM');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('only the project name is required and blank metadata uses CLI defaults', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-init-optional-'));
  try {
    const host = harness({ root, inputs: ['sample', '', '  ', ''], picks: [[]] });
    await host.extension.workflow('initialize');
    assert.deepEqual(Array.from(host.executionInputs[1]!), ['sample', '', '', '', 'y']);
    assert.match(host.confirmationDetails[0], /Version: APM default\nDescription: APM default\nAuthor: APM default/);
    assert.deepEqual(JSON.parse(await readFile(join(root, 'apm.yml'), 'utf8')), {
      name: 'sample', version: '1.0.0', description: 'Detected description', author: 'Detected author'
    });
    assert.deepEqual(host.opened, [join(root, 'apm.yml')]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('initialization confirmation can be cancelled and newly created manifests are not overwritten', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-init-protect-'));
  try {
    const values = { root, inputs: ['sample', '1.2.3', 'Description', 'Author'], picks: [[]] };
    const cancelled = harness({ ...values, cancelConfirmation: true });
    await cancelled.extension.workflow('initialize');
    assert.equal(cancelled.argv.some(args => args[0] === 'init'), false);
    const raced = harness({ ...values, onConfirmation: () => writeFile(join(root, 'apm.yml'), 'name: keep-existing\n') });
    await assert.rejects(raced.extension.workflow('initialize'), /created while initialization was being configured/);
    assert.equal(raced.argv.some(args => args[0] === 'init'), false);
    assert.equal(await readFile(join(root, 'apm.yml'), 'utf8'), 'name: keep-existing\n');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('native validation, previews and doctor execute without command forms or unnecessary confirmation', async () => {
  for (const [workflow, args] of [
    ['validate', ['compile', '--validate']],
    ['previewCompile', ['compile', '--dry-run']],
    ['doctor', ['doctor']]
  ] as const) {
    const host = harness();
    await host.extension.workflow(workflow);
    assert.deepEqual(Array.from(host.argv[0]), [...args]);
    assert.equal(host.confirmations.length, 0);
    assert.equal(host.executions.length, 0);
    assert.equal(host.previews.length, 1);
    assert.equal(host.notices.length, 1);
    assert.equal(host.counts().serializations, 0);
  }
  const failed = harness({ output: () => ({ stdout: '', stderr: 'Validation failed', exitCode: 2 }) });
  await assert.rejects(failed.extension.workflow('validate'), /exited with code 2/);
  const untrusted = harness({ trusted: false });
  await assert.rejects(untrusted.extension.workflow('validate'), /Trust/);
  assert.equal(untrusted.argv.length, 0);
});

test('untrusted error recovery opens workspace trust instead of offering unusable commands', async () => {
  const untrusted = harness({ trusted: false, errorChoice: 'Manage Workspace Trust' });
  untrusted.extension.report(new Error('Trust this workspace before running APM.'), {
    mode: 'native', extra: {}, retry: async () => assert.fail('Retry must not run while untrusted')
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(untrusted.errorActions[0], ['Show APM Output', 'Manage Workspace Trust']);
  assert.ok(untrusted.commands.includes('workbench.trust.manage'));
  assert.equal(untrusted.argv.length, 0);

  const trusted = harness();
  trusted.extension.report(new Error('APM operation failed.'));
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(trusted.errorActions[0].includes('Run Doctor'));
  assert.ok(!trusted.errorActions[0].includes('Manage Workspace Trust'));
});

test('policy explanations and read-only trust reports bypass the contract mutation annotation', async () => {
  const packageItem: PackageItem = {
    id: 'owner/repo', name: 'repo', marketplace: '', version: 'v1', source: 'owner/repo', installed: true,
    scope: { kind: 'workspace', label: 'project', path: '/project' }
  };
  const explanation = harness({
    installed: [packageItem], picks: [0],
    output: args => ({ stdout: args[0] === 'policy' ? 'Effective decision: denied' : '', stderr: '', exitCode: 0 })
  });
  await explanation.extension.workflow('policy');
  assert.deepEqual(Array.from(explanation.argv[0]), ['policy', 'explain', 'owner/repo']);
  assert.equal(explanation.confirmations.length, 0);
  assert.match(explanation.previews[0].content, /Effective decision: denied/);

  const globalScope: Scope = { kind: 'global', label: 'User', path: '/home/test/.apm' };
  const globalExplanation = harness({
    scope: globalScope, installed: [{ ...packageItem, scope: globalScope }], picks: [0],
    output: () => ({ stdout: 'Global decision: allowed', stderr: '', exitCode: 0 })
  });
  await globalExplanation.extension.workflow('policy');
  assert.deepEqual(Array.from(globalExplanation.argv[0]), ['policy', 'explain', '--global', 'owner/repo']);
  assert.equal(globalExplanation.executionScopes[0]?.kind, 'global');
  assert.match(globalExplanation.previews[0].content, /Global decision: allowed/);
  assert.deepEqual(Array.from(globalExplanation.capabilityChecks[0].command), ['policy', 'explain']);
  assert.deepEqual(Array.from(globalExplanation.capabilityChecks[0].flags), ['--global']);

  const unsupported = harness({ scope: globalScope, installed: [{ ...packageItem, scope: globalScope }], picks: [0], supported: false });
  await assert.rejects(unsupported.extension.workflow('policy'), /cannot explain user package policy/);
  assert.equal(unsupported.argv.length, 0);

  const report = harness({
    picks: [2],
    output: args => ({ stdout: args.join(' '), stderr: '', exitCode: 0 })
  });
  await report.extension.reviewExecutableTrust();
  assert.deepEqual(Array.from(report.argv[0]), ['approve', '--pending']);
  assert.equal(report.confirmations.length, 0);
  assert.match(report.previews[0].content, /approve --pending/);

  const status = harness({
    picks: [0],
    output: args => ({ stdout: args[0] === 'policy' ? '{"source":"org","rules":[]}' : '', stderr: '', exitCode: 0 })
  });
  await status.extension.reviewExecutableTrust();
  assert.deepEqual(Array.from(status.argv[0]), ['policy', 'status', '--json']);
  assert.match(status.previews[0].content, /"source": "org"/);
});

test('executable trust changes preserve package scope and confirm the personal destination', async () => {
  const globalScope: Scope = { kind: 'global', label: 'User', path: '/home/test/.apm' };
  const packageItem: PackageItem = {
    id: 'owner/repo', name: 'repo', marketplace: '', version: 'v1', source: 'owner/repo', installed: true, scope: globalScope
  };
  const approved = harness({ installed: [packageItem], picks: [2, 0, 0, 0] });
  await approved.extension.manageExecutableTrust();
  assert.deepEqual(Array.from(approved.argv[0]), ['approve', '--user', '--global', 'owner/repo']);
  assert.equal(approved.executionScopes[0]?.kind, 'global');
  assert.match(approved.confirmations[0], /your personal APM configuration/);
  assert.match(approved.confirmations[0], /Only proceed for sources you trust/);
  assert.match(approved.previews[0].content, /Exit code: 0/);

  const denied = harness({ installed: [packageItem], picks: [2, 0, 1, 0], cancelConfirmation: true });
  await denied.extension.manageExecutableTrust();
  assert.match(denied.confirmations[0], /Deny executable primitives for owner\/repo/);
  assert.equal(denied.argv.length, 0);
});

test('executable trust reports preserve global scope without a workspace', async () => {
  const global: Scope = { kind: 'global', label: 'User', path: '/home/test/.apm' };
  for (const [index, args] of [
    [0, ['policy', 'status', '--json', '--global']],
    [1, ['policy', 'status', '--json', '--no-cache', '--global']],
    [2, ['approve', '--pending', '--global']],
    [3, ['approve', '--list', '--global']]
  ] as const) {
    const host = harness({
      scope: global, picks: [index],
      output: command => ({ stdout: command[0] === 'policy' ? '{"source":"global"}' : 'Global trust report.', stderr: '', exitCode: 0 })
    });
    host.extension.state.scopes = [global];
    await host.extension.reviewExecutableTrust();
    assert.deepEqual(Array.from(host.argv[0]), [...args]);
    assert.equal(host.executionScopes[0]?.kind, 'global');
    assert.match(host.previews[0].title, /User/);
    assert.ok(host.capabilityChecks[0].flags.includes('--global'));
    assert.equal(host.confirmations.length, 0);
  }

  const unsupported = harness({ scope: global, picks: [2], supported: false });
  unsupported.extension.state.scopes = [global];
  await assert.rejects(unsupported.extension.reviewExecutableTrust(), /cannot report user executable trust/);
  assert.equal(unsupported.argv.length, 0);
});

test('shared executable trust changes require an existing project manifest', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-trust-policy-'));
  try {
    await writeFile(join(root, 'apm.yml'), 'name: trust-policy\n');
    const packageItem: PackageItem = {
      id: 'owner/repo', name: 'repo', marketplace: '', version: 'v1', source: 'owner/repo', installed: true,
      scope: { kind: 'workspace', label: 'project', path: root }
    };
    const host = harness({ root, installed: [packageItem], picks: [0, 0, 0, 0] });
    await host.extension.manageExecutableTrust();
    assert.deepEqual(Array.from(host.argv[0]), ['approve', 'owner/repo']);
    assert.match(host.confirmations[0], /the shared apm\.yml in project/);
    assert.equal(host.executionScopes[0]?.path, root);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('marketplace health offers explicit offline checks and preserves failing reports', async () => {
  const host = harness({
    picks: [1],
    output: args => ({
      stdout: args.includes('--offline') ? 'Marketplace entry could not be resolved from cache.' : '',
      stderr: '', exitCode: 1
    })
  });
  await host.extension.marketplaceHealth();
  assert.deepEqual(Array.from(host.argv[0]), ['marketplace', 'check', '--offline']);
  assert.match(host.previews[0].content, /Marketplace entry could not be resolved from cache/);
  assert.match(host.previews[0].content, /Exit code: 1/);
  assert.match(host.confirmations[0], /reported findings or exited with code 1/);
  assert.match(host.choices[0].labels[1], /authored.*offline/i);
});

test('marketplace health offers registered reports without a workspace and selects projects only for authoring checks', async () => {
  const global: Scope = { kind: 'global', label: 'User', path: '/home/test/.apm' };
  const noWorkspace = harness({
    scope: global, picks: [0, 0], registeredMarketplaces: [{ name: 'central', source: '/catalog' }],
    output: () => ({ stdout: 'Valid marketplace.', stderr: '', exitCode: 0 })
  });
  noWorkspace.extension.state.scopes = [global];
  await noWorkspace.extension.marketplaceHealth();
  assert.deepEqual(noWorkspace.choices[0].labels, [
    'Validate a user-registered marketplace (network)', 'Audit user-registered marketplace dependencies (network)',
    'Strict audit of user-registered marketplace dependencies'
  ]);
  assert.deepEqual(Array.from(noWorkspace.argv[0]), ['marketplace', 'validate', 'central']);
  assert.equal(noWorkspace.executionScopes[0]?.kind, 'global');

  const project = harness({
    scope: global, picks: [1, 1], output: () => ({ stdout: 'Offline check.', stderr: '', exitCode: 0 })
  });
  await project.extension.marketplaceHealth();
  assert.deepEqual(project.choices[1].labels, ['project', 'other']);
  assert.deepEqual(Array.from(project.argv[0]), ['marketplace', 'check', '--offline']);
  assert.equal(project.executionScopes[0]?.path, '/other');
});

test('marketplace authoring reports keep the original project while the report picker is open', async () => {
  const host = harness({ picks: [1], output: () => ({ stdout: 'Offline check.', stderr: '', exitCode: 0 }) });
  let selected = host.extension.state.scopes[0];
  Reflect.set(host.extension, 'scope', () => selected);
  const pick = host.vscode.window.showQuickPick;
  host.vscode.window.showQuickPick = async (items, input) => {
    const result = await pick(items, input);
    selected = host.extension.state.scopes[1];
    return result;
  };
  await host.extension.marketplaceHealth();
  assert.equal(host.executionScopes[0]?.path, '/project');
  assert.match(host.previews[0].title, /project/);

  const closed = harness({ picks: [1] });
  const pickBeforeClose = closed.vscode.window.showQuickPick;
  closed.vscode.window.showQuickPick = async (items, input) => {
    const result = await pickBeforeClose(items, input);
    closed.extension.state.scopes = closed.extension.state.scopes.filter(scope => scope.path !== '/project');
    return result;
  };
  await assert.rejects(closed.extension.marketplaceHealth(), /selected APM project is no longer open/);
  assert.equal(closed.argv.length, 0);
});

test('marketplace validation and audit select the user registration, not a project override', async () => {
  const project = [
    { name: 'central', source: 'https://project.example.test/catalog', projectDeclared: true },
    { name: 'project-only', source: 'https://project.example.test/only', projectDeclared: true }
  ];
  const registered = [{ name: 'central', source: 'https://user.example.test/catalog?token=synthetic-secret', ref: 'main', path: 'nested/marketplace.json' }];
  for (const [index, command, strict] of [[5, 'validate', false], [6, 'audit', false], [7, 'audit', true]] as const) {
    const host = harness({
      picks: [index, 0], marketplaces: project, registeredMarketplaces: registered,
      output: () => ({ stdout: 'Marketplace report.', stderr: '', exitCode: 0 })
    });
    await host.extension.marketplaceHealth();
    assert.deepEqual(host.choices[1].labels, ['central']);
    assert.match(host.choices[1].details[0]!, /User registry: https:\/\/user\.example\.test\/catalog\?token=\[redacted\]/);
    assert.match(host.choices[1].details[0]!, /nested\/marketplace\.json/);
    assert.doesNotMatch(host.choices[1].details[0]!, /synthetic-secret|project\.example/);
    assert.deepEqual(Array.from(host.argv[0]), ['marketplace', command, ...(strict ? ['--strict'] : []), 'central']);
    assert.deepEqual(host.registryCommands, [
      ['marketplace', command, ...(strict ? ['--strict'] : [])],
      ['marketplace', command, ...(strict ? ['--strict'] : []), 'central']
    ]);
    assert.equal(host.executionScopes[0]?.kind, 'global');
    assert.match(host.previews[0].title, /User registry/);
    assert.equal(host.confirmations.length, 0);
  }

  const absent = harness({ picks: [5], marketplaces: project, registeredMarketplaces: [] });
  await assert.rejects(absent.extension.marketplaceHealth(), /No user-registered marketplaces/);
  assert.equal(absent.argv.length, 0);

  const changed = harness({ picks: [5, 0], registryReads: [registered, [{ ...registered[0], ref: 'changed' }]] });
  await assert.rejects(changed.extension.marketplaceHealth(), /selected user marketplace changed/i);
  assert.equal(changed.argv.length, 0);

  const duplicate = harness({ picks: [5, 0], registeredMarketplaces: [registered[0], { ...registered[0], name: 'CENTRAL' }] });
  await assert.rejects(duplicate.extension.marketplaceHealth(), /duplicate marketplace names/i);
  assert.equal(duplicate.argv.length, 0);

  const invalid = harness({ picks: [5, 0], registeredMarketplaces: [{ name: '--help', source: '/catalog' }] });
  await assert.rejects(invalid.extension.marketplaceHealth(), /invalid name/i);
  assert.equal(invalid.argv.length, 0);
});

test('MCP registry discovery opens in-page search or details and keeps APM reports explicit', async () => {
  const opened: unknown[][] = [];
  for (const [pick, input, expected] of [[0, undefined, { query: '' }], [1, 'issue tracker', { query: 'issue tracker' }], [2, 'io.github.example/issues', { name: 'io.github.example/issues' }]] as const) {
    const host = harness({ picks: [pick], inputs: input === undefined ? [] : [input] });
    Reflect.set(host.extension, 'openMcpPage', async (...args: unknown[]) => { opened.push(args); });
    await host.extension.discoverMcpServers();
    assert.equal(host.argv.length, 0, 'Discovery opens the package browser instead of running APM');
    assert.equal((opened.at(-1)![0] as Scope).kind, 'workspace');
    assert.equal(JSON.stringify(opened.at(-1)![1]), JSON.stringify(expected));
  }
  const cancelled = harness({ picks: [1], inputs: [undefined] });
  Reflect.set(cancelled.extension, 'openMcpPage', async () => { throw new Error('Cancelled input must not open a page.'); });
  await cancelled.extension.discoverMcpServers();

  const host = harness({
    output: args => ({
      stdout: args[1] === 'search' ? 'io.github.example/issues  Issue tracking server' : 'io.github.example/all',
      stderr: 'Registry used: https://registry.example.test',
      exitCode: args[1] === 'search' ? 1 : 0
    })
  });
  const context = { mode: 'gallery', gallery: true, extra: {} };
  const registryUrl = process.env.MCP_REGISTRY_URL;
  process.env.MCP_REGISTRY_URL = 'https://registry.example.test/';
  try {
    await host.extension.handle({ type: 'mcpSearch', action: 'report', query: 'issue tracker', projectKey: 'workspace:/project' }, context as never);
    await host.extension.handle({ type: 'mcpSearch', action: 'report', query: '' }, context as never);
  } finally { if (registryUrl === undefined) delete process.env.MCP_REGISTRY_URL; else process.env.MCP_REGISTRY_URL = registryUrl; }
  assert.deepEqual(host.argv.map(args => Array.from(args)), [['mcp', 'search', 'issue tracker'], ['mcp', 'list']]);
  assert.match(host.previews[0].content, /Exit code: 1/);
  assert.match(host.previews[0].content, /Issue tracking server/);
  assert.match(host.previews[0].title, /MCP registry search: "issue tracker" \(https:\/\/registry\.example\.test\)/, 'Reports name the query and registry');
  assert.match(host.previews[1].title, /MCP registry servers \(https:\/\/registry\.example\.test\)/);
  assert.equal(host.executionScopes[0]?.kind, 'workspace');
  assert.equal(host.executionScopes[1]?.kind, 'global', 'Without a project key, the report runs in the global scope');
  assert.equal(Reflect.get(context.extra, 'mcpSearch'), undefined, 'Reports do not change the search page');
});

test('MCP discovery opens the existing package browser and handles pending detail lookups', async () => {
  const host = harness();
  const scope = host.extension.state.scopes[0]!;
  const messages: unknown[] = [], shown: unknown[][] = [];
  const context = {
    mode: 'details', gallery: true, extra: {},
    panel: { reveal() {} }, webview: { postMessage: async (message: unknown) => { messages.push(message); return true; } }
  };
  host.extension.panels.set('gallery', context as never);
  Reflect.set(host.extension, 'send', (target: { mode: string }) => { assert.equal(target.mode, 'gallery'); });
  Reflect.set(host.extension, 'showMcpDetails', async (...args: unknown[]) => {
    assert.equal((args[0] as { mode: string }).mode, 'gallery');
    shown.push(args);
  });
  await Reflect.get(host.extension, 'openMcpPage').call(host.extension, scope, { name: 'remote' });
  assert.equal(JSON.stringify(messages), JSON.stringify([{ type: 'showSection', section: 'mcp' }]));
  assert.deepEqual(shown[0].slice(1), ['project', 'remote', 'workspace:/project', false, true]);

  const pendingMessages: unknown[] = [], pendingShown: unknown[][] = [];
  const pendingContext = {
    mode: 'gallery', gallery: true, extra: {},
    pendingMcp: { scope: 'project', projectKey: 'workspace:/project', name: 'unlisted' },
    panel: { reveal() {} },
    webview: { postMessage: async (message: unknown) => { pendingMessages.push(message); return true; } }
  };
  const panels = new Map<string, unknown>([['gallery', pendingContext]]);
  Reflect.set(host.extension, 'panels', panels);
  Reflect.set(host.extension, 'pendingGallerySection', 'mcp');
  Reflect.set(host.extension, 'send', () => {});
  Reflect.set(host.extension, 'refresh', async () => {});
  Reflect.set(host.extension, 'showMcpDetails', async (...args: unknown[]) => { pendingShown.push(args); });
  await Reflect.get(host.extension, 'openMcpPage').call(host.extension, scope, { name: 'newer' });
  assert.equal((pendingContext as { pendingMcp?: unknown }).pendingMcp, undefined, 'A newer lookup replaces the pending lookup before ready');
  assert.deepEqual(pendingShown.map(args => args[2]), ['newer']);
  await host.extension.handle({ type: 'ready' }, pendingContext as never);
  assert.equal(JSON.stringify(pendingMessages), JSON.stringify([
    { type: 'showSection', section: 'mcp' }, { type: 'showSection', section: 'mcp' }
  ]));
  assert.deepEqual(pendingShown.map(args => args[2]), ['newer'], 'Ready must not replay the older lookup');
  assert.deepEqual(pendingShown[0].slice(1), ['project', 'newer', 'workspace:/project', false, true]);

  const refreshed: unknown[][] = [];
  Reflect.set(host.extension, 'showMcpDetails', async (...args: unknown[]) => { refreshed.push(args); });
  await host.extension.handle({ type: 'mcp', action: 'refreshDetails', scope: 'project', name: 'unlisted', projectKey: 'workspace:/project' }, {
    mode: 'gallery', gallery: true, extra: { mcpDetail: { scope: 'project', projectKey: 'workspace:/project', name: 'unlisted', lookup: true } }
  } as never);
  assert.deepEqual(refreshed[0].slice(1), ['project', 'unlisted', 'workspace:/project', true, true]);

  let finishRefresh!: () => void;
  const slowRefresh = new Promise<void>(resolve => { finishRefresh = resolve; });
  Reflect.set(host.extension, 'refresh', () => slowRefresh);
  const raceContext = {
    mode: 'gallery', gallery: true, extra: {},
    pendingMcp: { scope: 'project', projectKey: 'workspace:/project', name: 'old' },
    panel: { reveal() {} }, webview: { postMessage: async () => true }
  };
  panels.set('race', raceContext);
  const raceShown: unknown[][] = [];
  Reflect.set(host.extension, 'showMcpDetails', async (...args: unknown[]) => {
    raceShown.push(args);
    const target = args[0] as { pageGeneration?: number };
    target.pageGeneration = (target.pageGeneration ?? 0) + 1;
  });
  const ready = host.extension.handle({ type: 'ready' }, raceContext as never);
  assert.equal(raceContext.pendingMcp, undefined, 'Consume pending details before awaiting refresh');
  await Reflect.get(host.extension, 'openMcpPage').call(host.extension, scope, { name: 'newer' });
  finishRefresh();
  await ready;
  assert.deepEqual(raceShown.map(args => args[2]), ['newer'], 'Do not replace a newer lookup after refresh');

  let finishClosedRefresh!: () => void;
  const closedRefresh = new Promise<void>(resolve => { finishClosedRefresh = resolve; });
  Reflect.set(host.extension, 'refresh', () => closedRefresh);
  const closedContext = {
    mode: 'gallery', gallery: true, extra: {},
    pendingMcp: { scope: 'project', projectKey: 'workspace:/project', name: 'must-not-reopen' },
    panel: { reveal() {} }, webview: { postMessage: async () => true }
  };
  panels.set('closed-search', closedContext);
  const closedReady = host.extension.handle({ type: 'ready' }, closedContext as never);
  await host.extension.handle({ type: 'mcpSearch', action: 'close' }, closedContext as never);
  finishClosedRefresh();
  await closedReady;
  assert.deepEqual(raceShown.map(args => args[2]), ['newer'], 'Closing search invalidates an older pending page while refresh is running');

  let finishDisposedRefresh!: () => void;
  const disposedRefresh = new Promise<void>(resolve => { finishDisposedRefresh = resolve; });
  Reflect.set(host.extension, 'refresh', () => disposedRefresh);
  const disposedContext = {
    mode: 'gallery', gallery: true, extra: {},
    pendingMcp: { scope: 'project', projectKey: 'workspace:/project', name: 'closed' },
    panel: { reveal() {} }, webview: { postMessage: async () => true }
  };
  panels.set('disposed', disposedContext);
  const disposedReady = host.extension.handle({ type: 'ready' }, disposedContext as never);
  Reflect.get(host.extension, 'forgetPanel').call(host.extension, 'disposed', disposedContext);
  finishDisposedRefresh();
  await disposedReady;
  assert.deepEqual(raceShown.map(args => args[2]), ['newer'], 'Do not start a pending lookup for a disposed browser');
});

test('MCP commands delegate to the manager and run mutations serialized with progress and refresh', async () => {
  const host = harness({ output: () => ({ stdout: 'Added', stderr: '', exitCode: 0 }) });
  const runs: unknown[][] = [];
  Reflect.set(host.extension, 'mcpManager', { run: async (...args: unknown[]) => { runs.push(args); } });
  await host.extension.installMcpServer();
  await host.extension.handle({ type: 'mcp', action: 'remove', scope: 'global', name: 'fetch' }, { mode: 'gallery', gallery: true, extra: {} });
  assert.deepEqual(runs, [['add'], ['remove', 'global', 'fetch', undefined]]);

  const global: Scope = { kind: 'global', label: 'User', path: '/home/test/.apm' };
  const execute: (scope: Scope, title: string, args: string[]) => Promise<{
    exitCode: number; status: string; command: string; scope: string
  }> = Reflect.get(host.extension, 'executeMutation').bind(host.extension);
  const result = await execute(global, 'Adding MCP server fetch', ['install', '--mcp', 'fetch', '--global']);
  assert.equal(result.exitCode, 0);
  assert.equal(result.status, 'success');
  assert.equal(result.command, 'apm install --mcp fetch --global');
  assert.equal(result.scope, 'User');
  assert.deepEqual(Array.from(host.argv[0]), ['install', '--mcp', 'fetch', '--global']);
  assert.equal(host.executionScopes[0]?.kind, 'global');
  assert.deepEqual(host.progressLocations, [1]);
  assert.ok(host.progressMessages.some(message => /Starting APM|Preparing authentication/.test(message)));
  assert.equal(host.counts().serializations, 1);
  assert.equal(host.counts().refreshes, 1);

  const untrusted = harness({ trusted: false });
  await assert.rejects(Reflect.get(untrusted.extension, 'executeMutation').call(untrusted.extension, global, 'Add', ['install']), /Trust this workspace/);
  assert.equal(untrusted.argv.length, 0);
});

test('MCP mutations drain settings sync before registry revalidation in the mutation queue', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-mcp-mutation-sync-'));
  try {
    const apmHome = join(root, '.apm');
    await mkdir(apmHome);
    await writeFile(join(apmHome, 'config.json'), JSON.stringify({ mcp_registry_url: 'https://registry.example' }));
    const scope: Scope = { kind: 'workspace', label: 'project', path: root };
    const host = harness({ root, scope });
    const serialize = Object.getPrototypeOf(host.extension).serialize.bind(host.extension) as <T>(key: string, operation: () => Promise<T>) => Promise<T>;
    Reflect.set(host.extension, 'serialize', serialize);
    let syncFinished = false, syncCalls = 0, registryUrl: string | undefined;
    Reflect.set(host.extension, 'settingsSync', {
      settled: async () => {
        syncCalls++;
        await serialize('apm-mutations', async () => { syncFinished = true; });
      }
    });
    const readRegistryAt = Reflect.get(host.extension, 'readMcpRegistryAt') as (...args: unknown[]) => Promise<{ url: string }>;
    const execute: (scope: Scope, title: string, args: string[], requireManifest: boolean, beforeExecute: () => Promise<void>) => Promise<{ exitCode: number }> =
      Reflect.get(host.extension, 'executeMutation').bind(host.extension);
    const mutation = execute(scope, 'Adding MCP server server', ['install', '--mcp', 'server'], false, async () => {
      assert.equal(syncFinished, true, 'Settings sync must finish before the mutation acquires the queue');
      registryUrl = (await readRegistryAt.call(host.extension, root, undefined, { ...process.env, APM_HOME: apmHome })).url;
    });
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        mutation,
        new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('MCP mutation deadlocked with settings sync')), 1000); })
      ]);
    } finally { if (timeout) clearTimeout(timeout); }
    assert.equal(syncCalls, 1, 'The in-queue registry check must not wait on settings sync again');
    assert.equal(registryUrl, 'https://registry.example');
    assert.deepEqual(Array.from(host.argv[0]), ['install', '--mcp', 'server']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('MCP registry details load in place anonymously, reuse a cache, and ignore self-defined servers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-mcp-details-'));
  const env = { MCP_REGISTRY_URL: process.env.MCP_REGISTRY_URL, PROXY_REGISTRY_ONLY: process.env.PROXY_REGISTRY_ONLY, APM_HOME: process.env.APM_HOME };
  try {
    delete process.env.MCP_REGISTRY_URL; delete process.env.PROXY_REGISTRY_ONLY; process.env.APM_HOME = join(root, '.apm');
    await writeFile(join(root, 'apm.yml'), 'name: demo\ndependencies:\n  mcp:\n    - name: io.github.example/server\n      version: 1.0.0\n    - name: local\n      registry: false\n      transport: stdio\n      command: x\n');
    const host = harness({ root, scope: { kind: 'workspace', label: 'project', path: root } });
    const requests: { url: string; init?: RequestInit }[] = [];
    Reflect.set(host.extension, 'mcpDetailCache', new Map());
    Reflect.set(host.extension, 'readMcpManifest', async (path: string) => readFile(join(path, 'apm.yml'), 'utf8'));
    Reflect.set(host.extension, 'mcpRegistryFetch', async (url: string, init?: RequestInit) => {
      requests.push({ url, init });
      return new Response(JSON.stringify({ server: { name: 'io.github.example/server', description: 'Example', version: '1.0.0' },
        _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', isLatest: true } } }), { status: 200 });
    });
    const sent: unknown[] = [];
    Reflect.set(host.extension, 'send', (context: { extra: { mcpDetail?: unknown } }) => { sent.push(structuredClone(context.extra.mcpDetail)); });
    const context = { mode: 'gallery', gallery: true, extra: {} } as never;
    await host.extension.handle({ type: 'mcp', action: 'details', scope: 'project', name: 'io.github.example/server' }, context);
    assert.ok(requests.length, JSON.stringify(sent));
    assert.equal(requests[0].url, 'https://api.mcp.github.com/v0.1/servers/io.github.example%2Fserver/versions/1.0.0');
    assert.equal(requests[0].init?.credentials, 'omit');
    assert.deepEqual(sent.map(view => (view as { loading: boolean }).loading), [true, true, false]);
    const detail = sent.at(-1) as { server: { description: string }; registry: { source: string }; error?: string };
    assert.equal(detail.error, undefined);
    assert.equal(detail.server.description, 'Example');
    assert.equal(detail.registry.source, 'default');

    await host.extension.handle({ type: 'mcp', action: 'details', scope: 'project', name: 'io.github.example/server' }, context);
    assert.equal(requests.length, 1, 'A recent result is reused');
    await host.extension.handle({ type: 'mcp', action: 'refreshDetails', scope: 'project', name: 'io.github.example/server' }, context);
    assert.equal(requests.length, 2, 'Refresh bypasses the cache');

    await host.extension.handle({ type: 'back' }, context);
    assert.equal(sent.at(-1), undefined, 'Back closes the detail page');
    await host.extension.handle({ type: 'mcp', action: 'details', scope: 'project', name: 'local' }, context);
    assert.match((sent.at(-1) as { error: string }).error, /self-defined/);
    assert.equal(requests.length, 2);

    await Reflect.get(host.extension, 'showMcpDetails').call(host.extension, context, 'project', 'unlisted', 'workspace:/project', false, true);
    assert.equal((sent.at(-1) as { lookup?: boolean }).lookup, true);
    assert.equal(requests.length, 3, 'Discovery can load a registry server that is not declared locally');
  } finally {
    for (const [key, value] of Object.entries(env)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await rm(root, { recursive: true, force: true });
  }
});

test('MCP details use global APM_HOME relative to the CLI working directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-mcp-global-home-'));
  const env = { MCP_REGISTRY_URL: process.env.MCP_REGISTRY_URL, PROXY_REGISTRY_ONLY: process.env.PROXY_REGISTRY_ONLY, APM_HOME: process.env.APM_HOME };
  try {
    delete process.env.MCP_REGISTRY_URL; delete process.env.PROXY_REGISTRY_ONLY; process.env.APM_HOME = 'custom';
    const globalPath = join(root, '.apm');
    await mkdir(globalPath, { recursive: true });
    await writeFile(join(globalPath, 'apm.yml'), 'dependencies:\n  mcp:\n    - name: example\n    - name: explicit\n      registry: https://explicit.example\n');
    await mkdir(join(root, 'custom'));
    await writeFile(join(root, 'custom', 'config.json'), JSON.stringify({ mcp_registry_url: 'https://proxy.example' }));
    await mkdir(join(globalPath, 'custom'));
    await writeFile(join(globalPath, 'custom', 'config.json'), JSON.stringify({ mcp_registry_url: 'https://wrong.example' }));
    const host = harness({ home: root });
    const global = host.extension.state.scopes.find(scope => scope.kind === 'global')!;
    global.path = globalPath;
    const requests: string[] = [];
    Reflect.set(host.extension, 'mcpDetailCache', new Map());
    Reflect.set(host.extension, 'readMcpManifest', async (path: string) => readFile(join(path, 'apm.yml'), 'utf8'));
    Reflect.set(host.extension, 'mcpRegistryFetch', async (url: string) => {
      requests.push(url);
      return new Response(JSON.stringify({ server: { name: 'example' } }));
    });
    const context = { mode: 'gallery', gallery: true, extra: {} } as never;
    await host.extension.handle({ type: 'mcp', action: 'details', scope: 'global', name: 'example' }, context);
    assert.ok(requests.length, JSON.stringify((context as { extra: unknown }).extra));
    assert.match(requests[0], /^https:\/\/proxy\.example\//);

    await writeFile(join(root, 'custom', 'config.json'), '{');
    process.env.MCP_REGISTRY_URL = 'http://invalid-lower-priority.example';
    await host.extension.handle({ type: 'mcp', action: 'details', scope: 'global', name: 'explicit' }, context);
    assert.match(requests[1], /^https:\/\/explicit\.example\//);
  } finally {
    for (const [key, value] of Object.entries(env)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await rm(root, { recursive: true, force: true });
  }
});

test('MCP details ignore stale manifest reads and keep manifest failures in the detail view', async () => {
  const host = harness();
  const reads: ((text: string) => void)[] = [];
  Reflect.set(host.extension, 'readMcpManifest', () => new Promise<string>(resolve => reads.push(resolve)));
  Reflect.set(host.extension, 'mcpDetailCache', new Map());
  let fetches = 0;
  Reflect.set(host.extension, 'mcpRegistryFetch', async () => {
    fetches++;
    return new Response(JSON.stringify({ server: { name: 'second' } }));
  });
  const context = { mode: 'gallery', gallery: true, extra: {} } as never;
  const first = host.extension.handle({ type: 'mcp', action: 'details', scope: 'project', name: 'first' }, context);
  const second = host.extension.handle({ type: 'mcp', action: 'details', scope: 'project', name: 'second' }, context);
  const manifest = 'dependencies:\n  mcp:\n    - name: first\n    - name: second\n';
  reads[1](manifest);
  await second;
  reads[0](manifest);
  await first;
  assert.equal(fetches, 1);
  assert.equal((context as { extra: { mcpDetail: { name: string } } }).extra.mcpDetail.name, 'second');

  Reflect.set(host.extension, 'readMcpManifest', async () => { throw new Error('manifest read failed'); });
  await host.extension.handle({ type: 'mcp', action: 'details', scope: 'project', name: 'first' }, context);
  const detail = (context as { extra: { mcpDetail: { loading: boolean; error?: string } } }).extra.mcpDetail;
  assert.equal(detail.loading, false);
  assert.match(detail.error!, /manifest read failed/);

  const views: { lookup?: boolean; loading: boolean; error?: string }[] = [];
  Reflect.set(host.extension, 'send', (target: { extra: { mcpDetail?: { lookup?: boolean; loading: boolean; error?: string } } }) => {
    if (target.extra.mcpDetail) views.push(structuredClone(target.extra.mcpDetail));
  });
  await Reflect.get(host.extension, 'showMcpDetails').call(host.extension, context, 'project', 'unlisted', 'workspace:/project', false, true);
  assert.equal(views[0].lookup, true, 'Keep lookup actions available from the initial loading state');
  assert.equal(views.at(-1)?.lookup, true);
  assert.match(views.at(-1)!.error!, /manifest read failed/);
});

test('MCP APM reports retain the registry selected by the details page', async () => {
  const host = harness();
  const runs: unknown[][] = [];
  Reflect.set(host.extension, 'mcpManager', { run: async (...args: unknown[]) => { runs.push(args); } });
  const detail = { scope: 'project', name: 'server', registry: { url: 'https://custom.example', source: 'explicit' }, loading: false };
  const context = { mode: 'gallery', gallery: true, extra: { mcpDetail: detail } } as never;
  await host.extension.handle({ type: 'mcp', action: 'report', scope: 'project', name: 'server', projectKey: 'workspace:/project' }, context);
  assert.deepEqual(runs, [['report', 'project', 'server', 'https://custom.example']]);

  const environments: (Record<string, string> | undefined)[] = [];
  Reflect.set(host.extension, 'client', (_scope: Scope, _signal: AbortSignal, _pass: unknown, environment?: Record<string, string>) => {
    environments.push(environment);
    return { execute: async () => ({ stdout: 'report', stderr: '', exitCode: 0 }) };
  });
  Reflect.set(host.extension, 'showTextResult', async () => {});
  const scope = host.extension.state.scopes.find(item => item.kind === 'workspace')!;
  await Reflect.get(host.extension, 'showInspectionReport').call(host.extension, scope, 'MCP report', ['mcp', 'show', 'server'], {
    emptyMessage: 'empty', environment: { MCP_REGISTRY_URL: 'https://custom.example' }
  });
  assert.deepEqual(environments, [{ MCP_REGISTRY_URL: 'https://custom.example' }]);
});

test('MCP registry changes wait for settings sync, mark loaded details stale, and block adding from them', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-mcp-registry-change-'));
  const env = { MCP_REGISTRY_URL: process.env.MCP_REGISTRY_URL, PROXY_REGISTRY_ONLY: process.env.PROXY_REGISTRY_ONLY, APM_HOME: process.env.APM_HOME };
  try {
    delete process.env.MCP_REGISTRY_URL; delete process.env.PROXY_REGISTRY_ONLY; process.env.APM_HOME = join(root, '.apm');
    await mkdir(join(root, '.apm'));
    const config = (url: string) => writeFile(join(root, '.apm', 'config.json'), JSON.stringify({ mcp_registry_url: url }));
    await config('https://old.example');
    const host = harness({ root, scope: { kind: 'workspace', label: 'project', path: root } });
    let release!: () => void;
    const sync = new Promise<void>(resolve => { release = resolve; });
    Reflect.set(host.extension, 'settingsSync', { settled: () => sync });
    const requests: string[] = [];
    Reflect.set(host.extension, 'mcpDetailCache', new Map());
    Reflect.set(host.extension, 'readMcpManifest', async () => undefined);
    Reflect.set(host.extension, 'mcpRegistryFetch', async (url: string) => {
      requests.push(url);
      return new Response(JSON.stringify({ server: { name: 'server' } }));
    });
    const runs: unknown[][] = [];
    const globalScope = host.extension.state.scopes.find(scope => scope.kind === 'global')!;
    Reflect.set(host.extension, 'mcpManager', { run: async (...args: unknown[]) => {
      runs.push(args);
      if (typeof args[4] === 'function') await (args[4] as (scope: Scope) => Promise<void>)(globalScope);
    } });
    const context = { mode: 'gallery', gallery: true, extra: {} } as Panel;
    host.extension.panels.set('gallery', context as never);
    const loading = Reflect.get(host.extension, 'showMcpDetails').call(host.extension, context, 'project', 'server', 'workspace:' + root, false, true);
    await config('https://new.example');
    release();
    await loading;
    assert.match(requests[0], /^https:\/\/new\.example\//, 'Resolve the registry only after settings synchronization settles');

    await Reflect.get(host.extension, 'checkMcpRegistries').call(host.extension);
    assert.equal((context.extra.mcpDetail as { registryChanged?: boolean }).registryChanged, undefined, 'An unchanged registry stays current');
    await config('https://other.example');
    await host.extension.handle({ type: 'mcp', action: 'add', name: 'server' }, context as never).then(
      () => assert.fail('Adding must fail after a registry change'), error => assert.match(String(error), /Refresh details/));
    assert.equal((context.extra.mcpDetail as { registryChanged?: boolean }).registryChanged, true);
    assert.equal(runs.length, 0);

    await Reflect.get(host.extension, 'showMcpDetails').call(host.extension, context, 'project', 'server', 'workspace:' + root, true, true);
    assert.equal((context.extra.mcpDetail as { registryChanged?: boolean }).registryChanged, undefined, 'Refresh clears the stale registry');
    const readRegistryAt = Reflect.get(host.extension, 'readMcpRegistryAt') as (...args: unknown[]) => Promise<{ url: string; source: string }>;
    Reflect.set(host.extension, 'readMcpRegistryAt', (cwd: string, ...args: unknown[]) => cwd === homedir()
      ? Promise.resolve({ url: 'https://different-global.example', source: 'config' })
      : readRegistryAt.call(host.extension, cwd, ...args));
    await assert.rejects(host.extension.handle({ type: 'mcp', action: 'add', name: 'server' }, context as never), /registry changed/);
    assert.deepEqual(runs[0].slice(0, 4), ['add', undefined, 'server', undefined]);
    assert.equal(typeof runs[0][4], 'function', 'Revalidate the registry after destination selection and confirmation');
    assert.equal((context.extra.mcpDetail as { registryChanged?: boolean }).registryChanged, true,
      'Mark details stale when the chosen destination resolves a different registry');
    await config('https://changed-again.example');
    await Reflect.get(host.extension, 'checkMcpRegistries').call(host.extension);
    assert.equal((context.extra.mcpDetail as { registryChanged?: boolean }).registryChanged, true);

    await config('https://details-race-before.example');
    let startDetails!: () => void, finishDetails!: () => void;
    const detailsStarted = new Promise<void>(resolve => { startDetails = resolve; });
    const detailsGate = new Promise<void>(resolve => { finishDetails = resolve; });
    Reflect.set(host.extension, 'mcpRegistryFetch', async () => {
      startDetails();
      await detailsGate;
      return new Response(JSON.stringify({ server: { name: 'server-race' } }));
    });
    const loadingDetails = Reflect.get(host.extension, 'showMcpDetails').call(host.extension, context, 'project', 'server-race', 'workspace:' + root, false, true);
    await detailsStarted;
    await config('https://details-race-after.example');
    finishDetails();
    await loadingDetails;
    assert.equal((context.extra.mcpDetail as { registryChanged?: boolean }).registryChanged, true,
      'Details completed from a registry that changed during the request are marked stale');
    assert.equal((context.extra.mcpDetail as { server?: { name: string } }).server?.name, 'server-race');
  } finally {
    for (const [key, value] of Object.entries(env)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await rm(root, { recursive: true, force: true });
  }
});

test('MCP registry search pages, caches, and goes stale with the registry while details return to results', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-mcp-search-'));
  const env = { MCP_REGISTRY_URL: process.env.MCP_REGISTRY_URL, PROXY_REGISTRY_ONLY: process.env.PROXY_REGISTRY_ONLY, APM_HOME: process.env.APM_HOME };
  try {
    delete process.env.MCP_REGISTRY_URL; delete process.env.PROXY_REGISTRY_ONLY; process.env.APM_HOME = join(root, '.apm');
    await mkdir(join(root, '.apm'));
    const config = (url: string) => writeFile(join(root, '.apm', 'config.json'), JSON.stringify({ mcp_registry_url: url }));
    await config('https://old.example');
    const host = harness({ root, scope: { kind: 'workspace', label: 'project', path: root } });
    const projectKey = 'workspace:' + root;
    const requests: string[] = [];
    Reflect.set(host.extension, 'mcpSearchCache', new Map());
    Reflect.set(host.extension, 'mcpRegistryFetch', async (url: string) => {
      requests.push(url);
      const cursor = new URL(url).searchParams.get('cursor');
      return new Response(JSON.stringify(cursor
        ? { servers: [{ server: { name: 'io.example/a' } }, { server: { name: requests.length > 4 ? 'io.example/fresh-c' : 'io.example/c' } }],
          metadata: requests.length > 4 ? { nextCursor: 'next2' } : {} }
        : { servers: [{ server: { name: 'io.example/a' } }, { server: { name: 'io.example/b' } }], metadata: { nextCursor: 'next' } }));
    });
    const details: unknown[][] = [];
    Reflect.set(host.extension, 'showMcpDetails', async (target: Panel, ...args: unknown[]) => {
      details.push(args);
      target.extra.mcpDetail = { scope: args[0], name: args[1], lookup: true, loading: false } as never;
    });
    const context = { mode: 'gallery', gallery: true, extra: {} } as Panel;
    host.extension.panels.set('gallery', context as never);
    const search = () => context.extra.mcpSearch as { query?: string; results: { name: string }[]; more: boolean; registry?: { url: string }; registryChanged?: boolean; loading: boolean };

    await host.extension.handle(parseMessage({ type: 'mcpSearch', action: 'open', projectKey }), context as never);
    assert.equal(requests.length, 1, 'Explicitly opening registry search loads the first page');
    assert.equal(new URL(requests[0]).searchParams.get('search'), null, 'The initial page lists servers without a search filter');
    assert.equal(search().query, '');
    assert.deepEqual([...search().results.map(server => server.name)], ['io.example/a', 'io.example/b']);
    assert.equal(search().more, true);
    assert.throws(() => parseMessage({ type: 'mcpSearch', action: 'search', query: '--registry' }), /malformed/);
    assert.throws(() => parseMessage({ type: 'mcpSearch', action: 'search', query: 'https://user:secret@example.test' }), /malformed/);

    await host.extension.handle(parseMessage({ type: 'mcpSearch', action: 'search', query: ' issues ', projectKey }), context as never);
    assert.match(requests[1], /^https:\/\/old\.example\/v0\.1\/servers\?.*search=issues/);
    assert.deepEqual([...search().results.map(server => server.name)], ['io.example/a', 'io.example/b']);
    assert.equal(search().more, true);
    assert.doesNotMatch(JSON.stringify(context.extra), /next/, 'The cursor stays in the extension host');

    const loaded = search();
    await host.extension.handle(parseMessage({ type: 'mcpSearch', action: 'open', projectKey }), context as never);
    assert.equal(requests.length, 2, 'Reopening an existing search does not start another request');
    assert.equal(search(), loaded, 'Reopening preserves the query, results, and pagination');

    await host.extension.handle(parseMessage({ type: 'mcpSearch', action: 'more', projectKey }), context as never);
    assert.match(requests[2], /cursor=next/);
    assert.deepEqual([...search().results.map(server => server.name)], ['io.example/a', 'io.example/b', 'io.example/c'], 'Load more appends unique servers');
    assert.equal(search().more, false);
    await assert.rejects(host.extension.handle(parseMessage({ type: 'mcpSearch', action: 'more', projectKey }), context as never), /no longer current/);

    await host.extension.handle(parseMessage({ type: 'mcpSearch', action: 'search', query: 'issues', projectKey }), context as never);
    assert.equal(requests.length, 3, 'Repeat searches reuse cached pages');
    await host.extension.handle(parseMessage({ type: 'mcpSearch', action: 'refresh', projectKey }), context as never);
    assert.equal(requests.length, 4, 'Refresh bypasses the cache');
    assert.match(requests[3], /search=issues/);
    await host.extension.handle(parseMessage({ type: 'mcpSearch', action: 'more', projectKey }), context as never);
    assert.equal(requests.length, 5, 'Refresh invalidates cached continuation pages');
    assert.ok(search().results.some(server => server.name === 'io.example/fresh-c'), 'Load more uses the refreshed continuation page');

    await config('https://new.example');
    await Reflect.get(host.extension, 'checkMcpRegistries').call(host.extension);
    assert.equal(search().registryChanged, true);
    await assert.rejects(host.extension.handle(parseMessage({ type: 'mcpSearch', action: 'more', projectKey }), context as never), /registry changed/);
    await host.extension.handle(parseMessage({ type: 'mcpSearch', action: 'search', query: 'issues', projectKey }), context as never);
    assert.match(requests.at(-1)!, /^https:\/\/new\.example\//);
    assert.equal(search().registryChanged, undefined);
    assert.equal(search().more, true, 'A fresh search retains its continuation cursor');
    const beforeStaleMore = requests.length;
    await config('https://changed-without-refresh.example');
    await assert.rejects(host.extension.handle(parseMessage({ type: 'mcpSearch', action: 'more', projectKey }), context as never), /registry changed/);
    assert.equal(requests.length, beforeStaleMore, 'Reject continuation requests when the resolved registry changed');
    assert.equal(search().registryChanged, true, 'Mark results stale before refusing continuation');

    await config('https://search-race-before.example');
    let startSearch!: () => void, finishSearch!: () => void;
    const searchStarted = new Promise<void>(resolve => { startSearch = resolve; });
    const searchGate = new Promise<void>(resolve => { finishSearch = resolve; });
    Reflect.set(host.extension, 'mcpRegistryFetch', async (url: string) => {
      requests.push(url);
      startSearch();
      await searchGate;
      return new Response(JSON.stringify({ servers: [{ server: { name: 'io.example/raced' } }], metadata: {} }));
    });
    const racingSearch = host.extension.handle(parseMessage({ type: 'mcpSearch', action: 'search', query: 'race', projectKey }), context as never);
    await searchStarted;
    await config('https://search-race-after.example');
    finishSearch();
    await racingSearch;
    assert.equal(search().registryChanged, true, 'Mark a completed search stale when its registry changed during the request');
    assert.equal(search().registry?.url, 'https://search-race-before.example');
    assert.ok(search().results.some(server => server.name === 'io.example/raced'));

    await host.extension.handle(parseMessage({ type: 'mcp', action: 'lookup', scope: 'project', name: 'io.example/b', projectKey }), context as never);
    assert.deepEqual(details[0], ['project', 'io.example/b', projectKey, false, true], 'Result details open as an undeclared lookup');
    Reflect.set(host.extension, 'closeMcpDetails', (target: Panel) => { target.extra.mcpDetail = undefined; });
    await host.extension.handle({ type: 'back' }, context as never);
    assert.equal(context.extra.mcpDetail, undefined);
    assert.equal(search().query, 'race', 'Back from details returns to the latest results');
    await host.extension.handle({ type: 'back' }, context as never);
    assert.equal(context.extra.mcpSearch, undefined, 'Back from results returns to the MCP servers list');

    await host.extension.handle(parseMessage({ type: 'mcpSearch', action: 'search', query: 'issues', projectKey }), context as never);
    context.extra.mcpDetail = { scope: 'project', name: 'io.example/a', loading: false } as never;
    await host.extension.handle(parseMessage({ type: 'mcpSearch', action: 'close' }), context as never);
    assert.equal(context.extra.mcpSearch, undefined, 'Leaving the section closes search and details together');
    assert.equal(context.extra.mcpDetail, undefined);
  } finally {
    for (const [key, value] of Object.entries(env)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    await rm(root, { recursive: true, force: true });
  }
});

test('MCP registry search reports the result limit only when results are truncated or another page remains', async () => {
  const host = harness();
  Reflect.set(host.extension, 'mcpSearchCache', new Map());
  Reflect.set(host.extension, 'mcpRegistryCurrent', async () => true);
  const context = { mode: 'gallery', gallery: true, extra: {} } as Panel;
  const registry = { url: 'https://registry.example', source: 'default' as const };
  const first = Array.from({ length: 499 }, (_, i) => ({ name: `server-${i}`, remotes: [], packages: [] }));
  const search = async (count: number, next: boolean) => {
    context.extra.mcpSearch = { scope: 'project', projectKey: 'workspace:/project', query: '', registry, results: first, more: true, loading: false };
    Reflect.set(context, 'mcpSearchCursor', `next-${count}-${next}`);
    Reflect.set(host.extension, 'mcpRegistryFetch', async () => new Response(JSON.stringify({
      servers: Array.from({ length: count }, (_, i) => ({ server: { name: `new-${i}` } })),
      metadata: next ? { nextCursor: 'another' } : {}
    })));
    await host.extension.handle({ type: 'mcpSearch', action: 'more', projectKey: 'workspace:/project' }, context as never);
    return context.extra.mcpSearch!;
  };
  const exact = await search(1, false);
  assert.equal(exact.results.length, 500);
  assert.equal(exact.limited, undefined, 'Exactly 500 results without another page is complete');
  const more = await search(1, true);
  assert.equal(more.results.length, 500);
  assert.equal(more.more, false);
  assert.equal(more.limited, true, 'A next page at the limit is not shown');
  const truncated = await search(2, false);
  assert.equal(truncated.results.length, 500);
  assert.equal(truncated.limited, true, 'A final page may itself exceed the limit');
});

test('MCP registry search retries first and continuation pages without losing loaded results', async () => {
  const host = harness();
  Reflect.set(host.extension, 'mcpSearchCache', new Map());
  Reflect.set(host.extension, 'resolveMcpRegistryAt', async () => ({ url: 'https://registry.example', source: 'default' }));
  Reflect.set(host.extension, 'mcpRegistryCurrent', async () => true);
  const requests: string[] = [];
  Reflect.set(host.extension, 'mcpRegistryFetch', async (url: string) => {
    requests.push(url);
    if (requests.length === 1 || requests.length === 3) return new Response('unavailable', { status: 503 });
    const cursor = new URL(url).searchParams.get('cursor');
    return new Response(JSON.stringify(cursor
      ? { servers: [{ server: { name: 'server-b' } }], metadata: {} }
      : { servers: [{ server: { name: 'server-a' } }], metadata: { nextCursor: 'next' } }));
  });
  const context = { mode: 'gallery', gallery: true, extra: {} } as Panel;
  const send = (action: 'search' | 'refresh' | 'more') =>
    host.extension.handle({ type: 'mcpSearch', action, ...(action === 'search' ? { query: 'example' } : {}), projectKey: 'workspace:/project' }, context as never);
  await send('search');
  assert.match(context.extra.mcpSearch!.error!, /HTTP 503/);
  await send('refresh');
  assert.deepEqual([...context.extra.mcpSearch!.results.map(server => server.name)], ['server-a']);
  await send('more');
  assert.match(context.extra.mcpSearch!.error!, /HTTP 503/);
  assert.deepEqual([...context.extra.mcpSearch!.results.map(server => server.name)], ['server-a']);
  assert.equal(context.extra.mcpSearch!.more, true);
  await send('more');
  assert.deepEqual([...context.extra.mcpSearch!.results.map(server => server.name)], ['server-a', 'server-b']);
  assert.equal(context.extra.mcpSearch!.error, undefined);
  assert.match(requests[2], /cursor=next/);
  assert.match(requests[3], /cursor=next/);
});

test('MCP checks respect trust, confirmation, and configuration changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-mcp-routing-'));
  const manifest = join(root, 'apm.yml');
  const source = `dependencies:\n  mcp:\n    - name: example\n      command: ${JSON.stringify(process.execPath)}\n`;
  const message = (action: 'check' | 'test') => parseMessage({
    type: 'mcp', action, scope: 'project', name: 'example', projectKey: `workspace:${root}`
  });
  const prepare = (host: ReturnType<typeof harness>) => {
    host.extension.state.mcpConfig = {
      global: { label: 'User', manifest: false, servers: [] },
      project: { label: 'project', manifest: true, servers: [{ name: 'example', origin: 'selfDefined', configured: false, targets: [] }] }
    };
  };
  try {
    await writeFile(manifest, source);
    const declined = harness({ root, cancelConfirmation: true });
    prepare(declined);
    await declined.extension.handle(message('test'), declined.panel);
    assert.equal(declined.confirmations.length, 1);
    assert.equal(declined.extension.state.mcpConfig!.project!.servers[0].test, undefined);
    await declined.extension.handle(message('check'), declined.panel);
    assert.equal(declined.extension.state.mcpConfig!.project!.servers[0].check?.status, 'passed');

    const changed = harness({ root, onConfirmation: async () => { await writeFile(manifest, `${source}# changed\n`); } });
    prepare(changed);
    await assert.rejects(changed.extension.handle(message('test'), changed.panel), /configuration changed/);

    const closing = harness({ root, onConfirmation: async () => { closing.extension.dispose(); } });
    prepare(closing);
    await assert.rejects(closing.extension.handle(message('test'), closing.panel), /shutting down/);

    const untrusted = harness({ root, trusted: false });
    prepare(untrusted);
    await assert.rejects(untrusted.extension.handle(message('check'), untrusted.panel), /Trust this workspace/);
    assert.equal(untrusted.confirmations.length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('deactivation waits for an active MCP server to stop after disposal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-mcp-shutdown-'));
  const pidfile = join(root, 'pid');
  const script = `require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)`;
  const source = `dependencies:\n  mcp:\n    - name: example\n      command: ${JSON.stringify(process.execPath)}\n      args: ${JSON.stringify(['-e', script, pidfile])}\n`;
  const host = harness({ root });
  host.extension.state.mcpConfig = {
    global: { label: 'User', manifest: false, servers: [] },
    project: { label: 'project', manifest: true, servers: [{ name: 'example', origin: 'selfDefined', configured: false, targets: [] }] }
  };
  host.setActive();
  let outcome: Promise<unknown> | undefined;
  try {
    await writeFile(join(root, 'apm.yml'), source);
    const message = parseMessage({ type: 'mcp', action: 'test', scope: 'project', name: 'example', projectKey: `workspace:${root}` });
    outcome = host.extension.handle(message, host.panel).then(() => undefined, error => error);
    let pid = 0;
    for (let attempt = 0; attempt < 100; attempt++) {
      try { pid = Number(await readFile(pidfile, 'utf8')); break; } catch { await new Promise(resolve => setTimeout(resolve, 20)); }
    }
    assert.ok(pid > 0, 'server started');
    host.extension.dispose();
    await host.deactivate();
    assert.match(String(await outcome), /cancelled/);
    assert.throws(() => process.kill(pid, 0), /ESRCH/);
  } finally {
    host.extension.dispose();
    await host.deactivate();
    await outcome;
    await rm(root, { recursive: true, force: true });
  }
});

test('deactivation reports MCP cleanup failures', async () => {
  const host = harness();
  host.setActive();
  const failure = Promise.reject(new Error('cleanup failed'));
  void failure.catch(() => undefined);
  Reflect.get(host.extension, 'mcpCheckOperations').add(failure);
  await assert.rejects(host.deactivate(), /MCP server cleanup failed/);
});

test('deactivation aborts active checks and waits for their cleanup', async () => {
  const host = harness();
  const controller = new AbortController();
  const cleanup = deferred<void>();
  Reflect.get(host.extension, 'mcpChecks').add(controller);
  Reflect.get(host.extension, 'mcpCheckOperations').add(cleanup.promise);
  host.setActive();
  let finished = false;
  const shutdown = host.deactivate().then(() => { finished = true; });
  assert.equal(controller.signal.aborted, true);
  await Promise.resolve();
  assert.equal(finished, false);
  cleanup.resolve();
  await shutdown;
  assert.equal(finished, true);
});

test('deactivation bounds the wait for unresponsive MCP cleanup', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const host = harness();
  host.setActive();
  Reflect.get(host.extension, 'mcpCheckOperations').add(new Promise(() => {}));
  const shutdown = assert.rejects(host.deactivate(), /Timed out waiting for MCP server cleanup/);
  t.mock.timers.tick(4000);
  await shutdown;
});

test('management page actions reject stale projects and scoped initialization keeps its destination', async () => {
  const host = harness();
  Reflect.set(host.extension, 'scope', () => host.extension.state.scopes.find(scope =>
    `${scope.kind}:${scope.path}` === host.extension.state.scopeKey));
  const mcp: unknown[][] = [], marketplaces: unknown[][] = [], workflows: unknown[][] = [];
  Reflect.set(host.extension, 'mcpManager', { run: async (...args: unknown[]) => { mcp.push(args); } });
  Reflect.set(host.extension, 'marketplaceManager', { run: async (...args: unknown[]) => { marketplaces.push(args); } });
  Reflect.set(host.extension, 'workflow', async (...args: unknown[]) => { workflows.push(args); });
  const panel: Panel = { mode: 'gallery', gallery: true, extra: {} };
  const mcpAction = parseMessage({ type: 'mcp', action: 'install', scope: 'project', projectKey: 'workspace:/project' });
  const copy = parseMessage({ type: 'marketplace', action: 'copy', scope: 'user', name: 'team', projectKey: 'workspace:/project' });
  await host.extension.handle(mcpAction, panel);
  await host.extension.handle(copy, panel);
  assert.equal(mcp.length, 1);
  assert.equal(marketplaces.length, 1);

  host.extension.state.mcpConfig = { global: { label: 'Global', manifest: false, servers: [] } };
  host.extension.state.marketplaceConfig = { user: [] };
  await host.extension.handle({ type: 'scope', key: 'workspace:/other' }, panel);
  assert.equal(host.extension.state.mcpConfig, undefined);
  assert.equal(host.extension.state.marketplaceConfig, undefined);
  await assert.rejects(host.extension.handle(mcpAction, panel), /selected project changed/i);
  await assert.rejects(host.extension.handle(copy, panel), /selected project changed/i);
  assert.equal(mcp.length, 1);
  assert.equal(marketplaces.length, 1);

  await host.extension.handle(parseMessage({ type: 'workflow', workflow: 'initialize', scopeKey: 'workspace:/project' }), panel);
  assert.equal((workflows[0][2] as Scope).path, '/project');
  await assert.rejects(host.extension.handle({ type: 'workflow', workflow: 'initialize', scopeKey: 'workspace:/closed' }, panel), /no longer open/);
  assert.throws(() => parseMessage({ type: 'workflow', workflow: 'initialize', scopeKey: 123 }));

  host.extension.state.mcpConfig = { global: { label: 'Global', manifest: false, servers: [] } };
  host.extension.state.marketplaceConfig = { user: [] };
  host.vscode.workspace.workspaceFolders.splice(0, 1);
  Reflect.get(host.extension, 'rebuildScopes').call(host.extension);
  assert.equal(host.extension.state.mcpConfig, undefined);
  assert.equal(host.extension.state.marketplaceConfig, undefined);
});

test('dependency restore selects and captures an initialized destination and reports output', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-restore-'));
  const global = join(root, '.apm');
  try {
    await mkdir(global);
    await Promise.all([writeFile(join(root, 'apm.yml'), 'name: project\n'), writeFile(join(global, 'apm.yml'), 'name: user\n')]);
    const project: Scope = { kind: 'workspace', label: 'project', path: root };
    const user: Scope = { kind: 'global', label: 'User', path: global };
    const normal = harness({ root, picks: [0], output: () => ({ stdout: 'Restored', stderr: '', exitCode: 0 }) });
    normal.extension.state.scopes = [project, user];
    normal.extension.state.scopeKey = `global:${global}`;
    await normal.extension.restoreDependencies(false);
    assert.deepEqual(normal.choices[0].labels, ['Project: project', 'User']);
    assert.deepEqual(Array.from(normal.argv[0]), ['install', '--no-frozen']);
    assert.deepEqual(JSON.parse(JSON.stringify(normal.capabilityChecks[0])), { command: ['install'], flags: ['--no-frozen'] });
    assert.equal(normal.executionScopes[0]?.path, root);
    assert.match(normal.confirmations[0], /trusted lifecycle scripts/);
    assert.match(normal.previews[0].content, /Exit code: 0.*Restored/s);
    assert.equal(normal.counts().refreshes, 1);

    const frozen = harness({ root, picks: [1], output: () => ({ stdout: 'Lock mismatch', stderr: 'Cannot restore', exitCode: 2 }) });
    frozen.extension.state.scopes = [project, user];
    await assert.rejects(frozen.extension.restoreDependencies(true), /failed.*result document/i);
    assert.deepEqual(Array.from(frozen.argv[0]), ['install', '--frozen', '--global']);
    assert.deepEqual(JSON.parse(JSON.stringify(frozen.capabilityChecks[0])), { command: ['install'], flags: ['--frozen', '--global'] });
    assert.equal(frozen.executionScopes[0]?.path, global);
    assert.match(frozen.previews[0].content, /Exit code: 2.*Lock mismatch.*Cannot restore/s);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('dependency restore checks trust, capabilities, confirmation, project closure, and cancellation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-restore-'));
  try {
    await writeFile(join(root, 'apm.yml'), 'name: project\n');
    const scope: Scope = { kind: 'workspace', label: 'project', path: root };
    const untrusted = harness({ root, trusted: false });
    await assert.rejects(untrusted.extension.restoreDependencies(false, scope), /Trust this workspace/);
    assert.equal(untrusted.argv.length, 0);

    const unsupported = harness({ root, supported: false });
    await assert.rejects(unsupported.extension.restoreDependencies(false, scope), /--no-frozen.*Upgrade APM/);
    assert.equal(unsupported.confirmations.length, 0);
    assert.equal(unsupported.argv.length, 0);

    const declined = harness({ root, cancelConfirmation: true });
    await declined.extension.restoreDependencies(false, scope);
    assert.equal(declined.argv.length, 0);

    const closed = harness({ root, onConfirmation: async () => { closed.vscode.workspace.workspaceFolders.splice(0, 1); } });
    await assert.rejects(closed.extension.restoreDependencies(false, scope), /original project is no longer open/);
    assert.equal(closed.argv.length, 0);

    const closedInQueue = harness({ root, onSerialize: async () => { closedInQueue.vscode.workspace.workspaceFolders.splice(0, 1); } });
    await assert.rejects(closedInQueue.extension.restoreDependencies(false, scope), /original project is no longer open/);
    assert.equal(closedInQueue.argv.length, 0);

    const cancelled = harness({ root, rejectWithResult: true });
    await assert.rejects(cancelled.extension.restoreDependencies(false, scope), /cancelled/i);
    assert.match(cancelled.previews[0].content, /Exit code: -1.*Partial output.*Cancelled/s);

    const removedInQueue = harness({ root, onSerialize: async () => { await rm(join(root, 'apm.yml')); } });
    await assert.rejects(removedInQueue.extension.restoreDependencies(false, scope), /no longer has an apm\.yml/);
    assert.equal(removedInQueue.argv.length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('lifecycle discovery and dry runs stay read-only while execution requires explicit confirmation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-lifecycle-'));
  try {
    const inspected = harness({
      root,
      picks: [0],
      output: () => ({ stdout: 'post-install command: echo ready', stderr: '', exitCode: 0 })
    });
    await inspected.extension.lifecycleWorkflows();
    assert.deepEqual(Array.from(inspected.argv[0]), ['lifecycle']);
    assert.equal(inspected.confirmations.length, 0);

    const validation = harness({
      root,
      picks: [1],
      output: () => ({ stdout: 'script.js: invalid lifecycle handler', stderr: '', exitCode: 1 })
    });
    await validation.extension.lifecycleWorkflows();
    assert.deepEqual(Array.from(validation.argv[0]), ['lifecycle', 'validate']);
    assert.match(validation.previews[0].content, /Exit code: 1/);
    assert.match(validation.previews[0].content, /invalid lifecycle handler/);
    assert.match(validation.confirmations[0], /reported findings or exited with code 1/);

    const dryRun = harness({
      root,
      picks: [2, 2],
      output: () => ({ stdout: 'Dry-run: pre-update would fire 1 script.', stderr: '', exitCode: 0 })
    });
    await dryRun.extension.lifecycleWorkflows();
    assert.deepEqual(Array.from(dryRun.argv[0]), ['lifecycle', 'test', 'pre-update']);
    assert.equal(dryRun.confirmations.length, 0);
    assert.match(dryRun.previews[0].content, /would fire 1 script/);

    const compileDryRun = harness({
      root, picks: [2, 6], output: () => ({ stdout: 'Dry-run: pre-compile.', stderr: '', exitCode: 0 })
    });
    await compileDryRun.extension.lifecycleWorkflows();
    assert.deepEqual(Array.from(compileDryRun.argv[0]), ['lifecycle', 'test', 'pre-compile']);
    assert.equal(compileDryRun.confirmations.length, 0);

    const executed = harness({
      root, picks: [3, 6],
      output: () => ({ stdout: 'Lifecycle event fired.', stderr: '', exitCode: 0 })
    });
    await executed.extension.lifecycleWorkflows();
    assert.deepEqual(Array.from(executed.argv[0]), ['lifecycle', 'test', '--execute', 'pre-compile']);
    assert.match(executed.confirmations[0], /runs project-defined commands/);
    assert.match(executed.previews[0].content, /Lifecycle event fired/);

    const cancelled = harness({ root, picks: [3, 6], cancelConfirmation: true });
    await cancelled.extension.lifecycleWorkflows();
    assert.equal(cancelled.argv.length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('lifecycle trust changes and forced initialization use confirmed APM mutations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-lifecycle-mutation-'));
  try {
    const missingManifest = harness({ root, picks: [4] });
    await assert.rejects(missingManifest.extension.lifecycleWorkflows(), /Initialize an APM project/);
    assert.equal(missingManifest.argv.length, 0);

    await writeFile(join(root, 'apm.yml'), 'name: lifecycle-test\n');
    const trusted = harness({
      root,
      picks: [4],
      output: () => ({ stdout: 'Lifecycle scripts are trusted.', stderr: '', exitCode: 0 })
    });
    await trusted.extension.lifecycleWorkflows();
    assert.deepEqual(Array.from(trusted.argv[0]), ['lifecycle', 'trust']);
    assert.match(trusted.confirmations[0], /during future installs, updates, uninstalls, and compilation/);

    const replaced = harness({
      root,
      picks: [7],
      output: () => ({ stdout: 'Injected lifecycle block.', stderr: '', exitCode: 0 })
    });
    await replaced.extension.lifecycleWorkflows();
    assert.deepEqual(Array.from(replaced.argv[0]), ['lifecycle', 'init', '--force']);
    assert.match(replaced.confirmations[0], /Overwrite the existing lifecycle block/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('dependency reports check outdated packages and export SBOMs in both formats and scopes', async () => {
  const outdated = harness({
    picks: [0, 1, 2],
    scope: { kind: 'global', label: 'User', path: '/home/test/.apm' },
    output: () => ({ stdout: 'repo  v1  v2  git', stderr: '', exitCode: 0 })
  });
  await outdated.extension.dependencyReports();
  assert.deepEqual(Array.from(outdated.argv[0]), ['outdated', '--global', '--verbose', '--parallel-checks', '8']);
  assert.match(outdated.previews[0].content, /repo\s+v1\s+v2/);
  assert.equal(outdated.confirmations.length, 0);
  assert.match(outdated.choices[0].labels[0], /network/);

  const viewed = harness({
    picks: [1, 0],
    output: () => ({ stdout: '{"bomFormat":"CycloneDX"}', stderr: '', exitCode: 0 })
  });
  await viewed.extension.dependencyReports();
  assert.deepEqual(Array.from(viewed.argv[0]), ['lock', 'export', '--format', 'cyclonedx']);
  assert.match(viewed.previews[0].content, /CycloneDX/);
  assert.equal(viewed.confirmations.length, 0);

  const saved = harness({
    picks: [2, 1, 1], inputs: ['2026-01-01T00:00:00+00:00'],
    savePath: '/home/test/.apm/reports/apm-sbom.spdx.json',
    scope: { kind: 'global', label: 'User', path: '/home/test/.apm' },
    output: () => ({ stdout: 'Wrote SPDX SBOM.', stderr: '', exitCode: 0 })
  });
  await saved.extension.dependencyReports();
  assert.deepEqual(Array.from(saved.argv[0]), [
    'lock', 'export', '--global', '--format', 'spdx', '--timestamp', '2026-01-01T00:00:00+00:00',
    '--output', '/home/test/.apm/reports/apm-sbom.spdx.json'
  ]);
  assert.match(saved.confirmations[0], /Write the spdx SBOM from User to/);
  assert.match(saved.previews[0].content, /Wrote SPDX SBOM/);
  assert.equal(saved.previewCommands[0],
    'apm lock export --global --format spdx --timestamp 2026-01-01T00:00:00+00:00 --output /home/test/.apm/reports/apm-sbom.spdx.json');
  assert.equal(saved.counts().refreshes, 0, 'SBOM export does not trigger an unrelated package refresh');

  const failedExport = harness({
    picks: [2, 0, 0],
    savePath: '/project/apm-sbom.cdx.json',
    output: () => ({ stdout: 'partial report', stderr: 'export failed', exitCode: 2 })
  });
  await failedExport.extension.dependencyReports();
  assert.match(failedExport.previews[0].content, /Exit code: 2[\s\S]*partial report[\s\S]*export failed/);
  assert.match(failedExport.confirmations[1], /did not complete successfully/);
  assert.equal(failedExport.notices.length, 0, 'Failed exports do not show a success notification');

  const cancelled = harness({ picks: [2, 0] });
  await cancelled.extension.dependencyReports();
  assert.equal(cancelled.argv.length, 0, 'Cancelling the file picker does not run APM');

  const declined = harness({ picks: [2, 0, 0], savePath: '/project/apm-sbom.cdx.json', cancelConfirmation: true });
  await declined.extension.dependencyReports();
  assert.equal(declined.argv.length, 0, 'Dismissing the SBOM write confirmation does not run APM');
});

test('explicit outdated reports serialize with marketplace updates without changing cached results', async () => {
  const host = harness({ picks: [0, 0, 0], output: () => ({ stdout: 'repo  v1  v2  git', stderr: '', exitCode: 0 }) });
  const prototype = Object.getPrototypeOf(host.extension);
  Reflect.set(host.extension, 'serialize', prototype.serialize);
  const snapshots: Map<string, unknown> = Reflect.get(host.extension, 'updateSnapshots');
  const saved = { at: Date.now(), items: [] };
  snapshots.set('workspace:/project', saved);
  const calls: string[] = [];
  const marketplaceStarted = deferred<void>(), releaseMarketplace = deferred<void>();
  const reportStarted = deferred<void>(), releaseReport = deferred<void>();
  const originalClient = Reflect.get(host.extension, 'client') as (scope?: Scope) => {
    execute(args: string[], options?: object): Promise<{ stdout: string; stderr: string; exitCode: number }>;
  };
  Reflect.set(host.extension, 'client', (scope: Scope) => {
    const client = originalClient(scope);
    return { ...client, execute: async (args: string[], options?: object) => {
      calls.push('outdated:start');
      reportStarted.resolve();
      await releaseReport.promise;
      const result = await client.execute(args, options);
      calls.push('outdated:end');
      return result;
    } };
  });
  const marketplace: Promise<void> = prototype.serialize.call(host.extension, 'apm-mutations', async () => {
    calls.push('marketplace:start');
    marketplaceStarted.resolve();
    await releaseMarketplace.promise;
    calls.push('marketplace:end');
  });
  await marketplaceStarted.promise;
  const report = host.extension.dependencyReports();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['marketplace:start']);
  releaseMarketplace.resolve();
  await reportStarted.promise;
  const nextMarketplace: Promise<void> = prototype.serialize.call(host.extension, 'apm-mutations', async () => {
    calls.push('next marketplace');
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['marketplace:start', 'marketplace:end', 'outdated:start']);
  releaseReport.resolve();
  await Promise.all([marketplace, report, nextMarketplace]);
  assert.deepEqual(calls, ['marketplace:start', 'marketplace:end', 'outdated:start', 'outdated:end', 'next marketplace']);
  assert.equal(snapshots.get('workspace:/project'), saved);
  assert.equal(host.counts().refreshes, 0);
  assert.equal(host.confirmations.length, 0);
  assert.match(host.previews[0].content, /repo\s+v1\s+v2/);
});

test('dependency tree and why reports stay in the selected package scope', async () => {
  const global: Scope = { kind: 'global', label: 'User', path: '/home/test/.apm' };
  const host = harness({
    scope: global,
    output: args => args[1] === 'tree'
      ? { stdout: 'project\n└── owner/package@1.2.0', stderr: '', exitCode: 0 }
      : { stdout: '{"package":"owner/package","parents":[]}', stderr: '', exitCode: 0 }
  });
  const panel: Panel = { mode: 'browser', scope: global, extra: {} };
  await host.extension.handle({ type: 'dependencyTree' }, panel);
  assert.deepEqual(Array.from(host.argv[0]), ['deps', 'tree', '--global']);
  assert.match(host.previews[0].content, /owner\/package@1\.2\.0/);

  host.extension.state.installed = [{
    id: 'owner/package', name: 'package', marketplace: '', version: '1.2.0', installed: true, scope: global,
    metadata: { cliIdentity: 'owner/package' }
  }];
  await host.extension.handle({ type: 'dependencyWhy', id: 'owner/package', scopeKey: 'global:/home/test/.apm' }, panel);
  assert.deepEqual(Array.from(host.argv[1]), ['deps', 'why', '--global', 'owner/package', '--json']);
  assert.match(host.previews[1].content, /"parents": \[\]/);
  assert.equal(host.executionScopes[1]?.kind, 'global');
});

test('dependency explanation selects an installed package or stops on cancellation', async () => {
  const installed: PackageItem = {
    id: 'installed::owner/package', name: 'package', marketplace: '', version: '1.2.0',
    installed: true, metadata: { cliIdentity: 'owner/package' }
  };
  const host = harness({
    installed: [installed], picks: [0],
    output: () => ({ stdout: '{"parents":[]}', stderr: '', exitCode: 0 })
  });
  await host.extension.explainDependency();
  assert.deepEqual(Array.from(host.argv[0]), ['deps', 'why', 'owner/package', '--json']);
  assert.deepEqual(host.choices[0].labels, ['package']);

  const cancelled = harness({ installed: [installed] });
  await cancelled.extension.explainDependency();
  assert.equal(cancelled.argv.length, 0);

  await assert.rejects(harness().extension.explainDependency(), /No installed dependencies are available in project/);
});

test('invalid dependency tree reports are preserved before validation fails', async () => {
  const invalid = harness({
    output: () => ({ stdout: 'project\nnot a tree row', stderr: '', exitCode: 0 })
  });
  await assert.rejects(invalid.extension.refreshDependencyTree(), /unrecognized dependency tree format/);
  assert.match(invalid.previews[0].content, /not a tree row/);
  assert.equal(invalid.previewStatuses[0], 'failed');
});

test('malformed dependency and target reports open their captured output before failing', async () => {
  const installed: PackageItem = {
    id: 'installed::owner/package', name: 'package', marketplace: '', version: '1.2.0',
    installed: true, metadata: { cliIdentity: 'owner/package' }
  };
  const explanation = harness({
    installed: [installed], picks: [0],
    output: () => ({ stdout: 'not JSON', stderr: 'shape error', exitCode: 0 })
  });
  await assert.rejects(explanation.extension.explainDependency(), /invalid dependency explanation.*result document/);
  assert.match(explanation.previews[0].content, /not JSON/);
  assert.equal(explanation.previewStatuses[0], 'failed');

  const targets = harness({
    output: () => ({ stdout: '{"target":"copilot"}', stderr: '', exitCode: 0 })
  });
  await assert.rejects(targets.extension.showTargets(), /expected an array/);
  assert.match(targets.previews[0].content, /\{"target":"copilot"\}/);
  assert.equal(targets.previewStatuses[0], 'failed');
});

test('the package browser loads dependency trees in place per scope and reuses the report as text', async () => {
  let output = { stdout: 'project (local)\n`-- owner/package@1.2.0\n    `-- 16 skills', stderr: '', exitCode: 0 };
  const host = harness({ output: () => output });
  const workspace = host.extension.state.scopes[0], key = `${workspace.kind}:${workspace.path}`;
  assert.equal(workspace.kind, 'workspace');
  host.extension.state.installed = [{
    id: 'owner/package', name: 'package', marketplace: '', version: '1.2.0', installed: true, scope: workspace, metadata: { lockIdentity: 'owner/package' }
  }];
  const posted: State[] = [];
  const gallery: Panel & { webview: object } = { mode: 'gallery', gallery: true, panel: {}, extra: {}, webview: { postMessage: async (message: { state: State }) => { posted.push(message.state); } } };
  Reflect.deleteProperty(host.extension, 'send');
  host.extension.panels.set('gallery:1', gallery);

  await host.extension.handle({ type: 'dependencyTree', scopeKey: key }, gallery);
  assert.equal(JSON.stringify(host.argv), JSON.stringify([['deps', 'tree']]));
  assert.equal(host.previews.length, 0, 'Loading in place opens no editor, which would close the modal window');
  assert.equal(posted[0].dependencyTrees?.[key]?.loading, true);
  let tree = posted.at(-1)!.dependencyTrees?.[key];
  assert.equal(tree?.loading, undefined);
  assert.equal(tree?.error, undefined);
  assert.equal(tree?.root?.children[0].packageName, 'owner/package');
  assert.equal(tree?.root?.children[0].children[0].label, '16 skills');
  assert.equal(tree?.stale, undefined);

  host.extension.state.installed = [{ ...host.extension.state.installed[0], version: '1.3.0' }];
  host.extension.broadcast();
  assert.equal(posted.at(-1)!.dependencyTrees?.[key]?.stale, true, 'Package changes mark the loaded tree stale without rerunning APM');
  assert.equal(host.argv.length, 1);

  await host.extension.handle({ type: 'dependencyTreeText', scopeKey: key }, gallery);
  assert.equal(host.argv.length, 1, 'Open as text reuses the loaded report');
  assert.match(host.previews[0].content, /Exit code: 0[\s\S]*owner\/package@1\.2\.0/);

  output = { stdout: '', stderr: 'lockfile missing', exitCode: 1 };
  await host.extension.handle({ type: 'dependencyTree', scopeKey: key }, gallery);
  tree = posted.at(-1)!.dependencyTrees?.[key];
  assert.match(tree?.error ?? '', /exited with code 1/);
  assert.equal(tree?.root, undefined);
  await host.extension.handle({ type: 'dependencyTreeText', scopeKey: key }, gallery);
  assert.match(host.previews[1].content, /Exit code: 1[\s\S]*lockfile missing/);
  assert.equal(host.previewStatuses[1], 'failed');

  output = { stdout: 'project\nnot a tree row', stderr: '', exitCode: 0 };
  await host.extension.handle({ type: 'dependencyTree', scopeKey: key }, gallery);
  await host.extension.handle({ type: 'dependencyTreeText', scopeKey: key }, gallery);
  assert.equal(host.previewStatuses[2], 'failed');

  await assert.rejects(host.extension.handle({ type: 'dependencyTree', scopeKey: 'workspace:/closed' }, gallery), /no longer available/);
  output = { stdout: 'project (local)\n`-- owner/package@1.2.0\n    `-- 16 skills', stderr: '', exitCode: 0 };
  await host.extension.handle({ type: 'dependencyTree', scopeKey: key }, { mode: 'browser', extra: {} });
  assert.equal(host.previews.length, 4, 'Outside the package browser window the tree opens as a text report');
  assert.throws(() => parseMessage({ type: 'dependencyTree', scopeKey: 1 }), /Invalid dependency tree request/);
  assert.deepEqual(parseMessage({ type: 'install', scopeKey: 'global:/home/.apm' }), { type: 'install', scopeKey: 'global:/home/.apm' });
  assert.deepEqual(parseMessage({ type: 'updateAll' }), { type: 'updateAll' });
  assert.throws(() => parseMessage({ type: 'updateAll', scopeKey: 1 }), /Invalid package scope request/);
  assert.throws(() => parseMessage({ type: 'dependencyTreeText' }), /Unknown/);
});

test('More APM actions picker exposes recently added workflows', async () => {
  const host = harness({ picks: [12] });
  let invoked = false;
  Reflect.set(host.extension, 'discoverMcpServers', async () => { invoked = true; });
  await host.extension.moreActions();
  assert.equal(invoked, true);
  assert.deepEqual(host.choices[0].labels, [
    'Audit with Options', 'Strip Hidden Characters',
    'Dependency Reports', 'Compare Duplicate Skills', 'View Dependency Tree', 'Explain Dependency', 'Find File Owner',
    'Review Executable Trust', 'Manage Executable Trust', 'Explain Package Policy',
    'Manage Marketplaces', 'Check Marketplace Health', 'Discover MCP Servers', 'Add MCP Server', 'Manage MCP Servers',
    'Manage Lifecycle Workflows', 'Restore Dependencies', 'Restore Dependencies (Frozen)', 'Install Development Dependency', 'Get Started'
  ]);
  const dev = harness({ picks: [18] });
  let devArgs: unknown[] = [];
  Reflect.set(dev.extension, 'installPackage', async (...args: unknown[]) => { devArgs = args; });
  await dev.extension.moreActions();
  assert.deepEqual(devArgs, [undefined, false, false, true]);
});

test('duplicate skills compare project and user deployment copies', async () => {
  const host = harness({ picks: [0, 0] });
  Reflect.set(host.extension, 'duplicateSkillCurrentPath', async (copy: { absolutePath: string }) => copy.absolutePath);
  const previousApmHome = process.env.APM_HOME;
  process.env.APM_HOME = '.custom-apm';
  const originalClient = Reflect.get(host.extension, 'client') as (scope?: Scope) => object;
  const calls: { scope: Scope; deploymentRoot: string }[] = [];
  Reflect.set(host.extension, 'client', (scope: Scope) => ({
    ...originalClient(scope),
    getSkillCopies: async (metadataScope: Scope, deploymentRoot: string) => {
      calls.push({ scope: metadataScope, deploymentRoot });
      return scope.kind === 'workspace'
      ? [{
        name: 'review', relativePath: '.agents/skills/review/SKILL.md',
        absolutePath: '/project/.agents/skills/review/SKILL.md', deploymentRoot: '/project', scope,
        packageName: 'acme/review-project', version: '1.0.0', source: 'acme/review-project', direct: true, activeOwner: true
        , ownershipClaims: ['acme/review-project']
      }]
      : [{
        name: 'review', relativePath: '.agents/skills/review/SKILL.md',
        absolutePath: '/home/test/.agents/skills/review/SKILL.md', deploymentRoot: homedir(), scope,
        packageName: 'acme/review-user', version: '2.0.0', source: 'https://user:secret@example.test/acme/review-user', direct: true, activeOwner: null,
        ownershipClaims: ['acme/review-user']
      }];
    }
  }));
  Reflect.set(host.vscode.window, 'showInformationMessage', async (message: string, ...actions: string[]) => {
    host.notices.push(message);
    return actions[0];
  });
  try { await host.extension.compareDuplicateSkills(); }
  finally {
    if (previousApmHome === undefined) delete process.env.APM_HOME;
    else process.env.APM_HOME = previousApmHome;
  }
  assert.equal(host.previews[0].title, 'Duplicate skill: review');
  assert.match(host.previews[0].content, /acme\/review-project/);
  assert.match(host.previews[0].content, /acme\/review-user/);
  assert.match(host.previews[0].content, /loaded copy is not reported/i);
  assert.doesNotMatch(host.choices.at(-1)?.details.join(' ') ?? '', /secret/);
  assert.equal(host.commands.at(-1), 'vscode.diff');
  assert.equal(calls.find(call => call.scope.kind === 'global')?.deploymentRoot, homedir());
  assert.equal(calls.find(call => call.scope.kind === 'global')?.scope.path, join(homedir(), '.custom-apm'));
});

test('duplicate skill opening rejects a copy changed after inventory', async () => {
  const host = harness({ picks: [0], confirmInformation: true });
  const copy = {
    name: 'review', relativePath: '.agents/skills/review/SKILL.md',
    absolutePath: '/project/.agents/skills/review/SKILL.md', deploymentRoot: '/project',
    scope: { kind: 'workspace' as const, label: 'project', path: '/project' },
    packageName: 'acme/review', version: '1.0.0', source: 'acme/review',
    direct: true, activeOwner: true, ownershipClaims: ['acme/review']
  };
  Reflect.set(host.extension, 'duplicateSkillCurrentPath', async () => {
    throw new Error('The skill copy changed after the comparison was loaded. Refresh and compare again.');
  });
  await assert.rejects(Reflect.get(host.extension, 'showDuplicateSkillReport').call(host.extension, {
    name: 'review', copies: [copy, { ...copy, absolutePath: '/user/review/SKILL.md', deploymentRoot: '/user' }]
  }), /changed after/);
});

test('audit commands expose scoped policy, detail, cache, and drift controls', async () => {
  const report = (passed = false) => JSON.stringify({
    passed, summary: { files_scanned: 1, files_affected: 0, warning: 1 }, findings: []
  });
  const configured = harness({
    picks: [1, 1, [0, 1, 2, 3]], inputs: ['acme/apm-policy'],
    output: () => ({ stdout: report(true), stderr: '', exitCode: 0 })
  });
  await configured.extension.auditWithOptions();
  assert.deepEqual(Array.from(configured.argv[0]), [
    'audit', '--verbose', '--format', 'json', '--ci', '--policy', 'acme/apm-policy',
    '--no-cache', '--no-fail-fast', '--no-drift'
  ]);
  assert.match(configured.notices[0], /Reduced coverage:.*Install-replay drift/);
  assert.equal(configured.previewStatuses[0], 'warning');
  assert.match(configured.previews[0].content, /Requested coverage[\s\S]*Install-replay drift/);

  const ciReport = JSON.stringify({
    passed: true, checks: [{ name: 'lockfile-exists', passed: true, message: 'Lockfile exists.' }],
    summary: { total: 1, passed: 1, failed: 0 }
  });
  const ci = harness({ picks: [1, 0, []], output: () => ({ stdout: ciReport, stderr: '', exitCode: 0 }) });
  await ci.extension.auditWithOptions();
  assert.deepEqual(Array.from(ci.argv[0]), ['audit', '--format', 'json', '--ci']);
  assert.match(ci.previews[0].content, /Result: Passed/);

  const file = harness({ output: () => ({ stdout: report(), stderr: '', exitCode: 1 }) });
  await file.extension.auditFile(file.vscode.Uri.file('/project/source.md'));
  assert.deepEqual(Array.from(file.argv[0]), [
    'audit', '--file', 'source.md', '--format', 'json'
  ]);

  const compatible = harness({ output: () => ({ stdout: report(), stderr: '', exitCode: 1 }) });
  const client = Reflect.get(compatible.extension, 'client') as (scope?: Scope) => object;
  Reflect.set(compatible.extension, 'client', (scope?: Scope) => ({
    ...client(scope),
    supports: async (_command: string[], flags: string[]) => !flags.includes('--no-fail-fast')
  }));
  await compatible.extension.auditFile(compatible.vscode.Uri.file('/project/source.md'));
  assert.deepEqual(Array.from(compatible.argv[0]), [
    'audit', '--file', 'source.md', '--format', 'json'
  ]);
});

test('hidden-character stripping previews before the confirmed mutation', async () => {
  const host = harness({
    output: args => args.includes('--dry-run')
      ? { stdout: '[i] 1 file(s) would be modified', stderr: '', exitCode: 0 }
      : { stdout: '[i] Removed hidden characters from 1 file(s).', stderr: '', exitCode: 0 }
  });
  await host.extension.stripHiddenCharacters(host.vscode.Uri.file('/project/source.md'));
  assert.deepEqual(Array.from(host.argv[0]), [
    'audit', '--file', 'source.md', '--strip', '--dry-run'
  ]);
  assert.deepEqual(Array.from(host.argv[1]), [
    'audit', '--file', 'source.md', '--strip'
  ]);
  assert.match(host.confirmations[0], /Remove hidden Unicode characters from source\.md/);
  assert.match(host.previews[0].title, /strip preview/i);
  assert.match(host.previews[1].title, /Strip hidden characters/);
});

test('hidden-character stripping retains the pre-preview target identity', async () => {
  const host = harness({
    output: args => args.includes('--dry-run')
      ? { stdout: '[i] 1 file(s) would be modified', stderr: '', exitCode: 0 }
      : { stdout: '[i] Removed hidden characters from 1 file(s).', stderr: '', exitCode: 0 }
  });
  let checks = 0;
  Reflect.set(host.extension, 'auditFileIdentity', async () => {
    checks++;
    return checks === 1 ? '/project/source.md' : '/project/other.md';
  });
  await assert.rejects(host.extension.stripHiddenCharacters(host.vscode.Uri.file('/project/source.md')),
    /changed after preview/);
  assert.equal(host.argv.length, 1);
});

test('hidden-character stripping rechecks identity without nesting mutation queues', async () => {
  const host = harness({
    output: args => args.includes('--dry-run')
      ? { stdout: '[i] 1 file(s) would be modified', stderr: '', exitCode: 0 }
      : { stdout: '[i] Removed hidden characters from 1 file(s).', stderr: '', exitCode: 0 }
  });
  const prototype = Object.getPrototypeOf(host.extension);
  let queued = 0;
  Reflect.set(host.extension, 'serialize', async (_key: string, operation: () => Promise<unknown>) => {
    queued++;
    if (queued > 1) assert.fail('Strip apply acquired the mutation queue twice');
    try { return await operation(); }
    finally { queued--; }
  });
  Reflect.set(host.extension, 'auditFileIdentity', async () => '/project/source.md');
  await host.extension.stripHiddenCharacters(host.vscode.Uri.file('/project/source.md'));
  assert.equal(host.counts().serializations, 0);
  assert.equal(host.argv.length, 2);
  Reflect.set(host.extension, 'serialize', prototype.serialize);
});

test('audit file scope rejects symlink escapes outside the project', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-audit-link-'));
  const external = await mkdtemp(join(tmpdir(), 'apm-audit-external-'));
  try {
    await mkdir(join(root, 'linked'));
    await writeFile(join(external, 'source.md'), 'external\n');
    await symlink(join(external, 'source.md'), join(root, 'source.md'));
    const host = harness({ root });
    Reflect.deleteProperty(host.extension, 'auditFileIdentity');
    Reflect.deleteProperty(host.extension, 'containedFilePath');
    await assert.rejects(host.extension.auditFile(host.vscode.Uri.file(join(root, 'source.md'))), /symlink escapes/i);
    assert.equal(host.argv.length, 0);
  } finally { await Promise.all([rm(root, { recursive: true, force: true }), rm(external, { recursive: true, force: true })]); }
});

test('Find File Owner reports an untracked file as a clear error', async () => {
  const host = harness({
    activeFile: '/project/.gitignore',
    output: args => {
      assert.deepEqual(Array.from(args), ['find', '.gitignore', '--path', '--source']);
      return { stdout: '', stderr: "[x] '.gitignore' is not tracked by any installed package in apm.lock.yaml.\n", exitCode: 1 };
    }
  });
  await assert.rejects(host.extension.findDependencyFile(), /No installed APM package owns \.gitignore\./);
  assert.deepEqual(host.notices, []);
  assert.deepEqual(host.errors, []);
  assert.equal(host.previews[0].title, 'APM file ownership: .gitignore');
  assert.match(host.previews[0].content, /not tracked/);
});

test('Find File Owner uses the Explorer URI instead of the active editor', async () => {
  const host = harness({
    activeFile: '/project/active.md',
    output: args => {
      assert.deepEqual(Array.from(args), ['find', '.gitignore', '--path', '--source']);
      return { stdout: 'owner/package', stderr: '', exitCode: 0 };
    }
  });
  await host.extension.findDependencyFile(host.vscode.Uri.file('/project/.gitignore'));
  assert.equal(host.previews[0].title, 'APM file ownership: .gitignore');
  assert.equal(host.previews[0].content, 'owner/package');
  assert.deepEqual(host.notices, ['APM found the owner of .gitignore: owner/package']);
});

test('Find File Owner accepts a serialized Explorer URI', async () => {
  const host = harness({
    activeFile: '/project/active.md',
    output: args => {
      assert.deepEqual(Array.from(args), ['find', '.gitignore', '--path', '--source']);
      return { stdout: 'owner/package', stderr: '', exitCode: 0 };
    }
  });
  await host.extension.findDependencyFile({ scheme: 'file', path: '/project/.gitignore' });
  assert.equal(host.previews[0].title, 'APM file ownership: .gitignore');
  assert.equal(host.previews[0].content, 'owner/package');
  assert.deepEqual(host.notices, ['APM found the owner of .gitignore: owner/package']);
});

test('Find File Owner preserves unexpected APM failures', async () => {
  const host = harness({
    activeFile: '/project/package.md',
    output: () => ({ stdout: '', stderr: 'apm.lock.yaml is invalid.\n', exitCode: 1 })
  });
  await assert.rejects(host.extension.findDependencyFile(), /APM could not trace this file: apm\.lock\.yaml is invalid/);
  assert.deepEqual(host.notices, []);
  assert.equal(host.previews[0].title, 'APM file ownership: package.md');
  assert.match(host.previews[0].content, /apm\.lock\.yaml is invalid/);
  assert.deepEqual(host.confirmations, []);
});

test('More APM actions opens the walkthrough last', async () => {
  const host = harness({ picks: [19] });
  await host.extension.moreActions();
  assert.equal(host.choices[0].labels.at(-1), 'Get Started');
  assert.ok(host.commands.includes('workbench.action.openWalkthrough'));
  assert.equal(host.argv.length, 0);
});

test('walkthrough context keys follow detected CLI, project, and installed state', () => {
  const h = harness();
  const broadcast = () => (Reflect.get(h.extension, 'broadcast') as () => void).call(h.extension);
  Object.assign(h.extension.state, { version: undefined, projectPresent: false, installed: [] });
  broadcast();
  assert.equal(h.contexts.get('apm.cliReady'), false);
  assert.equal(h.contexts.get('apm.projectReady'), false);
  assert.equal(h.contexts.get('apm.packagesInstalled'), false);
  Object.assign(h.extension.state, { version: '0.39.2', projectPresent: true, installed: [{ id: 'owner/pkg' }] });
  broadcast();
  assert.equal(h.contexts.get('apm.cliReady'), true);
  assert.equal(h.contexts.get('apm.projectReady'), true);
  assert.equal(h.contexts.get('apm.packagesInstalled'), true);
  const updates = h.commands.filter(id => id === 'setContext').length;
  broadcast();
  assert.equal(h.commands.filter(id => id === 'setContext').length, updates, 'Unchanged keys are not republished');
});

test('More APM actions hides project-only workflows without hiding global reports', async () => {
  const global: Scope = { kind: 'global', label: 'User', path: '/home/test/.apm' };
  const withWorkspace = harness({ scope: global });
  await withWorkspace.extension.moreActions();
  assert.ok(withWorkspace.choices[0].labels.includes('Find File Owner'));
  assert.ok(withWorkspace.choices[0].labels.includes('Manage Lifecycle Workflows'));

  for (const [index, method] of [[4, 'reviewExecutableTrust'], [8, 'marketplaceHealth']] as const) {
    const withoutWorkspace = harness({ scope: global, picks: [index] });
    withoutWorkspace.extension.state.scopes = [global];
    Reflect.set(withoutWorkspace.vscode.workspace, 'workspaceFolders', undefined);
    let invoked = false;
    Reflect.set(withoutWorkspace.extension, method, async () => { invoked = true; });
    await withoutWorkspace.extension.moreActions();
    const labels = withoutWorkspace.choices[0].labels;
    assert.ok(!labels.includes('Find File Owner'));
    assert.ok(!labels.includes('Manage Lifecycle Workflows'));
    assert.ok(labels.includes('Review Executable Trust'));
    assert.ok(labels.includes('Check Marketplace Health'));
    assert.equal(invoked, true);
    assert.equal(withoutWorkspace.argv.length, 0);
  }
});

test('package actions can reopen their structured full result', async () => {
  const host = harness();
  const panel = {
    mode: 'details' as const,
    extra: {
      actionResult: {
        action: 'install' as const, title: 'Install sample', status: 'success' as const,
        command: 'apm install sample', summary: 'Installed.', exitCode: 0, scope: 'project'
      }
    },
    commandResult: {
      stdout: 'Installed sample', stderr: '', exitCode: 0,
      command: 'apm install sample', scope: 'project', status: 'success',
      executionScope: { kind: 'workspace' as const, label: 'project', path: '/project' }
    }
  };
  await host.extension.handle(parseMessage({ type: 'openActionResult' }), panel as never);
  assert.equal(host.previews[0].title, 'Install sample');
  assert.match(host.previews[0].content, /Installed sample/);
});

test('native result documents redact command outcome and presentation overrides', async () => {
  const host = harness();
  Reflect.deleteProperty(host.extension, 'showTextResult');
  Reflect.set(host.extension, 'resultId', 0);
  await Reflect.get(host.extension, 'showTextResult').call(host.extension, 'Sensitive report',
    'https://user:ignored@example.test', {
      result: {
        stdout: '{"endpoint":"https://user:stdout@example.test?token=stdout-token"}',
        stderr: 'password=stderr-secret',
        exitCode: 1, command: 'apm audit --token command-secret',
        scope: 'Project https://user:scope@example.test', status: 'failed',
        error: 'APM operation timed out; partial changes may remain.'
      },
      summary: 'authorization: summary-secret',
      display: 'https://user:display@example.test?api_key=display-secret'
    });
  const rendered = [...(Reflect.get(host.extension, 'results') as Map<string, string>).values()][0];
  assert.doesNotMatch(rendered, /stdout-token|stderr-secret|command-secret|scope@example|summary-secret|display-secret/);
  assert.match(rendered, /\[redacted\]/);
  assert.match(rendered, /APM operation timed out; partial changes may remain/);
});

test('fallback result documents escape active Markdown', async () => {
  const host = harness();
  Reflect.deleteProperty(host.extension, 'showTextResult');
  Reflect.set(host.extension, 'resultId', 0);
  await Reflect.get(host.extension, 'showTextResult').call(host.extension, 'Marketplace catalog',
    '![tracker](https://example.test/pixel)\n<https://example.test>');
  const rendered = [...(Reflect.get(host.extension, 'results') as Map<string, string>).values()][0];
  assert.doesNotMatch(rendered.split('## Redacted original output')[0], /^!\[/m);
  assert.match(rendered, /## Result/);
  assert.match(rendered, /!\\\[tracker\\\]\(https:\/\/example\.test\/pixel\)/);
});

test('package actions preserve failed execution status even with exit code zero', async () => {
  const host = harness();
  const item: PackageItem = {
    id: 'sample', name: 'sample', marketplace: '', source: 'owner/sample',
    version: '1.0.0', installed: false, scope: host.extension.state.scopes[0]
  };
  const panel: Panel = { mode: 'details', scope: item.scope, item, extra: {} };
  Reflect.set(host.extension, 'executeCapturedCommand', async () => ({
    stdout: '{}', stderr: '', exitCode: 0, command: 'apm install owner/sample',
    scope: 'project', status: 'failed', error: 'APM operation timed out.'
  }));
  await host.extension.packageAction('install', panel, true);
  assert.equal(panel.extra.actionResult?.status, 'failed');
  assert.match(panel.extra.actionResult?.summary ?? '', /timed out/);
});

test('package actions preserve cancellation status after result merging', async () => {
  const host = harness();
  const item: PackageItem = {
    id: 'sample', name: 'sample', marketplace: '', source: 'owner/sample',
    version: '1.0.0', installed: false, scope: host.extension.state.scopes[0]
  };
  const panel: Panel = { mode: 'details', scope: item.scope, item, extra: {} };
  Reflect.set(host.extension, 'executeCapturedCommand', async () => ({
    stdout: '{}', stderr: '', exitCode: -1, command: 'apm install owner/sample',
    scope: 'project', status: 'cancelled', error: 'APM operation cancelled.'
  }));
  await host.extension.packageAction('install', panel, true);
  assert.equal(panel.extra.actionResult?.status, 'cancelled');
  assert.match(panel.extra.actionResult?.summary ?? '', /cancelled/);
});

test('cancelled command outcomes retain partial process output', async () => {
  const host = harness();
  const controller = new AbortController();
  controller.abort();
  Reflect.set(host.extension, 'client', () => ({
    execute: async () => {
      throw new host.ApmError('APM operation cancelled; partial changes may remain.', {
        stdout: 'partial stdout', stderr: 'partial stderr', exitCode: -1
      });
    }
  }));
  const outcome = await Reflect.get(host.extension, 'executeCapturedCommand').call(
    host.extension, { kind: 'workspace', label: 'project', path: '/project' },
    'Audit', ['audit'], { controller }
  );
  assert.equal(outcome.status, 'cancelled');
  assert.equal(outcome.stdout, 'partial stdout');
  assert.equal(outcome.stderr, 'partial stderr');
  assert.equal(outcome.exitCode, -1);
});

test('dependency links navigate to the package scope in the existing browser without running a tree command', async () => {
  const host = harness();
  await host.extension.handle({ type: 'dependencies' }, {
    mode: 'details', extra: {}, scope: { kind: 'workspace', label: 'other', path: '/other' }
  });
  assert.equal(Reflect.get(host.extension, 'state').scopeKey, 'workspace:/other');
  assert.equal(Reflect.get(host.extension, 'search'), '@dependencies');
  assert.ok(host.commands.includes('apm.browser.focus'));
  assert.equal(host.argv.length, 0);
  assert.equal(host.confirmations.length, 0);
  assert.equal(host.counts().refreshes, 1, 'Changing scope refreshes the normal browser data');
  assert.throws(() => parseMessage({ type: 'packageAction', action: 'tree' }), /malformed/);
  await assert.rejects(host.extension.handle({ type: 'dependencies' }, {
    mode: 'details', extra: {}, scope: { kind: 'workspace', label: 'closed', path: '/closed' }
  }), /no longer available/);
  const untrusted = harness({ trusted: false });
  await assert.rejects(untrusted.extension.handle({ type: 'dependencies' }, untrusted.panel), /Trust this workspace/);
});

test('native install gathers package source and leaves manifest targets unchanged', async () => {
  const host = harness({ picks: [0, 0], inputs: ['owner/repo#v2'] });
  await host.extension.installPackage();
  assert.deepEqual(host.prompts, ['Install APM package: destination', 'Install APM package', 'Install APM package']);
  assert.deepEqual(Array.from(host.argv[0]), ['install', '--global', 'owner/repo#v2']);
  assert.equal(host.confirmations.length, 1);
  const cancelled = harness({ picks: [0] });
  await cancelled.extension.installPackage();
  assert.equal(cancelled.argv.length, 0);
  const script = harness();
  await assert.rejects(script.extension.workflow('runScript'), /includeScripts/);
  assert.equal(script.executions.length, 0);
});

test('package install URI opens the trusted destination and prefilled-source flow', async () => {
  const source = 'owner/repo#v2';
  const uri = {
    authority: 'antao-almada.apm-package-manager', path: '/install',
    query: `package=${source}`, fragment: ''
  };
  const installed: PackageItem = {
    id: 'installed::owner/repo', name: 'repo', source: 'owner/repo', marketplace: '', version: '2.0.0', installed: true,
    scope: { kind: 'global', label: 'User', path: '/home/test/.apm' },
    metadata: { cliIdentity: 'owner/repo', lockIdentity: 'owner/repo', installExpression: 'owner/repo' }
  };
  const host = harness({ picks: [0], inputs: [source], installed: [installed], confirmInformation: true });
  let openedItem: PackageItem | undefined;
  Reflect.set(host.extension, 'openPackageDetails', async (item: PackageItem) => { openedItem = item; });
  await host.extension.installPackageFromUri(uri);
  assert.deepEqual(host.prompts, ['Install APM package: destination', 'Install APM package']);
  assert.deepEqual(host.inputValues, [source]);
  assert.deepEqual(Array.from(host.argv[0]), ['install', '--global', source]);
  assert.equal(host.confirmations.length, 1, 'URI links must retain the existing confirmation');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(openedItem, installed, 'Open Package must use the refreshed installed entry, not the pre-install placeholder');

  const cancelled = harness({ picks: [0], inputs: [source], cancelConfirmation: true });
  await cancelled.extension.installPackageFromUri(uri);
  assert.equal(cancelled.argv.length, 0, 'Dismissing confirmation must not install a URI-linked package');

  const untrusted = harness({ trusted: false });
  await untrusted.extension.installPackageFromUri(uri).catch(error => untrusted.extension.report(error));
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(untrusted.errorActions[0]?.includes('Manage Workspace Trust'));
  assert.equal(untrusted.argv.length, 0);
});

test('a package browser group installs into its scope without asking for a destination', async () => {
  const host = harness({ picks: [0], inputs: ['owner/repo'] });
  const global = host.extension.state.scopes.find(scope => scope.kind === 'global')!;
  await host.extension.handle({ type: 'install', scopeKey: `global:${global.path}` }, host.panel);
  assert.deepEqual(host.prompts, ['Install APM package', 'Install APM package']);
  assert.deepEqual(Array.from(host.argv[0]), ['install', '--global', 'owner/repo']);
  await assert.rejects(host.extension.handle({ type: 'install', scopeKey: 'workspace:/closed' }, host.panel), /no longer open/);
});

test('installation explains CLI-rejected Git subpaths from stdout or stderr without prevalidating hosts', async () => {
  for (const preview of [false, true]) for (const stream of ['stdout', 'stderr'] as const) {
    const source = 'https://gitlab.example.com/group/repo/-/tree/main/skills/example';
    const diagnostic = 'A subpath cannot be embedded in a git URL. Use the path: key instead.';
    const host = harness({ picks: [0, 0], inputs: [source], output: () => ({
      stdout: '', stderr: '', [stream]: diagnostic, exitCode: 1
    }) });
    await host.extension.installPackage(undefined, preview);
    assert.equal(host.errors.length, 1);
    assert.match(host.errors[0], /APM rejected the source.*subpath cannot be embedded/);
    assert.match(host.errors[0], /git:.*path:.*ref:/);
    assert.ok(host.errorActions[0].includes('Show APM Output'));
    assert.deepEqual(Array.from(host.argv[0]), preview
      ? ['install', '--dry-run', '--global', source] : ['install', '--global', source]);
    assert.equal(host.argv.length, 1);
    assert.ok(host.messages.some(message => message.actionResult?.output?.includes(diagnostic)));
    assert.equal(host.notices.length, 0);
  }
});

test('direct installation leaves source format support to APM', async () => {
  for (const source of ['https://github.com/owner/repo.git#main', 'https://gitlab.com/group/subgroup/repo.git',
    'https://github.com/figma/mcp-server-guide/tree/main/skills/figma-use']) {
    const host = harness({ picks: [0, 0], inputs: [source] });
    await host.extension.installPackage();
    assert.equal(host.errors.length, 0);
    assert.deepEqual(Array.from(host.argv[0]), ['install', '--global', source]);
  }
});

test('package interpretation failures retain the captured full result', async () => {
  const item: PackageItem = {
    id: 'installed::owner/package', name: 'package', marketplace: '', version: '1.2.0',
    installed: true, scope: { kind: 'workspace', label: 'project', path: '/project' },
    metadata: { cliIdentity: 'owner/package' }
  };
  const host = harness({
    installed: [item],
    output: () => ({ stdout: 'not audit JSON', stderr: '', exitCode: 0 })
  });
  const panel: Panel = { mode: 'details', scope: item.scope, item, extra: {} };
  await host.extension.packageAction('audit', panel);
  assert.equal(panel.extra.actionResult?.status, 'failed');
  assert.match(panel.extra.actionResult?.summary ?? '', /Unrecognized APM JSON audit report/);
  assert.equal(Reflect.get(panel, 'commandResult')?.stdout, 'not audit JSON');
  assert.equal(Reflect.get(panel, 'commandResult')?.status, 'failed');
});

test('package audit interprets findings from a nonzero completed result', async () => {
  const item: PackageItem = {
    id: 'installed::owner/package', name: 'package', marketplace: '', version: '1.2.0',
    installed: true, scope: { kind: 'workspace', label: 'project', path: '/project' },
    metadata: { cliIdentity: 'owner/package' }
  };
  const host = harness({
    installed: [item],
    output: () => ({
      stdout: JSON.stringify({
        passed: false, summary: { files_scanned: 1, critical: 1 },
        findings: [{ severity: 'critical', file: 'prompt.md', message: 'Hidden character.' }]
      }),
      stderr: '', exitCode: 1
    })
  });
  let published = 0;
  Reflect.set(host.extension, 'publishAudit', async () => { published++; });
  const panel: Panel = { mode: 'details', scope: item.scope, item, extra: {} };
  await host.extension.packageAction('audit', panel);
  assert.equal(panel.extra.actionResult?.status, 'failed');
  assert.equal(panel.extra.actionResult?.audit?.findings.length, 1);
  assert.equal(published, 1);
});

test('package audit cannot promote a nonzero exit to success', async () => {
  const item: PackageItem = {
    id: 'installed::owner/package', name: 'package', marketplace: '', version: '1.2.0',
    installed: true, scope: { kind: 'workspace', label: 'project', path: '/project' },
    metadata: { cliIdentity: 'owner/package' }
  };
  const host = harness({
    installed: [item],
    output: () => ({
      stdout: JSON.stringify({ passed: true, summary: { files_scanned: 1 }, findings: [] }),
      stderr: 'Audit gate failed.', exitCode: 1
    })
  });
  Reflect.set(host.extension, 'publishAudit', async () => {});
  const panel: Panel = { mode: 'details', scope: item.scope, item, extra: {} };
  await host.extension.packageAction('audit', panel);
  assert.equal(panel.extra.actionResult?.status, 'failed');
  assert.equal(panel.extra.actionResult?.audit?.passed, false);
  assert.match(panel.extra.actionResult?.summary ?? '', /^Audit failed/);
  assert.doesNotMatch(panel.extra.actionResult?.summary ?? '', /^Passed/);
});

test('native audit opens a readable report and Problems even when findings cause a nonzero exit', async () => {
  const host = harness({ output: () => ({ stdout: JSON.stringify({ passed: false, summary: { files_scanned: 2, critical: 1 },
    findings: [{ severity: 'critical', file: 'source.md', line: 3, message: 'Hidden character', remediation: 'Review source.' }] }), stderr: '', exitCode: 1 }) });
  await host.extension.workflow('auditWorkspace');
  assert.deepEqual(Array.from(host.argv[0]), ['audit', '--format', 'json']);
  assert.ok(host.commands.includes('workbench.actions.view.problems'));
  assert.equal(host.previews[0].title, 'Workspace audit - project');
  assert.match(host.previews[0].content, /Result: Needs attention[\s\S]*Files scanned: 2[\s\S]*APM exit code: 1/);
  assert.match(host.previews[0].content, /CRITICAL - source\.md[\s\S]*Hidden character[\s\S]*line 3[\s\S]*Recommended action: Review source\./);
  assert.doesNotMatch(host.previews[0].content, /"passed"/);
  assert.equal(host.confirmations.length, 0, 'Read-only auditing must not warn about applying changes');
});

test('workspace audit report surfaces success, incomplete coverage, stale results and CLI failures', async () => {
  const response = (report: object, exitCode = 0) => () => ({ stdout: JSON.stringify(report), stderr: '', exitCode });
  const success = harness({ output: response({ passed: true, summary: { files_scanned: 2 }, findings: [] }) });
  await success.extension.workflow('auditWorkspace');
  assert.match(success.previews[0].content, /Result: Passed[\s\S]*No findings reported/);
  const incomplete = harness({ output: response({ passed: true, coverage: { complete: false, primitives: [
    { file: 'hooks.json', status: 'incomplete', diagnostic: 'Could not inspect.' }
  ] } }) });
  await incomplete.extension.workflow('auditWorkspace');
  assert.match(incomplete.previews[0].content, /Result: Incomplete[\s\S]*Could not inspect/);
  const stale = harness({ output: response({ passed: true, findings: [] }) });
  Reflect.set(stale.extension, 'publishAudit', async (_context: unknown, _scope: unknown, audit: { stale?: boolean; passed: boolean }) => {
    audit.stale = true; audit.passed = false;
  });
  await stale.extension.workflow('auditWorkspace');
  assert.match(stale.previews[0].content, /Result: Out of date/);
  assert.equal(stale.previewStatuses[0], 'failed');
  const failed = harness({ output: response({ passed: true, findings: [] }, 2) });
  await failed.extension.workflow('auditWorkspace');
  assert.match(failed.previews[0].content, /Result: Needs attention[\s\S]*APM exit code: 2/);
  const semanticFailure = harness({ output: response({ passed: false, summary: { critical: 1 }, findings: [] }) });
  await semanticFailure.extension.workflow('auditWorkspace');
  assert.equal(semanticFailure.previewStatuses[0], 'failed');
  const malformed = harness({ output: () => ({ stdout: 'not JSON', stderr: 'error', exitCode: 2 }) });
  await assert.rejects(malformed.extension.workflow('auditWorkspace'), /Unrecognized APM JSON audit report/);
  assert.equal(malformed.previews[0].title, 'Workspace audit - project');
  assert.match(malformed.previews[0].content, /not JSON/);
  assert.equal(malformed.previewStatuses[0], 'failed');

  const cancelled = harness({
    rejectWithResult: true,
    output: () => ({
      stdout: JSON.stringify({ passed: true, summary: {}, findings: [] }),
      stderr: '', exitCode: 0
    })
  });
  await assert.rejects(cancelled.extension.workflow('auditWorkspace'), /cancelled/i);
  assert.equal(cancelled.previewStatuses[0], 'cancelled');
  assert.doesNotMatch(cancelled.previews[0].content, /Result: Passed/);

  const failedWithReport = harness();
  Reflect.set(failedWithReport.extension, 'executeCapturedCommand', async () => ({
    stdout: JSON.stringify({ passed: true, summary: {}, findings: [] }),
    stderr: '', exitCode: 0, command: 'apm audit --format json',
    scope: 'project', status: 'failed', error: 'APM operation timed out.'
  }));
  await assert.rejects(failedWithReport.extension.workflow('auditWorkspace'), /timed out/);
  assert.equal(failedWithReport.previewStatuses[0], 'failed');
});

test('deployment explanations use native pickers and removed generic messages are rejected', async () => {
  const host = harness({ output: () => ({ stdout: JSON.stringify([{ target: 'copilot', status: 'active', source: 'apm.yml', deploy_dir: '.github/' }]), stderr: '', exitCode: 0 }) });
  await host.extension.showTargets();
  assert.deepEqual(Array.from(host.argv[0]), ['targets', '--json']);
  assert.match(host.prompts[0], /APM deployment targets/);
  for (const type of ['tools', 'selectCommand', 'command', 'help']) assert.throws(() => parseMessage({ type, id: 'install', args: {}, options: {} }), /Unknown/);
  assert.deepEqual(parseMessage({ type: 'dependencyWhy', id: 'sample', scopeKey: 'workspace:/project' }),
    { type: 'dependencyWhy', id: 'sample', scopeKey: 'workspace:/project' });
  assert.throws(() => parseMessage({ type: 'dependencyWhy', id: 'sample' }), /Unknown/);
});

test('native script selection starts only the chosen folder-bound VS Code task', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-native-script-'));
  try {
    await writeFile(join(root, 'apm.yml'), 'name: test\nscripts:\n  check: echo explicit-only\n  build: echo build\n');
    const tasks = [
      { definition: { workflow: 'script', script: 'check' }, scope: { uri: { fsPath: '/other' } } },
      { definition: { workflow: 'script', script: 'check' }, scope: { uri: { fsPath: root } } }
    ];
    const host = harness({ root, scriptsEnabled: true, picks: [0], tasks });
    await host.extension.workflow('runScript');
    assert.deepEqual(host.prompts, ['Run APM project script']);
    assert.equal(host.executions.length, 1);
    assert.equal(host.executions[0].task, tasks[1]);
    assert.equal(host.argv.length, 0, 'Native selection delegates execution to the existing guarded task provider');
    const cancelled = harness({ root, scriptsEnabled: true, tasks });
    await cancelled.extension.workflow('runScript');
    assert.equal(cancelled.executions.length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('script execution uses the selected folder opt-in in a multi-root workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-script-scope-'));
  try {
    const other = join(root, 'other');
    await mkdir(other);
    await writeFile(join(root, 'apm.yml'), 'name: first\nscripts:\n  check: echo first\n');
    await writeFile(join(other, 'apm.yml'), 'name: second\nscripts:\n  check: echo second\n');
    const global: Scope = { kind: 'global', label: 'User', path: '/home/test/.apm' };
    const tasks = [{ definition: { workflow: 'script', script: 'check' }, scope: { uri: { fsPath: other } } }];
    const enabled = harness({
      root, scope: global, scriptsEnabled: false, scriptsEnabledByRoot: { [other]: true }, picks: [1, 0], tasks
    });
    enabled.extension.state.scopes[1] = { kind: 'workspace', label: 'other', path: other };
    await enabled.extension.workflow('runScript');
    assert.equal(enabled.executions[0].task, tasks[0]);

    const disabled = harness({
      root, scope: global, scriptsEnabled: true, scriptsEnabledByRoot: { [root]: false, [other]: true }, picks: [0], tasks
    });
    disabled.extension.state.scopes[1] = { kind: 'workspace', label: 'other', path: other };
    await assert.rejects(disabled.extension.workflow('runScript'), /includeScripts/);
    assert.equal(disabled.executions.length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('version installs and previews leave target resolution to the manifest', async () => {
  for (const action of ['installWithOptions', 'previewWithOptions'] as const) {
    const host = harness();
    host.panel.mode = 'details';
    host.panel.item = { id: 'one::sample', name: 'sample', marketplace: 'one', version: '1.0', installed: false };
    await host.extension.packageAction(action, host.panel, true);
    assert.equal(host.pickers.length, 1, 'Only the version/ref picker is shown');
    assert.doesNotMatch(host.pickers[0].title, /target|1\/2/);
    assert.equal(host.argv.length, 2, 'Only version discovery and installation run');
    assert.equal(host.argv[0][0], 'view');
    assert.deepEqual(Array.from(host.argv[1]), action === 'previewWithOptions'
      ? ['install', '--dry-run', 'sample@one#v2'] : ['install', 'sample@one#v2']);
    if (action === 'previewWithOptions') {
      await host.extension.packageAction('applyPreview', host.panel);
      assert.deepEqual(Array.from(host.argv[2]), ['install', 'sample@one#v2']);
    }
  }
});

test('development dependency preview retains the chosen scope and ref when applied', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-dev-preview-'));
  try {
    await writeFile(join(root, 'apm.yml'), 'name: project\n');
    const item: PackageItem = { id: 'one::sample', name: 'sample', marketplace: 'one', version: '1', installed: false };
    const host = harness({ root, picks: [1, 0], catalog: [item], marketplaces: [{ name: 'one', source: 'org/one' }] });
    host.panel.mode = 'details'; host.panel.item = item; host.panel.scope = host.extension.state.scopes[0];
    await host.extension.packageAction('installDev', host.panel);
    assert.deepEqual(host.choices[0].labels, ['Project: project', 'User']);
    assert.deepEqual(host.choices[1].labels, ['Preview development dependency', 'Install development dependency']);
    assert.deepEqual(Array.from(host.argv[1]), ['install', '--dry-run', '--dev', '--global', 'sample@one#v2']);
    assert.equal(host.executionScopes[1]?.kind, 'global');
    assert.equal(host.confirmations.length, 0);
    assert.equal(host.panel.extra.actionResult?.preview, true);
    assert.ok(host.capabilityChecks[0].flags.includes('--dev'));

    await host.extension.packageAction('applyPreview', host.panel);
    assert.deepEqual(Array.from(host.argv[2]), ['install', '--dev', '--global', 'sample@one#v2']);
    assert.equal(host.executionScopes[2]?.kind, 'global');
    assert.match(host.confirmations[0], /development dependency.*Scope: User/);
    assert.match(host.confirmations[0], /move an existing declaration from dependencies to devDependencies/);
    assert.equal(host.prompts.length, 2, 'Applying does not ask for a different scope or operation');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('native development installs support direct sources and preserve an existing ref', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-dev-native-'));
  try {
    await writeFile(join(root, 'apm.yml'), 'name: project\n');
    const host = harness({ root, picks: [0, 0, 1], inputs: ['org/example#custom'], versionRef: '' });
    await host.extension.installPackage(undefined, false, false, true);
    assert.deepEqual(Array.from(host.argv[1]), ['install', '--dev', 'org/example#custom']);
    assert.equal(host.executionScopes[1]?.kind, 'workspace');
    assert.match(host.confirmations[0], /development dependency.*devDependencies/);
    assert.equal(host.notices.length, 1);

    const preview = harness({ root, picks: [1, 0, 0], inputs: ['org/example#custom'], versionRef: '' });
    await preview.extension.installPackage(undefined, false, false, true);
    assert.deepEqual(Array.from(preview.argv[1]), ['install', '--dry-run', '--dev', '--global', 'org/example#custom']);
    assert.equal(preview.previews.length, 1);
    assert.equal(preview.notices.length, 0);
    assert.equal(preview.confirmations.length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('development installs honor cancellation, trust, and CLI capabilities', async () => {
  const item: PackageItem = { id: 'one::sample', name: 'sample', marketplace: 'one', version: '1', installed: false };
  const scenarios: { options: Parameters<typeof harness>[0]; expected: string }[] = [
    { options: { picks: [] }, expected: 'cancelled' },
    { options: { picks: [1], cancelConfirmation: true }, expected: 'declined' },
    { options: { picks: [1], supported: false }, expected: 'unsupported' },
    { options: { trusted: false }, expected: 'untrusted' }
  ];
  for (const { options, expected } of scenarios) {
    const host = harness(options);
    host.panel.mode = 'details'; host.panel.item = item;
    if (expected === 'unsupported') await assert.rejects(host.extension.packageAction('installDev', host.panel, true), /--dev.*Upgrade APM/);
    else if (expected === 'untrusted') await assert.rejects(host.extension.packageAction('installDev', host.panel, true), /Trust this workspace/);
    else await host.extension.packageAction('installDev', host.panel, true);
    assert.equal(host.argv.some(args => args[0] === 'install'), false, expected);
    if (expected === 'unsupported') assert.ok(host.capabilityChecks[0].flags.includes('--dev'));
  }
});

test('failed remote version lookups show a redacted diagnostic while manual refs remain available', async () => {
  const host = harness({ waitForVersions: true, output: args => args[0] === 'view'
    ? { stdout: '', stderr: 'Access denied api_key=synthetic-value', exitCode: 2 }
    : { stdout: 'Preview', stderr: '', exitCode: 0 } });
  const log: string[] = [];
  Reflect.set(host.extension, 'output', { appendLine: (text: string) => log.push(text), show() {} });
  host.panel.mode = 'details';
  host.panel.item = { id: 'one::sample', name: 'sample', marketplace: 'one', version: '1', installed: false };
  await host.extension.packageAction('previewWithOptions', host.panel, true);
  assert.ok(host.pickers[0].items.some(item => item.label.includes('Versions could not be listed')));
  assert.ok(host.pickers[0].items.some(item => item.label.includes('Enter a ref')));
  assert.match(log.join('\n'), /APM exited with code 2/);
  assert.doesNotMatch(log.join('\n'), /synthetic-value/);
  assert.match(host.confirmations[0], /Could not list versions/);
  assert.deepEqual(Array.from(host.argv[1]), ['install', '--dry-run', 'sample@one#v2']);
});

test('install asks destination first, defaults to an initialized workspace and honors global selection', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-install-scopes-'));
  try {
    await writeFile(join(root, 'apm.yml'), 'name: project\n');
    for (const index of [0, 1]) {
      const host = harness({ root, picks: [index, 0], inputs: ['org/example'] });
      await host.extension.installPackage();
      assert.equal(host.prompts[0], 'Install APM package: destination');
      assert.deepEqual(host.choices[0].labels, ['Project: project', 'User']);
      assert.equal(host.executionScopes[0]?.kind, index === 0 ? 'workspace' : 'global');
      assert.equal(host.executionScopes[0]?.path, index === 0 ? root : '/home/test/.apm');
      assert.equal(host.argv[0].includes('--global'), index === 1);
      assert.match(host.confirmations[0], index === 0 ? /Scope: project/ : /Scope: User/);
    }
    const cancelled = harness({ root });
    await cancelled.extension.installPackage();
    assert.equal(cancelled.prompts.length, 1);
    assert.equal(cancelled.argv.length, 0);
    assert.equal(cancelled.confirmations.length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('without a manifest installation defaults to global and does not initialize the workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-global-only-'));
  try {
    const host = harness({ root, picks: [0, 0], inputs: ['org/example'] });
    await host.extension.installPackage();
    assert.deepEqual(host.choices[0].labels, ['User']);
    assert.deepEqual(Array.from(host.argv[0]), ['install', '--global', 'org/example']);
    await assert.rejects(readFile(join(root, 'apm.yml')), { code: 'ENOENT' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('install choices and package previews resolve the destination marketplace across scopes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-install-project-'));
  const other = await mkdtemp(join(tmpdir(), 'apm-install-other-'));
  const userSource = 'https://github.com/acme/user';
  const projectSource = 'https://github.com/acme/project';
  const otherSource = 'https://github.com/acme/other';
  const entry = (source: string): PackageItem => ({
    id: 'shared::sample', name: 'sample', marketplace: 'shared', version: '1', installed: false,
    description: source === userSource ? 'User catalog' : source === projectSource ? 'Project catalog' : 'Other project catalog',
    sourceIdentity: source, metadata: { installExpression: 'sample@shared' }
  });
  try {
    await writeFile(join(root, 'apm.yml'), `marketplaces:\n  - name: shared\n    source: ${projectSource}\n`);
    await writeFile(join(other, 'apm.yml'), `marketplaces:\n  - name: shared\n    source: ${otherSource}\n`);
    const setup = (picks: number[], missing = false) => {
      const host = harness({ root, picks });
      host.extension.state.scopes[1] = { kind: 'workspace', label: 'other', path: other };
      host.vscode.workspace.workspaceFolders[1].uri = { scheme: 'file', fsPath: other };
      host.extension.state.catalog = [entry(projectSource)];
      const originalClient = Reflect.get(host.extension, 'client') as (scope?: Scope) => object;
      Reflect.set(host.extension, 'client', (scope: Scope) => ({
        ...originalClient(scope), home: root,
        getMarketplaces: async () => [{ name: 'shared', source: userSource }],
        getCommandMarketplaces: async () => [{ name: 'shared', source: userSource }],
        getCatalog: async ([marketplace]: Marketplace[]) => ({
          items: missing && marketplace.source === userSource ? [] : [entry(marketplace.source)], errors: []
        })
      }));
      return host;
    };

    for (const [destination, description] of [[2, 'User catalog'], [1, 'Other project catalog']] as const) {
      const host = setup([destination, 1]);
      await host.extension.installPackage();
      assert.equal(host.choices[1].details[1], description);
      assert.equal(host.executionScopes[0]?.path, destination === 1 ? other : '/home/test/.apm');
      assert.deepEqual(Array.from(host.argv[0]), destination === 1 ? ['install', 'sample@shared'] : ['install', '--global', 'sample@shared']);
    }

    for (const [destination, description] of [[2, 'User catalog'], [1, 'Other project catalog']] as const) {
      const host = setup([destination]);
      host.panel.mode = 'details';
      host.panel.scope = host.extension.state.scopes[0];
      host.panel.item = entry(projectSource);
      let displayed = '';
      Reflect.set(host.extension, 'loadDetails', async (panel: Panel) => { displayed = panel.item?.description ?? ''; });
      await host.extension.packageAction('previewInstall', host.panel);
      assert.equal(displayed, description);
      await host.extension.packageAction('applyPreview', host.panel);
      const flags = destination === 2 ? ['--global'] : [];
      assert.deepEqual(Array.from(host.argv[0]), ['install', '--dry-run', ...flags, 'sample@shared']);
      assert.deepEqual(Array.from(host.argv[1]), ['install', ...flags, 'sample@shared']);
      assert.equal(host.executionScopes[1]?.path, destination === 1 ? other : '/home/test/.apm');
      assert.equal(host.prompts.length, 1);
    }

    const missing = setup([2], true);
    missing.panel.mode = 'details';
    missing.panel.scope = missing.extension.state.scopes[0];
    missing.panel.item = entry(projectSource);
    await assert.rejects(missing.extension.packageAction('previewInstall', missing.panel), /not available in User/);
    assert.equal(missing.argv.length, 0);
  } finally { await rm(root, { recursive: true, force: true }); await rm(other, { recursive: true, force: true }); }
});

test('package install previews choose a destination but applying and uninstalling never switch scopes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-preview-scopes-'));
  try {
    await writeFile(join(root, 'apm.yml'), 'name: project\n');
    const host = harness({ root, picks: [1], marketplaces: [{ name: 'one', source: 'org/one' }],
      catalog: [{ id: 'one::sample', name: 'sample', marketplace: 'one', version: '1', installed: false }] });
    host.panel.mode = 'details';
    host.panel.panel = {};
    host.panel.item = { id: 'one::sample', name: 'sample', marketplace: 'one', version: '1', installed: false };
    await host.extension.packageAction('previewInstall', host.panel);
    assert.deepEqual(Array.from(host.argv[0]), ['install', '--dry-run', '--global', 'sample@one']);
    assert.equal(host.panel.scope?.kind, 'global');
    await host.extension.packageAction('applyPreview', host.panel);
    assert.deepEqual(Array.from(host.argv[1]), ['install', '--global', 'sample@one']);
    assert.equal(host.prompts.length, 1, 'Applying keeps the preview destination');
    const global = host.panel.scope!;
    const user = { ...host.panel.item!, installed: true, scope: global };
    const project = { ...user, scope: { kind: 'workspace' as const, label: 'project', path: root } };
    host.extension.state.installed = [project, user];
    host.panel.item = user;
    await host.extension.packageAction('uninstall', host.panel);
    assert.deepEqual(Array.from(host.argv[2]), ['uninstall', '--global', 'sample@one']);
    assert.equal(host.executionScopes[2]?.kind, 'global');
    assert.equal(host.prompts.length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('refresh lists and checks both scopes independently and keeps global results without a project', async () => {
  const root = await mkdtemp(join(tmpdir(), 'apm-dual-refresh-'));
  const host = harness({ root });
  const prototype = Object.getPrototypeOf(host.extension);
  const item: PackageItem = { id: 'one::sample', name: 'sample', marketplace: 'one', version: '1', installed: true,
    metadata: { cliIdentity: 'org/sample' } };
  const reads: string[] = [], checks: string[] = [];
  const published: { catalog: PackageItem[]; installed: PackageItem[]; busy: boolean }[] = [];
  let failGlobal = false;
  Reflect.set(host.extension, 'serialize', prototype.serialize);
  Reflect.set(host.extension, 'settingsSync', { sync: async () => {} });
  Reflect.set(host.extension, 'broadcast', () => {
    published.push({ catalog: host.extension.state.catalog, installed: host.extension.state.installed, busy: host.extension.state.busy });
  });
  Reflect.set(host.extension, 'epoch', 0);
  Reflect.set(host.extension, 'client', (scope: Scope) => ({
    probe: async () => ({ version: '0.35.0', commands: [] }),
    getMarketplaces: async () => [{ name: 'one', source: '/catalog' }],
    getCatalog: async () => ({ items: [{ ...item, installed: false }], errors: [] }),
    getInstalled: async () => {
      reads.push(scope.kind);
      if (failGlobal && scope.kind === 'global') throw new Error('Global list unavailable');
      return [{ ...item, version: scope.kind === 'global' ? '1' : '2' }];
    },
    checkUpdates: async () => {
      checks.push(scope.kind);
      return [{ package: 'org/sample', current: scope.kind === 'global' ? '1' : '2', latest: '2',
        status: scope.kind === 'global' ? 'outdated' : 'current', source: 'git' }];
    }
  }));
  try {
    await writeFile(join(root, 'apm.yml'), 'name: project\n');
    host.extension.state.catalog = [{ ...item, installed: false }];
    await prototype.doRefresh.call(host.extension);
    assert.deepEqual(reads, ['global', 'workspace']);
    assert.deepEqual(checks, ['global', 'workspace']);
    assert.deepEqual(Array.from(host.extension.state.installed, item => [item.scope?.kind, item.version, item.updateStatus]),
      [['global', '1', 'outdated'], ['workspace', '2', 'current']]);
    assert.equal(host.extension.state.catalog[0].installations?.length, 2);
    assert.ok(published.some(snapshot => snapshot.busy && snapshot.installed.length === 2),
      'Installation data is published while update checks are pending');
    const opened: Scope[] = [];
    Reflect.set(host.extension, 'openPackageDetails', async (_item: PackageItem, scope: Scope) => { opened.push(scope); });
    await host.extension.handle({ type: 'details', id: item.id, scopeKey: 'global:/home/test/.apm' }, { mode: 'browser', extra: {} });
    await host.extension.handle({ type: 'details', id: item.id, scopeKey: `workspace:${root}` }, { mode: 'browser', extra: {} });
    assert.deepEqual(opened.map(scope => scope.kind), ['global', 'workspace']);
    await assert.rejects(host.extension.handle({ type: 'details', id: item.id, scopeKey: 'workspace:/closed' },
      { mode: 'browser', extra: {} }), /no longer available/);
    assert.throws(() => parseMessage({ type: 'details', id: item.id, scopeKey: 123 }), /Invalid/);
    reads.length = 0;
    await rm(join(root, 'apm.yml'));
    await prototype.doRefresh.call(host.extension);
    assert.deepEqual(reads, ['global']);
    assert.equal(host.extension.state.projectPresent, false);
    assert.equal(host.extension.state.installed.length, 1);
    assert.equal(host.extension.state.installed[0].scope?.kind, 'global');
    assert.equal(host.extension.state.catalog[0].installations?.length, 1);
    await writeFile(join(root, 'apm.yml'), 'name: project\n');
    failGlobal = true;
    await prototype.doRefresh.call(host.extension);
    assert.ok(host.extension.state.errors.some(error => /Installed: User.*unavailable/.test(error)));
    assert.equal(host.extension.state.installed.find(item => item.scope?.kind === 'workspace')?.updateStatus, 'current');
    assert.equal(host.extension.state.installed.find(item => item.scope?.kind === 'global')?.updateStale, true);
    failGlobal = false;
    const global = host.extension.state.scopes.find(scope => scope.kind === 'global')!;
    host.extension.state.scopes = [global];
    Reflect.set(host.extension, 'scope', () => global);
    reads.length = 0;
    await prototype.doRefresh.call(host.extension);
    assert.deepEqual(reads, ['global']);
    assert.equal(host.extension.state.installed.length, 1);
    for (const snapshot of published) {
      const catalogItem = snapshot.catalog.find(entry => entry.id === item.id);
      assert.ok(catalogItem);
      const expected = snapshot.installed.filter(entry => entry.id === item.id);
      assert.equal(catalogItem.installed, expected.length > 0,
        'Every published catalog reflects the currently known installations');
      assert.deepEqual(Array.from(catalogItem.installations ?? [], entry => [entry.scope?.kind, entry.version, entry.updateStatus, entry.updateStale]),
        Array.from(expected, entry => [entry.scope?.kind, entry.version, entry.updateStatus, entry.updateStale]),
        'Catalog badges stay aligned during refresh, failed checks, and scope changes');
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('one details panel follows package and scope selections while preserving mutation identities', async () => {
  const host = harness();
  const workspace = host.extension.state.scopes[0], global = host.extension.state.scopes[2];
  const catalog: PackageItem = {
    id: 'catalog::authoring', name: 'authoring', marketplace: 'catalog', installed: false,
    version: '1.2.0', sourceIdentity: 'authoring-source', description: 'Author coding agents',
    metadata: { installExpression: 'authoring@catalog' }
  };
  const direct: PackageItem = {
    id: 'installed::team/catalog/plugins/authoring', name: 'authoring', marketplace: '', installed: true,
    version: '1.1.0', sourceIdentity: catalog.sourceIdentity, scope: workspace, updateStatus: 'outdated',
    metadata: { cliIdentity: 'team/catalog/plugins/authoring', installExpression: 'team/catalog/plugins/authoring' }
  };
  const user = { ...direct, id: 'installed::authoring-alias', scope: global };
  host.extension.state.catalog = [catalog];
  host.extension.state.installed = withCatalogInfo([user, direct], [catalog]);
  assert.equal(host.extension.state.installed[1].description, catalog.description);
  assert.equal(host.extension.state.installed[1].catalogMarketplace, catalog.marketplace);
  assert.equal(host.extension.state.installed[1].marketplace, '');
  let created = 0, revealed = 0;
  const dispose: (() => void)[] = [], loaded: Panel[] = [];
  let nativePanel: { title: string; iconPath?: unknown } | undefined;
  Reflect.set(host.vscode.Uri, 'joinPath', (_base: unknown, ...parts: string[]) => parts.join('/'));
  Reflect.set(host.vscode.window, 'createWebviewPanel', (type: string, title: string) => {
    assert.equal(type, 'apm.details'); created++;
    nativePanel = { title };
    return Object.assign(nativePanel, { webview: {}, reveal: () => { revealed++; }, onDidDispose: (listener: () => void) => { dispose.push(listener); } });
  });
  Reflect.set(host.extension, 'attach', (_webview: unknown, mode: 'details', panel: unknown) => ({ mode, panel, extra: {} }));
  Reflect.set(host.extension, 'loadDetails', async (panel: Panel) => { loaded.push(panel); });
  const browser: Panel = { mode: 'browser', extra: {} };
  await host.extension.handle({ type: 'details', id: catalog.id }, browser);
  const workspacePanel = loaded[0];
  assert.equal(workspacePanel.item, host.extension.state.installed[1]);
  await host.extension.handle({ type: 'details', id: direct.id, scopeKey: `workspace:${workspace.path}` }, browser);
  assert.equal(loaded[1], workspacePanel);
  assert.equal(created, 1);
  assert.equal(revealed, 2);
  assert.equal(host.extension.panels.size, 1);
  assert.equal(nativePanel?.title, 'APM: authoring');
  assert.equal(nativePanel?.iconPath, 'media/apm.svg');

  await host.extension.handle({ type: 'details', id: user.id, scopeKey: `global:${global.path}` }, browser);
  const globalPanel = loaded[2];
  await host.extension.handle({ type: 'details', id: catalog.id, scopeKey: `global:${global.path}` }, browser);
  assert.equal(loaded[3], globalPanel);
  assert.equal(globalPanel.item, host.extension.state.installed[0]);
  assert.equal(globalPanel, workspacePanel);
  assert.equal(globalPanel.scope?.path, global.path);
  assert.equal(created, 1);

  host.extension.state.installed = [];
  await host.extension.handle({ type: 'details', id: catalog.id }, browser);
  assert.equal(loaded[4], workspacePanel, 'An uninstalled package keeps its existing details page');
  assert.equal(workspacePanel.item?.installed, false);
  host.extension.state.installed = [direct];
  await host.extension.handle({ type: 'details', id: direct.id, scopeKey: `workspace:${workspace.path}` }, browser);
  assert.equal(loaded[5], workspacePanel);
  assert.equal(created, 1);
  assert.equal(workspacePanel.scope?.path, workspace.path);
  await host.extension.packageAction('uninstall', workspacePanel);
  assert.deepEqual(Array.from(host.argv[0]), ['uninstall', 'team/catalog/plugins/authoring']);
  assert.equal(host.executionScopes[0]?.path, workspace.path);
  const other: PackageItem = { id: 'other', name: 'other', marketplace: 'catalog', version: '1', installed: false };
  host.extension.state.catalog.push(other);
  const pending = new AbortController();
  workspacePanel.detailsController = pending;
  workspacePanel.extra = { readmeHtml: 'old', actionResult: { action: 'uninstall', status: 'success', summary: 'old', title: 'old', command: 'uninstall' } };
  await host.extension.handle({ type: 'details', id: other.id }, browser);
  assert.equal(created, 1);
  assert.equal(nativePanel?.title, 'APM: other');
  assert.equal(pending.signal.aborted, true);
  assert.equal(workspacePanel.extra.readmeHtml, undefined);
  assert.equal(workspacePanel.extra.actionResult, undefined);
  workspacePanel.controller = new AbortController();
  await assert.rejects(host.extension.handle({ type: 'details', id: direct.id }, browser), /Another action is already running/);
  assert.equal(nativePanel?.title, 'APM: other');
  workspacePanel.controller = undefined;
  dispose.forEach(close => close());
  assert.equal(host.extension.panels.size, 0);
  await host.extension.handle({ type: 'details', id: other.id }, browser);
  assert.equal(created, 2, 'Closing the tab allows a fresh panel to open');
});

test('switching details discards a late package response', async () => {
  const host = harness();
  const prototype = Object.getPrototypeOf(host.extension);
  const first: PackageItem = { id: 'first', name: 'first', marketplace: 'one', version: '1', installed: false };
  const second: PackageItem = { ...first, id: 'second', name: 'second' };
  host.extension.state.catalog = [first, second];
  Reflect.set(host.vscode.Uri, 'joinPath', () => ({}));
  Reflect.set(host.vscode.window, 'createWebviewPanel', () => ({ webview: {}, reveal() {}, onDidDispose() {} }));
  Reflect.set(host.extension, 'attach', (_webview: unknown, mode: 'details', panel: unknown) => ({ mode, panel, extra: {} }));
  Reflect.set(host.extension, 'loadDetails', prototype.loadDetails);
  let finishFirst: ((details: object) => void) | undefined;
  Reflect.set(host.extension, 'client', () => ({ getDetails: (item: PackageItem) => item.id === first.id
    ? new Promise(resolve => { finishFirst = resolve; }) : Promise.resolve({ description: 'second' }) }));
  const browser: Panel = { mode: 'browser', extra: {} };
  const pending = host.extension.handle({ type: 'details', id: first.id }, browser);
  await host.extension.handle({ type: 'details', id: second.id }, browser);
  finishFirst!({ description: 'first' });
  await pending;
  const panel = host.extension.panels.get('details')!;
  assert.equal(panel.item?.id, second.id);
  assert.equal(panel.extra.details?.description, 'second');
});

test('a stale retry notification cannot run an action on a different package', async () => {
  const host = harness();
  let resolveChoice: ((choice: string) => void) | undefined;
  Reflect.set(host.vscode.window, 'showErrorMessage', () => new Promise(resolve => { resolveChoice = resolve; }));
  let retries = 0;
  const panel: Panel = { mode: 'details', extra: {}, item: { id: 'first', name: 'first', marketplace: '', version: '1', installed: false },
    retry: async () => { retries++; } };
  host.extension.report(new Error('Operation failed'), panel);
  const first = panel.item!;
  Reflect.get(Object.getPrototypeOf(host.extension), 'resetPackagePage').call(host.extension, panel, 'details');
  panel.item = { ...first, id: 'second', name: 'second' };
  resolveChoice!('Retry');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(retries, 0);
  assert.match(host.confirmations[0], /package page has changed/);
});

test('the package browser opens details in place, returns to its list and stays separate from details panels', async () => {
  const host = harness();
  const workspace = host.extension.state.scopes[0];
  const item: PackageItem = { id: 'one::sample', name: 'sample', marketplace: 'one', version: '1.0.0', installed: false };
  host.extension.state.catalog = [item];
  const posted: { state: State }[] = [], loaded: Panel[] = [];
  Reflect.set(host.extension, 'loadDetails', async (panel: Panel) => { loaded.push(panel); panel.extra = { readmeHtml: '<p>README</p>' }; });
  const gallery: Panel & { webview: object } = { mode: 'gallery', gallery: true, panel: {}, extra: {}, webview: { postMessage: async (message: { state: State }) => { posted.push(message); } } };
  Reflect.deleteProperty(host.extension, 'send');
  host.extension.panels.set('gallery:1', gallery);
  await host.extension.handle({ type: 'details', id: item.id }, gallery);
  assert.equal(loaded[0], gallery);
  assert.equal(gallery.mode, 'details');
  assert.equal(gallery.item?.id, item.id);
  assert.equal(gallery.scope?.path, workspace.path);

  let created = 0;
  Reflect.set(host.vscode.Uri, 'joinPath', () => ({}));
  Reflect.set(host.vscode.window, 'createWebviewPanel', () => {
    created++;
    return { webview: {}, reveal() {}, onDidDispose() {} };
  });
  Reflect.set(host.extension, 'attach', (_webview: unknown, mode: 'details', panel: unknown) => ({ mode, panel, extra: {} }));
  await host.extension.handle({ type: 'details', id: item.id }, { mode: 'browser', extra: {} });
  assert.equal(created, 1, 'Sidebar details never reuse the package browser page');
  assert.notEqual(loaded[1], gallery);

  gallery.controller = new AbortController();
  await assert.rejects(host.extension.handle({ type: 'back' }, gallery), /Another action is already running/);
  assert.equal(gallery.mode, 'details');
  gallery.controller = undefined;
  const request = gallery.detailsRequest ?? 0;
  await host.extension.handle({ type: 'back' }, gallery);
  assert.equal(gallery.mode, 'gallery');
  assert.equal(gallery.item, undefined);
  assert.equal(gallery.scope, undefined);
  assert.equal(JSON.stringify(gallery.extra), '{}');
  assert.ok((gallery.detailsRequest ?? 0) > request, 'Late details results are discarded');
  const state = posted.at(-1)!.state;
  assert.equal(state.mode, 'gallery');
  assert.equal(state.gallery, true);
  assert.equal(state.item, undefined);
  assert.equal(state.readmeHtml, undefined);
});

test('the package browser command prefers a modal editor, falls back to an editor tab and reuses an open browser', async () => {
  const host = harness();
  const calls: unknown[][] = [];
  let modal = false, modalFails = false;
  Reflect.set(host.vscode.Uri, 'from', (parts: object) => parts);
  Reflect.set(host.vscode.Uri, 'joinPath', () => ({}));
  Reflect.set(host.vscode.commands, 'executeCommand', async (...args: unknown[]) => {
    calls.push(args);
    if (args[0] === '_workbench.openWith' && modalFails) throw new Error('Modal editors are unavailable');
  });
  const configuration = host.vscode.workspace.getConfiguration;
  Reflect.set(host.vscode.workspace, 'getConfiguration', (section?: string) => section === 'workbench.editor'
    ? { inspect: (key: string) => key === 'useModal' && modal ? { defaultValue: 'some' } : undefined }
    : configuration());
  const uri = { scheme: 'apm-browser', path: '/Agent Package Manager' };

  await host.extension.openPackageBrowser();
  assert.equal(JSON.stringify(calls), JSON.stringify([['vscode.openWith', uri, 'apm.packageBrowser', 1]]), 'Older VS Code opens a normal editor tab');
  calls.length = 0; modal = true;
  await host.extension.openPackageBrowser();
  assert.equal(JSON.stringify(calls), JSON.stringify([['_workbench.openWith', uri, 'apm.packageBrowser', [-4, { pinned: true }]]]));
  calls.length = 0; modalFails = true;
  await host.extension.openPackageBrowser();
  assert.deepEqual(calls.map(call => call[0]), ['_workbench.openWith', 'vscode.openWith']);

  let revealed = 0;
  const dispose: (() => void)[] = [];
  Reflect.set(host.extension, 'attach', (webview: unknown, mode: 'gallery', panel: unknown) => ({ webview, mode, panel, extra: {} }));
  host.extension.resolvePackageBrowser({ webview: {}, reveal: () => { revealed++; }, onDidDispose: (listener: () => void) => { dispose.push(listener); } });
  const [key, context] = [...host.extension.panels].find(([, entry]) => entry.gallery)!;
  assert.match(key, /^gallery:/);
  assert.equal(context.mode, 'gallery');
  calls.length = 0;
  await host.extension.openPackageBrowser();
  assert.equal(revealed, 1);
  assert.deepEqual(calls, []);
  const controller = new AbortController();
  context.detailsController = controller;
  dispose.forEach(close => close());
  assert.equal(controller.signal.aborted, true);
  assert.ok(![...host.extension.panels.values()].some(entry => entry.gallery));
});

test('package details editor actions target only the active details page', async () => {
  const host = harness({ picks: [0] });
  const scope = host.extension.state.scopes[0];
  const installed: PackageItem = {
    id: 'installed::example', name: 'Example', marketplace: 'example-marketplace', installed: true, version: '1.2.3', scope,
    metadata: { lockIdentity: 'marketplace/example' }
  };
  const active = { active: true };
  const hidden = { active: false };
  const activeDetails: Panel = { mode: 'details', gallery: true, panel: active, scope, item: installed, extra: {} };
  const hiddenDetails: Panel = { mode: 'details', panel: hidden, scope, item: { ...installed, id: 'installed::other' }, extra: {} };
  host.extension.panels.set('gallery:1', activeDetails);
  host.extension.panels.set('details', hiddenDetails);
  Reflect.apply(Reflect.get(host.extension, 'updatePackageDetailsContext'), host.extension, []);
  assert.equal(host.contexts.get('apm.packageDetails'), true);
  let refreshed: Panel | undefined;
  Reflect.set(host.extension, 'loadDetails', async (context: Panel) => { refreshed = context; });

  await host.extension.refreshPackageDetails();
  assert.equal(refreshed, activeDetails);
  await host.extension.copyPackageReference();
  assert.deepEqual(host.clipboard, ['marketplace/example']);
  await host.extension.copyPackageInstallLink();
  assert.deepEqual(host.choices.at(-1), {
    title: 'Copy package install link',
    labels: ['Editor URI', 'Markdown link for GitHub', 'Markdown badge for GitHub'],
    details: [undefined, undefined, undefined]
  });
  assert.equal(host.clipboard[1], 'vscode://antao-almada.apm-package-manager/install?package=marketplace%2Fexample');

  Reflect.set(active, 'active', false);
  Reflect.apply(Reflect.get(host.extension, 'updatePackageDetailsContext'), host.extension, []);
  assert.equal(host.contexts.get('apm.packageDetails'), false);
  await assert.rejects(host.extension.refreshPackageDetails(), /Open a package details page first/);
});

test('result editor actions use page-specific redacted metadata and safe replay', async () => {
  const host = harness();
  host.extension.showResultOutput();
  assert.deepEqual(host.outputFocus, [true], 'The result page keeps focus while its output panel opens');
  const uri = host.vscode.Uri.from({ scheme: 'apm-result', path: '/audit.md' });
  const key = uri.toString();
  const otherUri = host.vscode.Uri.from({ scheme: 'apm-result', path: '/report.md' });
  const otherKey = otherUri.toString();
  let replayed = 0;
  Reflect.get(host.extension, 'results').set(key, '# Audit\n\nRedacted result');
  Reflect.get(host.extension, 'resultPageActions').set(key, {
    command: 'apm audit --json',
    replay: async () => { replayed++; }
  });
  Reflect.get(host.extension, 'results').set(otherKey, '# Report\n\nOther result');
  Reflect.get(host.extension, 'resultPageActions').set(otherKey, { command: 'apm list' });
  host.tabGroups.activeTabGroup.activeTab = { input: new host.vscode.TabInputCustom(uri, 'apm.result') };

  await host.extension.copyResult();
  await host.extension.copyResultCommand();
  await host.extension.rerunResult();
  assert.deepEqual(host.clipboard, ['# Audit\n\nRedacted result', 'apm audit --json']);
  assert.equal(replayed, 1);

  host.tabGroups.activeTabGroup.activeTab = { input: new host.vscode.TabInputCustom(otherUri, 'apm.result') };
  await host.extension.copyResult();
  await host.extension.copyResultCommand();
  assert.deepEqual(host.clipboard.slice(-2), ['# Report\n\nOther result', 'apm list'],
    'Switching result tabs changes the command target');
  Reflect.apply(Reflect.get(host.extension, 'resultViewStateChanged'), host.extension, [key, false, uri]);
  Reflect.apply(Reflect.get(host.extension, 'updateResultPageContext'), host.extension, [otherUri]);
  Reflect.apply(Reflect.get(host.extension, 'resultViewStateChanged'), host.extension, [key, false, uri]);
  assert.equal(Reflect.get(host.extension, 'activeResultKey'), otherKey,
    'An inactive panel cannot clear another result panel context');

  host.tabGroups.activeTabGroup.activeTab = { input: { kind: 'source' } };
  await assert.rejects(host.extension.copyResult(), /Open an APM result page first/);

  host.tabGroups.activeTabGroup.activeTab = { input: new host.vscode.TabInputCustom(uri, 'apm.result') };
  Reflect.get(host.extension, 'resultPageActions').delete(key);
  await assert.rejects(host.extension.rerunResult(), /cannot be safely rerun/);
});

test('update previews and their application use canonical keys in the selected installation scope', async () => {
  for (const kind of ['workspace', 'global']) {
    const host = harness();
    const scope = host.extension.state.scopes.find(scope => scope.kind === kind)!;
    const canonical = 'example-org/private-repo/plugins/dotnet';
    const item: PackageItem = {
      id: 'catalog::dotnet', name: 'dotnet', marketplace: 'catalog', version: '1', installed: true, scope,
      updateStatus: 'outdated', latestVersion: 'abcdef12', metadata: {
        cliIdentity: 'Example-Org/Private-Repo/plugins/dotnet', lockIdentity: canonical, update: { source: 'git branch' }
      }
    };
    host.extension.state.installed = [item];
    host.panel.mode = 'details'; host.panel.item = item; host.panel.scope = scope;
    Reflect.set(host.extension, 'refresh', async () => {
      const current = { ...item, updateStatus: 'current' as const };
      host.extension.state.installed = [current];
      host.panel.item = current;
    });
    const global = kind === 'global' ? ['--global'] : [];
    await host.extension.packageAction('previewUpdate', host.panel);
    await host.extension.packageAction('applyPreview', host.panel);
    await host.extension.packageAction('update', host.panel);
    assert.deepEqual(host.argv.map(args => Array.from(args)), [
      ['update', '--dry-run', ...global, canonical],
      ['update', '--yes', ...global, canonical],
      ['update', '--yes', ...global, canonical]
    ]);
    assert.ok(host.executionScopes.every(target => target?.path === scope.path));
    assert.equal(host.confirmations.length, 2, 'Applying and updating retain explicit mutation approval');
    assert.equal(host.prompts.length, 0, 'Updates do not select a different installation destination');
  }
});

test('Update All runs once per outdated scope with one explicit confirmation', async () => {
  const host = harness();
  const workspace = host.extension.state.scopes.find(scope => scope.kind === 'workspace' && scope.path === '/project')!;
  const global = host.extension.state.scopes.find(scope => scope.kind === 'global')!;
  const item: PackageItem = { id: 'installed::sample', name: 'sample', marketplace: '', version: '1', installed: true,
    updateStatus: 'outdated', latestVersion: '2', metadata: { lockIdentity: 'org/sample' } };
  host.extension.state.installed = [{ ...item, scope: workspace }, { ...item, id: 'global::sample', scope: global }];
  host.panel.mode = 'browser';
  refreshUpdatedScope(host);
  assert.deepEqual(parseMessage({ type: 'updateAll' }), { type: 'updateAll' });

  await host.extension.handle({ type: 'updateAll' }, host.panel);

  assert.deepEqual(host.argv.map(args => Array.from(args)), [['update', '--yes'], ['update', '--yes', '--global']]);
  assert.deepEqual(host.executionScopes.map(scope => scope?.path), [workspace.path, global.path]);
  assert.equal(host.confirmations.length, 1);
  assert.match(host.confirmations[0], /project, User/);
  assert.equal(host.panel.extra.actionResult?.title, 'Update All');
  assert.equal(host.panel.extra.actionResult?.status, 'success');
  assert.match(host.panel.extra.actionResult?.summary ?? '', /completed in 2 scopes/);
});

test('Update All respects the scope filter and cancellation prevents mutations', async () => {
  const host = harness();
  const workspace = host.extension.state.scopes.find(scope => scope.kind === 'workspace' && scope.path === '/project')!;
  const global = host.extension.state.scopes.find(scope => scope.kind === 'global')!;
  const item: PackageItem = { id: 'installed::sample', name: 'sample', marketplace: '', version: '1', installed: true,
    scope: workspace, updateStatus: 'outdated', latestVersion: '2' };
  host.extension.state.installed = [item, { ...item, id: 'global::sample', scope: global }];
  Reflect.set(host.extension, 'search', '@scope:user');
  host.panel.mode = 'browser';
  refreshUpdatedScope(host);

  await host.extension.handle({ type: 'updateAll' }, host.panel);

  assert.deepEqual(host.argv.map(args => Array.from(args)), [['update', '--yes', '--global']]);
  assert.equal(host.executionScopes[0]?.kind, 'global');

  const only = harness();
  only.extension.state.installed = [{ ...item, scope: only.extension.state.scopes.find(scope => scope.kind === 'workspace' && scope.path === '/project')! },
    { ...item, id: 'global::sample', scope: only.extension.state.scopes.find(scope => scope.kind === 'global')! }];
  Reflect.set(only.extension, 'search', '@scope:user');
  only.panel.mode = 'gallery';
  refreshUpdatedScope(only);
  await only.extension.handle({ type: 'updateAll', scopeKey: 'workspace:/project' }, only.panel);
  assert.deepEqual(only.argv.map(args => Array.from(args)), [['update', '--yes']], 'A group scope overrides the scope filter');

  const cancelled = harness({ cancelConfirmation: true });
  cancelled.extension.state.installed = [{ ...item, scope: cancelled.extension.state.scopes[0] }];
  cancelled.panel.mode = 'browser';
  await cancelled.extension.handle({ type: 'updateAll' }, cancelled.panel);
  assert.equal(cancelled.argv.length, 0);
  assert.equal(cancelled.panel.extra.actionResult, undefined);
  assert.equal(cancelled.panel.controller, undefined);
});

test('Update All reports partial failures without skipping other outdated scopes', async () => {
  const host = harness({ output: args => args.includes('--global')
    ? { stdout: '', stderr: 'Registry unavailable.', exitCode: 1 }
    : { stdout: '', stderr: '', exitCode: 0 } });
  const workspace = host.extension.state.scopes.find(scope => scope.kind === 'workspace' && scope.path === '/project')!;
  const global = host.extension.state.scopes.find(scope => scope.kind === 'global')!;
  const item: PackageItem = { id: 'installed::sample', name: 'sample', marketplace: '', version: '1', installed: true,
    updateStatus: 'outdated', latestVersion: '2' };
  host.extension.state.installed = [{ ...item, scope: workspace }, { ...item, id: 'global::sample', scope: global }];
  host.panel.mode = 'browser';
  refreshUpdatedScope(host);

  await host.extension.handle({ type: 'updateAll' }, host.panel);

  assert.equal(host.argv.length, 2);
  assert.equal(host.panel.extra.actionResult?.status, 'failed');
  assert.match(host.panel.extra.actionResult?.summary ?? '', /Failed: User/);
  assert.match(host.errors[0] ?? '', /Updated 1 of 2 scopes/);
});

test('Update All fails when a successful CLI exit leaves affected packages outdated or unverified', async () => {
  for (const outcome of ['outdated', 'stale', 'missing', 'error', 'no-check'] as const) {
    const host = harness();
    const scope = host.extension.state.scopes[0];
    const item: PackageItem = { id: 'installed::sample', name: 'sample', marketplace: '', version: '1', installed: true,
      scope, updateStatus: 'outdated', latestVersion: '2' };
    host.extension.state.installed = [item];
    host.panel.mode = 'browser';
    Reflect.set(host.extension, 'loadDetails', () => assert.fail('A browser update has no package details to reload'));
    Reflect.set(host.extension, 'refresh', async () => {
      if (outcome === 'no-check') return;
      const snapshots: Map<string, unknown> = Reflect.get(host.extension, 'updateSnapshots');
      const items = outcome === 'missing' ? [] : [{
        ...item, updateStatus: outcome === 'outdated' ? 'outdated' : 'current', updateStale: outcome === 'stale'
      }];
      snapshots.set(`workspace:${scope.path}`, { at: Date.now(), items, ...(outcome === 'error' ? { error: 'Update check failed' } : {}) });
    });

    await host.extension.handle({ type: 'updateAll' }, host.panel);
    assert.equal(host.panel.extra.actionResult?.status, 'failed', outcome);
    assert.match(host.panel.extra.actionResult?.output ?? '', /sample:/, outcome);
    assert.match(host.panel.extra.actionResult?.output ?? '', outcome === 'outdated' ? /still has an update/ : /could not be verified/, outcome);
  }
});

test('cancelling Update All during execution does not report success', async () => {
  const host = harness();
  const scope = host.extension.state.scopes[0];
  host.extension.state.installed = [{ id: 'installed::sample', name: 'sample', marketplace: '', version: '1',
    installed: true, scope, updateStatus: 'outdated' }];
  host.panel.mode = 'browser';
  const started = deferred<void>(), release = deferred<void>();
  const originalClient = Reflect.get(host.extension, 'client') as (scope?: Scope) => {
    execute(args: string[], options?: object): Promise<{ stdout: string; stderr: string; exitCode: number }>;
  };
  Reflect.set(host.extension, 'client', (target: Scope) => {
    const client = originalClient(target);
    return { ...client, execute: async (args: string[], options?: object) => {
      const result = await client.execute(args, options);
      started.resolve();
      await release.promise;
      return result;
    } };
  });
  refreshUpdatedScope(host);
  const operation = host.extension.handle({ type: 'updateAll' }, host.panel);
  await started.promise;
  host.panel.controller?.abort();
  release.resolve();
  await operation;
  assert.equal(host.panel.extra.actionResult?.status, 'cancelled');
  assert.equal(host.panel.controller, undefined);
});

test('updating a global duplicate verifies only that installation and invalidates only its update cache', async () => {
  const host = harness();
  const global = host.extension.state.scopes.find(scope => scope.kind === 'global')!;
  const workspace = host.extension.state.scopes.find(scope => scope.path === '/project')!;
  const item: PackageItem = { id: 'one::sample', name: 'sample', marketplace: 'one', version: '1', installed: true,
    updateStatus: 'outdated', latestVersion: '2', metadata: { cliIdentity: 'org/sample' } };
  const user = { ...item, scope: global }, project = { ...item, scope: workspace };
  host.panel.mode = 'details'; host.panel.item = user; host.panel.scope = global;
  host.extension.state.installed = [project, user];
  const snapshots = new Map([['global:/home/test/.apm', {}], ['workspace:/project', {}]]);
  Reflect.set(host.extension, 'updateSnapshots', snapshots);
  Reflect.set(host.extension, 'refresh', async () => {
    const updated = { ...user, version: '2', updateStatus: 'current' as const };
    host.extension.state.installed = [project, updated];
    host.panel.item = updated;
  });
  await host.extension.packageAction('update', host.panel);
  assert.deepEqual(Array.from(host.argv[0]), ['update', '--yes', '--global', 'org/sample']);
  assert.equal(host.executionScopes[0]?.kind, 'global');
  assert.equal(host.panel.extra.actionResult?.status, 'success');
  assert.match(host.panel.extra.actionResult?.summary ?? '', /Update verified/);
  assert.equal(project.updateStatus, 'outdated');
  assert.equal(snapshots.has('global:/home/test/.apm'), false);
  assert.equal(snapshots.has('workspace:/project'), true);
  assert.equal(host.prompts.length, 0, 'Updates never ask for another destination');
});

test('file-conflict update failures offer a confirmed force retry', async () => {
  const host = harness({
    errorChoice: 'Force Update',
    output: args => args.includes('--force')
      ? { stdout: '', stderr: '', exitCode: 0 }
      : { stdout: 'Error updating dependencies: Locally-authored files have changed; use --force to overwrite them.',
        stderr: '', exitCode: 1 }
  });
  const scope = host.extension.state.scopes.find(scope => scope.kind === 'workspace')!;
  const item: PackageItem = { id: 'installed::sample', name: 'sample', marketplace: '', version: '1', installed: true,
    scope, updateStatus: 'outdated', latestVersion: '2', metadata: { lockIdentity: 'org/sample' } };
  host.extension.state.installed = [item];
  host.panel.mode = 'details'; host.panel.item = item; host.panel.scope = scope;

  await host.extension.packageAction('update', host.panel);
  assert.match(host.errors[0] ?? '', /APM exited with code 1/, 'The diagnostic is in command output, not the notification message');
  assert.ok(host.errorActions[0]?.includes('Force Update'));
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(host.argv.length, 2, 'Choosing Force Update retries the update once');
  assert.ok(host.argv[1]?.includes('--force'));
  assert.equal(host.argv[1]?.at(-1), 'org/sample', 'The retry keeps the canonical package identity');
  assert.deepEqual(host.executionScopes.map(target => target?.path), [scope.path, scope.path]);
  assert.ok(host.confirmations[1]?.includes('WARNING: --force can overwrite locally-authored files'));
  assert.ok(!host.errorActions[1]?.includes('Force Update'), 'A force retry does not offer another force retry');
});

test('unrelated update failures do not offer force update', async () => {
  const host = harness({ output: () => ({ stdout: '', stderr: 'Registry unavailable.', exitCode: 1 }) });
  const scope = host.extension.state.scopes.find(scope => scope.kind === 'workspace')!;
  const item: PackageItem = { id: 'installed::sample', name: 'sample', marketplace: '', version: '1', installed: true,
    scope, updateStatus: 'outdated', latestVersion: '2', metadata: { lockIdentity: 'org/sample' } };
  host.extension.state.installed = [item];
  host.panel.mode = 'details'; host.panel.item = item; host.panel.scope = scope;

  await host.extension.packageAction('update', host.panel);

  assert.equal(host.argv.length, 1);
  assert.ok(!host.errorActions[0]?.includes('Force Update'));
});

test('invalid local materialization evidence does not offer an ineffective force retry', async () => {
  const host = harness({
    output: () => ({ stdout: 'Invalid local materialization evidence: installation binding does not match. Existing files without trustworthy evidence will not be overwritten.',
      stderr: '', exitCode: 1 })
  });
  const scope = host.extension.state.scopes.find(scope => scope.kind === 'workspace')!;
  const item: PackageItem = { id: 'installed::sample', name: 'sample', marketplace: '', version: '1', installed: true,
    scope, updateStatus: 'outdated', latestVersion: '2', metadata: { lockIdentity: 'org/sample' } };
  host.extension.state.installed = [item];
  host.panel.mode = 'details'; host.panel.item = item; host.panel.scope = scope;

  await host.extension.packageAction('update', host.panel);

  assert.match(host.errors[0] ?? '', /APM exited with code 1/);
  assert.ok(!host.errorActions[0]?.includes('Force Update'));
});
