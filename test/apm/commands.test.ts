import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { descriptors, buildCommandArguments, requiresTerminal } from '../../src/apm/commands';

test('every contributed command has a runtime registration', () => {
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
  const source = readFileSync('src/extension.ts', 'utf8');
  const workflows = readFileSync('src/apm/workflows.ts', 'utf8');
  assert.ok(manifest.activationEvents.includes('onUri'), 'Package install links must activate the extension');
  assert.match(source, /window\.registerUriHandler\(/, 'Package install links must have a runtime URI handler');
  const runtime = new Set([...source.matchAll(/['"`](apm\.[\w.-]+)['"`]/g)].map(match => match[1]));
  for (const match of workflows.matchAll(/^\s{2}(\w+): \{ id:/gm)) runtime.add(`apm.${match[1]}`);
  for (const section of ['catalog', 'installed', 'updates']) runtime.add(`apm.views.${section}`);
  for (const order of ['name', 'name-desc', 'marketplace']) runtime.add(`apm.filter.sort.${order}`);
  const contributed: { command: string }[] = manifest.contributes.commands;
  for (const command of contributed) {
    const base = command.command.endsWith('.checked') ? command.command.slice(0, -8) : command.command;
    assert.ok(runtime.has(base), `${command.command} is contributed but is not registered at runtime`);
  }
});

test('visible commands and More APM Actions stay documented', () => {
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
  const documentation = readFileSync('docs/commands.md', 'utf8');
  const palette = new Map<string, string>((manifest.contributes.menus.commandPalette as { command: string; when: string }[])
    .map(entry => [entry.command, entry.when]));
  for (const command of manifest.contributes.commands as { command: string; title: string; category?: string }[]) {
    if (palette.get(command.command) === 'false' || command.command.endsWith('.checked')) continue;
    const title = command.category ? `${command.category}: ${command.title}` : command.title;
    assert.ok(documentation.includes(`**${title}**`), `${title} is visible in the Command Palette but undocumented`);
  }
  assert.match(readFileSync('src/extension.ts', 'utf8'),
    /label: 'Manage Marketplaces'.*run: \(\) => this\.openPackageBrowser\('marketplaces'\)/s);
  assert.match(documentation, /\*\*Manage Marketplaces\*\* and \*\*Check Marketplace Health\*\*/);
});

test('utility commands stay contextual instead of cluttering the Command Palette', () => {
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
  const menus = manifest.contributes.menus;
  for (const command of ['apm.settings', 'apm.output', 'apm.refresh', 'apm.targets']) {
    assert.ok(manifest.contributes.commands.some((entry: { command: string }) => entry.command === command), command);
    assert.equal(menus.commandPalette.find((entry: { command: string }) => entry.command === command)?.when, 'false', command);
  }
  for (const command of ['apm.dependencies.refresh', 'apm.dependencies.why']) {
    assert.ok(manifest.contributes.commands.some((entry: { command: string }) => entry.command === command), command);
    assert.equal(menus.commandPalette.find((entry: { command: string }) => entry.command === command)?.when, 'isWorkspaceTrusted', command);
  }
  assert.equal(menus.commandPalette.find((entry: { command: string }) => entry.command === 'apm.actions')?.when, 'isWorkspaceTrusted');
  const moreActions = manifest.contributes.commands.find((entry: { command: string }) => entry.command === 'apm.actions');
  assert.equal(moreActions?.title, 'More APM Action...');
  assert.equal(moreActions?.category, 'APM');
  assert.equal(menus.commandPalette.find((entry: { command: string }) => entry.command === 'apm.doctor')?.when, 'isWorkspaceTrusted');
  assert.equal(menus.commandPalette.find((entry: { command: string }) => entry.command === 'apm.dependencies.find')?.when, 'isWorkspaceTrusted && workspaceFolderCount != 0');
  for (const command of ['apm.policy.review', 'apm.policy.explain', 'apm.policy.manage', 'apm.marketplace.health', 'apm.mcp.discover', 'apm.mcp.install', 'apm.lifecycle', 'apm.reports.dependencies']) {
    assert.ok(manifest.contributes.commands.some((entry: { command: string }) => entry.command === command), command);
    assert.ok(menus.commandPalette.some((entry: { command: string; when: string }) => entry.command === command && entry.when.includes('isWorkspaceTrusted')), command);
  }
  for (const command of ['apm.mcp.discover', 'apm.mcp.install', 'apm.reports.dependencies', 'apm.restore', 'apm.restoreFrozen']) {
    assert.ok(manifest.contributes.commands.some((entry: { command: string }) => entry.command === command), command);
    assert.equal(menus.commandPalette.find((entry: { command: string }) => entry.command === command)?.when, 'isWorkspaceTrusted');
  }
  assert.equal(menus.commandPalette.find((entry: { command: string }) => entry.command === 'apm.lifecycle')?.when, 'isWorkspaceTrusted && workspaceFolderCount != 0');
  assert.equal(menus.commandPalette.find((entry: { command: string }) => entry.command === 'apm.policy.review')?.when, 'isWorkspaceTrusted');
  assert.equal(menus.commandPalette.find((entry: { command: string }) => entry.command === 'apm.marketplace.health')?.when, 'isWorkspaceTrusted');
  for (const command of ['apm.settings', 'apm.refresh', 'apm.openPackageBrowser']) {
    assert.ok(menus['view/title'].some((entry: { command: string; when: string }) => entry.command === command && entry.when === 'view == apm.browser'), command);
  }
  assert.ok(menus['view/title'].some((entry: { command: string; when: string }) =>
    entry.command === 'apm.actions' && entry.when === 'view == apm.browser && isWorkspaceTrusted'));
  assert.ok(!menus['view/title'].some((entry: { command: string }) => entry.command === 'apm.dependencies.refresh'));
  assert.ok(!menus['view/item/context']?.some((entry: { command: string }) => entry.command === 'apm.dependencies.why'));
  assert.ok(menus['editor/context'].some((entry: { command: string }) => entry.command === 'apm.dependencies.find'));
  assert.ok(menus['explorer/context'].some((entry: { command: string }) => entry.command === 'apm.dependencies.find'));
});

test('package details editor actions stay contextual', () => {
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
  const commands = new Map((manifest.contributes.commands as { command: string; icon?: string }[]).map(command => [command.command, command]));
  const expected = [
    ['apm.refreshPackageDetails', '$(refresh)'],
    ['apm.copyPackageReference', '$(copy)'],
    ['apm.copyPackageInstallLink', '$(link-external)']
  ];
  for (const [command, icon] of expected) {
    assert.equal(commands.get(command)?.icon, icon);
    assert.equal(manifest.contributes.menus.commandPalette.find((entry: { command: string }) => entry.command === command)?.when, 'false');
    assert.ok(manifest.contributes.menus['editor/title'].some((entry: { command: string; when: string }) =>
      entry.command === command
      && entry.when.includes("activeWebviewPanelId == 'apm.details'")
      && entry.when.includes("activeCustomEditorId == 'apm.packageBrowser'")
      && entry.when.includes('apm.packageDetails')));
  }
});

test('result editor actions stay on APM result pages and hide unsafe replay', () => {
  const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
  const menu = manifest.contributes.menus;
  for (const command of ['apm.showResultOutput', 'apm.copyResult', 'apm.copyResultCommand', 'apm.rerunResult']) {
    assert.ok(manifest.contributes.commands.some((entry: { command: string }) => entry.command === command), command);
    assert.equal(menu.commandPalette.find((entry: { command: string }) => entry.command === command)?.when, 'false', command);
  }
  for (const command of ['apm.refreshPackageDetails', 'apm.copyPackageReference', 'apm.copyPackageInstallLink', 'apm.showResultOutput',
    'apm.copyResult', 'apm.copyResultCommand', 'apm.rerunResult']) {
    assert.ok(!manifest.contributes.commands.find((entry: { command: string }) => entry.command === command)?.title.startsWith('APM:'), command);
  }
  for (const command of ['apm.showResultOutput', 'apm.copyResult']) {
    assert.ok(menu['editor/title'].some((entry: { command: string; when: string }) =>
      entry.command === command
      && entry.when.includes('resourceScheme == apm-result')
      && entry.when.includes("activeCustomEditorId == 'apm.result'")
      && entry.when.includes('apm.resultActive')));
  }
  assert.ok(menu['editor/title'].some((entry: { command: string; when: string }) =>
    entry.command === 'apm.copyResultCommand' && entry.when.includes('apm.resultHasCommand')));
  assert.ok(menu['editor/title'].some((entry: { command: string; when: string }) =>
    entry.command === 'apm.rerunResult' && entry.when.includes('apm.resultCanReplay')));
  assert.ok(manifest.contributes.customEditors.some((entry: { viewType: string }) => entry.viewType === 'apm.result'));
  assert.ok(!menu['editor/title'].some((entry: { command: string }) => entry.command === 'markdown.showSource'));
});

test('baseline contains every command family and nested marketplace workflow', () => {
  const expected = ['approve', 'audit', 'auth', 'cache', 'compile', 'config', 'deny', 'deps', 'doctor', 'experimental', 'export-patch', 'find', 'init', 'install', 'lifecycle', 'list', 'lock', 'marketplace', 'mcp', 'outdated', 'pack', 'plugin', 'policy', 'preview', 'prune', 'publish', 'run', 'runtime', 'search', 'self-update', 'targets', 'uninstall', 'unpack', 'update', 'view'];
  assert.deepEqual([...new Set(descriptors.map(d => d.command[0]))].sort(), expected.sort());
  for (const id of ['marketplace add', 'marketplace list', 'marketplace browse', 'marketplace update', 'marketplace remove', 'marketplace validate', 'marketplace init', 'marketplace migrate', 'marketplace check', 'marketplace audit', 'marketplace outdated', 'marketplace package add', 'marketplace package set', 'marketplace package remove']) assert.ok(descriptors.some(d => d.id === id), id);
  assert.equal(new Set(descriptors.map(d => d.id)).size, descriptors.length);
  assert.equal(descriptors.length, 76);
  assert.ok(descriptors.find(d => d.id === 'install')?.options.some(option => option.name === '--accept-ref-change'));
});
test('terminal routing follows the contract and keeps confirmed runtime removal in the visual result', () => {
  const command = (id: string) => {
    const descriptor = descriptors.find(d => d.id === id);
    assert.ok(descriptor, id);
    return descriptor;
  };
  for (const id of ['auth', 'run', 'runtime setup']) {
    assert.equal(command(id).interactive, true, id);
    assert.equal(requiresTerminal(command(id), {}), true, id);
  }
  for (const id of ['runtime list', 'runtime status']) {
    assert.equal(command(id).interactive, false, id);
    assert.equal(requiresTerminal(command(id), {}), false, id);
  }
  assert.equal(command('runtime remove').interactive, true);
  assert.equal(requiresTerminal(command('runtime remove'), {}), true);
  assert.equal(requiresTerminal(command('runtime remove'), { '--yes': false }), true);
  assert.equal(requiresTerminal(command('runtime remove'), { '--yes': true }), false);
  assert.equal(requiresTerminal({ ...command('runtime list'), id: 'future interactive', interactive: true }, {}), true);
});
test('marketplace command arguments retain whitespace and shell metacharacters without interpolation', () => {
  const descriptor = descriptors.find(d => d.id === 'marketplace add')!;
  assert.deepEqual(buildCommandArguments(descriptor, { source: '/tmp/my marketplace;echo ignored' }, { '--name': 'my-market', '--ref': 'v1.0.0' }), ['marketplace', 'add', '--name', 'my-market', '--ref', 'v1.0.0', '/tmp/my marketplace;echo ignored']);
  assert.throws(() => buildCommandArguments(descriptor, { source: '--malicious' }, {}), /Invalid/);
  assert.throws(() => buildCommandArguments(descriptor, {}, {}), /required/);
  assert.throws(() => buildCommandArguments(descriptor, { source: 'owner/repo' }, { '--unknown': true }), /Unknown/);
});
test('MCP installation uses the canonical install contract for registry names and global scope', () => {
  const descriptor = descriptors.find(d => d.id === 'install')!;
  assert.deepEqual(buildCommandArguments(descriptor, {}, { '--mcp': 'io.github.example/server' }),
    ['install', '--mcp', 'io.github.example/server']);
  assert.deepEqual(buildCommandArguments(descriptor, {}, { '--mcp': 'io.github.example/server', '--global': true }),
    ['install', '--global', '--mcp', 'io.github.example/server']);
  const alias = descriptors.find(d => d.id === 'mcp install')!;
  assert.deepEqual(buildCommandArguments(alias, { name: 'fetch' }, { '--transport': 'http', '--url': 'https://example.test/mcp' }),
    ['mcp', 'install', '--transport', 'http', '--url', 'https://example.test/mcp', 'fetch']);
});
test('watch mode and initialization select terminal tasks only when needed', () => {
  const command = (id: string) => descriptors.find(d => d.id === id)!;
  assert.equal(requiresTerminal(command('compile'), { '--watch': true }), true);
  assert.equal(requiresTerminal(command('compile'), { '--watch': false }), false);
  assert.equal(requiresTerminal(command('compile'), {}), false);
  for (const id of ['init', 'plugin init']) {
    assert.equal(command(id).interactive, true);
    assert.equal(requiresTerminal(command(id), {}), true);
    assert.equal(requiresTerminal(command(id), { '--yes': false }), true);
    assert.equal(requiresTerminal(command(id), { '--yes': true }), false);
  }
  for (const flag of ['--discover', '--apply']) assert.equal(requiresTerminal(command('init'), { [flag]: true }), false);
});
test('computed format choices are complete, case-insensitive, and validated', () => {
  const expected: Record<string, string[]> = {
    'lock export': ['cyclonedx', 'spdx'],
    pack: ['plugin', 'agent-plugin', 'claude', 'claude-plugin', 'apm'],
    'plugin init': ['plugin', 'agent-plugin', 'claude', 'claude-plugin']
  };
  for (const [id, choices] of Object.entries(expected)) {
    const descriptor = descriptors.find(d => d.id === id)!;
    const option = descriptor.options.find(o => o.name === '--format')!;
    assert.equal(option.type, 'choice', id);
    assert.deepEqual(option.choices, choices, id);
    assert.equal(option.caseSensitive, false, id);
    for (const choice of choices) assert.ok(buildCommandArguments(descriptor, {}, { '--format': choice.toUpperCase() }).includes(choice.toUpperCase()));
    assert.throws(() => buildCommandArguments(descriptor, {}, { '--format': 'json' }), /Unsupported --format/);
  }
  const init = descriptors.find(d => d.id === 'init')!;
  assert.throws(() => buildCommandArguments(init, {}, { '--format': 'JSON' }), /Unsupported --format/);
});
test('command annotations identify gated publishing and both deprecated workflows', () => {
  const publish = descriptors.find(d => d.id === 'publish')!;
  assert.equal(publish.experimental, true);
  assert.equal(publish.experimentalFeature, 'registries');
  for (const id of ['deps update', 'unpack']) assert.equal(descriptors.find(d => d.id === id)!.deprecated, true);
});
test('group flags are placed before nested subcommands', () => {
  const descriptor = descriptors.find(d => d.id === 'lock export')!;
  const args = buildCommandArguments(descriptor, {}, { '--target': 'copilot', '--global': true, '--format': 'spdx' });
  assert.ok(args.indexOf('--target') < args.indexOf('export'));
  assert.ok(args.indexOf('--global') > args.indexOf('export'));
  assert.ok(args.indexOf('--format') > args.indexOf('export'));
});
test('repeatable values, optional-value flags and global root options preserve semantics', () => {
  assert.deepEqual(buildCommandArguments(descriptors.find(d => d.id === 'install')!, {}, {}), ['install']);
  const run = descriptors.find(d => d.id === 'run')!;
  assert.deepEqual(buildCommandArguments(run, { script_name: 'review' }, { '--param': 'name=first value\nother=second' }), ['run', '--param', 'name=first value', '--param', 'other=second', 'review']);
  const view = descriptors.find(d => d.id === 'view')!;
  assert.deepEqual(buildCommandArguments(view, { package: 'org/repo', field: 'versions' }, { '--registry': true }), ['view', '--registry', 'org/repo', 'versions']);
  const cache = descriptors.find(d => d.id === 'cache info')!;
  assert.equal(buildCommandArguments(cache, {}, { '--verbose': true })[0], '--verbose');
});
test('every command validates required positionals and has typed uniquely named options', () => {
  for (const descriptor of descriptors) {
    assert.equal(new Set(descriptor.options.map(o => o.name)).size, descriptor.options.length, descriptor.id);
    for (const option of descriptor.options) assert.ok(option.name.startsWith('-'), `${descriptor.id} ${option.name}`);
    for (const argument of descriptor.positionals.filter(a => a.required)) {
      assert.throws(() => buildCommandArguments(descriptor, {}, {}), /required/, `${descriptor.id} ${argument.name}`);
    }
  }
});
