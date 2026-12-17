import { stripAnsi } from './adapters';
import type { ExecutionResult } from './types';

export type CommandResultStatus = 'success' | 'warning' | 'failed' | 'cancelled';

export interface CommandOutcome extends ExecutionResult {
  command: string;
  scope: string;
  status: CommandResultStatus;
  error?: string;
}

export interface CommandOutputPresentation {
  summary: string;
  body: string;
}

export interface CommandResultPresentation {
  title: string;
  status?: CommandResultStatus;
  command?: string;
  scope?: string;
  exitCode?: number;
  stdout: string;
  stderr?: string;
  error?: string;
  summary?: string;
  display?: string;
}

interface Table {
  columns: string[];
  rows: string[][];
}

function statusLabel(status: CommandResultStatus): string {
  return { success: 'Succeeded', warning: 'Needs attention', failed: 'Failed', cancelled: 'Cancelled' }[status];
}

function escapeMarkdown(value: string): string {
  const slash = String.fromCodePoint(92);
  return value.replaceAll(slash, slash + slash).replaceAll('`', slash + '`').replaceAll('*', slash + '*')
    .replaceAll('_', slash + '_').replaceAll('[', slash + '[').replaceAll(']', slash + ']')
    .replaceAll('<', slash + '<').replaceAll('>', slash + '>').replaceAll('|', slash + '|').replace(/\r?\n/g, ' ');
}

function fence(text: string): string {
  const longest = Math.max(0, ...Array.from(text.matchAll(/`+/g), match => match[0].length));
  const marker = '`'.repeat(Math.max(3, longest + 1));
  return `${marker}text\n${text}${text.endsWith('\n') ? '' : '\n'}${marker}`;
}

function meaningfulLines(text: string): string[] {
  return stripAnsi(text).split(/\r?\n/).map(line => line.trim())
    .filter(line => line && !/^\+[-+]+\+?$/.test(line) && !/^[|│┃]\s*[-:]+\s*[|│┃]?$/.test(line));
}

function summarize(text: string, fallback: string): string {
  const json = parseJson(text);
  if (Array.isArray(json)) return `APM returned ${json.length} item${json.length === 1 ? '' : 's'}.`;
  if (json && typeof json === 'object') {
    const count = Object.keys(json).length;
    return `APM returned ${count} field${count === 1 ? '' : 's'}.`;
  }
  const table = parseCliTable(text);
  if (table) return `APM returned ${table.rows.length} row${table.rows.length === 1 ? '' : 's'}.`;
  const line = meaningfulLines(text)[0];
  if (!line) return fallback;
  const cleaned = line.replace(/^\[[^\]]+\]\s*/, '').replace(/\s+/g, ' ').trim();
  return cleaned.length <= 180 ? cleaned : `${cleaned.slice(0, 177)}...`;
}

function parseJson(text: string): unknown {
  const trimmed = stripAnsi(text).trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined;
  try { return JSON.parse(trimmed); } catch { return undefined; }
}

function parseCells(line: string): string[] | undefined {
  const trimmed = line.trim();
  if (!/^[|│┃]/.test(trimmed) || !/[|│┃]$/.test(trimmed)) return undefined;
  return trimmed.split(/[|│┃]/).slice(1, -1).map(cell => cell.trim());
}

function parseCliTable(text: string): Table | undefined {
  const candidates: string[][] = [];
  for (const line of stripAnsi(text).split(/\r?\n/)) {
    if (/^\s*\+[-+]+\+\s*$/.test(line) || /^\s*\|[-+|: ]+\|\s*$/.test(line)) continue;
    const cells = parseCells(line);
    if (cells && !cells.every(cell => /^[-: ]*$/.test(cell))) candidates.push(cells);
  }
  if (candidates.length < 2) return undefined;
  const columns = candidates[0];
  if (!columns.length || candidates.some(row => row.length !== columns.length)) return undefined;
  const rows: string[][] = [];
  for (const cells of candidates.slice(1)) {
    if (cells[0]) rows.push([...cells]);
    else {
      const current = rows.at(-1);
      if (!current) continue;
      cells.forEach((cell, index) => {
        if (cell) current[index] = [current[index], cell].filter(Boolean).join(' ');
      });
    }
  }
  return { columns, rows };
}

function renderTable(table: Table): string {
  const header = `| ${table.columns.map(escapeMarkdown).join(' | ')} |`;
  const separator = `| ${table.columns.map(() => '---').join(' | ')} |`;
  const rows = table.rows.map(row => `| ${row.map(escapeMarkdown).join(' | ')} |`);
  return [header, separator, ...rows].join('\n');
}

function flatObjectTable(value: Record<string, unknown>): Table | undefined {
  const entries = Object.entries(value);
  if (!entries.length || entries.some(([, entry]) => entry !== null && typeof entry === 'object')) return undefined;
  return {
    columns: ['Field', 'Value'],
    rows: entries.map(([key, entry]) => [key, scalar(entry)])
  };
}

function scalar(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  return '';
}

function flatArrayTable(value: unknown[]): Table | undefined {
  if (!value.length || !value.every(entry => entry !== null && typeof entry === 'object' && !Array.isArray(entry))) return undefined;
  const records = value as Record<string, unknown>[];
  const columns = [...new Set(records.flatMap(record => Object.keys(record)))];
  if (!columns.length || records.some(record => Object.values(record).some(entry => entry !== null && typeof entry === 'object'))) return undefined;
  return {
    columns,
    rows: records.map(record => columns.map(column => scalar(record[column])))
  };
}

function renderOutput(text: string): string {
  const json = parseJson(text);
  if (json !== undefined) {
    let table: Table | undefined;
    if (Array.isArray(json)) table = flatArrayTable(json);
    else if (json !== null && typeof json === 'object') table = flatObjectTable(json as Record<string, unknown>);
    if (table) return renderTable(table);
    return fence(JSON.stringify(json, null, 2));
  }
  const table = parseCliTable(text);
  if (table) return renderTable(table);
  const trimmed = stripAnsi(text).trim();
  if (!trimmed) return 'No output was returned.';
  const lines = trimmed.split(/\r?\n/);
  const tree = lines.some(line => line.includes('+--') || line.includes('`--') || line.includes('|--') || /^ {2,}\S/.test(line));
  if (tree || lines.length > 4) return fence(trimmed);
  return meaningfulLines(trimmed).map(escapeMarkdown).join('  \n');
}

export function presentCommandOutput(stdout: string, stderr = ''): CommandOutputPresentation {
  const cleanStdout = stripAnsi(stdout).trim();
  const cleanStderr = stripAnsi(stderr).trim();
  const output = cleanStdout || cleanStderr;
  return {
    summary: summarize(output, cleanStderr ? 'APM reported diagnostics.' : 'APM completed without output.'),
    body: renderOutput(cleanStdout)
  };
}

export function formatCommandResult(input: CommandResultPresentation): string {
  const originalStdout = stripAnsi(input.stdout);
  const originalStderr = stripAnsi(input.stderr ?? '');
  const cleanStdout = stripAnsi(input.stdout).trim();
  const cleanStderr = stripAnsi(input.stderr ?? '').trim();
  const executionError = stripAnsi(input.error ?? '').trim();
  const diagnostics = [cleanStderr, ...(executionError && executionError !== cleanStderr ? [executionError] : [])].join('\n\n');
  const display = stripAnsi(input.display ?? cleanStdout).trim();
  const presentation = presentCommandOutput(display, display === cleanStdout ? cleanStderr : '');
  const summary = input.summary ?? presentation.summary;
  const metadata = [
    ...(input.status ? [['Status', statusLabel(input.status)]] : []),
    ...(input.scope ? [['Scope', input.scope]] : []),
    ...(input.exitCode !== undefined ? [['Exit code', String(input.exitCode)]] : []),
    ...(input.command ? [['Command', input.command]] : [])
  ];
  const lines = [
    `# ${escapeMarkdown(input.title)}`,
    '',
    renderTable({ columns: ['Property', 'Value'], rows: metadata }),
    '',
    '## Summary',
    '',
    escapeMarkdown(summary),
    '',
    '## Result',
    '',
    presentation.body
  ];
  if (diagnostics) lines.push('', '## Diagnostics', '', fence(diagnostics));
  if (originalStdout || originalStderr) {
    lines.push('', '## Redacted original output', '', '<details>',
      '<summary>View APM stdout and stderr</summary>', '');
    if (originalStdout) lines.push('### stdout', '', fence(originalStdout), '');
    if (originalStderr) lines.push('### stderr', '', fence(originalStderr), '');
    lines.push('</details>');
  }
  return `${lines.join('\n')}\n`;
}

export function commandOutcome(
  result: ExecutionResult,
  command: string,
  scope: string,
  options: { cancelled?: boolean; warning?: boolean; error?: string } = {}
): CommandOutcome {
  return {
    ...result,
    command,
    scope,
    status: options.cancelled ? 'cancelled' : options.error ? 'failed' : result.exitCode === 0
      ? options.warning ? 'warning' : 'success'
      : options.warning ? 'warning' : 'failed',
    ...(options.error ? { error: options.error } : {})
  };
}
