import * as vscode from 'vscode';
import { summarizeOutput } from './apm/adapters';
import type { ApmClient } from './apm/client';
import { parseProjectMarketplaces, projectManifestPath, readProjectManifest } from './apm/manifest';
import { marketplaceRepository } from './apm/remoteMetadata';
import { copyBlocked } from './config/marketplaceRows';
import { redact } from './apm/redact';
import type { ExecutionResult, Marketplace, Scope } from './apm/types';
import { repositorySsoAuthorization } from './auth/errors';
import { addArguments, defaultName, matches, parseEntry, type MarketplaceEntry } from './config/marketplaces';
import {
  addDeclaredMarketplace, declaredMarketplaceOffset, declaredMarketplaces, removeDeclaredMarketplace, setDeclaredMarketplaceRef,
  splitDeclaredMarketplaceRef, validateDeclaredRef, validateDeclaredSource, validateMarketplaceName, type DeclaredMarketplace
} from './config/projectMarketplaces';
import type { MarketplaceAction, MarketplaceScope } from './protocol';
import { recoveryActions } from './apm/workflows';
import { assertWorkspaceOpen } from './workspaceScope';
import { defaultGithubOrigin, qualifyHostlessSource, type Repository, type RepositoryHost } from './auth/repositories';
import type { CommandOutcome } from './apm/presentation';

const ADD_TIMEOUT = 5 * 60_000;

export interface MarketplaceHost {
  home: string;
  /** Client for APM's user scope. */
  client(): ApmClient;
  execute(title: string, args: string[], timeoutMs?: number): Promise<CommandOutcome>;
  showResult(title: string, outcome: CommandOutcome): Promise<void>;
  /** The workspace folder whose root apm.yml holds project marketplaces. */
  project(): Scope | undefined;
  serialize(operation: () => Promise<void>): Promise<void>;
  log(text: string): void;
  changed(): void;
  /** Repository authentication for one marketplace's source. */
  authenticate(marketplace: Marketplace): Promise<void>;
  /** Explicit network check of a marketplace repository. */
  checkAccess(marketplace: Marketplace): Promise<void>;
  /** The general repository accounts menu. */
  accounts(): Promise<void>;
}

function summary(result: ExecutionResult) {
  return redact(summarizeOutput(result)) || `exit code ${result.exitCode}`;
}

export class MarketplaceRegistrationError extends Error {
  constructor(message: string, readonly marketplace: Marketplace, readonly registrationId: number,
    readonly authorizationUrl?: string, readonly authenticationRepository?: Repository) {
    super(message);
    this.name = 'MarketplaceRegistrationError';
  }
}

export interface MarketplaceRegistrationRecovery {
  id: number;
  repository: Repository;
}

const isJsonUrl = (source: string) => /^https?:\/\//i.test(source) && /\.json(?:[?#]|$)/i.test(source);

/** Adds, removes, retargets, and copies marketplaces in the APM registry (user) and the root apm.yml (project). */
export class MarketplaceManager {
  constructor(private readonly host: MarketplaceHost) {}
  private nextRegistrationId = 0;
  private readonly pendingUserRegistrations = new Map<number, { entry: MarketplaceEntry; replace: boolean }>();

  async retryPendingUserRegistration(recovery: MarketplaceRegistrationRecovery): Promise<boolean> {
    const pending = this.pendingUserRegistrations.get(recovery.id);
    if (!pending) return false;
    return await this.register(pending.entry, pending.replace, recovery.id);
  }

  pendingRegistration(hosts: readonly RepositoryHost[], id?: number): MarketplaceRegistrationRecovery | undefined {
    const entries = id === undefined ? [...this.pendingUserRegistrations] :
      this.pendingUserRegistrations.has(id) ? [[id, this.pendingUserRegistrations.get(id)!] as const] : [];
    if (entries.length !== 1) return undefined;
    const [registrationId, pending] = entries[0];
    const repository = this.recoveryRepository(pending.entry, hosts);
    return repository ? { id: registrationId, repository } : undefined;
  }

  private recoveryRepository(entry: MarketplaceEntry, hosts: readonly RepositoryHost[]): Repository | undefined {
    const source = qualifyHostlessSource(entry.source, defaultGithubOrigin());
    return marketplaceRepository({ name: entry.name ?? defaultName(entry), source }, hosts);
  }

  async run(action: MarketplaceAction, scope?: MarketplaceScope, name?: string) {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before changing marketplaces.');
    switch (action) {
      case 'add': await this.add(scope); break;
      case 'reveal': await this.reveal(this.required(name)); break;
      case 'remove': await this.remove(this.scope(scope), this.required(name)); break;
      case 'ref': await this.changeRef(this.scope(scope), this.required(name)); break;
      case 'copy': await this.copy(this.scope(scope), this.required(name)); break;
      case 'auth':
      case 'checkAccess': {
        const marketplace = this.scope(scope) === 'user' ? await this.registration(this.required(name)) : await this.projectMarketplace(this.project(), this.required(name));
        if (action === 'auth') await this.host.authenticate(marketplace);
        else await this.host.checkAccess(marketplace);
        break;
      }
      case 'accounts': await this.host.accounts(); break;
    }
  }

  private required(name: string | undefined) {
    if (!name) throw new Error('Choose a marketplace.');
    return name;
  }
  private scope(scope: MarketplaceScope | undefined) {
    if (!scope) throw new Error('Choose user or project marketplaces.');
    return scope;
  }
  private requireProject(project: Scope | undefined): Scope {
    if (!project) throw new Error('Open a local workspace folder to declare project marketplaces.');
    return project;
  }
  private project(): Scope { return this.requireProject(this.host.project()); }
  private assertProjectOpen(project: Scope) {
    assertWorkspaceOpen(project, 'The original marketplace project is no longer open. Reopen it and retry.');
  }
  private async registered(args: readonly string[] = ['marketplace', 'list']) {
    const client = this.host.client();
    return client.getCommandMarketplaces?.(args) ?? client.getMarketplaces();
  }
  private async registration(name: string) {
    const registration = (await this.registered()).find(marketplace => marketplace.name.toLowerCase() === name.toLowerCase());
    if (!registration) throw new Error(`Marketplace "${name}" is no longer registered. Refresh and retry.`);
    return registration;
  }
  private async projectManifest(project: Scope) {
    this.assertProjectOpen(project);
    const text = await readProjectManifest(project.path);
    this.assertProjectOpen(project);
    if (text === undefined) throw new Error(`${project.label} has no apm.yml. Initialize an APM project first.`);
    return text;
  }
  private async declarations(project: Scope) {
    return declaredMarketplaces(await this.projectManifest(project), this.host.home);
  }
  private async declaration(project: Scope, name: string) {
    const entry = (await this.declarations(project)).find(candidate => candidate.name.toLowerCase() === name.toLowerCase());
    if (!entry) throw new Error(`apm.yml no longer declares marketplace "${name}". Refresh and retry.`);
    return entry;
  }
  private async projectMarketplace(project: Scope, name: string) {
    const entry = parseProjectMarketplaces(await this.projectManifest(project), this.host.home)
      .find(candidate => candidate.name.toLowerCase() === name.toLowerCase());
    if (!entry) throw new Error(`apm.yml no longer declares marketplace "${name}". Refresh and retry.`);
    return entry;
  }

  private async destination(project: Scope | undefined): Promise<MarketplaceScope | undefined> {
    const choice = await vscode.window.showQuickPick([
      { label: 'User', description: 'APM marketplace registry', detail: 'Available to you in every project on this host.', scope: 'user' as const },
      ...(project ? [{ label: 'Project', description: `${project.label}/apm.yml`, detail: 'Shared with everyone who uses this project; takes precedence over a user marketplace with the same name.', scope: 'project' as const }] : [])
    ], { title: 'Add marketplace', placeHolder: 'Where should this marketplace be configured?' });
    return choice?.scope;
  }

  private async add(requested?: MarketplaceScope) {
    const selectedProject = this.host.project();
    const scope = requested ?? await this.destination(selectedProject);
    if (!scope) return;
    const project = scope === 'project' ? this.requireProject(selectedProject) : undefined;
    const existing = new Set((project ? await this.declarations(project) : await this.registered()).map(entry => entry.name.toLowerCase()));
    const where = scope === 'user' ? 'user marketplaces' : `${project!.label}/apm.yml`;
    const workspaceRoot = selectedProject?.path;
    const source = await vscode.window.showInputBox({
      title: `Add marketplace to ${where} (1/3)`, prompt: 'Marketplace source', ignoreFocusOut: true,
      placeHolder: scope === 'user' ? 'owner/repo, a Git URL, a marketplace.json URL, or a local path'
        : 'owner/repo, a Git URL, a marketplace.json URL, or an absolute or ~/ path',
      validateInput: value => {
        if (scope === 'project') return validateDeclaredSource(value);
        try { parseEntry(value, workspaceRoot); return undefined; } catch (error) { return error instanceof Error ? error.message : String(error); }
      }
    });
    if (source === undefined) return;
    let suggestion = '';
    try { suggestion = defaultName(parseEntry(source, workspaceRoot)); } catch { /* the name prompt validates instead */ }
    const name = await vscode.window.showInputBox({
      title: `Add marketplace to ${where} (2/3)`, prompt: 'Marketplace name used in package references such as plugin@name', value: suggestion, ignoreFocusOut: true,
      validateInput: value => validateMarketplaceName(value.trim()) ??
        (existing.has(value.trim().toLowerCase()) ? `A marketplace named "${value.trim()}" already exists in ${where}.` : undefined)
    });
    if (name === undefined) return;
    let ref = '';
    const entry = scope === 'user' ? parseEntry(source, workspaceRoot) : undefined;
    const trimmed = source.trim();
    const inlineRef = entry ? !!entry.ref : !/^(?:[~/\\]|[A-Za-z]:[\\/]|file:)/.test(trimmed) && trimmed.includes('#');
    if (!isJsonUrl(trimmed) && !inlineRef) {
      const value = await vscode.window.showInputBox({
        title: `Add marketplace to ${where} (3/3)`, prompt: 'Git ref: a branch, tag, or commit (optional)', placeHolder: 'main', ignoreFocusOut: true,
        validateInput: text => validateDeclaredRef(source.trim(), text)
      });
      if (value === undefined) return;
      ref = value.trim();
    }
    if (scope === 'user') await this.register({ ...entry!, name: name.trim(), ...(ref ? { ref } : {}) });
    else await this.editProject(project!, text => addDeclaredMarketplace(text, { name: name.trim(), source: source.trim(), ...(ref ? { ref } : {}) }, this.host.home),
      `Added marketplace "${name.trim()}" to ${where}.`);
  }

  private async confirm(message: string, action: string) {
    return await vscode.window.showWarningMessage(message, action) === action;
  }

  private async remove(scope: MarketplaceScope, name: string) {
    if (scope === 'project') {
      const project = this.project();
      await this.declaration(project, name);
      if (!await this.confirm(`Remove marketplace "${name}" from ${project.label}/apm.yml? Dependencies that reference ${name} will no longer resolve through it in this project.`, 'Remove')) return;
      await this.editProject(project, text => removeDeclaredMarketplace(text, name, this.host.home), `Removed marketplace "${name}" from apm.yml.`);
      return;
    }
    const registration = await this.registration(name);
    const note = registration.origin === 'manifest' ? ' It is declared in your user manifest (~/.apm/apm.yml), so apm install -g registers it again unless you remove it there.' : '';
    if (!await this.confirm(`Unregister marketplace "${registration.name}" from APM?${note}`, 'Remove')) return;
    const client = this.host.client();
    if (!await client.supports(['marketplace', 'remove'], ['--yes'])) throw new Error('This APM CLI cannot remove marketplaces non-interactively. Upgrade APM.');
    await this.mutate(`Removing marketplace ${registration.name}`, async () => {
      const args = ['marketplace', 'remove', registration.name, '--yes'];
      const result = await this.execute(args);
      const remaining = result.status === 'success'
        ? (await this.registered()).some(m => m.name.toLowerCase() === registration.name.toLowerCase())
        : false;
      const postconditionFailed = result.status === 'success' && remaining;
      await this.host.showResult(`Marketplace removal: ${registration.name}`, postconditionFailed ? {
        ...result,
        status: 'failed',
        error: `Marketplace "${registration.name}" is still registered after the removal command.`
      } : result);
      if (result.status !== 'success' || remaining) {
        throw new Error(`Could not remove marketplace ${registration.name}: ${summary(result)}`);
      }
    });
    void vscode.window.showInformationMessage(`Removed marketplace "${registration.name}".`);
  }

  private async changeRef(scope: MarketplaceScope, name: string) {
    const project = scope === 'project' ? this.project() : undefined;
    const current = project ? await this.declaration(project, name) : await this.registration(name);
    if (isJsonUrl(current.source)) throw new Error('marketplace.json URLs do not use a Git ref.');
    const parsed = project ? splitDeclaredMarketplaceRef(current.source) : { source: current.source, ref: undefined };
    const currentRef = current.ref ?? parsed.ref;
    const value = await vscode.window.showInputBox({
      title: `Change ref of ${name}`, prompt: 'Git ref: a branch, tag, or commit. Leave empty for the default branch (main).',
      value: currentRef && currentRef !== 'main' ? currentRef : '', placeHolder: 'main', ignoreFocusOut: true,
      validateInput: text => validateDeclaredRef(parsed.source, text)
    });
    if (value === undefined) return;
    if (project) {
      await this.editProject(project, text => setDeclaredMarketplaceRef(text, name, value, this.host.home), `Updated the ref of marketplace "${name}" in apm.yml.`);
      return;
    }
    const registration = current as Marketplace;
    const path = typeof registration.path === 'string' && registration.path ? registration.path : undefined;
    const entry = { ...parseEntry(registration.source), name: registration.name, ref: value.trim() || 'main', ...(path ? { path } : {}) };
    await this.register(entry, true);
  }

  private async copy(scope: MarketplaceScope, name: string) {
    const project = this.project();
    if (scope === 'user') {
      const registration = await this.registration(name);
      const blocked = copyBlocked(registration);
      if (blocked) throw new Error(`Cannot copy marketplace "${registration.name}" to apm.yml. ${blocked}`);
      const declared = (await this.declarations(project)).some(entry => entry.name.toLowerCase() === registration.name.toLowerCase());
      if (declared && !await this.confirm(`${project.label}/apm.yml already declares marketplace "${registration.name}". Replace it with the user marketplace source?`, 'Replace')) return;
      const entry: DeclaredMarketplace = { name: registration.name, source: registration.source,
        ...(registration.ref && registration.ref !== 'main' && !isJsonUrl(registration.source) ? { ref: registration.ref } : {}) };
      await this.editProject(project, text => addDeclaredMarketplace(text, entry, this.host.home, declared),
        `Copied marketplace "${registration.name}" to ${project.label}/apm.yml.`);
      return;
    }
    const declaration = await this.declaration(project, name);
    const parsed = parseEntry(declaration.source, project.path);
    const entry: MarketplaceEntry = { ...parsed, name: declaration.name, ...(declaration.ref ? { ref: declaration.ref } : {}) };
    const exists = (await this.registered()).some(m => m.name.toLowerCase() === declaration.name.toLowerCase());
    if (exists && !await this.confirm(`A user marketplace named "${declaration.name}" is already registered. Replace it with the project source?`, 'Replace')) return;
    this.assertProjectOpen(project);
    await this.register(entry, exists);
  }

  private async register(entry: MarketplaceEntry, replace = false, registrationId?: number): Promise<boolean> {
    const client = this.host.client();
    const args = [...addArguments(entry), ...(replace ? ['--yes'] : [])];
    if (replace && !await client.supports(['marketplace', 'add'], ['--yes'])) throw new Error('This APM CLI cannot replace a registered marketplace non-interactively. Upgrade APM.');
    if (entry.path && !await client.supports(['marketplace', 'add'], ['--path'])) throw new Error('This APM CLI cannot preserve the registered catalog path. Upgrade APM.');
    let executed = false;
    await this.mutate(`Registering marketplace ${entry.name}`, async () => {
      const id = registrationId ?? ++this.nextRegistrationId;
      if (registrationId !== undefined && !this.pendingUserRegistrations.has(registrationId)) return;
      executed = true;
      const target = (entry.name ?? defaultName(entry)).toLowerCase();
      for (const [pendingId, pending] of this.pendingUserRegistrations) {
        if (pendingId !== id &&
            (pending.entry.name ?? defaultName(pending.entry)).toLowerCase() === target) {
          this.pendingUserRegistrations.delete(pendingId);
        }
      }
      this.pendingUserRegistrations.set(id, { entry: { ...entry }, replace });
      const marketplace = {
        name: entry.name ?? defaultName(entry), source: qualifyHostlessSource(entry.source, defaultGithubOrigin()),
        ...(entry.ref ? { ref: entry.ref } : {}), ...(entry.path ? { path: entry.path } : {})
      };
      try {
        const result = await this.execute(args, ADD_TIMEOUT);
        const verified = result.status === 'success'
          ? (await this.registered(args)).some(candidate => matches(entry, candidate))
          : false;
        await this.host.showResult(`Marketplace registration: ${entry.name ?? defaultName(entry)}`, result.status === 'success' && !verified ? {
          ...result, status: 'failed', error: 'APM exited without registering the selected marketplace.'
        } : result);
        if (result.status !== 'success' || !verified) {
          const detail = summary(result);
          if (!recoveryActions(detail).includes('authentication')) this.pendingUserRegistrations.delete(id);
          throw new MarketplaceRegistrationError(`Could not register marketplace "${entry.name}": ${detail}`, marketplace, id);
        }
        this.pendingUserRegistrations.delete(id);
      } catch (error) {
        if (error instanceof MarketplaceRegistrationError) throw error;
        const detail = error instanceof Error ? error.message : String(error);
        if (!recoveryActions(detail).includes('authentication')) this.pendingUserRegistrations.delete(id);
        const sso = repositorySsoAuthorization(error);
        throw new MarketplaceRegistrationError(detail, marketplace, id, sso?.authorizationUrl, sso?.repository);
      }
    });
    if (executed) void vscode.window.showInformationMessage(`Registered marketplace "${entry.name}".`);
    return executed;
  }

  private execute(args: string[], timeoutMs?: number): Promise<CommandOutcome> {
    this.host.log(`Marketplaces: apm ${args.join(' ')}\n`);
    return this.host.execute(`Marketplace command: ${args.slice(0, 2).join(' ')}`, args, timeoutMs);
  }

  private async mutate(title: string, operation: () => Promise<void>) {
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `${title}…` },
        () => this.host.serialize(operation));
    } finally { this.host.changed(); }
  }

  private async editProject(project: Scope, edit: (text: string) => string, done: string) {
    const uri = vscode.Uri.file(projectManifestPath(project.path));
    await this.host.serialize(async () => {
      this.assertProjectOpen(project);
      let document: vscode.TextDocument;
      try { document = await vscode.workspace.openTextDocument(uri); }
      catch { throw new Error(`${project.label} has no apm.yml. Initialize an APM project first.`); }
      this.assertProjectOpen(project);
      if (document.isDirty) throw new Error('apm.yml has unsaved changes. Save or revert it, then retry.');
      const original = document.getText(), next = edit(original);
      if (next === original) return;
      const change = new vscode.WorkspaceEdit();
      change.replace(uri, new vscode.Range(document.positionAt(0), document.positionAt(original.length)), next);
      if (!await vscode.workspace.applyEdit(change)) throw new Error('Could not update apm.yml.');
      this.assertProjectOpen(project);
      if (!await document.save()) throw new Error('Could not update apm.yml.');
    });
    this.host.changed();
    void vscode.window.showInformationMessage(done);
  }

  private async reveal(name: string) {
    const uri = vscode.Uri.file(projectManifestPath(this.project().path));
    const document = await vscode.workspace.openTextDocument(uri);
    const offset = declaredMarketplaceOffset(document.getText(), name);
    const position = document.positionAt(offset ?? 0);
    await vscode.window.showTextDocument(document, { selection: new vscode.Range(position, position), preview: false });
  }
}
