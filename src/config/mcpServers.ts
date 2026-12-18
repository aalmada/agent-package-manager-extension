import { Document, isMap, isNode, isScalar, isSeq, parseDocument, type Pair, type YAMLMap, type YAMLSeq } from 'yaml';
import { hasControlCharacters, record } from '../apm/adapters';
import { containsUrlCredentials, redact, redactArgs } from '../apm/redact';
import type { McpServerGroup, McpServerRow } from '../protocol';

const SECTIONS = ['dependencies', 'devDependencies'] as const;
type Section = typeof SECTIONS[number];
const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : undefined;
const keys = (value: unknown) => record(value) ? Object.keys(value).sort() : [];
const unsafeEdit = 'Cannot safely change this apm.yml automatically. Remove the MCP server entry manually, then run APM: Install.';

function load(source: string): Document {
  const document: Document = parseDocument(source, { keepSourceTokens: true, prettyErrors: false });
  if (document.errors.length) throw new Error(`apm.yml is not valid YAML: ${document.errors[0].message}`);
  return document;
}

function sequence(document: Document, section: Section): YAMLSeq | undefined {
  const node: unknown = document.getIn([section, 'mcp'], true);
  if (node === undefined || node === null || (isScalar(node) && node.value === null)) return undefined;
  if (!isSeq(node)) throw new Error(`The ${section}.mcp field in apm.yml must be a list.`);
  return node;
}

function itemName(item: unknown): string | undefined {
  if (isScalar(item)) return text(item.value);
  return isMap(item) ? text((item as YAMLMap).get('name')) : undefined;
}

function find(document: Document, name: string) {
  for (const section of SECTIONS) {
    const list = sequence(document, section);
    const index = list?.items.findIndex(item => itemName(item) === name) ?? -1;
    if (index >= 0) return { section, list: list!, index };
  }
  return undefined;
}

/** Describes one server without exposing environment or header values. */
function describe(name: string, entry: Record<string, unknown>, origin?: McpServerRow['origin']): McpServerRow {
  const registry = entry.registry;
  const transport = text(entry.transport) ?? text(entry.type);
  const args = Array.isArray(entry.args) ? entry.args.filter((arg): arg is string | number => typeof arg === 'string' || typeof arg === 'number').map(String) : [];
  const command = text(entry.command);
  const url = text(entry.url);
  const detail = command ? redactArgs([command, ...args], true).join(' ') : url ?? (typeof registry === 'string' ? registry : undefined);
  const settings = [...keys(entry.env), ...keys(entry.headers)];
  const version = text(entry.version);
  return {
    name,
    origin: origin ?? (registry === false ? 'selfDefined' : typeof registry === 'string' ? 'customRegistry' : 'registry'),
    ...(transport ? { transport } : {}),
    ...(detail ? { detail: redact(detail) } : {}),
    ...(version ? { version } : {}),
    ...(settings.length ? { settings } : {}),
    configured: false, targets: []
  };
}

/** Servers declared under `dependencies.mcp` and `devDependencies.mcp`, in manifest order. */
export function declaredMcpServers(source: string): McpServerRow[] {
  const document = load(source);
  const manifest: unknown = document.toJS();
  const rows: McpServerRow[] = [];
  for (const section of SECTIONS) {
    const list = sequence(document, section);
    const entries = record(manifest) && record(manifest[section]) && Array.isArray(manifest[section].mcp) ? manifest[section].mcp as unknown[] : [];
    list?.items.forEach((_item, index) => {
      const entry = entries[index];
      const name = typeof entry === 'string' ? text(entry) : record(entry) ? text(entry.name) : undefined;
      if (!name) throw new Error(`Each entry in ${section}.mcp in apm.yml needs a name.`);
      rows.push({ ...describe(name, record(entry) ? entry : {}), ...(section === 'devDependencies' ? { dev: true } : {}) });
    });
  }
  return rows;
}

/** The unredacted `registry` and pinned `version` of a declared server; for host-side registry lookups only. */
export function declaredMcpRegistryReference(source: string, name: string): { registry?: string | false; version?: string } | undefined {
  const document = load(source);
  const location = find(document, name);
  if (!location) return undefined;
  const manifest: unknown = document.toJS();
  const section = record(manifest) ? manifest[location.section] : undefined;
  const entries = record(section) && Array.isArray(section.mcp) ? section.mcp : [];
  const entry: unknown = entries[location.index];
  if (!record(entry)) return {};
  const registry = entry.registry === false ? false : text(entry.registry), version = text(entry.version);
  return { ...(registry !== undefined ? { registry } : {}), ...(version ? { version } : {}) };
}

/** Returns the unredacted server configuration to the extension host only. */
function declaredConfiguration(manifest: string | undefined, name: string): Record<string, unknown> | undefined {
  if (manifest === undefined) return undefined;
  const document = load(manifest), location = find(document, name);
  if (!location) return undefined;
  const value: unknown = document.toJS();
  const section = record(value) ? value[location.section] : undefined;
  const entry: unknown = record(section) && Array.isArray(section.mcp) ? section.mcp[location.index] : undefined;
  return record(entry) ? entry : {};
}

export function mcpServerConfiguration(manifest: string | undefined, lockfile: string | undefined, name: string): Record<string, unknown> {
  const locked = lockedMcpServers(lockfile);
  if ('error' in locked) throw new Error(locked.error);
  if (Object.hasOwn(locked.configs, name) && record(locked.configs[name])) return locked.configs[name];
  const declared = declaredConfiguration(manifest, name);
  if (declared) return declared;
  if (locked.servers.includes(name)) return {};
  throw new Error('This MCP server is no longer available. Refresh and retry.');
}

interface Locked {
  servers: string[];
  targets: Map<string, string[]>;
  configs: Record<string, unknown>;
  owners: Map<string, string[]>;
}

/** MCP state recorded by `apm install` in `apm.lock.yaml`. */
export function lockedMcpServers(source: string | undefined): Locked | { error: string } {
  const locked: Locked = { servers: [], targets: new Map(), configs: {}, owners: new Map() };
  if (source === undefined) return locked;
  const invalid = { error: 'The lockfile is invalid or has an unsupported MCP format.' };
  const document = parseDocument(source);
  if (document.errors.length) return invalid;
  let lock: unknown;
  try { lock = document.toJS(); } catch { return invalid; }
  if (!record(lock)) return invalid;
  const rawVersion = lock.lockfile_version;
  const version = rawVersion === undefined ? '1' :
    typeof rawVersion === 'string' || typeof rawVersion === 'number' ? String(rawVersion) : '';
  if (!['1', '2', '3', '4'].includes(version) ||
      (lock.mcp_servers !== undefined && (!Array.isArray(lock.mcp_servers) || lock.mcp_servers.some(name => typeof name !== 'string'))) ||
      (lock.mcp_configs !== undefined && lock.mcp_configs !== null && !record(lock.mcp_configs)) ||
      (lock.mcp_target_servers !== undefined && lock.mcp_target_servers !== null &&
        (!record(lock.mcp_target_servers) || Object.values(lock.mcp_target_servers).some(names =>
          !Array.isArray(names) || names.some(name => typeof name !== 'string')))) ||
      (lock.mcp_config_provenance !== undefined && lock.mcp_config_provenance !== null &&
        (!record(lock.mcp_config_provenance) || Object.values(lock.mcp_config_provenance).some(value =>
          typeof value !== 'string' && (!Array.isArray(value) || value.some(owner => typeof owner !== 'string'))))) ||
      (lock.deployments !== undefined && !Array.isArray(lock.deployments))) return invalid;
  if (Array.isArray(lock.mcp_servers)) locked.servers = lock.mcp_servers.filter((name): name is string => typeof name === 'string');
  if (record(lock.mcp_configs)) locked.configs = lock.mcp_configs;
  if (record(lock.mcp_target_servers)) {
    for (const [runtime, names] of Object.entries(lock.mcp_target_servers)) {
      if (!Array.isArray(names)) continue;
      for (const name of names) if (typeof name === 'string') locked.targets.set(name, [...(locked.targets.get(name) ?? []), runtime]);
    }
  }
  const own = (name: string, owners: string[]) => locked.owners.set(name, [...new Set([...(locked.owners.get(name) ?? []), ...owners])]);
  if (record(lock.mcp_config_provenance)) {
    for (const [name, value] of Object.entries(lock.mcp_config_provenance)) {
      const owners = (Array.isArray(value) ? value : [value]).filter((owner): owner is string => typeof owner === 'string' && !!owner.trim() && owner !== '.');
      own(name, owners.map(owner => owner.startsWith('bundle:') ? owner.slice('bundle:'.length) : owner));
    }
  }
  if (Array.isArray(lock.deployments)) {
    for (const deployment of lock.deployments) {
      if (!record(deployment) || deployment.target !== 'mcp' || typeof deployment.value !== 'string' || !Array.isArray(deployment.owners)) continue;
      const owners = deployment.owners.filter((owner): owner is string => typeof owner === 'string' && owner !== '.');
      own(deployment.value, owners);
    }
  }
  return locked;
}

/** Rows for one scope: declared servers first, then servers the lockfile records from dependencies or stale declarations. */
export function describeMcpServers(label: string, manifest: string | undefined, lockfile: string | undefined, lockfileReadError?: string): McpServerGroup {
  const group: McpServerGroup = { label, manifest: manifest !== undefined, servers: [] };
  let declared: McpServerRow[] = [];
  try { declared = manifest === undefined ? [] : declaredMcpServers(manifest); }
  catch (error) { group.error = redact(error instanceof Error ? error.message : String(error)); }
  const locked = lockfileReadError ? { error: `Could not read the lockfile: ${redact(lockfileReadError)}` } : lockedMcpServers(lockfile);
  if ('error' in locked) {
    group.lockfileError = locked.error;
    group.servers = declared.map(row => ({ ...row, configured: null }));
    return group;
  }
  const configured = new Set(locked.servers);
  const names = new Set(declared.map(row => row.name));
  const status = (row: McpServerRow): McpServerRow => ({ ...row, configured: configured.has(row.name), targets: [...(locked.targets.get(row.name) ?? [])].sort() });
  group.servers = declared.map(status);
  if (group.error) return group;
  for (const name of locked.servers) {
    if (names.has(name)) continue;
    names.add(name);
    const config = locked.configs[name];
    const requiredBy = locked.owners.get(name) ?? [];
    const row = describe(name, record(config) ? config : {}, requiredBy.length ? 'dependency' : 'stale');
    group.servers.push({ ...status(row), ...(requiredBy.length ? { requiredBy } : {}) });
  }
  return group;
}

export function declaredMcpServerOffset(source: string, name: string): number | undefined {
  const found = find(load(source), name);
  const item = found?.list.items[found.index];
  return isNode(item) ? item.range?.[0] : undefined;
}

function lineStart(source: string, offset: number) { return source.lastIndexOf('\n', offset - 1) + 1; }
function lineEnd(source: string, offset: number) {
  const index = source.indexOf('\n', offset);
  return index < 0 ? source.length : index + 1;
}

/** Removes one declaration and preserves the rest of the file; verifies that nothing else changed. */
export function removeDeclaredMcpServer(source: string, name: string): string {
  const document = load(source);
  const found = find(document, name);
  if (!found) throw new Error(`apm.yml does not declare MCP server "${name}".`);
  const { section, list, index } = found;
  // toJS shares aliased nodes; a deep copy lets verification detect edits that change other references to an anchor.
  const expected: unknown = JSON.parse(JSON.stringify(document.toJS()));
  if (!record(expected) || !record(expected[section]) || !Array.isArray(expected[section].mcp)) throw new Error(unsafeEdit);
  (expected[section].mcp as unknown[]).splice(index, 1);
  const item = list.items[index];
  if (!isNode(item) || !item.range || !list.range) throw new Error(unsafeEdit);
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  let next: string;
  if (list.flow) {
    const copy = list.clone();
    copy.items.splice(index, 1);
    copy.commentBefore = undefined; copy.comment = undefined;
    const rendered = new Document(copy).toString({ lineWidth: 0, flowCollectionPadding: false }).trim();
    next = source.slice(0, list.range[0]) + rendered + source.slice(list.range[1]);
  } else if (list.items.length > 1) {
    const start = lineStart(source, item.range[0]);
    if (!/^[ \t]*-[ \t]*$/.test(source.slice(start, item.range[0]))) throw new Error(unsafeEdit);
    next = source.slice(0, start) + source.slice(lineEnd(source, item.range[1] - 1));
  } else {
    const parent = document.getIn([section], true);
    const pair = isMap(parent) ? (parent.items as Pair[]).find(candidate => isScalar(candidate.key) && candidate.key.value === 'mcp') : undefined;
    const key = pair && isScalar(pair.key) ? pair.key : undefined;
    if (!key?.range || source[key.range[1]] !== ':') throw new Error(unsafeEdit);
    next = source.slice(0, key.range[1]) + ': []' + eol + source.slice(lineEnd(source, item.range[1] - 1));
  }
  let actual: unknown;
  try { actual = load(next).toJS(); } catch { throw new Error(unsafeEdit); }
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(unsafeEdit);
  return next;
}

/** Splits a command line into an argument vector; quotes group words and backslashes stay literal except before quotes. */
export function parseCommandLine(line: string): string[] {
  const args: string[] = [];
  let current = '', quote: '"' | '\'' | undefined, started = false;
  for (let index = 0; index < line.length; index++) {
    const character = line[index];
    if (quote) {
      if (character === quote) quote = undefined;
      else if (quote === '"' && character === '\\' && line[index + 1] === '"') current += line[++index];
      else current += character;
    } else if (character === '"' || character === '\'') { quote = character; started = true; }
    else if (/\s/.test(character)) { if (started) { args.push(current); current = ''; started = false; } }
    else { current += character; started = true; }
  }
  if (quote) throw new Error('Close the quoted argument.');
  if (started) args.push(current);
  return args;
}

/** Problems with a server command line, or undefined when it is usable. */
export function validateCommandLine(line: string): string | undefined {
  let args: string[];
  try { args = parseCommandLine(line); } catch (error) { return error instanceof Error ? error.message : String(error); }
  if (!args.length) return 'Enter the command that starts the server, for example npx -y @modelcontextprotocol/server-fetch.';
  if (args[0].startsWith('-')) return 'Start with the command, not an option.';
  if (args.some(arg => arg.includes('\0') || hasControlCharacters(arg))) return 'Remove control characters.';
  if (args.some(arg => containsUrlCredentials(arg))) return 'Do not put credentials in URLs. Use environment variables in apm.yml instead.';
  return undefined;
}

export function validateServerName(name: string): string | undefined {
  const value = name.trim();
  if (!value || value.startsWith('-') || /[\s\0]/.test(value) || hasControlCharacters(value)) return 'Enter a name without whitespace, leading "-", or control characters.';
  if (containsUrlCredentials(value)) return 'Do not put credentials in URLs.';
  return undefined;
}

export function validateServerUrl(url: string): string | undefined {
  const value = url.trim();
  let parsed: URL;
  try { parsed = new URL(value); } catch { return 'Enter an http:// or https:// URL.'; }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return 'Enter an http:// or https:// URL.';
  if (containsUrlCredentials(value) || parsed.username || parsed.password) return 'Do not put credentials in the URL. Add authentication headers to apm.yml instead.';
  return undefined;
}
