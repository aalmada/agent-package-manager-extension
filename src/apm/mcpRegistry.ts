import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { record } from './adapters';

/** APM's default registry (GitHub's curated MCP registry). */
export const defaultMcpRegistry = 'https://api.mcp.github.com';
/** `explicit`: a server's `registry:` field; `environment`: `MCP_REGISTRY_URL`; `config`: `apm config`. */
export type McpRegistrySource = 'explicit' | 'environment' | 'config' | 'default';
export interface McpRegistry { url: string; source: McpRegistrySource }

/** Command-scoped environment for `apm mcp show` to query the exact selected registry. */
export function mcpRegistryCommandEnvironment(registryUrl: string): Record<string, string> {
  return {
    MCP_REGISTRY_URL: registryUrl,
    ...(registryUrl.startsWith('http://') ? { MCP_REGISTRY_ALLOW_HTTP: '1' } : {})
  };
}

/** A server input's description and flags; values, defaults, and choices never leave the host. */
export interface McpServerInput { name: string; description?: string; required: boolean; secret: boolean }
export interface McpServerRemote { type: string; url?: string; headers: McpServerInput[] }
export interface McpServerPackage {
  registryType?: string; identifier: string; version?: string; runtimeHint?: string; transport?: string;
  environmentVariables: McpServerInput[]; arguments: McpServerInput[];
}
/** Normalized MCP Registry v0.1 `server.json` entry. */
export interface McpServerDetail {
  name: string; title?: string; description?: string; version?: string;
  repositoryUrl?: string; websiteUrl?: string; license?: string;
  status?: string; publishedAt?: string; updatedAt?: string; isLatest?: boolean;
  remotes: McpServerRemote[]; packages: McpServerPackage[];
  /** Publisher README Markdown, when the registry provides one. */
  readme?: string;
}

const serverName = /^[A-Za-z0-9._~-]+(\/[A-Za-z0-9._~-]+)?$/;
const serverVersion = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,255}$/;
const truthy = (value: string | undefined) => ['1', 'true', 'yes'].includes(value?.trim().toLowerCase() ?? '');
const maxResponseBytes = 2 * 1024 * 1024;

export function validMcpServerName(name: string): boolean { return name.length <= 256 && serverName.test(name); }

/** Validates and canonicalizes a registry URL as APM does; embedded credentials are dropped, never sent. */
export function normalizeRegistryUrl(value: string, allowHttp: boolean): string {
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw new Error('The MCP registry URL is not a valid URL.'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:' || !url.hostname) throw new Error('The MCP registry URL must use http:// or https:// and include a host.');
  if (url.search || url.hash || value.includes('?') || value.includes('#')) throw new Error('The MCP registry URL must not include a query string or fragment.');
  if (url.protocol === 'http:' && !allowHttp) {
    throw new Error('APM rejects plain http:// MCP registry URLs here. Configure the registry with apm config or set MCP_REGISTRY_ALLOW_HTTP=1.');
  }
  url.username = ''; url.password = '';
  return url.href.replace(/\/+$/, '');
}

/** Resolves the registry APM would query: explicit, then `MCP_REGISTRY_URL`, then `apm config`, then the default. */
export function resolveMcpRegistry(options: { explicit?: string; env: Record<string, string | undefined>; configValue?: string }): McpRegistry {
  const allowHttp = truthy(options.env.MCP_REGISTRY_ALLOW_HTTP);
  const environment = options.env.MCP_REGISTRY_URL?.trim();
  const explicit = options.explicit?.trim();
  const proxyOnly = truthy(options.env.PROXY_REGISTRY_ONLY) || truthy(options.env.ARTIFACTORY_ONLY);
  const config = options.configValue?.trim();
  if (explicit) {
    const registry = { url: normalizeRegistryUrl(explicit, allowHttp), source: 'explicit' as const };
    if (proxyOnly) {
      const configured = environment ? normalizeRegistryUrl(environment, allowHttp)
        : config ? normalizeRegistryUrl(config, true) : undefined;
      if (!configured || configured !== registry.url) {
        throw new Error(`PROXY_REGISTRY_ONLY is set: refusing direct MCP registry lookup at ${registry.url}. Point MCP_REGISTRY_URL (or the APM: MCP Registry URL setting) at your proxied registry.`);
      }
    }
    return registry;
  }

  const registry: McpRegistry = environment ? { url: normalizeRegistryUrl(environment, allowHttp), source: 'environment' }
    : config ? { url: normalizeRegistryUrl(config, true), source: 'config' } : { url: defaultMcpRegistry, source: 'default' };
  if (proxyOnly && registry.source === 'default') {
    throw new Error(`PROXY_REGISTRY_ONLY is set: refusing direct MCP registry lookup at ${registry.url}. Point MCP_REGISTRY_URL (or the APM: MCP Registry URL setting) at your proxied registry.`);
  }
  return registry;
}

/** Whether resolving the registry could consult `APM_HOME/config.json`. */
export function needsMcpRegistryConfig(explicit: string | undefined, env: Record<string, string | undefined>): boolean {
  const proxyOnly = truthy(env.PROXY_REGISTRY_ONLY) || truthy(env.ARTIFACTORY_ONLY);
  return !env.MCP_REGISTRY_URL?.trim() && (!explicit?.trim() || proxyOnly);
}

/** Reads `mcp_registry_url` from `<APM_HOME>/config.json`; a missing file means unset. */
export async function readConfiguredMcpRegistry(apmHome: string): Promise<string | undefined> {
  let text: string;
  try { text = await readFile(join(apmHome, 'config.json'), 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const data: unknown = JSON.parse(text);
  if (!record(data)) throw new Error('APM config.json must contain an object.');
  return typeof data.mcp_registry_url === 'string' ? data.mcp_registry_url : undefined;
}

const text = (value: unknown, limit = 2000) => typeof value === 'string' && value.trim() ? value.trim().slice(0, limit) : undefined;
function link(value: unknown): string | undefined {
  const candidate = text(value);
  if (!candidate) return undefined;
  try {
    const url = new URL(candidate);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password ? url.href : undefined;
  } catch { return undefined; }
}
const list = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value.filter(record).slice(0, 100) : [];
function inputs(value: unknown, positional = false): McpServerInput[] {
  return list(value).flatMap(entry => {
    const name = text(positional && entry.type === 'positional' ? entry.valueHint ?? entry.name : entry.name ?? entry.valueHint, 200);
    return name ? [{ name, ...(text(entry.description) ? { description: text(entry.description) } : {}), required: entry.isRequired === true, secret: entry.isSecret === true }] : [];
  });
}

/** Keeps documented, display-safe fields of a `/v0.1` server response. */
export function normalizeMcpServer(data: unknown): McpServerDetail {
  if (!record(data) || !record(data.server) || !text(data.server.name)) throw new Error('The MCP registry returned an unexpected response.');
  const server = data.server, meta = record(data._meta) ? data._meta : {};
  const official = record(meta['io.modelcontextprotocol.registry/official']) ? meta['io.modelcontextprotocol.registry/official'] : {};
  const serverMeta = record(server._meta) ? server._meta : {};
  const publisher = record(serverMeta['io.modelcontextprotocol.registry/publisher-provided']) ? serverMeta['io.modelcontextprotocol.registry/publisher-provided'] : {};
  const github = record(publisher.github) ? publisher.github : {};
  const license = record(github.license) ? text(github.license.name) ?? text(github.license.spdx_id) : text(github.license);
  const optional = <T>(key: string, value: T | undefined) => value === undefined ? {} : { [key]: value };
  return {
    name: text(server.name, 256)!,
    ...optional('title', text(server.title, 200)), ...optional('description', text(server.description)), ...optional('version', text(server.version, 256)),
    ...optional('repositoryUrl', record(server.repository) ? link(server.repository.url) : undefined), ...optional('websiteUrl', link(server.websiteUrl)),
    ...optional('license', license), ...optional('status', text(official.status, 50)),
    ...optional('publishedAt', text(official.publishedAt, 50)), ...optional('updatedAt', text(official.updatedAt, 50)),
    ...optional('isLatest', typeof official.isLatest === 'boolean' ? official.isLatest : undefined),
    remotes: list(server.remotes).map(remote => ({ type: text(remote.type, 50) ?? 'unknown', ...optional('url', link(remote.url)), headers: inputs(remote.headers) })),
    packages: list(server.packages).flatMap(entry => {
      const identifier = text(entry.identifier, 500);
      if (!identifier) return [];
      return [{ identifier, ...optional('registryType', text(entry.registryType, 50)), ...optional('version', text(entry.version, 256)),
        ...optional('runtimeHint', text(entry.runtimeHint, 100)), ...optional('transport', record(entry.transport) ? text(entry.transport.type, 50) : undefined),
        environmentVariables: inputs(entry.environmentVariables),
        arguments: [...inputs(entry.runtimeArguments, true), ...inputs(entry.packageArguments, true)] }];
    }),
    ...optional('readme', text(github.readme, 500_000))
  };
}

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

const pageSize = 20;
const maxSearchResponseBytes = 16 * 1024 * 1024;

/** Requests JSON anonymously from an MCP Registry v0.1 API, as APM does (no credentials, no redirects, bounded size). */
async function registryJson(url: string, registry: McpRegistry, fetcher: Fetcher, limit: number, signal: AbortSignal | undefined, notFound: string): Promise<unknown> {
  const timeout = AbortSignal.timeout(15_000);
  const response = await fetcher(url, { headers: { Accept: 'application/json' }, credentials: 'omit', redirect: 'error',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (response.status === 404) throw new Error(`${notFound} Self-hosted registries must implement the MCP Registry v0.1 API.`);
  if (!response.ok) throw new Error(`The MCP registry at ${registry.url} returned HTTP ${response.status}.`);
  const length = Number(response.headers.get('content-length'));
  if (length > limit) {
    void response.body?.cancel().catch(() => undefined);
    throw new Error('The MCP registry response is too large.');
  }
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (reader) {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > limit) {
          await reader.cancel().catch(() => undefined);
          throw new Error('The MCP registry response is too large.');
        }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new Error(`The MCP registry at ${registry.url} returned invalid JSON.`); }
}

/** Fetches one server anonymously from an MCP Registry v0.1 API, as APM does (no credentials). */
export async function fetchMcpServer(name: string, version: string | undefined, registry: McpRegistry, fetcher: Fetcher, signal?: AbortSignal): Promise<McpServerDetail> {
  if (!validMcpServerName(name)) throw new Error(`"${name}" is not a valid MCP registry server name.`);
  if (version !== undefined && !serverVersion.test(version)) throw new Error(`"${version}" is not a valid MCP registry version.`);
  const url = `${registry.url}/v0.1/servers/${encodeURIComponent(name)}/versions/${encodeURIComponent(version ?? 'latest')}`;
  return normalizeMcpServer(await registryJson(url, registry, fetcher, maxResponseBytes, signal,
    `${registry.url} has no MCP server "${name}"${version ? ` at version ${version}` : ''}.`));
}

/** A search result; READMEs and inputs are left to the details page. */
export interface McpServerSummary {
  name: string; title?: string; description?: string; version?: string; status?: string;
  /** Remote transport types, such as `streamable-http`. */
  remotes: string[];
  /** Package registry types, such as `npm` or `oci`. */
  packages: string[];
  /** Transport types exposed by remote endpoints and packages. */
  transports?: string[];
}
export interface McpSearchPage { servers: McpServerSummary[]; nextCursor?: string }

/** Lists the latest version of registry servers, optionally filtered by `query`, one page at a time. */
export async function searchMcpServers(query: string, cursor: string | undefined, registry: McpRegistry, fetcher: Fetcher, signal?: AbortSignal): Promise<McpSearchPage> {
  const params = new URLSearchParams({ limit: String(pageSize), version: 'latest' });
  if (query.trim()) params.set('search', query.trim());
  if (cursor) params.set('cursor', cursor);
  const data = await registryJson(`${registry.url}/v0.1/servers?${params}`, registry, fetcher, maxSearchResponseBytes, signal,
    `${registry.url} does not support listing MCP servers.`);
  if (!record(data) || !Array.isArray(data.servers)) throw new Error('The MCP registry returned an unexpected response.');
  const seen = new Set<string>();
  const servers = data.servers.slice(0, 100).flatMap((entry): McpServerSummary[] => {
    let server: McpServerDetail;
    try { server = normalizeMcpServer(entry); } catch { return []; }
    if (!validMcpServerName(server.name) || seen.has(server.name)) return [];
    seen.add(server.name);
    const unique = (values: (string | undefined)[]) => [...new Set(values.filter((value): value is string => !!value))];
    return [{
      name: server.name, ...(server.title ? { title: server.title } : {}), ...(server.description ? { description: server.description } : {}),
      ...(server.version ? { version: server.version } : {}), ...(server.status ? { status: server.status } : {}),
      remotes: unique(server.remotes.map(remote => remote.type)), packages: unique(server.packages.map(entry => entry.registryType)),
      transports: unique([...server.remotes.map(remote => remote.type), ...server.packages.map(entry => entry.transport)])
    }];
  });
  const metadata = record(data.metadata) ? data.metadata : {};
  const nextCursor = text(metadata.nextCursor, 2000);
  return { servers, ...(nextCursor && servers.length ? { nextCursor } : {}) };
}
