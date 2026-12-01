import { redact } from './redact';
import type { Marketplace } from './types';

export type CatalogIssueKind = 'access' | 'manifest' | 'malformed' | 'ref' | 'uncached' | 'unknown';
export interface CatalogDiagnosis {
  kind: CatalogIssueKind;
  summary: string;
  guidance: string;
  authenticationRelevant: boolean;
}

/** Categorize only recognizable evidence; APM errors do not always identify the underlying cause. */
export function catalogDiagnosis(message: string): CatalogDiagnosis {
  if (/no cached manifest yet/i.test(message)) return {
    kind: 'uncached', summary: 'Project catalog not cached',
    guidance: 'APM loads this catalog when an install or update resolves a package from it.', authenticationRelevant: false
  };
  if (/couldn.t find remote ref|invalid reference:|unknown revision|reference is not a tree|(?:ref|reference) .{1,160} (?:not found|does not exist)/i.test(message)) return {
    kind: 'ref', summary: 'Possible invalid Git ref',
    guidance: 'Review the marketplace source and ref; check that the branch, tag, or commit exists.', authenticationRelevant: false
  };
  if (/invalid marketplace manifest json|marketplace manifest has no plugins array|project-declared marketplace manifest has no plugins list|invalid plugin name in|duplicate plugin name in/i.test(message)) return {
    kind: 'malformed', summary: 'Malformed marketplace catalog',
    guidance: 'Inspect the marketplace manifest and validate its plugin entries.', authenticationRelevant: false
  };
  if (/no marketplace\.json found|no manifest was found in the local marketplace snapshot/i.test(message)) return {
    kind: 'manifest', summary: 'Marketplace manifest not found',
    guidance: 'Check the source, ref, and supported manifest paths. Private repositories can also report this when access is missing.', authenticationRelevant: true
  };
  if (!/rate limit/i.test(message) && /no authorized account can access|repository access denied|authentication failed|permission denied \(publickey\)|could not read username|repository not found/i.test(message)) return {
    kind: 'access', summary: 'Possible repository access failure',
    guidance: 'Check repository access and authentication; a missing or incorrect repository can produce the same error.', authenticationRelevant: true
  };
  return {
    kind: 'unknown', summary: 'Cause not established',
    guidance: 'Review the original output and marketplace source; the reported error does not establish a specific cause.', authenticationRelevant: false
  };
}

export function catalogReport(marketplace: Marketplace, scope: 'user' | 'project', projectPath: string | undefined, message: string): string {
  const diagnosis = catalogDiagnosis(message);
  return redact([
    `Marketplace: ${marketplace.name}`,
    `Scope: ${scope === 'project' ? `Project (${projectPath ?? 'unknown'})` : 'User'}`,
    `Source: ${marketplace.source}`,
    `Ref: ${marketplace.ref || 'default'}`,
    `Finding: ${diagnosis.summary}`,
    '',
    `Guidance: ${diagnosis.guidance}`,
    '',
    'Original catalog output:',
    message,
    '',
    'This report uses the existing catalog result; it does not run a new access, ref, or manifest check.'
  ].join('\n'));
}
