import * as vscode from 'vscode';
import { projectManifestPath, readProjectManifest } from './apm/manifest';
import { redactApmCommand } from './apm/redact';
import type { ExecutionResult, Scope } from './apm/types';
import type { CommandOutcome } from './apm/presentation';
import {
  declaredMcpServerOffset, declaredMcpServers, parseCommandLine, removeDeclaredMcpServer,
  validateCommandLine, validateServerName, validateServerUrl
} from './config/mcpServers';
import type { McpAction, McpScope } from './protocol';
import { assertWorkspaceOpen } from './workspaceScope';

export interface McpHost {
  /** The workspace folder whose root apm.yml holds project servers. */
  project(): Scope | undefined;
  /** Every local workspace folder, for destination choices. */
  workspaces(): Scope[];
  global(): Scope;
  hostLabel(): string;
  supports(scope: Scope, flags: string[]): Promise<boolean>;
  /** Runs one serialized APM mutation after its optional preflight, then refreshes. */
  execute(scope: Scope, title: string, args: string[], beforeExecute?: () => Promise<void>): Promise<CommandOutcome>;
  restore(scope: Scope): Promise<void>;
  showResult(title: string, outcome: CommandOutcome): Promise<void>;
  /** Explicit registry lookup (`apm mcp show`) opened as a read-only report. */
  report(scope: Scope, name: string, registry?: string): Promise<void>;
  /** Explicit registry discovery: list, search, or show servers. */
  browse(): Promise<void>;
  serialize(operation: () => Promise<void>): Promise<void>;
  changed(): void;
}

type Kind = 'registry' | 'stdio' | 'remote';

const registryVersionError = (value: string) => {
  const version = value.trim();
  return version && !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,255}$/.test(version)
    ? 'Enter a registry version without spaces, leading flags, or path characters.' : undefined;
};

function capturedResult(error: unknown): ExecutionResult | undefined {
  if (!error || typeof error !== 'object' || !('result' in error)) return undefined;
  const result = error.result;
  if (!result || typeof result !== 'object' || !('exitCode' in result) || typeof result.exitCode !== 'number'
    || !('stdout' in result) || typeof result.stdout !== 'string'
    || !('stderr' in result) || typeof result.stderr !== 'string') return undefined;
  return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
}

/** Adds, removes, and reveals MCP servers declared in a project apm.yml or the user manifest (~/.apm/apm.yml). */
export class McpManager {
  constructor(private readonly host: McpHost) {}

  /** `registry` applies to `add` with a preset `name`: the custom registry that resolves it. */
  async run(action: McpAction, scope?: McpScope, name?: string, registry?: string, validateRegistry?: (scope: Scope) => Promise<void>) {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before managing MCP servers.');
    switch (action) {
      case 'add': await this.add(scope, name === undefined ? undefined : { name, ...(registry ? { registry } : {}) }, validateRegistry); break;
      case 'install': await this.host.restore({ ...this.scope(scope) }); break;
      case 'remove': await this.remove(this.scope(scope), this.required(name)); break;
      case 'reveal': await this.reveal(this.scope(scope), this.required(name)); break;
      case 'details': case 'lookup': case 'refreshDetails': case 'report': await this.host.report(this.scope(scope), this.required(name), registry); break;
      case 'browse': await this.host.browse(); break;
      case 'registry': await vscode.commands.executeCommand('workbench.action.openSettings', 'apm.config.mcpRegistryUrl'); break;
    }
  }

  private required(name: string | undefined) {
    if (!name) throw new Error('Choose an MCP server.');
    return name;
  }
  private scope(scope: McpScope | undefined): Scope {
    if (scope === 'global') return this.host.global();
    if (scope !== 'project') throw new Error('Choose project or user MCP servers.');
    const project = this.host.project();
    if (!project) throw new Error('Open a local workspace folder to manage project MCP servers.');
    return project;
  }
  private where(scope: Scope) { return scope.kind === 'global' ? 'your user manifest (~/.apm/apm.yml)' : `${scope.label}/apm.yml`; }
  private assertOpen(scope: Scope) {
    assertWorkspaceOpen(scope, 'The original project is no longer open. Reopen it and retry.');
  }
  private async manifest(scope: Scope) {
    this.assertOpen(scope);
    const text = await readProjectManifest(scope.path);
    if (text === undefined) {
      throw new Error(scope.kind === 'global' ? 'Your user manifest (~/.apm/apm.yml) does not exist yet.' : `${scope.label} has no apm.yml. Initialize an APM project first.`);
    }
    return text;
  }

  private async destination(requested?: McpScope, server?: string): Promise<Scope | undefined> {
    if (requested) return this.scope(requested);
    const selected = this.host.project();
    const ordered = [...(selected ? [selected] : []), ...this.host.workspaces().filter(scope => scope.path !== selected?.path)];
    const initialized = (await Promise.all(ordered.map(async scope => await readProjectManifest(scope.path) !== undefined ? scope : undefined)))
      .filter((scope): scope is Scope => !!scope);
    const choice = await vscode.window.showQuickPick([
      ...initialized.map(scope => ({ label: `Project: ${scope.label}`, description: `${scope.label}/apm.yml`, detail: 'Shared with everyone who uses this project.', scope })),
      { label: 'User', description: '~/.apm/apm.yml', detail: 'Configured for your agents in every project on this computer.', scope: this.host.global() }
    ], { title: server ? `Add MCP server ${server}` : 'Add MCP server', placeHolder: 'Where should this MCP server be declared?' });
    return choice ? { ...choice.scope } : undefined;
  }

  private async add(requested?: McpScope, preset?: { name: string; registry?: string }, validateRegistry?: (scope: Scope) => Promise<void>) {
    const invalid = preset && validateServerName(preset.name);
    if (invalid) throw new Error(invalid);
    const scope = await this.destination(requested, preset?.name);
    if (!scope) return;
    const where = this.where(scope);
    const kind = preset ? { server: 'registry' as const } : await vscode.window.showQuickPick<vscode.QuickPickItem & { server: Kind }>([
      { label: 'From the MCP registry', description: 'Network', detail: 'Install a server by its exact registry name.', server: 'registry' },
      { label: 'Local command (stdio)', detail: 'Start a server process on this computer, for example with npx or uvx.', server: 'stdio' },
      { label: 'Remote server (HTTP)', detail: 'Connect to a server URL.', server: 'remote' }
    ], { title: `Add MCP server to ${where}`, placeHolder: 'Choose the kind of server' });
    if (!kind) return;
    const step = (index: number) => `Add MCP server to ${where} (${preset ? 1 : index}/${preset ? 1 : kind.server === 'remote' ? 3 : 2})`;
    const name = preset?.name ?? await vscode.window.showInputBox({
      title: step(1), ignoreFocusOut: true,
      prompt: kind.server === 'registry' ? 'Exact MCP registry name. Use Browse registry to find it.' : 'Server name used in agent configurations',
      placeHolder: kind.server === 'registry' ? 'io.github.github/github-mcp-server' : 'fetch',
      validateInput: validateServerName
    });
    if (name === undefined) return;
    const server = name.trim();
    const args = ['install', '--mcp', server];
    const serverInput = (prompt: string, placeHolder: string, validateInput: (value: string) => string | undefined) =>
      vscode.window.showInputBox({ title: step(2), ignoreFocusOut: true, prompt, placeHolder, validateInput });
    if (kind.server === 'registry') {
      const version = await serverInput('Registry version (optional). Leave empty for the latest version.', '1.2.3', registryVersionError);
      if (version === undefined) return;
      const error = registryVersionError(version);
      if (error) throw new Error(error);
      if (version.trim()) args.push('--mcp-version', version.trim());
      if (preset?.registry) args.push('--registry', preset.registry);
      if (scope.kind === 'global') args.push('--global');
    } else if (kind.server === 'stdio') {
      const line = await serverInput('Command that starts the server. APM saves it in apm.yml; do not include secrets.',
        'npx -y @modelcontextprotocol/server-fetch', validateCommandLine);
      if (line === undefined) return;
      args.push('--transport', 'stdio', ...(scope.kind === 'global' ? ['--global'] : []), '--', ...parseCommandLine(line));
    } else {
      const url = await serverInput('Server URL. Add authentication headers to apm.yml, not the URL.',
        'https://example.com/mcp', validateServerUrl);
      if (url === undefined) return;
      const transport = await vscode.window.showQuickPick([
        { label: 'Detect automatically', transport: '' },
        { label: 'Streamable HTTP', description: 'streamable-http', transport: 'streamable-http' },
        { label: 'HTTP', description: 'http', transport: 'http' },
        { label: 'Server-sent events', description: 'sse', transport: 'sse' }
      ], { title: step(3), placeHolder: 'Choose the transport' });
      if (!transport) return;
      args.push('--url', url.trim(), ...(transport.transport ? ['--transport', transport.transport] : []));
      if (scope.kind === 'global') args.push('--global');
    }
    const separator = args.indexOf('--');
    const flags = (separator < 0 ? args : args.slice(0, separator)).filter(arg => arg.startsWith('--'));
    if (!await this.host.supports(scope, flags)) throw new Error('This APM CLI cannot add MCP servers with these options. Upgrade APM.');
    const command = redactApmCommand(args);
    const local = kind.server === 'stdio' ? ' The server command runs on this computer whenever an agent starts it.' : '';
    const answer = await vscode.window.showWarningMessage(
      `Add MCP server "${server}" to ${where}? Host: ${this.host.hostLabel()}. APM updates the manifest and your agent configuration files.${local} Only add servers you trust.\n${command}`, 'Add');
    if (answer !== 'Add') return;
    this.assertOpen(scope);
    const title = `MCP server installation: ${server} — ${scope.label}`;
    const result = await this.executeAndReport(scope, `Adding MCP server ${server}`, args, title,
      validateRegistry ? () => validateRegistry(scope) : undefined);
    if (result.status === 'cancelled') throw new Error(`Adding MCP server "${server}" was cancelled. Partial changes may remain.`);
    if (result.status !== 'success' || result.exitCode !== 0) throw new Error(`APM could not add MCP server "${server}". Review the result document.`);
    void vscode.window.showInformationMessage(`Added MCP server "${server}" to ${where}.`);
  }

  private async remove(scope: Scope, name: string) {
    const where = this.where(scope);
    if (!declaredMcpServers(await this.manifest(scope)).some(server => server.name === name)) {
      throw new Error(`${where} no longer declares MCP server "${name}". Refresh and retry.`);
    }
    const install = `apm install${scope.kind === 'global' ? ' --global' : ''}`;
    const answer = await vscode.window.showWarningMessage(
      `Remove MCP server "${name}" from ${where}? Host: ${this.host.hostLabel()}. The extension then runs ${install} so APM removes it from your agent configurations; this may also install other declared dependencies and execute trusted lifecycle scripts.`, 'Remove');
    if (answer !== 'Remove') return;
    const uri = vscode.Uri.file(projectManifestPath(scope.path));
    await this.host.serialize(async () => {
      this.assertOpen(scope);
      const document = await vscode.workspace.openTextDocument(uri);
      if (document.isDirty) throw new Error('apm.yml has unsaved changes. Save or revert it, then retry.');
      const original = document.getText(), next = removeDeclaredMcpServer(original, name);
      const change = new vscode.WorkspaceEdit();
      change.replace(uri, new vscode.Range(document.positionAt(0), document.positionAt(original.length)), next);
      this.assertOpen(scope);
      if (!await vscode.workspace.applyEdit(change) || !await document.save()) throw new Error('Could not update apm.yml.');
    });
    this.host.changed();
    const title = `MCP server removal: ${name} — ${scope.label}`;
    let result: CommandOutcome;
    try {
      result = await this.executeAndReport(scope, `Removing MCP server ${name}`, ['install', ...(scope.kind === 'global' ? ['--global'] : [])], title);
    } catch (error) {
      const recovery = `${install} failed after apm.yml was updated. Agent configurations may still list "${name}". Review ${capturedResult(error) ? 'the result document' : 'APM Output'}, fix the problem, and choose Install declared servers on the MCP servers page.`;
      throw new Error(`Removed "${name}" from apm.yml, but ${recovery}`, { cause: error });
    }
    if (result.status === 'cancelled') {
      throw new Error(`Removed "${name}" from apm.yml, but the reinstall was cancelled. Agent configurations may still list it. Review the result document, fix the problem, and choose Install declared servers on the MCP servers page.`);
    }
    if (result.status !== 'success' || result.exitCode !== 0) {
      throw new Error(`Removed "${name}" from apm.yml, but ${install} failed, so agent configurations may still list it. Review the result document, fix the problem, and choose Install declared servers on the MCP servers page.`);
    }
    void vscode.window.showInformationMessage(`Removed MCP server "${name}" from ${where}.`);
  }

  private async reveal(scope: Scope, name: string) {
    this.assertOpen(scope);
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(projectManifestPath(scope.path)));
    const offset = declaredMcpServerOffset(document.getText(), name);
    if (offset === undefined) throw new Error(`apm.yml no longer declares MCP server "${name}". Refresh and retry.`);
    const position = document.positionAt(offset);
    await vscode.window.showTextDocument(document, { selection: new vscode.Range(position, position), preview: false });
  }

  private async executeAndReport(scope: Scope, title: string, args: string[], reportTitle: string, beforeExecute?: () => Promise<void>): Promise<CommandOutcome> {
    try {
      const result = await this.host.execute(scope, title, args, beforeExecute);
      await this.host.showResult(reportTitle, result);
      return result;
    } catch (error) {
      const result = capturedResult(error);
      if (result) await this.host.showResult(reportTitle, {
        ...result,
        command: redactApmCommand(args),
        scope: scope.label,
        status: /cancell?ed/i.test(error instanceof Error ? error.message : String(error)) ? 'cancelled' : 'failed'
      });
      throw error;
    }
  }
}
