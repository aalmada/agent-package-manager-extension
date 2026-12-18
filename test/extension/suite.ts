import * as assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';

const run$ = promisify(execFile);

async function until(description: string, check: () => boolean | Promise<boolean>, timeoutMs = 180_000, details?: () => string | Promise<string>) {
  console.log(`[suite] waiting until ${description}`);
  const deadline = Date.now() + timeoutMs;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting until ${description}${details ? `: ${await details()}` : ''}`);
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}
const apm = () => vscode.workspace.getConfiguration('apm');
const json = async (name: string): Promise<Record<string, unknown>> => {
  // Close these tiny fixture files within one turn so polling cannot hold a Windows rename open.
  try { return JSON.parse(readFileSync(join(homedir(), '.apm', name), 'utf8')) as Record<string, unknown>; }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return {};
    throw error;
  }
};
const registered = async () => ((await json('marketplaces.json')).marketplaces as { name: string }[] | undefined ?? []).map(m => m.name);

export async function run(): Promise<void> {
  console.log('[suite] starting isolated extension tests');
  try { await steps(); } catch (error) { console.error('[suite] FAILED', error); throw error; }
}

async function steps() {
  const home = process.env.APM_TEST_HOME;
  assert.ok(home, 'Test runner supplies an isolated APM home');
  assert.equal(homedir(), home, 'Extension host must not see the real home directory');
  const extension = vscode.extensions.getExtension('antao-almada.apm-package-manager');
  assert.ok(extension, 'Extension is installed in test host');
  const nativeFolder = vscode.workspace.workspaceFolders?.[0];
  assert.ok(nativeFolder);
  const manifestUri = vscode.Uri.joinPath(nativeFolder.uri, 'apm.yml');
  const nativeManifest = await readFile(manifestUri.fsPath, 'utf8');
  assert.match(nativeManifest, /check: echo explicit-only/);
  await extension.activate();
  console.log('[suite] extension activated');
  assert.equal(apm().get('allowRemoteImages'), false);
  await apm().update('allowRemoteImages', true, vscode.ConfigurationTarget.Global);
  assert.equal(apm().get('allowRemoteImages'), true);
  await apm().update('allowRemoteImages', undefined, vscode.ConfigurationTarget.Global);
  assert.equal(apm().get('allowRemoteImages'), false);
  const commands = await vscode.commands.getCommands(true);
  for (const command of ['apm.initialize', 'apm.previewCompile', 'apm.compile', 'apm.validate', 'apm.auditWorkspace', 'apm.auditOptions', 'apm.auditFile', 'apm.auditStrip', 'apm.duplicateSkills', 'apm.targets', 'apm.doctor', 'apm.runScript', 'apm.mcp.discover', 'apm.mcp.install', 'apm.mcpServers', 'apm.lifecycle', 'apm.reports.dependencies']) assert.ok(commands.includes(command), command);
  assert.ok(!commands.includes('apm.closeAllTabs'));
  await vscode.commands.executeCommand('apm.getStarted');
  for (const command of ['apm.tools', 'apm.previewInstall', 'apm.chooseScope', 'apm.policy']) assert.ok(!commands.includes(command), command);
  assert.equal(apm().get('tasks.includeScripts'), false);
  await vscode.commands.executeCommand('apm.refresh');
  assert.ok(commands.includes('apm.browser.focus'));
  await vscode.commands.executeCommand('apm.browser.focus');
  for (const section of ['catalog', 'installed', 'updates']) {
    assert.ok(commands.includes(`apm.views.${section}`), `Views menu command registered for ${section}`);
    assert.ok(commands.includes(`apm.views.${section}.checked`));
    await vscode.commands.executeCommand(`apm.views.${section}`);
    await vscode.commands.executeCommand(`apm.views.${section}.checked`);
  }
  await vscode.commands.executeCommand('apm.filter.dependencies');
  await vscode.commands.executeCommand('apm.filter.dependencies');
  await vscode.commands.executeCommand('apm.browser.focus');
  assert.ok(commands.includes('apm.openPackageBrowser'));
  await vscode.commands.executeCommand('apm.openPackageBrowser');
  const packageBrowserOpen = () => vscode.window.tabGroups.all.flatMap(group => group.tabs)
    .some(tab => tab.input instanceof vscode.TabInputCustom && tab.input.viewType === 'apm.packageBrowser');
  await until('the package browser opens as a custom editor', packageBrowserOpen, 10_000);
  await vscode.commands.executeCommand('apm.openPackageBrowser');
  assert.equal(vscode.window.tabGroups.all.flatMap(group => group.tabs)
    .filter(tab => tab.input instanceof vscode.TabInputCustom && tab.input.viewType === 'apm.packageBrowser').length, 1, 'An open package browser is reused');
  await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  await until('the package browser closes', () => !packageBrowserOpen(), 10_000);
  await mkdir(join(nativeFolder.uri.fsPath, '.apm', 'instructions'), { recursive: true });
  const instructionPath = join(nativeFolder.uri.fsPath, '.apm', 'instructions', 'test.instructions.md');
  await writeFile(instructionPath, '---\ndescription: Test instruction\napplyTo: "**"\n---\nReview the code.\n');
  await run$(process.env.APM_TEST_EXECUTABLE!, ['compile', '--validate'], { cwd: nativeFolder.uri.fsPath });
  let nativeTasks: vscode.Task[] = [];
  let discoveredTasks: vscode.Task[] = [];
  await until('APM tasks are discovered after the task system initializes', async () => {
    discoveredTasks = await vscode.tasks.fetchTasks({ type: 'apm' });
    nativeTasks = discoveredTasks.filter(task => task.scope === nativeFolder || typeof task.scope !== 'number' && task.scope?.uri.toString() === nativeFolder.uri.toString());
    return nativeTasks.length === 4;
  }, undefined, async () => JSON.stringify({
    trusted: vscode.workspace.isTrusted, autoDetect: vscode.workspace.getConfiguration('task').get('autoDetect'),
    manifest: await readFile(manifestUri.fsPath, 'utf8'),
    folder: nativeFolder.uri.toString(),
    tasks: discoveredTasks.map(task => ({ definition: task.definition, scope: typeof task.scope === 'number' ? task.scope : task.scope?.uri.toString() }))
  }));
  assert.deepEqual(nativeTasks.map(task => task.definition.workflow).sort(), ['audit', 'compile', 'validate', 'watch']);
  const validationTask = nativeTasks.find(task => task.definition.workflow === 'validate');
  assert.ok(validationTask);
  let taskFinished = false;
  let taskExitCode: number | undefined;
  const taskEnd = vscode.tasks.onDidEndTask(event => { if (event.execution.task.definition.workflow === 'validate') taskFinished = true; });
  const taskProcessEnd = vscode.tasks.onDidEndTaskProcess(event => { if (event.execution.task.definition.workflow === 'validate') taskExitCode = event.exitCode; });
  try {
    let startupError = '';
    await until('the native validation task starts', async () => {
      try {
        await vscode.tasks.executeTask(validationTask);
        return true;
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'Task not found' || taskFinished) throw error;
        startupError = error.message;
        console.warn(`[suite] task system is not ready: ${startupError}; retrying the validation task`);
        return false;
      }
    }, undefined, () => startupError);
    await until('the native validation task completes', () => taskFinished);
    assert.equal(taskExitCode, 0, 'Native validation task succeeds, not merely terminates');
    assert.equal(await readFile(manifestUri.fsPath, 'utf8'), nativeManifest);
  } finally { taskEnd.dispose(); taskProcessEnd.dispose(); }
  await vscode.commands.executeCommand('apm.validate', manifestUri);
  assert.ok(!vscode.window.tabGroups.all.flatMap(group => group.tabs).some(tab => tab.label === 'APM Tools'));
  await vscode.commands.executeCommand('apm.previewCompile', manifestUri);
  const previewTab = vscode.window.tabGroups.activeTabGroup.activeTab;
  assert.ok(previewTab?.input instanceof vscode.TabInputCustom && previewTab.input.viewType === 'apm.result',
    'Compilation preview uses the read-only APM result editor');
  await vscode.commands.executeCommand('apm.copyResult');
  assert.match(await vscode.env.clipboard.readText(), /# Compilation preview/);
  await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  await vscode.commands.executeCommand('apm.auditWorkspace', manifestUri);
  const auditTab = vscode.window.tabGroups.activeTabGroup.activeTab;
  assert.ok(auditTab?.input instanceof vscode.TabInputCustom && auditTab.input.viewType === 'apm.result',
    'Workspace audit opens the read-only APM result editor');
  await vscode.commands.executeCommand('apm.copyResult');
  const auditResult = await vscode.env.clipboard.readText();
  assert.match(auditResult, /Result:[\s\S]*Scan coverage:[\s\S]*Findings returned:/);
  assert.doesNotMatch(auditResult.split('## Redacted original output')[0], /"passed"\s*:/);
  assert.match(auditResult.split('## Redacted original output')[1], /"passed": true/);
  await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  const manifestDocument = await vscode.workspace.openTextDocument(manifestUri);
  const manifestEditor = await vscode.window.showTextDocument(manifestDocument);
  const hover = await vscode.commands.executeCommand<vscode.Hover[]>('vscode.executeHoverProvider', manifestUri, new vscode.Position(0, 1));
  assert.ok(hover?.length, 'Manifest editor provides local APM field help');
  assert.equal(manifestEditor.document.isDirty, false);
  await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  await unlink(manifestUri.fsPath);
  await unlink(instructionPath);
  for (const command of ['apm.refresh', 'apm.marketplaces', 'apm.settings', 'apm.install', 'apm.installDev', 'apm.setup', 'apm.actions', 'apm.dependencies.refresh', 'apm.dependencies.why', 'apm.dependencies.find', 'apm.policy.review', 'apm.policy.explain', 'apm.policy.manage', 'apm.marketplace.health', 'apm.filter.installed', 'apm.filter.updates', 'apm.filter.scope.all', 'apm.filter.scope.workspace', 'apm.filter.scope.global', 'apm.filter.marketplace.all', 'apm.filter.marketplace.choose', 'apm.filter.sort.name', 'apm.getStarted']) assert.ok(commands.includes(command), command);
  assert.ok(!commands.includes('apm.filter.sort.version'));
  assert.ok(!commands.includes('apm.filter.sort.version-desc'));

  // Marketplaces are managed in the package browser, not in settings.
  await vscode.commands.executeCommand('apm.marketplaces');
  await until('Manage Marketplaces opens the package browser', packageBrowserOpen, 10_000);
  await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  await until('the package browser closes again', () => !packageBrowserOpen(), 10_000);
  await vscode.commands.executeCommand('apm.settings');
  await until('the extension Settings editor opens', () => vscode.window.tabGroups.activeTabGroup.activeTab?.label === 'Settings', 10_000);
  await vscode.commands.executeCommand('workbench.action.closeActiveEditor');

  // The retired apm.marketplaces setting is detectable but never changes the APM registry.
  await until('CLI config is imported', () => apm().get('config.autoIntegrate') === false);
  await until('an explicit setting wins on first synchronization', async () => (await json('config.json')).prefer_ssh === true);
  assert.equal(apm().inspect('marketplaces')?.defaultValue, undefined);
  assert.deepEqual(apm().inspect('marketplaces')?.globalValue, ['org/retired-setting']);
  assert.deepEqual(await registered(), ['seeded']);
  const executable = apm().get<string>('executablePath', 'apm');

  // CLI configuration both ways, including rejection.
  await apm().update('config.preferSsh', true, vscode.ConfigurationTarget.Global);
  await apm().update('config.target', ['vscode', 'claude'], vscode.ConfigurationTarget.Global);
  await until('settings are written to APM config', async () => {
    const config = await json('config.json');
    return config.prefer_ssh === true && JSON.stringify(config.install_target) === JSON.stringify(['copilot', 'claude']);
  });
  await apm().update('config.tempDir', join(home, 'missing'), vscode.ConfigurationTarget.Global);
  await until('a value APM rejects is reverted', () => apm().get('config.tempDir') === '');
  await run$(executable, ['config', 'set', 'auto-integrate', 'true'], { env: process.env });
  await until('an external config change appears in settings', () => apm().get('config.autoIntegrate') === true);

  assert.ok(!vscode.window.tabGroups.all.flatMap(group => group.tabs).some(tab => tab.label === 'APM Tools'));
  console.log('APM extension integration tests passed.');
}
