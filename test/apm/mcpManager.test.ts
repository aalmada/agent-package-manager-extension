import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import { buildSync } from 'esbuild';
import type { McpManager } from '../../src/mcpManager';
import type { Scope } from '../../src/apm/types';

const source = buildSync({
  entryPoints: ['src/mcpManager.ts'], bundle: true, write: false, platform: 'node', format: 'cjs', external: ['vscode']
}).outputFiles[0].text;
const nodeRequire = createRequire(resolve('test/apm/mcpManager.test.ts'));
/** Values created inside the VM context have foreign prototypes. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));

interface Input { title: string; validateInput?: (value: string) => string | undefined }

function harness(project: Scope | undefined, global: Scope, options: { picks?: string[]; inputs?: string[]; confirm?: boolean; exitCode?: number; rejectWithResult?: boolean; supported?: boolean } = {}) {
  const picks = [...options.picks ?? []], inputs = [...options.inputs ?? []];
  const choices: string[][] = [], warnings: string[] = [], commands: { scope: Scope; args: string[] }[] = [];
  const results: { exitCode: number; stdout: string }[] = [], restored: Scope[] = [];
  const probes: string[][] = [], reports: unknown[][] = [];
  let changed = 0;
  const vscode = {
    Uri: { file: (fsPath: string) => ({ scheme: 'file', fsPath }) },
    Range: class {},
    WorkspaceEdit: class {
      changes: { uri: { fsPath: string }; text: string }[] = [];
      replace(uri: { fsPath: string }, _range: object, text: string) { this.changes.push({ uri, text }); }
    },
    commands: { executeCommand: async () => undefined },
    workspace: {
      isTrusted: true,
      get workspaceFolders() { return project ? [{ uri: { scheme: 'file', fsPath: project.path } }] : []; },
      openTextDocument: async (uri: { fsPath: string }) => {
        const text = await readFile(uri.fsPath, 'utf8');
        return { uri, isDirty: false, getText: () => text, positionAt: (offset: number) => offset, save: async () => true };
      },
      applyEdit: async (edit: { changes: { uri: { fsPath: string }; text: string }[] }) => {
        for (const change of edit.changes) await writeFile(change.uri.fsPath, change.text);
        return true;
      }
    },
    window: {
      showQuickPick: async (items: { label: string }[]) => {
        choices.push(items.map(item => item.label));
        const label = picks.shift();
        return items.find(item => item.label === label);
      },
      showInputBox: async (input: Input) => {
        const value = inputs.shift();
        const error = value === undefined ? undefined : input.validateInput?.(value);
        if (error) throw new Error(error);
        return value;
      },
      showWarningMessage: async (message: string, action: string) => { warnings.push(message); return options.confirm === false ? undefined : action; },
      showInformationMessage: async () => undefined,
      showTextDocument: async () => undefined
    }
  };
  const host = {
    project: () => project, workspaces: () => project ? [project] : [], global: () => global, hostLabel: () => 'Local',
    supports: async (_scope: Scope, flags: string[]) => { probes.push(flags); return options.supported !== false; },
    restore: async (scope: Scope) => { restored.push(scope); },
    execute: async (scope: Scope, _title: string, args: string[], beforeExecute?: () => Promise<void>) => {
      await beforeExecute?.();
      commands.push({ scope, args });
      if (options.rejectWithResult) {
        const error = Object.assign(new Error('APM operation was cancelled.'), {
          name: 'ApmError',
          result: { stdout: 'Partial APM output', stderr: 'Operation cancelled', exitCode: 1 }
        });
        throw error;
      }
      const exitCode = options.exitCode ?? 0;
      return {
        stdout: 'APM output', stderr: '', exitCode,
        command: `apm ${args.join(' ')}`, scope: scope.label,
        status: exitCode === 0 ? 'success' as const : 'failed' as const
      };
    },
    showResult: async (_title: string, result: { exitCode: number; stdout: string }) => { results.push(result); },
    report: async (...args: unknown[]) => { reports.push(args); }, browse: async () => {},
    serialize: async <T>(operation: () => Promise<T>) => operation(),
    changed: () => { changed++; }
  };
  const module: { exports: Record<string, unknown> } = { exports: {} };
  runInNewContext(source, {
    module, exports: module.exports, require: (id: string) => id === 'vscode' ? vscode : nodeRequire(id),
    process, Buffer, console, setTimeout, clearTimeout, AbortController, URL
  });
  const constructor = module.exports.McpManager;
  if (typeof constructor !== 'function') throw new Error('McpManager was not exported.');
  const manager = Reflect.construct(constructor, [host]) as McpManager;
  return { manager, choices, warnings, commands, results, restored, probes, reports, changes: () => changed };
}

async function fixture(manifest = 'name: demo\n') {
  const root = await mkdtemp(join(tmpdir(), 'apm-mcp-manager-'));
  const project: Scope = { kind: 'workspace', label: 'demo', path: join(root, 'demo') };
  const global: Scope = { kind: 'global', label: 'User', path: join(root, '.apm') };
  await Promise.all([mkdir(project.path), mkdir(global.path)]);
  await writeFile(join(project.path, 'apm.yml'), manifest);
  return { root, project, global };
}

test('adding builds the canonical install command for each server kind and destination', async () => {
  const { root, project, global } = await fixture();
  try {
    const registry = harness(project, global, { picks: ['Project: demo', 'From the MCP registry'], inputs: ['io.github.example/server', ''] });
    await registry.manager.run('add');
    assert.deepEqual(plain(registry.choices[0]), ['Project: demo', 'User']);
    assert.deepEqual(plain(registry.commands[0]), { scope: project, args: ['install', '--mcp', 'io.github.example/server'] });
    assert.match(registry.warnings[0], /Add MCP server "io\.github\.example\/server" to demo\/apm\.yml\?/);

    const stdio = harness(project, global, { picks: ['Local command (stdio)'], inputs: ['fetch', 'npx -y "@scope/server fetch" --api-key opaque-synthetic-credential'] });
    await stdio.manager.run('add', 'global');
    assert.deepEqual(plain(stdio.commands[0].args), ['install', '--mcp', 'fetch', '--transport', 'stdio', '--global', '--', 'npx', '-y', '@scope/server fetch', '--api-key', 'opaque-synthetic-credential']);
    assert.match(stdio.warnings[0], /runs on this computer/);
    assert.match(stdio.warnings[0], /--api-key \[redacted\]/);
    assert.doesNotMatch(stdio.warnings[0], /opaque-synthetic-credential/);

    const remote = harness(project, global, { picks: ['Remote server (HTTP)', 'Server-sent events'], inputs: ['api', 'https://example.com/mcp'] });
    await remote.manager.run('add', 'project');
    assert.deepEqual(plain(remote.commands[0].args), ['install', '--mcp', 'api', '--url', 'https://example.com/mcp', '--transport', 'sse']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('adding offers only initialized projects, honors a dismissed confirmation, and reports failures', async () => {
  const { root, project, global } = await fixture();
  try {
    await rm(join(project.path, 'apm.yml'));
    const declined = harness(project, global, { picks: ['User', 'From the MCP registry'], inputs: ['server', ''], confirm: false });
    await declined.manager.run('add');
    assert.deepEqual(plain(declined.choices[0]), ['User']);
    assert.equal(declined.commands.length, 0, 'Dismissing the confirmation does not run APM');

    const failed = harness(project, global, { picks: ['From the MCP registry'], inputs: ['server', ''], exitCode: 1 });
    await assert.rejects(failed.manager.run('add', 'global'), /could not add MCP server "server"/);
    assert.equal(failed.results[0].exitCode, 1);

    const cancelled = harness(project, global, { picks: ['From the MCP registry'], inputs: ['server', ''], rejectWithResult: true });
    await assert.rejects(cancelled.manager.run('add', 'global'), /cancelled/);
    assert.equal(cancelled.results[0].stdout, 'Partial APM output');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('registry server installs can pin a version without bypassing scope or capability checks', async () => {
  const { root, project, global } = await fixture();
  try {
    const pinned = harness(project, global, { picks: ['From the MCP registry'], inputs: ['server', 'v1.2.3-rc.1+build'] });
    await pinned.manager.run('add', 'global');
    assert.deepEqual(plain(pinned.commands[0]), { scope: global, args: ['install', '--mcp', 'server', '--mcp-version', 'v1.2.3-rc.1+build', '--global'] });
    assert.deepEqual(plain(pinned.probes[0]), ['--mcp', '--mcp-version', '--global']);
    assert.match(pinned.warnings[0], /--mcp-version v1\.2\.3-rc\.1\+build/);

    const unsupported = harness(project, global, { picks: ['From the MCP registry'], inputs: ['server', '1.0.0'], supported: false });
    await assert.rejects(unsupported.manager.run('add', 'project'), /Upgrade APM/);
    assert.equal(unsupported.commands.length, 0);
    assert.equal(unsupported.warnings.length, 0);

    for (const version of ['--global', '../other', '1.0  --global', 'a\nb']) {
      const invalid = harness(project, global, { picks: ['From the MCP registry'], inputs: ['server', version] });
      await assert.rejects(invalid.manager.run('add', 'project'), /Enter a registry version/);
      assert.equal(invalid.commands.length, 0);
    }
    const dismissed = harness(project, global, { picks: ['From the MCP registry'], inputs: ['server'] });
    await dismissed.manager.run('add', 'project');
    assert.equal(dismissed.commands.length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('adding a preset registry server asks only for the destination and version', async () => {
  const { root, project, global } = await fixture();
  try {
    const preset = harness(project, global, { picks: ['User'], inputs: ['2.0.0'] });
    await preset.manager.run('add', undefined, 'io.github.example/server', 'https://registry.example.com');
    assert.equal(preset.choices.length, 1, 'Only the destination is chosen');
    assert.deepEqual(plain(preset.commands[0]), { scope: global, args: ['install', '--mcp', 'io.github.example/server', '--mcp-version', '2.0.0', '--registry', 'https://registry.example.com', '--global'] });
    assert.deepEqual(plain(preset.probes[0]), ['--mcp', '--mcp-version', '--registry', '--global']);
    await assert.rejects(harness(project, global).manager.run('add', undefined, 'a b'), /without whitespace/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('registry-detail adds revalidate the destination registry after confirmation and before execution', async () => {
  const { root, project, global } = await fixture();
  try {
    let validated: Scope | undefined;
    let confirmedBeforeValidation = false;
    const changed = harness(project, global, { picks: ['User'], inputs: [''] });
    await assert.rejects(changed.manager.run('add', undefined, 'io.github.example/server', undefined, async scope => {
      validated = scope;
      confirmedBeforeValidation = changed.warnings.length === 1;
      throw new Error('The MCP registry changed after these details loaded.');
    }), /registry changed/);
    assert.deepEqual(plain(validated), plain(global));
    assert.equal(confirmedBeforeValidation, true);
    assert.equal(changed.warnings.length, 1, 'Revalidate after the user confirms the destination and install');
    assert.equal(changed.commands.length, 0, 'Do not install after the reviewed registry changes');

    let current: Scope | undefined;
    const valid = harness(project, global, { picks: ['User'], inputs: [''] });
    await valid.manager.run('add', undefined, 'io.github.example/server', undefined, async scope => { current = scope; });
    assert.deepEqual(plain(current), plain(global));
    assert.equal(valid.commands.length, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('opening an MCP report carries the selected registry override', async () => {
  const { root, project, global } = await fixture();
  try {
    const h = harness(project, global);
    await h.manager.run('report', 'project', 'io.github.example/server', 'https://registry.example');
    assert.deepEqual(plain(h.reports), [[project, 'io.github.example/server', 'https://registry.example']]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('removing edits apm.yml in place, then reinstalls so APM clears agent configurations', async () => {
  const manifest = 'name: demo\ndependencies:\n  mcp:\n    # registry server\n    - io.github.example/server\n    - name: fetch\n      registry: false\n';
  const { root, project, global } = await fixture(manifest);
  try {
    const h = harness(project, global);
    await h.manager.run('remove', 'project', 'io.github.example/server');
    assert.match(h.warnings[0], /Remove MCP server "io\.github\.example\/server" from demo\/apm\.yml\?.*apm install/);
    assert.equal(await readFile(join(project.path, 'apm.yml'), 'utf8'), 'name: demo\ndependencies:\n  mcp:\n    # registry server\n    - name: fetch\n      registry: false\n');
    assert.deepEqual(plain(h.commands[0]), { scope: project, args: ['install'] });
    assert.equal(h.changes(), 1);

    const interrupted = await fixture(manifest);
    try {
      const partial = harness(interrupted.project, interrupted.global, { rejectWithResult: true });
      await assert.rejects(partial.manager.run('remove', 'project', 'io.github.example/server'),
        /agent configurations may still list.*Review the result document/i);
      assert.equal(partial.results[0].stdout, 'Partial APM output');
      assert.doesNotMatch(await readFile(join(interrupted.project.path, 'apm.yml'), 'utf8'), /io\.github\.example\/server/);
    } finally { await rm(interrupted.root, { recursive: true, force: true }); }

    await assert.rejects(h.manager.run('remove', 'project', 'missing'), /no longer declares MCP server "missing"/);
    const declined = harness(project, global, { confirm: false });
    await declined.manager.run('remove', 'project', 'fetch');
    assert.match(await readFile(join(project.path, 'apm.yml'), 'utf8'), /name: fetch/);
    assert.equal(declined.commands.length, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('installing declared servers delegates to dependency restore with the selected scope', async () => {
  const { root, project, global } = await fixture();
  try {
    const h = harness(project, global);
    await h.manager.run('install', 'global');
    await h.manager.run('install', 'project');
    assert.deepEqual(plain(h.restored), [global, project]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
