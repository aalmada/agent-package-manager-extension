import * as vscode from 'vscode';
import { homedir, platform } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { parseDocument } from 'yaml';
import { ApmClient, ApmError, resolveApmHome } from './apm/client';
import { record, type VariablePrompt } from './apm/adapters';
import { descriptors, buildCommandArguments, requiresTerminal } from './apm/commands';
import type { ExecutionResult, Marketplace, PackageItem, Probe, Scope, SkillCopy } from './apm/types';
import type { DependencyTreeView, McpCheckResult, McpConfig, McpDetailView, McpScope, McpSearchAction, McpSearchView, McpServerGroup, McpServerRow, Message, Mode, PackageSection, State } from './protocol';
import { inScope, isSameScope, parseMessage, scopeKey, scopeLabel, validMcpSearchQuery } from './protocol';
import { SettingsSync } from './config/sync';
import { describeMarketplaces } from './config/marketplaceRows';
import { marketplaceRepository } from './apm/remoteMetadata';
import { catalogDiagnosis, catalogReport } from './apm/catalogDiagnostics';
import { MarketplaceManager, MarketplaceRegistrationError, type MarketplaceRegistrationRecovery } from './marketplaceManager';
import { McpManager } from './mcpManager';
import { assertWorkspaceOpen } from './workspaceScope';
import { declaredMcpRegistryReference, describeMcpServers, mcpServerConfiguration } from './config/mcpServers';
import { checkMcpServer, testMcpServer } from './mcpPreflight';
import { fetchMcpServer, searchMcpServers, type McpSearchPage, mcpRegistryCommandEnvironment, needsMcpRegistryConfig, readConfiguredMcpRegistry, resolveMcpRegistry, type McpRegistry, type McpServerDetail } from './apm/mcpRegistry';
import { webviewHtml } from './views/html';
import { resultHtml } from './views/result';
import { filterTokens, normalizeScopeTokens, withStatus, withToken, type Ordering } from './webview/filter';
import { renderMarkdown } from './views/markdown';
import { containsUrlCredentials, redact, redactApmCommand, safePayload } from './apm/redact';
import { detectInstallation, selfUpdateCommand, type InstallMethod } from './apm/installation';
import { formatWorkspaceAudit, packageIdentity, packageUpdateCommand, parseAudit, parseTargets, parseVersions, tail, verifyPackageUpdate, versionSource, withRef, type ActionResult, type PackageAction } from './apm/actions';
import { applyCatalogVersions, applyUpdateRows, findInstalledPackage, getUpdateBadge, reconcileDetailContexts, retainUpdateResults, withCatalogInfo, withInstallations } from './apm/packageState';
import { resolvedTargets, workflowCommands, recoveryActions, type Workflow, type CommandRequest, type ResolvedTarget } from './apm/workflows';
import { AuditDiagnostics, contentNavigation, openNavigation, registerResultProvider, type NavigationTarget, type AuditTicket } from './navigation';
import { registerManifestAssistance } from './manifestAssistance';
import { registerApmTaskProvider, trackTaskCompletion } from './taskProvider';
import type { ContentGroup } from './apm/contents';
import { hasProjectManifest, mergeProjectMarketplaces, projectManifestPath, readOptional, readProjectManifest, readProjectMarketplaces, resolveContained } from './apm/manifest';
import { RepositoryAccessError, repositorySsoAuthorization, RepositoryAuthentication, signInToGithub, type AccessPass } from './authentication';
import { cliEnvironment } from './auth/cli';
import { repositoryFromPackageSource, repositoryKey, type Repository } from './auth/repositories';
import { parseDependencyTree } from './apm/dependencyTree';
import { commandOutcome, formatCommandResult, presentCommandOutput, type CommandOutcome, type CommandResultStatus } from './apm/presentation';
import { duplicateSkillGroups, type SkillCopyGroup } from './apm/skillCopies';
import { packageSourceFromUri, packageSourceValidationError } from './packageInstallUri';
import { packageInstallLink, type PackageInstallLinkFormat } from './packageInstallLinks';

/** Package browser pages a command can open directly. */
type GallerySection = 'marketplaces' | 'mcp';
/** `output` and `exitCode` stay on the host for "Open as text"; `signature` detects later package changes. */
interface StoredDependencyTree extends DependencyTreeView {
  output?: string;
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  command?: string;
  status?: CommandResultStatus;
  signature?: string;
}
type CatalogResult = Awaited<ReturnType<ApmClient['getCatalog']>>;
function marketplaceCatalogKey(marketplace: Marketplace): string {
  return JSON.stringify([marketplace.name, marketplace.source, marketplace.ref, marketplace.path, marketplace.projectDeclared === true]);
}
function catalogsFor(items: readonly PackageItem[], marketplaces: readonly Marketplace[]): PackageItem[] {
  const keys = new Set(marketplaces.map(marketplaceCatalogKey));
  return items.filter(item => typeof item.metadata?.catalogSource === 'string' ? keys.has(item.metadata.catalogSource) :
    marketplaces.some(marketplace => !marketplace.projectDeclared && marketplace.name.toLowerCase() === item.marketplace.toLowerCase()));
}
function enrichInstalled(items: readonly PackageItem[], scope: Scope, catalog: readonly PackageItem[], marketplaces: readonly Marketplace[]): PackageItem[] {
  const relevant = catalogsFor(catalog, marketplaces);
  const contextual = items.map(item => {
    const marketplace = item.marketplace && marketplaces.find(entry => entry.name.toLowerCase() === item.marketplace.toLowerCase());
    const metadata = { ...item.metadata };
    if (item.marketplace) metadata.catalogContext = marketplace ? marketplaceCatalogKey(marketplace) : null;
    else delete metadata.catalogContext;
    if (scope.kind === 'workspace' && marketplace && marketplace.projectDeclared) metadata.projectMarketplace = marketplace;
    else delete metadata.projectMarketplace;
    return { ...item, scope, ...(item.metadata || item.marketplace ? { metadata } : {}) };
  });
  return applyCatalogVersions(withCatalogInfo(contextual, relevant, marketplaces), relevant);
}
interface MarketplaceRecovery {
  marketplace: Marketplace;
  scope: 'user' | 'project';
  projectPath?: string;
}
/** An MCP page the discovery command opens once the package browser is ready: details by `name`, or search results by `query`. */
type PendingMcpPage = { scope: McpScope; projectKey?: string } & ({ name: string } | { query: string });
interface PanelContext {
  webview?: vscode.Webview;
  mode: Mode | 'native';
  /** The large package browser: it shows package details in place instead of opening separate panels. */
  gallery?: boolean;
  panel?: vscode.WebviewPanel;
  scope?: Scope;
  marketplaces?: Marketplace[];
  item?: PackageItem;
  controller?: AbortController;
  detailsController?: AbortController;
  detailsRequest?: number;
  commandResult?: CommandOutcome & { executionScope: Scope };
  pageGeneration?: number;
  refreshError?: string;
  extra: Partial<State>;
  navigation?: Map<string, NavigationTarget>;
  retry?: () => Promise<void>;
  forceUpdate?: () => Promise<void>;
  authenticationRepository?: Repository;
  marketplaceRegistration?: MarketplaceRegistrationRecovery;
  authorizationUrl?: string;
  preview?: { id: string; args: Record<string, string>; options: Record<string, unknown>; title: string; action: PackageAction };
  pendingMcp?: PendingMcpPage;
  /** Registry search continuation; kept host-side so the webview cannot choose cursors. */
  mcpSearchCursor?: string;
  mcpSearchController?: AbortController;
  mcpSearchRequest?: number;
  /** Package browser window only; survives moving between its list and details pages. */
  dependencyTrees?: Map<string, StoredDependencyTree>;
}
interface ResultPageActions {
  command?: string;
  replay?: () => Promise<unknown>;
}

const remoteRefreshInterval = 5 * 60_000;
const maxMcpSearchResults = 500;
const packageBrowserViewType = 'apm.packageBrowser';
const resultViewType = 'apm.result';
const packageBrowserUri = () => vscode.Uri.from({ scheme: 'apm-browser', path: '/Agent Package Manager' });
function inspectionOutput(result: ExecutionResult): string {
  return [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n');
}
function commandFailure(result: CommandOutcome, fallback: string): Error {
  return new Error(result.status === 'cancelled'
    ? result.error ?? 'APM operation was cancelled. Partial changes may remain.'
    : fallback);
}
interface AuditOptions {
  options: Record<string, unknown>;
  reducedCoverage: string[];
}
function commandUri(target: unknown): vscode.Uri | undefined {
  if (target instanceof vscode.Uri) return target;
  const candidate = Array.isArray(target) ? target[0] : target;
  if (!record(candidate) || candidate.scheme !== 'file') return undefined;
  if (typeof candidate.fsPath === 'string') return vscode.Uri.file(candidate.fsPath);
  if (typeof candidate.path !== 'string') return undefined;
  return vscode.Uri.from({
    scheme: 'file',
    path: candidate.path,
    ...(typeof candidate.authority === 'string' ? { authority: candidate.authority } : {}),
    ...(typeof candidate.query === 'string' ? { query: candidate.query } : {}),
    ...(typeof candidate.fragment === 'string' ? { fragment: candidate.fragment } : {})
  });
}
// VS Code's internal MODAL_GROUP; `vscode.openWith` maps every public ViewColumn to a main editor group.
const modalEditorGroup = -4;
function supportsModalEditors() {
  return vscode.workspace.getConfiguration('workbench.editor').inspect?.('useModal')?.defaultValue !== undefined;
}
function isFileUpdateConflict(message: string): boolean {
  if (/\b(?:invalid local materialization evidence|installation binding does not match|files without trustworthy evidence)\b/i.test(message)) return false;
  return /\b(?:files?|paths?)\b.{0,100}\b(?:changed|modified|conflict|collision|overwrit\w*)\b|\b(?:changed|modified|conflict|collision|overwrit\w*)\b.{0,100}\b(?:files?|paths?)\b|\blocally.authored files?\b/i.test(message);
}

class ApmExtension implements vscode.Disposable {
  private readonly output = vscode.window.createOutputChannel('APM');
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly panels = new Map<string, PanelContext>();
  private galleryId = 0;
  private sidebar?: PanelContext;
  private sidebarView?: vscode.WebviewView;
  private search = '';
  private refreshing?: Promise<void>;
  private refreshAgain = false;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private readonly catalogSnapshots = new Map<string, { at: number; items: PackageItem[]; errors: string[] }>();
  private readonly marketplaceRecovery = new Map<string, MarketplaceRecovery>();
  private readonly updateSnapshots = new Map<string, { at: number; items: PackageItem[]; checkedAt?: string; error?: string }>();
  private readonly probeSnapshots = new Map<string, { at: number; probe: Probe }>();
  private readonly walkthroughContext = new Map<string, boolean>();
  private operation?: AbortController;
  private refreshController?: AbortController;
  private queues = new Map<string, Promise<void>>();
  private readonly commandTasks = new Map<PanelContext, { execution?: vscode.TaskExecution; cancelled: boolean }>();
  private readonly nativeOperations = new Set<PanelContext>();
  private readonly results = new Map<string, string>();
  private readonly resultPageActions = new Map<string, ResultPageActions>();
  private activeResultKey?: string;
  /** Anonymous registry responses keyed by registry, name, and version; explicit refresh bypasses them. */
  private readonly mcpDetailCache = new Map<string, { at: number; server: McpServerDetail }>();
  private readonly mcpRegistryFetch: typeof fetch = (input, init) => fetch(input, init);
  private readonly readMcpManifest = (path: string) => readProjectManifest(path);
  private resultId = 0;
  private refreshNotices = new Set<string>();
  private readonly readmeNotices = new Set<string>();
  private epoch = 0;
  private readonly settingsSync: SettingsSync;
  private readonly marketplaceManager: MarketplaceManager;
  private readonly mcpManager: McpManager;
  private readonly mcpChecks = new Set<AbortController>();
  private readonly mcpCheckOperations = new Set<Promise<McpCheckResult>>();
  private readonly mcpCheckKeys = new Set<string>();
  private disposed = false;
  /** Section the next package browser should show once its webview is ready. */
  private pendingGallerySection?: GallerySection;
  private readonly diagnostics = new AuditDiagnostics();
  private readonly authentication: RepositoryAuthentication;
  private pendingMcp?: PendingMcpPage;
  /** Anonymous registry search pages keyed by registry, query, and cursor; explicit refresh bypasses them. */
  private readonly mcpSearchCache = new Map<string, { at: number; page: McpSearchPage }>();
  private state: State = {
    mode: 'browser', trusted: vscode.workspace.isTrusted, scopes: [], scopeKey: '', busy: false,
    catalog: [], installed: [], marketplaces: [], commands: descriptors, availableCommands: [], errors: []
  };
  constructor(private readonly context: vscode.ExtensionContext) {
    this.authentication = new RepositoryAuthentication(context, async () => {
      const client = this.client(this.globalScope()), project = this.marketplaceProject();
      const declared = project ? await readProjectMarketplaces(project.path, client.home).catch(() => []) : [];
      const registered = await (client.getCommandMarketplaces?.(['marketplace', 'list']) ?? client.getMarketplaces());
      return { marketplaces: [...registered, ...declared] };
    });
    this.subscriptions.push(this.authentication);
    const savedSearch = context.workspaceState.get<string>('browserSearch', '');
    this.search = normalizeScopeTokens(savedSearch);
    if (this.search !== savedSearch) {
      void Promise.resolve(context.workspaceState.update('browserSearch', this.search)).catch(error => this.report(error));
    }
    this.state.hiddenSections = context.workspaceState.get<PackageSection[]>('hiddenSections', []);
    this.rebuildScopes();
    this.settingsSync = new SettingsSync(
      context.globalState, () => this.client(this.globalScope()), text => this.output.append(redact(text)),
      message => this.report(new Error(message)), operation => this.serialize('apm-mutations', operation)
    );
    this.marketplaceManager = new MarketplaceManager({
      home: homedir(), client: () => this.client(this.globalScope()), project: () => this.marketplaceProject(),
      serialize: operation => this.serialize('apm-mutations', operation), log: text => this.output.append(redact(text)),
      execute: (title, args, timeoutMs) => this.executeCapturedCommand(this.globalScope(), title, args, { timeoutMs }),
      showResult: (title, result) => this.showTextResult(title, inspectionOutput(result), { result }),
      changed: () => this.scheduleRefresh(),
      authenticate: async marketplace => { await this.authentication.manageMarketplace(marketplace); await this.refreshAll(); },
      checkAccess: marketplace => this.checkMarketplaceAccess(marketplace),
      accounts: async () => { await this.manageAccounts(); }
    });
    this.mcpManager = new McpManager({
      project: () => this.marketplaceProject(), global: () => this.globalScope(),
      workspaces: () => this.state.scopes.filter(scope => scope.kind === 'workspace'),
      hostLabel: () => this.hostLabel(),
      supports: (scope, flags) => this.client(scope).supports(['install'], flags),
      execute: (scope, title, args, beforeExecute) => this.executeMutation(scope, title, args, false, beforeExecute),
      restore: scope => this.restoreDependencies(false, scope),
      showResult: (title, result) => this.showTextResult(title, inspectionOutput(result), { result }),
      report: (scope, name, registry) => this.showInspectionReport(scope, `MCP server details: ${name}${registry ? ` (${registry})` : ''} — ${scope.label}`, ['mcp', 'show', name], {
        ...(registry ? { environment: mcpRegistryCommandEnvironment(registry) } : {}),
        emptyMessage: 'APM returned an empty MCP registry report. Review APM Output.'
      }),
      browse: () => this.discoverMcpServers(),
      serialize: operation => this.serialize('apm-mutations', operation),
      changed: () => this.scheduleRefresh()
    });
    this.subscriptions.push(this.output, this.diagnostics);
    this.subscriptions.push(registerResultProvider('apm-result', this.results, 'This APM result has expired. Run the action again.'),
      vscode.workspace.onDidCloseTextDocument(document => {
        if (document.uri.scheme !== 'apm-result') return;
        const key = document.uri.toString();
        this.results.delete(key);
        this.resultPageActions.delete(key);
        if (this.activeResultKey === key) this.updateResultPageContext();
      }),
      vscode.window.onDidChangeActiveTextEditor(editor => {
        if (editor?.document.uri.scheme === 'apm-result') this.updateResultPageContext(editor.document.uri);
        else this.updateResultPageContext(this.activeResultUri());
      }),
      vscode.window.tabGroups.onDidChangeTabs(() =>
        this.updateResultPageContext(this.activeResultUri())
      )
    );
    this.subscriptions.push(registerManifestAssistance({
      details: (dependency, uri) => this.findDependency(dependency, uri)
    }));
    this.subscriptions.push(registerApmTaskProvider(message => this.report(new Error(message)), operation => this.serialize('apm-mutations', operation),
      (args, cwd, signal) => this.commandEnvironment(args, cwd, signal)));
    this.subscriptions.push(this.authentication.onDidChange(() => this.authenticationChanged()));
    this.subscriptions.push(vscode.authentication.onDidChangeSessions(event => {
      if (event.provider.id === 'github' || event.provider.id === 'github-enterprise') this.authentication.invalidate();
    }));
    this.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => { this.rebuildScopes(); this.scheduleRefresh(); }));
    this.subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(() => { void this.settingsSync.sync(); this.scheduleRefresh(); }));
    this.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('github-enterprise.uri')) this.authentication.invalidate();
      if (event.affectsConfiguration('apm.executablePath')) { this.epoch++; this.state.version = undefined; this.probeSnapshots.clear(); this.clearRemoteSnapshots(); this.scheduleRefresh(); }
      if (event.affectsConfiguration('apm.allowRemoteImages')) {
        for (const entry of this.panels.values()) {
          if (entry.mode !== 'details' && !entry.gallery) continue;
          if (typeof entry.extra.details?.readme === 'string') this.setReadme(entry, entry.extra.details.readme);
          const mcpDetail = entry.extra.mcpDetail;
          if (mcpDetail?.server?.readme) entry.extra.mcpDetail = { ...mcpDetail, readmeHtml: this.renderReadme(entry, mcpDetail.server.readme) };
          if (entry.webview) entry.webview.html = webviewHtml(entry.webview, this.context.extensionUri, this.allowRemoteImages());
        }
      }
      if (event.affectsConfiguration('apm.config')) void this.settingsSync.sync();
      if (event.affectsConfiguration('apm.config.mcpRegistryUrl')) void this.checkMcpRegistries();
    }));
    for (const pattern of ['**/apm.yml', '**/apm.lock.yaml', '**/apm.lock']) {
      this.watchFiles(pattern, () => this.scheduleRefresh());
    }
    const apmHome = vscode.Uri.file(join(homedir(), '.apm'));
    this.watchFiles(new vscode.RelativePattern(apmHome, '{apm.yml,apm.lock.yaml,apm.lock}'), () => this.scheduleRefresh());
    this.watchFiles(new vscode.RelativePattern(apmHome, 'marketplaces.json'), () => this.scheduleRefresh());
    const syncConfig = () => { void this.settingsSync.sync(); void this.checkMcpRegistries(); };
    this.watchFiles(new vscode.RelativePattern(apmHome, 'config.json'), syncConfig);
    void this.settingsSync.sync();
    this.updateFilterContext();
  }
  private watchFiles(pattern: vscode.GlobPattern, callback: () => void) {
    const watcher = vscode.workspace.createFileSystemWatcher(pattern);
    this.subscriptions.push(watcher, watcher.onDidChange(callback), watcher.onDidCreate(callback), watcher.onDidDelete(callback));
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.operation?.abort();
    this.refreshController?.abort();
    for (const controller of this.mcpChecks) controller.abort();
    for (const task of this.commandTasks.values()) { task.cancelled = true; task.execution?.terminate(); }
    this.commandTasks.clear();
    for (const context of this.nativeOperations) context.controller?.abort();
    this.nativeOperations.clear(); this.results.clear();
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    for (const disposable of this.subscriptions) disposable.dispose();
    for (const entry of this.panels.values()) { entry.controller?.abort(); entry.detailsController?.abort(); entry.panel?.dispose(); }
  }
  async shutdown() {
    this.dispose();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const results = await Promise.race([
        Promise.allSettled(this.mcpCheckOperations),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Timed out waiting for MCP server cleanup.')), 4000);
        })
      ]);
      const failures = results.filter((result): result is PromiseRejectedResult =>
        result.status === 'rejected' && !(result.reason instanceof Error && /^MCP (?:test|check) cancelled\.$/.test(result.reason.message)));
      if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'MCP server cleanup failed.');
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  private rebuildScopes() {
    const previous = this.state.scopeKey || this.context.workspaceState.get<string>('scopeKey');
    this.state.scopes = [
      ...(vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === 'file').map(f => ({ kind: 'workspace' as const, path: f.uri.fsPath, label: f.name })),
      { kind: 'global', path: join(homedir(), '.apm'), label: 'User' }
    ];
    this.state.scopeKey = this.state.scopes.some(s => scopeKey(s) === previous) ? previous! : scopeKey(this.state.scopes[0]);
    this.state.marketplaceConfig = undefined; this.state.mcpConfig = undefined;
  }
  /** Reads MCP declarations and lockfile records locally; it never runs APM. */
  private async describeMcpConfig(): Promise<McpConfig> {
    const group = async (scope: Scope): Promise<McpServerGroup> => {
      let manifest: string | undefined;
      try {
        manifest = await readOptional(join(scope.path, 'apm.yml'));
      } catch (error) {
        return { label: scope.label, manifest: false, servers: [], error: redact(error instanceof Error ? error.message : String(error)) };
      }
      let lockfile: string | undefined, lockfileError: string | undefined;
      try { lockfile = await readOptional(join(scope.path, 'apm.lock.yaml')); }
      catch (error) { lockfileError = error instanceof Error ? error.message : String(error); }
      return describeMcpServers(scope.label, manifest, lockfile, lockfileError);
    };
    const project = this.marketplaceProject();
    return { global: await group(this.globalScope()), ...(project ? { project: await group(project) } : {}) };
  }
  private globalScope(): Scope { return this.state.scopes.find(s => s.kind === 'global')!; }
  /** The selected workspace folder, or the first one while the global scope is selected. */
  private marketplaceProject(): Scope | undefined {
    const scope = this.scope();
    return scope.kind === 'workspace' ? scope : this.state.scopes.find(candidate => candidate.kind === 'workspace');
  }
  private scope(context?: PanelContext): Scope {
    return context?.scope ?? this.state.scopes.find(s => scopeKey(s) === this.state.scopeKey)!;
  }
  /** `pass` must be supplied only for read-only refresh commands. */
  private client(scope = this.scope(), signal?: AbortSignal, pass?: AccessPass, environmentOverride?: Record<string, string>,
    progress?: (output: string) => void): ApmClient {
    const resource = scope.kind === 'workspace' ? vscode.Uri.file(scope.path) : undefined;
    return new ApmClient({
      executable: vscode.workspace.getConfiguration('apm', resource).get<string>('executablePath', 'apm'),
      cwd: scope.kind === 'global' ? homedir() : scope.path,
      signal,
      environment: async (args, cwd, cancellation) => ({
        ...await this.commandEnvironment(args, cwd, cancellation, pass, scope), ...environmentOverride
      }),
      fetcher: (input, init) => this.authentication.fetch(input, { ...init,
        signal: signal && init?.signal ? AbortSignal.any([signal, init.signal]) : signal ?? init?.signal }),
      repositoryHosts: () => this.authentication.hosts(),
      onOutput: text => {
        const safe = redact(text);
        this.output.append(safe);
        progress?.(safe);
      }
    });
  }
  private requireTrust() {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before running APM or reading package sources.');
  }
  private commandEnvironment(args: readonly string[], cwd: string, signal?: AbortSignal, pass?: AccessPass, executionScope?: Scope): Promise<Record<string, string>> {
    this.requireTrust();
    const generation = this.authentication.generation;
    const scope = executionScope ?? this.state.scopes.find(item => item.kind === 'workspace' && item.path === cwd) ?? this.globalScope();
    return cliEnvironment(this.authentication, args, cwd, homedir(), signal, pass, {
      version: async () => (await this.refreshProbe(this.client(scope, signal), scope)).version,
      reportFallback: message => this.output.appendLine(message)
    }).then(environment => {
      this.requireTrust();
      signal?.throwIfAborted();
      if (generation !== this.authentication.generation) throw new Error('Repository authentication changed. Run the operation again.');
      return environment;
    });
  }
  private authenticationChanged() {
    this.epoch++;
    this.clearRemoteSnapshots();
    this.refreshController?.abort();
    for (const entry of this.panels.values()) {
      if (entry.mode !== 'details') continue;
      entry.detailsController?.abort();
      entry.detailsRequest = (entry.detailsRequest ?? 0) + 1;
      entry.extra = { ...entry.extra, details: undefined, readmeHtml: undefined, busy: false };
      this.send(entry);
    }
    this.scheduleRefresh();
  }
  private allowRemoteImages() {
    return vscode.workspace.getConfiguration('apm').get<boolean>('allowRemoteImages', false);
  }
  resolveWebviewView(view: vscode.WebviewView) {
    this.sidebarView = view;
    this.sidebar = this.attach(view.webview, 'browser');
    this.updateBadge();
    this.subscriptions.push(
      view.onDidChangeVisibility(() => { if (view.visible) void this.refresh(); }),
      view.onDidDispose(() => {
        if (this.sidebarView === view) { this.sidebarView = undefined; this.sidebar = undefined; }
      })
    );
  }
  private packageBrowserContext() {
    return [...this.panels.values()].filter(entry => entry.gallery && entry.panel).at(-1);
  }
  async openPackageBrowser(section?: GallerySection) {
    const existing = this.packageBrowserContext();
    if (existing?.panel) {
      existing.panel.reveal();
      if (section) void existing.webview?.postMessage({ type: 'showSection', section });
      return;
    }
    this.pendingGallerySection = section;
    const uri = packageBrowserUri();
    if (supportsModalEditors()) {
      try {
        await vscode.commands.executeCommand('_workbench.openWith', uri, packageBrowserViewType, [modalEditorGroup, { pinned: true }]);
        return;
      } catch (error) { this.output.appendLine(`\nCould not open the package browser as a modal editor: ${redact(String(error))}`); }
    }
    await vscode.commands.executeCommand('vscode.openWith', uri, packageBrowserViewType, vscode.ViewColumn.Active);
  }
  resolvePackageBrowser(panel: vscode.WebviewPanel) {
    const key = `gallery:${++this.galleryId}`;
    const context = this.attach(panel.webview, 'gallery', panel);
    context.gallery = true;
    if (this.pendingMcp) {
      context.pendingMcp = this.pendingMcp;
      this.pendingMcp = undefined;
    }
    this.panels.set(key, context);
    panel.onDidDispose(() => this.forgetPanel(key, context));
  }
  private forgetPanel(key: string, context: PanelContext) {
    this.invalidateDetails(context);
    this.invalidateMcpSearch(context);
    this.panels.delete(key);
    this.updatePackageDetailsContext();
  }
  private invalidateDetails(context: PanelContext) {
    context.pageGeneration = (context.pageGeneration ?? 0) + 1;
    context.detailsRequest = (context.detailsRequest ?? 0) + 1;
    context.detailsController?.abort();
  }
  private attach(webview: vscode.Webview, mode: Mode, panel?: vscode.WebviewPanel): PanelContext {
    const context: PanelContext = { webview, mode, panel, extra: {} };
    webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'dist')] };
    webview.html = webviewHtml(webview, this.context.extensionUri, mode !== 'browser' && this.allowRemoteImages());
    this.subscriptions.push(webview.onDidReceiveMessage((raw: unknown) => {
      void Promise.resolve().then(() => this.handle(parseMessage(raw), context)).catch(error => this.report(error, context));
    }));
    if (panel) {
      const viewState = panel.onDidChangeViewState?.(() => this.updatePackageDetailsContext());
      if (viewState) this.subscriptions.push(viewState);
    }
    return context;
  }
  private updatePackageDetailsContext() {
    const active = [...this.panels.values()].some(entry =>
      entry.gallery && entry.mode === 'details' && entry.panel?.active);
    void vscode.commands.executeCommand('setContext', 'apm.packageDetails', active);
  }
  private activePackageDetailsContext() {
    const active = [...this.panels.values()].find(entry => entry.mode === 'details' && entry.panel?.active);
    if (!active?.item) throw new Error('Open a package details page first.');
    return active;
  }
  async refreshPackageDetails() {
    const context = this.activePackageDetailsContext();
    if (context.controller) throw new Error('Another action is already running on this page. Wait for it or cancel it.');
    await this.loadDetails(context);
  }
  async copyPackageReference() {
    const context = this.activePackageDetailsContext();
    const item = context.item!;
    const installed = item.installed ? item : undefined;
    const identity = packageIdentity(item, installed, !installed);
    if (!identity) throw new Error('The package reference is not available.');
    await vscode.env.clipboard.writeText(identity);
    void vscode.window.showInformationMessage(`Copied ${identity}.`);
  }
  async copyPackageInstallLink() {
    const context = this.activePackageDetailsContext();
    const item = context.item!;
    const reference = packageIdentity(item, undefined, true);
    if (!reference) throw new Error('The package install reference is not available.');
    const formats: { label: string; format: PackageInstallLinkFormat }[] = [
      { label: 'Editor URI', format: 'uri' },
      { label: 'Markdown link for GitHub', format: 'markdown' },
      { label: 'Markdown badge for GitHub', format: 'badge' }
    ];
    const selected = await vscode.window.showQuickPick(formats, {
      title: 'Copy package install link',
      placeHolder: 'Choose a format'
    });
    if (!selected) return;
    const link = packageInstallLink(reference, vscode.env.uriScheme, this.context.extension.id, selected.format);
    await vscode.env.clipboard.writeText(link);
    void vscode.window.showInformationMessage(`Copied ${selected.label.toLowerCase()}.`);
  }
  private send(context: PanelContext) {
    if (!context.webview || context.mode === 'native') return;
    const state: State = {
      ...this.state, ...context.extra, mode: context.mode, trusted: vscode.workspace.isTrusted,
      host: this.hostLabel(),
      browserSearch: this.search,
      ...(context.gallery ? { gallery: true, dependencyTrees: this.dependencyTreeViews(context) } : {}),
      errors: context.refreshError ? [...this.state.errors, context.refreshError] : this.state.errors,
      ...(context.scope ? { scopeKey: scopeKey(context.scope) } : {}), ...(context.item ? { item: context.item } : {})
    };
    void context.webview?.postMessage({ type: 'state', state: safePayload(state) });
  }
  private dependencyTreeViews(context: PanelContext): Record<string, DependencyTreeView> | undefined {
    if (!context.dependencyTrees?.size) return undefined;
    return Object.fromEntries([...context.dependencyTrees].map(([key, { root, loading, error, signature }]) => [key, {
      ...(root ? { root } : {}), ...(loading ? { loading } : {}), ...(error ? { error } : {}),
      ...(signature !== undefined && signature !== this.installedSignature(key) ? { stale: true } : {})
    }]));
  }
  private installedSignature(key: string) {
    return this.state.installed.filter(item => item.scope && scopeKey(item.scope) === key)
      .map(item => `${String(item.metadata?.lockIdentity ?? item.id)}@${item.version}`).sort().join('\n');
  }
  private broadcast() {
    this.updateBadge();
    this.updateWalkthroughContext();
    if (this.sidebar) this.send(this.sidebar);
    for (const panel of this.panels.values()) this.send(panel);
  }
  /** Lets walkthrough steps complete from detected state, not only from button clicks. */
  private updateWalkthroughContext() {
    const keys = { 'apm.cliReady': !!this.state.version, 'apm.projectReady': !!this.state.projectPresent, 'apm.packagesInstalled': this.state.installed.length > 0 };
    for (const [key, value] of Object.entries(keys)) {
      if (this.walkthroughContext.get(key) === value) continue;
      this.walkthroughContext.set(key, value);
      void vscode.commands.executeCommand('setContext', key, value);
    }
  }
  private updateBadge() {
    if (this.sidebarView) this.sidebarView.badge = getUpdateBadge({ ...this.state, trusted: vscode.workspace.isTrusted });
  }
  report(error: unknown, context?: PanelContext) {
    const message = redact(error instanceof Error ? error.message : String(error));
    const sso = repositorySsoAuthorization(error) ??
      (error instanceof MarketplaceRegistrationError && error.authorizationUrl && error.authenticationRepository ? {
        authorizationUrl: error.authorizationUrl, repository: error.authenticationRepository
      } : undefined);
    if (sso) {
      if (context) {
        context.authorizationUrl = sso.authorizationUrl;
        context.authenticationRepository = sso.repository;
      }
    }
    this.output.appendLine(`\nERROR: ${message}`);
    if (context) { context.extra.error = message; this.send(context); } else { this.state.error = message; this.broadcast(); }
    this.notifyError(message, context, sso);
  }
  private notifyError(message: string, context?: PanelContext, sso?: { authorizationUrl: string; repository: Repository }) {
    const trusted = vscode.workspace.isTrusted;
    const labels = trusted
      ? recoveryActions(message).map(action => ({ output: 'Show APM Output', doctor: 'Run Doctor', authentication: 'Authentication Help', policy: 'Explain Policy', targets: 'Show Targets', retry: 'Retry' })[action])
      : ['Show APM Output', 'Manage Workspace Trust'];
    if (trusted && context?.retry && !labels.includes('Retry')) labels.push('Retry');
    const forceUpdate = context?.forceUpdate;
    const failureDetails = context?.extra.actionResult?.output;
    const canForceUpdate = trusted && !!forceUpdate && context?.extra.actionResult?.action === 'update' &&
      context.extra.actionResult.status === 'failed' && isFileUpdateConflict([message, failureDetails].filter(Boolean).join('\n'));
    if (canForceUpdate) labels.unshift('Force Update');
    const item = context?.item;
    const retry = context?.retry;
    const pageGeneration = context?.pageGeneration;
    const source = labels.includes('Authentication Help') && item && !item.marketplace ? packageIdentity(item, item.installed ? item : undefined, true) : undefined;
    const direct = source ? repositoryFromPackageSource(source, this.authentication.hosts()) : undefined;
    const recovery = context?.marketplaceRegistration;
    const repository = context?.authenticationRepository ?? sso?.repository ?? direct ?? recovery?.repository;
    const authorizationUrl = context?.authorizationUrl ?? sso?.authorizationUrl;
    if (authorizationUrl) labels.unshift('Authorize Organization');
    const recoveryRepository = context?.authenticationRepository;
    const recoveryRegistration = context?.marketplaceRegistration;
    if (labels.includes('Authentication Help')) {
      labels.unshift('Manage Repository Accounts');
      if (!repository || repository.provider === 'github') labels.unshift('Sign in to GitHub');
    }
    const scope = context?.scope;
    void vscode.window.showErrorMessage(message, ...labels).then(choice => {
      const workflow = choice === 'Run Doctor' ? 'doctor' : choice === 'Explain Policy' ? 'policy' : undefined;
      if (choice === 'Show APM Output') this.output.show();
      else if (choice === 'Manage Workspace Trust') void vscode.commands.executeCommand('workbench.trust.manage').then(undefined, error => this.report(error, context));
      else if (workflow) void this.workflow(workflow, undefined, scope).catch(error => this.report(error, context));
      else if (choice === 'Show Targets') void this.showTargets(context).catch(error => this.report(error, context));
      else if (choice === 'Authentication Help') void vscode.env.openExternal(vscode.Uri.parse('https://microsoft.github.io/apm/getting-started/authentication/'));
      else if (choice === 'Authorize Organization' && authorizationUrl) {
        void Promise.resolve(vscode.env.openExternal(vscode.Uri.parse(authorizationUrl, true))).then(opened => {
          if (!opened) return;
          return vscode.window.showInformationMessage(
            'Complete the organization authorization in your browser, then retry sign-in.',
            'Retry sign-in'
          );
        }).then(choice => {
          if (choice === 'Retry sign-in') return this.signIn(repository, recovery);
        }).catch(error => this.report(error, context));
      }
      else if (choice === 'Sign in to GitHub') void this.signIn(repository, recovery).then(() => {
        if (context && context.authenticationRepository === recoveryRepository &&
          context.marketplaceRegistration === recoveryRegistration) {
          context.authenticationRepository = undefined; context.marketplaceRegistration = undefined; context.authorizationUrl = undefined;
        }
      }).catch(error => this.report(error, context));
      else if (choice === 'Manage Repository Accounts') void this.manageAccounts(repository, scope, recovery).then(authenticated => {
        if (authenticated && context && context.authenticationRepository === recoveryRepository &&
          context.marketplaceRegistration === recoveryRegistration) {
          context.authenticationRepository = undefined; context.marketplaceRegistration = undefined; context.authorizationUrl = undefined;
        }
      }).catch(error => this.report(error, context));
      else if ((choice === 'Force Update' || choice === 'Retry') && item && context?.pageGeneration !== pageGeneration) {
        void vscode.window.showWarningMessage('The package page has changed. Open the original package and retry.');
      }
      else if (choice === 'Force Update' && canForceUpdate && forceUpdate) void forceUpdate().catch(error => this.report(error, context));
      else if (choice === 'Retry' && retry) void retry().catch(error => this.report(error, context));
    });
  }
  async signIn(repository?: Repository, recovery?: MarketplaceRegistrationRecovery) {
    if (repository) await this.authentication.connect(repository);
    else await signInToGithub();
    if (recovery && repository && repositoryKey(recovery.repository) === repositoryKey(repository)) {
      if (!await this.marketplaceManager.retryPendingUserRegistration(recovery)) {
        throw new Error('GitHub authentication succeeded, but the original marketplace add is no longer pending. Add the marketplace again.');
      }
    }
    this.authentication.invalidate();
    await this.refreshAll();
    void vscode.window.showInformationMessage('Signed in to GitHub for APM.');
  }
  async manageAccounts(repository?: Repository, scope = this.scope(), recovery?: MarketplaceRegistrationRecovery): Promise<Repository | undefined> {
    this.requireTrust();
    const authenticated = await this.authentication.manage(repository, scope.path);
    if (authenticated && recovery && repositoryKey(authenticated) === repositoryKey(recovery.repository)) {
      await this.marketplaceManager.retryPendingUserRegistration(recovery);
    }
    await this.refreshAll();
    return authenticated;
  }
  private async checkMarketplaceAccess(marketplace: Marketplace) {
    try {
      const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Checking repository access for ${marketplace.name}…` },
        () => this.authentication.checkMarketplaceAccess(marketplace));
      void vscode.window.showInformationMessage(`${result} This does not check the marketplace catalog or ref.`);
    } finally {
      const config = this.state.marketplaceConfig;
      const auth = await this.authentication.marketplaceAuthentication(marketplace);
      if (config && config === this.state.marketplaceConfig && auth && auth.status !== 'host') {
        for (const row of [...config.user, ...config.project?.entries ?? []]) {
          if (row.auth && row.auth.status !== 'host' && row.auth.repository === auth.repository && row.auth.provider === auth.provider) row.auth = auth;
        }
        this.broadcast();
      }
    }
  }
  private notifyMarketplaceError(message: string, recovery: MarketplaceRecovery) {
    const { marketplace, scope, projectPath } = recovery;
    const config = this.state.marketplaceConfig;
    const row = (scope === 'project' ? config?.project?.entries : config?.user)?.find(item => item.name === marketplace.name);
    const diagnosis = catalogDiagnosis(message);
    const actions = [
      'Show catalog report',
      ...(diagnosis.authenticationRelevant && row?.auth && row.auth.status !== 'host' ? ['Check access'] : []),
      ...(diagnosis.authenticationRelevant && row?.auth ? [row.auth.status === 'host' ? 'Approve host' : 'Manage authentication'] : []),
      'Review marketplace', 'Show APM Output'
    ];
    void Promise.resolve(vscode.window.showErrorMessage(message, ...actions)).then(async choice => {
      if (!choice) return;
      if (choice === 'Show APM Output') { this.output.show(); return; }
      if (choice === 'Show catalog report') {
        await this.showTextResult(`Marketplace catalog: ${marketplace.name}`, catalogReport(marketplace, scope, projectPath, message));
        return;
      }
      const project = scope === 'project' ? this.state.scopes.find(candidate => candidate.kind === 'workspace' && candidate.path === projectPath) : undefined;
      if (scope === 'project' && !project) throw new Error('The original marketplace project is no longer open. Reopen it and refresh before continuing.');
      if (choice === 'Review marketplace') {
        if (project && this.state.scopeKey !== scopeKey(project)) await this.selectScope(scopeKey(project));
        if (project && (this.state.scopeKey !== scopeKey(project) ||
            !this.state.scopes.some(candidate => isSameScope(candidate, project)))) {
          throw new Error('The selected project changed or closed. Select the original project and retry.');
        }
        await this.openPackageBrowser('marketplaces');
      }
      else if (choice === 'Check access') await this.checkMarketplaceAccess(marketplace);
      else {
        await this.authentication.manageMarketplace(marketplace);
        await this.refreshAll();
      }
    }).catch(error => this.report(error));
  }
  private notifyRefresh() {
    const notices = new Set<string>();
    for (const message of this.state.errors) {
      const key = `${this.state.scopeKey}:error:${message}`;
      notices.add(key);
      if (!this.refreshNotices.has(key)) {
        this.output.appendLine(`\nERROR: ${message}`);
        const recovery = this.marketplaceRecovery.get(message);
        if (recovery) this.notifyMarketplaceError(message, recovery);
        else this.notifyError(message);
      }
    }
    if (this.state.warning) {
      const message = this.state.warning, key = `${this.state.scopeKey}:warning:${message}`;
      notices.add(key);
      if (!this.refreshNotices.has(key)) {
        void vscode.window.showWarningMessage(message, 'Update APM', 'Show APM Output').then(choice => {
          if (choice === 'Update APM') void this.setup().catch(error => this.report(error));
          else if (choice === 'Show APM Output') this.output.show();
        });
      }
    }
    this.refreshNotices = notices;
  }
  private scheduleRefresh() {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      if (this.refreshing) this.refreshAgain = true;
      else if (this.queues.has('apm-mutations') || this.commandTasks.size) this.scheduleRefresh();
      else void this.refresh();
    }, 400);
  }
  private clearRemoteSnapshots() {
    this.catalogSnapshots.clear();
    this.updateSnapshots.clear();
  }
  private async refreshProbe(client: ApmClient, scope: Scope): Promise<Probe> {
    const key = scopeKey(scope), snapshot = this.probeSnapshots.get(key);
    if (snapshot && Date.now() - snapshot.at < remoteRefreshInterval) return snapshot.probe;
    const at = Date.now(), epoch = this.epoch;
    const probe = await client.probe();
    if (epoch === this.epoch) this.probeSnapshots.set(key, { at, probe });
    return probe;
  }
  private async refreshCatalog(clientFor: (marketplace: Marketplace) => ApmClient, marketplaces: Marketplace[],
    onProgress?: (result: CatalogResult, marketplace: Marketplace, issues: string[]) => void, prune = true) {
    const results = new Map<string, CatalogResult>(), keys = new Set<string>();
    const names = new Set<string>(), duplicates = new Set<string>();
    const pending: { marketplace: Marketplace; key: string; snapshotKey: string; client: ApmClient; apmHome?: string }[] = [];
    const epoch = this.epoch;
    const catalogItems = (marketplace: Marketplace, key: string) => this.state.catalog.filter(item => item.marketplace === marketplace.name &&
      (item.metadata?.catalogSource === key || (!marketplace.projectDeclared && item.metadata?.catalogSource === undefined)));
    const markStale = (items: readonly PackageItem[]) => items.map(item => ({ ...item, metadata: { ...item.metadata, stale: true } }));
    for (const marketplace of marketplaces) {
      const name = marketplace.name.toLowerCase();
      if (names.has(name)) duplicates.add(name);
      names.add(name);
      const key = marketplaceCatalogKey(marketplace);
      results.set(key, {
        items: markStale(catalogItems(marketplace, key)),
        errors: []
      });
    }
    const collect = (): CatalogResult => ({
      items: marketplaces.flatMap(marketplace => results.get(marketplaceCatalogKey(marketplace))?.items ?? []),
      errors: marketplaces.flatMap(marketplace => (results.get(marketplaceCatalogKey(marketplace))?.errors ?? []).map(redact))
    });
    const publish = (marketplace: Marketplace, result: CatalogResult) => {
      const key = marketplaceCatalogKey(marketplace);
      const previous = results.get(key)?.items ?? catalogItems(marketplace, key);
      const items = result.items.map(item => {
        const metadata: Record<string, unknown> = { ...item.metadata, catalogSource: key };
        if (marketplace.projectDeclared) metadata.projectMarketplace = marketplace;
        else delete metadata.projectMarketplace;
        return { ...item, metadata };
      });
      const errors = result.errors.map(error => duplicates.has(marketplace.name.toLowerCase())
        ? `${marketplace.projectDeclared ? 'Project' : 'User'} marketplace: ${error}` : error);
      results.set(key, {
        items: !result.items.length && result.errors.length ? markStale(previous) : items,
        errors
      });
      onProgress?.(collect(), marketplace, errors);
    };
    const refreshMarketplace = async (marketplace: Marketplace, key: string, snapshotKey: string,
      client: ApmClient, apmHome?: string) => {
      const at = Date.now();
      const result = await client.getCatalog([marketplace], apmHome ? { apmHome } : {});
      if (epoch === this.epoch) this.catalogSnapshots.set(snapshotKey, { at, ...result });
      publish(marketplace, result);
    };
    for (const marketplace of marketplaces) {
      if (epoch !== this.epoch) return collect();
      const key = marketplaceCatalogKey(marketplace);
      const client = clientFor(marketplace);
      const apmHome = client.commandApmHome ? await client.commandApmHome(['marketplace', 'list']) : undefined;
      const snapshotKey = JSON.stringify([apmHome ?? '', key]);
      keys.add(snapshotKey);
      const snapshot = this.catalogSnapshots.get(snapshotKey);
      const local = isAbsolute(marketplace.source) || marketplace.source.startsWith('file://');
      if (snapshot && !local && Date.now() - snapshot.at < remoteRefreshInterval) {
        publish(marketplace, snapshot);
      } else if (local) {
        await refreshMarketplace(marketplace, key, snapshotKey, client, apmHome);
      } else {
        if (onProgress) {
          const cached = await client.getCatalog([marketplace], {
            cachedOnly: true, ...(apmHome ? { apmHome } : {})
          });
          // A cache miss is provisional; the network refresh below supplies the definitive error.
          const items = cached.items.length ? cached.items : catalogItems(marketplace, key);
          publish(marketplace, { items: markStale(items), errors: [] });
        }
        pending.push({ marketplace, key, snapshotKey, client, apmHome });
      }
    }
    for (const { marketplace, key, snapshotKey, client, apmHome } of pending) {
      if (epoch !== this.epoch) return collect();
      await refreshMarketplace(marketplace, key, snapshotKey, client, apmHome);
    }
    if (prune && epoch === this.epoch) for (const key of this.catalogSnapshots.keys()) if (!keys.has(key)) this.catalogSnapshots.delete(key);
    return collect();
  }
  private async refreshUpdates(client: ApmClient, scope: Scope, installed: PackageItem[], previous: PackageItem[]) {
    const key = scopeKey(scope), snapshot = this.updateSnapshots.get(key);
    if (snapshot && Date.now() - snapshot.at < remoteRefreshInterval) {
      return { ...snapshot, items: retainUpdateResults(installed, snapshot.items, false) };
    }
    const at = Date.now(), epoch = this.epoch;
    let result: { at: number; items: PackageItem[]; checkedAt?: string; error?: string };
    try {
      const updates = await client.checkUpdates(scope, installed);
      result = { at, items: applyUpdateRows(installed, updates), checkedAt: new Date().toISOString() };
    } catch (error) {
      result = { at, items: retainUpdateResults(installed, snapshot?.items ?? previous), checkedAt: snapshot?.checkedAt,
        error: redact(String(error)) };
    }
    if (epoch === this.epoch) this.updateSnapshots.set(key, result);
    return result;
  }
  /** Explicit user refresh: bypasses cached CLI probes and remote results. */
  async refreshAll() {
    if (this.refreshing) await this.refreshing;
    await this.settingsSync.retry();
    this.probeSnapshots.clear();
    this.clearRemoteSnapshots();
    const requests = new Map([...this.panels.values()].filter(entry => entry.mode === 'details').map(entry => [entry, entry.detailsRequest]));
    await this.refresh();
    if (this.state.error) return;
    await Promise.all([...requests].filter(([entry, request]) => entry.detailsRequest === request && entry.item && entry.panel)
      .map(([entry]) => this.loadDetails(entry)));
  }
  async refresh(): Promise<void> {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = undefined;
    if (this.refreshing) return this.refreshing;
    this.refreshAgain = false;
    this.refreshing = Promise.resolve(vscode.window.withProgress({ location: { viewId: 'apm.browser' } }, () => this.doRefresh())).catch(error => this.report(error)).finally(() => {
      this.refreshing = undefined;
      if (this.refreshAgain) { this.refreshAgain = false; this.scheduleRefresh(); }
    });
    return this.refreshing;
  }
  private async doRefresh() {
    if (!vscode.workspace.isTrusted) { this.broadcast(); return; }
    const epoch = this.epoch;
    const controller = new AbortController();
    this.refreshController = controller;
    // Each refresh verifies a repository's credential once and reuses it for its later read-only commands.
    const pass = this.authentication.accessPass();
    const scope = this.scope(), client = this.client(scope, controller.signal, pass);
    const workspace = scope.kind === 'workspace' ? scope : this.state.scopes.find(candidate => candidate.kind === 'workspace');
    const globalClient = this.client(this.globalScope(), controller.signal, pass);
    const workspaceClient = workspace ? this.client(workspace, controller.signal, pass) : undefined;
    const scopes = [this.globalScope(), ...(workspace ? [workspace] : [])];
    const previousInstalled = this.state.installed;
    this.state.busy = true; this.state.loading = ['catalog', 'installed', 'updates'];
    this.state.error = undefined; this.state.errors = []; this.state.checkedAt = undefined; this.broadcast();
    this.marketplaceRecovery.clear();
    const current = () => epoch === this.epoch && !controller.signal.aborted;
    const complete = (section: PackageSection) => { this.state.loading = this.state.loading?.filter(value => value !== section); };
    const installed: { scope: Scope; result: PromiseSettledResult<PackageItem[]> }[] = [];
    let registeredMarketplaces: Marketplace[] = [], refreshedCatalog: PackageItem[] = [];
    let workspaceMarketplaces: Marketplace[] = [];
    const marketplacesFor = (target: Scope) => target.kind === 'global' ? registeredMarketplaces : workspaceMarketplaces;
    const catalogFor = (target: Scope) => catalogsFor(refreshedCatalog, marketplacesFor(target));
    const publish = () => {
      this.state.catalog = withInstallations(this.state.catalog, this.state.installed);
      this.refreshInstalledDetails(installed, catalogFor);
      this.broadcast();
    };
    try {
      const probe = await this.refreshProbe(client, scope);
      if (!current()) return;
      this.state.version = probe.version; this.state.warning = probe.warning; this.state.availableCommands = probe.commands;
      this.broadcast();
      this.state.projectPresent = !!workspace && await hasProjectManifest(workspace.path);
      const mcpConfig = await this.describeMcpConfig();
      if (!current()) return;
      this.state.mcpConfig = mcpConfig;
      await this.settingsSync.sync();
      if (!current()) return;
      await this.serialize('apm-mutations', async () => {
        if (!current()) return;
        const registered = await (globalClient.getCommandMarketplaces?.(['marketplace', 'list']) ?? globalClient.getMarketplaces());
        registeredMarketplaces = registered;
        if (!current()) return;
        this.state.marketplaceConfig = await describeMarketplaces(registered, workspace, client.home, marketplace => this.authentication.marketplaceAuthentication(marketplace));
        if (!current()) return;
        const project = this.state.marketplaceConfig.project;
        if (workspace && !project?.error) {
          try { workspaceMarketplaces = mergeProjectMarketplaces(registered, await readProjectMarketplaces(workspace.path, client.home)); }
          catch (error) {
            if (!current()) return;
            if (!project) throw error;
            project.entries = [];
            project.error = redact(error instanceof Error ? error.message : String(error));
            for (const row of this.state.marketplaceConfig.user) row.shadowed = false;
          }
        }
        if (!current()) return;
        const effectiveMarketplaces = marketplacesFor(scope);
        const allMarketplaces = [...new Map([...registered, ...workspaceMarketplaces]
          .map(marketplace => [marketplaceCatalogKey(marketplace), marketplace])).values()];
        this.state.marketplaces = effectiveMarketplaces;
        refreshedCatalog = catalogsFor(this.state.catalog, allMarketplaces)
          .map(item => ({ ...item, metadata: { ...item.metadata, stale: true } }));
        this.state.catalog = catalogFor(scope);
        const setInstalled = (target: Scope, items: PackageItem[]) => {
          this.state.installed = scopes.flatMap(scope => isSameScope(scope, target) ? items : this.state.installed.filter(item => inScope(item, scope)));
        };
        const enrich = (items: PackageItem[], target: Scope) => enrichInstalled(items, target, refreshedCatalog, marketplacesFor(target));
        publish();
        const catalog = Promise.allSettled([this.refreshCatalog(
          marketplace => marketplace.projectDeclared && workspaceClient ? workspaceClient : globalClient,
          allMarketplaces, (result, marketplace, issues) => {
          if (!current()) return;
          for (const issue of issues) this.marketplaceRecovery.set(redact(issue), {
            marketplace, scope: marketplace.projectDeclared ? 'project' : 'user',
            ...(marketplace.projectDeclared && workspace ? { projectPath: workspace.path } : {})
          });
          refreshedCatalog = result.items;
          this.state.catalog = catalogFor(scope);
          for (const { scope: target, result } of installed) {
            if (result.status === 'fulfilled') setInstalled(target, enrich(result.value, target));
          }
          publish();
        })]).then(([result]) => {
          if (!current()) return;
          if (result.status === 'fulfilled') this.state.errors.push(...result.value.errors);
          else this.state.errors.push(`Catalog: ${redact(String(result.reason))}`);
          complete('catalog'); this.broadcast();
        });
        await Promise.all([catalog, ...scopes.map(async target => {
          const [result] = await Promise.allSettled([target.kind === 'workspace' && !this.state.projectPresent
            ? Promise.resolve([] as PackageItem[]) : this.client(target, controller.signal, pass).getInstalled(target)]);
          if (!current()) return;
          installed.push({ scope: target, result });
          let items: PackageItem[];
          if (result.status === 'fulfilled') {
            this.setDetailRefreshError(target);
            items = enrich(result.value, target);
          } else {
            const error = `Installed: ${target.label}: ${redact(String(result.reason))}`;
            this.state.errors.push(error);
            this.setDetailRefreshError(target, error, false);
            items = previousInstalled.filter(item => inScope(item, target)).map(item => ({ ...item, updateStale: true }));
          }
          setInstalled(target, items);
          if (installed.length === scopes.length) complete('installed');
          publish();
          // Outdated reads APM's marketplace cache; it must wait for every marketplace update.
          await catalog;
          if (!current() || result.status !== 'fulfilled' || !result.value.length) return;
          const updates = await this.refreshUpdates(this.client(target, controller.signal, pass), target,
            this.state.installed.filter(item => inScope(item, target)), previousInstalled);
          if (!current()) return;
          this.state.installed = this.state.installed.map(item => inScope(item, target)
            ? findInstalledPackage(item, updates.items) ?? item : item);
          this.state.checkedAt = updates.checkedAt;
          if (updates.error) {
            const error = `Updates: ${target.label}: ${updates.error}`;
            this.state.errors.push(error);
            this.setDetailRefreshError(target, error, false);
          }
          publish();
        })]);
        if (current()) { complete('updates'); publish(); }
      });
      if (!current()) return;
      await this.refreshOtherDetailScopes(scopes, controller.signal, epoch, pass, registeredMarketplaces, refreshedCatalog);
      if (epoch === this.epoch) await Promise.all([...this.panels.values()]
        .filter(entry => entry.mode === 'details' && entry.item && entry.panel && !entry.extra.details && !entry.extra.busy)
        .map(entry => this.loadDetails(entry)));
    } catch (error) {
      if (epoch === this.epoch) throw error;
    } finally {
      this.refreshController = undefined; this.state.busy = false; this.state.loading = undefined; this.broadcast();
      if (epoch === this.epoch) this.notifyRefresh();
    }
  }
  private refreshInstalledDetails(installed: { scope: Scope; result: PromiseSettledResult<PackageItem[]> }[],
    catalogFor: (scope: Scope) => readonly PackageItem[]) {
    for (const { scope, result } of installed) {
      if (result.status === 'fulfilled') this.updateDetailItems(scope, this.state.installed.filter(item => inScope(item, scope)), catalogFor(scope));
    }
  }
  private detailContexts(scope: Scope): PanelContext[] {
    return [...this.panels.values()].filter(entry => entry.mode === 'details' && inScope(entry, scope) && entry.item);
  }
  private setDetailRefreshError(scope: Scope, error?: string, notify = true) {
    const entries = this.detailContexts(scope);
    if (notify && error && entries.some(entry => entry.refreshError !== error)) {
      this.output.appendLine(`\n${error}`);
      this.notifyError(error, entries[0]);
    }
    for (const entry of entries) entry.refreshError = error;
  }
  private updateDetailItems(scope: Scope, installed: PackageItem[], catalog: readonly PackageItem[] = this.state.catalog) {
    reconcileDetailContexts(this.panels.values(), scope, catalog, installed, entry => { void this.loadDetails(entry); });
    for (const entry of this.detailContexts(scope)) this.send(entry);
  }
  private async refreshOtherDetailScopes(selected: readonly Scope[], signal: AbortSignal, epoch: number, pass: AccessPass,
    registered: readonly Marketplace[], catalog: readonly PackageItem[]) {
    const scopes = new Map<string, Scope>();
    for (const entry of this.panels.values()) {
      if (entry.mode === 'details' && entry.scope && entry.item && !selected.some(scope => isSameScope(entry.scope!, scope))) {
        scopes.set(scopeKey(entry.scope), entry.scope);
      }
    }
    await Promise.all([...scopes.values()].map(async scope => {
      const previous = this.detailContexts(scope).flatMap(entry => entry.item ? [entry.item] : []);
      const client = this.client(scope, signal, pass);
      try {
        let marketplaces: readonly Marketplace[] = registered, marketplaceError: string | undefined;
        if (scope.kind === 'workspace') {
          try { marketplaces = mergeProjectMarketplaces(registered, await readProjectMarketplaces(scope.path, client.home)); }
          catch (error) {
            marketplaces = [];
            marketplaceError = `Project marketplaces (${scope.label}): ${redact(String(error))}`;
          }
        }
        const scopedCatalog = catalogsFor(catalog, marketplaces);
        let installed = enrichInstalled(await client.getInstalled(scope), scope, scopedCatalog, marketplaces);
        if (epoch !== this.epoch || signal.aborted) return;
        this.setDetailRefreshError(scope, marketplaceError);
        this.updateDetailItems(scope, installed, scopedCatalog);
        let warning = marketplaceError;
        if (installed.length) {
          const updates = await this.refreshUpdates(client, scope, installed, previous);
          if (epoch !== this.epoch || signal.aborted) return;
          installed = updates.items;
          if (updates.error) warning = [warning, `Updates (${scope.label}): ${updates.error}`].filter(Boolean).join('\n');
        }
        this.setDetailRefreshError(scope, warning);
        this.updateDetailItems(scope, installed, scopedCatalog);
      } catch (error) {
        if (epoch !== this.epoch || signal.aborted) return;
        this.setDetailRefreshError(scope, `Installed (${scope.label}): ${redact(String(error))}`);
      }
    }));
  }
  private hostLabel() { return vscode.env.remoteName ? `Remote: ${vscode.env.remoteName}` : 'Local'; }
  showOutput() { this.output.show(); }
  showResultOutput() { this.output.show(true); }
  async chooseAnyScope() {
    const picked = await vscode.window.showQuickPick(this.state.scopes.map(scope => ({
      label: scope.kind === 'global' ? '$(account) User' : `$(folder) Project: ${scope.label}`,
      description: scope.path, detail: `${this.hostLabel()}${scopeKey(scope) === this.state.scopeKey ? ' — Current scope' : ''}`, scope
    })), { title: 'APM package scope', placeHolder: 'Choose where packages are installed' });
    if (picked) await this.selectScope(scopeKey(picked.scope));
  }
  private async workflowScope(uri?: vscode.Uri, capturedScope?: Scope, projectOnly = false): Promise<Scope | undefined> {
    this.requireTrust();
    const folder = uri && vscode.workspace.getWorkspaceFolder(uri);
    const scope = capturedScope ?? (folder ? { kind: 'workspace' as const, label: folder.name, path: folder.uri.fsPath } : { ...this.scope() });
    if (!projectOnly || scope.kind === 'workspace') return scope;
    const folders = this.state.scopes.filter(scope => scope.kind === 'workspace');
    if (!folders.length) throw new Error('Open a workspace folder to use this APM action.');
    const picked = await vscode.window.showQuickPick(folders.map(scope => ({ label: scope.label, description: scope.path, scope })),
      { title: 'Choose APM project', placeHolder: 'Select the project for this action' });
    return picked?.scope;
  }
  private async chooseInstalledPackage(scope: Scope, title: string, placeHolder: string, emptyMessage: string, detail?: string) {
    const installed = await this.client(scope).getInstalled(scope);
    if (!installed.length) throw new Error(emptyMessage);
    const picked = await vscode.window.showQuickPick(installed.map(item => ({
      label: item.name, description: item.version, ...(detail !== undefined ? { detail } : {}), item
    })), { title, placeHolder });
    return picked?.item;
  }
  private async chooseInstalledIdentity(scope: Scope, title: string, placeHolder: string, emptyMessage: string) {
    const item = await this.chooseInstalledPackage(scope, title, placeHolder, emptyMessage);
    return item ? this.checkedInstalledIdentity(item) : undefined;
  }
  private chooseScopedAction<T extends vscode.QuickPickItem>(items: T[], scope: Scope, title: string, placeHolder: string) {
    return vscode.window.showQuickPick(items, { title: `${title} — ${scope.label}`, placeHolder });
  }
  private async chooseAuditOptions(ci: boolean): Promise<AuditOptions | undefined> {
    const policy = ci ? await vscode.window.showQuickPick([
      { label: 'Auto-discover organization policy', description: 'Recommended', policy: 'auto' as const },
      { label: 'Use a specific policy source', description: 'org, owner/repo, HTTPS URL, or local file', policy: 'custom' as const },
      { label: 'Skip policy discovery', description: 'Reduced policy coverage', policy: 'none' as const }
    ], { title: 'Audit options (1/2)', placeHolder: 'Choose policy handling for this audit' }) : undefined;
    if (ci && !policy) return;
    let policySource: string | undefined;
    if (policy?.policy === 'custom') {
      policySource = await vscode.window.showInputBox({
        title: 'Audit policy source', prompt: 'Policy source: org, owner/repo, HTTPS URL, or local file',
        validateInput: value => !value.trim() || value.startsWith('-') || containsUrlCredentials(value) || /[\r\n\0]/.test(value)
          ? 'Enter a policy source without credentials, line breaks, or leading flags.' : undefined
      });
      if (policySource === undefined) return;
      policySource = policySource.trim();
    }
    const checks = await vscode.window.showQuickPick([
      ...(ci ? [{ label: 'Continue after a failed check', description: 'Can be much slower; use for exhaustive findings', key: 'complete' as const }] : []),
      { label: 'Include harmless findings', description: 'Equivalent to --verbose', key: 'harmless' as const },
      ...(ci && policy?.policy !== 'none' ? [{
        label: 'Refresh policy before scanning', description: 'Bypass the policy cache', key: 'fresh' as const
      }] : []),
      ...(ci ? [{ label: 'Skip install-replay drift check', description: 'Faster, but audit coverage is reduced', key: 'noDrift' as const }] : [])
    ], { title: ci ? 'Audit options (2/2)' : 'Audit options', placeHolder: 'Choose additional detail', canPickMany: true, ignoreFocusOut: true });
    if (checks === undefined) return;
    const selected = new Set(checks.map(check => check.key));
    const reducedCoverage = [
      ...(policy?.policy === 'none' ? ['Policy enforcement was skipped.'] : []),
      ...(selected.has('noDrift') ? ['Install-replay drift coverage was skipped.'] : [])
    ];
    return {
      options: {
        '--no-fail-fast': selected.has('complete'),
        ...(selected.has('harmless') ? { '--verbose': true } : {}),
        ...(selected.has('fresh') ? { '--no-cache': true } : {}),
        ...(selected.has('noDrift') ? { '--no-drift': true } : {}),
        ...(policy?.policy === 'none' ? { '--no-policy': true } : {}),
        ...(policySource ? { '--policy': policySource } : {})
      },
      reducedCoverage
    };
  }
  private async auditScopeFile(scope: Scope, target?: unknown): Promise<string | undefined> {
    let uri = commandUri(target);
    if (!uri || uri.scheme !== 'file') {
      const selected = await vscode.window.showOpenDialog({
        title: 'Choose file to audit', defaultUri: vscode.Uri.file(scope.path),
        canSelectFiles: true, canSelectFolders: false, canSelectMany: false
      });
      uri = selected?.[0];
    }
    if (!uri) return;
    return this.containedFilePath(scope, uri);
  }
  private async containedFilePath(scope: Scope, uri: vscode.Uri): Promise<string> {
    if (uri.scheme !== 'file' || !await vscode.workspace.fs.stat(uri).then(value => value.type === vscode.FileType.File, () => false)) {
      throw new Error('Choose a file inside the selected project.');
    }
    const path = relative(scope.path, uri.fsPath);
    if (!path || path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) {
      throw new Error('Choose a file inside the selected APM project folder.');
    }
    if (!await resolveContained(scope.path, path)) throw new Error('Choose an existing file inside the selected APM project folder.');
    return path;
  }
  private auditFileIdentity(scope: Scope, path: string) {
    return resolveContained(scope.path, path);
  }
  private async auditFileTarget(target?: unknown): Promise<{ scope: Scope; path: string } | undefined> {
    const uri = commandUri(target);
    const scope = await this.workflowScope(uri, undefined, true);
    if (!scope) return;
    const path = await this.auditScopeFile(scope, uri ?? undefined);
    return path ? { scope, path } : undefined;
  }
  private async revalidateAuditFile(scope: Scope, path: string): Promise<void> {
    const expected = await this.auditFileIdentity(scope, path);
    if (!expected) throw new Error(`The audit target "${path}" no longer exists. Choose the file again.`);
    const current = await this.auditFileIdentity(scope, path);
    if (!current || current !== expected) {
      throw new Error('The audit target changed after preview. Choose the file again before stripping hidden characters.');
    }
  }
  private async runAuditCommand(scope: Scope, title: string, args: Record<string, string>, options: Record<string, unknown>,
    coverageNotes: string[] = []) {
    const context: PanelContext = { mode: 'native', scope, extra: {} };
    this.nativeOperations.add(context);
    try { await this.runCommand({ type: 'command', id: 'audit', args, options }, context); }
    finally { this.nativeOperations.delete(context); }
    if (!context.extra.result) return;
    const report = context.extra.actionResult?.audit;
    if (!report || context.extra.actionResult?.exitCode === undefined) {
      await this.showContextResult(title, context.extra.result, context, {
        ...((options['--strip'] !== true || options['--dry-run'] === true) && typeof options['--output'] !== 'string'
          ? { replay: () => this.runAuditCommand({ ...scope }, title, { ...args }, { ...options }, [...coverageNotes]) }
          : {})
      });
      throw new Error(context.extra.error ?? 'The APM audit did not return a readable result. Review APM Output.');
    }
    const formatted = formatWorkspaceAudit(report, scope.label, context.extra.actionResult.exitCode);
    const display = [
      coverageNotes.length ? formatted.replace('Result: Passed', 'Result: Passed with reduced coverage') : formatted,
      ...(coverageNotes.length ? ['', 'Requested coverage', ...coverageNotes.map(note => `  - ${note}`)] : [])
    ].join('\n');
    await this.showContextResult(title, display, context, {
      display, ...(coverageNotes.length && report.passed && context.extra.actionResult.exitCode === 0
        ? { status: 'warning' as const }
        : {}),
      ...((options['--strip'] !== true || options['--dry-run'] === true) && typeof options['--output'] !== 'string'
        ? { replay: () => this.runAuditCommand({ ...scope }, title, { ...args }, { ...options }, [...coverageNotes]) }
        : {})
    });
    await vscode.commands.executeCommand('workbench.actions.view.problems');
    return report;
  }
  private async runTextAuditCommand(scope: Scope, title: string, options: Record<string, unknown>,
    beforeExecute?: () => Promise<void>) {
    const context: PanelContext = { mode: 'native', scope, extra: {} };
    this.nativeOperations.add(context);
    try { await this.runCommand({ type: 'command', id: 'audit', args: {}, options }, context, undefined, beforeExecute); }
    finally { this.nativeOperations.delete(context); }
    if (!context.commandResult) return;
    await this.showContextResult(title, inspectionOutput(context.commandResult), context, {
      ...((options['--strip'] !== true || options['--dry-run'] === true) && typeof options['--output'] !== 'string'
        ? { replay: () => this.runTextAuditCommand({ ...scope }, title, { ...options }, beforeExecute) }
        : {})
    });
    if (context.commandResult.status === 'cancelled' || context.commandResult.status === 'failed') {
      throw commandFailure(context.commandResult, `${title} failed. Review the result document and APM Output.`);
    }
    return context.commandResult;
  }
  async auditWithOptions() {
    const scope = await this.workflowScope(undefined, undefined, true);
    if (!scope) return;
    const target = await vscode.window.showQuickPick([
      { label: 'Entire workspace', description: scope.label, target: 'workspace' as const },
      { label: 'Whole-project CI audit', description: 'Enforce policy and run CI gate checks', target: 'ci' as const },
      { label: 'Installed package', description: 'Audit one package in the selected scope', target: 'package' as const },
      { label: 'Specific file', description: 'Audit one file under the project', target: 'file' as const }
    ], { title: `Audit scope — ${scope.label}`, placeHolder: 'Choose what APM should audit' });
    if (!target) return;
    const args: Record<string, string> = {};
    let label = scope.label;
    if (target.target === 'package') {
      const identity = await this.chooseInstalledIdentity(scope, `Audit package — ${scope.label}`,
        'Choose an installed package', `No installed dependencies are available in ${scope.label}.`);
      if (!identity) return;
      args.package = identity;
      label = args.package;
    }
    const configured = await this.chooseAuditOptions(target.target === 'ci');
    if (!configured) return;
    const options: Record<string, unknown> = {
      '--format': 'json',
      ...(target.target === 'ci' ? { '--ci': true } : {}),
      ...configured.options
    };
    if (target.target === 'file') {
      const path = await this.auditScopeFile(scope);
      if (!path) return;
      options['--file'] = path;
      label = path;
    }
    const report = await this.runAuditCommand(scope, `APM audit: ${label}`, args, options, configured.reducedCoverage);
    if (report) {
      const suffix = configured.reducedCoverage.length ? ` Reduced coverage: ${configured.reducedCoverage.join(' ')}` : '';
      void vscode.window.showInformationMessage(
        `Audit completed with ${report.findings.length} finding${report.findings.length === 1 ? '' : 's'}.${suffix}`,
        'Show APM Output'
      ).then(choice => { if (choice) this.output.show(); });
    }
  }
  async auditFile(target?: unknown) {
    const targetFile = await this.auditFileTarget(target);
    if (!targetFile) return;
    const { scope, path } = targetFile;
    await this.runAuditCommand(scope, `File audit: ${path} — ${scope.label}`, {}, {
      '--format': 'json', '--file': path
    });
  }
  async stripHiddenCharacters(target?: unknown) {
    const targetFile = await this.auditFileTarget(target);
    if (!targetFile) return;
    const { scope, path } = targetFile;
    const identity = await this.auditFileIdentity(scope, path);
    if (!identity) throw new Error(`The audit target "${path}" no longer exists. Choose the file again.`);
    const preview = await this.runTextAuditCommand(scope, `Hidden-character strip preview: ${path}`, {
      '--file': path, '--strip': true, '--dry-run': true
    });
    if (!preview) return;
    const affected = /(\d+) file\(s\) would be modified/.exec(inspectionOutput(preview))?.[1];
    const noOp = /nothing to clean|no (?:strippable )?hidden characters found/i.test(inspectionOutput(preview));
    if (affected === undefined && !noOp) throw new Error('APM returned an unrecognized strip preview. Review the result document and APM Output.');
    if (noOp || affected === '0') {
      void vscode.window.showInformationMessage(`No hidden characters would be removed from ${path}.`);
      return;
    }
    await this.runTextAuditCommand(scope, `Strip hidden characters: ${path}`, {
      '--file': path, '--strip': true
    }, async () => {
      await this.revalidateAuditFile(scope, path);
      const current = await this.auditFileIdentity(scope, path);
      if (current !== identity) throw new Error('The audit target changed after preview. Choose the file again before stripping hidden characters.');
    });
  }
  async workflow(workflow: Workflow, uri?: vscode.Uri, capturedScope?: Scope) {
    const projectOnly = workflow !== 'previewInstall' && workflow !== 'doctor' && workflow !== 'policy';
    if (uri && projectOnly) {
      this.requireTrust();
      const folder = uri.scheme === 'file' ? vscode.workspace.getWorkspaceFolder(uri) : undefined;
      const selectedPath = folder && relative(folder.uri.fsPath, uri.fsPath);
      if (!folder || (selectedPath !== '' && (workflow === 'initialize' || selectedPath !== 'apm.yml')) ||
        (capturedScope && (capturedScope.kind !== 'workspace' || relative(folder.uri.fsPath, capturedScope.path) !== ''))) {
        throw new Error(workflow === 'initialize'
          ? 'Select an open workspace folder root to initialize an APM project.'
          : 'Select an open workspace folder root or its root apm.yml for this APM action.');
      }
    }
    const scope = await this.workflowScope(uri, capturedScope, projectOnly);
    if (!scope) return;
    if (workflow === 'previewInstall') { await this.installPackage(scope, true); return; }
    if (workflow === 'runScript') { await this.runProjectScript(scope); return; }
    const command = workflowCommands[workflow];
    const args: Record<string, string> = {}, options: Record<string, unknown> = { ...command.options };
    if (workflow === 'policy') {
      const item = await this.chooseInstalledPackage(scope, `Explain package policy — ${scope.label}`,
        'Select an installed dependency', 'Install a package before inspecting its policy.');
      if (!item) return;
      const packageName = this.checkedInstalledIdentity(item);
      if (scope.kind === 'global' && !await this.client(scope).supports(['policy', 'explain'], ['--global'])) {
        throw new Error('This APM CLI cannot explain user package policy. Upgrade APM.');
      }
      await this.showPolicyReport(scope, `Executable trust policy: ${packageName} — ${scope.label}`,
        ['policy', 'explain', ...(scope.kind === 'global' ? ['--global'] : []), packageName]);
      return;
    }
    let inputLines: string[] | undefined;
    if (workflow === 'initialize') {
      if (await hasProjectManifest(scope.path)) {
        await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(projectManifestPath(scope.path))));
        return;
      }
      const name = await vscode.window.showInputBox({ title: 'Initialize APM project (1/5)', prompt: 'Project name', value: scope.label, ignoreFocusOut: true,
        validateInput: value => /^[a-zA-Z0-9][\w.-]*$/.test(value) ? undefined : 'Use letters, numbers, dots, underscores or hyphens; start with a letter or number.' });
      if (name === undefined) return;
      const fields: string[] = [name];
      for (const [index, field, value] of [[2, 'Version', '1.0.0'], [3, 'Description', `APM project: ${name}`], [4, 'Author', '']] as const) {
        const answer = await vscode.window.showInputBox({ title: `Initialize APM project (${index}/5)`, prompt: `${field} (optional; leave blank to use APM's default)`, value, ignoreFocusOut: true,
          validateInput: text => /[\r\n\0]/.test(text) ? `${field} cannot contain line breaks or NUL.` : undefined });
        if (answer === undefined) return;
        fields.push(answer.trim());
      }
      const help = await this.client(scope).execute(['compile', '--help']);
      if (help.exitCode !== 0) throw new Error('Could not read the CLI target choices. Review APM Output before initializing.');
      const targets = parseTargets(help.stdout);
      if (!targets.length) throw new Error('This APM CLI does not list supported initialization targets. Upgrade APM before initializing.');
      const selected = await vscode.window.showQuickPick(targets.filter(target => target !== 'all').map(label => ({ label })), {
        title: 'Initialize APM project (5/5)', placeHolder: 'Choose target harnesses; leave empty to use APM auto-detection',
        canPickMany: true, ignoreFocusOut: true
      });
      if (selected === undefined) return;
      if (selected.length) options['--target'] = selected.map(target => target.label).join(',');
      args.project_name = '.';
      inputLines = [...fields, 'y'];
    }
    const context: PanelContext = { mode: 'native', scope, extra: {} };
    this.nativeOperations.add(context);
    try { await this.runCommand({ type: 'command', id: command.id, args, options }, context, inputLines); }
    finally { this.nativeOperations.delete(context); }
    if (!context.extra.result) return;
    if (workflow === 'initialize') {
      if (context.extra.error) {
        await this.showContextResult(`Initialization result — ${scope.label}`, context.extra.result, context);
        throw new Error(context.extra.error);
      }
      const manifest = await vscode.workspace.openTextDocument(vscode.Uri.file(projectManifestPath(scope.path)));
      const parsed = parseDocument(manifest.getText());
      for (const [index, key] of ['name', 'version', 'description', 'author'].entries()) {
        if (inputLines?.[index] && parsed.get(key) !== inputLines[index]) throw new Error(`APM initialization did not preserve the selected ${key}. Review apm.yml and APM Output.`);
      }
      await vscode.window.showTextDocument(manifest);
      void vscode.window.showInformationMessage(`APM project initialized in ${scope.label}.`);
    } else if (workflow === 'auditWorkspace') {
      const result = context.extra.actionResult;
      if (!result?.audit || result.exitCode === undefined) {
        await this.showContextResult(`Workspace audit - ${scope.label}`, context.extra.result ?? '', context);
        throw new Error(context.extra.error ?? 'The APM audit did not return a readable result. Review APM Output.');
      }
      await this.showContextResult(`Workspace audit - ${scope.label}`,
        formatWorkspaceAudit(result.audit, scope.label, result.exitCode), context, {
          display: formatWorkspaceAudit(result.audit, scope.label, result.exitCode),
          status: result.status === 'success' ? 'success' : result.status === 'cancelled' ? 'cancelled' : 'failed'
        });
      await vscode.commands.executeCommand('workbench.actions.view.problems');
      if (context.commandResult?.status === 'failed' && context.commandResult.error) {
        throw new Error(context.commandResult.error);
      }
      void vscode.window.showInformationMessage(`Workspace audit completed with ${result.audit.findings.length} finding${result.audit.findings.length === 1 ? '' : 's'}.`);
    } else {
      const title = workflow === 'previewCompile' ? 'Compilation preview'
        : workflow === 'doctor' ? 'APM health check'
          : `${workflow === 'validate' ? 'Validation' : 'Compilation'} result — ${scope.label}`;
      await this.completeContextResult(title, context.extra.result, context, `${title} completed.`, 'Show Output');
    }
  }
  async reviewExecutableTrust() {
    this.requireTrust();
    const scope = await this.workflowScope();
    if (!scope) return;
    const reports = [
      { label: 'Policy status', description: 'Discovery source, cache, and effective rules', title: 'APM policy status', args: ['policy', 'status', '--json'], json: true },
      { label: 'Policy status (refresh policy)', description: 'Bypass the policy cache and fetch the current policy', title: 'Refreshed APM policy status', args: ['policy', 'status', '--json', '--no-cache'], json: true },
      { label: 'Pending executable approvals', description: 'Packages with unapproved executable primitives', title: 'Pending executable approvals', args: ['approve', '--pending'] },
      { label: 'Effective trust decisions', description: 'Current executable allow and deny decisions', title: 'Effective executable trust decisions', args: ['approve', '--list'] }
    ];
    const picked = await this.chooseScopedAction(reports, scope, 'Review executable trust', 'Choose a read-only policy report');
    if (!picked) return;
    const args = [...picked.args, ...(scope.kind === 'global' ? ['--global'] : [])];
    if (scope.kind === 'global' && !await this.client(scope).supports(
      picked.args.filter(arg => !arg.startsWith('--')), args.filter(arg => arg.startsWith('--'))
    )) throw new Error('This APM CLI cannot report user executable trust. Upgrade APM.');
    await this.showPolicyReport(scope, `${picked.title} — ${scope.label}`, args, picked.json);
  }
  async marketplaceHealth() {
    this.requireTrust();
    const capturedScope = { ...this.scope() };
    const reports = [
      { label: 'Check authored marketplace entries (network)', description: 'Resolve entries from the project marketplace: block', title: 'Marketplace entry check', args: ['marketplace', 'check'], projectOnly: true },
      { label: 'Check authored marketplace entries (offline)', description: 'Validate the authored marketplace schema and cached refs', title: 'Offline marketplace entry check', args: ['marketplace', 'check', '--offline'], projectOnly: true },
      { label: 'Show outdated authored marketplace packages (network)', description: 'Look for upgrades to entries in the project marketplace: block', title: 'Outdated marketplace packages', args: ['marketplace', 'outdated'], projectOnly: true },
      { label: 'Show outdated authored marketplace packages (offline)', description: 'Check authored marketplace entries using cached refs only', title: 'Offline outdated marketplace packages', args: ['marketplace', 'outdated', '--offline'], projectOnly: true },
      { label: 'Show outdated authored packages including prereleases (network)', description: 'Include prerelease upgrades in the project marketplace report', title: 'Outdated marketplace packages including prereleases', args: ['marketplace', 'outdated', '--include-prerelease'], projectOnly: true },
      { label: 'Validate a user-registered marketplace (network)', description: 'Check marketplace structure and plugin schema', title: 'Marketplace validation', args: ['marketplace', 'validate'], marketplaceCommand: 'validate' as const },
      { label: 'Audit user-registered marketplace dependencies (network)', description: 'Check dependency resolution and fetch package refs as needed', title: 'Marketplace dependency audit', args: ['marketplace', 'audit'], marketplaceCommand: 'audit' as const },
      { label: 'Strict audit of user-registered marketplace dependencies', description: 'Fail on bypasses, fetch errors, or no verified plugins', title: 'Strict marketplace dependency audit', args: ['marketplace', 'audit', '--strict'], marketplaceCommand: 'audit' as const }
    ];
    const hasWorkspace = this.state.scopes.some(scope => scope.kind === 'workspace');
    const picked = await vscode.window.showQuickPick(reports.filter(report => !('projectOnly' in report) || hasWorkspace), {
      title: 'Marketplace health', placeHolder: 'Choose a read-only check; network actions are labeled'
    });
    if (!picked) return;
    const scope = 'projectOnly' in picked ? await this.workflowScope(undefined, capturedScope, true) : this.globalScope();
    if (!scope) return;
    if (scope.kind === 'workspace' && !this.state.scopes.some(candidate => isSameScope(candidate, scope))) {
      throw new Error('The selected APM project is no longer open. Run marketplace health again.');
    }
    const args = [...picked.args];
    let title = `${picked.title} — ${scope.label}`;
    if ('marketplaceCommand' in picked) {
      const client = this.client(scope);
      const command = picked.args.filter(arg => !arg.startsWith('--'));
      const flags = picked.args.filter(arg => arg.startsWith('--'));
      if (!await client.supports(command, flags)) {
        throw new Error(`This APM CLI does not support ${picked.label.toLowerCase()}. Upgrade APM or choose another report.`);
      }
      const registered = await client.getCommandMarketplaces(args);
      if (!registered.length) throw new Error('No user-registered marketplaces are available to validate or audit.');
      const selected = await vscode.window.showQuickPick(registered.map(marketplace => ({
        label: redact(marketplace.name),
        detail: `User registry: ${redact(marketplace.source)}${marketplace.ref ? ` (${redact(marketplace.ref)})` : ''}${typeof marketplace.path === 'string' && marketplace.path ? ` — ${redact(marketplace.path)}` : ''}`,
        marketplace
      })), { title: picked.title, placeHolder: 'Choose a marketplace from the user registry' });
      if (!selected) return;
      if (!selected.marketplace.name || selected.marketplace.name.startsWith('-') || /[\r\n\0]/.test(selected.marketplace.name)) {
        throw new Error('The selected user marketplace has an invalid name. Correct the registration and retry.');
      }
      const matches = registered.filter(marketplace => marketplace.name.toLowerCase() === selected.marketplace.name.toLowerCase());
      if (matches.length !== 1) throw new Error(`The user registry contains duplicate marketplace names for "${redact(selected.marketplace.name)}". Resolve the duplicates first.`);
      args.push(selected.marketplace.name);
      const current = (await client.getCommandMarketplaces(args))
        .filter(marketplace => marketplace.name.toLowerCase() === selected.marketplace.name.toLowerCase());
      if (current.length !== 1 || marketplaceCatalogKey(current[0]) !== marketplaceCatalogKey(selected.marketplace)) {
        throw new Error('The selected user marketplace changed. Run marketplace health again.');
      }
      title = `${picked.title}: ${redact(selected.marketplace.name)} — ${selected.detail}`;
    }
    await this.showInspectionReport(scope, title, args, {
      emptyMessage: 'APM returned an empty marketplace health report. Review APM Output.'
    });
  }
  async discoverMcpServers() {
    const scope = await this.workflowScope();
    if (!scope) return;
    const actions = [
      { label: 'List MCP servers (registry/network)', description: 'Browse the configured registry in the package browser', command: 'list' },
      { label: 'Search MCP servers (registry/network)', description: 'Search by keyword or phrase in the package browser', command: 'search' },
      { label: 'Show MCP server details (registry/network)', description: 'Look up an exact registry name', command: 'show' }
    ];
    const action = await this.chooseScopedAction(actions, scope, 'Discover MCP servers', 'Choose an explicit registry query');
    if (!action) return;
    if (action.command === 'list') { await this.openMcpPage(scope, { query: '' }); return; }
    const search = action.command === 'search';
    const value = await vscode.window.showInputBox({
      title: search ? 'Search MCP registry' : 'Show MCP server details',
      prompt: search ? 'Enter a keyword or phrase' : 'Enter the exact MCP registry name',
      validateInput: input => {
        const trimmed = input.trim();
        if (!trimmed || !validMcpSearchQuery(input)) {
          return 'Enter a non-empty value up to 200 characters without leading flags, control characters, or URL credentials.';
        }
        if (!search && /\s/.test(trimmed)) return 'Enter the exact registry name without whitespace.';
        return undefined;
      }
    });
    if (value === undefined) return;
    await this.openMcpPage(scope, search ? { query: value.trim() } : { name: value.trim() });
  }
  /** Runs `apm mcp search` (or `apm mcp list` for an empty query) against the registry APM resolves for `scope`, as a read-only report. */
  private async mcpSearchReport(scope: Scope, query: string) {
    const registry = await this.resolveMcpRegistryAt(scope.kind === 'global' ? homedir() : scope.path, undefined).catch(() => undefined);
    const title = query ? `MCP registry search: "${query}"` : 'MCP registry servers';
    await this.showInspectionReport(scope, `${title}${registry ? ` (${registry.url})` : ''} — ${scope.label}`, ['mcp', ...(query ? ['search', query] : ['list'])], {
      ...(registry ? { environment: mcpRegistryCommandEnvironment(registry.url) } : {}),
      emptyMessage: 'APM returned an empty MCP registry report. Review APM Output.'
    });
  }
  async lifecycleWorkflows() {
    const scope = await this.workflowScope(undefined, undefined, true);
    if (!scope) return;
    const actions: (
      | { label: string; description: string; actionType: 'report'; args: string[]; title: string }
      | { label: string; description: string; actionType: 'test'; execute: boolean }
      | { label: string; description: string; actionType: 'command'; id: string; options: Record<string, unknown>; title: string }
    )[] = [
      { label: 'Inspect discovered lifecycle scripts', description: 'List scripts APM discovers from project, user, and policy sources', actionType: 'report', args: ['lifecycle'], title: 'Discovered lifecycle scripts' },
      { label: 'Validate lifecycle scripts', description: 'Check discovered script files without running them', actionType: 'report', args: ['lifecycle', 'validate'], title: 'Lifecycle script validation' },
      { label: 'Test lifecycle event (dry run)', description: 'Preview matching scripts without running commands or requests', actionType: 'test', execute: false },
      { label: 'Execute lifecycle event scripts', description: 'Run project-defined scripts; explicit confirmation required', actionType: 'test', execute: true },
      { label: 'Trust project lifecycle scripts', description: 'Allow this project lifecycle block to run during APM operations', actionType: 'command', id: 'lifecycle trust', options: {}, title: 'Trust project lifecycle scripts' },
      { label: 'Revoke lifecycle trust', description: 'Prevent this project lifecycle block from running during APM operations', actionType: 'command', id: 'lifecycle untrust', options: {}, title: 'Revoke project lifecycle trust' },
      { label: 'Add starter lifecycle block', description: 'Add an example lifecycle block to apm.yml', actionType: 'command', id: 'lifecycle init', options: {}, title: 'Add starter lifecycle block' },
      { label: 'Replace lifecycle block (overwrite)', description: 'Overwrite the existing lifecycle definition in apm.yml', actionType: 'command', id: 'lifecycle init', options: { '--force': true }, title: 'Replace lifecycle block' }
    ];
    const action = await this.chooseScopedAction(actions, scope, 'Lifecycle workflows', 'Choose an explicit inspection, test, or trust action');
    if (!action) return;
    if (action.actionType === 'report') {
      await this.showLifecycleReport(scope, `${action.title} — ${scope.label}`, action.args);
      return;
    }
    if (action.actionType === 'test') {
      const events = ['pre-install', 'post-install', 'pre-update', 'post-update', 'pre-uninstall', 'post-uninstall', 'pre-compile'];
      const event = await vscode.window.showQuickPick(events.map(label => ({ label })), {
        title: action.execute ? 'Execute lifecycle event scripts' : 'Dry-run lifecycle event',
        placeHolder: 'Choose a lifecycle event'
      });
      if (!event) return;
      const args = { event: event.label };
      const title = `${action.execute ? 'Executed' : 'Dry-run'} lifecycle event: ${event.label} — ${scope.label}`;
      if (action.execute) await this.runNativeReportCommand(scope, 'lifecycle test', args, { '--execute': true }, title);
      else await this.showLifecycleReport(scope, title, ['lifecycle', 'test', event.label]);
      return;
    }
    if (!await hasProjectManifest(scope.path)) throw new Error(`Initialize an APM project in ${scope.label} before changing its lifecycle configuration.`);
    await this.runNativeReportCommand(scope, action.id, {}, action.options, `${action.title} — ${scope.label}`);
  }
  async moreActions() {
    const hasWorkspace = this.state.scopes.some(scope => scope.kind === 'workspace');
    const actions = [
      ...(hasWorkspace ? [
        { label: 'Audit with Options', description: 'Configure policy, drift, detail, and audit scope', run: () => this.auditWithOptions() },
        { label: 'Strip Hidden Characters', description: 'Preview and remove hidden characters from one file', run: () => this.stripHiddenCharacters() }
      ] : []),
      { label: 'Dependency Reports', description: 'Check outdated packages or generate an SBOM', run: () => this.dependencyReports() },
      { label: 'Compare Duplicate Skills', description: 'Compare same-name skill copies across project and user scopes', run: () => this.compareDuplicateSkills() },
      { label: 'View Dependency Tree', description: 'Inspect the selected scope dependency tree', run: () => this.refreshDependencyTree() },
      { label: 'Explain Dependency', description: 'Inspect why an installed package is present', run: () => this.explainDependency() },
      ...(hasWorkspace ? [{ label: 'Find File Owner', description: 'Find which APM package deployed a file', run: () => this.findDependencyFile() }] : []),
      { label: 'Review Executable Trust', description: 'Review executable policy and pending approvals', run: () => this.reviewExecutableTrust() },
      { label: 'Manage Executable Trust', description: 'Approve or deny a package executable primitives', run: () => this.manageExecutableTrust() },
      { label: 'Explain Package Policy', description: 'Inspect a package effective policy decision', run: () => this.workflow('policy') },
      { label: 'Manage Marketplaces', description: 'Add, change, copy, or remove project and user marketplaces', run: () => this.openPackageBrowser('marketplaces') },
      { label: 'Check Marketplace Health', description: 'Check marketplace packages and dependency health', run: () => this.marketplaceHealth() },
      { label: 'Discover MCP Servers', description: 'Search the configured MCP registry', run: () => this.discoverMcpServers() },
      { label: 'Add MCP Server', description: 'Add a registry, local command, or remote MCP server', run: () => this.installMcpServer() },
      { label: 'Manage MCP Servers', description: 'Review project and user MCP servers in the package browser', run: () => this.openPackageBrowser('mcp') },
      ...(hasWorkspace ? [{ label: 'Manage Lifecycle Workflows', description: 'Inspect and manage APM lifecycle scripts', run: () => this.lifecycleWorkflows() }] : []),
      { label: 'Restore Dependencies', description: 'Install all declared dependencies', run: () => this.restoreDependencies(false) },
      { label: 'Restore Dependencies (Frozen)', description: 'Require the lockfile to match the manifest', run: () => this.restoreDependencies(true) },
      { label: 'Install Development Dependency', description: 'Install or preview a package in devDependencies', run: () => this.installPackage(undefined, false, false, true) },
      { label: 'Get Started', description: 'Open the APM walkthrough', run: () => openWalkthrough(this.context) }
    ];
    const selected = await vscode.window.showQuickPick(actions, {
      title: 'More APM actions',
      placeHolder: 'Search audit, dependency, policy, marketplace, MCP, and lifecycle workflows'
    });
    await selected?.run();
  }
  async compareDuplicateSkills() {
    this.requireTrust();
    const copies = (await Promise.all(this.state.scopes.map(scope => {
      const metadataScope = scope.kind === 'global'
        ? { ...scope, path: resolveApmHome(homedir(), homedir(), process.env.APM_HOME, 'skill inventory') }
        : scope;
      return this.client(scope).getSkillCopies(metadataScope, scope.kind === 'global' ? homedir() : scope.path);
    }))).flat();
    const groups = duplicateSkillGroups(copies);
    if (!groups.length) {
      void vscode.window.showInformationMessage('No duplicate skill names were found in the project and user APM inventories.');
      return;
    }
    const selected = groups.length === 1 ? { group: groups[0] } : await vscode.window.showQuickPick(groups.map(group => ({
      label: group.name,
      description: `${group.copies.length} copies`,
      detail: group.copies.map(copy => copy.scope.label).join(', '),
      group
    })), { title: 'Compare duplicate APM skills', placeHolder: 'Choose a skill name found in multiple locations' });
    if (!selected) return;
    await this.showDuplicateSkillReport(selected.group);
  }
  private async showDuplicateSkillReport(group: SkillCopyGroup) {
    const currentPath = (copy: SkillCopy) => this.duplicateSkillCurrentPath(copy);
    const rows = group.copies.map(copy => ({
      Scope: copy.scope.kind === 'workspace' ? `Project: ${copy.scope.label}` : 'User',
      Skill: copy.name,
      Package: copy.packageName,
      Version: copy.version,
      Direct: copy.direct ? 'Yes' : 'No',
      'APM active owner': copy.activeOwner === true ? 'Yes' : copy.activeOwner === false ? 'No' : 'Not reported',
      'Ownership claims': copy.ownershipClaims.join(', '),
      Evidence: 'On-disk APM inventory only; VS Code/Copilot loaded copy is not reported',
      'Relative path': copy.relativePath,
      'Absolute path': copy.absolutePath,
      Source: copy.source
    }));
    const summary = `APM found ${group.copies.length} copies of "${group.name}". ` +
      'This report describes the on-disk APM inventory and deployment ownership. VS Code/Copilot does not report which copy it actually loaded.';
    await this.showTextResult(`Duplicate skill: ${group.name}`, JSON.stringify(rows, null, 2), {
      status: 'success', scope: 'Project and user inventories', summary
    });
    const choice = await vscode.window.showInformationMessage(
      `Compare ${group.copies.length} copies of "${group.name}".`, 'Compare Files', 'Open Copy');
    if (!choice) return;
    const chooseCopy = (title: string, options = group.copies) =>
      vscode.window.showQuickPick(options.map(copy => ({
        label: `${copy.scope.kind === 'workspace' ? 'Project' : 'User'}: ${copy.scope.label}`,
        description: copy.relativePath,
        detail: redact(`${copy.packageName}${copy.version !== 'Not specified' ? `@${copy.version}` : ''} — ${copy.source}`),
        copy
      })), { title, placeHolder: 'Choose a skill copy', ignoreFocusOut: true });
    if (choice === 'Open Copy') {
      const picked = await chooseCopy(`Open ${group.name}`);
      if (picked) await vscode.workspace.openTextDocument(vscode.Uri.file(await currentPath(picked.copy)))
        .then(document => vscode.window.showTextDocument(document, { preview: true }));
      return;
    }
    let left = group.copies[0], right = group.copies[1];
    if (group.copies.length > 2) {
      const first = await chooseCopy(`Compare ${group.name}: first copy`);
      if (!first) return;
      const second = await chooseCopy(`Compare ${group.name}: second copy`, group.copies.filter(copy => copy !== first.copy));
      if (!second) return;
      left = first.copy; right = second.copy;
    }
    await vscode.commands.executeCommand('vscode.diff',
      vscode.Uri.file(await currentPath(left)), vscode.Uri.file(await currentPath(right)),
      `${group.name}: ${left.scope.label} ↔ ${right.scope.label}`);
  }
  private async duplicateSkillCurrentPath(copy: SkillCopy) {
    const path = await resolveContained(copy.deploymentRoot, copy.relativePath);
    if (!path || path !== copy.absolutePath) {
      throw new Error(`The skill copy "${copy.relativePath}" changed after the comparison was loaded. Refresh and compare again.`);
    }
    return path;
  }
  async dependencyReports() {
    const scope = await this.workflowScope();
    if (!scope) return;
    const actions = [
      { label: 'Check outdated dependencies (network)', description: 'Run APM remote version checks for this scope', actionType: 'outdated' },
      { label: 'View SBOM in editor', description: 'Generate CycloneDX or SPDX output without writing a file', actionType: 'view' },
      { label: 'Save SBOM to file...', description: 'Write a CycloneDX or SPDX file to a location you choose', actionType: 'save' }
    ];
    const action = await this.chooseScopedAction(actions, scope, 'Dependency reports', 'Choose a report; outdated checks may use the network');
    if (!action) return;
    if (action.actionType === 'outdated') {
      const detail = await vscode.window.showQuickPick([
        { label: 'Standard outdated report', description: 'Concise summary with four concurrent remote checks', verbose: false },
        { label: 'Detailed outdated report', description: 'Include available tags and additional dependency information', verbose: true }
      ], { title: 'Outdated dependency detail', placeHolder: 'Choose report detail' });
      if (!detail) return;
      const concurrency = await vscode.window.showQuickPick([
        { label: 'Standard concurrency', description: 'Four remote checks', value: 4 },
        { label: 'Sequential checks', description: 'Slowest; useful for rate-limited networks', value: 0 },
        { label: 'More concurrent checks', description: 'Eight remote checks', value: 8 }
      ], { title: 'Outdated dependency checks', placeHolder: 'Choose remote check concurrency' });
      if (!concurrency) return;
      await this.runNativeReportCommand(scope, 'outdated', {}, {
        '--parallel-checks': concurrency.value,
        ...(detail.verbose ? { '--verbose': true } : {})
      }, `${detail.label} — ${scope.label}`);
      return;
    }
    const formats = [
      { label: 'CycloneDX JSON', value: 'cyclonedx', filename: 'apm-sbom.cdx.json' },
      { label: 'SPDX JSON', value: 'spdx', filename: 'apm-sbom.spdx.json' }
    ];
    const format = await vscode.window.showQuickPick(formats, {
      title: 'Choose SBOM format',
      placeHolder: 'Select a supported APM lock export format'
    });
    if (!format) return;
    const args = ['lock', 'export', ...(scope.kind === 'global' ? ['--global'] : []), '--format', format.value];
    if (action.actionType === 'view') {
      await this.showDependencyReport(scope, `${format.label} SBOM — ${scope.label}`, args);
      return;
    }
    const destination = await vscode.window.showSaveDialog({
      title: `Save ${format.label} SBOM`,
      defaultUri: vscode.Uri.file(join(scope.path, format.filename)),
      filters: { [format.label]: ['json'] }
    });
    if (!destination) return;
    if (destination.scheme !== 'file') throw new Error('Choose a file-system location for the SBOM.');
    const timestampMode = await vscode.window.showQuickPick([
      { label: 'Use APM timestamp', description: 'Default lockfile or environment timestamp', timestamp: false },
      { label: 'Pin a reproducible timestamp...', description: 'Write an explicit ISO 8601 timestamp', timestamp: true }
    ], { title: `SBOM timestamp — ${format.label}`, placeHolder: 'Choose timestamp handling' });
    if (!timestampMode) return;
    let timestamp: string | undefined;
    if (timestampMode.timestamp) {
      timestamp = await vscode.window.showInputBox({
        title: `SBOM timestamp — ${format.label}`,
        prompt: 'ISO 8601 timestamp with timezone',
        placeHolder: '2026-01-01T00:00:00+00:00',
        validateInput: value => {
          if (!value.trim() || !/(?:Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value))) {
            return 'Enter a valid ISO 8601 timestamp with a timezone.';
          }
          return undefined;
        }
      });
      if (timestamp === undefined) return;
      timestamp = timestamp.trim();
      if (!await this.client(scope).supports(['lock', 'export'], ['--timestamp'])) {
        throw new Error('This APM CLI cannot pin SBOM timestamps. Upgrade APM or use its default timestamp.');
      }
    }
    const outputPath = destination.fsPath;
    const title = `${format.label} SBOM export — ${scope.label}`;
    const confirmation = await vscode.window.showWarningMessage(
      `Write the ${format.value} SBOM from ${scope.label} to ${outputPath}? Host: ${this.hostLabel()}. APM reads the selected lockfile and writes only this report file.`,
      'Write SBOM');
    if (confirmation !== 'Write SBOM') return;
    const exportArgs = [...args, ...(timestamp ? ['--timestamp', timestamp] : []), '--output', outputPath];
    const result = await this.serialize('apm-mutations', () => this.executeInspection(scope, title, exportArgs));
    if (!result) return;
    const output = inspectionOutput(result);
    await this.showTextResult(title, `Exit code: ${result.exitCode}\n\n${output || 'APM exited without returning report text.'}`, {
      result, status: result.exitCode === 0 && !output ? 'failed' : result.status
    });
    if (result.status === 'cancelled' || result.status === 'failed') {
      void vscode.window.showWarningMessage(`${title} did not complete successfully. Review the result document and APM Output.`);
      return;
    }
    if (result.exitCode === 0 && !output) throw new Error('APM returned no confirmation for the SBOM file. Review the result document and APM Output.');
    if (result.exitCode !== 0) {
      void vscode.window.showWarningMessage(`${title} exited with code ${result.exitCode}. Review the result document and APM Output.`);
      return;
    }
    void vscode.window.showInformationMessage(`SBOM written to ${outputPath}.`, 'Open SBOM').then(choice => {
      if (choice) void vscode.workspace.openTextDocument(vscode.Uri.file(outputPath))
        .then(document => vscode.window.showTextDocument(document))
        .then(undefined, error => this.report(error));
    });
  }
  private async showDependencyReport(scope: Scope, title: string, args: string[], validate?: (output: string) => void) {
    await this.showInspectionReport(scope, title, args, {
      emptyMessage: 'APM returned an empty dependency report. Review APM Output.',
      validate
    });
  }
  private async showInspectionReport(scope: Scope, title: string, args: string[], options: {
    emptyMessage: string;
    validate?: (output: string) => void;
    environment?: Record<string, string>;
  }) {
    const result = await this.executeInspection(scope, title, args, options.environment);
    if (!result) return;
    const output = inspectionOutput(result);
    let validationError: Error | undefined;
    if (result.exitCode === 0) {
      if (!output) validationError = new Error(options.emptyMessage);
      else {
        try { options.validate?.(result.stdout); }
        catch (error) { validationError = error instanceof Error ? error : new Error(String(error)); }
      }
    }
    await this.showTextResult(title, `Exit code: ${result.exitCode}\n\n${output || 'APM exited without returning report text.'}`, {
      result,
      status: validationError ? 'failed' : result.status === 'cancelled' ? 'cancelled' : result.exitCode === 0 ? 'success' : 'warning',
      replay: () => this.showInspectionReport({ ...scope }, title, [...args], { ...options })
    });
    if (validationError) throw validationError;
    if (result.status === 'cancelled') {
      void vscode.window.showInformationMessage(`${title} was cancelled. Review the partial result and APM Output.`, 'Show Output')
        .then(choice => { if (choice) this.output.show(); });
    } else if (result.status === 'failed' || result.exitCode !== 0) {
      void vscode.window.showWarningMessage(`${title} reported findings or exited with code ${result.exitCode}. Review the result document and APM Output.`);
    } else {
      void vscode.window.showInformationMessage(`${title} completed. Review the result document for details.`);
    }
  }
  private async showLifecycleReport(scope: Scope, title: string, args: string[]) {
    await this.showInspectionReport(scope, title, args, {
      emptyMessage: 'APM returned an empty lifecycle report. Review APM Output.'
    });
  }
  private async runNativeReportCommand(scope: Scope, id: string, args: Record<string, string>, options: Record<string, unknown>, title: string) {
    const context: PanelContext = { mode: 'native', scope, extra: {} };
    this.nativeOperations.add(context);
    try { await this.runCommand({ type: 'command', id, args, options }, context); }
    finally { this.nativeOperations.delete(context); }
    if (!context.extra.result) return;
    await this.completeContextResult(title, context.extra.result, context,
      `${title} completed. Review the result document for details.`);
  }
  async manageExecutableTrust() {
    this.requireTrust();
    const selectedScope = await vscode.window.showQuickPick(this.state.scopes.map(scope => ({
      label: scope.kind === 'global' ? 'User' : `Project: ${scope.label}`,
      description: scope.path,
      detail: scopeKey(scope) === this.state.scopeKey ? 'Current package scope' : undefined,
      scope
    })), { title: 'Choose package scope', placeHolder: 'Select where the package is installed' });
    if (!selectedScope) return;
    const scope = { ...selectedScope.scope };
    const item = await this.chooseInstalledPackage(scope, `Choose package — ${scope.label}`, 'Select a package to change executable trust for',
      `No installed dependencies are available in ${scope.label}.`, scope.label);
    if (!item) return;
    const packageName = this.checkedInstalledIdentity(item);
    const action = await vscode.window.showQuickPick([
      { label: 'Approve executable primitives', description: 'Grant this package permission to use its declared executables', command: 'approve' },
      { label: 'Deny executable primitives', description: "Block this package's executable primitives; deny takes precedence", command: 'deny' }
    ], { title: `Manage executable trust — ${packageName}`, placeHolder: 'Choose an explicit trust decision' });
    if (!action) return;
    const destinations = [
      ...(scope.kind === 'workspace' && await hasProjectManifest(scope.path)
        ? [{ label: 'Shared project policy', description: 'Write the decision to apm.yml', user: false }]
        : []),
      { label: 'Personal policy', description: 'Write the decision to ~/.apm/config.json', user: true }
    ];
    const destination = await vscode.window.showQuickPick(destinations, {
      title: `Store trust decision — ${packageName}`,
      placeHolder: 'Choose the policy destination; package scope stays unchanged'
    });
    if (!destination) return;
    const context: PanelContext = { mode: 'native', scope, extra: {} };
    this.nativeOperations.add(context);
    try {
      await this.runCommand({
        type: 'command',
        id: action.command,
        args: { packages: packageName },
        options: destination.user ? { '--user': true } : {}
      }, context);
    } finally { this.nativeOperations.delete(context); }
    if (context.extra.result) {
      await this.showContextResult(`${action.label}: ${packageName}`, context.extra.result, context);
    }
    if (context.extra.error) throw new Error(context.extra.error);
  }
  private async showPolicyReport(scope: Scope, title: string, args: string[], json = false) {
    const result = await this.executeInspection(scope, title, args);
    if (!result) return;
    if (result.exitCode !== 0) {
      await this.showTextResult(title, inspectionOutput(result), { result });
      throw commandFailure(result, `APM policy inspection failed: ${redact(result.stderr || result.stdout)}`);
    }
    let output = result.stdout.trim();
    if (json) {
      try { output = JSON.stringify(JSON.parse(output), null, 2); }
      catch {
        await this.showTextResult(title, inspectionOutput(result), { result, status: 'failed' });
        throw new Error('APM returned an invalid policy status report. Review the result document and APM Output.');
      }
    }
    if (result.stderr.trim()) output = [output, result.stderr.trim()].filter(Boolean).join('\n');
    if (!output) {
      await this.showTextResult(title, inspectionOutput(result), { result, status: 'failed' });
      throw new Error('APM returned an empty policy report. Review the result document and APM Output.');
    }
    await this.showTextResult(title, output, {
      result, replay: () => this.showPolicyReport({ ...scope }, title, [...args], json)
    });
  }
  private async executeCapturedCommand(scope: Scope, title: string, args: string[], options: {
    controller?: AbortController;
    location?: vscode.ProgressLocation;
    timeoutMs?: number | null;
    inputLines?: readonly string[];
    onPrompt?: (prompt: VariablePrompt) => Promise<string | undefined>;
    environment?: Record<string, string>;
    pass?: AccessPass;
  } = {}): Promise<CommandOutcome> {
    this.requireTrust();
    assertWorkspaceOpen(scope, 'The original project is no longer open. Run this command again from a current scope.');
    const controller = options.controller ?? new AbortController();
    const command = redactApmCommand(args);
    const started = Date.now();
    this.output.appendLine(`\n$ ${command} (${scope.label})`);
    return vscode.window.withProgress({
      location: options.location ?? vscode.ProgressLocation.Notification,
      title,
      cancellable: true
    }, async (progress, cancellation) => {
      const report = (message: string) => {
        (progress as { report?: (value: { message: string }) => void }).report?.({ message });
      };
      const elapsed = () => {
        const seconds = Math.max(0, Math.floor((Date.now() - started) / 1000));
        return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
      };
      report('Preparing authentication and environment…');
      const subscription = cancellation.onCancellationRequested(() => controller.abort());
      const pulse = () => {
        report(`Running for ${elapsed()} — waiting for APM output…`);
        heartbeat = setTimeout(pulse, 10_000);
        heartbeat.unref?.();
      };
      let heartbeat: ReturnType<typeof setTimeout> | undefined;
      heartbeat = setTimeout(pulse, 10_000);
      heartbeat.unref?.();
      const onOutput = (output: string) => {
        const latest = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean).at(-1);
        if (latest) report(`Running for ${elapsed()} — ${latest.length > 120 ? `${latest.slice(0, 117)}...` : latest}`);
      };
      try {
        report('Starting APM…');
        const result = await this.client(scope, controller.signal, options.pass, options.environment, onOutput).execute(args, {
          signal: controller.signal,
          timeoutMs: options.timeoutMs,
          ...(options.inputLines ? { inputLines: options.inputLines } : {}),
          ...(options.onPrompt ? { onPrompt: options.onPrompt } : {})
        });
        return commandOutcome(result, command, scope.label);
      } catch (error) {
        const partial = error instanceof ApmError ? error.result : undefined;
        if (controller.signal.aborted) {
          return commandOutcome(partial ?? { stdout: '', stderr: '', exitCode: -1 }, command, scope.label, {
            cancelled: true,
            error: error instanceof Error ? error.message : 'APM operation was cancelled. Partial changes may remain.'
          });
        }
        if (!(error instanceof ApmError) || !error.result) throw error;
        return commandOutcome(error.result, command, scope.label, {
          cancelled: controller.signal.aborted || /\bcancell?ed\b/i.test(error.message),
          error: error.message
        });
      } finally {
        if (heartbeat) clearTimeout(heartbeat);
        subscription.dispose();
      }
    });
  }
  private async executeInspection(scope: Scope, title: string, args: string[], environment?: Record<string, string>) {
    this.requireTrust();
    const capturedScope = { ...scope };
    const controller = new AbortController();
    const context: PanelContext = { mode: 'native', scope: capturedScope, controller, extra: {} };
    this.nativeOperations.add(context);
    try {
      return await this.executeCapturedCommand(capturedScope, title, args, {
        controller, timeoutMs: 5 * 60_000, environment
      });
    } finally { this.nativeOperations.delete(context); }
  }
  /** Loads `apm deps tree` into the package browser window instead of a text document, which would close a modal window. */
  private async loadDependencyTree(context: PanelContext, scope: Scope) {
    const key = scopeKey(scope), trees = context.dependencyTrees ??= new Map();
    const previous = trees.get(key);
    if (previous?.loading) return;
    trees.set(key, { ...previous, loading: true, error: undefined });
    this.send(context);
    let next = previous;
    try {
      const result = await this.executeInspection({ ...scope }, `Dependency tree — ${scope.label}`,
        ['deps', 'tree', ...(scope.kind === 'global' ? ['--global'] : [])]);
      if (result) {
        const output = inspectionOutput(result);
        next = {
          output, stdout: result.stdout, stderr: result.stderr, command: result.command,
          exitCode: result.exitCode, status: result.status, signature: this.installedSignature(key)
        };
        if (result.exitCode !== 0) next.error = `APM exited with code ${result.exitCode}. Open the report as text to review its output.`;
        else if (!output) next.error = 'APM returned an empty dependency report. Review APM Output.';
        else {
          try { next.root = parseDependencyTree(redact(result.stdout)); }
          catch (error) { next.error = `${error instanceof Error ? error.message : String(error)} Open the report as text to review its output.`; }
        }
      }
    } catch (error) {
      next = { error: redact(error instanceof Error ? error.message : String(error)) };
      throw error;
    } finally {
      if (next) trees.set(key, next); else trees.delete(key);
      if ([...this.panels.values()].includes(context)) this.send(context);
    }
  }
  private async showDependencyTreeText(context: PanelContext, scope: Scope) {
    const tree = context.dependencyTrees?.get(scopeKey(scope));
    if (tree?.output === undefined || tree.loading) { await this.refreshDependencyTree(scope); return; }
    const args = ['deps', 'tree', ...(scope.kind === 'global' ? ['--global'] : [])];
    await this.showTextResult(`Dependency tree — ${scope.label}`,
      `Exit code: ${tree.exitCode}\n\n${tree.output || 'APM exited without returning report text.'}`, {
      result: {
        stdout: tree.stdout ?? tree.output ?? '', stderr: tree.stderr ?? '', exitCode: tree.exitCode ?? 0,
        command: tree.command ?? redactApmCommand(args), scope: scope.label,
        status: tree.status === 'cancelled' ? 'cancelled' : tree.error ? 'failed' : tree.status ?? 'success'
      },
      replay: () => this.refreshDependencyTree({ ...scope })
    });
  }
  async refreshDependencyTree(capturedScope?: Scope) {
    const scope = { ...(capturedScope ?? this.scope()) };
    await this.showDependencyReport(scope, `Dependency tree — ${scope.label}`,
      ['deps', 'tree', ...(scope.kind === 'global' ? ['--global'] : [])], output => { parseDependencyTree(output); });
  }
  async explainDependency(target?: unknown, capturedScope?: Scope) {
    this.requireTrust();
    const scope = { ...(capturedScope ?? this.scope()) };
    let packageName = typeof target === 'string' ? target : undefined;
    if (!packageName) {
      packageName = await this.chooseInstalledIdentity(scope, `Explain APM dependency — ${scope.label}`,
        'Choose an installed dependency', `No installed dependencies are available in ${scope.label}.`);
      if (!packageName) return;
    }
    if (packageName.startsWith('-') || /[\s\0]/.test(packageName)) throw new Error('APM returned an invalid dependency identity.');
    const result = await this.executeInspection(scope, `Why ${packageName} is installed`, [
      'deps', 'why', ...(scope.kind === 'global' ? ['--global'] : []), packageName, '--json'
    ]);
    if (!result) return;
    if (result.exitCode !== 0) {
      await this.showTextResult(`Why ${packageName} is installed`, inspectionOutput(result), { result });
      throw commandFailure(result, `Dependency explanation failed: ${redact(result.stderr || result.stdout)}`);
    }
    let formatted: string;
    try { formatted = JSON.stringify(JSON.parse(result.stdout), null, 2); }
    catch {
      await this.showTextResult(`Why ${packageName} is installed`, inspectionOutput(result), { result, status: 'failed' });
      throw new Error('APM returned an invalid dependency explanation. Review the result document and APM Output.');
    }
    await this.showTextResult(`Why ${packageName} is installed`, formatted, {
      result, replay: () => this.explainDependency(packageName, { ...scope })
    });
  }
  async findDependencyFile(target?: unknown) {
    this.requireTrust();
    let uri = commandUri(target) ?? vscode.window.activeTextEditor?.document.uri;
    if (!uri) {
      const scope = await this.workflowScope(undefined, undefined, true);
      if (!scope) return;
      const selected = await vscode.window.showOpenDialog({
        title: 'Find the APM package that deployed a file',
        defaultUri: vscode.Uri.file(scope.path),
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: false
      });
      uri = selected?.[0];
    }
    if (!uri) return;
    if (uri.scheme !== 'file') throw new Error('Select a file from a filesystem workspace.');
    const scope = await this.workflowScope(uri, undefined, true);
    if (!scope) return;
    const path = await this.containedFilePath(scope, uri);
    const args = ['find', path, '--path', '--source'];
    const result = await this.executeInspection(scope, `Trace APM file ownership: ${path}`, args);
    if (!result) return;
    if (result.exitCode !== 0) {
      const output = redact(result.stderr || result.stdout).trim();
      const untracked = /\bnot tracked\b/i.test(output) || /\bunknown file\b/i.test(output);
      await this.showTextResult(`APM file ownership: ${path}`, inspectionOutput(result), {
        result, replay: () => this.findDependencyFile(uri)
      });
      if (untracked) throw new Error(`No installed APM package owns ${path}. Only files deployed by an installed package are tracked by APM.`);
      throw commandFailure(result,
        `APM could not trace this file: ${output || 'APM exited with code ' + result.exitCode + '.'}`);
    }
    const owner = redact(result.stdout).trim();
    const presentation = presentCommandOutput(owner);
    await this.showTextResult(`APM file ownership: ${path}`, owner, {
      result, summary: `APM found the owner: ${presentation.summary}`,
      replay: () => this.findDependencyFile(uri)
    });
    void vscode.window.showInformationMessage(`APM found the owner of ${path}: ${presentation.summary}`, 'Show Output')
      .then(choice => { if (choice) this.output.show(); });
  }
  private async showTextResult(title: string, content: string, options: {
    result?: ExecutionResult | CommandOutcome;
    command?: string;
    scope?: string;
    status?: CommandResultStatus;
    summary?: string;
    display?: string;
    replay?: () => Promise<unknown>;
  } = {}) {
    const result = options.result;
    const outcome = result && 'status' in result ? result : result
      ? commandOutcome(result, options.command ?? '', options.scope ?? '', { warning: options.status === 'warning' })
      : undefined;
    const formatted = outcome ? formatCommandResult({
      title,
      status: options.status ?? outcome.status,
      stdout: redact(outcome.stdout),
      stderr: redact(outcome.stderr),
      error: outcome.error ? redact(outcome.error) : undefined,
      exitCode: outcome.exitCode,
      command: outcome.command ? redact(outcome.command) : undefined,
      scope: outcome.scope ? redact(outcome.scope) : undefined,
      summary: options.summary ? redact(options.summary) : undefined,
      display: options.display ? redact(options.display) : undefined
    }) : formatCommandResult({
      title,
      status: options.status,
      stdout: redact(content),
      stderr: '',
      command: options.command ? redact(options.command) : undefined,
      scope: options.scope ? redact(options.scope) : undefined,
      summary: options.summary ? redact(options.summary) : undefined,
      display: options.display ? redact(options.display) : undefined
    });
    const uri = vscode.Uri.from({ scheme: 'apm-result', path: `/${title.replace(/[^a-zA-Z0-9._-]/g, '-')}.apm-result`, query: String(++this.resultId) });
    const key = uri.toString();
    const command = outcome?.command || options.command;
    this.results.set(key, formatted);
    this.resultPageActions.set(key, { ...(command ? { command } : {}), ...(options.replay ? { replay: options.replay } : {}) });
    this.updateResultPageContext(uri);
    await vscode.commands.executeCommand('vscode.openWith', uri, resultViewType, vscode.ViewColumn.Active);
  }
  resolveResultPage(document: vscode.CustomDocument, panel: vscode.WebviewPanel) {
    const key = document.uri.toString();
    const content = this.results.get(key);
    if (content === undefined) throw new Error('This APM result has expired. Run the action again.');
    panel.webview.options = { enableScripts: false, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'dist')] };
    panel.webview.html = resultHtml(panel.webview, this.context.extensionUri, content);
    if (panel.active) this.updateResultPageContext(document.uri);
    this.subscriptions.push(panel.onDidChangeViewState(() => this.resultViewStateChanged(key, panel.active, document.uri)));
  }
  private resultViewStateChanged(key: string, active: boolean, uri: vscode.Uri) {
    if (active) this.updateResultPageContext(uri);
    else if (this.activeResultKey === key) this.updateResultPageContext(this.activeResultUri());
  }
  disposeResult(uri: vscode.Uri) {
    const key = uri.toString();
    this.results.delete(key);
    this.resultPageActions.delete(key);
    if (this.activeResultKey === key) this.updateResultPageContext();
  }
  private updateResultPageContext(uri?: vscode.Uri) {
    this.activeResultKey = uri?.toString();
    const actions = this.activeResultKey ? this.resultPageActions.get(this.activeResultKey) : undefined;
    void vscode.commands.executeCommand('setContext', 'apm.resultActive', !!this.activeResultKey);
    void vscode.commands.executeCommand('setContext', 'apm.resultHasCommand', !!actions?.command);
    void vscode.commands.executeCommand('setContext', 'apm.resultCanReplay', !!actions?.replay);
  }
  private resultPage(target?: unknown) {
    const candidate = Array.isArray(target) ? target[0] : target;
    const uri = candidate instanceof vscode.Uri ? candidate
      : vscode.window.activeTextEditor?.document.uri.scheme === 'apm-result' ? vscode.window.activeTextEditor.document.uri
        : this.activeResultUri();
    const key = uri?.scheme === 'apm-result' ? uri.toString() : undefined;
    const content = key ? this.results.get(key) : undefined;
    if (!key || content === undefined) throw new Error('Open an APM result page first.');
    return { key, content, actions: this.resultPageActions.get(key) };
  }
  private activeResultUri() {
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    return input instanceof vscode.TabInputCustom && input.viewType === resultViewType ? input.uri : undefined;
  }
  async copyResult(target?: unknown) {
    const result = this.resultPage(target);
    await vscode.env.clipboard.writeText(result.content);
    void vscode.window.showInformationMessage('Copied the redacted APM result.');
  }
  async copyResultCommand(target?: unknown) {
    const command = this.resultPage(target).actions?.command;
    if (!command) throw new Error('This APM result did not record a command.');
    await vscode.env.clipboard.writeText(command);
    void vscode.window.showInformationMessage('Copied the APM command.');
  }
  async rerunResult(target?: unknown) {
    const replay = this.resultPage(target).actions?.replay;
    if (!replay) throw new Error('This APM result cannot be safely rerun. Run the original workflow again.');
    await replay();
  }
  private showContextResult(title: string, content: string, context: PanelContext, options: {
    summary?: string;
    display?: string;
    status?: CommandResultStatus;
    replay?: () => Promise<unknown>;
  } = {}) {
    return this.showTextResult(title, content, {
      ...options,
      ...(context.commandResult ? { result: context.commandResult } : {})
    });
  }
  private setContextCommandStatus(context: PanelContext, status: CommandResultStatus) {
    if (context.commandResult) context.commandResult.status = status;
  }
  private async completeContextResult(
    title: string, content: string, context: PanelContext, notification: string, action?: string
  ) {
    await this.showContextResult(title, content, context);
    if (context.extra.error) throw new Error(context.extra.error);
    const choice = action
      ? vscode.window.showInformationMessage(notification, action)
      : vscode.window.showInformationMessage(notification);
    if (action) void Promise.resolve(choice).then(selected => { if (selected === action) this.output.show(); });
  }
  private async showPackageOutcome(context: PanelContext, result: ActionResult) {
    if (context.commandResult && (result.status === 'failed' || result.status === 'cancelled')) {
      await this.showContextResult(result.title, inspectionOutput(context.commandResult), context, {
        summary: result.summary
      });
    }
  }
  private installPackagePickerTitle(preview: boolean, development: boolean): string {
    if (development) return 'Install APM development dependency';
    if (preview) return 'Preview package installation';
    return 'Install APM package';
  }
  private async choosePackageInstallItem(
    scope: Scope, catalog: { items: PackageItem[] } | undefined, initialSource: string | undefined,
    preview: boolean, development: boolean
  ): Promise<PackageItem | undefined> {
    let item: PackageItem | undefined;
    if (initialSource === undefined) {
      const choices = [
        { label: '$(edit) Enter plugin or package source...', description: 'Repository or direct source', item: undefined as PackageItem | undefined },
        ...(catalog?.items ?? []).map(item => ({ label: item.name, description: item.marketplace ?? item.source, detail: item.description, item }))
      ];
      const picked = await vscode.window.showQuickPick(choices, { title: this.installPackagePickerTitle(preview, development),
        placeHolder: `Choose a package for ${scope.label}`, matchOnDescription: true, matchOnDetail: true });
      if (!picked) return;
      item = picked.item;
    }
    if (!item) {
      const source = await vscode.window.showInputBox({ title: 'Install APM package',
        prompt: 'Plugin or package source, for example owner/repository or package@marketplace',
        ...(initialSource !== undefined ? { value: initialSource } : {}),
        validateInput: packageSourceValidationError });
      if (source === undefined) return;
      item = { id: source, name: source, source, marketplace: '', version: '', installed: false };
    }
    return item;
  }
  private async completePackageInstall(
    scope: Scope, item: PackageItem, marketplaces: Marketplace[] | undefined, preview: boolean, development: boolean,
    refreshInstalledPackage: boolean
  ) {
    const context: PanelContext = { mode: 'details', scope, ...(marketplaces ? { marketplaces } : {}), item, extra: {} };
    this.nativeOperations.add(context);
    try {
      let action: PackageAction = 'install';
      if (preview) action = 'previewInstall';
      if (development) action = 'installDev';
      await this.packageAction(action, context, true);
    } finally {
      this.nativeOperations.delete(context);
    }
    const result = context.extra.actionResult;
    if (!result) return;
    if (result.status === 'failed') {
      await this.showPackageOutcome(context, result);
      return;
    }
    if (result.status === 'cancelled') {
      await this.showPackageOutcome(context, result);
      void vscode.window.showInformationMessage(`APM installation cancelled in ${scope.label}. Partial changes may remain.`, 'Show Output').then(choice => {
        if (choice) this.output.show();
      });
      return;
    }
    if (result.preview) {
      await this.showContextResult(`Installation preview for ${item.name}`, result.output ?? result.summary ?? '', context, {
        summary: result.summary
      });
      return;
    }
    void vscode.window.showInformationMessage(`${item.name} installed in ${scope.label}.`, 'Open Package').then(choice => {
      if (!choice) return;
      const openPackage = refreshInstalledPackage ? this.openInstalledPackageDetails(item, scope) : this.openPackageDetails(context.item ?? item, scope);
      void openPackage.catch(error => this.report(error));
    });
  }
  private async openInstalledPackageDetails(item: PackageItem, scope: Scope) {
    const installed = await this.client(scope).getInstalled(scope);
    const identity = packageIdentity(item, item, true);
    const refreshed = findInstalledPackage({ ...item, scope }, installed) ??
      installed.find(candidate => packageIdentity(candidate, candidate, false).toLowerCase() === identity.toLowerCase());
    if (!refreshed) throw new Error(`Could not find ${item.name} in the refreshed ${scope.label} installation. Refresh and retry.`);
    await this.openPackageDetails(refreshed, scope);
  }
  /** `fixed` installs into `capturedScope` without asking for a destination. */
  async installPackage(capturedScope?: Scope, preview = false, fixed = false, development = false, initialSource?: string) {
    const scope = fixed && capturedScope ? capturedScope : await this.installScope(capturedScope);
    if (!scope) return;
    const catalog = initialSource === undefined ? await this.installCatalog(scope) : undefined;
    const item = await this.choosePackageInstallItem(scope, catalog, initialSource, preview, development);
    if (!item) return;
    await this.completePackageInstall(scope, item, catalog?.marketplaces, preview, development, initialSource !== undefined);
  }
  async installPackageFromUri(uri: vscode.Uri) {
    this.requireTrust();
    const source = packageSourceFromUri(uri, this.context.extension.id);
    await this.installPackage(undefined, false, false, false, source);
  }
  private async installCatalog(scope: Scope): Promise<{ items: PackageItem[]; marketplaces: Marketplace[]; installed: PackageItem[] }> {
    if (this.refreshing) await this.refreshing;
    if (scopeKey(scope) === this.state.scopeKey) return {
      items: this.state.catalog.filter(item => !item.metadata?.stale), marketplaces: this.state.marketplaces,
      installed: this.state.installed.filter(item => inScope(item, scope))
    };
    const client = this.client(scope);
    const globalClient = this.client(this.globalScope());
    return this.serialize('apm-mutations', async () => {
      const registered = await (globalClient.getCommandMarketplaces?.(['marketplace', 'list']) ?? globalClient.getMarketplaces());
      const marketplaces = scope.kind === 'global' ? registered :
        mergeProjectMarketplaces(registered, await readProjectMarketplaces(scope.path, client.home));
      const [catalog, scanned] = await Promise.all([
        this.refreshCatalog(marketplace => marketplace.projectDeclared ? client : globalClient,
          marketplaces, undefined, false), client.getInstalled(scope)
      ]);
      if (catalog.errors.length) {
        this.output.appendLine(`\nCatalog for ${scope.label}:\n${catalog.errors.join('\n')}`);
        void vscode.window.showWarningMessage(`Some marketplaces could not be loaded for ${scope.label}. Review APM Output.`, 'Show APM Output')
          .then(choice => { if (choice) this.output.show(); });
      }
      const installed = enrichInstalled(scanned, scope, catalog.items, marketplaces);
      return { items: withInstallations(catalog.items.filter(item => !item.metadata?.stale), installed), marketplaces, installed };
    });
  }
  async installMcpServer() {
    await this.mcpManager.run('add');
  }
  async restoreDependencies(frozen: boolean, capturedScope?: Scope) {
    this.requireTrust();
    let scope = capturedScope && { ...capturedScope };
    if (!scope) {
      const candidates = (await Promise.all(this.state.scopes.map(async candidate =>
        await hasProjectManifest(candidate.path) ? candidate : undefined))).filter((candidate): candidate is Scope => !!candidate);
      if (!candidates.length) throw new Error('No project or user apm.yml is available to restore.');
      const picked = await vscode.window.showQuickPick(candidates.map(candidate => ({
        label: scopeLabel(candidate), description: candidate.path,
        detail: `${this.hostLabel()}${scopeKey(candidate) === this.state.scopeKey ? ' — Current scope' : ''}`, scope: candidate
      })), { title: frozen ? 'Frozen dependency restore: destination' : 'Dependency restore: destination',
        placeHolder: 'Choose the manifest whose dependencies APM should restore' });
      if (!picked) return;
      scope = { ...picked.scope };
    }
    this.assertMutationScope(scope);
    if (!await hasProjectManifest(scope.path)) throw new Error(`${scope.label} has no apm.yml to restore.`);
    const descriptor = descriptors.find(command => command.id === 'install');
    if (!descriptor) throw new Error('The APM install command is unavailable.');
    const options = { '--frozen': frozen, ...(scope.kind === 'global' ? { '--global': true } : {}) };
    const flags = [frozen ? '--frozen' : '--no-frozen', ...(scope.kind === 'global' ? ['--global'] : [])];
    if (!await this.client(scope).supports(descriptor.command, flags)) {
      throw new Error(`This APM CLI cannot restore dependencies with ${flags.join(' ')}. Upgrade APM.`);
    }
    const args = buildCommandArguments(descriptor, {}, options);
    const title = `${frozen ? 'Frozen dependency restore' : 'Dependency restore'} — ${scope.label}`;
    const answer = await vscode.window.showWarningMessage(
      `${title}? Host: ${this.hostLabel()}. ${redactApmCommand(args)} may download dependencies, change manifests and deployed files, update agent configurations, and execute trusted lifecycle scripts. Only proceed for sources you trust.`,
      'Restore');
    if (answer !== 'Restore') return;
    this.assertMutationScope(scope);
    if (!await hasProjectManifest(scope.path)) throw new Error(`${scope.label} no longer has an apm.yml. Refresh and retry.`);
    const result = await this.executeMutation(scope, title, args, true);
    await this.showTextResult(title, `Exit code: ${result.exitCode}\n\n${inspectionOutput(result)}`, { result });
    if (result.status === 'cancelled') throw new Error(result.error ?? `${title} was cancelled. Partial changes may remain.`);
    if (result.status === 'failed' && result.exitCode === 0) {
      throw new Error(result.error ?? `${title} failed. Review the result document and APM Output.`);
    }
    if (result.exitCode !== 0) throw new Error(`${title} failed. Review the result document and APM Output.`);
    void vscode.window.showInformationMessage(`${title} completed.`);
  }
  private assertMutationScope(scope: Scope) {
    assertWorkspaceOpen(scope, 'The original project is no longer open. Reopen it and retry.');
  }
  private assertManagementProject(key?: string) {
    if (key === undefined) return;
    const project = this.marketplaceProject();
    if (!project || scopeKey(project) !== key) throw new Error('The selected project changed. Refresh and retry this action.');
    this.assertMutationScope(project);
  }
  private mcpCheckRow(scopeName: McpScope, target: Scope, name: string) {
    if (scopeName === 'project' && scopeKey(this.marketplaceProject() ?? this.globalScope()) !== scopeKey(target)) return undefined;
    return (scopeName === 'global' ? this.state.mcpConfig?.global : this.state.mcpConfig?.project)?.servers.find(server => server.name === name);
  }
  private updateMcpCheck(row: McpServerRow | undefined, action: 'check' | 'test', result: McpCheckResult) {
    if (row) row[action] = result;
    this.broadcast();
  }
  private async checkMcp(scopeName: McpScope, name: string, action: 'check' | 'test', projectKey?: string) {
    this.requireTrust();
    this.assertManagementProject(projectKey);
    const scope = scopeName === 'global' ? this.globalScope() : this.marketplaceProject();
    if (!scope) throw new Error('Open the original project and retry.');
    const target = { ...scope };
    const row = () => this.mcpCheckRow(scopeName, target, name);
    if (!row()) throw new Error('This MCP server is no longer available. Refresh and retry.');
    const key = `${scopeKey(target)}:${name}`;
    if (this.mcpCheckKeys.has(key)) throw new Error('A check for this MCP server is already running.');
    const readConfiguration = async () => {
      if (this.disposed) throw new Error('The extension is shutting down. Retry after it restarts.');
      this.requireTrust();
      this.assertManagementProject(projectKey);
      this.assertMutationScope(target);
      const [manifest, lockfile] = await Promise.all([
        readOptional(join(target.path, 'apm.yml')), readOptional(join(target.path, 'apm.lock.yaml'))
      ]);
      if (this.disposed) throw new Error('The extension is shutting down. Retry after it restarts.');
      this.requireTrust();
      this.assertManagementProject(projectKey);
      this.assertMutationScope(target);
      let config: Record<string, unknown>;
      try { config = mcpServerConfiguration(manifest, lockfile, name); }
      catch { throw new Error('Cannot read this MCP server configuration. Check the manifest and lockfile, then refresh.'); }
      return { manifest, lockfile, config };
    };
    this.mcpCheckKeys.add(key);
    try {
      const original = await readConfiguration();
      if (action === 'test') {
        const answer = await vscode.window.showWarningMessage(
          `Test MCP server "${name}" in ${target.label}? Host: ${this.hostLabel()}. This may start the configured command, access local files, and connect to the network. Only test servers you trust.`, 'Test Server');
        if (answer !== 'Test Server') return;
        const current = await readConfiguration();
        if (current.manifest !== original.manifest || current.lockfile !== original.lockfile) throw new Error('The MCP configuration changed. Refresh and retry.');
      }
      const currentRow = row();
      if (!currentRow) throw new Error('This MCP server is no longer available. Refresh and retry.');
      currentRow[action] = { status: 'running', details: [] };
      this.broadcast();
      const controller = new AbortController();
      this.mcpChecks.add(controller);
      try {
        const result = await vscode.window.withProgress({
          location: vscode.ProgressLocation.Notification, title: `${action === 'test' ? 'Testing' : 'Checking'} MCP server ${name}`, cancellable: true
        }, async (_progress, token) => {
          const listener = token.onCancellationRequested(() => controller.abort());
          if (token.isCancellationRequested) controller.abort();
          const operation = action === 'test'
            ? testMcpServer(original.config, target.path, controller.signal)
            : checkMcpServer(original.config, target.path, controller.signal);
          this.mcpCheckOperations.add(operation);
          try {
            return await operation;
          } finally { this.mcpCheckOperations.delete(operation); listener.dispose(); }
        });
        const current = await readConfiguration();
        if (current.manifest !== original.manifest || current.lockfile !== original.lockfile) throw new Error('The MCP configuration changed during the check. Refresh and retry.');
        this.updateMcpCheck(row(), action, result);
      } catch (error) {
        if (!this.disposed) this.updateMcpCheck(row(), action, { status: 'failed', details: ['The check did not complete. Review the notification and retry.'] });
        throw error;
      } finally { this.mcpChecks.delete(controller); }
    } finally { this.mcpCheckKeys.delete(key); }
  }
  /** Runs a confirmed APM mutation outside a page, asking for values APM requests, then refreshes the changed scope. */
  private async executeMutation(scope: Scope, title: string, args: string[], requireManifest = false, beforeExecute?: () => Promise<void>): Promise<CommandOutcome> {
    this.requireTrust();
    const controller = new AbortController();
    const operation: PanelContext = { mode: 'native', scope, extra: {}, controller };
    this.nativeOperations.add(operation);
    try {
      if (beforeExecute) await this.settingsSync.settled();
      return await this.serialize('apm-mutations', async () => {
        this.requireTrust();
        this.assertMutationScope(scope);
        if (requireManifest && !await hasProjectManifest(scope.path)) throw new Error(`${scope.label} no longer has an apm.yml. Refresh and retry.`);
        this.assertMutationScope(scope);
        await beforeExecute?.();
        this.assertMutationScope(scope);
        return this.executeCapturedCommand(scope, title, args, {
          controller, timeoutMs: 30 * 60_000, onPrompt: prompt => this.askVariable(prompt)
        });
      });
    } finally {
      this.nativeOperations.delete(operation);
      this.diagnostics.clear();
      if (this.refreshing) await this.refreshing;
      this.updateSnapshots.delete(scopeKey(scope));
      await this.refresh();
    }
  }
  /** Resolves a package browser group's scope; a workspace destination must already have an apm.yml. */
  private async installDestination(key: string): Promise<Scope> {
    this.requireTrust();
    const scope = this.state.scopes.find(candidate => scopeKey(candidate) === key);
    if (!scope) throw new Error('That installation scope is no longer open. Refresh and retry.');
    if (scope.kind === 'workspace' && !await hasProjectManifest(scope.path)) throw new Error(`${scope.label} has no apm.yml. Initialize an APM project first.`);
    return { ...scope };
  }
  private async installScope(preferred = this.scope()): Promise<Scope | undefined> {
    this.requireTrust();
    const candidates = this.state.scopes.filter(scope => scope.kind === 'workspace');
    const workspaces = (await Promise.all(candidates.map(async scope => ({
      scope, present: await hasProjectManifest(scope.path)
    })))).filter(entry => entry.present).map(entry => entry.scope);
    const preferredWorkspace = workspaces.find(scope => isSameScope(scope, preferred)) ?? workspaces[0];
    const defaultScope = preferredWorkspace ?? this.globalScope();
    const scopes = [defaultScope, ...[...workspaces, this.globalScope()].filter(scope => !isSameScope(scope, defaultScope))];
    const picked = await vscode.window.showQuickPick(scopes.map(scope => ({
      label: scopeLabel(scope),
      description: isSameScope(scope, defaultScope) ? 'Default' : undefined,
      detail: `${scope.path} — ${this.hostLabel()}`, scope
    })), { title: 'Install APM package: destination', placeHolder: 'Choose project or user installation' });
    return picked ? { ...picked.scope } : undefined;
  }
  private async runProjectScript(scope: Scope) {
    const uri = vscode.Uri.file(scope.path), settings = vscode.workspace.getConfiguration('apm', uri);
    if (!settings.get<boolean>('tasks.includeScripts', false)) throw new Error('Enable apm.tasks.includeScripts in Settings to run project scripts. Scripts execute project-defined commands.');
    const text = await readProjectManifest(scope.path);
    if (text === undefined) throw new Error('This project has no apm.yml. Initialize it before running scripts.');
    const document = parseDocument(text);
    if (document.errors.length) throw new Error(`Cannot read APM scripts: ${document.errors[0].message}`);
    const manifest: unknown = document.toJS(), scripts = record(manifest) && record(manifest.scripts) ? manifest.scripts : {};
    const choices = Object.entries(scripts).filter((entry): entry is [string, string] => typeof entry[1] === 'string').map(([label, script]) => ({ label, description: redact(script) }));
    if (!choices.length) throw new Error('No named scripts are declared in apm.yml.');
    const picked = await vscode.window.showQuickPick(choices, { title: 'Run APM project script', placeHolder: 'Choose a manifest script' });
    if (!picked) return;
    const task = (await vscode.tasks.fetchTasks({ type: 'apm' })).find(task => task.definition.workflow === 'script' &&
      task.definition.script === picked.label && typeof task.scope !== 'number' && task.scope?.uri.fsPath === scope.path);
    if (!task) throw new Error('The selected script task is no longer available. Review apm.yml and try again.');
    await vscode.tasks.executeTask(task);
  }
  async findDependency(dependency: string, uri?: vscode.Uri) {
    this.requireTrust();
    const folder = uri && vscode.workspace.getWorkspaceFolder(uri);
    const scope = folder ? { kind: 'workspace' as const, label: folder.name, path: folder.uri.fsPath } : { ...this.scope() };
    const installed = scopeKey(scope) === this.state.scopeKey
      ? this.state.installed.filter(item => !item.scope || isSameScope(item.scope, scope))
      : await this.client(scope).getInstalled(scope);
    const item = [...installed, ...this.state.catalog].find(item => item.name === dependency || item.source === dependency ||
      item.metadata?.cliIdentity === dependency || item.metadata?.installExpression === dependency);
    if (item) await this.openPackageDetails(item, scope);
    else {
      const args = ['view', dependency];
      const result = await this.executeInspection(scope, `Inspect APM package: ${dependency}`, args);
      if (!result) return;
      if (result.exitCode !== 0) {
        await this.showTextResult(`Package: ${dependency}`, inspectionOutput(result), { result });
      }
      if (result.exitCode !== 0) {
        throw commandFailure(result, redact(result.stderr || result.stdout || 'Could not inspect this dependency.'));
      }
      await this.showTextResult(`Package: ${dependency}`, result.stdout, {
        result
      });
    }
  }
  async showTargets(context = this.sidebar, uri?: vscode.Uri) {
    const scope = await this.workflowScope(uri, context?.scope, true);
    if (!scope) return;
    const client = this.client(scope);
    if (!await client.supports(['targets'], ['--json'])) throw new Error('This APM CLI cannot report targets as JSON. Upgrade APM.');
    const result = await this.executeInspection(scope, `Discover APM targets — ${scope.label}`, ['targets', '--json']);
    if (!result) return;
    if (result.exitCode !== 0) {
      await this.showTextResult(`APM deployment targets — ${scope.label}`, inspectionOutput(result), { result });
      throw commandFailure(result, `Target discovery failed: ${redact(result.stderr || result.stdout)}`);
    }
    let targets: ResolvedTarget[];
    try { targets = resolvedTargets(result.stdout); }
    catch (error) {
      await this.showTextResult(`APM deployment targets — ${scope.label}`, inspectionOutput(result), {
        result, status: 'failed'
      });
      throw error;
    }
    const picked = await vscode.window.showQuickPick(targets.map(target => ({
      label: target.target, description: target.status,
      detail: [target.source, target.deployDir, target.needs].filter(Boolean).join(' — '), target
    })), { title: `APM deployment targets — ${scope.label}`, placeHolder: 'Select a target to locate its project configuration' });
    if (!picked) return;
    await this.configureTargets({ mode: 'native', scope, extra: {} });
  }
  private async configureTargets(context: PanelContext) {
    this.requireTrust();
    const scope = this.scope(context);
    if (scope.kind !== 'workspace') throw new Error('Open a workspace folder to configure project targets.');
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(projectManifestPath(scope.path)));
    const editor = await vscode.window.showTextDocument(document);
    const offset = document.getText().search(/^targets?:/m);
    if (offset >= 0) { const position = document.positionAt(offset); editor.selection = new vscode.Selection(position, position); editor.revealRange(new vscode.Range(position, position)); }
  }
  private async openTarget(target: string, context: PanelContext) {
    this.requireTrust();
    const row = context.extra.targets?.find(row => row.target === target);
    if (!row?.deployDir) throw new Error('This target has no deployment directory. Refresh targets.');
    const actual = await resolveContained(this.scope(context).path, row.deployDir);
    if (!actual) throw new Error('The deployment directory does not exist yet. Install or compile for this target first.');
    await vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(actual));
  }
  updateFilterContext() {
    const tokens = filterTokens(this.search);
    const keys: Record<string, unknown> = {
      'apm.filter.installed': tokens.installed, 'apm.filter.updates': tokens.updates, 'apm.filter.dependencies': tokens.dependencies, 'apm.filter.sort': tokens.sort,
      'apm.filter.marketplace': tokens.marketplace, 'apm.filter.scopeKind': tokens.scope
    };
    for (const section of ['catalog', 'installed', 'updates'] as const) keys[`apm.views.${section}`] = !this.state.hiddenSections?.includes(section);
    for (const [key, value] of Object.entries(keys)) void vscode.commands.executeCommand('setContext', key, value);
  }
  async toggleSection(section: PackageSection) {
    const hidden = this.state.hiddenSections ?? [];
    const next = hidden.includes(section) ? hidden.filter(value => value !== section) : [...hidden, section];
    await this.context.workspaceState.update('hiddenSections', next);
    this.state.hiddenSections = next;
    this.updateFilterContext();
    this.broadcast();
  }
  private setSearch(search: string) {
    this.search = normalizeScopeTokens(search); this.updateFilterContext();
    void Promise.resolve(this.context.workspaceState.update('browserSearch', this.search)).catch(error => this.report(error));
    if (this.sidebar) void this.sidebar.webview?.postMessage({ type: 'setSearch', search: this.search });
    this.broadcast();
  }
  toggleStatus(status: '@installed' | '@updates' | '@dependencies') {
    const tokens = filterTokens(this.search), on = status === '@installed' ? tokens.installed : status === '@updates' ? tokens.updates : tokens.dependencies;
    this.setSearch(withStatus(this.search, on ? '' : status));
  }
  sortBy(order: Ordering) { this.setSearch(withToken(this.search, '@sort:', order === 'name' ? '' : order)); }
  async chooseMarketplace(all = false) {
    let name = '';
    if (!all) {
      const current = filterTokens(this.search).marketplace;
      const picked = await vscode.window.showQuickPick(
        [{ label: 'All marketplaces', name: '' }, ...this.state.marketplaces.map(m => ({ label: m.name, description: redact(m.source), name: m.name }))]
          .map(item => ({ ...item, picked: item.name === current, detail: item.name === current ? 'Current filter' : undefined })),
        { title: 'Filter by Marketplace', placeHolder: 'Show packages from this marketplace' });
      if (!picked) return;
      name = picked.name;
    }
    this.setSearch(withToken(this.search, '@marketplace:', name));
  }
  async chooseScope(kind: 'workspace' | 'global' | '') {
    let target: Scope | undefined;
    if (kind === 'workspace') {
      const folders = this.state.scopes.filter(s => s.kind === 'workspace');
      if (!folders.length) { void vscode.window.showInformationMessage('Open a project folder to manage project packages.'); return; }
      target = folders.length === 1 ? folders[0] : (await vscode.window.showQuickPick(
        folders.map(f => ({ label: f.label, description: f.path, detail: scopeKey(f) === this.state.scopeKey ? 'Current scope' : undefined, scope: f })),
        { title: 'Select Project Folder', placeHolder: 'Show and install packages for this project' }))?.scope;
    }
    if (target && scopeKey(target) !== this.state.scopeKey) await this.selectScope(scopeKey(target));
    const selected = filterTokens(this.search).scope === kind;
    this.setSearch(withToken(this.search, '@scope:', selected || kind === ''
      ? '' : kind === 'workspace' ? 'project' : 'user'));
  }
  private async selectScope(key: string) {
    this.epoch++; this.refreshController?.abort(); if (this.refreshing) this.refreshAgain = true;
    this.state.scopeKey = key; this.state.catalog = []; this.state.installed = []; this.state.checkedAt = undefined;
    this.state.projectPresent = undefined;
    this.state.marketplaceConfig = undefined; this.state.mcpConfig = undefined;
    if (this.sidebar) this.sidebar.extra.targets = undefined;
    await this.context.workspaceState.update('scopeKey', key);
    this.updateFilterContext();
    await this.refresh();
  }
  private async openDetails(id: string, key?: string, gallery?: PanelContext) {
    this.requireTrust();
    const scope = key ? this.state.scopes.find(scope => scopeKey(scope) === key) : this.scope();
    if (!scope) throw new Error('This package scope is no longer available.');
    const catalog = this.state.catalog.find(item => item.id === id);
    const listed = (key ? this.state.installed.find(item => item.id === id && inScope(item, scope)) : undefined)
      ?? catalog ?? this.state.installed.find(item => item.id === id);
    if (!listed) throw new Error('Package is no longer available. Refresh and retry.');
    const item = findInstalledPackage({ ...listed, scope }, this.state.installed)
      ?? (key ? undefined : findInstalledPackage({ ...listed, scope: undefined }, this.state.installed))
      ?? (catalog ? { ...catalog, scope, installed: false, updateStatus: undefined, latestVersion: undefined, updateStale: undefined } : undefined);
    if (!item) throw new Error('Package is no longer available. Refresh and retry.');
    if (gallery) await this.showGalleryDetails(gallery, item, { ...(item.scope ?? scope) });
    else await this.openPackageDetails(item, { ...(item.scope ?? scope) });
  }
  private async showGalleryDetails(context: PanelContext, item: PackageItem, scope: Scope) {
    if (context.controller) throw new Error('Another action is already running on this page. Wait for it or cancel it.');
    this.resetPackagePage(context, 'details');
    context.scope = scope; context.item = item;
    await this.loadDetails(context);
  }
  private showPackageList(context: PanelContext) {
    if (!context.gallery || context.mode !== 'details') return;
    if (context.controller) throw new Error('Another action is already running on this page. Wait for it or cancel it.');
    this.resetPackagePage(context, 'gallery');
    this.send(context);
  }
  private resetPackagePage(context: PanelContext, mode: 'gallery' | 'details') {
    this.invalidateDetails(context);
    context.detailsController = undefined;
    Object.assign(context, { mode, scope: undefined, marketplaces: undefined, item: undefined, extra: {}, navigation: undefined, retry: undefined, forceUpdate: undefined,
      preview: undefined, refreshError: undefined, authenticationRepository: undefined, marketplaceRegistration: undefined,
      authorizationUrl: undefined });
    this.updatePackageDetailsContext();
  }
  private async openPackageDetails(item: PackageItem, scope: Scope) {
    this.requireTrust();
    const key = 'details';
    let entry = this.panels.get(key);
    if (entry?.controller) throw new Error('Another action is already running on this page. Wait for it or cancel it.');
    if (!entry) {
      const panel = vscode.window.createWebviewPanel('apm.details', `APM: ${item.name}`, vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true });
      panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'apm.svg');
      entry = this.attach(panel.webview, 'details', panel);
      this.panels.set(key, entry);
      const panelEntry = entry;
      panel.onDidDispose(() => this.forgetPanel(key, panelEntry));
    }
    this.resetPackagePage(entry, 'details');
    entry.scope = scope; entry.item = item;
    if (entry.panel) entry.panel.title = `APM: ${item.name}`;
    entry.panel?.reveal();
    this.updatePackageDetailsContext();
    await this.loadDetails(entry);
    return entry;
  }
  private checkedInstalledIdentity(item: PackageItem) {
    const identity = packageIdentity(item, item, false);
    if (!identity || identity.startsWith('-') || /[\s\0]/.test(identity)) {
      throw new Error('APM returned an invalid dependency identity.');
    }
    return identity;
  }
  private async loadDetails(entry: PanelContext) {
    const item = entry.item!, scope = this.scope(entry);
    entry.detailsController?.abort();
    const controller = entry.detailsController = new AbortController();
    const request = entry.detailsRequest = (entry.detailsRequest ?? 0) + 1;
    entry.extra = { ...entry.extra, busy: true, error: undefined, details: undefined, readmeHtml: undefined, readmeImagesBlocked: undefined };
    this.send(entry);
    try {
      const details = await this.client(scope, controller.signal).getDetails(item, scope);
      if (request !== entry.detailsRequest) return;
      const groups = details.contents as ContentGroup[] | undefined;
      const navigation = typeof details.localContentRoot === 'string' && Array.isArray(groups)
        ? await contentNavigation(details.localContentRoot, groups, item.installed,
          typeof item.metadata?.deployedSkillPath === 'string' || Array.isArray(item.metadata?.deployedPackagePaths)) : new Map();
      delete details.localContentRoot;
      if (request !== entry.detailsRequest) return;
      entry.navigation = navigation;
      entry.extra.details = safePayload(details) as Record<string, unknown>;
      if (typeof entry.extra.details.readme === 'string') this.setReadme(entry, entry.extra.details.readme);
    } catch (error) { if (request === entry.detailsRequest) this.report(error, entry); }
    finally {
      if (request === entry.detailsRequest) {
        entry.detailsController = undefined; entry.extra.busy = false; this.send(entry);
      }
    }
  }
  private setReadme(entry: PanelContext, text: string) {
    entry.extra.readmeHtml = this.renderReadme(entry, text);
  }
  /** Sanitizes README Markdown, records blocked images for the page, and explains blocking once per session. */
  private renderReadme(entry: PanelContext, text: string): string {
    const rendered = renderMarkdown(text, this.allowRemoteImages());
    entry.extra.readmeImagesBlocked = rendered.blockedImages;
    if (rendered.blockedImages.https && !this.readmeNotices.has('https')) {
      this.readmeNotices.add('https');
      void vscode.window.showInformationMessage('Remote README images are blocked for privacy. Allow HTTPS images in VS Code Settings if you trust their hosts.', 'Open Image Settings').then(choice => {
        if (choice === 'Open Image Settings') void Promise.resolve(openSettings('apm.allowRemoteImages')).catch(error => this.report(error, entry));
      });
    }
    if (rendered.blockedImages.insecure && !this.readmeNotices.has('insecure')) {
      this.readmeNotices.add('insecure');
      void vscode.window.showWarningMessage('README images with insecure HTTP or protocol-relative URLs are blocked.');
    }
    return rendered.html;
  }
  /** Opens anonymous registry details or search results in the package browser, as APM would resolve the registry for `scope`. */
  private async openMcpPage(scope: Scope, page: { name: string } | { query: string }) {
    const mcpScope: McpScope = scope.kind === 'global' ? 'global' : 'project';
    const projectKey = scope.kind === 'workspace' ? scopeKey(scope) : undefined;
    this.assertManagementProject(projectKey);
    const context = this.packageBrowserContext();
    if (context?.panel) {
      context.pendingMcp = undefined;
      if (context.mode === 'details') this.showPackageList(context);
      context.panel.reveal();
      await context.webview?.postMessage({ type: 'showSection', section: 'mcp' });
      this.assertManagementProject(projectKey);
      await this.showMcpPage(context, { scope: mcpScope, ...(projectKey ? { projectKey } : {}), ...page });
      return;
    }
    this.pendingMcp = { scope: mcpScope, ...(projectKey ? { projectKey } : {}), ...page };
    try { await this.openPackageBrowser('mcp'); }
    catch (error) {
      this.pendingMcp = undefined;
      throw error;
    }
  }
  private async showMcpPage(context: PanelContext, page: PendingMcpPage) {
    if ('name' in page) await this.showMcpDetails(context, page.scope, page.name, page.projectKey, false, true);
    else await this.searchMcpRegistry(context, 'search', page.query, page.projectKey);
  }
  private invalidateMcpSearch(context: PanelContext) {
    context.pageGeneration = (context.pageGeneration ?? 0) + 1;
    context.mcpSearchRequest = (context.mcpSearchRequest ?? 0) + 1;
    context.mcpSearchController?.abort();
    context.mcpSearchController = undefined;
  }
  /** Leaves MCP details and search results, returning to the MCP servers list. */
  private closeMcpPages(context: PanelContext) {
    if (context.extra.mcpDetail) this.closeMcpDetails(context);
    this.invalidateMcpSearch(context);
    context.mcpSearchCursor = undefined;
    context.extra = { ...context.extra, mcpSearch: undefined };
    if (context.mode === 'details') this.showPackageList(context);
    else this.send(context);
  }
  /** Searches the registry APM resolves for the selected project, or for the global scope without `projectKey`. */
  private async searchMcpRegistry(context: PanelContext, action: McpSearchAction, query: string | undefined, projectKey: string | undefined) {
    if (action === 'close') { this.closeMcpPages(context); return; }
    this.requireTrust();
    this.assertManagementProject(projectKey);
    const scope: McpScope = projectKey ? 'project' : 'global';
    const target = scope === 'global' ? this.globalScope() : this.marketplaceProject();
    if (!target) throw new Error('Open a local workspace folder to search the MCP registry for a project.');
    const registryCwd = scope === 'global' ? homedir() : target.path;
    const previous = context.extra.mcpSearch;
    const sameScope = previous?.scope === scope && previous.projectKey === projectKey;
    if (action === 'report') { await this.mcpSearchReport(target, query ?? (sameScope ? previous?.query : undefined) ?? ''); return; }
    if (context.extra.mcpDetail) this.closeMcpDetails(context);
    if (action === 'open' && sameScope && previous?.query !== undefined) {
      this.send(context);
      return;
    }
    const append = action === 'more';
    const cursor = append ? context.mcpSearchCursor : undefined;
    if (append && (!sameScope || !previous?.registry || previous.query === undefined || !cursor || previous.loading)) {
      throw new Error('These search results are no longer current. Search again.');
    }
    if (append && previous?.registryChanged) throw new Error('The MCP registry changed after these results loaded. Search again.');
    if (append) {
      const currentRequest = context.mcpSearchRequest;
      const registryCurrent = await this.mcpRegistryCurrent(scope, previous!.registry!, registryCwd);
      if (context.extra.mcpSearch !== previous || context.mcpSearchRequest !== currentRequest) return;
      if (!registryCurrent) {
        context.extra.mcpSearch = { ...previous!, registryChanged: true };
        this.send(context);
        throw new Error('The MCP registry changed after these results loaded. Search again.');
      }
    }
    const text = append ? previous!.query! : action === 'refresh' ? (sameScope ? previous?.query : undefined) ?? '' : query ?? '';
    this.invalidateMcpSearch(context);
    const request = context.mcpSearchRequest!, controller = context.mcpSearchController = new AbortController();
    if (!append) context.mcpSearchCursor = undefined;
    const base: McpSearchView = append ? { ...previous!, error: undefined }
      : { scope, ...(projectKey ? { projectKey } : {}), query: text, results: [], more: false, loading: false };
    context.extra.mcpSearch = { ...base, loading: true };
    this.send(context);
    let result: McpSearchView = base;
    try {
      const registry = append ? previous!.registry! : await this.resolveMcpRegistryAt(registryCwd, undefined);
      if (request !== context.mcpSearchRequest) return;
      result = { ...result, registry };
      const key = JSON.stringify([registry.url, text, cursor ?? '']);
      if (action === 'refresh') {
        const prefix = `${JSON.stringify([registry.url, text]).slice(0, -1)},`;
        for (const stored of this.mcpSearchCache.keys()) if (stored.startsWith(prefix)) this.mcpSearchCache.delete(stored);
      }
      let cached = this.mcpSearchCache.get(key);
      if (cached && Date.now() - cached.at > remoteRefreshInterval) cached = undefined;
      if (!cached) {
        cached = { at: Date.now(), page: await searchMcpServers(text, cursor, registry, this.mcpRegistryFetch, controller.signal) };
        for (const [stored, entry] of this.mcpSearchCache) if (Date.now() - entry.at > remoteRefreshInterval) this.mcpSearchCache.delete(stored);
        this.mcpSearchCache.set(key, cached);
      }
      if (request !== context.mcpSearchRequest) return;
      const registryChanged = !await this.mcpRegistryCurrent(scope, registry, registryCwd);
      if (request !== context.mcpSearchRequest) return;
      const seen = new Set(base.results.map(server => server.name));
      const combined = [...base.results, ...cached.page.servers.filter(server => !seen.has(server.name))];
      const results = combined.slice(0, maxMcpSearchResults);
      const limited = combined.length > maxMcpSearchResults || (results.length === maxMcpSearchResults && !!cached.page.nextCursor);
      context.mcpSearchCursor = cached.page.nextCursor;
      result = { ...result, results, more: !!cached.page.nextCursor && results.length < maxMcpSearchResults,
        ...(limited ? { limited: true } : {}),
        fetchedAt: append && base.fetchedAt ? base.fetchedAt : new Date(cached.at).toISOString(),
        ...(registryChanged ? { registryChanged: true } : {}) };
    } catch (error) {
      if (request !== context.mcpSearchRequest) return;
      const message = redact(error instanceof Error ? error.name === 'TimeoutError' ? 'The MCP registry did not respond in time.' : error.message : String(error));
      this.output.appendLine(`\nMCP registry search${text ? ` for "${text}"` : ''}: ${message}`);
      result = { ...result, error: message };
    } finally {
      if (request === context.mcpSearchRequest) {
        context.mcpSearchController = undefined;
        context.extra.mcpSearch = { ...result, loading: false };
        this.send(context);
      }
    }
  }
  private async showMcpDetails(context: PanelContext, scope: McpScope, name: string, projectKey: string | undefined, refresh: boolean, lookup = false) {
    this.requireTrust();
    const target = scope === 'global' ? this.globalScope() : this.marketplaceProject();
    if (!target) throw new Error('Open a local workspace folder to view project MCP servers.');
    this.invalidateDetails(context);
    const request = context.detailsRequest!, controller = context.detailsController = new AbortController();
    let view: McpDetailView = { scope, ...(projectKey ? { projectKey } : {}), name, ...(lookup ? { lookup: true } : {}), loading: true };
    context.extra = { ...context.extra, mcpDetail: view, readmeImagesBlocked: undefined };
    this.send(context);
    let result: McpDetailView = { ...view, loading: false };
    const env = { ...process.env };
    try {
      const manifest = await this.readMcpManifest(target.path);
      if (request !== context.detailsRequest) return;
      const reference = manifest === undefined ? undefined : declaredMcpRegistryReference(manifest, name);
      if (!reference && !lookup) throw new Error(`${scope === 'global' ? 'Your user manifest' : `${target.label}/apm.yml`} no longer declares MCP server "${name}". Refresh and retry.`);
      if (reference?.registry === false && !lookup) throw new Error(`MCP server "${name}" is self-defined (registry: false), so the registry has no details for it.`);
      const registryReference = reference?.registry === false ? undefined : reference?.registry;
      view = { ...view, ...(reference?.registry !== false && reference?.version ? { version: reference.version } : {}) };
      result = { ...view, loading: false };
      context.extra.mcpDetail = { ...view, loading: true };
      this.send(context);
      const registry = await this.resolveMcpRegistryAt(scope === 'global' ? homedir() : target.path, registryReference, env);
      if (request !== context.detailsRequest) return;
      result = { ...result, registry };
      const key = JSON.stringify([registry.url, name, reference?.registry !== false ? reference?.version ?? '' : '']);
      let cached = refresh ? undefined : this.mcpDetailCache.get(key);
      if (cached && Date.now() - cached.at > 5 * 60_000) cached = undefined;
      if (!cached) {
        cached = { at: Date.now(), server: await fetchMcpServer(name, reference?.registry !== false ? reference?.version : undefined, registry, this.mcpRegistryFetch, controller.signal) };
        this.mcpDetailCache.set(key, cached);
      }
      if (request !== context.detailsRequest) return;
      const registryCurrent = await this.mcpRegistryCurrent(scope, registry, scope === 'global' ? homedir() : target.path);
      if (request !== context.detailsRequest) return;
      result = { ...result, server: cached.server, fetchedAt: new Date(cached.at).toISOString(),
        ...(!registryCurrent ? { registryChanged: true } : {}),
        ...(cached.server.readme ? { readmeHtml: this.renderReadme(context, cached.server.readme) } : {}) };
    } catch (error) {
      if (request !== context.detailsRequest) return;
      const message = redact(error instanceof Error ? error.name === 'TimeoutError' ? 'The MCP registry did not respond in time.' : error.message : String(error));
      this.output.appendLine(`\nMCP registry details for ${name}: ${message}`);
      result = { ...result, error: message };
    } finally {
      if (request === context.detailsRequest) {
        context.detailsController = undefined;
        context.extra.mcpDetail = result;
        this.send(context);
      }
    }
  }
  private closeMcpDetails(context: PanelContext) {
    this.invalidateDetails(context);
    context.detailsController = undefined;
    context.extra = { ...context.extra, mcpDetail: undefined, readmeImagesBlocked: undefined };
    this.send(context);
  }
  /** Resolves the registry APM would query from `cwd`, after any pending `apm.config.*` synchronization. */
  private async resolveMcpRegistryAt(cwd: string, explicit: string | undefined, env: NodeJS.ProcessEnv = process.env): Promise<McpRegistry> {
    await this.settingsSync.settled();
    return this.readMcpRegistryAt(cwd, explicit, env);
  }
  /** Reads the persisted registry without waiting for settings synchronization. */
  private async readMcpRegistryAt(cwd: string, explicit: string | undefined, env: NodeJS.ProcessEnv = process.env): Promise<McpRegistry> {
    const configValue = needsMcpRegistryConfig(explicit, env)
      ? await readConfiguredMcpRegistry(resolveApmHome(homedir(), cwd, env.APM_HOME, 'MCP registry details'))
      : undefined;
    return resolveMcpRegistry({ explicit, env, configValue });
  }
  private mcpRegistryCwd(scope: McpScope): string | undefined {
    return scope === 'global' ? homedir() : this.marketplaceProject()?.path;
  }
  /** Whether APM would still query `registry` for a non-explicit lookup; unresolvable configuration counts as changed. */
  private async mcpRegistryCurrent(scope: McpScope, registry: McpRegistry, capturedCwd?: string): Promise<boolean> {
    if (registry.source === 'explicit') return true;
    const cwd = capturedCwd ?? this.mcpRegistryCwd(scope);
    if (!cwd) return false;
    try { return (await this.resolveMcpRegistryAt(cwd, undefined)).url === registry.url; } catch { return false; }
  }
  /** Marks loaded registry results stale when the registry APM would query has changed since they loaded. */
  private async checkMcpRegistries() {
    for (const context of this.panels.values()) {
      const search = context.extra.mcpSearch;
      if (context.gallery && search?.registry && !search.loading && !search.registryChanged
        && !await this.mcpRegistryCurrent(search.scope, search.registry) && context.extra.mcpSearch === search) {
        context.extra.mcpSearch = { ...search, registryChanged: true };
        this.send(context);
      }
      const detail = context.extra.mcpDetail;
      if (!context.gallery || !detail?.registry || detail.loading || detail.registryChanged) continue;
      if (await this.mcpRegistryCurrent(detail.scope, detail.registry) || context.extra.mcpDetail !== detail) continue;
      context.extra.mcpDetail = { ...detail, registryChanged: true };
      this.send(context);
    }
  }
  /** Rejects adding from details whose registry is no longer the one APM would install from. */
  private async assertMcpDetailRegistry(context: PanelContext, detail: McpDetailView) {
    if (detail.registry && !detail.registryChanged && await this.mcpRegistryCurrent(detail.scope, detail.registry)) return;
    if (!detail.registry) throw new Error('Load the registry details before adding this MCP server.');
    if (context.extra.mcpDetail === detail) { context.extra.mcpDetail = { ...detail, registryChanged: true }; this.send(context); }
    throw new Error('The MCP registry changed after these details loaded. Refresh details before adding this server.');
  }
  private async handle(message: Message, context: PanelContext) {
    if (message.type !== 'ready' && message.type !== 'filters') context.extra.error = undefined;
    switch (message.type) {
      case 'ready': {
        const pending = context.gallery ? context.pendingMcp : undefined;
        const pendingGeneration = context.pageGeneration ?? 0;
        if (pending) context.pendingMcp = undefined;
        this.send(context);
        if (context.gallery && this.pendingGallerySection) {
          await context.webview?.postMessage({ type: 'showSection', section: this.pendingGallerySection });
          this.pendingGallerySection = undefined;
        }
        if (context.mode === 'browser' || context.mode === 'gallery' || !this.state.version) await this.refresh();
        if (pending && pendingGeneration === (context.pageGeneration ?? 0) && [...this.panels.values()].includes(context)) {
          this.assertManagementProject(pending.projectKey);
          await this.showMcpPage(context, pending);
        }
        break;
      }
      case 'refresh': await this.refreshAll(); break;
      case 'scope': {
        const scope = this.state.scopes.find(s => scopeKey(s) === message.key);
        if (!scope) throw new Error('Unknown APM scope.');
        if (context.mode === 'native') {
          if (context.controller || this.commandTasks.has(context)) throw new Error('Stop the current command before changing its execution scope.');
          context.scope = scope;
          context.extra.targets = undefined;
        }
        await this.selectScope(message.key); break;
      }
      case 'filters':
        if ((context.mode === 'browser' || context.gallery) && message.search !== this.search) this.setSearch(message.search);
        break;
      case 'dependencies': {
        this.requireTrust();
        const scope = this.scope(context);
        if (!this.state.scopes.some(candidate => isSameScope(candidate, scope))) throw new Error('This package scope is no longer available. Select a current project or user scope.');
        if (scopeKey(scope) !== this.state.scopeKey) await this.selectScope(scopeKey(scope));
        this.showPackageList(context);
        this.setSearch('@dependencies');
        if (!context.gallery) await vscode.commands.executeCommand('apm.browser.focus');
        break;
      }
      case 'dependencyTree': case 'dependencyTreeText': {
        const scope = message.scopeKey === undefined ? this.scope(context) : this.state.scopes.find(candidate => scopeKey(candidate) === message.scopeKey);
        if (!scope) throw new Error('This package scope is no longer available. Select a current project or user scope.');
        if (message.type === 'dependencyTreeText') await this.showDependencyTreeText(context, scope);
        else if (context.gallery && message.scopeKey !== undefined) await this.loadDependencyTree(context, scope);
        else await this.refreshDependencyTree(scope);
        break;
      }
      case 'actions': await this.moreActions(); break;
      case 'dependencyWhy': {
        const scope = this.state.scopes.find(candidate => scopeKey(candidate) === message.scopeKey);
        const item = scope && this.state.installed.find(candidate => candidate.id === message.id && inScope(candidate, scope));
        if (!scope || !item) throw new Error('This installed dependency is no longer available. Refresh and retry.');
        await this.explainDependency(packageIdentity(item, item, false), scope);
        break;
      }
      case 'chooseScope': await this.chooseAnyScope(); break;
      case 'workflow': {
        const scope = message.scopeKey === undefined ? this.scope(context) : this.state.scopes.find(candidate => scopeKey(candidate) === message.scopeKey);
        if (!scope) throw new Error('This project is no longer open. Refresh and retry.');
        this.assertMutationScope(scope);
        await this.workflow(message.workflow, undefined, { ...scope }); break;
      }
      case 'targets': await this.showTargets(context); break;
      case 'configureTargets': await this.configureTargets(context); break;
      case 'openTarget': await this.openTarget(message.target, context); break;
      case 'retry':
        if (context.retry) await context.retry();
        else if (context.mode === 'browser' || context.mode === 'gallery') await this.refreshAll();
        else if (context.mode === 'details') await this.loadDetails(context);
        else throw new Error('Select and run an APM command before retrying.');
        break;
      case 'navigate': {
        const target = context.navigation?.get(message.id);
        if (!target) throw new Error('This file link has expired. Refresh the package or run the audit again.');
        await openNavigation(target);
        break;
      }
      case 'details': await this.openDetails(message.id, message.scopeKey, context.gallery ? context : undefined); break;
      case 'back':
        if (context.extra.mcpDetail) this.closeMcpDetails(context);
        else if (context.extra.mcpSearch) this.closeMcpPages(context);
        else this.showPackageList(context);
        break;
      case 'install': await this.installPackage(message.scopeKey ? await this.installDestination(message.scopeKey) : { ...this.scope(context) }, false, !!message.scopeKey); break;
      case 'updateAll': await this.updateAll(context, message.scopeKey); break;
      case 'marketplaces': await this.openPackageBrowser('marketplaces'); break;
      case 'mcpServers': await this.openPackageBrowser('mcp'); break;
      case 'mcp': {
        this.assertManagementProject(message.projectKey);
        if ((message.action === 'check' || message.action === 'test') && message.scope && message.name) {
          await this.checkMcp(message.scope, message.name, message.action, message.projectKey);
          break;
        }
        if (context.gallery && message.scope && message.name && (message.action === 'details' || message.action === 'lookup' || message.action === 'refreshDetails')) {
          const detail = context.extra.mcpDetail;
          const lookup = message.action === 'lookup' || (message.action === 'refreshDetails' && detail?.lookup === true && detail.name === message.name
            && detail.scope === message.scope && (message.scope !== 'project' || detail.projectKey === message.projectKey));
          await this.showMcpDetails(context, message.scope, message.name, message.projectKey, message.action === 'refreshDetails', lookup);
          break;
        }
        const detail = context.extra.mcpDetail;
        if (message.action === 'add' && detail && detail.name === message.name) await this.assertMcpDetailRegistry(context, detail);
        const registry = message.action === 'add' && detail && detail.name === message.name && detail.registry?.source === 'explicit' ? detail.registry.url
          : message.action === 'report' && detail?.name === message.name ? detail?.registry?.url : undefined;
        const reviewedDetail = message.action === 'add' && detail?.name === message.name ? detail : undefined;
        const reviewedRegistryUrl = reviewedDetail?.registry && reviewedDetail.registry.source !== 'explicit' ? reviewedDetail.registry.url : undefined;
        const validateRegistry = reviewedRegistryUrl
          ? async (destination: Scope) => {
            const current = await this.readMcpRegistryAt(destination.kind === 'global' ? homedir() : destination.path, undefined);
            if (current.url === reviewedRegistryUrl) return;
            if (reviewedDetail && context.extra.mcpDetail === reviewedDetail) {
              context.extra.mcpDetail = { ...reviewedDetail, registryChanged: true };
              this.send(context);
            }
            throw new Error('The MCP registry changed after these details loaded. Refresh details before adding this server.');
          }
          : undefined;
        if (validateRegistry) await this.mcpManager.run(message.action, message.scope, message.name, registry, validateRegistry);
        else await this.mcpManager.run(message.action, message.scope, message.name, registry);
        break;
      }
      case 'mcpSearch':
        if (!context.gallery) throw new Error('Search the MCP registry from the package browser.');
        await this.searchMcpRegistry(context, message.action, message.query, message.projectKey);
        break;
      case 'marketplace':
        this.assertManagementProject(message.projectKey);
        context.authenticationRepository = undefined;
        context.marketplaceRegistration = undefined;
        context.authorizationUrl = undefined;
        try { await this.marketplaceManager.run(message.action, message.scope, message.name); }
        catch (error) {
          if (error instanceof MarketplaceRegistrationError) {
            context.authenticationRepository = marketplaceRepository(error.marketplace, this.authentication.hosts());
            if (context.authenticationRepository) {
              context.marketplaceRegistration = { id: error.registrationId, repository: context.authenticationRepository };
            }
          } else if (error instanceof RepositoryAccessError) context.authenticationRepository = error.repository;
          throw error;
        }
        break;
      case 'setup': await this.setup(); break;
      case 'output': this.output.show(); break;
      case 'openActionResult':
        if (!context.commandResult || !context.extra.actionResult) throw new Error('The full command result is no longer available. Run the action again.');
        await this.showContextResult(context.extra.actionResult.title, inspectionOutput(context.commandResult), context, {
          summary: context.extra.actionResult.summary
        });
        break;
      case 'trust': await vscode.commands.executeCommand('workbench.trust.manage'); break;
      case 'settings': await openSettings(`@ext:${this.context.extension.id}`); break;
      case 'readmeImageSettings': await openSettings('apm.allowRemoteImages'); break;
      case 'external': {
        const uri = vscode.Uri.parse(message.url, true);
        if (!['https', 'http', 'mailto'].includes(uri.scheme) || uri.authority.includes('@')) throw new Error('Unsafe external link.');
        await vscode.env.openExternal(uri); break;
      }
      case 'packageAction': await this.packageAction(message.action, context); break;
      case 'cancel':
        if (context.mode === 'details') context.controller?.abort();
        else {
          const task = this.commandTasks.get(context);
          if (task) { task.cancelled = true; task.execution?.terminate(); }
          else if (context.controller) context.controller.abort();
          else this.refreshController?.abort();
        }
        break;
    }
  }
  private async updateAll(context: PanelContext, onlyScopeKey?: string) {
    this.requireTrust();
    if (context.mode !== 'browser' && context.mode !== 'gallery') throw new Error('Update All is available from the package updates section.');
    if (context.controller) throw new Error('Another APM action is already running. Wait for it or cancel it.');
    if (this.state.busy) throw new Error('Wait for the current APM refresh to finish before updating packages.');

    const controller = new AbortController();
    context.controller = controller;
    try {
      const scopeFilter = filterTokens(this.search).scope;
      const scopes = this.state.scopes.filter(scope =>
        (onlyScopeKey ? scopeKey(scope) === onlyScopeKey : !scopeFilter || scope.kind === scopeFilter) &&
        this.state.installed.some(item => inScope(item, scope) && item.updateStatus === 'outdated')
      );
      if (!scopes.length) throw new Error('No packages with available updates were found in the selected scope(s). Refresh and retry.');
      const affected = new Map(scopes.map(scope => [scopeKey(scope),
        this.state.installed.filter(item => inScope(item, scope) && item.updateStatus === 'outdated')]));

      const descriptor = descriptors.find(command => command.id === 'update');
      if (!descriptor) throw new Error('The APM update command is unavailable.');
      const scopeOptions = (scope: Scope) => scope.kind === 'global' ? { '--global': true } : {};
      for (const scope of scopes) {
        const flags = Object.keys(scopeOptions(scope));
        if (!await this.client(scope).supports(descriptor.command, flags)) {
          throw new Error(`This APM CLI does not support ${descriptor.label} with ${flags.join(' ') || 'these arguments'}. Upgrade APM.`);
        }
      }

      const labels = scopes.map(scope => scope.label).join(', ');
      const confirmation = await vscode.window.showWarningMessage(
        `Run apm update in these scopes: ${labels}. This refreshes all APM dependencies in each scope, not just the listed update rows. Host: ${this.hostLabel()}. APM may write manifests and deployed files, or execute package scripts. Only proceed for sources you trust.`,
        'Update All');
      if (!confirmation || controller.signal.aborted) return;

      const results: { scope: Scope; result: ActionResult; outcome?: CommandOutcome }[] = [];
      for (const scope of scopes) {
        const title = `Update all packages — ${scope.label}`;
        try {
          await this.runPackageCommand(context, 'update', title, 'update', {}, scopeOptions(scope), true, undefined, true, scope);
          let result = context.extra.actionResult;
          if (!result) throw new Error('APM update returned no result. Review APM Output.');
          if (controller.signal.aborted && result.status === 'success') {
            result = { ...result, status: 'cancelled', summary: 'Update verification was cancelled. Partial changes may remain.' };
          } else if (result.status === 'success') {
            const snapshot = this.updateSnapshots.get(scopeKey(scope));
            const refreshError = this.state.error ?? snapshot?.error ?? (snapshot ? undefined : 'No fresh update check is available for this scope.');
            const packages = affected.get(scopeKey(scope));
            if (!packages?.length) throw new Error('No affected packages are available for update verification.');
            const commandResult = result;
            const failures = packages.flatMap(item => {
              const verified = verifyPackageUpdate(commandResult, findInstalledPackage({ ...item, scope }, snapshot?.items ?? []), refreshError);
              return verified.status === 'failed' ? [`${item.name}: ${verified.summary}`] : [];
            });
            result = failures.length ? { ...result, status: 'failed', summary: failures.join(' ') } :
              { ...result, summary: 'Updates verified for the affected packages.' };
          }
          context.extra.actionResult = result;
          if (context.commandResult && result.status !== 'success') {
            context.commandResult.status = result.status === 'cancelled' ? 'cancelled' : 'failed';
          }
          results.push({ scope, result, ...(context.commandResult ? { outcome: context.commandResult } : {}) });
        } catch (error) {
          results.push({ scope, result: {
            action: 'update', title, status: controller.signal.aborted ? 'cancelled' : 'failed', command: `apm update${scope.kind === 'global' ? ' --global' : ''}`,
            summary: redact(error instanceof Error ? error.message : String(error))
          } });
        }
        if (controller.signal.aborted || results.at(-1)?.result.status === 'cancelled') break;
      }

      const succeeded = results.filter(({ result }) => result.status === 'success').length;
      const failed = results.filter(({ result }) => result.status === 'failed');
      const cancelled = controller.signal.aborted || results.some(({ result }) => result.status === 'cancelled');
      const status = failed.length ? 'failed' : cancelled ? 'cancelled' : 'success';
      const summary = failed.length
        ? `Updated ${succeeded} of ${scopes.length} scopes. Failed: ${failed.map(({ scope }) => scope.label).join(', ')}. Review APM Output.`
        : cancelled ? `Update All was cancelled after updating ${succeeded} of ${scopes.length} scopes.`
          : `Update All completed in ${succeeded} scope${succeeded === 1 ? '' : 's'}.`;
      const command = scopes.map(scope => `apm update${scope.kind === 'global' ? ' --global' : ''}`).join('\n');
      const exactStdout = results.map(({ scope, outcome, result }) =>
        `${scope.label}\n${outcome?.stdout ?? result.output ?? result.summary ?? result.status}`).join('\n\n');
      const exactStderr = results.map(({ scope, outcome }) => outcome?.stderr ? `${scope.label}\n${outcome.stderr}` : '')
        .filter(Boolean).join('\n\n');
      context.commandResult = {
        ...commandOutcome({ stdout: exactStdout, stderr: exactStderr, exitCode: failed.length ? 1 : cancelled ? -1 : 0 },
          command, 'Selected scopes', { cancelled }),
        executionScope: { ...scopes[0]! }
      };
      context.extra.actionResult = {
        action: 'update', title: 'Update All', status,
        command,
        exitCode: context.commandResult.exitCode,
        scope: scopes.map(scope => scope.label).join(', '),
        summary,
        output: tail(results.map(({ scope, result }) => `${scope.label}\n${[result.summary, result.output].filter(Boolean).join('\n') || result.status}`).join('\n\n'))
      };
      context.extra.error = failed.length ? summary : undefined;
      context.retry = () => this.updateAll(context, onlyScopeKey);
      this.send(context);
      if (failed.length) this.report(new Error(summary), context);
    } finally {
      context.controller = undefined;
    }
  }
  private async packageAction(action: PackageAction, context: PanelContext, scopeChosen = false, forceUpdate = false) {
    this.requireTrust();
    if (context.mode !== 'details' || !context.item) throw new Error('Open a package page to run package actions.');
    if (context.controller) throw new Error('Another action is already running on this page. Wait for it or cancel it.');
    context.controller = new AbortController();
    context.forceUpdate = undefined;
    try {
      if (!scopeChosen && ['install', 'installWithOptions', 'installDev', 'previewInstall', 'previewWithOptions'].includes(action)) {
        const target = await this.installScope(this.scope(context));
        if (!target || context.controller.signal.aborted) return;
        if (!isSameScope(target, this.scope(context)) || scopeKey(target) !== this.state.scopeKey) {
          const original = context.item;
          const catalog = await this.installCatalog(target);
          if (context.controller.signal.aborted) return;
          const available = original.marketplace ? catalog.items.find(item => item.name === original.name &&
            item.marketplace.toLowerCase() === original.marketplace.toLowerCase()) : original;
          if (!available) throw new Error(`${original.name}@${original.marketplace} is not available in ${target.label}. Choose a package from that destination.`);
          const installed = findInstalledPackage({ ...available, scope: target }, catalog.installed);
          const item = installed ?? { ...available, scope: target, installed: false,
            updateStatus: undefined, latestVersion: undefined, updateStale: undefined };
          this.resetPackagePage(context, 'details');
          context.scope = target;
          context.marketplaces = catalog.marketplaces;
          context.item = item;
          await this.loadDetails(context);
          if (context.controller.signal.aborted) return;
        }
      }
      const item = context.item, scope = this.scope(context);
      context.retry = () => this.packageAction(action, context);
      if (action === 'update' && !forceUpdate) context.forceUpdate = () => this.packageAction('update', context, false, true);
      const installed = findInstalledPackage({ ...item, scope }, this.state.installed)
        ?? (item.installed && (!item.scope || isSameScope(item.scope, scope)) ? item : undefined);
      await this.dispatchPackageAction(action, context, item, installed, scope, scope.kind === 'global', forceUpdate);
    } finally {
      context.controller = undefined;
    }
    if (action === 'update' && context.extra.actionResult?.status === 'failed') {
      this.report(new Error(context.extra.error || context.extra.actionResult.summary || 'Package update failed.'), context);
    }
  }
  private async dispatchPackageAction(action: PackageAction, context: PanelContext, item: PackageItem, installed: PackageItem | undefined, scope: Scope, global: boolean, forceUpdate = false) {
    switch (action) {
      case 'install':
      case 'uninstall': {
        const installing = action === 'install';
        if (!installing && !installed) throw new Error(`${item.name} is not installed in ${scope.label}.`);
        await this.runPackageCommand(context, action, `${installing ? 'Install' : 'Uninstall'} ${item.name}`, action,
          { packages: packageIdentity(item, installed, installing) }, global ? { '--global': true } : {}, true);
        break;
      }
      case 'previewInstall':
      case 'previewUpdate': {
        if (action === 'previewUpdate' && !installed) throw new Error('Install this package before previewing an update.');
        const command = action === 'previewUpdate' && installed
          ? packageUpdateCommand(installed)
          : { id: 'install', packages: packageIdentity(item, installed, true) };
        await this.runPackageCommand(context, action, `Preview ${action === 'previewUpdate' ? 'update' : 'install'} ${item.name}`, command.id, { packages: command.packages },
          { ...(global ? { '--global': true } : {}), '--dry-run': true }, false);
        break;
      }
      case 'applyPreview': {
        const preview = context.preview;
        if (!preview || !context.extra.actionResult?.preview || context.extra.actionResult.status !== 'success') throw new Error('Run a successful preview before applying its options.');
        await this.runPackageCommand(context, preview.action, preview.title, preview.id, preview.args, preview.options, true);
        break;
      }
      case 'installWithOptions':
      case 'previewWithOptions':
      case 'installDev': {
        const development = action === 'installDev';
        let preview = action === 'previewWithOptions';
        if (development) {
          const operation = await vscode.window.showQuickPick([
            { label: 'Preview development dependency', description: 'Plan the installation without changing files', preview: true },
            { label: 'Install development dependency', description: 'Confirm before changing files', preview: false }
          ], { title: `Development dependency: ${item.name}`, placeHolder: 'Choose whether to preview or install' });
          if (!operation || context.controller?.signal.aborted) return;
          preview = operation.preview;
        }
        const choice = await this.chooseInstallOptions(context, item, installed);
        if (!choice) return;
        const title = `${preview ? 'Preview install' : 'Install'} ${item.name}${!preview && choice.ref ? ` #${choice.ref}` : ''}${development ? ' as a development dependency' : ''}`;
        await this.runPackageCommand(context, action, title, 'install',
          { packages: withRef(packageIdentity(item, installed, true), choice.ref) },
          { ...(global ? { '--global': true } : {}), ...(development ? { '--dev': true } : {}), ...(preview ? { '--dry-run': true } : {}) }, !preview);
        break;
      }
      case 'update': {
        if (!installed) throw new Error(`${item.name} is not installed in ${scope.label}.`);
        const command = packageUpdateCommand(installed);
        await this.runPackageCommand(context, action, `Update ${item.name}${command.id === 'install' ? ` to ${installed.latestVersion}` : ''}`, command.id, { packages: command.packages },
          { ...(global ? { '--global': true } : {}), ...(forceUpdate ? { '--force': true } : {}) }, true);
        break;
      }
      case 'audit': {
        if (global) throw new Error('APM audit scans a project. Select a project folder.');
        if (!installed) throw new Error(`${item.name} is not installed in ${scope.label}.`);
        const json = await this.client(scope).supports(['audit'], ['--format']);
        await this.runPackageCommand(context, action, `Audit ${item.name}`, 'audit', { package: packageIdentity(item, installed, false) },
          json ? { '--format': 'json' } : {}, false, stdout => {
          const audit = json ? parseAudit(stdout) : undefined;
          if (json && !audit) throw new Error('Unrecognized APM JSON audit report. Review APM Output.');
          if (!audit) return {};
          const counts = Object.entries(audit.summary).filter(([key]) => key !== 'files_scanned' && key !== 'files_affected').map(([key, count]) => `${count} ${key}`).join(', ');
          return { audit, status: audit.passed ? 'success' : 'failed', summary: `${audit.passed ? 'Passed' : 'Audit failed'} — ${audit.summary.files_scanned ?? 0} files scanned${counts ? `; ${counts}` : ''}${audit.coverage?.complete === false ? '; scan coverage is incomplete' : ''}.` };
        });
        break;
      }
    }
  }
  private async chooseInstallOptions(context: PanelContext, item: PackageItem, installed: PackageItem | undefined): Promise<{ ref: string } | undefined> {
    const scope = this.scope(context), client = this.client(scope);
    type RefPick = vscode.QuickPickItem & { ref?: string; manual?: boolean };
    const quickPick = vscode.window.createQuickPick<RefPick>();
    quickPick.title = `Install ${item.name}: version or ref`;
    quickPick.placeholder = 'Select a tag or branch, or type a ref';
    quickPick.matchOnDescription = true;
    const fixed: RefPick[] = [
      { label: '$(package) Default', description: item.marketplace ? 'Version pinned by the marketplace' :
        packageIdentity(item, installed, true).includes('#') ? 'Keep the specified ref' : 'Default branch / latest', ref: '' },
      { label: '$(edit) Enter a ref…', description: 'Tag, branch, or commit SHA', manual: true }
    ];
    quickPick.items = fixed; quickPick.busy = true; quickPick.show();
    const controller = new AbortController();
    void client.execute(['view', versionSource(item, installed, context.marketplaces ?? this.state.marketplaces), 'versions', ...(scope.kind === 'global' ? ['--global'] : [])], { signal: controller.signal, timeoutMs: 60_000 })
      .then(result => {
        if (controller.signal.aborted) return;
        if (result.exitCode !== 0) throw new Error(`APM exited with code ${result.exitCode}: ${result.stderr || result.stdout || 'No diagnostic output.'}`);
        const refs = parseVersions(result.stdout);
        const tags = refs.filter(r => r.type === 'tag').sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }));
        const branches = refs.filter(r => r.type !== 'tag');
        const group = (label: string, list: typeof refs, icon: string): RefPick[] => list.length ? [{ label, kind: vscode.QuickPickItemKind.Separator },
          ...list.map(ref => ({ label: `$(${icon}) ${ref.name}`, description: ref.commit, ref: ref.name }))] : [];
        quickPick.items = [...fixed, ...group('Tags', tags, 'tag'), ...group('Branches', branches, 'git-branch')];
      }).catch(error => {
        if (controller.signal.aborted) return;
        this.output.appendLine(`Could not list versions: ${redact(String(error))}`);
        quickPick.items = [...fixed, { label: 'Versions could not be listed. See APM Output.', kind: vscode.QuickPickItemKind.Separator }];
        void vscode.window.showWarningMessage(`Could not list versions for ${item.name}. Enter a ref manually or review APM Output.`, 'Show APM Output')
          .then(choice => { if (choice) this.output.show(); });
      })
      .finally(() => { if (!controller.signal.aborted) quickPick.busy = false; });
    const picked = await new Promise<RefPick | undefined>(resolve => {
      quickPick.onDidAccept(() => resolve(quickPick.selectedItems[0] ?? (quickPick.value ? { label: quickPick.value, ref: quickPick.value } : undefined)));
      quickPick.onDidHide(() => resolve(undefined));
    });
    controller.abort(); quickPick.dispose();
    if (!picked) return undefined;
    let ref = picked.ref ?? '';
    if (picked.manual) {
      const typed = await vscode.window.showInputBox({ title: `Install ${item.name}: ref`, prompt: 'Git tag, branch, or commit SHA', validateInput: value => { try { withRef('x', value); return undefined; } catch (error) { return (error as Error).message; } } });
      if (typed === undefined) return undefined;
      ref = typed.trim();
    }
    return { ref };
  }
  private askVariable(prompt: VariablePrompt): Promise<string | undefined> {
    return Promise.resolve(vscode.window.showInputBox({
      title: `APM needs ${prompt.name}`,
      prompt: `${prompt.description || 'Required by an MCP server in this package.'} Values are hidden for privacy. APM uses this value to configure the MCP server for your selected tools. Press Escape to skip it; the install will then stop.`,
      placeHolder: prompt.name, password: prompt.secret, ignoreFocusOut: true
    }));
  }
  private async runPackageCommand(context: PanelContext, action: PackageAction, title: string, id: string, args: Record<string, string>, options: Record<string, unknown>,
    mutating: boolean, interpret?: (stdout: string) => Partial<ActionResult>, confirmed = false, scopeOverride?: Scope) {
    const descriptor = descriptors.find(c => c.id === id);
    if (!descriptor) throw new Error(`Unknown APM command ${id}.`);
    const scope = scopeOverride ?? this.scope(context), client = this.client(scope);
    const preview = options['--dry-run'] === true;
    context.retry = async () => {
      this.requireTrust();
      if (context.controller) throw new Error('Wait for the current package action or cancel it before retrying.');
      context.scope = scope;
      context.controller = new AbortController();
      try { await this.runPackageCommand(context, action, title, id, { ...args }, { ...options }, mutating, interpret, confirmed, scope); }
      finally { context.controller = undefined; }
    };
    let argv = buildCommandArguments(descriptor, args, options);
    const flags = Object.keys(options);
    if (!await client.supports(descriptor.command, flags)) throw new Error(`This APM CLI does not support ${descriptor.label} with ${flags.join(' ') || 'these arguments'}. Upgrade APM.`);
    if (mutating) {
      if (!confirmed) {
        const forceWarning = options['--force'] === true
          ? 'WARNING: --force can overwrite locally-authored files and deploy despite critical security findings. ' : '';
        const devWarning = options['--dev'] === true ? 'APM may move an existing declaration from dependencies to devDependencies. ' : '';
        const confirmationLabel = action === 'uninstall' ? 'Uninstall' : action === 'update'
          ? options['--force'] === true ? 'Force Update' : 'Update' : 'Install';
        const confirmation = await vscode.window.showWarningMessage(
          `${title}? Scope: ${scope.label}. Host: ${this.hostLabel()}. ${forceWarning}${devWarning}APM may write manifests and deployed files, or execute package scripts. Only proceed for sources you trust.`,
          confirmationLabel);
        if (!confirmation) return;
      }
      if (descriptor.options.some(o => o.name === '--yes') && await client.supports(descriptor.command, ['--yes'])) argv = buildCommandArguments(descriptor, args, { ...options, '--yes': true });
    }
    const controller = context.controller ?? new AbortController();
    const command = redactApmCommand(argv);
    if (preview) {
      const applyOptions = { ...options };
      delete applyOptions['--dry-run'];
      context.preview = { id, args: { ...args }, options: applyOptions, title: `Apply ${options['--dev'] === true ? 'development dependency ' : ''}preview for ${context.item?.name ?? title}`,
        action: action === 'previewUpdate' ? 'update' : 'install' };
    }
    context.commandResult = undefined;
    context.extra.actionResult = { action, title, status: 'running', command, preview };
    context.extra.error = undefined;
    context.authenticationRepository = undefined;
    context.marketplaceRegistration = undefined;
    context.authorizationUrl = undefined;
    this.send(context);
    const execute = async () => {
      this.requireTrust();
      try {
        const ticket = id === 'audit' && options['--format'] === 'json' ? this.diagnostics.begin(scope.path) : undefined;
        const result = await this.executeCapturedCommand(scope, title, argv, {
          controller,
          location: context.webview ? vscode.ProgressLocation.Window : vscode.ProgressLocation.Notification,
          timeoutMs: mutating ? 30 * 60_000 : 5 * 60_000,
          ...(mutating ? { onPrompt: (prompt: VariablePrompt) => this.askVariable(prompt) } : {})
        });
        const output = redact([result.stdout, result.stderr].filter(text => text.trim()).join('\n'));
        const presentation = presentCommandOutput(result.stdout, result.stderr);
        const base: ActionResult = {
          action, title, command, preview, status: result.status === 'cancelled' ? 'cancelled' : result.status === 'success' ? 'success' : 'failed',
          output: tail(output), exitCode: result.exitCode, scope: scope.label,
          summary: result.status === 'cancelled' ? result.error ?? 'APM operation cancelled. Partial changes may remain.'
            : result.status !== 'success'
              ? result.error ?? `APM ${title.toLowerCase()} did not complete successfully. Review the output.`
            : result.exitCode === 0
            ? preview ? 'Preview only. No package changes applied. Resolution may change before the real run; offline plans can be incomplete.'
              : presentation.summary
            : `APM exited with code ${result.exitCode}. ${presentation.summary}` };
        context.commandResult = { ...result, executionScope: { ...scope } };
        const canInterpret = !!interpret && (
          result.status === 'success' ||
          action === 'audit' && result.status === 'failed' && !result.error && !!result.exitCode
        );
        const interpreted = canInterpret ? interpret!(result.stdout) : {};
        context.extra.actionResult = {
          ...base,
          ...interpreted,
          ...(result.status === 'cancelled'
            ? { status: 'cancelled' as const }
            : result.status !== 'success' || interpreted.status === 'failed'
            ? { status: 'failed' as const }
            : result.status === 'success' && result.exitCode === 0 ? {} : { status: base.status })
        };
        if (action === 'audit' && context.extra.actionResult.audit && result.exitCode !== 0) {
          context.extra.actionResult.audit.passed = false;
          const audit = context.extra.actionResult.audit;
          const counts = Object.entries(audit.summary)
            .filter(([key]) => key !== 'files_scanned' && key !== 'files_affected')
            .map(([key, count]) => `${count} ${key}`).join(', ');
          context.extra.actionResult.summary =
            `Audit failed — ${audit.summary.files_scanned ?? 0} files scanned${counts ? `; ${counts}` : ''}` +
            `${audit.coverage?.complete === false ? '; scan coverage is incomplete' : ''}.`;
        }
        if (context.extra.actionResult.status === 'failed') context.commandResult.status = 'failed';
        if (context.extra.actionResult.audit) {
          await this.publishAudit(context, scope, context.extra.actionResult.audit, ticket);
          if (context.extra.actionResult.audit.stale) {
            context.extra.actionResult.status = 'failed';
            context.extra.actionResult.summary = 'Files changed or a newer audit started during this scan. Run the audit again.';
            if (context.commandResult) context.commandResult.status = 'failed';
          }
        }
        if (result.status !== 'cancelled' && result.exitCode !== 0 && !context.extra.actionResult.audit) {
          const subpathRejected = id === 'install' && /a subpath cannot be embedded in a git URL/i.test(output);
          context.extra.error = subpathRejected
            ? 'APM rejected the source: a subpath cannot be embedded in a Git URL. Declare the repository URL with git:, the skill folder with path:, and the branch or tag with ref: in apm.yml. Alternatively, use APM-supported host-qualified shorthand. Review APM Output for the original diagnostic and examples.'
            : redact(result.stderr || `APM exited with code ${result.exitCode}. Review the output.`);
          if (subpathRejected) context.extra.actionResult.summary = context.extra.error;
        }
      } catch (error) {
        if (error instanceof RepositoryAccessError) context.authenticationRepository = error.repository;
        if (context.commandResult) {
          context.commandResult.status = controller.signal.aborted ? 'cancelled' : 'failed';
          context.commandResult.error = redact(error instanceof Error ? error.message : String(error));
        }
        context.extra.actionResult = { action, title, command, status: controller.signal.aborted ? 'cancelled' : 'failed',
          summary: redact(error instanceof Error ? error.message : String(error)),
          ...(context.commandResult ? {
            exitCode: context.commandResult.exitCode,
            scope: context.commandResult.scope
          } : {}) };
      } finally {
        this.send(context);
        if (context.extra.actionResult?.status === 'failed' && action !== 'update') this.report(new Error(context.extra.error || context.extra.actionResult.summary || `${title} failed. Review APM Output.`), context);
      }
    };
    if (!mutating) { await execute(); return; }
    await this.serialize('apm-mutations', execute);
    this.diagnostics.clear();
    if (context.extra.actionResult?.status === 'cancelled') return;
    const previousRequest = context.detailsRequest;
    if (this.refreshing) await this.refreshing;
    this.updateSnapshots.delete(scopeKey(scope));
    await this.refresh();
    if (context.extra.actionResult) {
      const result = action === 'update' && context.item
        ? verifyPackageUpdate(context.extra.actionResult, context.item, this.state.error ?? context.refreshError)
        : context.extra.actionResult;
      context.extra.actionResult = result;
      if (result.status === 'failed') this.setContextCommandStatus(context, 'failed');
      if (action === 'update' && result.status === 'failed' && result.summary && !context.extra.error) context.extra.error = result.summary;
      this.send(context);
    }
    if (context.item && context.detailsRequest === previousRequest) await this.loadDetails(context);
  }
  private async publishAudit(context: PanelContext, scope: Scope, audit: NonNullable<ActionResult['audit']>, ticket?: AuditTicket) {
    const links = await this.diagnostics.publish(scope, audit, scope.path, ticket);
    context.navigation = new Map([...(context.navigation ?? []), ...links]);
  }
  private async serialize<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve();
    let resolve!: () => void;
    const current = new Promise<void>(r => { resolve = r; });
    this.queues.set(key, current);
    await previous;
    try { return await operation(); } finally { resolve(); if (this.queues.get(key) === current) this.queues.delete(key); }
  }
  private async runCommand(message: CommandRequest, context: PanelContext, inputLines?: readonly string[],
    beforeExecute?: () => Promise<void>) {
    this.requireTrust();
    if (this.commandTasks.has(context)) throw new Error('An APM task is already running on this page. Stop it before running another command.');
    if (context.controller) throw new Error('Another command is already running on this page.');
    const descriptor = descriptors.find(c => c.id === message.id);
    if (!descriptor) throw new Error('Unknown APM command.');
    const scope = { ...this.scope(context) }, client = this.client(scope);
    context.scope = scope;
    context.retry = () => {
      context.scope = scope;
      return this.runCommand({ ...message, args: { ...message.args }, options: { ...message.options } }, context, inputLines, beforeExecute);
    };
    const options = { ...message.options };
    if ([...Object.values(message.args), ...Object.values(options)].some(value => typeof value === 'string' && containsUrlCredentials(value))) {
      throw new Error('Do not put credentials in URLs. Remove them and use APM authentication.');
    }
    const secretFields = Object.keys(message.args).concat(Object.keys(options)).some(k => /token|password|secret|credential|(?:api|access|private)[_-]?key/i.test(k));
    if (secretFields) throw new Error('Supply secrets through APM authentication in a terminal, not command fields or arguments.');
    if (scope.kind === 'workspace' && options['--global'] === true) throw new Error('Select User in the scope selector instead of overriding --global.');
    if (scope.kind === 'global' && descriptor.global) options['--global'] = true;
    if (scope.kind === 'global' && !descriptor.global && ['init', 'install', 'uninstall', 'update', 'outdated', 'view', 'deps', 'prune', 'compile', 'run', 'pack', 'unpack', 'publish', 'plugin', 'lifecycle', 'list', 'preview', 'targets', 'lock', 'audit', 'policy'].includes(descriptor.command[0])) {
      throw new Error('This command does not support user scope. Select a project folder.');
    }
    if (scope.kind === 'global' && descriptor.command[0] === 'marketplace' && ['init', 'migrate', 'check', 'outdated', 'package'].includes(descriptor.command[1])) {
      throw new Error('Marketplace authoring requires an explicitly selected workspace folder.');
    }
    let args = buildCommandArguments(descriptor, message.args, options);
    const flags = descriptor.options.flatMap(o => options[o.name] === false && o.negative ? [o.negative] :
      options[o.name] !== undefined && options[o.name] !== '' && options[o.name] !== false ? [o.name] : []);
    if (!await client.supports(descriptor.command, flags)) throw new Error(`This APM CLI does not support ${descriptor.label} with the selected flags. Upgrade the CLI or change the options.`);
    const mutating = descriptor.mutates && !options['--dry-run'] && !options['--validate'] &&
      (descriptor.id !== 'audit' || options['--strip'] === true || typeof options['--output'] === 'string');
    if (mutating) {
      const trustMutation = descriptor.command[0] === 'approve' || descriptor.command[0] === 'deny';
      const trustDestination = options['--user'] === true ? 'your personal APM configuration' : `the shared apm.yml in ${scope.label}`;
      const trustAction = descriptor.command[0] === 'approve' ? 'Approve executable primitives for' : 'Deny executable primitives for';
      const lifecycleExecution = descriptor.id === 'lifecycle test' && options['--execute'] === true;
      const lifecycleReplacement = descriptor.id === 'lifecycle init' && options['--force'] === true;
      const lifecycleTrustChange = descriptor.id === 'lifecycle trust' || descriptor.id === 'lifecycle untrust';
      const stripExecution = descriptor.id === 'audit' && options['--strip'] === true;
      const confirmation = await vscode.window.showWarningMessage(
        stripExecution
          ? `Remove hidden Unicode characters from ${typeof options['--file'] === 'string' ? options['--file'] : 'the audited files'} in ${scope.label}? Host: ${this.hostLabel()}. The preview report is open for review. APM preserves emoji and ordinary whitespace.`
          : trustMutation
          ? `${trustAction} ${message.args.packages} in ${trustDestination}? Host: ${this.hostLabel()}. This changes executable trust for the selected package. Only proceed for sources you trust.`
          : lifecycleExecution
            ? `Execute the "${message.args.event}" lifecycle scripts in ${scope.label}? Host: ${this.hostLabel()}. This runs project-defined commands and may change files or make network requests. Only proceed for projects you trust.`
            : lifecycleReplacement
              ? `Overwrite the existing lifecycle block in apm.yml in ${scope.label}? Host: ${this.hostLabel()}. This replaces the project's lifecycle definition. Only proceed for projects you trust.`
              : lifecycleTrustChange
                ? `${descriptor.id === 'lifecycle trust' ? 'Trust' : 'Revoke trust for'} lifecycle scripts from apm.yml in ${scope.label}? Host: ${this.hostLabel()}. ${descriptor.id === 'lifecycle trust' ? 'This allows' : 'This prevents'} APM from running these project-defined commands during future installs, updates, uninstalls, and compilation.`
                : descriptor.id === 'lifecycle init'
                  ? `Add a starter lifecycle block to apm.yml in ${scope.label}? Host: ${this.hostLabel()}. Edit and validate the scripts before trusting them.`
              : `${descriptor.label} in ${scope.label}? Host: ${this.hostLabel()}. ${options['--force'] === true ? 'WARNING: force can overwrite authored files and bypass critical security findings. ' : ''}${descriptor.id === 'init' && inputLines ? `Name: ${inputLines[0]}\nVersion: ${inputLines[1] || 'APM default'}\nDescription: ${inputLines[2] || 'APM default'}\nAuthor: ${inputLines[3] || 'APM default'}\nTargets: ${String(options['--target'] ?? 'APM auto-detection')}` : 'APM may write manifests or deployed files. Preview compilation first to inspect planned changes.'}\nOnly proceed for projects you trust.`,
        stripExecution ? 'Strip Hidden Characters' : trustMutation ? 'Apply Trust Decision' : 'Run');
      if (!confirmation) return;
    }
    if (!inputLines && !requiresTerminal(descriptor, options) && descriptor.options.some(o => o.name === '--yes') && options['--yes'] === undefined && await client.supports(descriptor.command, ['--yes'])) {
      options['--yes'] = true; args = buildCommandArguments(descriptor, message.args, options);
    }
    const interactive = !inputLines && requiresTerminal(descriptor, options);
    if (interactive) {
      this.requireTrust();
      const executable = vscode.workspace.getConfiguration('apm', scope.kind === 'workspace' ? vscode.Uri.file(scope.path) : undefined).get<string>('executablePath', 'apm');
      const taskScope = scope.kind === 'workspace' ? vscode.workspace.getWorkspaceFolder(vscode.Uri.file(scope.path)) ?? vscode.TaskScope.Workspace : vscode.TaskScope.Global;
      const env = await this.commandEnvironment(args, scope.kind === 'global' ? homedir() : scope.path, undefined, undefined, scope);
      this.requireTrust();
      if (this.commandTasks.has(context)) throw new Error('An APM task is already running on this page. Stop it before running another command.');
      const task = new vscode.Task({ type: 'apm-command', command: descriptor.id }, taskScope, descriptor.label, 'APM',
        new vscode.ProcessExecution(executable, args, { cwd: scope.kind === 'global' ? homedir() : scope.path, env }), []);
      task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, panel: vscode.TaskPanelKind.Dedicated };
      const active: { execution?: vscode.TaskExecution; cancelled: boolean } = { cancelled: false };
      this.commandTasks.set(context, active);
      const cleanup = () => {
        this.commandTasks.delete(context);
        tracker.dispose();
        context.extra.busy = false; context.extra.taskRunning = false;
      };
      const tracker = trackTaskCompletion(exitCode => {
        if (this.commandTasks.get(context) !== active) return;
        cleanup();
        context.extra.result = active.cancelled ? 'APM task cancelled. Partial changes may remain. See its terminal for output.' :
          exitCode === undefined ? 'APM task ended without an exit code. Review the terminal; partial changes may remain.' :
            `APM task finished with exit code ${exitCode}. See its terminal for output.`;
        if (!active.cancelled && exitCode !== 0) context.extra.error = 'APM task did not complete successfully. Review its terminal.';
        this.send(context); this.scheduleRefresh();
      });
      this.subscriptions.push(tracker);
      context.extra.busy = true; context.extra.taskRunning = true;
      context.extra.result = 'APM task started. Review its terminal output. Use Cancel or Tasks: Terminate Task to stop it.';
      this.send(context);
      try {
        active.execution = await vscode.tasks.executeTask(task);
        if (active.cancelled) active.execution.terminate();
        tracker.setExecution(active.execution);
      } catch (error) {
        cleanup();
        context.extra.result = undefined;
        this.send(context);
        throw error;
      }
      return;
    }
    if (context.controller) throw new Error('Another command is already running on this page.');
    const controller = context.controller = new AbortController();
    try {
      const execute = async () => {
        this.requireTrust();
        if (descriptor.id === 'init' && inputLines && await hasProjectManifest(scope.path)) throw new Error('apm.yml was created while initialization was being configured. Open it instead of overwriting it.');
        this.operation = controller;
        context.commandResult = undefined;
        context.extra.busy = true; context.extra.result = undefined; this.send(context);
        try {
          await beforeExecute?.();
          const ticket = descriptor.id === 'audit' && options['--format'] === 'json' ? this.diagnostics.begin(scope.path) : undefined;
          const result = await this.executeCapturedCommand(scope, descriptor.label, args, {
            controller,
            location: context.webview ? vscode.ProgressLocation.Window : vscode.ProgressLocation.Notification,
            timeoutMs: 30 * 60_000,
            ...(inputLines ? { inputLines } : { onPrompt: (prompt: VariablePrompt) => this.askVariable(prompt) })
          });
          context.commandResult = { ...result, executionScope: { ...scope } };
          context.extra.result = redact(`Exit code: ${result.exitCode}\n${result.stdout}\n${result.stderr}`);
          if ((result.status === 'success' || result.status === 'failed' && !result.error) &&
              descriptor.id === 'audit' && options['--format'] === 'json') {
            let audit: ReturnType<typeof parseAudit>;
            try { audit = parseAudit(result.stdout); }
            catch (error) {
              context.commandResult.status = 'failed';
              context.commandResult.error = redact(error instanceof Error ? error.message : String(error));
              context.extra.error = 'Unrecognized APM JSON audit report. Review APM Output.';
              audit = undefined;
            }
            if (!audit) {
              context.extra.error = 'Unrecognized APM JSON audit report. Review APM Output.';
              if (context.commandResult.status !== 'cancelled') context.commandResult.status = 'failed';
            } else {
              if (result.exitCode !== 0) audit.passed = false;
              await this.publishAudit(context, scope, audit, ticket);
              context.extra.actionResult = { action: 'audit', title: 'Workspace audit', command: redactApmCommand(args),
                status: audit.passed ? 'success' : 'failed', audit, exitCode: result.exitCode, summary: audit.stale ? 'Files changed or a newer audit started. Run the audit again.' : audit.coverage?.complete === false ? 'Audit coverage is incomplete.' : `${audit.findings.length} findings.` };
              if (!audit.passed && context.commandResult) context.commandResult.status = 'failed';
            }
          } else if (result.status === 'cancelled' && descriptor.id === 'audit') {
            context.extra.actionResult = undefined;
          }
          if ((result.status === 'cancelled' || result.status === 'failed' && !context.extra.actionResult?.audit) && !context.extra.error) context.extra.error =
            result.error ?? (result.exitCode !== 0
              ? `APM exited with code ${result.exitCode}. Review the result; diagnostic commands can report findings through a nonzero exit status.`
              : 'APM execution failed. Review the result document and APM Output.');
        } finally {
          this.operation = undefined; context.extra.busy = false; this.send(context);
        }
      };
      if (mutating || descriptor.id === 'outdated') await this.serialize('apm-mutations', execute);
      else await execute();
    } finally {
      context.controller = undefined;
      if (mutating) {
        if (descriptor.id !== 'audit') this.diagnostics.clear();
        if (['install', 'update', 'uninstall'].includes(descriptor.command[0])) {
          if (this.refreshing) await this.refreshing;
          this.updateSnapshots.delete(scopeKey(scope));
        }
        await this.refresh();
      }
    }
  }
  async setup() {
    this.requireTrust();
    const os = platform(), host = vscode.env.remoteName ?? 'this computer';
    const upgrade = !!this.state.version;
    const verb = upgrade ? 'Upgrade' : 'Install';
    const executable = vscode.workspace.getConfiguration('apm').get<string>('executablePath', 'apm');
    const installation = upgrade ? await detectInstallation(executable) : { method: 'unknown' as InstallMethod, writable: false };
    type Choice = vscode.QuickPickItem & { method?: InstallMethod; command?: string[]; guide?: boolean };
    const python = os === 'win32' ? 'python' : 'python3';
    const options: Choice[] = [
      ...(upgrade ? [{ method: 'standalone' as const, label: `${verb} with apm self-update`,
        command: selfUpdateCommand(executable, installation, os) }] : []),
      os === 'win32' ? { method: 'winget', label: `${verb} with WinGet`, command: ['winget', upgrade ? 'upgrade' : 'install', '--id', 'Microsoft.APM', '--exact', '--source', 'winget'] }
        : { method: 'homebrew', label: `${verb} with Homebrew`, command: ['brew', upgrade ? 'upgrade' : 'install', 'apm'] },
      ...(upgrade ? [{ method: 'pipx' as const, label: `${verb} with pipx`, command: ['pipx', 'upgrade', 'apm-cli'] }] : []),
      { method: 'pip', label: `${verb} with Python pip`, command: [python, '-m', 'pip', 'install', ...(upgrade ? ['--upgrade'] : []), 'apm-cli'] }
    ];
    const how: Record<InstallMethod, string> = { homebrew: 'Homebrew', winget: 'WinGet', pipx: 'pipx', pip: 'Python pip', standalone: 'the APM installer', unknown: '' };
    const recommended = options.find(o => o.method === installation.method);
    const others = options.filter(o => o !== recommended && (!upgrade || installation.method === 'unknown' || o.method !== 'pipx'));
    const items: Choice[] = [
      ...(recommended ? [{ ...recommended, description: 'Recommended', detail: `APM was installed with ${how[installation.method]}${installation.path ? ` (${installation.path})` : ''}.` }] : []),
      ...(recommended && others.length ? [{ label: 'Other options', kind: vscode.QuickPickItemKind.Separator }] : []),
      ...others,
      { label: 'Show installation guide', guide: true }
    ];
    const choice = await vscode.window.showQuickPick(items, {
      title: `${verb} APM on ${host}`,
      placeHolder: recommended ? `Recommended: ${recommended.label}` : upgrade ? 'Choose the tool you used to install APM' : 'Choose a package manager that is installed on this computer'
    });
    if (!choice) return;
    if (choice.guide || !choice.command) { await vscode.env.openExternal(vscode.Uri.parse('https://microsoft.github.io/apm/getting-started/installation/')); return; }
    const command = choice.command;
    const selfUpdate = choice.method === 'standalone';
    const detail = selfUpdate
      ? `Downloads and installs the latest APM release.${command[0] === 'sudo' ? ` APM is installed in ${installation.path ? dirname(installation.path) : 'a folder'} owned by an administrator account, so the update runs with sudo. Enter your password in the terminal when asked.` : ''}`
      : `Runs in a terminal on ${host}.${choice.method === 'pip' ? ' Requires Python 3.10 or later.' : ''}${recommended && choice !== recommended ? ` APM appears to be installed with ${how[installation.method]}; using another tool can leave two copies.` : ''}`;
    const shown = command[0] === 'sudo' ? 'sudo apm self-update' : command.join(' ');
    const confirm = await vscode.window.showInformationMessage(`${verb} APM with "${shown}"? ${detail}`, verb);
    if (!confirm) return;
    const task = new vscode.Task({ type: 'apm-install' }, vscode.TaskScope.Global, choice.label, 'APM', new vscode.ProcessExecution(command[0], command.slice(1)), []);
    task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, focus: true, panel: vscode.TaskPanelKind.Dedicated };
    let completed = false;
    const tracker = trackTaskCompletion(exitCode => {
      if (completed) return;
      completed = true;
      tracker.dispose();
      if (exitCode === 0) {
        const previous = this.state.version;
        this.epoch++; this.state.version = undefined; this.state.warning = undefined;
        this.probeSnapshots.clear();
        void this.refreshAll().then(() => {
          const current = this.state.version;
          if (!current) return;
          if (upgrade && current === previous) {
            this.report(new Error(`The ${verb.toLowerCase()} finished, but the APM that VS Code runs (${installation.path ?? executable}) is still ${current}. Check the terminal output, or set apm.executablePath to the new APM.`));
          } else void vscode.window.showInformationMessage(`APM ${current} is ready.`);
        }).catch(error => this.report(error));
      } else this.report(new Error(exitCode === undefined
        ? `APM ${verb.toLowerCase()} ended without an exit code. Review the terminal.`
        : `APM ${verb.toLowerCase()} exited with code ${exitCode}. Review the terminal.`));
    });
    this.subscriptions.push(tracker);
    try { tracker.setExecution(await vscode.tasks.executeTask(task)); }
    catch (error) { tracker.dispose(); throw error; }
  }
}

function openSettings(query: string) {
  return vscode.commands.executeCommand('workbench.action.openSettings', query);
}
function openWalkthrough(context: vscode.ExtensionContext) {
  return vscode.commands.executeCommand('workbench.action.openWalkthrough', `${context.extension.id}#apm.getStarted`, false);
}

let activeExtension: ApmExtension | undefined;

export function activate(context: vscode.ExtensionContext) {
  const extension = new ApmExtension(context);
  activeExtension = extension;
  context.subscriptions.push(extension, vscode.window.registerWebviewViewProvider('apm.browser', {
    resolveWebviewView: view => extension.resolveWebviewView(view)
  }, { webviewOptions: { retainContextWhenHidden: true } }), vscode.window.registerCustomEditorProvider(packageBrowserViewType, {
    openCustomDocument: (uri: vscode.Uri): vscode.CustomDocument => ({ uri, dispose() {} }),
    resolveCustomEditor: (_document: vscode.CustomDocument, panel: vscode.WebviewPanel) => extension.resolvePackageBrowser(panel)
  }, { webviewOptions: { retainContextWhenHidden: true }, supportsMultipleEditorsPerDocument: false }));
  context.subscriptions.push(vscode.window.registerUriHandler({
    handleUri: uri => { void extension.installPackageFromUri(uri).catch(error => extension.report(error)); }
  }));
  context.subscriptions.push(vscode.window.registerCustomEditorProvider(resultViewType, {
    openCustomDocument: uri => ({ uri, dispose: () => extension.disposeResult(uri) }),
    resolveCustomEditor: (document, panel) => extension.resolveResultPage(document, panel)
  }, { webviewOptions: { retainContextWhenHidden: true } }));
  for (const [command, callback] of [
    ...Object.keys(workflowCommands).filter(workflow => workflow !== 'previewInstall' && workflow !== 'policy').map(workflow => [`apm.${workflow}`, (uri?: unknown) => extension.workflow(workflow as Workflow, uri instanceof vscode.Uri ? uri : undefined)] as const),
    ['apm.targets', (uri?: unknown) => extension.showTargets(undefined, uri instanceof vscode.Uri ? uri : undefined)],
    ['apm.dependencies.refresh', () => extension.refreshDependencyTree()],
    ['apm.dependencies.why', (item?: unknown) => extension.explainDependency(item)],
    ['apm.dependencies.find', (uri?: unknown) => extension.findDependencyFile(uri)],
    ['apm.duplicateSkills', () => extension.compareDuplicateSkills()],
    ['apm.auditOptions', () => extension.auditWithOptions()],
    ['apm.auditFile', (uri?: unknown) => extension.auditFile(uri)],
    ['apm.auditStrip', (uri?: unknown) => extension.stripHiddenCharacters(uri)],
    ['apm.actions', () => extension.moreActions()],
    ['apm.policy.review', () => extension.reviewExecutableTrust()],
    ['apm.policy.explain', () => extension.workflow('policy')],
    ['apm.policy.manage', () => extension.manageExecutableTrust()],
    ['apm.marketplace.health', () => extension.marketplaceHealth()],
    ['apm.mcp.discover', () => extension.discoverMcpServers()],
    ['apm.mcp.install', () => extension.installMcpServer()],
    ['apm.restore', () => extension.restoreDependencies(false)],
    ['apm.restoreFrozen', () => extension.restoreDependencies(true)],
    ['apm.lifecycle', () => extension.lifecycleWorkflows()],
    ['apm.reports.dependencies', () => extension.dependencyReports()],
    ['apm.refresh', () => extension.refreshAll()],
    ['apm.refreshPackageDetails', () => extension.refreshPackageDetails()],
    ['apm.copyPackageReference', () => extension.copyPackageReference()],
    ['apm.copyPackageInstallLink', () => extension.copyPackageInstallLink()],
    ['apm.showResultOutput', () => extension.showResultOutput()],
    ['apm.copyResult', (uri?: unknown) => extension.copyResult(uri)],
    ['apm.copyResultCommand', (uri?: unknown) => extension.copyResultCommand(uri)],
    ['apm.rerunResult', (uri?: unknown) => extension.rerunResult(uri)],
    ['apm.openPackageBrowser', () => extension.openPackageBrowser()],
    ['apm.marketplaces', () => extension.openPackageBrowser('marketplaces')],
    ['apm.mcpServers', () => extension.openPackageBrowser('mcp')],
    ['apm.settings', () => openSettings(`@ext:${context.extension.id}`)],
    ...(['catalog', 'installed', 'updates'] as const).map(section => [`apm.views.${section}`, () => extension.toggleSection(section)] as const),
    ['apm.signIn', () => extension.signIn()],
    ['apm.manageAccounts', () => extension.manageAccounts()],
    ['apm.install', () => extension.installPackage()],
    ['apm.installDev', () => extension.installPackage(undefined, false, false, true)],
    ['apm.setup', () => extension.setup()],
    ['apm.filter.installed', () => extension.toggleStatus('@installed')],
    ['apm.filter.updates', () => extension.toggleStatus('@updates')],
    ['apm.filter.dependencies', () => extension.toggleStatus('@dependencies')],
    ['apm.filter.scope.all', () => extension.chooseScope('')],
    ['apm.filter.scope.workspace', () => extension.chooseScope('workspace')],
    ['apm.filter.scope.global', () => extension.chooseScope('global')],
    ['apm.filter.marketplace.all', () => extension.chooseMarketplace(true)],
    ['apm.filter.marketplace.choose', () => extension.chooseMarketplace()],
    ...(['name', 'name-desc', 'marketplace'] as const).map(order => [`apm.filter.sort.${order}`, () => extension.sortBy(order)] as const),
    ['apm.output', () => extension.showOutput()],
    ['apm.getStarted', () => openWalkthrough(context)]
  ] as const) {
    const handler = async (argument?: unknown) => {
      try { await callback(argument); }
      catch (error) { extension.report(error); }
    };
    context.subscriptions.push(vscode.commands.registerCommand(command, handler));
    if (command.startsWith('apm.views.') || command.startsWith('apm.filter.')) {
      context.subscriptions.push(vscode.commands.registerCommand(`${command}.checked`, handler));
    }
  }
}

export async function deactivate() {
  const extension = activeExtension;
  activeExtension = undefined;
  await extension?.shutdown();
}
