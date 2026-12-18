export interface Scope { kind: 'workspace' | 'global'; path: string; label: string }
/** Host-only metadata marker, omitted from serialized webview payloads. */
export const catalogApmHome = Symbol('catalogApmHome');
export type UpdateStatus = 'unchecked' | 'checking' | 'current' | 'outdated' | 'unknown' | 'not-comparable' | 'failed';
export interface PackageItem {
  id: string;
  name: string;
  marketplace: string;
  version: string;
  description?: string;
  installed: boolean;
  scope?: Scope;
  installations?: PackageItem[];
  direct?: boolean;
  /** Lockfile parents of a transitive dependency; `id` is set when the parent is an installed package in the same scope. */
  requiredBy?: { name: string; id?: string }[];
  updateStatus?: UpdateStatus;
  latestVersion?: string;
  updateStale?: boolean;
  source?: string;
  /** Repository/subdirectory identity for display matching, never a CLI argument. */
  sourceIdentity?: string;
  /** Current registered marketplace name for display and filtering when the lock records none, a stale name, or another spelling; never a CLI argument. */
  catalogMarketplace?: string;
  metadata?: Record<string, unknown>;
}
export interface SkillCopy {
  name: string;
  relativePath: string;
  absolutePath: string;
  /** Root used to re-resolve and contain the path immediately before opening it. */
  deploymentRoot: string;
  scope: Scope;
  packageName: string;
  version: string;
  source: string;
  direct: boolean;
  activeOwner: boolean | null;
  ownershipClaims: string[];
}
export interface Marketplace {
  name: string;
  source: string;
  ref?: string;
  host?: string;
  projectDeclared?: boolean;
  [key: string]: unknown;
}
export interface CommandOption {
  name: string;
  label: string;
  type: 'boolean' | 'string' | 'number' | 'choice';
  aliases?: string[];
  choices?: string[];
  caseSensitive?: boolean;
  required?: boolean;
  repeatable?: boolean;
  nargs?: number;
  at?: number;
  negative?: string;
  optionalValue?: boolean;
  hidden?: boolean;
  description?: string;
  default?: string | number | boolean;
}
export interface CommandArgument { name: string; label: string; required: boolean; variadic?: boolean; at?: number }
export interface CommandDescriptor {
  id: string;
  label: string;
  category: string;
  command: string[];
  description: string;
  options: CommandOption[];
  positionals: CommandArgument[];
  global?: boolean;
  mutates: boolean;
  interactive?: boolean;
  experimental?: boolean;
  experimentalFeature?: string;
  deprecated?: boolean;
}
export interface ExecutionResult { stdout: string; stderr: string; exitCode: number }
export interface Probe { version: string; commands: string[]; warning?: string }
export interface UpdateRow { package: string; current: string; latest: string; wanted?: string; status: UpdateStatus; source: string }
