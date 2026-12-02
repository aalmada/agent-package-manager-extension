import { homedir } from 'node:os';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitPortSuffix, hasControlCharacters } from '../apm/adapters';
import { containsUrlCredentials } from '../apm/redact';
import type { Marketplace } from '../apm/types';
import { defaultGithubOrigin, qualifyHostlessSource } from '../auth/repositories';

/** A user-entered marketplace source: `[name=]source[#ref]`. */
export interface MarketplaceEntry { text: string; source: string; name?: string; ref?: string; path?: string; local: boolean; relative?: boolean }

const NAMED = /^([A-Za-z0-9._-]+)=(.+)$/;
const DEFAULT_REF = 'main';
const relativePath = (source: string) => /^\.\.?(?:[\\/]|$)/.test(source);

export function isLocalMarketplaceSource(source: string) {
  return source.startsWith('file://') || source.startsWith('/') || source.startsWith('~') || source.startsWith('\\\\') ||
    /^[A-Za-z]:[\\/]/.test(source) || /^\.\.?(?:[\\/]|$)/.test(source);
}
function isJson(source: string) {
  try { return /\.json$/i.test(new URL(source).pathname); }
  catch { return /\.json$/i.test(source); }
}

export function parseEntry(value: string, workspaceRoot?: string): MarketplaceEntry {
  if (containsUrlCredentials(value)) throw new Error('Do not put passwords or access tokens in marketplace URLs. Remove them and use APM authentication.');
  const text = value.trim();
  if (!text) throw new Error('Marketplace entries cannot be empty.');
  if (hasControlCharacters(text)) throw new Error(`"${text}" is not a valid marketplace source.`);
  const named = NAMED.exec(text);
  const name = named?.[1];
  let source = named ? named[2] : text;
  if (!source || source.startsWith('-')) throw new Error(`"${text}" is not a valid marketplace source.`);
  const local = isLocalMarketplaceSource(source);
  let ref: string | undefined;
  const relative = relativePath(source);
  if (local) {
    if (relative) {
      if (!workspaceRoot) throw new Error(`"${text}": a relative marketplace path requires exactly one local workspace folder; otherwise use an absolute path.`);
      source = resolve(workspaceRoot, source);
    }
    if (source.startsWith('~') && source !== '~' && !/^~[\\/]/.test(source)) throw new Error(`"${text}": use ~/path, not another user's home shorthand.`);
    if (source.startsWith('file://') && source.includes('#')) {
      try {
        const url = new URL(source);
        ref = decodeURIComponent(url.hash.slice(1));
        if (!ref) throw new Error('empty ref');
        url.hash = '';
        source = url.href;
      } catch {
        throw new Error(`"${text}" has an invalid or empty file URI #ref suffix.`);
      }
    }
  } else {
    if (/\s/.test(source)) throw new Error(`"${text}" is not a valid marketplace source.`);
    const hash = source.indexOf('#');
    if (hash >= 0) {
      ref = source.slice(hash + 1); source = source.slice(0, hash);
      if (!ref) throw new Error(`"${text}": the #ref suffix is empty.`);
      if (isJson(source)) throw new Error(`"${text}": marketplace.json URLs do not accept a #ref.`);
    }
  }
  if (!source) throw new Error(`"${text}" has no source.`);
  if (ref && isJson(source)) throw new Error(`"${text}": marketplace.json sources do not accept a #ref.`);
  try { location(source); } catch { throw new Error(`"${text}" is not a valid marketplace source.`); }
  return { text, source, local, ...(relative ? { relative } : {}), ...(name ? { name } : {}), ...(ref ? { ref } : {}) };
}

function localPath(source: string) {
  if (source.startsWith('file://')) return fileURLToPath(source);
  if (source === '~' || /^~[\\/]/.test(source)) return resolve(homedir(), source.slice(2));
  return source;
}

export function addArguments(entry: MarketplaceEntry): string[] {
  return ['marketplace', 'add', entry.local ? localPath(entry.source) : entry.source,
    ...(entry.name ? ['--name', entry.name] : []), ...(entry.ref ? ['--ref', entry.ref] : []), ...(entry.path ? ['--path', entry.path] : [])];
}

/** Normalized location so `owner/repo`, HTTPS, SSH and file URI spellings of one source compare equal. */
export function location(source: string): string {
  const value = source.trim();
  if (isLocalMarketplaceSource(value)) return `file:${resolve(localPath(value)).replace(/[\\/]+$/, '')}`;
  const normalize = (host: string, path: string, suffix = '') => {
    const hostname = host.toLowerCase();
    let normalizedPath = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
    if (/^(?:github\.com|gitlab\.com|bitbucket\.org)(?::\d+)?$/.test(hostname)) normalizedPath = normalizedPath.toLowerCase();
    return `${hostname}/${normalizedPath}${suffix}`;
  };
  const scp = /^[^@/:\s]+@([^:/]+):(.+)$/.exec(value);
  if (scp) return normalize(scp[1], scp[2]);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    const url = new URL(value);
    const host = `${url.hostname}${gitPortSuffix(url)}`;
    if (isJson(value)) return `url:${url.protocol}//${host.toLowerCase()}${url.pathname}${url.search}`;
    return normalize(host, url.pathname, url.search);
  }
  if (/^[^/.]+\/[^/]+$/.test(value)) return normalize('github.com', value);
  const slash = value.indexOf('/');
  return slash < 0 ? value : normalize(value.slice(0, slash), value.slice(slash + 1));
}

function lastSegment(source: string) {
  if (isLocalMarketplaceSource(source)) return basename(localPath(source)).replace(/\.json$/i, '');
  return location(source).split('?')[0].split('/').pop()!.replace(/\.json$/i, '');
}

function supportsRef(source: string) { return !isJson(source); }

function transport(source: string): string | undefined {
  const scp = /^([^@/:\s]+)@[^:/]+:/.exec(source);
  if (scp) return `ssh:${scp[1]}`;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(source) || isLocalMarketplaceSource(source)) return undefined;
  const url = new URL(source);
  return `${url.protocol}${url.username}`;
}

export function matches(entry: MarketplaceEntry, marketplace: Marketplace): boolean {
  const requested = qualifyHostlessSource(entry.source, defaultGithubOrigin());
  const registered = marketplace.host ? qualifyHostlessSource(marketplace.source, `https://${marketplace.host}`) : marketplace.source;
  if (location(requested) !== location(registered)) return false;
  const requestedTransport = transport(entry.source), registeredTransport = transport(marketplace.source);
  if (requestedTransport && registeredTransport && requestedTransport !== registeredTransport) return false;
  if (entry.name && entry.name.toLowerCase() !== marketplace.name.toLowerCase()) return false;
  if (entry.path !== undefined && entry.path !== marketplace.path) return false;
  return !supportsRef(entry.source) || (entry.ref ?? DEFAULT_REF) === (marketplace.ref || DEFAULT_REF);
}

/** Pick an explicit alias so registration cannot replace an unrelated marketplace's manifest-derived name. */
export function defaultName(entry: MarketplaceEntry): string {
  return entry.name ?? (lastSegment(entry.source).replace(/[^A-Za-z0-9._-]+/g, '-') || 'marketplace');
}
