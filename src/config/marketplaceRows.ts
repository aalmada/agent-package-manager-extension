import { parseProjectMarketplaces, readProjectManifest } from '../apm/manifest';
import { containsUrlCredentials, redact } from '../apm/redact';
import type { Marketplace, Scope } from '../apm/types';
import type { MarketplaceAuth, MarketplaceConfig, MarketplaceRow } from '../protocol';
import { declaredMarketplaces } from './projectMarketplaces';

/** Catalog locations APM probes automatically; other registered paths cannot be declared in apm.yml. */
const PROBED_PATHS = new Set(['', 'marketplace.json', '.github/plugin/marketplace.json', '.claude-plugin/marketplace.json']);
export function copyBlocked(marketplace: Marketplace): string | undefined {
  if (containsUrlCredentials(marketplace.source)) return 'Its source contains credentials.';
  const path = typeof marketplace.path === 'string' ? marketplace.path : '';
  if (!PROBED_PATHS.has(path) && !/\.json(?:[?#]|$)/i.test(marketplace.source)) return `It uses the custom catalog path ${path}, which apm.yml cannot declare.`;
  return undefined;
}

type AuthStatus = (marketplace: Marketplace) => Promise<MarketplaceAuth | undefined>;

/** Rows for the Marketplaces page; project read errors are reported in place. */
export async function describeMarketplaces(registered: readonly Marketplace[], project: Scope | undefined, home: string,
  authStatus: AuthStatus = async () => undefined): Promise<MarketplaceConfig> {
  const withAuth = async (row: MarketplaceRow, marketplace: Marketplace): Promise<MarketplaceRow> => {
    try {
      const auth = await authStatus(marketplace);
      return auth ? { ...row, auth } : row;
    } catch { return row; }
  };
  let projectConfig: MarketplaceConfig['project'];
  const declaredNames = new Set<string>();
  if (project) {
    projectConfig = { label: project.label, manifest: false, entries: [] };
    try {
      const text = await readProjectManifest(project.path);
      projectConfig.manifest = text !== undefined;
      if (text !== undefined) {
        const effective = parseProjectMarketplaces(text, home);
        projectConfig.entries = await Promise.all(declaredMarketplaces(text, home).map((entry, index) =>
          withAuth({ name: entry.name, source: redact(entry.source), ...(entry.ref ? { ref: entry.ref } : {}) }, effective[index])));
        for (const entry of projectConfig.entries) declaredNames.add(entry.name.toLowerCase());
      }
    } catch (error) {
      projectConfig.error = redact(error instanceof Error ? error.message : String(error));
    }
  }
  const user: MarketplaceRow[] = await Promise.all(registered.map(marketplace => {
    const blocked = copyBlocked(marketplace);
    return withAuth({
      name: marketplace.name, source: redact(marketplace.source),
      ...(marketplace.ref && marketplace.ref !== 'main' ? { ref: marketplace.ref } : {}),
      ...(marketplace.origin === 'manifest' ? { manifest: true } : {}),
      ...(declaredNames.has(marketplace.name.toLowerCase()) ? { shadowed: true } : {}),
      ...(blocked ? { copyBlocked: blocked } : {})
    }, marketplace);
  }));
  return { user, ...(projectConfig ? { project: projectConfig } : {}) };
}
