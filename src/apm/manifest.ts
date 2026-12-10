import { createHash } from 'node:crypto';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { platform } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isAlias, isNode, parseDocument, visit } from 'yaml';
import { defaultGithubOrigin } from '../auth/repositories';
import { gitPortSuffix, record } from './adapters';
import type { Marketplace } from './types';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const exec = promisify(execFile);
const safeName = (value: string) => value.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^[._]+|[._]+$/g, '') || 'unnamed';

export function metadataPath(root: string, ...components: string[]): string {
  if (!root) return join(...components);
  return `${root}${root.endsWith(sep) ? '' : sep}${join(...components)}`;
}

export async function readOptional(path: string): Promise<string | undefined> {
  try {
    if ((await stat(path)).size > 10 * 1024 * 1024) throw new Error('APM metadata exceeds the 10 MB safety limit.');
    return await readFile(path, 'utf8');
  } catch (error) {
    if (record(error) && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

function marketplaceData(text: string, arrayKey: string, error: string): { data: Record<string, unknown>; entries: unknown[] } {
  const data: unknown = JSON.parse(text);
  if (!record(data) || !Array.isArray(data[arrayKey])) throw new Error(error);
  return { data, entries: data[arrayKey] };
}

/** Reads APM's marketplace registry (current url and legacy owner/repo shapes) without writing it. */
export async function readMarketplaces(home: string, apmHome = join(home, '.apm')): Promise<Marketplace[]> {
  const registryPath = metadataPath(apmHome, 'marketplaces.json');
  const text = await readOptional(registryPath);
  if (text === undefined) return [];
  const { entries } = marketplaceData(text, 'marketplaces', 'Invalid APM marketplace registry.');
  return entries.map((entry: unknown) => {
    if (!record(entry) || typeof entry.name !== 'string') throw new Error('Invalid marketplace registration.');
    const host = typeof entry.host === 'string' ? entry.host : 'github.com';
    const source = typeof entry.url === 'string' && entry.url ? entry.url :
      typeof entry.owner === 'string' && typeof entry.repo === 'string' ?
        `${host === 'github.com' ? '' : `${host}/`}${entry.owner}/${entry.repo}` : '';
    if (!source) throw new Error(`Marketplace ${entry.name} has no readable source.`);
    return { ...entry, name: entry.name, source, ref: typeof entry.ref === 'string' ? entry.ref : typeof entry.branch === 'string' ? entry.branch : 'main', host };
  });
}

export const projectManifestName = 'apm.yml';
export function projectManifestPath(root: string): string { return metadataPath(root, projectManifestName); }
/** Reads the project manifest fresh from disk; cached presence state may be stale. */
export function readProjectManifest(root: string): Promise<string | undefined> { return readOptional(projectManifestPath(root)); }
export async function hasProjectManifest(root: string): Promise<boolean> { return await readProjectManifest(root) !== undefined; }

function marketplaceHost(source: string): string | undefined {
  try { return new URL(source).hostname.toLowerCase() || undefined; }
  catch {
    const segments = source.split('/');
    return segments.length >= 3 && segments[0].includes('.') ? segments[0].toLowerCase() : undefined;
  }
}

/** Reads the root project's catalog declarations without registering or mutating them. */
export async function readProjectMarketplaces(root: string, home: string): Promise<Marketplace[]> {
  const text = await readProjectManifest(root);
  return text === undefined ? [] : parseProjectMarketplaces(text, home);
}

export function parseProjectMarketplaces(text: string, home: string): Marketplace[] {
  const document = parseDocument(text);
  if (document.errors.length) throw document.errors[0];
  visit(document, (_key, node) => {
    if (isAlias(node) || (isNode(node) && 'anchor' in node && node.anchor)) {
      throw new Error('APM does not support YAML anchors or aliases in apm.yml. Expand them and retry.');
    }
  });
  const manifest: unknown = document.toJS();
  if (!record(manifest) || manifest.marketplaces === undefined) return [];
  if (!Array.isArray(manifest.marketplaces)) throw new Error('The project marketplaces field must be a list.');
  const names = new Set<string>();
  return manifest.marketplaces.map((entry: unknown, index: number) => {
    if (!record(entry) || typeof entry.name !== 'string' || !/^[A-Za-z0-9._-]+$/.test(entry.name) ||
      typeof entry.source !== 'string' || !entry.source.trim() ||
      (entry.ref !== undefined && typeof entry.ref !== 'string')) {
      throw new Error(`Invalid project marketplace entry ${index + 1} in apm.yml.`);
    }
    const name = entry.name.trim();
    if (names.has(name.toLowerCase())) throw new Error(`Duplicate project marketplace name "${name}" in apm.yml.`);
    names.add(name.toLowerCase());
    let source = entry.source.trim();
    let ref = typeof entry.ref === 'string' && entry.ref ? entry.ref : undefined;
    const local = isAbsolute(source) || source.startsWith('file://') || source === '~' || source.startsWith('~/') || source.startsWith('~\\');
    const hashIndex = source.indexOf('#');
    if (hashIndex >= 0 && !local) {
      if (ref) throw new Error(`Project marketplace "${name}" cannot combine a source #ref with ref in apm.yml.`);
      ref = source.slice(hashIndex + 1);
      if (!ref || /\.json(?:\?|$)/i.test(source.slice(0, hashIndex))) throw new Error(`Project marketplace "${name}" has an invalid source #ref.`);
      source = source.slice(0, hashIndex);
    }
    if (source.startsWith('~') && !local) {
      throw new Error(`Project marketplace "${name}" has an invalid local source.`);
    }
    if (source === '~' || source.startsWith('~/') || source.startsWith('~\\')) {
      source = resolve(home, source === '~' ? '' : source.slice(2));
    }
    if (source.startsWith('file://')) source = fileURLToPath(source);
    if (/^\.\.?[\\/]/.test(source)) {
      throw new Error(`Project marketplace "${name}" must use an absolute path or a ~/ path in apm.yml.`);
    }
    if (local && !isAbsolute(source)) throw new Error(`Project marketplace "${name}" has an invalid local source.`);
    if (!local && !/^[a-z][a-z0-9+.-]*:\/\//i.test(source) && !/^[^@/:\s]+@[^:/]+:/.test(source)) {
      const segments = source.split('/');
      if (segments.length === 2) source = `${defaultGithubOrigin()}/${source}`;
      else if (segments.length >= 3 && segments[0].includes('.')) source = `https://${source}`;
    }
    return {
      ...entry, name, source, ref: ref ?? 'main', host: marketplaceHost(source) ?? 'github.com', projectDeclared: true
    };
  });
}

export function mergeProjectMarketplaces(registered: readonly Marketplace[], project: readonly Marketplace[]): Marketplace[] {
  return [
    ...registered.filter(marketplace => !project.some(entry => entry.name.toLowerCase() === marketplace.name.toLowerCase())),
    ...project
  ];
}

function escapesRoot(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

export async function resolveContained(root: string, path: string): Promise<string | undefined> {
  const resolvedRoot = await realpath(root), candidate = resolve(resolvedRoot, path);
  if (escapesRoot(resolvedRoot, candidate)) throw new Error('Manifest path escapes its marketplace.');
  let actual: string;
  try { actual = await realpath(candidate); }
  catch (error) { if (record(error) && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return undefined; throw error; }
  if (escapesRoot(resolvedRoot, actual)) throw new Error('Manifest symlink escapes its marketplace.');
  return actual;
}

export async function readContained(root: string, path: string): Promise<string | undefined> {
  const actual = await resolveContained(root, path);
  return actual === undefined ? undefined : readOptional(actual);
}

export async function listContained(root: string, path: string): Promise<Dirent[] | undefined> {
  const actual = await resolveContained(root, path);
  return actual === undefined ? undefined : readdir(actual, { withFileTypes: true });
}

// Mirrors APM's URL-derived cache identity; never used for resolution/auth.
export function cacheShard(source: string): string {
  const scp = source.match(/^([a-zA-Z0-9_][a-zA-Z0-9_.+-]*)@([^:/[\]]+):([^?]+)$/);
  const url = new URL(scp ? `ssh://${scp[1]}@${scp[2]}/${scp[3].replace(/^\//, '')}` : source);
  const hostname = url.hostname.toLowerCase();
  let path = url.pathname.replace(/\/+$/, '').replace(/\.git$/, '');
  if (['github.com', 'gitlab.com', 'bitbucket.org'].includes(hostname)) path = path.toLowerCase();
  const port = gitPortSuffix(url);
  return hash(`${url.protocol}//${url.username ? `${url.username}@` : ''}${hostname}${port}${path}`).slice(0, 16);
}
function cacheRoot(home: string): string {
  if (process.env.APM_CACHE_DIR) return process.env.APM_CACHE_DIR;
  if (platform() === 'win32') return join(process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local'), 'apm', 'Cache');
  if (process.env.XDG_CACHE_HOME) return join(process.env.XDG_CACHE_HOME, 'apm');
  return platform() === 'darwin' ? join(home, 'Library', 'Caches', 'apm') : join(home, '.cache', 'apm');
}
function parseManifest(text: string): Record<string, unknown> {
  try { return marketplaceData(text, 'plugins', 'Marketplace manifest has no plugins array.').data; }
  catch (error) {
    if (error instanceof SyntaxError) throw new Error(`Invalid marketplace manifest JSON: ${error.message}`, { cause: error });
    throw error;
  }
}

export async function readBareFile(path: string, ref: string, filename: string): Promise<string | undefined> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(ref) || filename.startsWith('/') || filename.split(/[\\/]/).includes('..')) throw new Error('Unsafe marketplace ref or path.');
  try {
    const result = await exec('git', ['--git-dir', path, 'show', '--no-ext-diff', '--no-textconv', `${ref}:${filename}`], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0' }, timeout: 15_000, maxBuffer: 10 * 1024 * 1024
    });
    return result.stdout;
  } catch (error) {
    if (record(error) && typeof error.stderr === 'string' && /does not exist in|exists on disk, but not in/.test(error.stderr)) return undefined;
    throw error;
  }
}

async function cachedGitSha(root: string, shard: string, ref: string, project: boolean): Promise<string | undefined> {
  if (/^[a-f0-9]{40}$/i.test(ref)) return ref.toLowerCase();
  try {
    const receipt = await readContained(root, join('git', 'db_v1', `${shard}-${hash(ref)}.ref`));
    if (receipt !== undefined) return /^[a-f0-9]{40}$/i.test(receipt) ? receipt.toLowerCase() : undefined;
    if (!project) return undefined;
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(ref) || ref.includes('..') || ref.includes('//') || ref.endsWith('/')) {
      throw new Error('Unsafe marketplace ref or path.');
    }
    const checkouts = await resolveContained(root, join('git', 'checkouts_v1', shard));
    const bare = await resolveContained(root, join('git', 'db_v1', shard));
    if (!checkouts || !bare) return undefined;
    const revisions = (await readdir(checkouts, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && /^[a-f0-9]{40}$/.test(entry.name));
    if (revisions.length !== 1) return undefined;
    const names = ref.startsWith('refs/')
      ? /^refs\/(?:heads|tags)\//.test(ref) ? [ref] : []
      : [`refs/heads/${ref}`, `refs/tags/${ref}`];
    const packed = await readContained(bare, 'packed-refs') ?? '';
    if (packed && !packed.endsWith('\n')) return undefined;
    const lines = packed.split('\n'), resolved: string[] = [];
    for (const name of names) {
      const indices = lines.flatMap((line, index) => line.endsWith(` ${name}`) ? [index] : []);
      if (indices.length > 1) return undefined;
      const index = indices[0];
      const packedSha = index === undefined ? undefined : /^([a-f0-9]{40}) /i.exec(lines[index])?.[1];
      const peeled = index === undefined ? undefined : /^\^([a-f0-9]{40})$/i.exec(lines[index + 1] ?? '')?.[1];
      const loose = await readContained(bare, name);
      const value = loose?.trim() ?? packedSha;
      if (value !== undefined) {
        if (!/^[a-f0-9]{40}$/i.test(value)) return undefined;
        resolved.push((value.toLowerCase() === packedSha?.toLowerCase() ? peeled ?? value : value).toLowerCase());
      }
    }
    // APM's Git cache does not always record which mutable ref produced a checkout.
    return resolved.length === 1 && resolved[0] === revisions[0].name ? revisions[0].name : undefined;
  } catch (error) {
    if (record(error) && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function marketplaceManifest(marketplace: Marketplace, home: string,
  apmHome = join(home, '.apm')): Promise<{ manifest?: Record<string, unknown>; root?: string; gitDir?: string; ref?: string; notice?: string }> {
  const source = marketplace.source;
  const paths = [...new Set([typeof marketplace.path === 'string' ? marketplace.path : 'marketplace.json', 'marketplace.json', '.github/plugin/marketplace.json', '.claude-plugin/marketplace.json'])];
  if (isAbsolute(source) || source.startsWith('file://')) {
    const path = source.startsWith('file://') ? fileURLToPath(source) : source;
    if ((await stat(path)).isFile()) return { manifest: parseManifest((await readOptional(path))!), root: resolve(path, '..') };
    for (const candidate of paths) {
      const text = await readContained(path, candidate);
      if (text !== undefined) return { manifest: parseManifest(text), root: path };
    }
    for (const candidate of paths) {
      const text = await readBareFile(path, marketplace.ref ?? 'main', candidate);
      if (text !== undefined) return { manifest: parseManifest(text), gitDir: path, ref: marketplace.ref ?? 'main' };
    }
    return { notice: 'No manifest was found in the local marketplace snapshot.' };
  }
  const host = marketplace.host ?? 'github.com';
  let projectGit = false;
  if (marketplace.projectDeclared) {
    const ssh = /^ssh:\/\//i.test(source) || /^[^/@:\s]+@(?:\[[^\]]+\]|[^/:\s]+):/.test(source);
    const direct = /^https:\/\//i.test(source) && /\/marketplace\.json\/*(?:\?.*)?$/.test(source);
    const kind = direct ? 'url' : ssh ? 'git'
      : host === 'github.com' || host.endsWith('.ghe.com') ? 'github'
        : host === 'gitlab.com' ? 'gitlab'
          : /(?:dev\.azure\.com|visualstudio\.com)$/.test(host) ? 'ado' : 'git';
    const ref = direct ? '' : marketplace.ref ?? 'main';
    const cacheSource = source.replace(/^ssh:\/\//i, 'ssh://');
    for (const candidate of direct ? [''] : paths) {
      const identity = [kind, cacheSource, ref, candidate].join('\0');
      const key = `project__${hash(identity).slice(0, 16)}`;
      const text = await readOptional(metadataPath(apmHome, 'cache', 'marketplace', `${key}.json`));
      if (text !== undefined) return { manifest: parseManifest(text) };
    }
    projectGit = kind === 'git';
    if (!projectGit) return { notice: 'The project-declared marketplace has no cached manifest yet. APM will load it when an install or update resolves a package from this catalog.' };
  } else {
    const candidates = [
      marketplace.name, `${safeName(host)}__${marketplace.name}`,
      `git__${safeName(host)}__${safeName(marketplace.name)}`,
      `ado__${safeName(host)}__${safeName(marketplace.name)}`,
      `url__${hash(source).slice(0, 16)}`
    ];
    for (const key of candidates) {
      const text = await readOptional(metadataPath(apmHome, 'cache', 'marketplace', `${safeName(key)}.json`));
      if (text !== undefined) return { manifest: parseManifest(text) };
    }
  }
  if (process.env.APM_NO_CACHE && ['1', 'true', 'yes'].includes(process.env.APM_NO_CACHE.trim())) return { notice: 'APM has caching disabled. Only CLI-provided entry metadata is available.' };
  const segments = source.split('/');
  const qualified = segments.length >= 3 && (segments[0].includes('.') || segments[0] === host);
  const cacheSource = /^(?:[a-z][a-z0-9+.-]*:\/\/|[^@/:\s]+@[^/:\s]+:)/i.test(source)
    ? source : `https://${qualified ? source : `${host}/${source}`}`;
  const shard = cacheShard(cacheSource);
  const root = cacheRoot(home);
  const ref = marketplace.ref ?? 'main';
  const sha = await cachedGitSha(root, shard, ref, projectGit);
  if (sha) {
    let shaRoot: string | undefined;
    try { shaRoot = await resolveContained(root, join('git', 'checkouts_v1', shard, sha)); }
    catch (error) { if (!record(error) || error.code !== 'ENOENT') throw error; }
    if (!shaRoot) return { notice: 'The CLI checkout was evicted; refresh the marketplace to reload full metadata.' };
    const variants = (await readdir(shaRoot, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() && (entry.name === 'full' || /^sparse-[a-f0-9]{16}$/.test(entry.name)));
    for (const candidate of paths) for (const variant of variants) {
      const checkout = join(shaRoot, variant.name);
      const text = await readContained(checkout, candidate);
      if (text !== undefined) return { manifest: parseManifest(text), root: checkout };
    }
  }
  if (projectGit) return { notice: 'The project-declared marketplace has no cached manifest yet. If APM has cached multiple Git revisions, pin the marketplace ref to a commit SHA to select one.' };
  return { notice: 'No persistent marketplace manifest snapshot is available for this transport/version. Only CLI-provided entry metadata is available.' };
}
