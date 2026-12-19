import { record } from './adapters';
import { isSameScope } from '../protocol';
import { catalogApmHome, type PackageItem, type Scope, type UpdateRow } from './types';
import { compareVersions, versionParts } from './versions';

export function getUpdateBadge(state: { trusted: boolean; version?: string; warning?: string; installed: readonly PackageItem[] }): { value: number; tooltip: string } | undefined {
  if (!state.trusted || !state.version) return undefined;
  const packages = state.installed.filter(item => item.updateStatus === 'outdated');
  const cliUpdate = !!state.warning;
  const value = packages.length + Number(cliUpdate);
  if (!value) return undefined;
  const parts: string[] = [];
  if (packages.length) parts.push(`${packages.length} package update${packages.length === 1 ? '' : 's'}`);
  if (cliUpdate) parts.push('1 APM CLI update');
  const cached = packages.some(item => item.updateStale) ? ' (includes saved package update results)' : '';
  return { value, tooltip: `${parts.join(' and ')} available${cached}` };
}

export function samePackage(a: PackageItem, b: PackageItem): boolean {
  if (a.sourceIdentity && b.sourceIdentity) return a.sourceIdentity === b.sourceIdentity;
  const differentCatalog = (entry: PackageItem, installed: PackageItem) => typeof entry.metadata?.catalogSource === 'string' &&
    installed.metadata?.catalogContext !== undefined && entry.metadata.catalogSource !== installed.metadata.catalogContext;
  if (differentCatalog(a, b) || differentCatalog(b, a)) return false;
  return a.id === b.id ||
    (!!a.marketplace && a.marketplace.toLowerCase() === b.marketplace.toLowerCase() && a.name === b.name);
}

/** Display name of a package's marketplace, preferring its current registered name. */
export function marketplaceLabel(item: PackageItem): string {
  return item.catalogMarketplace || item.marketplace || '';
}

/**
 * Adds catalog descriptions and display-only marketplace names to installed packages without changing their CLI identity.
 * With `registered`, a recorded marketplace name shows its registered spelling; direct installations and names that are
 * no longer registered show the marketplace of their unique catalog source. Without it, only direct installations change.
 */
export function withCatalogInfo(installed: readonly PackageItem[], catalog: readonly PackageItem[], registered?: readonly { name: string }[]): PackageItem[] {
  // Lock files keep the name as typed in `plugin@marketplace`; APM resolves it case-insensitively.
  const names = registered && new Map(registered.map(marketplace => [marketplace.name.toLowerCase(), marketplace.name]));
  return installed.map(source => {
    const item: PackageItem = { ...source };
    delete item.catalogMarketplace;
    const matches = catalog.filter(entry => samePackage(entry, item));
    const context = typeof item.metadata?.catalogContext === 'string' ? item.metadata.catalogContext : undefined;
    const contextual = context ? matches.filter(entry => entry.metadata?.catalogSource === context) : [];
    const named = item.marketplace ? matches.filter(entry =>
      entry.marketplace.toLowerCase() === item.marketplace.toLowerCase()) : [];
    const homeMatches = contextual.length ? contextual : named.length ? named : matches;
    const catalogHome = homeMatches.map(entry => entry.metadata ? Reflect.get(entry.metadata, catalogApmHome) : undefined)
      .find((value): value is string => typeof value === 'string');
    if (catalogHome) item.metadata = { ...item.metadata, [catalogApmHome]: catalogHome };
    const description = item.description || matches.find(entry => entry.description)?.description;
    if (description) item.description = description;
    const marketplaces = new Set(matches.map(entry => entry.marketplace));
    const current = item.marketplace ? names?.get(item.marketplace.toLowerCase()) : undefined;
    // An ambiguous source keeps its recorded or repository label rather than naming one of several marketplaces.
    if (current) {
      if (current !== item.marketplace) item.catalogMarketplace = current;
    } else if ((!item.marketplace || names) && marketplaces.size === 1) item.catalogMarketplace = [...marketplaces][0];
    return item;
  });
}

function sameScope(a: Scope | undefined, b: Scope | undefined): boolean {
  return !a || !b || isSameScope(a, b);
}

export function withInstallations(catalog: readonly PackageItem[], installed: readonly PackageItem[]): PackageItem[] {
  return catalog.map(item => {
    const installations = installed.filter(candidate => samePackage(item, candidate));
    const update = installations.find(candidate => candidate.updateStatus === 'outdated')
      ?? installations.find(candidate => candidate.updateStatus === 'failed' || candidate.updateStatus === 'unknown')
      ?? installations.find(candidate => candidate.updateStatus === 'not-comparable')
      ?? installations.find(candidate => candidate.updateStatus === 'unchecked')
      ?? installations[0];
    return { ...item, installations, installed: installations.length > 0, updateStatus: update?.updateStatus,
      latestVersion: update?.latestVersion, updateStale: update?.updateStale };
  });
}

function revision(item: PackageItem): string {
  const lock = record(item.metadata?.lock) ? item.metadata.lock : undefined;
  return JSON.stringify([lock?.resolved_commit, lock?.resolved_ref]);
}

export function findInstalledPackage(item: PackageItem, installed: readonly PackageItem[]): PackageItem | undefined {
  const candidates = installed.filter(candidate => sameScope(item.scope, candidate.scope));
  return candidates.find(candidate => candidate.id === item.id && samePackage(item, candidate)) ?? candidates.find(candidate => samePackage(item, candidate));
}

function installReferenceIdentity(value: string): string | undefined {
  const reference = value.split('#', 1)[0];
  let host = 'github.com';
  let path: string;
  try {
    if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(reference)) {
      const url = new URL(reference);
      host = url.hostname.toLowerCase();
      path = url.pathname;
    } else {
      const ssh = /^git@([^:]+):(.+)$/.exec(reference);
      if (ssh) {
        host = ssh[1].toLowerCase();
        path = ssh[2];
      } else {
        const parts = reference.split('/');
        if (parts[0].includes('.')) host = parts.shift()!.toLowerCase();
        path = parts.join('/');
      }
    }
  } catch {
    return undefined;
  }

  const parts = path.split('/').filter(Boolean);
  if (parts.length < 2) return undefined;
  if (host === 'www.github.com') host = 'github.com';
  if (host === 'github.com') {
    const owner = parts.shift()!.toLowerCase();
    const repository = parts.shift()!.replace(/\.git$/i, '').toLowerCase();
    return JSON.stringify([host, owner, repository, ...parts]);
  }
  return JSON.stringify([host, ...parts]);
}

/** Match an install URI reference to one refreshed package without folding case-sensitive package subpaths. */
export function findInstalledByInstallReference(reference: string, installed: readonly PackageItem[]): PackageItem | undefined {
  const expressionMatches = installed.filter(item => item.metadata?.installExpression === reference);
  if (expressionMatches.length) return expressionMatches.length === 1 ? expressionMatches[0] : undefined;

  const identity = installReferenceIdentity(reference);
  if (!identity) return undefined;
  const matches = installed.filter(item => [
    item.metadata?.cliIdentity, item.metadata?.lockIdentity, item.metadata?.installExpression
  ].some(value => typeof value === 'string' && installReferenceIdentity(value) === identity));
  return matches.length === 1 ? matches[0] : undefined;
}

const catalogSource = 'marketplace catalog';

function catalogResult(item: PackageItem): boolean {
  const update = record(item.metadata?.update) ? item.metadata.update : undefined;
  return typeof update?.source === 'string' && update.source.startsWith(catalogSource);
}

/** Compares marketplace-installed versions with already-fetched, non-stale catalog entries; runs no APM command. */
export function applyCatalogVersions(installed: readonly PackageItem[], catalog: readonly PackageItem[]): PackageItem[] {
  return installed.map(item => {
    if (!item.marketplace || !versionParts(item.version)) return item;
    const entry = catalog.find(candidate => !candidate.metadata?.stale && candidate.marketplace.toLowerCase() === item.marketplace.toLowerCase() &&
      candidate.name === item.name && samePackage(candidate, item));
    if (!entry || !versionParts(entry.version)) return item;
    const row: UpdateRow = { package: String(item.metadata?.lockIdentity ?? item.metadata?.cliIdentity ?? item.name), current: item.version,
      latest: entry.version, status: compareVersions(item.version, entry.version) < 0 ? 'outdated' : 'current', source: `${catalogSource}: ${item.marketplace}` };
    return { ...item, updateStatus: row.status, latestVersion: row.latest, updateStale: undefined, metadata: { ...item.metadata, update: row } };
  });
}

function matchRow(item: PackageItem, updates: readonly UpdateRow[]): UpdateRow | undefined {
  const identities = [item.metadata?.cliIdentity ?? item.name, item.metadata?.lockIdentity].filter((value): value is string => typeof value === 'string');
  // APM prints repository identities in lower case.
  return updates.find(update => identities.includes(update.package)) ??
    updates.find(update => identities.some(identity => identity.toLowerCase() === update.package.toLowerCase()));
}

/** A definitive APM result wins; an unknown or missing APM result keeps a catalog comparison. */
export function applyUpdateRows(installed: readonly PackageItem[], updates: readonly UpdateRow[]): PackageItem[] {
  return installed.map(item => {
    const row = matchRow(item, updates);
    if ((!row || row.status === 'unknown') && catalogResult(item)) return item;
    return {
      ...item, updateStatus: row?.status ?? 'unknown', latestVersion: row?.latest, updateStale: undefined,
      metadata: { ...item.metadata, ...(row ? { update: row } : {}) }
    };
  });
}

export function retainUpdateResults(installed: readonly PackageItem[], previous: readonly PackageItem[], stale = true): PackageItem[] {
  return installed.map(item => {
    const prior = previous.find(candidate => sameScope(item.scope, candidate.scope) && samePackage(item, candidate) &&
      candidate.version === item.version && revision(candidate) === revision(item) &&
      (!catalogResult(candidate) || candidate.metadata?.catalogContext === item.metadata?.catalogContext));
    // A fresh catalog comparison is newer than a saved catalog result and better than no result.
    if (catalogResult(item) && (!prior || catalogResult(prior) || !['current', 'outdated', 'not-comparable'].includes(prior.updateStatus ?? ''))) return item;
    const hasResult = prior?.updateStatus !== undefined && ['current', 'outdated', 'unknown', 'not-comparable'].includes(prior.updateStatus);
    const metadata = { ...item.metadata };
    if (hasResult) {
      if (record(prior.metadata?.update)) metadata.update = prior.metadata.update;
      else delete metadata.update;
    }
    return {
      ...item, updateStatus: hasResult ? prior.updateStatus : stale ? 'failed' : item.updateStatus ?? 'unchecked',
      latestVersion: hasResult ? prior.latestVersion : undefined, updateStale: hasResult ? stale || prior.updateStale : stale ? false : undefined,
      ...(item.metadata || metadata.update ? { metadata } : {})
    };
  });
}

interface DetailContext {
  scope?: Scope;
  item?: PackageItem;
}

export function reconcileDetailContexts<T extends DetailContext>(
  contexts: Iterable<T>, scope: Scope, catalog: readonly PackageItem[], installed: readonly PackageItem[],
  reload: (context: T) => void
): void {
  for (const context of contexts) {
    const current = context.item;
    if (!current || !context.scope || !isSameScope(context.scope, scope)) continue;
    const installedItem = findInstalledPackage({ ...current, scope }, installed);
    const available = catalog.find(item => samePackage(current, item));
    const item = installedItem ?? {
      ...(available ?? current), scope, installed: false, updateStatus: undefined, latestVersion: undefined, updateStale: undefined
    };
    context.item = item;
    if (item.id !== current.id || item.installed !== current.installed || item.version !== current.version ||
      item.source !== current.source || revision(item) !== revision(current)) reload(context);
  }
}
