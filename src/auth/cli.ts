import { record } from '../apm/adapters';
import { marketplaceManifest, mergeProjectMarketplaces, readMarketplaces, readProjectMarketplaces } from '../apm/manifest';
import { resolveApmHome } from '../apm/client';
import { marketplaceRepository, remoteSource } from '../apm/remoteMetadata';
import type { Marketplace } from '../apm/types';
import { compareVersions, versionParts } from '../apm/versions';
import { defaultGithubOrigin, qualifyHostlessSource, repositoryFromSource, repositoryFromPackageSource, repositoryKey, sourceOrigin, type Repository, type RepositoryHost } from './repositories';
import { dependencyContext, dependencyDefaultOrigin } from './dependencies';
import type { AccessPass } from '../authentication';

export interface CliCredential {
  repository: Repository;
  token: string;
  username: string;
  scheme: 'basic' | 'bearer';
}

export interface CliAuthentication {
  hosts(): readonly RepositoryHost[];
  knownRepositories(): Promise<readonly Repository[]>;
  credentials(repositories: readonly Repository[], signal?: AbortSignal, pass?: AccessPass): Promise<readonly CliCredential[]>;
}

interface CliEnvironmentOptions {
  version?: () => Promise<string>;
  reportFallback?: (message: string) => void;
}

function hostedJsonCatalog(source: string): boolean {
  try {
    const url = new URL(source);
    return url.protocol === 'https:' && /\/marketplace\.json$/.test(url.pathname.replace(/\/+$/, ''));
  } catch { return false; }
}

const localCommands = new Set(['config', 'compile', 'deps', 'view', 'init', 'target', 'runtime', 'uninstall', 'cache']);
const strictHostVersion = '0.39.2';
const compatibilityError = 'This APM CLI cannot safely route different repository credentials within one operation. ' +
  'Package contents and README support separate accounts, but this operation requires upstream APM repository-credential routing. ' +
  'Use APM with repository-aware Git/SSH authentication outside the extension, or an account with access to all dependencies.';

/** Read-only context collection; APM remains responsible for dependency resolution. */
export async function cliEnvironment(authentication: CliAuthentication, args: readonly string[],
  cwd: string, home: string, signal?: AbortSignal, pass?: AccessPass,
  configuration?: (() => Promise<string>) | CliEnvironmentOptions): Promise<Record<string, string>> {
  const { version: cliVersion, reportFallback } = typeof configuration === 'function' ? { version: configuration } : configuration ?? {};
  signal?.throwIfAborted();
  // Arguments after `--` belong to an MCP server command, not to APM.
  const separator = args.indexOf('--');
  const options = separator < 0 ? args : args.slice(0, separator);
  const field = args[0] === 'view' ? args.indexOf('versions', 1) : -1;
  const remoteVersions = field > 1 && args.slice(1, field).some(value => !value.startsWith('-')) &&
    !args.some(value => value === '--file' || value.startsWith('--file='));
  if (!args.length || options.includes('--help') || options.includes('--version') || (localCommands.has(args[0]) && !remoteVersions)) return {};
  // Scripts are project code, not repository authentication clients.
  if (args[0] === 'run') return {};
  if (args[0] === 'marketplace' && !['add', 'update', 'check'].includes(args[1])) return {};
  const apmHome = resolveApmHome(home, cwd, process.env.APM_HOME, 'authentication context');
  const registered = await readMarketplaces(home, apmHome);
  const repositories = new Map<string, Repository>();
  let unresolvedMarketplaceSource = false;
  let unmanagedRemoteSource = false;
  const addRepository = (repository: Repository | undefined, source: string) => {
    const sshPort = /^ssh:\/\/[^/]+:(\d+)(?:\/|$)/i.exec(source)?.[1];
    if (sshPort && Number(sshPort) !== 22) unmanagedRemoteSource = true;
    if (repository) repositories.set(repositoryKey(repository), repository);
    else if (sourceOrigin(source) || /^(?:ssh|http):\/\//i.test(source)) unmanagedRemoteSource = true;
  };
  const add = (source: unknown, origin: string, packageSource = false) => {
    if (typeof source !== 'string' || /^(?:file:|\/|\.\/|\.\.\/)/.test(source)) return;
    const qualified = qualifyHostlessSource(source, origin);
    const repository = packageSource ? repositoryFromPackageSource(qualified, authentication.hosts()) : repositoryFromSource(qualified, authentication.hosts());
    addRepository(repository, qualified);
  };
  const addMarketplace = async (marketplace: Marketplace, pluginNames: readonly string[]) => {
    if (!/^(?:file:|\/|\.\/|\.\.\/)/.test(marketplace.source) && !hostedJsonCatalog(marketplace.source)) {
      const repository = marketplaceRepository(marketplace, authentication.hosts());
      addRepository(repository, marketplace.source);
    }
    if (!pluginNames.length) return;
    const snapshot = await marketplaceManifest(marketplace, home, apmHome);
    const plugins = snapshot.manifest?.plugins;
    if (Array.isArray(plugins)) {
      for (const pluginName of pluginNames) {
        const plugin = plugins.find(candidate => record(candidate) && candidate.name === pluginName);
        if (record(plugin)) {
          const source = remoteSource(plugin.source, marketplace, authentication.hosts());
          if (source) repositories.set(repositoryKey(source.repository), source.repository);
          else if (record(plugin.source) && [plugin.source.url, plugin.source.repo, plugin.source.repository]
            .some(value => typeof value === 'string' && !!value.trim())) unresolvedMarketplaceSource = true;
        }
      }
    }
  };
  const selectedMarketplaces = new Map<string, Set<string>>();
  function expression(value: string, origin: string) {
    const match = /^([^/@:#]+)@([^/#]+)(?:#.*)?$/.exec(value);
    if (match) {
      const name = match[2].toLowerCase(), plugins = selectedMarketplaces.get(name) ?? new Set<string>();
      plugins.add(match[1]);
      selectedMarketplaces.set(name, plugins);
    } else add(value, origin, true);
  }
  if (args[0] === 'marketplace') {
    if (args[1] === 'add') {
      if (!hostedJsonCatalog(args[2] ?? '')) add(args[2], defaultGithubOrigin());
    }
    else for (const marketplace of registered.filter(entry => !args[2] || entry.name === args[2])) await addMarketplace(marketplace, []);
  } else {
    // MCP installs name servers, not packages.
    const mcp = options.some(value => value === '--mcp' || value.startsWith('--mcp='));
    const global = options.includes('--global') || options.includes('-g');
    const root = global ? apmHome : cwd;
    const { expressions, defaultOrigin } = remoteVersions
      ? { expressions: [], defaultOrigin: await dependencyDefaultOrigin(root) }
      : await dependencyContext(root);
    const versionPackageArgs = remoteVersions ? args.slice(1, field).filter(value => !value.startsWith('-')) : [];
    const positional = remoteVersions ? versionPackageArgs.slice(-1) : options.slice(1).filter(value => !value.startsWith('-'));
    if (!mcp) for (const arg of positional) expression(arg, defaultOrigin);
    for (const dependency of expressions) expression(dependency, defaultOrigin);
    if (selectedMarketplaces.size) {
      const effective = global ? registered : mergeProjectMarketplaces(registered, await readProjectMarketplaces(root, home));
      for (const [name, plugins] of selectedMarketplaces) {
        const marketplace = effective.find(entry => entry.name.toLowerCase() === name);
        if (marketplace) await addMarketplace(marketplace, [...plugins]);
      }
    }
  }
  signal?.throwIfAborted();
  if (args[0] !== 'marketplace' && (unmanagedRemoteSource || unresolvedMarketplaceSource ||
      [...repositories.values()].some(repository => repository.provider !== 'github' || repository.origin !== 'https://github.com'))) {
    reportFallback?.('This operation includes repositories that require APM credential routing. Using APM CLI authentication (provider environment, Git credential helpers, or SSH); ' +
      'extension-managed repository tokens are not injected. Saved tokens can still be used for metadata browsing.');
    return {};
  }
  const selected = repositories.size ? await authentication.credentials([...repositories.values()], signal, pass) : [];
  signal?.throwIfAborted();
  if (!selected.length) return {};
  const tokens = new Set(selected.map(credential => credential.token));
  const origins = new Set([...repositories.values()].map(repository => repository.origin));
  const describe = (entries: readonly Repository[]) => entries.map(repository => `${repository.origin}/${repository.path}`).join(', ');
  if (tokens.size > 1) throw new Error(`${compatibilityError} Different credentials are required by: ${describe(selected.map(entry => entry.repository))}.`);
  if (origins.size > 1) throw new Error(`${compatibilityError} Multiple repository origins are involved: ${describe([...repositories.values()])}.`);
  if (selected.some(credential => credential.repository.provider === 'azure' && credential.scheme === 'bearer')) {
    throw new Error(`${compatibilityError} Azure bearer credentials are not supported by this CLI.`);
  }
  // Scoped marketplace operations have one concrete source. A resolver operation
  // can discover new repositories that the current CLI cannot credential-scope.
  if (args[0] !== 'marketplace' && !remoteVersions) {
    const bindings = await authentication.knownRepositories();
    signal?.throwIfAborted();
    const outside = bindings.filter(repository => !repositories.has(repositoryKey(repository)));
    if (outside.length) throw new Error(`${compatibilityError} Saved bindings outside this operation: ${describe(outside)}.`);
  }
  const credential = selected[0];
  if (credential.repository.provider === 'github') {
    if (credential.repository.origin !== defaultGithubOrigin()) {
      throw new Error(`${compatibilityError} The selected GitHub repository does not match GITHUB_HOST. ` +
        'Use a matching GITHUB_HOST or repository-aware Git/SSH authentication.');
    }
    if (!cliVersion) throw new Error('Cannot verify APM supports strict host credentials. Upgrade APM and retry.');
    const version = await cliVersion();
    signal?.throwIfAborted();
    if (!versionParts(version) || compareVersions(version, strictHostVersion) < 0) {
      throw new Error(`APM ${strictHostVersion} or newer is required to safely use extension-managed GitHub credentials.`);
    }
    const environment: Record<string, string> = {};
    for (const name of Object.keys(process.env)) if (name.startsWith('GITHUB_APM_PAT_')) environment[name] = '';
    return { ...environment, APM_STRICT_HOST_CREDENTIALS: '1', GITHUB_APM_PAT: credential.token };
  }
  if (credential.repository.provider === 'gitlab') return { GITLAB_APM_PAT: credential.token };
  return { ADO_APM_PAT: credential.token };
}
