import type { CommandDescriptor, Marketplace, PackageItem, Scope } from './apm/types';
import { hasControlCharacters, record } from './apm/adapters';
import { containsUrlCredentials } from './apm/redact';
import { packageActions, type ActionResult, type PackageAction } from './apm/actions';
import { isWorkflow, type Workflow, type ResolvedTarget } from './apm/workflows';
import type { DependencyTreeNode } from './apm/dependencyTree';
import type { McpRegistry, McpServerDetail, McpServerSummary } from './apm/mcpRegistry';

/** `gallery` is the large package browser list; its details pages use `details` with `gallery` set. */
export type Mode = 'browser' | 'details' | 'gallery';
export const browserSections = ['catalog', 'installed', 'updates', 'direct', 'transitive', 'unclassified'] as const;
export type BrowserSection = typeof browserSections[number];
export type PackageSection = Extract<BrowserSection, 'catalog' | 'installed' | 'updates'>;
/** A dependency tree loaded into the package browser window for one scope. */
export interface DependencyTreeView {
  root?: DependencyTreeNode;
  loading?: boolean;
  error?: string;
  /** Installed packages in the scope changed after the tree was loaded. */
  stale?: boolean;
}
export const marketplaceActions = ['add', 'remove', 'ref', 'copy', 'reveal', 'auth', 'checkAccess', 'accounts'] as const;
export type MarketplaceAction = typeof marketplaceActions[number];
/** `user` is APM's marketplace registry; `project` is the selected workspace folder's root `apm.yml`. */
export type MarketplaceScope = 'user' | 'project';
/**
 * Repository authentication the extension uses for a marketplace's metadata and APM commands, from local state only.
 * `host`: the source's HTTPS host must be approved first. Credentials never reach the webview.
 */
export type MarketplaceAuth =
  | ({ status: 'account'; account: string } & MarketplaceRepositoryAuth)
  | ({ status: 'token' | 'none'; github: boolean } & MarketplaceRepositoryAuth)
  | { status: 'host'; host: string };
export interface MarketplaceRepositoryAuth {
  repository: string;
  provider: 'github' | 'gitlab' | 'azure';
  checked?: { at: string; via: string };
}
export interface MarketplaceRow {
  name: string;
  source: string;
  ref?: string;
  /** User registration reconciled from the user manifest (`~/.apm/apm.yml`). */
  manifest?: boolean;
  /** A project declaration with the same name takes precedence in this project. */
  shadowed?: boolean;
  /** Why the entry cannot be copied to the other scope. */
  copyBlocked?: string;
  /** Absent for local and direct JSON URL sources, which APM reads without repository authentication. */
  auth?: MarketplaceAuth;
}
export interface MarketplaceConfig {
  user: MarketplaceRow[];
  userError?: string;
  /** Absent without a local workspace folder. */
  project?: { label: string; manifest: boolean; entries: MarketplaceRow[]; error?: string };
}
/** `details` opens the in-page registry details; `lookup` opens them for a server that may be undeclared; `report` opens the `apm mcp show` text report. */
export const mcpActions = ['add', 'install', 'remove', 'reveal', 'details', 'lookup', 'refreshDetails', 'report', 'browse', 'registry', 'check', 'test'] as const;
export type McpAction = typeof mcpActions[number];
/** `project` is the selected workspace folder's root `apm.yml`; `global` is the user manifest (`~/.apm/apm.yml`). */
export type McpScope = 'project' | 'global';
export interface McpCheckResult {
  status: 'passed' | 'failed' | 'unknown' | 'running';
  details: string[];
}
/** One MCP server from local manifest and lockfile data; environment and header values never reach the webview. */
export interface McpServerRow {
  name: string;
  /** `dependency`: recorded from an installed package; `stale`: still configured but no longer declared. */
  origin: 'registry' | 'customRegistry' | 'selfDefined' | 'dependency' | 'stale';
  transport?: string;
  /** Redacted command line, URL, or custom registry URL. */
  detail?: string;
  version?: string;
  dev?: boolean;
  /** Names of declared environment variables and headers. */
  settings?: string[];
  /** Recorded by the last install, or null when the lockfile cannot be read. */
  configured: boolean | null;
  /** Agent runtimes APM configured the server for. */
  targets: string[];
  requiredBy?: string[];
  check?: McpCheckResult;
  test?: McpCheckResult;
}
export interface McpServerGroup { label: string; manifest: boolean; servers: McpServerRow[]; error?: string; lockfileError?: string }
export interface McpConfig {
  global: McpServerGroup;
  /** Absent without a local workspace folder. */
  project?: McpServerGroup;
}
/** Registry details shown in the package browser's MCP servers page. */
export interface McpDetailView {
  scope: McpScope;
  projectKey?: string;
  name: string;
  /** Set when details were opened from registry discovery rather than a declared-server row. */
  lookup?: boolean;
  /** The pinned version requested, or absent for the latest. */
  version?: string;
  registry?: McpRegistry;
  /** The registry APM would now query differs from `registry`; refresh before adding. */
  registryChanged?: boolean;
  server?: McpServerDetail;
  readmeHtml?: string;
  loading: boolean;
  error?: string;
  fetchedAt?: string;
}
/** `open` shows the search page without a request; `more` continues the current query; `report` runs `apm mcp search` or `apm mcp list`; `close` leaves search and details. */
export const mcpSearchActions = ['open', 'search', 'more', 'refresh', 'report', 'close'] as const;
export type McpSearchAction = typeof mcpSearchActions[number];
/** In-page MCP registry search on the package browser's MCP servers page. */
export interface McpSearchView {
  scope: McpScope;
  projectKey?: string;
  /** The submitted query; empty lists servers. Absent until the first explicit search. */
  query?: string;
  registry?: McpRegistry;
  registryChanged?: boolean;
  results: McpServerSummary[];
  /** The registry has another page for the current query. */
  more: boolean;
  /** Results were truncated or pagination stopped at the extension's limit. */
  limited?: boolean;
  loading: boolean;
  error?: string;
  fetchedAt?: string;
}
export interface State {
  mode: Mode;
  gallery?: boolean;
  trusted: boolean;
  scopes: Scope[];
  scopeKey: string;
  browserSearch?: string;
  hiddenSections?: PackageSection[];
  version?: string;
  warning?: string;
  error?: string;
  errors: string[];
  busy: boolean;
  /** Lists still receiving results during a refresh; absent outside progressive refreshes. */
  loading?: PackageSection[];
  host?: string;
  projectPresent?: boolean;
  targets?: ResolvedTarget[];
  checkedAt?: string;
  catalog: PackageItem[];
  installed: PackageItem[];
  marketplaces: Marketplace[];
  marketplaceConfig?: MarketplaceConfig;
  mcpConfig?: McpConfig;
  mcpDetail?: McpDetailView;
  mcpSearch?: McpSearchView;
  commands: CommandDescriptor[];
  availableCommands: string[];
  result?: string;
  taskRunning?: boolean;
  item?: PackageItem;
  details?: Record<string, unknown>;
  readmeHtml?: string;
  readmeImagesBlocked?: { https: boolean; insecure: boolean };
  actionResult?: ActionResult;
  /** Keyed by scope key; only the package browser window loads trees. */
  dependencyTrees?: Record<string, DependencyTreeView>;
}
export type Message =
  | { type: 'ready' | 'refresh' | 'dependencies' | 'actions' | 'marketplaces' | 'mcpServers' | 'setup' | 'output' | 'trust' | 'settings' | 'readmeImageSettings' | 'cancel' | 'chooseScope' | 'targets' | 'configureTargets' | 'retry' | 'back' | 'openActionResult' }
  | { type: 'scope'; key: string }
  /** With `scopeKey`, installs into or updates only that scope instead of asking for a destination or using the scope filter. */
  | { type: 'install' | 'updateAll'; scopeKey?: string }
  /** Without `scopeKey`, or outside the package browser window, opens the text report for the page's scope. */
  | { type: 'dependencyTree'; scopeKey?: string }
  | { type: 'dependencyTreeText'; scopeKey: string }
  | { type: 'filters'; search: string }
  | { type: 'details'; id: string; scopeKey?: string }
  | { type: 'dependencyWhy'; id: string; scopeKey: string }
  | { type: 'packageAction'; action: PackageAction }
  | { type: 'marketplace'; action: MarketplaceAction; scope?: MarketplaceScope; name?: string; projectKey?: string }
  | { type: 'mcp'; action: McpAction; scope?: McpScope; name?: string; projectKey?: string }
  /** Without `projectKey`, the search resolves the registry for the global scope. */
  | { type: 'mcpSearch'; action: McpSearchAction; query?: string; projectKey?: string }
  | { type: 'external'; url: string }
  | { type: 'workflow'; workflow: Workflow; scopeKey?: string }
  | { type: 'navigate'; id: string }
  | { type: 'openTarget'; target: string };

export function parseMessage(value: unknown): Message {
  if (!record(value) || typeof value.type !== 'string') throw new Error('Invalid webview message.');
  const simple = ['ready', 'refresh', 'dependencies', 'actions', 'marketplaces', 'mcpServers', 'setup', 'output', 'trust', 'settings', 'readmeImageSettings', 'cancel',
    'chooseScope', 'targets', 'configureTargets', 'retry', 'back', 'openActionResult'];
  if (simple.includes(value.type)) return { type: value.type } as Message;
  if (value.type === 'install' || value.type === 'updateAll') {
    if (value.scopeKey !== undefined && typeof value.scopeKey !== 'string') throw new Error('Invalid package scope request.');
    return { type: value.type, ...(typeof value.scopeKey === 'string' ? { scopeKey: value.scopeKey } : {}) };
  }
  if (value.type === 'dependencyTree') {
    if (value.scopeKey !== undefined && typeof value.scopeKey !== 'string') throw new Error('Invalid dependency tree request.');
    return { type: 'dependencyTree', ...(typeof value.scopeKey === 'string' ? { scopeKey: value.scopeKey } : {}) };
  }
  if (value.type === 'dependencyTreeText' && typeof value.scopeKey === 'string') return { type: 'dependencyTreeText', scopeKey: value.scopeKey };
  if (value.type === 'dependencyWhy' && typeof value.id === 'string' && typeof value.scopeKey === 'string') {
    return { type: 'dependencyWhy', id: value.id, scopeKey: value.scopeKey };
  }
  if (value.type === 'details') {
    if (typeof value.id !== 'string' || (value.scopeKey !== undefined && typeof value.scopeKey !== 'string')) throw new Error('Invalid package details request.');
    return { type: 'details', id: value.id, ...(typeof value.scopeKey === 'string' ? { scopeKey: value.scopeKey } : {}) };
  }
  if (value.type === 'workflow' && typeof value.workflow === 'string' && isWorkflow(value.workflow) &&
    (value.scopeKey === undefined || typeof value.scopeKey === 'string')) {
    return { type: 'workflow', workflow: value.workflow, ...(typeof value.scopeKey === 'string' ? { scopeKey: value.scopeKey } : {}) };
  }
  const stringFields: Record<string, string> = { scope: 'key', filters: 'search', external: 'url', navigate: 'id', openTarget: 'target' };
  const field = stringFields[value.type];
  if (field && typeof value[field] === 'string') return { type: value.type, [field]: value[field] } as Message;
  if (value.type === 'marketplace' && marketplaceActions.includes(value.action as MarketplaceAction) &&
    (value.scope === undefined || value.scope === 'user' || value.scope === 'project') &&
    (value.projectKey === undefined || typeof value.projectKey === 'string') &&
    (value.name === undefined || (typeof value.name === 'string' && /^[A-Za-z0-9._-]+$/.test(value.name)))) {
    if (value.action !== 'add' && value.action !== 'accounts' && (value.scope === undefined || value.name === undefined)) throw new Error('Invalid marketplace request.');
    if ((value.scope === 'project' || value.action === 'copy') && !value.projectKey) throw new Error('Invalid marketplace project.');
    return { type: 'marketplace', action: value.action as MarketplaceAction,
      ...(value.scope ? { scope: value.scope as MarketplaceScope } : {}), ...(typeof value.name === 'string' ? { name: value.name } : {}),
      ...(typeof value.projectKey === 'string' ? { projectKey: value.projectKey } : {}) };
  }
  if (value.type === 'mcp' && mcpActions.includes(value.action as McpAction) &&
    (value.scope === undefined || value.scope === 'project' || value.scope === 'global') &&
    (value.projectKey === undefined || typeof value.projectKey === 'string') &&
    (value.name === undefined || (typeof value.name === 'string' && value.name.length <= 256 && !value.name.startsWith('-') && /^\S+$/.test(value.name) && !hasControlCharacters(value.name)))) {
    const targeted = ['remove', 'reveal', 'details', 'lookup', 'refreshDetails', 'report', 'check', 'test'].includes(value.action as string);
    if (targeted && (value.scope === undefined || value.name === undefined)) throw new Error('Invalid MCP server request.');
    if (value.scope === 'project' && !value.projectKey) throw new Error('Invalid MCP server project.');
    return { type: 'mcp', action: value.action as McpAction,
      ...(value.scope ? { scope: value.scope as McpScope } : {}), ...(typeof value.name === 'string' ? { name: value.name } : {}),
      ...(typeof value.projectKey === 'string' ? { projectKey: value.projectKey } : {}) };
  }
  if (value.type === 'mcpSearch' && mcpSearchActions.includes(value.action as McpSearchAction) &&
    (value.projectKey === undefined || typeof value.projectKey === 'string') &&
    (value.query === undefined || (typeof value.query === 'string' && validMcpSearchQuery(value.query)))) {
    if (value.action === 'search' && value.query === undefined) throw new Error('Invalid MCP registry search.');
    return { type: 'mcpSearch', action: value.action as McpSearchAction,
      ...(typeof value.query === 'string' ? { query: value.query.trim() } : {}), ...(typeof value.projectKey === 'string' ? { projectKey: value.projectKey } : {}) };
  }
  if (value.type === 'packageAction' && packageActions.includes(value.action as PackageAction)) return { type: 'packageAction', action: value.action as PackageAction };
  throw new Error('Unknown or malformed webview request.');
}

/** A registry search query that is safe to pass to `apm mcp search` as one argument and carries no URL credentials. */
export function validMcpSearchQuery(query: string): boolean {
  return query.length <= 200 && !hasControlCharacters(query) && !query.trim().startsWith('-') && !containsUrlCredentials(query);
}

export function scopeKey(scope: Scope): string { return `${scope.kind}:${scope.path}`; }
export function isSameScope(a: Scope, b: Scope): boolean { return scopeKey(a) === scopeKey(b); }
/** True only when the item carries a scope equal to `scope`; unscoped items never match. */
export function inScope(item: { scope?: Scope }, scope: Scope): boolean { return !!item.scope && isSameScope(item.scope, scope); }
export function scopeKindLabel(scope: Scope): string { return scope.kind === 'global' ? 'User' : 'Project'; }
/** `compact` controls whether a project name is included. */
export function scopeLabel(scope: Scope, compact = false): string {
  return scope.kind === 'global' ? 'User' : compact ? 'Project' : `Project: ${scope.label}`;
}
