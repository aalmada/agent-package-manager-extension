import * as vscode from 'vscode';
import { projectManifestPath, readProjectManifest } from './apm/manifest';
import { redact, redactArgs } from './apm/redact';
import type { ExecutionResult, Scope } from './apm/types';
import {
  declaredMcpServerOffset, declaredMcpServers, parseCommandLine, removeDeclaredMcpServer,
  validateCommandLine, validateServerName, validateServerUrl
} from './config/mcpServers';
import type { McpAction, McpScope } from './protocol';

export interface McpHost {
  /** The workspace folder whose root apm.yml holds project servers. */
  project(): Scope | undefined;
  /** Every local workspace folder, for destination choices. */
  workspaces(): Scope[];
  global(): Scope;
  hostLabel(): string;
  supports(scope: Scope, flags: string[]): Promise<boolean>;
  /** Runs one serialized APM mutation, asking for server values APM requests, then refreshes. */
  execute(scope: Scope, title: string, args: string[]): Promise<ExecutionResult>;
  showResult(title: string, text: string): Promise<void>;
  /** Explicit registry lookup (`apm mcp show`) opened as a read-only report. */
  details(scope: Scope, name: string): Promise<void>;
  /** Explicit registry list/search queries. */
  browse(): Promise<void>;
  serialize(operation: () => Promise<void>): Promise<void>;
  changed(): void;
}

type Kind = 'registry' | 'stdio' | 'remote';

const output = (result: ExecutionResult) => redact(`Exit code: ${result.exitCode}\n${result.stdout}\n${result.stderr}`);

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

  async run(action: McpAction, scope?: McpScope, name?: string) {
    if (!vscode.workspace.isTrusted) throw new Error('Trust this workspace before managing MCP servers.');
    switch (action) {
      case 'add': await this.add(scope); break;
      case 'install': await this.install(this.scope(scope)); break;
      case 'remove': await this.remove(this.scope(scope), this.required(name)); break;
      case 'reveal': await this.reveal(this.scope(scope), this.required(name)); break;
      case 'details': await this.host.details(this.scope(scope), this.required(name)); break;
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
    if (scope !== 'project') throw new Error('Choose project or global MCP servers.');
    const project = this.host.project();
    if (!project) throw new Error('Open a local workspace folder to manage project MCP servers.');
    return project;
  }
  private where(scope: Scope) { return scope.kind === 'global' ? 'your user manifest (~/.apm/apm.yml)' : `${scope.label}/apm.yml`; }
  private assertOpen(scope: Scope) {
    if (scope.kind === 'workspace' && !vscode.workspace.workspaceFolders?.some(folder => folder.uri.scheme === 'file' && folder.uri.fsPath === scope.path)) {
      throw new Error('The original project is no longer open. Reopen it and retry.');
    }
  }
  private async manifest(scope: Scope) {
    this.assertOpen(scope);
    const text = await readProjectManifest(scope.path);
    if (text === undefined) {
      throw new Error(scope.kind === 'global' ? 'Your user manifest (~/.apm/apm.yml) does not exist yet.' : `${scope.label} has no apm.yml. Initialize an APM project first.`);
    }
    return text;
  }

  private async destination(requested?: McpScope): Promise<Scope | undefined> {
    if (requested) return this.scope(requested);
    const selected = this.host.project();
    const ordered = [...(selected ? [selected] : []), ...this.host.workspaces().filter(scope => scope.path !== selected?.path)];
    const initialized = (await Promise.all(ordered.map(async scope => await readProjectManifest(scope.path) !== undefined ? scope : undefined)))
      .filter((scope): scope is Scope => !!scope);
    const choice = await vscode.window.showQuickPick([
      ...initialized.map(scope => ({ label: `Project: ${scope.label}`, description: `${scope.label}/apm.yml`, detail: 'Shared with everyone who uses this project.', scope })),
      { label: 'Global (user)', description: '~/.apm/apm.yml', detail: 'Configured for your agents in every project on this computer.', scope: this.host.global() }
    ], { title: 'Add MCP server', placeHolder: 'Where should this MCP server be declared?' });
    return choice ? { ...choice.scope } : undefined;
  }

  private async add(requested?: McpScope) {
    const scope = await this.destination(requested);
    if (!scope) return;
    const where = this.where(scope);
    const kind = await vscode.window.showQuickPick<vscode.QuickPickItem & { server: Kind }>([
      { label: 'From the MCP registry', description: 'Network', detail: 'Install a server by its exact registry name.', server: 'registry' },
      { label: 'Local command (stdio)', detail: 'Start a server process on this computer, for example with npx or uvx.', server: 'stdio' },
      { label: 'Remote server (HTTP)', detail: 'Connect to a server URL.', server: 'remote' }
    ], { title: `Add MCP server to ${where}`, placeHolder: 'Choose the kind of server' });
    if (!kind) return;
    const step = (index: number) => `Add MCP server to ${where} (${index}/${kind.server === 'registry' ? 1 : kind.server === 'stdio' ? 2 : 3})`;
    const name = await vscode.window.showInputBox({
      title: step(1), ignoreFocusOut: true,
      prompt: kind.server === 'registry' ? 'Exact MCP registry name. Use Browse registry to find it.' : 'Server name used in agent configurations',
      placeHolder: kind.server === 'registry' ? 'io.github.github/github-mcp-server' : 'fetch',
      validateInput: validateServerName
    });
    if (name === undefined) return;
    const server = name.trim();
    const args = ['install', '--mcp', server];
    if (kind.server === 'stdio') {
      const line = await vscode.window.showInputBox({
        title: step(2), ignoreFocusOut: true,
        prompt: 'Command that starts the server. APM saves it in apm.yml; do not include secrets.',
        placeHolder: 'npx -y @modelcontextprotocol/server-fetch', validateInput: validateCommandLine
      });
      if (line === undefined) return;
      args.push('--transport', 'stdio', ...(scope.kind === 'global' ? ['--global'] : []), '--', ...parseCommandLine(line));
    } else {
      if (kind.server === 'remote') {
        const url = await vscode.window.showInputBox({
          title: step(2), ignoreFocusOut: true, prompt: 'Server URL. Add authentication headers to apm.yml, not the URL.',
          placeHolder: 'https://example.com/mcp', validateInput: validateServerUrl
        });
        if (url === undefined) return;
        const transport = await vscode.window.showQuickPick([
          { label: 'Detect automatically', transport: '' },
          { label: 'Streamable HTTP', description: 'streamable-http', transport: 'streamable-http' },
          { label: 'HTTP', description: 'http', transport: 'http' },
          { label: 'Server-sent events', description: 'sse', transport: 'sse' }
        ], { title: step(3), placeHolder: 'Choose the transport' });
        if (!transport) return;
        args.push('--url', url.trim(), ...(transport.transport ? ['--transport', transport.transport] : []));
      }
      if (scope.kind === 'global') args.push('--global');
    }
    const separator = args.indexOf('--');
    const flags = (separator < 0 ? args : args.slice(0, separator)).filter(arg => arg.startsWith('--'));
    if (!await this.host.supports(scope, flags)) throw new Error('This APM CLI cannot add MCP servers with these options. Upgrade APM.');
    const command = `apm ${redact(redactArgs(args).join(' '))}`;
    const local = kind.server === 'stdio' ? ' The server command runs on this computer whenever an agent starts it.' : '';
    const answer = await vscode.window.showWarningMessage(
      `Add MCP server "${server}" to ${where}? Host: ${this.host.hostLabel()}. APM updates the manifest and your agent configuration files.${local} Only add servers you trust.\n${command}`, 'Add');
    if (answer !== 'Add') return;
    this.assertOpen(scope);
    const title = `MCP server installation: ${server} — ${scope.label}`;
    const result = await this.executeAndReport(scope, `Adding MCP server ${server}`, args, title);
    if (result.exitCode !== 0) throw new Error(`APM could not add MCP server "${server}". Review the result document.`);
    void vscode.window.showInformationMessage(`Added MCP server "${server}" to ${where}.`);
  }

  private async install(scope: Scope) {
    const where = this.where(scope);
    await this.manifest(scope);
    const install = `apm install${scope.kind === 'global' ? ' --global' : ''}`;
    const answer = await vscode.window.showWarningMessage(
      `Install the dependencies declared in ${where}? Host: ${this.host.hostLabel()}. ${install} updates your agent configurations to match the declared MCP servers and may also install other declared dependencies.`, 'Install');
    if (answer !== 'Install') return;
    this.assertOpen(scope);
    const result = await this.executeAndReport(scope, 'Installing declared dependencies', ['install', ...(scope.kind === 'global' ? ['--global'] : [])], `MCP server installation: ${scope.label}`);
    if (result.exitCode !== 0) throw new Error(`${install} failed. Review the result document.`);
    void vscode.window.showInformationMessage(`Installed the dependencies declared in ${where}.`);
  }

  private async remove(scope: Scope, name: string) {
    const where = this.where(scope);
    if (!declaredMcpServers(await this.manifest(scope)).some(server => server.name === name)) {
      throw new Error(`${where} no longer declares MCP server "${name}". Refresh and retry.`);
    }
    const install = `apm install${scope.kind === 'global' ? ' --global' : ''}`;
    const answer = await vscode.window.showWarningMessage(
      `Remove MCP server "${name}" from ${where}? Host: ${this.host.hostLabel()}. The extension then runs ${install} so APM removes it from your agent configurations; this may also install other declared dependencies.`, 'Remove');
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
    let result: ExecutionResult;
    try {
      result = await this.executeAndReport(scope, `Removing MCP server ${name}`, ['install', ...(scope.kind === 'global' ? ['--global'] : [])], title);
    } catch (error) {
      const recovery = `${install} failed after apm.yml was updated. Agent configurations may still list "${name}". Review ${capturedResult(error) ? 'the result document' : 'APM Output'}, fix the problem, and choose Install declared servers on the MCP servers page.`;
      throw new Error(`Removed "${name}" from apm.yml, but ${recovery}`, { cause: error });
    }
    if (result.exitCode !== 0) {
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

  private async executeAndReport(scope: Scope, title: string, args: string[], reportTitle: string): Promise<ExecutionResult> {
    try {
      const result = await this.host.execute(scope, title, args);
      await this.host.showResult(reportTitle, output(result));
      return result;
    } catch (error) {
      const result = capturedResult(error);
      if (result) await this.host.showResult(reportTitle, output(result));
      throw error;
    }
  }
}
