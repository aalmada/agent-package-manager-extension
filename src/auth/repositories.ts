export type Repository = { provider: 'github' | 'gitlab' | 'azure'; origin: string; path: string };
export type RepositoryHost = Pick<Repository, 'origin' | 'provider'>;

const defaults: readonly RepositoryHost[] = [
  { origin: 'https://github.com', provider: 'github' },
  { origin: 'https://gitlab.com', provider: 'gitlab' },
  { origin: 'https://dev.azure.com', provider: 'azure' }
];

export function repositoryHosts(hosts: readonly RepositoryHost[] = []): readonly RepositoryHost[] {
  return [...defaults, ...hosts.filter(host => validOrigin(host.origin) && !defaults.some(item => item.origin === host.origin))];
}

export function validOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return url.protocol === 'https:' && !url.username && !url.password && url.origin === origin;
  } catch { return false; }
}

/** APM resolves unqualified GitHub sources against GITHUB_HOST, or github.com. */
export function defaultGithubOrigin(): string {
  const raw = process.env.GITHUB_HOST?.trim();
  if (!raw) return 'https://github.com';
  const value = raw.replace(/^https?:\/\//i, '').replace(/\/$/, '');
  const match = /^([A-Za-z0-9_.-]+)(?::(\d+))?$/.exec(value);
  const host = match?.[1].toLowerCase().replace(/\.+$/, '');
  const port = match?.[2];
  if (!host || host.length > 253 ||
      !/^[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]*[a-z0-9_])?)*$/.test(host) ||
      (port !== undefined && (Number(port) < 1 || Number(port) > 65535))) {
    throw new Error('GITHUB_HOST must be a valid hostname, optionally followed by a port.');
  }
  try { return new URL(`https://${host}${port ? `:${port}` : ''}`).origin; }
  catch { throw new Error('GITHUB_HOST must be a valid hostname, optionally followed by a port.'); }
}

/** Qualify APM's hostless shorthand without changing explicit hosts or local paths. */
export function qualifyHostlessSource(source: string, origin: string): string {
  const first = source.split('/')[0];
  if (!source.includes('/') || !first || first.startsWith('~') || /[.:@\\]/.test(first)) return source;
  return `${origin}/${source}`;
}

function safePath(path: string, spaces = false): boolean {
  return path.split('/').every(part => !!part && !['.', '..'].includes(part) &&
    (spaces ? /^[\w .-]+$/ : /^[\w.-]+$/).test(part));
}

function providerRepositoryPath(host: RepositoryHost, url: URL, path: string): string | undefined {
  if (!safePath(path, host.provider === 'azure')) return undefined;
  const parts = path.split('/');
  if (host.provider === 'github' && parts.length !== 2) return undefined;
  if (host.provider === 'gitlab' && parts.length < 2) return undefined;
  if (host.provider !== 'azure') return path;
  const legacy = url.hostname.endsWith('.visualstudio.com');
  if (!legacy && parts.length === 3 && !parts.includes('_git')) parts.splice(2, 0, '_git');
  const marker = legacy ? 1 : 2;
  return parts.length === marker + 2 && parts[marker] === '_git' ? parts.join('/') : undefined;
}

/** HTTPS origin of a remote Git source, whether or not its host is approved. */
export function sourceOrigin(source: string): string | undefined {
  const value = source.trim();
  const ssh = /^[^/@:\s]+@([^/:\s]+):/.exec(value) ?? /^ssh:\/\/[^/@:\s]+@([^/:\s]+)[/:]/.exec(value);
  if (ssh) return `https://${ssh[1].toLowerCase()}`;
  if (/^https:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      return url.username || url.password ? undefined : url.origin;
    } catch { return undefined; }
  }
  const qualified = /^([a-z0-9_-]+(?:\.[a-z0-9_-]+)*\.(?:[a-z0-9_-]+\.?)?(?::\d{1,5})?)\/[^/\s]+\/[^\s]+$/i.exec(value);
  return qualified ? `https://${qualified[1].toLowerCase()}` : undefined;
}

export function repositoryFromSource(source: string, hosts: readonly RepositoryHost[] = []): Repository | undefined {
  if (!source || /[\\\t\r\n?]/.test(source)) return undefined;
  let value = source.split('#')[0].replace(/\/$/, '').replace(/\.git$/, '');
  const qualified = /^([^/:]+)\/(.+)$/.exec(value);
  if (qualified && repositoryHosts(hosts).some(host => new URL(host.origin).host === qualified[1])) value = `https://${value}`;
  if (/^[\w.-]+\/[\w.-]+$/.test(value)) value = `https://github.com/${value}`;
  const scp = /^git@([^/:]+):(.+)$/.exec(value);
  if (scp) value = `https://${scp[1]}/${scp[2]}`;
  else if (value.startsWith('ssh://')) {
    if (!/^ssh:\/\/git@[^/]+\/.+$/.test(value)) return undefined;
    value = value.replace(/^ssh:\/\/git@/, 'https://');
  }
  const azureSsh = /^https:\/\/ssh\.dev\.azure\.com\/v3\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(value);
  if (azureSsh) value = `https://dev.azure.com/${azureSsh[1]}/${azureSsh[2]}/_git/${azureSsh[3]}`;
  // Check before URL parsing, which would otherwise normalize traversal away.
  const rawPath = value.match(/^https:\/\/[^/]+\/(.*)$/)?.[1];
  if (!rawPath || /%2f|%5c/i.test(rawPath)) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return undefined;
    const host = repositoryHosts(hosts).find(item => item.origin === url.origin);
    if (!host) return undefined;
    const path = providerRepositoryPath(host, url, rawPath.split('/').map(part => decodeURIComponent(part)).join('/'));
    return path ? { ...host, path } : undefined;
  } catch { return undefined; }
}

function azurePackageRepository(value: string, hosts: readonly RepositoryHost[]): Repository | undefined {
  const azure = /^(https:\/\/[^/]+\/.+\/_git\/[^/]+)\/(.+)$/.exec(value);
  if (!azure) return undefined;
  const repository = repositoryFromSource(azure[1], hosts);
  if (repository?.provider !== 'azure') return undefined;
  try {
    if (/%2f|%5c/i.test(azure[2]) || !safePath(azure[2].split('/').map(decodeURIComponent).join('/'), true)) return undefined;
  } catch { return undefined; }
  return repository;
}

/** APM package expressions may address a path within a repository. */
export function repositoryFromPackageSource(source: string, hosts: readonly RepositoryHost[] = []): Repository | undefined {
  const direct = repositoryFromSource(source, hosts);
  if (direct) return direct;
  if (!source || /[\\\t\r\n?]/.test(source)) return undefined;
  let value = source.split('#')[0];
  const qualified = /^([^/:]+)\/(.+)$/.exec(value);
  if (qualified?.[1].includes('.')) value = `https://${value}`;
  const azure = azurePackageRepository(value, hosts);
  if (azure) return azure;
  const match = /^(?:(https:\/\/[^/]+\/|ssh:\/\/git@[^/]+\/|git@[^/:]+:)|((?:github\.com\/)?))([^/]+)\/([^/]+)\/(.+)$/.exec(value);
  if (!match) return undefined;
  const suffix = match[5];
  try {
    if (/%2f|%5c/i.test(suffix) || !safePath(suffix.split('/').map(decodeURIComponent).join('/'))) return undefined;
  } catch { return undefined; }
  const repository = repositoryFromSource(`${match[1] ?? match[2]}${match[3]}/${match[4]}`, hosts);
  return repository?.provider === 'github' ? repository : undefined;
}

export function githubApiBase(origin: string): string {
  if (origin === 'https://github.com') return 'https://api.github.com';
  const url = new URL(origin);
  return url.hostname.endsWith('.ghe.com') ? `https://api.${url.host}` : `${origin}/api/v3`;
}

export function repositoryProbeUrl(repository: Repository): string {
  const { origin, path, provider } = repository;
  if (provider === 'github') return `${githubApiBase(origin)}/repos/${path}`;
  if (provider === 'gitlab') return `${origin}/api/v4/projects/${encodeURIComponent(path)}`;
  const parts = path.split('/').map(part => encodeURIComponent(part));
  const repo = parts.pop();
  parts.pop();
  return `${origin}/${parts.join('/')}/_apis/git/repositories/${repo}?api-version=7.1`;
}

export function repositoryForRequest(url: URL, hosts: readonly RepositoryHost[] = []): Repository | undefined {
  if (url.protocol !== 'https:' || url.username || url.password || /%2e|%5c/i.test(url.pathname)) return undefined;
  let source: string | undefined;
  if (url.origin === 'https://raw.githubusercontent.com') {
    const parts = url.pathname.slice(1).split('/');
    if (parts.length >= 4) source = `https://github.com/${parts.slice(0, 2).join('/')}`;
  } else {
    for (const host of repositoryHosts(hosts)) {
      if (host.provider === 'github') {
        const api = new URL(githubApiBase(host.origin));
        const prefix = api.pathname === '/' ? '' : api.pathname;
        if (url.origin !== api.origin) continue;
        const match = new RegExp(`^${prefix}/repos/([^/]+/[^/]+)(?:/(?:contents(?:/.*)?|git/(?:trees|blobs)/[^/]+|readme))?/?$`).exec(url.pathname);
        if (match) source = `${host.origin}/${match[1]}`;
      } else if (host.provider === 'gitlab' && url.origin === host.origin) {
        const match = /^\/api\/v4\/projects\/([^/]+)(?:\/repository\/(?:files\/[^/]+(?:\/raw)?|tree))?\/?$/.exec(url.pathname);
        if (match) {
          try { source = `${host.origin}/${decodeURIComponent(match[1])}`; } catch { return undefined; }
        }
      } else if (host.provider === 'azure' && url.origin === host.origin) {
        const match = /^\/(.+)\/_apis\/git\/repositories\/([^/]+)(?:\/(?:items|trees|blobs)(?:\/[^/]+)?)?\/?$/.exec(url.pathname);
        if (match) source = `${host.origin}/${match[1]}/_git/${match[2]}`;
      }
      if (source) break;
    }
  }
  return source ? repositoryFromSource(source, hosts) : undefined;
}

export function repositoryKey(repository: Repository): string {
  const path = repository.provider === 'github' ? repository.path.toLowerCase() : repository.path;
  return `${repository.provider}:${repository.origin}/${path}`;
}
