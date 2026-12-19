import { packageSourceValidationError } from './packageInstallUri';

export type PackageInstallLinkFormat = 'uri' | 'markdown' | 'badge';

export function packageInstallLink(reference: string, scheme: string, extensionId: string, format: PackageInstallLinkFormat): string {
  const validationError = packageSourceValidationError(reference);
  if (validationError || reference.includes('&')) {
    throw new Error(`Cannot create an install link: ${validationError ?? 'package references containing & are unsupported.'}`);
  }
  if (!/^[A-Za-z][A-Za-z0-9+.-]*$/.test(scheme) || !/^[A-Za-z0-9._-]+$/.test(extensionId)) {
    throw new Error('Cannot create an install link for this editor.');
  }

  const encode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, character =>
    `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  const uri = `${scheme}://${extensionId}/install?package=${encode(reference)}`;
  if (format === 'uri') return uri;

  const redirect = `https://vscode.dev/redirect?url=${encode(uri)}`;
  if (format === 'markdown') return `[Install with APM](${redirect})`;
  return `[![Install with APM](https://img.shields.io/badge/Install%20with-APM-blue?logo=visualstudiocode)](${redirect})`;
}
