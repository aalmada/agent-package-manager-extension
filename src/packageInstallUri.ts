import { hasControlCharacters } from './apm/adapters';
import { containsUrlCredentials } from './apm/redact';

export interface PackageInstallUri {
  authority: string;
  path: string;
  query: string;
  fragment: string;
}

export function packageSourceValidationError(value: string): string | undefined {
  if (!value.trim() || value.startsWith('-') || /[\s\0]/.test(value) || hasControlCharacters(value) ||
    /[\u0080-\u009f]|\p{Cf}/u.test(value)) {
    return 'Enter a package source without whitespace, control characters, or leading flags.';
  }
  if (containsUrlCredentials(value)) return 'Do not put credentials in package source URLs.';
  return undefined;
}

export function packageSourceFromUri(uri: PackageInstallUri, extensionId: string): string {
  if (uri.authority.toLowerCase() !== extensionId.toLowerCase() || uri.path !== '/install') {
    throw new Error('This is not a valid APM package install link.');
  }
  if (uri.fragment) throw new Error('Encode the complete package reference in the package query parameter, including any # ref.');

  const prefix = 'package=';
  if (!uri.query.startsWith(prefix) || uri.query.includes('&')) {
    throw new Error('The APM package install link must contain exactly one package parameter.');
  }

  let source: string;
  try {
    source = decodeURIComponent(uri.query.slice(prefix.length));
  } catch {
    throw new Error('The APM package install link contains invalid percent-encoding.');
  }
  if (source.includes('&')) throw new Error('The APM package install link must contain exactly one package parameter.');
  const validationError = packageSourceValidationError(source);
  if (validationError) throw new Error(`Invalid package reference in APM install link: ${validationError}`);
  return source;
}
