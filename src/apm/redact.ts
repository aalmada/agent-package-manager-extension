const sensitiveName = /token|password|secret|authorization|private.?key|credential|(?:api|access)[_-]?key|(?:^|[-_])pat$/i;
const sensitiveQueryName = new RegExp(`${sensitiveName.source}|(?:^|[-_])sig(?:nature)?$`, 'i');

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

export function redact(text: string): string {
  let result = maskUrlCredentials(text)
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/g, '[redacted]')
    .replace(/(authorization\s*[:=]\s*)(?:(?:bearer|basic)\s+)?[^\s"'<>;,]+/gi, '$1[redacted]')
    .replace(/((?:token|password|secret|_PAT|(?:api|access)[_-]?key|private[_-]?key|credential)\s*[:=]\s*)[^\s,;&#]+/gi, '$1[redacted]')
    .replace(/(["'][^"']*(?:token|password|secret|authorization|(?:api|access)[_-]?key|private[_-]?key|credential|_PAT)["']\s*:\s*["'])[^"']*(["'])/gi, '$1[redacted]$2');
  for (const [name, value] of Object.entries(process.env)) {
    if (sensitiveName.test(name) && value && value.length >= 6) result = result.split(value).join('[redacted]');
  }
  return result;
}

export function safePayload(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (key, entry: unknown) =>
    sensitiveName.test(key) && typeof entry === 'string' ? '[redacted]' :
      typeof entry === 'string' ? redact(entry) : entry));
}
