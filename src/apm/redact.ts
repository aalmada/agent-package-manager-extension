const sensitiveName = /token|password|secret|authorization|(?:^|[-_])auth(?:entication)?(?:$|[-_])|private.?key|credential|(?:api|access)[_-]?key|(?:^|[-_])pat$/i;
const sensitiveQueryName = new RegExp(`${sensitiveName.source}|(?:^|[-_])sig(?:nature)?$`, 'i');
const assignment = /(?:token|password|secret|_PAT|(?:^|[-_])auth(?:entication)?(?:$|[-_])|(?:api|access)[_-]?key|private[_-]?key|credential)\s*[:=]\s*/.source;
const urlOrAssignment = new RegExp(`\\b[a-z][a-z0-9+.-]*:\\/\\/[^\\s"'<>]+|(${assignment})[^\\s,;]+`, 'gi');
const plainAssignment = new RegExp(`(${assignment})[^\\s,;]+`, 'gi');
const queryAssignment = new RegExp(`(${assignment})[^\\s,;&#]+`, 'gi');
const sensitiveOptionValue =
  /((?:^|\s)--?(?:token|password|secret|authorization|auth(?:entication)?|api[-_]?key|access[-_]?key|private[-_]?key|credential|pat)\s+)("[^"]*"|'[^']*'|\S+)/gi;

function maskUrlCredentials(text: string, onMatch?: () => void): string {
  const mask = (_match: string, scheme: string) => {
    onMatch?.();
    return `${scheme}[redacted]@`;
  };
  return text.replace(/(https?:\/\/)[^\s/?#"'<>]+@/gi, mask)
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/?#"'<>]*:[^\s/?#"'<>]*@/gi, mask)
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, url =>
      url.replace(/([?&])([^=?&#]+)=([^&#]*)/g, (pair, separator: string, name: string) => {
        const decoded = new URLSearchParams(`${name}=`).keys().next().value;
        if (!decoded || !sensitiveQueryName.test(decoded)) return pair;
        onMatch?.();
        return `${separator}${name}=[redacted]`;
      }));
}

export function containsUrlCredentials(text: string): boolean {
  let found = false;
  maskUrlCredentials(text, () => { found = true; });
  return found;
}

function redactUrlAssignments(url: string): string {
  const fragment = url.indexOf('#');
  const query = url.indexOf('?');
  if (query === -1 || fragment !== -1 && fragment < query) return url.replace(plainAssignment, '$1[redacted]');
  const end = fragment === -1 ? url.length : fragment;
  // Query delimiters separate parameters; elsewhere they can be part of a secret.
  return url.slice(0, query).replace(plainAssignment, '$1[redacted]') +
    url.slice(query, end).replace(queryAssignment, '$1[redacted]') +
    url.slice(end).replace(plainAssignment, '$1[redacted]');
}

export function redact(text: string): string {
  let result = maskUrlCredentials(text).replace(urlOrAssignment, (match, prefix: string | undefined) =>
    prefix ? `${prefix}[redacted]` : redactUrlAssignments(match))
    .replace(sensitiveOptionValue, (_match, prefix: string, value: string) => {
      const quote = value.startsWith('"') || value.startsWith("'") ? value[0] : '';
      return `${prefix}${quote}[redacted]${quote}`;
    })
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/g, '[redacted]')
    .replace(/(authorization\s*[:=]\s*)(?:(?:bearer|basic)\s+)?[^\s"'<>;,]+/gi, '$1[redacted]')
    .replace(/(["'][^"']*(?:token|password|secret|authorization|(?:api|access)[_-]?key|private[_-]?key|credential|_PAT)["']\s*:\s*["'])[^"']*(["'])/gi, '$1[redacted]$2');
  for (const [name, value] of Object.entries(process.env)) {
    if (sensitiveName.test(name) && value && value.length >= 6) result = result.split(value).join('[redacted]');
  }
  return result;
}

function commandTokenEnd(text: string, start: number): number {
  const quote = text[start];
  if (quote === '"' || quote === '\'') {
    let end = start + 1;
    while (end < text.length && text[end] !== quote) {
      if (text[end] === '\\' && end + 1 < text.length) end++;
      end++;
    }
    return end < text.length ? end + 1 : text.length;
  }
  let end = start;
  while (end < text.length && !/\s/.test(text[end])) end++;
  return end;
}

/** Masks option values in a command line passed as one argument, including unknown option names. */
function redactEmbedded(arg: string): string {
  const ranges: Array<{ start: number; end: number }> = [];
  const options = /(^|\s)--?[^=\s"'`]+/g;
  for (const match of arg.matchAll(options)) {
    const optionEnd = match.index! + match[0].length;
    let valueStart = optionEnd;
    const assigned = arg[valueStart] === '=';
    const name = match[0].trim().replace(/^-+/, '');
    if (assigned) valueStart++;
    else {
      while (/\s/.test(arg[valueStart] ?? '') && valueStart < arg.length) valueStart++;
    }
    if (valueStart >= arg.length) continue;
    if (!assigned && arg[valueStart] === '-' && !sensitiveName.test(name)) continue;

    const tokenEnd = commandTokenEnd(arg, valueStart);
    const quoted = arg[valueStart] === '"' || arg[valueStart] === '\'';
    const start = valueStart + (quoted ? 1 : 0);
    const end = tokenEnd - (quoted && arg[tokenEnd - 1] === arg[valueStart] ? 1 : 0);
    if (start < end) ranges.push({ start, end });
  }
  const merged: Array<{ start: number; end: number }> = [];
  for (const range of ranges.sort((left, right) => left.start - right.start)) {
    const previous = merged[merged.length - 1];
    if (previous && range.start < previous.end) previous.end = Math.max(previous.end, range.end);
    else merged.push(range);
  }
  let result = arg;
  for (const { start, end } of merged.reverse()) {
    result = `${result.slice(0, start)}[redacted]${result.slice(end)}`;
  }
  return result;
}

const commandStringSwitch = /^(?:-c|-lc|-ec|-e|--eval|--command|--encodedcommand|\/c)$/i;

// Common flags that take no value, so the next argument (such as a package name) stays readable.
const booleanFlag = /^(?:-[yqvit]+|--(?:yes|quiet|verbose|interactive|tty|rm|init|offline|no-install|prefer-offline|debug|help|version))$/i;

// APM options whose values carry a readable key followed by a secret, such as `--env KEY=value` or `--header "Name: value"`.
const keyedOption: Record<string, string> = { '--env': '=', '--header': ':' };

function maskKeyed(value: string, separator: string): string {
  const split = value.indexOf(separator);
  return split === -1 ? value : `${value.slice(0, split + 1)}${separator === ':' ? ' ' : ''}[redacted]`;
}

/**
 * Masks option values in an argument vector. Before `--`, only sensitive options such as `--api-key value` and the values
 * of `--env KEY=value` and `--header "Name: value"` are masked.
 * A server command (after `--`, or with `command`) can use any option name for a secret, so every option value is masked
 * there except after known boolean flags; wrapped command strings such as `sh -c "..."` are masked option by option.
 */
export function redactArgs(args: readonly string[], command = false): string[] {
  const option = /^--?([^=\s]+)$/;
  let strict = command;
  return args.map((arg, index) => {
    if (!strict && arg === '--') { strict = true; return arg; }
    const assigned = /^(--?[^=\s]+)=(.+)$/.exec(arg);
    if (!strict && assigned && keyedOption[assigned[1]]) return `${assigned[1]}=${maskKeyed(assigned[2], keyedOption[assigned[1]])}`;
    if (assigned && (strict || sensitiveName.test(assigned[1]))) return `${assigned[1]}=[redacted]`;
    const before = index ? args[index - 1] : '';
    if (!strict && keyedOption[before]) return maskKeyed(arg, keyedOption[before]);
    const previous = option.exec(before);
    if (previous && sensitiveName.test(previous[1])) return '[redacted]';
    if (commandStringSwitch.test(before) && (!strict || /\s/.test(arg))) return redactEmbedded(arg);
    return strict && previous && before !== '--' && !booleanFlag.test(before) && !arg.startsWith('-') ? '[redacted]' : arg;
  });
}

export function redactApmCommand(args: readonly string[]): string {
  return `apm ${redact(redactArgs(args).join(' '))}`;
}

export function safePayload(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (key, entry: unknown) =>
    sensitiveName.test(key) && typeof entry === 'string' ? '[redacted]' :
      typeof entry === 'string' ? redact(entry) : entry));
}
