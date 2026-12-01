import { readProjectManifest } from '../apm/manifest';
import { containsUrlCredentials, redact } from '../apm/redact';
import type { Marketplace, Scope } from '../apm/types';
import type { MarketplaceConfig, MarketplaceRow } from '../protocol';
import { declaredMarketplaces } from './projectMarketplaces';

/** Catalog locations APM probes automatically; other registered paths cannot be declared in apm.yml. */
const PROBED_PATHS = new Set(['', 'marketplace.json', '.github/plugin/marketplace.json', '.claude-plugin/marketplace.json']);
export function copyBlocked(marketplace: Marketplace): string | undefined {
  if (containsUrlCredentials(marketplace.source)) return 'Its source contains credentials.';
  const path = typeof marketplace.path === 'string' ? marketplace.path : '';
  if (!PROBED_PATHS.has(path) && !/\.json(?:[?#]|$)/i.test(marketplace.source)) return `It uses the custom catalog path ${path}, which apm.yml cannot declare.`;
  return undefined;
}

/** Rows for the Marketplaces page; project read errors are reported in place. */
export async function describeMarketplaces(registered: readonly Marketplace[], project: Scope | undefined, home: string): Promise<MarketplaceConfig> {
  let projectConfig: MarketplaceConfig['project'];
  const declaredNames = new Set<string>();
  if (project) {
    projectConfig = { label: project.label, manifest: false, entries: [] };
    try {
      const text = await readProjectManifest(project.path);
      projectConfig.manifest = text !== undefined;
      if (text !== undefined) {
        projectConfig.entries = declaredMarketplaces(text, home).map(entry => ({ name: entry.name, source: redact(entry.source), ...(entry.ref ? { ref: entry.ref } : {}) }));
        for (const entry of projectConfig.entries) declaredNames.add(entry.name.toLowerCase());
      }
    } catch (error) {
      projectConfig.error = redact(error instanceof Error ? error.message : String(error));
    }
  }
  const user: MarketplaceRow[] = registered.map(marketplace => {
    const blocked = copyBlocked(marketplace);
    return {
      name: marketplace.name, source: redact(marketplace.source),
      ...(marketplace.ref && marketplace.ref !== 'main' ? { ref: marketplace.ref } : {}),
      ...(marketplace.origin === 'manifest' ? { manifest: true } : {}),
      ...(declaredNames.has(marketplace.name.toLowerCase()) ? { shadowed: true } : {}),
      ...(blocked ? { copyBlocked: blocked } : {})
    };
  });
  return { user, ...(projectConfig ? { project: projectConfig } : {}) };
}
