import type { Repository } from './repositories';

export class RepositorySsoAuthorizationError extends Error {
  constructor(readonly repository: Repository, readonly authorizationUrl: string, account?: string) {
    super(`GitHub account${account ? ` "${account}"` : ''} cannot access ${repository.origin}/${repository.path}. ` +
      'Authorize VS Code for the repository organization (including SSO), or use APM: Manage Repository Accounts to add a repository token.');
    this.name = 'RepositorySsoAuthorizationError';
  }
}

export function repositorySsoAuthorization(error: unknown):
  { repository: Repository; authorizationUrl: string } | undefined {
  if (error instanceof RepositorySsoAuthorizationError) return error;
  if (!error || typeof error !== 'object') return undefined;
  const candidate = error as { name?: unknown; repository?: Repository; authorizationUrl?: unknown };
  if (candidate.name !== 'RepositorySsoAuthorizationError' ||
      !candidate.repository || typeof candidate.authorizationUrl !== 'string') return undefined;
  try {
    const url = new URL(candidate.authorizationUrl);
    if (url.origin !== candidate.repository.origin || url.protocol !== 'https:') return undefined;
  } catch { return undefined; }
  return { repository: candidate.repository, authorizationUrl: candidate.authorizationUrl };
}
