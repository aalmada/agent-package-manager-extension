const sensitiveName = /token|password|secret|authorization|private.?key|credential|(?:api|access)[_-]?key|(?:^|[-_])pat$/i;
const sensitiveQueryName = new RegExp(`${sensitiveName.source}|(?:^|[-_])sig(?:nature)?$`, 'i');
const assignment = /(?:token|password|secret|_PAT|(?:api|access)[_-]?key|private[_-]?key|credential)\s*[:=]\s*/.source;
const urlOrAssignment = new RegExp(`\\b[a-z][a-z0-9+.-]*:\\/\\/[^\\s"'<>]+|(${assignment})[^\\s,;]+`, 'gi');
const plainAssignment = new RegExp(`(${assignment})[^\\s,;]+`, 'gi');
const queryAssignment = new RegExp(`(${assignment})[^\\s,;&#]+`, 'gi');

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
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/g, '[redacted]')
    .replace(/(authorization\s*[:=]\s*)(?:(?:bearer|basic)\s+)?[^\s"'<>;,]+/gi, '$1[redacted]')
    .replace(/(["'][^"']*(?:token|password|secret|authorization|(?:api|access)[_-]?key|private[_-]?key|credential|_PAT)["']\s*:\s*["'])[^"']*(["'])/gi, '$1[redacted]$2');
  for (const [name, value] of Object.entries(process.env)) {
    if (sensitiveName.test(name) && value && value.length >= 6) result = result.split(value).join('[redacted]');
  }
  return result;
}

const embeddedValue = /(^|\s)(--?([^=\s"']+))(=|\s+)("[^"]*"?|'[^']*'?|\S+)/g;

/** Masks sensitive option values in a command line passed as one argument, such as `sh -c "server --token value"`. */
function redactEmbedded(arg: string): string {
  return arg.replace(embeddedValue, (match, lead: string, flag: string, name: string, separator: string) =>
    sensitiveName.test(name) ? `${lead}${flag}${separator}[redacted]` : match);
}

/** Masks values of sensitive options in an argument vector, as `--api-key value`, `--api-key=value`, or within a wrapped command. */
export function redactArgs(args: readonly string[]): string[] {
  const option = /^--?([^=\s]+)$/;
  return args.map((arg, index) => {
    const assigned = /^(--?[^=\s]+)=(.+)$/.exec(arg);
    if (assigned && sensitiveName.test(assigned[1])) return `${assigned[1]}=[redacted]`;
    const previous = index ? option.exec(args[index - 1]) : null;
    if (previous && sensitiveName.test(previous[1])) return '[redacted]';
    return /\s/.test(arg) ? redactEmbedded(arg) : arg;
  });
}

export function safePayload(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (key, entry: unknown) =>
    sensitiveName.test(key) && typeof entry === 'string' ? '[redacted]' :
      typeof entry === 'string' ? redact(entry) : entry));
}
