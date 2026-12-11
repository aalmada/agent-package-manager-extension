import { spawn } from 'node:child_process';
import { readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { parseCatalog, parseInstalled, parseOutdated, parseVariablePrompt, record, stripAnsi, type VariablePrompt } from './adapters';
import { baseline, descriptors } from './commands';
import { declaredContents, mergeContents } from './contents';
import { marketplaceManifest, readMarketplaces, readProjectMarketplaces, resolveContained } from './manifest';
import { remoteSource, inspectBarePackage, inspectRemotePackage, inspectLocalPackage, inspectDeployedPackage, deployedContentKind, type PackageMetadata } from './packageMetadata';
import { containsUrlCredentials } from './redact';
import { remotePackageIdentity } from './remoteMetadata';
import type { RepositoryHost } from '../auth/repositories';
import type { ExecutionResult, Marketplace, PackageItem, Probe, Scope, UpdateRow } from './types';

const catalogApmHome = Symbol('catalogApmHome');

export class ApmError extends Error {
  constructor(message: string, public readonly result?: ExecutionResult) { super(message); this.name = 'ApmError'; }
}

function appendPathComponent(path: string, component: string): string {
  return component ? `${path}${path.endsWith(sep) ? '' : sep}${component}` : path;
}

/** Resolves APM's home directory as the CLI does: `~`, `~/path`, absolute, or relative to `cwd`. */
export function resolveApmHome(home: string, cwd: string, configured: string | undefined, purpose: string): string {
  if (configured === '~') return home;
  if (configured?.startsWith('~/') || (process.platform === 'win32' && configured?.startsWith('~\\'))) return appendPathComponent(home, configured.slice(2));
  if (configured?.startsWith('~')) throw new ApmError(`Cannot resolve ~user in APM_HOME for ${purpose}. Use an absolute path.`);
  if (configured) return isAbsolute(configured) ? configured : appendPathComponent(cwd, configured);
  return join(home, '.apm');
}

export class ApmClient {
  readonly home: string;
  constructor(private readonly config: { executable: string; cwd: string; home?: string; signal?: AbortSignal; onOutput?: (text: string) => void;
    environment?: (args: readonly string[], cwd: string, signal?: AbortSignal) => Promise<Record<string, string>>; fetcher?: typeof fetch;
    repositoryHosts?: () => readonly RepositoryHost[] }) {
    this.home = config.home ?? homedir();
  }
  async execute(args: string[], options: { cwd?: string; signal?: AbortSignal; timeoutMs?: number | null; captureOutput?: boolean; inputLines?: readonly string[]; onPrompt?: (prompt: VariablePrompt) => Promise<string | undefined> } = {}): Promise<ExecutionResult> {
    if (args.some(containsUrlCredentials)) throw new ApmError('Do not put credentials in URLs. Remove them and use APM authentication.');
    if (options.inputLines?.some(line => /[\r\n\0]/.test(line))) throw new ApmError('APM input values cannot contain line breaks or NUL.');
    if (options.inputLines && options.onPrompt) throw new ApmError('APM input cannot combine prepared answers with interactive prompts.');
    const signal = options.signal ?? this.config.signal;
    if (signal?.aborted) throw new ApmError('APM operation cancelled.');
    const environment = await this.config.environment?.(args, options.cwd ?? this.config.cwd, signal) ?? {};
    if (signal?.aborted) throw new ApmError('APM operation cancelled.');
    return new Promise((resolve, reject) => {
      const child = spawn(this.config.executable, args, {
        cwd: options.cwd ?? this.config.cwd, shell: false,
        env: {
          ...process.env, ...environment, HOME: this.home, USERPROFILE: this.home,
          ...(this.config.home ? {
            APM_CACHE_DIR: join(this.home, '.cache', 'apm'), XDG_CACHE_HOME: join(this.home, '.cache'),
            XDG_CONFIG_HOME: join(this.home, '.config'), LOCALAPPDATA: join(this.home, 'AppData', 'Local'),
            GIT_CONFIG_GLOBAL: join(this.home, '.gitconfig')
          } : {}),
          NO_COLOR: '1', TERM: 'dumb', COLUMNS: '10000', PYTHONIOENCODING: 'utf-8'
        },
        stdio: [options.onPrompt || options.inputLines ? 'pipe' : 'ignore', 'pipe', 'pipe']
      });
      let prompting = false;
      const answers: string[] = Object.entries(environment)
        .filter(([name, value]) => /TOKEN|SECRET|PASSWORD|(?:^|_)PAT$/.test(name) && value)
        .map(([, value]) => value);
      const protect = (text: string) => [...answers].sort((a, b) => b.length - a.length)
        .reduce((output, value) => output.split(value).join('[redacted]'), stripAnsi(text));
      const answer = (prompt: VariablePrompt): void => {
        prompting = true;
        options.onPrompt!(prompt).then(value => {
          if (value === undefined) child.stdin?.end();
          else {
            if (value) answers.push(value);
            child.stdin?.write(`${value}\n`);
          }
        }, error => {
          failure = protect(`APM prompt failed: ${error instanceof Error ? error.message : String(error)}`);
          stop();
        }).finally(() => { prompting = false; checkPrompt(); });
      };
      child.stdin?.on('error', () => undefined);
      if (options.inputLines) child.stdin?.end(`${options.inputLines.join('\n')}\n`);
      let stdout = '', stderr = '', failure: string | undefined;
      const pending = { stdout: '', stderr: '' };
      let promptPending = '', promptHeaderSeen = false;
      const flushOutput = (stream: 'stdout' | 'stderr') => {
        if (pending[stream]) this.config.onOutput?.(protect(pending[stream]));
        pending[stream] = '';
      };
      const flushAll = () => { flushOutput('stdout'); flushOutput('stderr'); };
      const cancel = () => { failure = 'APM operation cancelled; partial changes may remain.'; stop(); };
      signal?.addEventListener('abort', cancel, { once: true });
      const timeout = options.timeoutMs === null ? undefined : setTimeout(() => { failure = 'APM operation timed out; partial changes may remain.'; stop(); }, options.timeoutMs ?? 120_000);
      let force: ReturnType<typeof setTimeout> | undefined;
      const stop = () => {
        child.kill('SIGTERM');
        force = setTimeout(() => { child.kill('SIGKILL'); }, 5000);
        force.unref();
      };
      const checkPrompt = (): void => {
        if (!options.onPrompt || prompting || !promptHeaderSeen || failure) return;
        const prompt = parseVariablePrompt('Environment variables needed:', promptPending);
        if (prompt) {
          promptPending = '';
          flushOutput('stdout');
          answer(prompt);
        }
      };
      const collectPrompt = (text: string): void => {
        if (!options.onPrompt) return;
        promptPending += text;
        if (!promptHeaderSeen) {
          const clean = stripAnsi(promptPending);
          const header = /(?:Environment|Registry runtime) variables needed:\r?\n/.exec(clean);
          if (!header) { promptPending = promptPending.slice(-4096); return; }
          promptHeaderSeen = true;
          promptPending = clean.slice(header.index + header[0].length);
        }
        if (promptPending.length > 16 * 1024 * 1024) {
          if (!failure) { failure = 'APM prompt output exceeded the 16 MB safety limit.'; stop(); }
          return;
        }
        checkPrompt();
      };
      const collect = (stream: 'stdout' | 'stderr', text: string) => {
        if (stdout.length + stderr.length + (options.captureOutput === false ? pending[stream].length : 0) + text.length > 16 * 1024 * 1024) {
          if (!failure) { failure = 'APM output exceeded the 16 MB safety limit.'; stop(); }
          return;
        }
        if (options.captureOutput !== false) {
          if (stream === 'stdout') stdout += text; else stderr += text;
        }
        pending[stream] += text;
        const end = pending[stream].lastIndexOf('\n');
        if (end >= 0) {
          this.config.onOutput?.(protect(pending[stream].slice(0, end + 1)));
          pending[stream] = pending[stream].slice(end + 1);
        }
        if (stream === 'stdout') collectPrompt(text);
      };
      child.stdout!.setEncoding('utf8');
      child.stderr!.setEncoding('utf8');
      child.stdout!.on('data', (text: string) => collect('stdout', text));
      child.stderr!.on('data', (text: string) => collect('stderr', text));
      const cleanup = () => { clearTimeout(timeout); if (force) clearTimeout(force); signal?.removeEventListener('abort', cancel); };
      child.once('error', error => { cleanup(); flushAll(); reject(new ApmError(`Could not start APM: ${error.message}`)); });
      child.once('close', (code, signal) => {
        cleanup();
        flushAll();
        const result = { stdout: protect(stdout), stderr: protect(stderr), exitCode: code ?? -1 };
        if (failure || signal) reject(new ApmError(failure ?? `APM terminated by ${signal}.`, result));
        else resolve(result);
      });
    });
  }
  private async checked(args: string[], cwd?: string): Promise<ExecutionResult> {
    const result = await this.execute(args, { cwd });
    if (result.exitCode !== 0) throw new ApmError(`apm ${args.join(' ')} failed (${result.exitCode}).\n${result.stderr || result.stdout}`, result);
    return result;
  }
  async probe(): Promise<Probe> {
    const result = await this.checked(['--version']);
    const version = result.stdout.match(/\b(\d+\.\d+\.\d+(?:[-+][\w.-]+)?)\b/)?.[1];
    if (!version) throw new ApmError('Unrecognized APM version output.', result);
    const help = await this.checked(['--help']);
    const section = help.stdout.split('Commands:')[1]?.split(/\n\s*\n/)[0] ?? '';
    const commands = [...section.matchAll(/^\s{2}([a-z][a-z-]+)\s/gm)].map(match => match[1]);
    if (!commands.length) throw new ApmError('Unrecognized APM command help.', help);
    return { version, commands, warning: olderThan(version, baseline) ? `APM ${version} is out of date. Update to APM ${baseline} or later to use every feature.` : undefined };
  }
  async supports(command: string[], flags: string[] = []): Promise<boolean> {
    const result = await this.execute([...command, '--help']);
    if (result.exitCode !== 0) return false;
    if (!flags.length) return true;
    const parseFlags = (text: string) => new Set(text.split('\n').filter(line => /^\s{2}(?:-\w,\s+)?--/.test(line)).flatMap(line => line.match(/--[\w-]+/g) ?? []));
    const available = parseFlags(result.stdout);
    if (flags.some(flag => !available.has(flag))) {
      for (let depth = 0; depth < command.length; depth++) {
        const parent = await this.execute([...command.slice(0, depth), '--help']);
        if (parent.exitCode === 0) for (const flag of parseFlags(parent.stdout)) available.add(flag);
      }
    }
    const hidden = descriptors.find(d => d.id === command.join(' '))?.options.filter(o => o.hidden) ?? [];
    for (const flag of flags.filter(flag => !available.has(flag))) {
      const option = hidden.find(o => o.name === flag);
      if (!option) return false;
      const value = option.choices?.[0] ?? (option.type === 'number' ? '1' : 'main');
      const probe = await this.execute([...command, option.type === 'boolean' ? flag : `${flag}=${value}`, '--help']);
      if (probe.exitCode !== 0) return false;
    }
    return true;
  }
  getMarketplaces(): Promise<Marketplace[]> { return readMarketplaces(this.home); }
  async commandApmHome(args: readonly string[]): Promise<string> {
    const environment = await this.config.environment?.(args, this.config.cwd, this.config.signal) ?? {};
    return resolveApmHome(this.home, this.config.cwd, environment.APM_HOME ?? process.env.APM_HOME, 'marketplace operations');
  }
  /** Reads the registry used by an explicit CLI command, including APM_HOME overrides. */
  async getCommandMarketplaces(args: readonly string[]): Promise<Marketplace[]> {
    return readMarketplaces(this.home, await this.commandApmHome(args));
  }
  async getCatalog(marketplaces: Marketplace[], options: { cachedOnly?: boolean; apmHome?: string } = {}): Promise<{ items: PackageItem[]; errors: string[] }> {
    const apmHome = options.apmHome ?? await this.commandApmHome(['marketplace', 'list']);
    const items: PackageItem[] = [], errors: string[] = [];
    // Keep requests bounded; CLI fetching also owns transport authentication.
    for (const marketplace of marketplaces) {
      try {
        if (!marketplace.projectDeclared && !options.cachedOnly && !isAbsolute(marketplace.source) && !marketplace.source.startsWith('file://')) {
          await this.checked(['marketplace', 'update', marketplace.name]);
        }
        let manifest: Record<string, unknown> | undefined;
        let notice: string | undefined;
        try {
          const snapshot = await marketplaceManifest(marketplace, this.home, apmHome);
          manifest = snapshot.manifest;
          notice = snapshot.notice;
        } catch (error) {
          if (options.cachedOnly || marketplace.projectDeclared) throw error;
          errors.push(`${marketplace.name}: Full manifest could not be read; using the CLI table. ${String(error)}`);
        }
        if (manifest && Array.isArray(manifest.plugins)) {
          const seen = new Set<string>();
          const marketplaceItems: PackageItem[] = [];
          for (const plugin of manifest.plugins) {
            if (!record(plugin) || typeof plugin.name !== 'string' || !plugin.name) throw new ApmError(`Invalid plugin name in ${marketplace.name}. Run marketplace validate.`);
            if (seen.has(plugin.name.toLowerCase())) throw new ApmError(`Duplicate plugin name in ${marketplace.name}: ${plugin.name}. Run marketplace validate.`);
            seen.add(plugin.name.toLowerCase());
            marketplaceItems.push({
              id: `${marketplace.name}::${plugin.name}`, name: plugin.name, marketplace: marketplace.name,
              version: typeof plugin.version === 'string' && plugin.version ? plugin.version : 'Not specified',
              description: typeof plugin.description === 'string' ? plugin.description : undefined,
              sourceIdentity: remotePackageIdentity(remoteSource(plugin.source, marketplace, this.config.repositoryHosts?.())),
              installed: false, metadata: { plugin, installExpression: `${plugin.name}@${marketplace.name}`,
                [catalogApmHome]: apmHome }
            });
          }
          items.push(...marketplaceItems);
          continue;
        }
        if (marketplace.projectDeclared) {
          if (!notice?.startsWith('The project-declared marketplace has no cached manifest yet.')) {
            if (notice) errors.push(`${marketplace.name}: ${notice}`);
            else errors.push(`${marketplace.name}: The project-declared marketplace manifest has no plugins list.`);
          }
          continue;
        }
        if (options.cachedOnly) throw new ApmError(`No cached plugin manifest is available for ${marketplace.name}.`);
        const result = await this.checked(['marketplace', 'browse', marketplace.name]);
        items.push(...parseCatalog(result.stdout, marketplace.name));
      } catch (error) {
        errors.push(`${marketplace.name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { items, errors };
  }
  async getInstalled(scope: Scope): Promise<PackageItem[]> {
    if (scope.kind === 'global') {
      try { await stat(scope.path); } catch (error) { if (isMissing(error)) return []; throw error; }
    }
    let storePresent = true;
    try { await stat(join(scope.path, 'apm_modules')); }
    catch (error) { if (isMissing(error)) storePresent = false; else throw error; }
    const items: PackageItem[] = [];
    if (storePresent) {
      const args = ['deps', 'list', ...(scope.kind === 'global' ? ['--global'] : [])];
      const result = await this.checked(args, scope.kind === 'global' ? this.home : scope.path);
      items.push(...parseInstalled(result.stdout));
    }
    let lock: unknown;
    try { lock = parseYaml(await readFile(join(scope.path, 'apm.lock.yaml'), 'utf8')); }
    catch (error) { if (!isMissing(error)) throw new ApmError(`Cannot read lockfile: ${String(error)}`); }
    const dependencies: Record<string, unknown>[] = record(lock) && Array.isArray(lock.dependencies) ? lock.dependencies.filter(record) : [];
    const githubHosts = new Set(['github.com', ...(this.config.repositoryHosts?.() ?? [])
      .filter(host => host.provider === 'github').map(host => new URL(host.origin).host.toLowerCase())]);
    const deployments = record(lock) && Array.isArray(lock.deployments) ? lock.deployments.filter(record) : [];
    const deploymentByPath = new Map<string, Record<string, unknown>>();
    for (const entry of deployments) {
      if (entry.kind === 'project-relative' && typeof entry.value === 'string' && !deploymentByPath.has(entry.value)) {
        deploymentByPath.set(entry.value, entry);
      }
    }
    for (const dep of dependencies) {
      if (!['claude_skill', 'skill_bundle', 'marketplace_plugin'].includes(String(dep.package_type)) ||
        !Array.isArray(dep.deployed_files) || items.some(item => matchesDependency(item.name, dep, githubHosts))) continue;
      const identity = dependencyIdentity(dep);
      if (!identity) continue;
      const standalone = dep.package_type === 'claude_skill';
      const paths: string[] = [];
      for (const path of dep.deployed_files) {
        if (typeof path !== 'string' || (standalone && !/[\\/]SKILL\.md$/i.test(path))) continue;
        if (!standalone && !deployedContentKind(path)) continue;
        const deployment = deploymentByPath.get(path);
        if (deployment && deployment.active_owner !== identity) continue;
        const actual = await resolveContained(scope.path, path);
        if (!actual || !(await stat(actual)).isFile()) continue;
        paths.push(path);
        if (standalone) break;
      }
      if (!paths.length) continue;
      const cliIdentity = typeof dep.alias === 'string' && dep.alias ? dep.alias : identity;
      items.push({
        id: `installed::${cliIdentity}`, name: cliIdentity, marketplace: '', installed: true,
        version: typeof dep.version === 'string' && dep.version !== 'unknown' ? dep.version : 'Not specified',
        updateStatus: 'unchecked',
        metadata: { cliIdentity, ...(standalone ? { deployedSkillPath: paths[0] } : { deployedPackagePaths: paths }) }
      });
    }
    return withRequiredBy(items.map(item => {
      const matching = dependencies.filter(dep => matchesDependency(item.name, dep, githubHosts));
      if (matching.length !== 1) return item;
      const dep = matching[0];
      const marketplace = typeof dep.discovered_via === 'string' ? dep.discovered_via : '';
      const name = typeof dep.marketplace_plugin_name === 'string' && marketplace ? dep.marketplace_plugin_name :
        typeof item.metadata?.deployedSkillPath === 'string' ? basename(dirname(item.metadata.deployedSkillPath)) :
          typeof dep.name === 'string' ? dep.name : item.name;
      const local = dep.source === 'local' && typeof dep.local_path === 'string' ? dep.local_path : undefined;
      const lockIdentity = dependencyIdentity(dep) ?? item.name;
      const installExpression = marketplace ? `${name}@${marketplace}` : local ?? lockIdentity;
      const sourceIdentity = dep.source !== 'local' && typeof dep.repo_url === 'string'
        ? remotePackageIdentity(remoteSource(dep.is_virtual ? dep.virtual_path : '.', {
          name: '', source: dep.repo_url, host: typeof dep.host === 'string' ? dep.host : undefined
        }, this.config.repositoryHosts?.())) : undefined;
      return {
        ...item, id: marketplace ? `${marketplace}::${name}` : item.id, name, marketplace,
        sourceIdentity,
        direct: dep.depth === undefined || dep.depth === 1,
        source: local ?? (typeof dep.repo_url === 'string' ? dep.repo_url : item.source),
        metadata: { ...item.metadata, lock: dep, lockIdentity, installExpression }
      };
    }), dependencies);
  }
  async checkUpdates(scope: Scope, installed?: PackageItem[]): Promise<UpdateRow[]> {
    const result = await this.checked(['outdated', ...(scope.kind === 'global' ? ['--global'] : [])], scope.kind === 'global' ? this.home : scope.path);
    const items = installed ?? await this.getInstalled(scope);
    const allCurrent = /All dependencies are up-to-date/.test(result.stdout);
    const noRemote = /No remote dependencies to check/.test(result.stdout);
    const rows = allCurrent || noRemote ? [] : parseOutdated(result.stdout);
    for (const item of items) {
      const lock = record(item.metadata?.lock) ? item.metadata.lock : undefined;
      const identity = String(item.metadata?.lockIdentity ?? item.metadata?.cliIdentity ?? item.name);
      const cliIdentity = String(item.metadata?.cliIdentity ?? '').toLowerCase();
      if (rows.some(row => row.package.toLowerCase() === identity.toLowerCase() || row.package.toLowerCase() === cliIdentity)) continue;
      const excluded = lock?.source === 'local' || !!lock?.registry_prefix;
      if (excluded || (allCurrent && lock)) rows.push({
        package: identity, current: item.version, latest: allCurrent && !excluded ? item.version : '-',
        status: excluded ? 'not-comparable' : 'current', source: String(lock?.source ?? item.source ?? '')
      });
    }
    return rows;
  }
  async getDetails(item: PackageItem, scope: Scope): Promise<Record<string, unknown>> {
    const identity = item.installed ? String(item.metadata?.cliIdentity ?? item.name) : item.marketplace ? `${item.name}@${item.marketplace}` : item.name;
    const deployedSkillPath = item.installed && typeof item.metadata?.deployedSkillPath === 'string' ? item.metadata.deployedSkillPath : undefined;
    const deployedPackagePaths = item.installed && Array.isArray(item.metadata?.deployedPackagePaths)
      ? item.metadata.deployedPackagePaths.filter((path): path is string => typeof path === 'string') : undefined;
    const result = deployedSkillPath || deployedPackagePaths || (!item.installed && item.marketplace) ? undefined :
      await this.checked(['view', identity, ...(scope.kind === 'global' ? ['--global'] : [])], scope.kind === 'global' ? this.home : scope.path);
    const metadata: Record<string, unknown> = { ...item.metadata, identity, ...(result ? { rawOutput: result.stdout } : {}) };
    let plugin = record(item.metadata?.plugin) ? item.metadata.plugin : undefined;
    let packageMetadata: PackageMetadata | undefined;
    if (item.marketplace) {
      const matches = (marketplace: Marketplace) => marketplace.name.toLowerCase() === item.marketplace.toLowerCase();
      const declared = scope.kind === 'workspace' ? item.metadata?.projectMarketplace : undefined;
      const projectMarketplace = record(declared) && typeof declared.name === 'string' && typeof declared.source === 'string' &&
        declared.projectDeclared === true && declared.name.toLowerCase() === item.marketplace.toLowerCase()
        ? { ...declared, name: declared.name, source: declared.source }
        : scope.kind === 'workspace' ? (await readProjectMarketplaces(scope.path, this.home)).find(matches) : undefined;
      const retainedApmHome = item.metadata ? Reflect.get(item.metadata, catalogApmHome) : undefined;
      const effectiveApmHome = typeof retainedApmHome === 'string' ? retainedApmHome : undefined;
      const registered = effectiveApmHome ? await readMarketplaces(this.home, effectiveApmHome) : await this.getMarketplaces();
      const marketplace = projectMarketplace ?? registered.find(matches);
      if (marketplace) {
        try {
          const snapshot = await marketplaceManifest(marketplace, this.home, effectiveApmHome);
          if (snapshot.manifest) {
            const plugins = snapshot.manifest.plugins;
            plugin = (Array.isArray(plugins) ? plugins.filter(record).find(p => p.name === item.name) : undefined) ?? plugin;
            metadata.marketplace = Object.fromEntries(Object.entries(snapshot.manifest).filter(([key]) => key !== 'plugins'));
          }
          if (plugin) metadata.plugin = plugin;
          if (snapshot.notice) metadata.metadataNotice = snapshot.notice;
          if (!item.installed && plugin) {
            if (snapshot.root && typeof plugin.source === 'string') {
              packageMetadata = await inspectLocalPackage(snapshot.root, plugin.source, { repositoryRoot: true });
            } else if (snapshot.gitDir && typeof plugin.source === 'string') {
              packageMetadata = await inspectBarePackage(snapshot.gitDir, snapshot.ref ?? 'main', plugin.source);
            } else {
              const source = remoteSource(plugin.source, marketplace, this.config.repositoryHosts?.());
              if (source) packageMetadata = await inspectRemotePackage(source, this.config.fetcher);
              else metadata.contentsNotice = 'The package source is not available locally; its contents may be incomplete.';
            }
          }
        } catch (error) { metadata.metadataError = `Full manifest unavailable: ${String(error)}`; }
      }
    }
    const lines = result?.stdout.split('\n') ?? [];
    for (const line of lines) {
      const match = line.match(/^\s*(?:[│|]\s*)?([A-Za-z][A-Za-z /_-]+):\s+(.+?)\s*(?:[│|]\s*)?$/);
      if (match) metadata[match[1].trim()] = match[2].trim();
    }
    const pathField = Object.keys(metadata).find(key => key.toLowerCase() === 'install path');
    const installPath = pathField && typeof metadata[pathField] === 'string' ? String(metadata[pathField]).replace(/[│|]\s*$/, '').trim() : undefined;
    if (deployedSkillPath) {
      if (!await resolveContained(scope.path, deployedSkillPath)) throw new ApmError('The deployed skill is no longer available.');
      packageMetadata = await inspectLocalPackage(scope.path, dirname(deployedSkillPath));
      packageMetadata.notes = [
        'This skill is installed in its deployment directory but is not listed by the CLI. Contents are read from the deployed skill, not the package cache.',
        ...(packageMetadata.notes ?? [])
      ];
    } else if (deployedPackagePaths) {
      packageMetadata = await inspectDeployedPackage(scope.path, deployedPackagePaths);
    } else if (item.installed && installPath) {
      const allowedRoot = await realpath(join(scope.path, 'apm_modules'));
      const candidate = await realpath(isAbsolute(installPath) ? installPath : resolve(await realpath(scope.path), installPath));
      const rel = relative(allowedRoot, candidate);
      if (rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
        packageMetadata = await inspectLocalPackage(allowedRoot, rel);
      } else throw new ApmError('APM reported an installation path outside the selected package store.');
    }
    if (item.installed && !installPath && !deployedSkillPath && !deployedPackagePaths) metadata.contentsNotice = 'APM did not report an installation path; package contents may be incomplete.';
    if (packageMetadata?.pluginManifest) metadata.packageManifest = packageMetadata.pluginManifest;
    if (packageMetadata?.manifest) metadata.manifest = packageMetadata.manifest;
    if (packageMetadata?.readme !== undefined) metadata.readme = packageMetadata.readme;
    if (packageMetadata?.notices.length) metadata.contentsNotices = packageMetadata.notices;
    if (packageMetadata?.notes?.length) metadata.contentsNotes = packageMetadata.notes;
    metadata.contents = mergeContents(declaredContents(plugin, packageMetadata?.pluginManifest, packageMetadata?.manifest), packageMetadata?.contents ?? []);
    if (packageMetadata?.localRoot) metadata.localContentRoot = packageMetadata.localRoot;
    return metadata;
  }
}

function dependencyIdentity(dep: Record<string, unknown>): string | undefined {
  if (dep.source === 'local' && typeof dep.local_path === 'string') {
    return typeof dep.anchored_local_path === 'string' ? `local:${dep.anchored_local_path}` : dep.local_path;
  }
  if (typeof dep.repo_url !== 'string' || !dep.repo_url) return undefined;
  const host = typeof dep.host === 'string' && dep.host !== 'github.com' && !dep.registry_prefix ? `${dep.host}/` : '';
  const virtual = dep.is_virtual && typeof dep.virtual_path === 'string' ? `/${dep.virtual_path}` : '';
  return `${host}${dep.repo_url}${virtual}`;
}

/**
 * Mirrors `apm deps tree`: replacement pins list every incoming request parent; other pins name one
 * `resolved_by` parent, which is a unique key in current lockfiles and a repository URL at depth-1 in legacy ones.
 */
function withRequiredBy(items: PackageItem[], dependencies: Record<string, unknown>[]): PackageItem[] {
  const depth = (dep: Record<string, unknown>) => typeof dep.depth === 'number' ? dep.depth : 1;
  const parentOf = (key: string, child: Record<string, unknown>) => {
    const keyed = dependencies.filter(dep => dependencyIdentity(dep) === key);
    if (keyed.length) return keyed.length === 1 ? keyed[0] : undefined;
    const legacy = dependencies.filter(dep => dep.repo_url === key && depth(dep) === depth(child) - 1);
    return legacy.length === 1 ? legacy[0] : undefined;
  };
  return items.map(item => {
    const lock = item.metadata?.lock;
    if (item.direct !== false || !record(lock)) return item;
    const requests = record(lock.replacement) && Array.isArray(lock.replacement.requests) ? lock.replacement.requests.filter(record) : undefined;
    const keys = [...new Set((requests ? requests.map(request => request.parent) : [lock.resolved_by])
      .filter((key): key is string => typeof key === 'string' && !!key))];
    if (!keys.length) return item;
    const requiredBy = keys.map(key => {
      const dep = parentOf(key, lock);
      const parent = dep && items.find(candidate => candidate.metadata?.lock === dep);
      return parent ? { name: parent.name, id: parent.id } : { name: dep ? dependencyIdentity(dep) ?? key : key };
    });
    return { ...item, requiredBy };
  });
}

function matchesDependency(identity: string, dep: Record<string, unknown>, githubHosts: ReadonlySet<string>): boolean {
  const repo = typeof dep.repo_url === 'string' ? dep.repo_url : '';
  const virtual = typeof dep.virtual_path === 'string' && dep.is_virtual ? `/${dep.virtual_path}` : '';
  const local = typeof dep.anchored_local_path === 'string' ? `local:${dep.anchored_local_path}` : dep.local_path;
  const host = typeof dep.host === 'string' ? dep.host.toLowerCase() : '';
  if ([dep.alias, local, dep.local_path, repo + virtual, `${host}/${repo}${virtual}`, dependencyIdentity(dep)].includes(identity)) return true;
  if (!repo || dep.source === 'local' || dep.local_path || repo.startsWith('_local/') ||
    !(dep.registry_prefix || dep.source === 'registry' || githubHosts.has(host || 'github.com'))) return false;
  const matchesRepo = (value: string) => value.slice(0, repo.length).toLowerCase() === repo.toLowerCase() &&
    value.slice(repo.length) === virtual;
  return matchesRepo(identity) || (!!host && identity.slice(0, host.length + 1).toLowerCase() === `${host}/` &&
    matchesRepo(identity.slice(host.length + 1)));
}

function isMissing(error: unknown): boolean {
  return record(error) && error.code === 'ENOENT';
}

export function olderThan(version: string, reference: string): boolean {
  const parts = (value: string) => value.split(/[-+]/)[0].split('.').map(Number);
  const [a, b] = [parts(version), parts(reference)];
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) < (b[i] ?? 0);
  return false;
}
