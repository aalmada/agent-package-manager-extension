import type { ExecutionResult, PackageItem, UpdateRow, UpdateStatus } from './types';

export function stripAnsi(text: string): string {
  // CSI escapes are emitted by some APM versions even when piped.
  return text.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, 'g'), '');
}

export function parseTable(text: string, requiredHeaders: string[]): Record<string, string>[] {
  const rows: Record<string, string>[] = [];
  let headers: string[] | undefined;
  let current: Record<string, string> | undefined;
  for (const line of stripAnsi(text).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!/^[│┃|]/.test(trimmed)) continue;
    if (/^\|[-+]+\|$/.test(trimmed)) continue;
    const cells = trimmed.split(/[│┃|]/).slice(1, -1).map(x => x.trim());
    if (!headers) {
      if (requiredHeaders.every(h => cells.includes(h))) headers = cells;
      continue;
    }
    if (cells.length !== headers.length) throw new Error('APM table has an unexpected number of columns.');
    if (cells[0]) {
      current = Object.fromEntries(headers.map((h, i) => [h, cells[i]]));
      rows.push(current);
    } else if (current) {
      for (let i = 0; i < headers.length; i++) {
        if (cells[i]) current[headers[i]] += cells[i];
      }
    }
  }
  if (!headers) throw new Error(`Unrecognized APM output: missing ${requiredHeaders.join(', ')} table. See APM Output.`);
  for (const row of rows) {
    const identity = row[requiredHeaders[0]];
    if (!identity || /…|\.\.\./.test(identity)) throw new Error('APM truncated a package identity. Cannot safely use this output.');
  }
  return rows;
}

export function parseCatalog(text: string, marketplace: string): PackageItem[] {
  if (/has no plugins\b/i.test(stripAnsi(text))) return [];
  return parseTable(text, ['Plugin', 'Version', 'Install']).map(row => {
    if (row.Install !== `${row.Plugin}@${marketplace}`) throw new Error('Ambiguous or truncated APM catalog install expression.');
    return {
      id: `${marketplace}::${row.Plugin}`, name: row.Plugin, marketplace,
      version: row.Version === '--' || row.Version === '-' ? 'Not specified' : row.Version,
      description: row.Description === '--' ? '' : row.Description,
      installed: false, metadata: { ...row, installExpression: row.Install }
    };
  });
}

export function parseInstalled(text: string): PackageItem[] {
  const clean = stripAnsi(text);
  if (/no (?:apm )?(?:dependencies|packages) (?:installed|found)|no apm dependencies|no installed (?:apm )?(?:packages|dependencies)|apm_modules\/ directory exists but contains no valid packages/i.test(clean)) return [];
  return parseTable(clean, ['Package', 'Version', 'Source']).map(row => ({
    id: `installed::${row.Package}`, name: row.Package, marketplace: '',
    version: row.Version === '-' ? 'Not specified' : row.Version, installed: true,
    source: row.Source, updateStatus: 'unchecked', metadata: { ...row, cliIdentity: row.Package }
  }));
}

export function parseOutdated(text: string): UpdateRow[] {
  const clean = stripAnsi(text);
  if (/no (?:locked |remote |apm )?dependencies|no lockfile|nothing to check|no packages to check/i.test(clean)) return [];
  return parseTable(clean, ['Package', 'Current', 'Latest', 'Status']).map(row => {
    const states: Record<string, UpdateStatus> = {
      'up-to-date': 'current', 'outdated': 'outdated', 'unknown': 'unknown', 'not-comparable': 'not-comparable'
    };
    const status = states[row.Status];
    if (!status) throw new Error(`Unrecognized APM update state: ${row.Status}`);
    return { package: row.Package, current: row.Current, latest: row.Latest, wanted: row.Wanted, status, source: row.Source };
  });
}

export interface VariablePrompt { name: string; description: string; secret: true }

/** Recognizes APM's MCP environment-variable prompt, which is written without a trailing newline. */
export function parseVariablePrompt(output: string, pending: string): VariablePrompt | undefined {
  if (!/(?:Environment|Registry runtime) variables needed:/.test(stripAnsi(output))) return;
  const clean = stripAnsi(pending);
  const start = clean.search(/(?:^|\n) {2}[^\r\n:()[\]]+(?: \(|: )/);
  if (start < 0) return;
  const candidate = clean.slice(start).replace(/^\n/, '');
  const match = candidate.match(/^ {2}([^\r\n:()[\]]+?)(?: \(([\s\S]*)\))?(?: \[[^\]\r\n]*\])?: $/);
  if (!match || !match[1].trim()) return;
  return { name: match[1].trim(), description: match[2] ?? '', secret: true };
}

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function hasControlCharacters(value: string): boolean {
  return [...value].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
}

export function summarizeOutput(result: ExecutionResult): string {
  return (result.stderr || result.stdout).replace(/\[[x*i+!]\]\s*/g, '').replace(/\s+/g, ' ').trim();
}

export function stringFields<K extends string>(value: Record<string, unknown>, keys: readonly K[]): Partial<Record<K, string>> {
  const fields: Partial<Record<K, string>> = {};
  for (const key of keys) {
    const entry = value[key];
    if (typeof entry === 'string') fields[key] = entry;
  }
  return fields;
}

export function trimmedString(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

export function gitPortSuffix(url: URL): string {
  const defaultPort = (url.protocol === 'ssh:' && url.port === '22') || (url.protocol === 'git:' && url.port === '9418');
  return url.port && !defaultPort ? `:${url.port}` : '';
}
