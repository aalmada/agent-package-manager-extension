import * as vscode from 'vscode';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { lock as acquireFileLock } from 'proper-lockfile';
import { Repository, RepositoryHost, repositoryForRequest, repositoryFromSource, repositoryHosts, repositoryKey, repositoryProbeUrl, sourceOrigin, validOrigin } from './auth/repositories';
import { marketplaceRepository } from './apm/remoteMetadata';
import type { Marketplace } from './apm/types';
import { dependencyRepositories } from './auth/dependencies';
import type { MarketplaceAuth, MarketplaceRepositoryAuth } from './protocol';
import { RepositorySsoAuthorizationError, repositorySsoAuthorization } from './auth/errors';

export type { Repository, RepositoryHost } from './auth/repositories';
export { repositoryForRequest, repositoryFromSource, repositoryProbeUrl } from './auth/repositories';
export { RepositorySsoAuthorizationError, repositorySsoAuthorization } from './auth/errors';

const scopes = ['repo'];
const fileLockStaleMs = 60_000;
const fileLockRetryMs = 250;
const fileLockAcquisitionMs = fileLockStaleMs + 5_000;
type Context = Pick<vscode.ExtensionContext, 'globalState' | 'secrets' | 'globalStorageUri'>;
type Binding = { repository: Repository; account?: string; secret?: string };
type BindingState = { bindings: Binding[]; pendingCleanup: string[] };
type LockWait = { signal?: AbortSignal; validate?: () => void };
export type RepositoryCredential = { repository: Repository; token: string; username: string; scheme: 'basic' | 'bearer' };
type Candidate = RepositoryCredential & { account?: string; secret?: string };
export type AccessPass = { readonly generation: number; readonly selections: Map<string, Promise<Candidate | undefined>> };
/** User registrations and project declarations offered by the repository picker. */
type MarketplaceSources = { marketplaces: readonly Marketplace[] };

export class RepositoryAccessError extends Error {
  constructor(readonly repository: Repository) {
    super(`No authorized account can access ${repository.origin}/${repository.path}. Use APM: Manage Repository Accounts to select an account or update its token.`);
  }
}

function authenticationCancellation(): Error {
  return new Error('Repository authentication cancelled or changed. Retry the operation.');
}

function lockNameKey(value: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of Buffer.from(value, 'utf8')) {
    hash ^= BigInt(byte);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0');
}

function validateLockWait(wait?: LockWait): void {
  wait?.validate?.();
  if (wait?.signal?.aborted) throw authenticationCancellation();
}

async function waitForLockRetry(milliseconds: number, wait?: LockWait): Promise<void> {
  validateLockWait(wait);
  try {
    await delay(milliseconds, undefined, wait?.signal ? { signal: wait.signal } : undefined);
  } catch (error) {
    validateLockWait(wait);
    throw error;
  }
  validateLockWait(wait);
}

async function acquireLockUntilReady(lockPath: string, deadline: number,
  wait?: LockWait): Promise<Awaited<ReturnType<typeof acquireFileLock>>> {
  validateLockWait(wait);
  try {
    return await acquireFileLock(lockPath, { stale: fileLockStaleMs, update: fileLockStaleMs / 3 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!['ELOCKED', 'EACCES', 'EPERM'].includes(code ?? '')) throw error;
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw error;
    await waitForLockRetry(Math.min(fileLockRetryMs, remaining), wait);
    return acquireLockUntilReady(lockPath, deadline, wait);
  }
}

function trust(): void {
  if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before using repository authentication for APM.');
}

export async function githubEnvironment(): Promise<Record<string, string>> {
  trust();
  const accounts = vscode.authentication.getAccounts ? await vscode.authentication.getAccounts('github') : undefined;
  if (accounts && accounts.length !== 1) return {};
  const session = await vscode.authentication.getSession('github', scopes, { silent: true, ...(accounts ? { account: accounts[0] } : {}) });
  return session ? { GITHUB_APM_PAT: session.accessToken } : {};
}

export async function signInToGithub(): Promise<void> {
  if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before signing in to GitHub for APM.');
  const session = await vscode.authentication.getSession('github', scopes, { forceNewSession: true });
  if (!session) throw new Error('GitHub sign-in was cancelled or no account was available.');
}

class RepositoryRateLimitError extends Error {
  constructor(response: Response, authenticated: boolean) {
    const now = Date.now();
    const retryAfter = response.headers.get('retry-after');
    let retryAt = retryAfter && /^\d+$/.test(retryAfter) ? now + Number(retryAfter) * 1000 :
      retryAfter ? Date.parse(retryAfter) : NaN;
    const valid = (value: number) => Number.isFinite(value) && value > now && value <= 8640000000000000;
    if (!valid(retryAt)) {
      const reset = response.headers.get('x-ratelimit-reset');
      retryAt = reset && /^\d+$/.test(reset) ? Number(reset) * 1000 : NaN;
    }
    const retry = valid(retryAt) ? `after ${new Date(retryAt).toISOString()}` : 'after the service limit resets';
    const account = authenticated ? 'the selected account' : 'anonymous requests';
    const action = authenticated ? 'Retry' : 'Set up repository authentication with APM: Manage Repository Accounts, or retry';
    super(`Repository service rate limit reached for ${account}. ${action} ${retry}.`);
  }
}

function permission(response: Response, authenticated: boolean): boolean {
  if (response.status === 429 || (response.status === 403 &&
      (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after')))) {
    throw new RepositoryRateLimitError(response, authenticated);
  }
  if (response.status >= 500) throw new Error(`Repository service unavailable (${response.status}).`);
  return [401, 403, 404].includes(response.status);
}

/** VS Code account provider for a GitHub repository; Enterprise requires `github-enterprise.uri` to match its origin exactly. */
function githubAccountProvider(repository: Repository): 'github' | 'github-enterprise' | undefined {
  if (repository.provider !== 'github') return undefined;
  if (repository.origin === 'https://github.com') return 'github';
  const configured = vscode.workspace.getConfiguration('github-enterprise').get<string>('uri');
  try { return configured && new URL(configured).origin === repository.origin ? 'github-enterprise' : undefined; } catch { return undefined; }
}

export class RepositoryAuthentication implements vscode.Disposable {
  private revision = 0;
  private disposed = false;
  private readonly namespace = `apm.authentication.${vscode.env?.remoteName ?? 'local'}.${hostname()}`;
  private readonly listener?: vscode.Disposable;
  private readonly probes = new Map<string, Promise<boolean>>();
  private readonly access = new Map<string, { at: number; allowed: boolean }>();
  private readonly marketplaceChecks = new Map<string, NonNullable<MarketplaceRepositoryAuth['checked']>>();
  /** Repositories whose anonymous probe was definitively denied; never stores credentials. */
  private readonly nonPublic = new Map<string, number>();
  private readonly internalSecretChanges = new Map<string, number>();
  private readonly bindingMutations = new Map<string, Promise<void>>();
  private pendingCleanupOperation?: Promise<void>;
  private pendingCleanupRequested = false;
  private cleanupWarningShown = false;
  private readonly changes = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changes.event;

  constructor(private readonly context: Context, private readonly marketplaceSources: () => Promise<MarketplaceSources> =
    async () => ({ marketplaces: [] })) {
    this.listener = context.secrets.onDidChange?.(event => {
      if (!event.key.startsWith(this.namespace)) return;
      const pending = this.internalSecretChanges.get(event.key) ?? 0;
      if (pending) {
        if (pending === 1) this.internalSecretChanges.delete(event.key);
        else this.internalSecretChanges.set(event.key, pending - 1);
        return;
      }
      this.invalidate();
    });
  }

  get generation(): number { return this.revision; }
  invalidate(): void { this.revision++; this.probes.clear(); this.access.clear(); this.marketplaceChecks.clear(); this.nonPublic.clear(); this.changes.fire(); }
  /** Starts one read-only refresh pass; credentials verified in it are reused only by later calls passing the same object. */
  accessPass(): AccessPass { return { generation: this.revision, selections: new Map() }; }
  dispose(): void { this.disposed = true; this.invalidate(); this.listener?.dispose(); this.changes.dispose(); }
  hosts(): readonly RepositoryHost[] {
    return repositoryHosts(this.context.globalState.get<RepositoryHost[]>(`${this.namespace}.hosts`, []));
  }
  private storedBindings(): Binding[] { return this.context.globalState.get<Binding[]>(`${this.namespace}.bindings`, []); }
  private async bindings(wait?: LockWait): Promise<Binding[]> {
    return (await this.readBindingState(wait)).filter(binding =>
      repositoryFromSource(`${binding.repository.origin}/${binding.repository.path}`, this.hosts())?.provider === binding.repository.provider);
  }
  async knownRepositories(): Promise<readonly Repository[]> {
    return (await this.bindings()).map(binding => ({ ...binding.repository }));
  }
  private check(generation: number, signal?: AbortSignal): void {
    trust();
    if (signal?.aborted || this.disposed || generation !== this.revision) throw authenticationCancellation();
  }
  private async changeSecret(secret: string, change: () => PromiseLike<void>): Promise<void> {
    this.internalSecretChanges.set(secret, (this.internalSecretChanges.get(secret) ?? 0) + 1);
    try { await change(); }
    catch (error) {
      const pending = this.internalSecretChanges.get(secret) ?? 0;
      if (pending <= 1) this.internalSecretChanges.delete(secret);
      else this.internalSecretChanges.set(secret, pending - 1);
      throw error;
    }
  }
  private async deleteSecret(secret: string): Promise<void> {
    await this.changeSecret(secret, () => this.context.secrets.delete(secret));
  }
  private async storeSecret(secret: string, token: string): Promise<void> {
    await this.changeSecret(secret, () => this.context.secrets.store(secret, token));
  }
  private async withFileLock<T>(name: string, operation: () => Promise<T>, wait?: LockWait): Promise<T> {
    const directory = this.context.globalStorageUri.fsPath;
    const lockPath = join(directory, name);
    await mkdir(directory, { recursive: true });
    const file = await open(lockPath, 'a');
    await file.close();
    const deadline = Date.now() + fileLockAcquisitionMs;
    const release = await acquireLockUntilReady(lockPath, deadline, wait);
    try {
      validateLockWait(wait);
      return await operation();
    }
    finally { await release(); }
  }
  private bindingStatePath(): string {
    const namespace = createHash('sha256').update(this.namespace).digest('hex');
    return join(this.context.globalStorageUri.fsPath, `repository-authentication-bindings-${namespace}.json`);
  }
  private bindingStateLockName(): string {
    const namespace = createHash('sha256').update(this.namespace).digest('hex');
    return `repository-authentication-bindings-${namespace}`;
  }
  private async writeBindingSnapshot(state: BindingState): Promise<void> {
    const path = this.bindingStatePath();
    const temporaryPath = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporaryPath, JSON.stringify(state), { mode: 0o600 });
    await rename(temporaryPath, path);
  }
  private async readBindingSnapshot(): Promise<BindingState> {
    try {
      const stored: unknown = JSON.parse(await readFile(this.bindingStatePath(), 'utf8'));
      if (Array.isArray(stored)) return { bindings: stored as Binding[], pendingCleanup: [] };
      if (!stored || typeof stored !== 'object') throw new Error('Stored repository authentication state is invalid.');
      const state = stored as Partial<BindingState>;
      if (!Array.isArray(state.bindings) || !Array.isArray(state.pendingCleanup) ||
          !state.pendingCleanup.every(secret => typeof secret === 'string')) {
        throw new Error('Stored repository authentication state is invalid.');
      }
      return { bindings: state.bindings, pendingCleanup: state.pendingCleanup };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const state = { bindings: this.storedBindings(), pendingCleanup: [] };
      await this.writeBindingSnapshot(state);
      return state;
    }
  }
  private async readBindingState(wait?: LockWait): Promise<Binding[]> {
    return this.withFileLock(this.bindingStateLockName(), async () =>
      (await this.readBindingSnapshot()).bindings, wait);
  }
  private async writeBindingState(key: string, binding: Binding | undefined, pendingCleanup: readonly string[],
    wait?: LockWait): Promise<boolean> {
    return this.withFileLock(this.bindingStateLockName(), async () => {
      const current = await this.readBindingSnapshot();
      const bindings = current.bindings.filter(item => repositoryKey(item.repository) !== key);
      if (binding) bindings.push(binding);
      const stillBound = new Set(bindings.map(item => item.secret).filter((secret): secret is string => !!secret));
      const state = {
        bindings,
        pendingCleanup: [...new Set([...current.pendingCleanup, ...pendingCleanup])]
          .filter(secret => !stillBound.has(secret))
      };
      await this.writeBindingSnapshot(state);
      await this.context.globalState.update(`${this.namespace}.bindings`, bindings);
      return state.pendingCleanup.length > 0;
    }, wait);
  }
  private cleanupPendingSecrets(): Promise<void> {
    if (this.pendingCleanupOperation) {
      this.pendingCleanupRequested = true;
      return this.pendingCleanupOperation;
    }
    const operation = (async () => {
      do {
        this.pendingCleanupRequested = false;
        await this.drainPendingSecrets();
      } while (this.pendingCleanupRequested);
    })();
    this.pendingCleanupOperation = operation;
    return operation.finally(() => {
      if (this.pendingCleanupOperation === operation) {
        this.pendingCleanupOperation = undefined;
        this.pendingCleanupRequested = false;
      }
    });
  }
  private schedulePendingSecretCleanup(): void {
    void this.cleanupPendingSecrets().then(
      () => { this.cleanupWarningShown = false; },
      () => {
        if (this.cleanupWarningShown) return;
        this.cleanupWarningShown = true;
        void vscode.window.showWarningMessage(
          'An obsolete repository credential could not be removed from SecretStorage. Cleanup remains pending and will be retried later.'
        );
      }
    );
  }
  private async drainPendingSecrets(): Promise<void> {
    const pending = await this.withFileLock(this.bindingStateLockName(), async () => {
      const state = await this.readBindingSnapshot();
      const stillBound = new Set(state.bindings.map(item => item.secret).filter((secret): secret is string => !!secret));
      const cleanup = state.pendingCleanup.filter(secret => !stillBound.has(secret));
      if (cleanup.length !== state.pendingCleanup.length) {
        await this.writeBindingSnapshot({ ...state, pendingCleanup: cleanup });
      }
      return cleanup;
    });
    for (const secret of pending) {
      await this.deleteSecret(secret);
      await this.withFileLock(this.bindingStateLockName(), async () => {
        const state = await this.readBindingSnapshot();
        if (state.pendingCleanup.includes(secret)) {
          await this.writeBindingSnapshot({
            ...state,
            pendingCleanup: state.pendingCleanup.filter(item => item !== secret)
          });
        }
      });
    }
  }
  private async withBindingMutation<T>(repository: Repository, operation: () => Promise<T>, wait?: LockWait): Promise<T> {
    const key = repositoryKey(repository);
    const previous = this.bindingMutations.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    const queued = previous.then(() => current);
    this.bindingMutations.set(key, queued);
    await previous;
    try {
      const lockKey = lockNameKey(`${this.namespace}:${key}`);
      return await this.withFileLock(`repository-authentication-${lockKey}`, operation, wait);
    } finally {
      release();
      if (this.bindingMutations.get(key) === queued) this.bindingMutations.delete(key);
    }
  }
  private async replaceBindings(key: string, replaced: readonly Binding[], binding?: Binding, wait?: LockWait): Promise<void> {
    const discardedSecrets = new Set(replaced
      .map(item => item.secret)
      .filter((secret): secret is string => !!secret && secret !== binding?.secret));
    try {
      if (await this.writeBindingState(key, binding, [...discardedSecrets], wait)) this.schedulePendingSecretCleanup();
    } catch (error) {
      this.invalidate();
      throw error;
    }
  }
  private async save(binding: Binding, selection?: { generation: number; signal?: AbortSignal; bindingSnapshot: string }): Promise<void> {
    const wait = selection ? {
      signal: selection.signal,
      validate: () => this.check(selection.generation, selection.signal)
    } : undefined;
    await this.withBindingMutation(binding.repository, async () => {
      if (selection) this.check(selection.generation, selection.signal);
      else trust();
      const key = repositoryKey(binding.repository);
      const stored = await this.readBindingState(wait);
      if (selection) this.check(selection.generation, selection.signal);
      const replaced = stored.filter(item => repositoryKey(item.repository) === key);
      if (selection && binding.secret && !replaced.some(item => item.secret === binding.secret)) {
        throw new Error('Repository authentication changed. Retry the operation.');
      }
      if (selection && binding.secret) {
        const token = await this.context.secrets.get(binding.secret);
        this.check(selection.generation, selection.signal);
        if (!token) throw new Error('Repository authentication changed. Retry the operation.');
      }
      if (selection && JSON.stringify(replaced.map(item => [item.account ?? null, item.secret ?? null])
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))) !== selection.bindingSnapshot) {
        const alreadySelected = replaced.length === 1 &&
          replaced[0].account === binding.account && replaced[0].secret === binding.secret;
        if (!alreadySelected) throw new Error('Repository authentication changed. Retry the operation.');
      }
      await this.replaceBindings(key, replaced, binding, wait);
      if (selection) this.check(selection.generation, selection.signal);
      else this.invalidate();
    }, wait);
  }
  private validate(repository: Repository): void {
    const parsed = repositoryFromSource(`${repository.origin}/${repository.path}`, this.hosts());
    if (!parsed || repositoryKey(parsed) !== repositoryKey(repository)) throw new Error('Repository authentication requires an approved repository host and path.');
  }
  /** Yields candidates lazily so selection stops looking up sessions once one has access. */
  private async *candidates(repository: Repository, generation: number, signal: AbortSignal | undefined,
    storedBindings: Binding[]): AsyncGenerator<Candidate> {
    const bindings = storedBindings.filter(item => repositoryKey(item.repository) === repositoryKey(repository));
    for (const secret of new Set(bindings.map(binding => binding.secret).filter((value): value is string => !!value))) {
      const token = await this.context.secrets.get(secret);
      this.check(generation, signal);
      if (token) yield { repository, token, username: repository.provider === 'gitlab' ? 'oauth2' : repository.provider === 'github' ? 'x-access-token' : 'apm',
        scheme: repository.provider === 'github' ? 'bearer' : 'basic', secret };
    }
    const provider = githubAccountProvider(repository);
    if (!provider) return;
    const accountOrder = new Map<string, number>();
    for (const [index, binding] of bindings.entries()) if (binding.account && !accountOrder.has(binding.account)) accountOrder.set(binding.account, index);
    const accounts = [...await vscode.authentication.getAccounts(provider)];
    this.check(generation, signal);
    accounts.sort((a, b) => (accountOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (accountOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER));
    for (const account of accounts.slice(0, 20)) {
      const session = await vscode.authentication.getSession(provider, scopes, { account, silent: true });
      this.check(generation, signal);
      if (session) yield { repository, token: session.accessToken, username: 'x-access-token', scheme: 'bearer', account: account.id };
    }
  }
  private authorization(candidate: RepositoryCredential): string {
    return candidate.scheme === 'bearer' ? `Bearer ${candidate.token}` :
      `Basic ${Buffer.from(`${candidate.username}:${candidate.token}`).toString('base64')}`;
  }
  private authenticationHeaders(candidate: RepositoryCredential): Record<string, string> {
    return candidate.repository.provider === 'gitlab' ? { 'PRIVATE-TOKEN': candidate.token } : { Authorization: this.authorization(candidate) };
  }
  private async probe(repository: Repository, candidate: Candidate | undefined, generation: number, signal?: AbortSignal, reuseAccess = false): Promise<boolean> {
    this.check(generation, signal);
    const identity = candidate ? createHash('sha256').update(candidate.token).digest('hex') : 'public';
    const key = `${generation}:${repositoryKey(repository)}:${identity}`;
    const cached = this.access.get(key);
    if (reuseAccess && cached && Date.now() - cached.at < 5 * 60_000) return cached.allowed;
    // CLI selection never reuses completed probes; only read-only metadata does.
    const existing = !signal && this.probes.get(key);
    if (existing) return existing;
    const operation = (async () => {
      const response = await fetch(repositoryProbeUrl(repository), {
        headers: candidate ? this.authenticationHeaders(candidate) : {},
        redirect: 'error', credentials: 'omit', signal
      });
      this.check(generation, signal);
      if (candidate && repository.provider === 'github') {
        const sso = response.headers.get('x-github-sso');
        const match = sso?.match(/(?:^|;\s*)url=(https:\/\/[^;\s]+)/i);
        if (response.status === 403 && sso?.startsWith('required') && match) {
          try {
            const authorization = new URL(match[1]);
            if (authorization.origin === repository.origin) {
              throw new RepositorySsoAuthorizationError(repository, authorization.href);
            }
          } catch (error) {
            if (error instanceof RepositorySsoAuthorizationError) throw error;
          }
        }
      }
      const denied = permission(response, candidate !== undefined);
      if (!denied && !response.ok) throw new Error(`Repository access probe failed (${response.status}).`);
      if (this.access.size >= 100) this.access.clear();
      this.access.set(key, { at: Date.now(), allowed: !denied });
      return !denied;
    })();
    if (!signal) {
      if (this.probes.size >= 100) this.probes.clear();
      this.probes.set(key, operation);
    }
    try { return await operation; } finally { if (this.probes.get(key) === operation) this.probes.delete(key); }
  }
  private async select(repository: Repository, generation: number, signal?: AbortSignal,
    options: { allowFallback?: boolean; reuseAccess?: boolean; anonymousLimit?: RepositoryRateLimitError; saveSelection?: boolean } = {}): Promise<Candidate | undefined> {
    const wait = { signal, validate: () => this.check(generation, signal) };
    const storedBindings = await this.readBindingState(wait);
    this.check(generation, signal);
    const bindingSnapshot = JSON.stringify(storedBindings
      .filter(binding => repositoryKey(binding.repository) === repositoryKey(repository))
      .map(binding => [binding.account ?? null, binding.secret ?? null])
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))));
    const bound = storedBindings.some(binding => repositoryKey(binding.repository) === repositoryKey(repository));
    let anonymousLimit = options.anonymousLimit;
    const key = repositoryKey(repository), deniedAt = this.nonPublic.get(key);
    const skipped = !bound && !anonymousLimit && deniedAt !== undefined && Date.now() - deniedAt < 5 * 60_000;
    if (!bound && !anonymousLimit && !skipped) {
      try {
        if (await this.probe(repository, undefined, generation, signal, options.reuseAccess)) return undefined;
        if (this.nonPublic.size >= 100) this.nonPublic.clear();
        this.nonPublic.set(key, Date.now());
      } catch (error) {
        if (!(error instanceof RepositoryRateLimitError)) throw error;
        anonymousLimit = error;
      }
    }
    let tried = 0;
    let ssoError: RepositorySsoAuthorizationError | undefined;
    for await (const candidate of this.candidates(repository, generation, signal, storedBindings)) {
      tried++;
      try {
        if (await this.probe(repository, candidate, generation, signal, options.reuseAccess)) {
          this.check(generation, signal);
          // A rate-limited anonymous probe cannot establish that the repository is private.
          if (!anonymousLimit && options.saveSelection !== false) {
            await this.save({ repository, ...(candidate.account ? { account: candidate.account } : {}), ...(candidate.secret ? { secret: candidate.secret } : {}) },
              { generation, signal, bindingSnapshot });
            this.check(generation, signal);
          }
          return candidate;
        }
      } catch (error) {
        const sso = repositorySsoAuthorization(error);
        if (!sso) throw error;
        ssoError = error instanceof RepositorySsoAuthorizationError
          ? error
          : new RepositorySsoAuthorizationError(sso.repository, sso.authorizationUrl);
      }
    }
    if (bound && await this.probe(repository, undefined, generation, signal, options.reuseAccess)) return undefined;
    if (anonymousLimit) throw anonymousLimit;
    if (options.allowFallback && !tried && !storedBindings.some(binding => repositoryKey(binding.repository) === repositoryKey(repository))) return undefined;
    // Recheck a skipped anonymous probe before failing, in case the repository became public.
    if (skipped) {
      if (await this.probe(repository, undefined, generation, signal, options.reuseAccess)) { this.nonPublic.delete(key); return undefined; }
      this.nonPublic.set(key, Date.now());
    }
    if (ssoError) throw ssoError;
    throw new RepositoryAccessError(repository);
  }
  async credentials(repositories: readonly Repository[], signal?: AbortSignal, pass?: AccessPass): Promise<readonly RepositoryCredential[]> {
    const generation = this.revision;
    this.check(generation, signal);
    const result: RepositoryCredential[] = [];
    const unique = [...new Map(repositories.map(repository => [repositoryKey(repository), repository])).values()];
    if (unique.length > 100) throw new Error('Too many repositories in one authentication request.');
    const shared = pass?.generation === generation ? pass.selections : undefined;
    for (const repository of unique) {
      this.validate(repository);
      const key = repositoryKey(repository);
      let selection = shared?.get(key);
      if (!selection) {
        selection = this.select(repository, generation, signal, { allowFallback: true });
        if (shared) {
          shared.set(key, selection);
          // Failures are retried by later calls in the same pass rather than reused.
          selection.catch(() => { if (shared.get(key) === selection) shared.delete(key); });
        }
      }
      const candidate = await selection;
      this.check(generation, signal);
      if (candidate) result.push({ repository, token: candidate.token, username: candidate.username, scheme: candidate.scheme });
    }
    return result;
  }
  readonly fetch: typeof fetch = async (input, init) => {
    const text = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (/%2e|%5c|\/\.\.?(?:\/|$)/i.test(text)) throw new Error('APM metadata requests require an approved repository URL.');
    const url = new URL(text);
    const repository = repositoryForRequest(url, this.hosts());
    if (!repository || !['GET', 'HEAD'].includes((init?.method ?? (typeof input === 'object' && 'method' in input ? input.method : 'GET')).toUpperCase())) {
      throw new Error('APM metadata requests require an approved repository HTTPS URL and a read-only method.');
    }
    const generation = this.revision;
    const signal = init?.signal ?? (typeof input === 'object' && 'signal' in input ? input.signal : undefined) ?? undefined;
    this.check(generation, signal);
    const headers = new Headers(init?.headers ?? (typeof input === 'object' && 'headers' in input ? input.headers : undefined));
    headers.delete('Authorization'); headers.delete('Cookie'); headers.delete('Proxy-Authorization'); headers.delete('PRIVATE-TOKEN');
    const options = { ...init, headers, redirect: 'error' as const, credentials: 'omit' as const, signal };
    const bound = (await this.bindings({ signal, validate: () => this.check(generation, signal) }))
      .some(binding => repositoryKey(binding.repository) === repositoryKey(repository));
    this.check(generation, signal);
    let candidate = bound ? await this.select(repository, generation, signal, { reuseAccess: true }) : undefined;
    const authorize = (selection: Candidate) => {
      for (const [name, value] of Object.entries(this.authenticationHeaders(selection))) headers.set(name, value);
    };
    if (candidate) authorize(candidate);
    const response = await fetch(url.href, options);
    this.check(generation, signal);
    let anonymousLimit: RepositoryRateLimitError | undefined;
    try {
      if (!permission(response, candidate !== undefined)) return response;
    } catch (error) {
      if (!(error instanceof RepositoryRateLimitError) || candidate || bound) throw error;
      anonymousLimit = error;
    }
    // An authorized repository can legitimately have missing optional files.
    if (candidate && response.status === 404) return response;
    if (candidate) {
      this.access.clear();
      throw new Error(`Repository access denied (${response.status}). Use APM: Manage Repository Accounts to update its authentication.`);
    }
    candidate = await this.select(repository, generation, signal, { reuseAccess: true, anonymousLimit });
    this.check(generation, signal);
    if (!candidate) return response;
    authorize(candidate);
    const authenticated = await fetch(url.href, options);
    this.check(generation, signal);
    permission(authenticated, true);
    return authenticated;
  };
  private async chooseRepository(dependencyRoot?: string): Promise<Repository | undefined> {
    const sources = await this.marketplaceSources();
    trust();
    const hosts = this.hosts();
    const repositories = new Map<string, Repository>();
    const add = (repository: Repository | undefined) => {
      if (!repository) return;
      const key = repositoryKey(repository);
      repositories.set(key, repository);
    };
    for (const repository of await this.knownRepositories()) add(repository);
    if (dependencyRoot) for (const repository of await dependencyRepositories(dependencyRoot, hosts)) add(repository);
    trust();
    for (const marketplace of sources.marketplaces) {
      if (!/\.json(?:\?.*)?$/i.test(marketplace.source)) add(marketplaceRepository(marketplace, hosts));
    }
    const choices = [...repositories.values()].map(repository => ({
      label: `${repository.origin}/${repository.path}`, repository
    }));
    const choice = await vscode.window.showQuickPick([
      ...choices, { label: 'Enter another repository...', repository: undefined }
    ], { title: 'Select a repository', placeHolder: 'Choose a marketplace or known repository' });
    if (!choice) return undefined;
    trust();
    if (choice.repository) return choice.repository;
    const source = await vscode.window.showInputBox({ prompt: 'Repository URL or GitHub owner/repository', ignoreFocusOut: true });
    if (!source) return undefined;
    const repository = repositoryFromSource(source, this.hosts());
    if (!repository) throw new Error('Enter a repository URL on a known or explicitly approved host.');
    return repository;
  }
  async manage(preferred?: Repository, dependencyRoot?: string): Promise<Repository | undefined> {
    trust();
    const action = await vscode.window.showQuickPick([
      'Connect GitHub account', 'Add repository token', 'Approve repository host', 'Manage approved hosts', 'Remove repository authentication'
    ], { title: 'APM Repository Authentication' });
    if (!action) { this.schedulePendingSecretCleanup(); return; }
    if (action === 'Approve repository host') {
      const origin = await vscode.window.showInputBox({ prompt: 'Repository host HTTPS origin (no path)', ignoreFocusOut: true });
      if (origin) await this.approveHost(origin);
      this.schedulePendingSecretCleanup();
      return;
    }
    if (action === 'Manage approved hosts') {
      await this.manageHosts();
      this.schedulePendingSecretCleanup();
      return;
    }
    if (action === 'Remove repository authentication') {
      const binding = await vscode.window.showQuickPick((await this.bindings()).map(item => ({ label: `${item.repository.origin}/${item.repository.path}`, binding: item })),
        { title: 'Disconnect repository (does not sign out of VS Code Accounts)' });
      if (binding) await this.disconnect(binding.binding.repository);
      else this.schedulePendingSecretCleanup();
      return;
    }
    const repository = preferred ?? await this.chooseRepository(dependencyRoot);
    if (!repository) { this.schedulePendingSecretCleanup(); return; }
    if (action === 'Connect GitHub account') {
      await this.connectAccount(repository);
      return repository;
    }
    if (await this.addToken(repository)) return repository;
  }

  /** Local authentication state for a marketplace's repository; never probes the network or reads secrets. */
  async marketplaceAuthentication(marketplace: Marketplace): Promise<MarketplaceAuth | undefined> {
    if (/\.json(?:[?#]|$)/i.test(marketplace.source)) return undefined;
    const hosts = this.hosts();
    const repository = marketplaceRepository(marketplace, hosts);
    if (!repository) {
      const origin = sourceOrigin(marketplace.source);
      return origin && validOrigin(origin) && !hosts.some(host => host.origin === origin) ? { status: 'host', host: origin } : undefined;
    }
    const label = `${repository.origin}/${repository.path}`, github = !!githubAccountProvider(repository);
    const checked = this.marketplaceChecks.get(repositoryKey(repository));
    const common = { repository: label, provider: repository.provider, ...(checked ? { checked } : {}) };
    const binding = (await this.bindings()).find(item => repositoryKey(item.repository) === repositoryKey(repository));
    if (binding?.secret) return { status: 'token', ...common, github };
    const provider = githubAccountProvider(repository);
    if (!binding?.account || !provider) return { status: 'none', ...common, github };
    return { status: 'account', ...common, account: await this.accountLabel(provider, binding.account) };
  }

  private async accountLabel(provider: 'github' | 'github-enterprise', id: string): Promise<string> {
    try { return (await vscode.authentication.getAccounts?.(provider))?.find(item => item.id === id)?.label ?? id; }
    catch { return id; }
  }

  /** Verify repository API access without prompting or treating CLI credential fallback as success. */
  async checkMarketplaceAccess(marketplace: Marketplace): Promise<string> {
    trust();
    const status = await this.marketplaceAuthentication(marketplace);
    if (!status || status.status === 'host') throw new Error('Approve the repository host before checking access, or use a supported repository source.');
    const repository = marketplaceRepository(marketplace, this.hosts());
    if (!repository) throw new Error('The marketplace repository changed. Refresh and retry.');
    const generation = this.revision, key = repositoryKey(repository);
    this.marketplaceChecks.delete(key);
    const candidate = await this.select(repository, generation, AbortSignal.timeout(10_000), { saveSelection: false });
    const provider = githubAccountProvider(repository);
    const via = !candidate ? 'anonymous' : candidate.secret ? 'saved token' :
      candidate.account && provider ? `account: ${await this.accountLabel(provider, candidate.account)}` : 'VS Code account';
    this.check(generation);
    if (this.marketplaceChecks.size >= 100) this.marketplaceChecks.clear();
    this.marketplaceChecks.set(key, { at: new Date().toISOString(), via });
    return `Repository access verified via ${via}.`;
  }

  /** Authentication choices for one marketplace's repository, or approval of its host. */
  async connect(repository: Repository): Promise<void> {
    await this.connectAccount(repository);
  }

  async manageMarketplace(marketplace: Marketplace): Promise<void> {
    trust();
    const status = await this.marketplaceAuthentication(marketplace);
    if (!status) throw new Error(`APM reads marketplace "${marketplace.name}" without repository authentication.`);
    if (status.status === 'host') {
      await this.approveHost(status.host);
      this.schedulePendingSecretCleanup();
      return;
    }
    const repository = marketplaceRepository(marketplace, this.hosts());
    if (!repository) throw new Error('The marketplace repository changed. Refresh and retry.');
    const bound = status.status !== 'none';
    const github = status.status === 'account' || status.github;
    const items = [
      ...(github ? [{ label: 'Connect GitHub account', description: 'Use a VS Code account for this repository' }] : []),
      { label: 'Add repository token', description: 'Stored only in VS Code SecretStorage' },
      ...(bound ? [{ label: 'Remove saved authentication', description: 'Does not sign out of VS Code Accounts' }] : [])
    ];
    const choice = await vscode.window.showQuickPick(items, { title: `Authentication for ${status.repository}`, placeHolder: `Marketplace ${marketplace.name}` });
    if (!choice) { this.schedulePendingSecretCleanup(); return; }
    if (choice.label === 'Connect GitHub account') await this.connectAccount(repository);
    else if (choice.label === 'Add repository token') await this.addToken(repository);
    else await this.disconnect(repository);
  }

  private async approveHost(origin: string): Promise<void> {
    trust();
    if (!validOrigin(origin)) throw new Error('Enter an HTTPS origin without credentials or a path.');
    const host = new URL(origin).hostname;
    const providers = (['github', 'gitlab', 'azure'] as const).map(provider => ({
      label: provider, description: provider === 'github' ? 'GitHub Enterprise Server' : provider === 'gitlab' ? 'GitLab' : 'Azure DevOps Server', provider
    }));
    providers.sort((a, b) => Number(host.includes(b.provider)) - Number(host.includes(a.provider)));
    const choice = await vscode.window.showQuickPick(providers, { title: `Approve repository host ${origin}`, placeHolder: 'Choose the provider. Approve only hosts you trust with repository credentials.' });
    if (!choice) return;
    trust();
    await this.context.globalState.update(`${this.namespace}.hosts`, [...this.hosts().filter(item => item.origin !== origin), { origin, provider: choice.provider }]);
    this.invalidate();
  }

  private async manageHosts(): Promise<void> {
    trust();
    const generation = this.revision;
    const builtIn = new Set(repositoryHosts().map(host => host.origin));
    const choice = await vscode.window.showQuickPick(this.hosts().map(host => ({
      label: host.origin, description: `${host.provider}${builtIn.has(host.origin) ? ' · built-in' : ' · approved'}`, host,
      builtin: builtIn.has(host.origin)
    })), { title: 'Approved repository hosts', placeHolder: 'Select a custom host to revoke its approval.' });
    if (!choice) return;
    this.check(generation);
    if (choice.builtin) {
      await vscode.window.showInformationMessage('Built-in repository hosts cannot be revoked.');
      return;
    }
    const action = await vscode.window.showWarningMessage(
      `Revoke approval for ${choice.host.origin}? The extension will stop using credentials for this host. Saved bindings and tokens remain and will be usable if it is approved again.`,
      'Revoke approval');
    if (action !== 'Revoke approval') return;
    this.check(generation);
    await this.context.globalState.update(`${this.namespace}.hosts`, this.hosts().filter(host => host.origin !== choice.host.origin));
    this.invalidate();
  }

  private async disconnect(repository: Repository): Promise<void> {
    trust();
    await this.withBindingMutation(repository, async () => {
      trust();
      const key = repositoryKey(repository);
      const removed = (await this.readBindingState()).filter(item => repositoryKey(item.repository) === key);
      if (!removed.length) {
        this.schedulePendingSecretCleanup();
        return;
      }
      await this.replaceBindings(key, removed);
      this.invalidate();
    });
  }

  private async connectAccount(repository: Repository): Promise<void> {
    trust();
    this.validate(repository);
    if (repository.provider !== 'github') throw new Error('Use a repository token for GitLab or Azure DevOps.');
    const provider = githubAccountProvider(repository);
    if (!provider) throw new Error('Configure github-enterprise.uri for this exact host first.');
    const session = await vscode.authentication.getSession(provider, scopes, { forceNewSession: true });
    const generation = this.revision;
    this.check(generation);
    if (!session) throw new Error('GitHub account authorization was not completed.');
    const candidate: Candidate = { repository, token: session.accessToken, username: 'x-access-token', scheme: 'bearer', account: session.account.id };
    if (!await this.probe(repository, candidate, generation)) {
      throw new Error(`GitHub account "${session.account.label}" cannot access ${repository.origin}/${repository.path}. ` +
        'Verify repository membership and permissions, or use APM: Manage Repository Accounts to add a repository token.');
    }
    await this.save({ repository, account: session.account.id });
    await this.saved();
  }

  private async addToken(repository: Repository): Promise<boolean> {
    trust();
    this.validate(repository);
    const token = await vscode.window.showInputBox({ prompt: 'Repository-scoped personal access token (stored only in VS Code SecretStorage)', password: true, ignoreFocusOut: true });
    if (!token) { this.schedulePendingSecretCleanup(); return false; }
    const generation = this.revision;
    this.check(generation);
    const candidate: Candidate = { repository, token, username: repository.provider === 'gitlab' ? 'oauth2' : 'apm', scheme: repository.provider === 'github' ? 'bearer' : 'basic' };
    if (!await this.probe(repository, candidate, generation)) throw new Error('This token cannot access the selected repository.');
    const secret = `${this.namespace}.token.${randomUUID()}`;
    await this.storeSecret(secret, token);
    try { await this.save({ repository, secret }); }
    catch (error) {
      let isBound: boolean;
      try { isBound = (await this.readBindingState()).some(binding => binding.secret === secret); }
      catch (stateError) {
        throw new AggregateError([error, stateError],
          'Saving repository authentication failed, and the token binding could not be verified.', { cause: stateError });
      }
      if (!isBound) {
        try { await this.deleteSecret(secret); }
        catch (cleanupError) {
          throw new AggregateError([error, cleanupError],
            'Saving repository authentication failed, and the unsaved token could not be removed.', { cause: cleanupError });
        }
      }
      throw error;
    }
    await this.saved();
    return true;
  }

  private async saved(): Promise<void> {
    await vscode.window.showInformationMessage('Repository authentication saved. Credentials are never shared with the webview.');
  }
}

// Compatibility adapter: callers that persist authentication should supply their
// RepositoryAuthentication instance instead of this non-persistent wrapper.
export const githubFetch: typeof fetch = (input, init) => {
  const auth = new RepositoryAuthentication({
    globalState: { get: (_key: string, fallback?: unknown) => fallback, update: async () => {}, keys: () => [], setKeysForSync: () => {} } as vscode.Memento & { setKeysForSync(keys: readonly string[]): void },
    secrets: { get: async () => undefined, store: async () => {}, delete: async () => {} } as unknown as vscode.SecretStorage,
    globalStorageUri: vscode.Uri.file(join(tmpdir(), 'apm-package-manager-auth'))
  });
  return auth.fetch(input, init).finally(() => auth.dispose());
};
