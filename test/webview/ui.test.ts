import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { buildSync } from 'esbuild';
import { descriptors } from '../../src/apm/commands';
import type { BrowserSection, State, Message } from '../../src/protocol';
import { renderMarkdown } from '../../src/views/markdown';
import type { DependencyTreeNode } from '../../src/apm/dependencyTree';
import { parseOutdated } from '../../src/apm/adapters';
import { applyUpdateRows, getUpdateBadge, reconcileDetailContexts, withCatalogInfo, withInstallations } from '../../src/apm/packageState';

const bundle = buildSync({ entryPoints: ['src/webview/main.ts'], bundle: true, write: false, platform: 'browser', format: 'iife' }).outputFiles[0].text;
function browser(section?: BrowserSection, persisted?: unknown) {
  const dom = new JSDOM('<main id="app"></main>', { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://apm.test' });
  const messages: Message[] = [];
  let saved: unknown = persisted;
  Object.defineProperty(dom.window, 'acquireVsCodeApi', { value: () => ({ getState: () => saved, setState: (value: unknown) => { saved = value; }, postMessage: (message: Message) => messages.push(message) }) });
  dom.window.eval(bundle);
  const state: State = {
    mode: 'browser', browserSearch: section === 'installed' ? '@installed' : section === 'updates' ? '@updates' : undefined,
    trusted: true, projectPresent: true, version: '0.35.0', errors: [], busy: false, scopes: [{ kind: 'workspace', path: '/project', label: 'project' }], scopeKey: 'workspace:/project',
    commands: descriptors, availableCommands: ['install', 'marketplace', 'update', 'view', 'audit', 'deps'],
    marketplaces: [{ name: 'one', source: 'org/one' }, { name: 'two', source: 'org/two' }],
    catalog: [
      { id: 'one::sample', name: 'sample', marketplace: 'one', version: '1.0.0', installed: true, updateStatus: 'outdated' },
      { id: 'two::sample', name: 'sample', marketplace: 'two', version: '2.0.0', installed: false }
    ],
    installed: [{ id: 'one::sample', name: 'sample', marketplace: 'one', version: '0.9.0', installed: true, updateStatus: 'outdated' }]
  };
  const update = () => dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'state', state } }));
  update();
  return { dom, document: dom.window.document, messages, state, update, saved: () => saved };
}
test('sidebar has no duplicate scope control, onboarding or deployment sections', () => {
  const page = browser();
  try {
    page.state.host = 'Remote: ssh-remote';
    page.state.projectPresent = true;
    page.update();
    assert.equal(page.document.querySelector('#scope-selector'), null);
    assert.doesNotMatch(page.document.body.textContent ?? '', /Project: project|Remote: ssh-remote/);
    const search = page.document.querySelector<HTMLInputElement>('#search')!;
    search.focus(); page.update();
    assert.equal(page.document.activeElement?.id, 'search');
    page.state.targets = [{ target: 'copilot', status: 'active', source: '<script>not executable</script>', deployDir: '.github/' }];
    page.update();
    assert.doesNotMatch(page.document.body.textContent ?? '', /Getting started|Deployment targets|Explain targets|Configure targets|\/project/);
    for (const mode of ['details'] as const) {
      page.state.mode = mode; page.state.item = page.state.catalog[1]; page.update();
      assert.equal(page.document.querySelector('.target-summary'), null);
      assert.equal(page.document.querySelector('.scope-summary'), null);
      assert.doesNotMatch(page.document.body.textContent ?? '', /Project: project|Remote: ssh-remote/);
    }
    page.state.mode = 'browser'; page.update();
    const row = page.document.querySelector<HTMLButtonElement>('.package-row')!;
    row.focus(); const id = row.id; page.update();
    assert.equal(page.document.activeElement?.id, id);
    assert.ok(!page.messages.some(message => message.type === 'workflow'));
  } finally { page.dom.window.close(); }
});

test('dual installations have two catalog tags, separate scoped rows and unambiguous navigation', () => {
  const page = browser();
  try {
    const workspace = page.state.scopes[0];
    const global = { kind: 'global' as const, label: 'User', path: '/user/.apm' };
    page.state.scopes.push(global);
    const project = { ...page.state.installed[0], scope: workspace, direct: true };
    const user = { ...project, scope: global, version: '0.8.0' };
    page.state.installed = [user, project];
    page.state.catalog = withInstallations(page.state.catalog, page.state.installed);
    page.update();
    const catalog = page.document.querySelector('#section-body-catalog .package-row')!;
    assert.deepEqual([...catalog.querySelectorAll('.badge')].map(badge => badge.textContent), ['User: Update available', 'Project: Update available']);
    const installedRows = [...page.document.querySelectorAll<HTMLButtonElement>('#section-body-installed .package-row')];
    assert.equal(installedRows.length, 2);
    assert.equal(new Set(installedRows.map(row => row.id)).size, 2);
    assert.deepEqual([...installedRows[0].querySelectorAll('.badge')].map(badge => badge.textContent), ['User: Update available']);
    assert.deepEqual([...installedRows[1].querySelectorAll('.badge')].map(badge => badge.textContent), ['Project: Update available']);
    installedRows[0].click();
    assert.equal(JSON.stringify(page.messages.at(-1)), JSON.stringify({ type: 'details', id: user.id, scopeKey: 'global:/user/.apm' }));
    installedRows[1].click();
    assert.equal(JSON.stringify(page.messages.at(-1)), JSON.stringify({ type: 'details', id: project.id, scopeKey: 'workspace:/project' }));
    assert.equal(page.document.querySelector('#section-count-updates')?.textContent, '2');
    const updateRows = [...page.document.querySelectorAll<HTMLButtonElement>('#section-body-updates .package-row')];
    assert.equal(updateRows.length, 2);
    assert.deepEqual(updateRows.map(row => row.querySelector('.badge')?.textContent),
      ['User: Update available', 'Project: Update available']);
    updateRows[1].click();
    assert.equal(JSON.stringify(page.messages.at(-1)), JSON.stringify({ type: 'details', id: project.id, scopeKey: 'workspace:/project' }));
    page.state.browserSearch = '@scope:project'; page.update();
    assert.equal(page.document.querySelectorAll('#section-body-installed .package-row').length, 1);
    page.state.browserSearch = '@dependencies @scope:project';
    page.state.errors = ['Installed: User: unavailable']; page.update();
    const dependencyRow = page.document.querySelector<HTMLButtonElement>('#section-body-direct .package-row');
    assert.ok(dependencyRow, 'One scope failing must not hide dependencies from the other');
    assert.equal([...dependencyRow.querySelectorAll('.badge')].at(-1)?.textContent, 'Project: Update available');
    dependencyRow.click();
    assert.equal(JSON.stringify(page.messages.at(-1)), JSON.stringify({ type: 'details', id: project.id, scopeKey: 'workspace:/project' }));
    page.state.errors = [];
    page.state.browserSearch = ''; page.state.mode = 'details'; page.state.item = project; page.update();
    const installationTags = [...page.document.querySelectorAll<HTMLButtonElement>('.installation-tags button')];
    assert.deepEqual(installationTags.map(tag => tag.textContent), ['User: Update available', 'Project: Update available']);
    assert.deepEqual(installationTags.map(tag => tag.title), ['User: 0.8.0', 'Project: 0.9.0']);
    assert.deepEqual(installationTags.map(tag => tag.getAttribute('aria-pressed')), ['false', 'true']);
    assert.doesNotMatch(page.document.body.textContent ?? '', /Project: project|Scope: project/);
    installationTags[0].click();
    assert.equal(JSON.stringify(page.messages.at(-1)), JSON.stringify({ type: 'details', id: user.id, scopeKey: 'global:/user/.apm' }));
    installationTags[1].click();
    assert.equal(JSON.stringify(page.messages.at(-1)), JSON.stringify({ type: 'details', id: project.id, scopeKey: 'workspace:/project' }));
    assert.ok([...page.document.querySelectorAll('button')].some(button => button.textContent === 'Install in…'));
    page.state.mode = 'browser'; page.state.projectPresent = false; page.state.installed = [user];
    page.state.catalog = withInstallations(page.state.catalog, [user]); page.update();
    assert.ok(page.document.querySelector('#search'));
    assert.match(page.document.querySelector('#section-body-installed')?.textContent ?? '', /User/);
    assert.deepEqual([...page.document.querySelectorAll('#section-body-catalog .badge')].map(badge => badge.textContent), ['User: Update available']);
  } finally { page.dom.window.close(); }
});
test('scope tags fold installation and update-check status without repeating the scope', () => {
  const page = browser();
  try {
    const workspace = page.state.scopes[0];
    const global = { kind: 'global' as const, label: 'User', path: '/user/.apm' };
    page.state.scopes.push(global);
    const project = { ...page.state.installed[0], scope: workspace, updateStatus: 'current' as const };
    const user = { ...project, scope: global, updateStatus: 'failed' as const };
    page.state.installed = [user, project];
    page.state.catalog = withInstallations(page.state.catalog, page.state.installed);
    page.update();
    const tags = (selector: string) => [...page.document.querySelectorAll(`${selector} .package-row`)]
      .map(row => [...row.querySelectorAll('.badge')].map(badge => badge.textContent));
    assert.deepEqual(tags('#section-body-catalog'), [['User: Could not check for updates', 'Project: Installed'], []]);
    assert.deepEqual(tags('#section-body-installed'), [['User: Could not check for updates'], ['Project']]);
    page.state.browserSearch = '@scope:project'; page.update();
    assert.deepEqual(tags('#section-body-catalog'), [['Project: Installed']]);
    page.state.browserSearch = '';
    page.state.installed = [{ ...user, updateStatus: 'unchecked' }, { ...project, updateStatus: 'outdated', updateStale: true }];
    page.state.catalog = withInstallations(page.state.catalog, page.state.installed);
    page.update();
    assert.deepEqual(tags('#section-body-catalog'), [['User: Installed', 'Project: Update available (cached)'], []]);
    assert.deepEqual(tags('#section-body-installed'), [['User'], ['Project: Update available (cached)']]);
    assert.deepEqual(tags('#section-body-updates'), [['Project: Update available (cached)']]);
  } finally { page.dom.window.close(); }
});
test('catalog and details show both direct and marketplace installations of the same source', () => {
  const page = browser();
  try {
    const global = { kind: 'global' as const, label: 'User', path: '/user/.apm' };
    page.state.scopes.push(global);
    const catalog = { ...page.state.catalog[0], installed: false, sourceIdentity: 'sample-source' };
    const direct = { ...page.state.installed[0], id: 'installed::org/plugins/sample', marketplace: '', source: 'org/plugins',
      sourceIdentity: catalog.sourceIdentity, scope: page.state.scopes[0] };
    const user = { ...page.state.installed[0], scope: global, sourceIdentity: catalog.sourceIdentity };
    page.state.installed = withCatalogInfo([direct, user], [catalog]);
    page.state.catalog = withInstallations([catalog], page.state.installed);
    page.update();
    const origins = (section: string) => [...page.document.querySelectorAll(`#section-body-${section} .marketplace`)].map(node => node.textContent);
    assert.deepEqual(origins('catalog'), [catalog.marketplace]);
    assert.deepEqual(origins('installed'), [catalog.marketplace, catalog.marketplace]);
    assert.deepEqual(origins('updates'), [catalog.marketplace, catalog.marketplace]);
    assert.deepEqual([...page.document.querySelectorAll('#section-body-catalog .badge')].map(tag => tag.textContent),
      ['Project: Update available', 'User: Update available']);
    page.state.browserSearch = '@scope:project'; page.update();
    assert.deepEqual([...page.document.querySelectorAll('#section-body-catalog .badge')].map(tag => tag.textContent), ['Project: Update available']);
    page.state.mode = 'details'; page.state.item = page.state.installed[0]; page.update();
    assert.ok([...page.document.querySelectorAll('p.muted')].some(node => node.textContent === `${catalog.marketplace} • ${direct.version}`));
    const tags = [...page.document.querySelectorAll<HTMLButtonElement>('.installation-tags button')];
    assert.deepEqual(tags.map(tag => tag.textContent), ['Project: Update available', 'User: Update available']);
    tags[1].click();
    assert.equal(JSON.stringify(page.messages.at(-1)), JSON.stringify({ type: 'details', id: user.id, scopeKey: 'global:/user/.apm' }));
    assert.ok(page.document.querySelector('#package-action-update'));
    assert.equal(page.document.querySelector('#package-action-install')?.textContent, 'Install in…');
    assert.doesNotMatch(page.document.body.textContent ?? '', /Not installed in this scope/);
  } finally { page.dom.window.close(); }
});
test('package details share catalog badges for current, cached and uncertain installation status', () => {
  const page = browser();
  try {
    const cases: { status: State['installed'][number]['updateStatus']; stale?: boolean; label: string }[] = [
      { status: 'current', label: 'Installed' },
      { status: 'unchecked', label: 'Installed' },
      { status: 'outdated', label: 'Update available' },
      { status: 'outdated', stale: true, label: 'Update available (cached)' },
      { status: 'current', stale: true, label: 'Showing saved update status' },
      { status: 'failed', label: 'Could not check for updates' },
      { status: 'unknown', label: 'Could not check for updates' },
      { status: 'not-comparable', label: 'Version could not be compared' }
    ];
    for (const { status, stale, label } of cases) {
      const item = { ...page.state.installed[0], scope: page.state.scopes[0], updateStatus: status, updateStale: stale };
      page.state.installed = [item];
      page.state.catalog = withInstallations(page.state.catalog, [item]);
      page.state.mode = 'browser'; page.update();
      const catalog = page.document.querySelector('#section-body-catalog .package-row .badge')!;
      page.state.mode = 'details'; page.state.item = item; page.update();
      const tags = [...page.document.querySelectorAll<HTMLButtonElement>('.installation-tags .badge')];
      assert.deepEqual(tags.map(tag => tag.textContent), [`Project: ${label}`]);
      assert.equal(tags[0].textContent, catalog.textContent);
      assert.doesNotMatch(page.document.body.textContent ?? '', /Project: project|Scope: project/);
    }
    page.state.installed = [];
    page.state.item = { ...page.state.item!, installed: false, updateStatus: undefined, updateStale: undefined };
    page.update();
    assert.equal(page.document.querySelector('.installation-tags'), null);
    assert.match(page.document.body.textContent ?? '', /Not installed in this scope/);
  } finally { page.dom.window.close(); }
});
test('busy views leave progress to VS Code without refresh buttons or working banners', () => {
  const page = browser();
  try {
    page.state.busy = true;
    page.update();
    assert.equal(page.document.querySelector('#app')?.getAttribute('aria-busy'), 'true');
    assert.doesNotMatch(page.document.body.textContent ?? '', /Cancel refresh|APM is working/);
    assert.equal(page.document.querySelector('.progress'), null);
    assert.ok(page.document.querySelector('#search'));
    assert.ok(page.document.querySelector('.package-row'));
    page.state.mode = 'details'; page.state.item = page.state.installed[0]; page.update();
    assert.doesNotMatch(page.document.body.textContent ?? '', /Cancel refresh|APM is working/);
    page.state.busy = false; page.update();
    assert.equal(page.document.querySelector('#app')?.getAttribute('aria-busy'), 'false');
  } finally { page.dom.window.close(); }
});

test('one browser view keeps search and filter controls above all sections', () => {
  const contributions = JSON.parse(readFileSync('package.json', 'utf8')).contributes;
  assert.equal(contributions.views.apm.filter((view: { type?: string }) => view.type === 'webview').length, 1);
  assert.equal(contributions.views.apm.length, 1);
  assert.equal(contributions.views.apm[0].id, 'apm.browser');
  assert.equal(contributions.views.apm[0].name, contributions.viewsContainers.activitybar[0].title);
  assert.ok(contributions.commands.some((command: { command: string }) => command.command === 'apm.actions'));
  assert.ok(!contributions.views.apm.some((view: { id: string }) => view.id === 'apm.dependencyTree'));
  assert.ok(contributions.commands.some((command: { command: string }) => command.command === 'apm.getStarted'));
  assert.deepEqual(contributions.walkthroughs.map((walkthrough: { id: string }) => walkthrough.id), ['apm.getStarted']);
  assert.ok(!contributions.views.apm.some((view: { id: string }) => view.id === 'apm.dependencies'));
  assert.ok(contributions.menus['webview/context'].some((entry: { command: string }) => entry.command === 'apm.filter.dependencies'));
  assert.equal(contributions.menus.commandPalette.find((entry: { command: string }) => entry.command === 'apm.filter.dependencies').when, 'false');
  assert.ok(contributions.commands.some((command: { command: string }) => command.command === 'apm.filter.scope.all'));
  assert.equal(contributions.commands.find((command: { command: string }) => command.command === 'apm.filter.scope.workspace').title, 'Project');
  assert.equal(contributions.commands.find((command: { command: string }) => command.command === 'apm.filter.scope.global').title, 'User');
  assert.ok(!contributions.commands.some((command: { command: string }) => command.command.startsWith('apm.filter.sort.version')));
  const allScopes = contributions.menus['apm.filter.scope'].find((entry: { command: string }) => entry.command === 'apm.filter.scope.all.checked');
  assert.equal(allScopes.when, "(apm.filter.scopeKind == '')");
  for (const id of ['apm.tools', 'apm.previewInstall', 'apm.chooseScope', 'apm.policy']) assert.ok(!contributions.commands.some((command: { command: string }) => command.command === id));
  assert.equal(contributions.menus.commandPalette.find((entry: { command: string }) => entry.command === 'apm.runScript').when, 'isWorkspaceTrusted && workspaceFolderCount != 0');
});
test('walkthrough steps use contributed commands and packaged media', () => {
  const contributions = JSON.parse(readFileSync('package.json', 'utf8')).contributes;
  const commands = new Set(contributions.commands.map((command: { command: string }) => command.command));
  const ignoreFile = readFileSync('.vscodeignore', 'utf8');
  const ignored = ['\n', '\r\n'].map(ending => ignoreFile.replace(/\r?\n/g, ending).split(/\r?\n/));
  const cliStep = contributions.walkthroughs[0].steps.find((step: { id: string }) => step.id === 'cli');
  assert.match(cliStep.description, /\[Check existing APM setup\]\(command:apm\.refresh\)/);
  assert.deepEqual(cliStep.completionEvents, ['onContext:apm.cliReady']);
  for (const step of contributions.walkthroughs[0].steps as { id: string; description: string; media: Record<string, string>; completionEvents?: string[] }[]) {
    for (const [, command] of step.description.matchAll(/\(command:(apm\.[\w.]+)/g)) assert.ok(commands.has(command), `${step.id}: ${command}`);
    for (const event of step.completionEvents ?? []) {
      if (event.startsWith('onCommand:')) assert.ok(commands.has(event.slice('onCommand:'.length)), `${step.id}: ${event}`);
    }
    const media = step.media.image ?? step.media.markdown;
    assert.ok(existsSync(media), `${step.id}: ${media}`);
    if (media.startsWith('docs/')) {
      for (const lines of ignored) assert.ok(lines.includes(`!${media}`), `${step.id}: ${media} must ship in the VSIX`);
    }
    assert.ok(step.media.markdown || step.media.altText, `${step.id} needs alt text`);
  }
});
test('title actions use native overflow with Views before Settings', () => {
  const contributions = JSON.parse(readFileSync('package.json', 'utf8')).contributes;
  const actions = contributions.menus['view/title'];
  const navigation = actions.filter((item: { group: string; when: string }) => item.group.startsWith('navigation') && item.when === 'view == apm.browser')
    .sort((a: { group: string }, b: { group: string }) => a.group.localeCompare(b.group));
  assert.deepEqual(navigation.map((item: { command: string }) => item.command), ['apm.refresh', 'apm.openPackageBrowser'],
    'The package browser opens between Refresh and the overflow menu');
  assert.equal(contributions.commands.find((item: { command: string }) => item.command === 'apm.openPackageBrowser').icon, '$(screen-full)');
  const overflow = actions.filter((item: { group: string }) => !item.group.startsWith('navigation'));
  assert.equal(overflow[0].submenu, 'apm.views');
  assert.equal(overflow[1].command, 'apm.settings');
  assert.ok(overflow[0].group < overflow[1].group);
  assert.equal(contributions.submenus.find((item: { id: string }) => item.id === 'apm.views').label, 'Views');
  for (const section of ['catalog', 'installed', 'updates']) {
    const command = `apm.views.${section}`;
    assert.ok(contributions.menus['apm.views'].some((item: { command: string }) => item.command === command));
    assert.equal(contributions.commands.find((item: { command: string }) => item.command === `${command}.checked`).title, `✓ ${section[0].toUpperCase()}${section.slice(1)}`);
    assert.equal(contributions.menus.commandPalette.find((item: { command: string }) => item.command === command).when, 'false');
  }
});
test('all toggle menus use complementary checked and unchecked native entries', () => {
  const contributions = JSON.parse(readFileSync('package.json', 'utf8')).contributes;
  const checked = contributions.commands.filter((item: { command: string }) => item.command.endsWith('.checked'));
  assert.equal(checked.length, 14);
  for (const command of checked) {
    const base = command.command.slice(0, -8);
    const original = contributions.commands.find((item: { command: string }) => item.command === base);
    assert.equal(command.title, `✓ ${original.title}`);
    assert.equal(original.toggled, undefined, 'VS Code does not support contributed command toggle metadata');
    let pairs = 0;
    for (const [menu, entries] of Object.entries(contributions.menus)) {
      if (menu === 'commandPalette') continue;
      const items = entries as { command?: string; when?: string; group?: string }[];
      const plain = items.find(item => item.command === base);
      if (!plain) continue;
      const selected = items.find(item => item.command === command.command)!;
      assert.ok(selected);
      assert.equal(plain.group, selected.group);
      assert.equal(plain.when?.replace('!(', '('), selected.when);
      pairs++;
    }
    assert.ok(pairs > 0);
    assert.equal(contributions.menus.commandPalette.find((item: { command: string }) => item.command === command.command).when, 'false');
  }
});
test('hidden sections remove their headers and sashes but preserve fixed search', () => {
  const page = browser();
  try {
    page.state.hiddenSections = ['installed']; page.update();
    assert.deepEqual([...page.document.querySelectorAll('.section-title')].map(node => node.textContent), ['Catalog', 'Updates']);
    assert.equal(page.document.querySelectorAll('[role="separator"]').length, 1);
    page.document.querySelector<HTMLButtonElement>('#section-heading-catalog')!.focus();
    page.document.activeElement?.dispatchEvent(new page.dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    assert.equal(page.document.activeElement?.id, 'section-heading-updates');
    page.state.hiddenSections = ['catalog', 'installed', 'updates']; page.update();
    assert.equal(page.document.querySelectorAll('.section-heading, [role="separator"]').length, 0);
    assert.ok(page.document.querySelector('#search'));
    page.state.browserSearch = '@dependencies'; page.update();
    assert.equal(page.document.querySelectorAll('.section-heading').length, 0);
    page.state.hiddenSections = []; page.update();
    assert.equal(page.document.querySelectorAll('.section-heading').length, 1);
    page.state.browserSearch = ''; page.state.hiddenSections = []; page.update();
    assert.equal(page.document.querySelectorAll('.section-heading').length, 3);
    assert.deepEqual([...page.document.querySelectorAll('.count-badge')].map(node => node.textContent), ['2', '1', '1']);
  } finally { page.dom.window.close(); }
});
test('installed section exposes Install plugin beside its collapsible heading', () => {
  const page = browser('installed');
  try {
    const headingRow = page.document.querySelector('#section-heading-installed')?.parentElement;
    const install = page.document.querySelector<HTMLButtonElement>('#install-plugin');
    const count = headingRow?.lastElementChild;
    assert.ok(headingRow?.classList.contains('section-heading-row'));
    assert.equal(headingRow?.children[1], install);
    assert.equal(count?.classList.contains('count-badge'), true);
    assert.equal(install?.textContent, '');
    assert.equal(install?.title, 'Install plugin');
    assert.equal(install?.getAttribute('aria-label'), 'Install plugin');
    assert.ok(install?.querySelector('svg'));
    assert.equal(install?.disabled, false);
    install!.click();
    assert.equal(JSON.stringify(page.messages.at(-1)), '{"type":"install"}');

    page.state.busy = true;
    page.update();
    assert.equal(page.document.querySelector<HTMLButtonElement>('#install-plugin')?.disabled, true);
  } finally { page.dom.window.close(); }
});

test('updates section exposes Update All beside its collapsible heading', () => {
  const page = browser('updates');
  try {
    const headingRow = page.document.querySelector('#section-heading-updates')?.parentElement;
    const updateAll = page.document.querySelector<HTMLButtonElement>('#update-all');
    const count = headingRow?.lastElementChild;
    assert.ok(headingRow?.classList.contains('section-heading-row'));
    assert.equal(headingRow?.children[1], updateAll);
    assert.equal(count?.classList.contains('count-badge'), true);
    assert.equal(updateAll?.textContent, '');
    assert.equal(updateAll?.title, 'Update All');
    assert.equal(updateAll?.getAttribute('aria-label'), 'Update All');
    assert.ok(updateAll?.querySelector('svg'));
    assert.equal(updateAll?.disabled, false);
    updateAll!.dispatchEvent(new page.dom.window.MouseEvent('mouseenter'));
    const tooltip = page.document.querySelector<HTMLElement>('#apm-webview-tooltip');
    assert.equal(tooltip?.textContent, 'Update All');
    assert.equal(tooltip?.hidden, false);
    assert.equal(updateAll?.getAttribute('aria-describedby'), 'apm-webview-tooltip');
    updateAll!.dispatchEvent(new page.dom.window.FocusEvent('focus'));
    updateAll!.dispatchEvent(new page.dom.window.MouseEvent('mouseleave'));
    assert.equal(tooltip?.hidden, false, 'A focused tooltip remains visible after the pointer leaves');
    updateAll!.dispatchEvent(new page.dom.window.FocusEvent('blur'));
    assert.equal(tooltip?.hidden, true);
    updateAll!.click();
    assert.equal(JSON.stringify(page.messages.at(-1)), '{"type":"updateAll"}');

    page.state.installed = page.state.installed.map(item => ({ ...item, updateStatus: 'current' }));
    page.update();
    assert.equal(page.document.querySelector<HTMLButtonElement>('#update-all')?.disabled, true);
  } finally { page.dom.window.close(); }
});
test('empty installed list opens native package selection, not a command form or preview', () => {
  const page = browser('installed');
  try {
    page.state.installed = [];
    page.update();
    [...page.document.querySelectorAll('button')].find(button => button.textContent === 'Install a package')!.click();
    assert.equal(JSON.stringify(page.messages.at(-1)), '{"type":"install"}');
  } finally { page.dom.window.close(); }
});
test('previews and content navigation use host-validated identities', () => {
  const page = browser();
  try {
    page.state.mode = 'details'; page.state.item = page.state.catalog[1];
    page.state.details = { contents: [{ kind: 'skills', items: [{ name: 'review', path: 'skills/review/SKILL.md', navigationId: 'content:0', locationKind: 'source' }] }] };
    page.state.actionResult = { action: 'previewInstall', preview: true, title: 'Preview', command: 'apm install --dry-run', status: 'success', summary: 'Preview only' };
    page.update();
    page.document.querySelector<HTMLButtonElement>('#package-action-previewInstall')!.click();
    assert.equal(JSON.stringify(page.messages.at(-1)), '{"type":"packageAction","action":"previewInstall"}');
    page.document.querySelector<HTMLButtonElement>('#package-action-applyPreview')!.click();
    assert.equal(JSON.stringify(page.messages.at(-1)), '{"type":"packageAction","action":"applyPreview"}');
    page.document.querySelector<HTMLButtonElement>('#open-content\\:0')!.click();
    assert.equal(JSON.stringify(page.messages.at(-1)), '{"type":"navigate","id":"content:0"}');
    assert.ok(!JSON.stringify(page.messages.at(-1)).includes('SKILL.md'));
  } finally { page.dom.window.close(); }
});
test('missing CLI shows a welcome view instead of package controls and cached lists', () => {
  const page = browser();
  try {
    page.state.version = undefined;
    page.state.error = 'Could not start APM: spawn apm ENOENT';
    page.update();
    assert.match(page.document.querySelector('.sidebar-welcome')?.textContent ?? '', /APM CLI is not available/);
    assert.equal(page.document.querySelectorAll('.sidebar-controls, .notifications, .sections, .package-row, footer').length, 0);
    assert.doesNotMatch(page.document.body.textContent ?? '', /ENOENT|Catalog|Installed|Updates/);
    const buttons = [...page.document.querySelectorAll('button')];
    assert.deepEqual(buttons.map(button => button.textContent), ['Install APM CLI', 'Show Output']);
    buttons[0].click();
    assert.equal(page.messages.at(-1)?.type, 'setup');
    buttons[1].click();
    assert.equal(page.messages.at(-1)?.type, 'output');

    page.state.error = undefined;
    page.state.busy = true;
    page.update();
    assert.equal(page.document.querySelector('#app')?.getAttribute('aria-busy'), 'true');
    assert.doesNotMatch(page.document.body.textContent ?? '', /Checking for APM CLI|Cancel refresh|APM is working/);
    assert.equal(page.document.querySelectorAll('.package-section').length, 0);
    assert.equal(page.document.querySelectorAll('button').length, 0);

    page.state.busy = false;
    page.update();
    assert.deepEqual([...page.document.querySelectorAll('button')].map(button => button.textContent), ['Install APM CLI']);

    page.state.version = '0.35.0';
    page.update();
    assert.equal(page.document.querySelector('.sidebar-welcome'), null);
    assert.ok(page.document.querySelector('#search'));
    assert.equal(page.document.querySelectorAll('.package-row').length, 4);
  } finally { page.dom.window.close(); }
});
test('uninitialized workspace keeps browsing and global management available', () => {
  const page = browser();
  try {
    page.state.projectPresent = false;
    page.update();
    assert.ok(page.document.querySelector('#search'));
    assert.equal(page.document.querySelectorAll('.package-row').length, 4);
    assert.equal(page.document.querySelector('.sidebar-welcome'), null);
    page.document.querySelector<HTMLButtonElement>('button')!.click();
    assert.equal(JSON.stringify(page.messages.at(-1)), '{"type":"workflow","workflow":"initialize"}');
    page.state.projectPresent = true;
    page.update();
    assert.equal(page.document.querySelector('.sidebar-welcome'), null);
    assert.ok(page.document.querySelector('#search'));
    page.state.projectPresent = false;
    page.state.scopes.push({ kind: 'global', label: 'User', path: '/home/.apm' });
    page.state.scopeKey = 'global:/home/.apm';
    page.update();
    assert.equal(page.document.querySelector('.sidebar-welcome'), null);
    assert.ok(page.document.querySelector('#search'));
    page.state.scopes = page.state.scopes.filter(scope => scope.kind === 'global');
    page.update();
    assert.ok(page.document.querySelector('#search'));
    assert.ok(![...page.document.querySelectorAll('button')].some(button => /project folder|Initialize/.test(button.textContent ?? '')));
    page.state.scopes.push({ kind: 'workspace', path: '/project', label: 'project' });
    page.state.scopeKey = 'workspace:/project';
    page.state.version = undefined;
    page.update();
    assert.equal(page.document.querySelector('button')?.textContent, 'Install APM CLI');
    page.state.trusted = false;
    page.update();
    assert.equal(page.document.querySelector('button')?.textContent, 'Manage Workspace Trust');
  } finally { page.dom.window.close(); }
});
test('restricted workspace shows only the trust welcome action, even with cached CLI state', () => {
  const page = browser();
  try {
    page.state.trusted = false;
    page.update();
    assert.match(page.document.body.textContent ?? '', /Trust this workspace/);
    assert.equal(page.document.querySelectorAll('.package-section, .sidebar-controls, footer').length, 0);
    const buttons = [...page.document.querySelectorAll('button')];
    assert.deepEqual(buttons.map(button => button.textContent), ['Manage Workspace Trust']);
    buttons[0].click();
    assert.equal(page.messages.at(-1)?.type, 'trust');
  } finally { page.dom.window.close(); }
});
test('sidebar renders filtered cards and right-aligned section counts', () => {
  const page = browser();
  try {
    const input = page.document.querySelector<HTMLInputElement>('#search')!;
    assert.match(input.placeholder, /@filters/);
    assert.match(input.getAttribute('aria-label') ?? '', /@marketplace/);
    input.value = '@marketplace:two'; input.dispatchEvent(new page.dom.window.Event('input'));
    assert.equal(JSON.stringify(page.messages.at(-1)), '{"type":"filters","search":"@marketplace:two"}');
    page.state.browserSearch = '@marketplace:two'; page.update();
    assert.equal(page.document.querySelectorAll('.package-row').length, 1);
    page.document.querySelector<HTMLButtonElement>('.package-row')!.click();
    assert.equal(page.messages.at(-1)?.type, 'details');
    assert.equal((page.messages.at(-1) as Extract<Message, { type: 'details' }>).id, 'two::sample');
    page.state.browserSearch = ''; page.update();
    assert.equal(page.document.querySelectorAll('.package-row').length, 4);
    assert.deepEqual([...page.document.querySelectorAll('.count-badge')].map(node => node.textContent), ['2', '1', '1']);
    assert.equal(page.document.querySelector('.version')?.textContent, '1.0.0');
    page.state.browserSearch = '@installed'; page.update();
    assert.equal(page.document.querySelectorAll('.package-row').length, 1);
    assert.equal(page.document.querySelector('.version')?.textContent, '0.9.0');
    page.state.browserSearch = '@updates'; page.update();
    assert.equal(page.document.querySelectorAll('.package-row').length, 1);
    assert.equal(page.document.querySelectorAll('.section-heading, .count-badge, .package-section').length, 3);
    assert.ok(page.document.querySelector('#search'));
  } finally { page.dom.window.close(); }
});
test('operational warnings and errors are not rendered as webview banners', () => {
  const page = browser();
  try {
    page.state.checkedAt = '2026-11-05T10:00:00Z';
    page.update();
    assert.equal(page.document.querySelector('footer'), null);
    assert.doesNotMatch(page.document.body.textContent ?? '', /APM 0\.35\.0|Updates checked/);
    assert.equal([...page.document.querySelectorAll('button')].some(button => button.textContent === 'Update APM'), false);

    page.state.warning = 'This APM version is older than the supported baseline.';
    page.state.error = 'Operation failed';
    page.state.errors = ['Catalog: network unavailable'];
    page.update();
    assert.equal(page.document.querySelectorAll('.notifications, [role="alert"]').length, 0);
    assert.doesNotMatch(page.document.body.textContent ?? '', /older than the supported baseline|Operation failed|network unavailable/);
    assert.equal(page.document.querySelectorAll('footer button').length, 0);
  } finally { page.dom.window.close(); }
});
test('sections support keyboard collapse and navigation without moving search', () => {
  const page = browser('catalog');
  try {
    assert.equal(page.document.querySelectorAll('[role="separator"]').length, 2);
    assert.equal(page.document.querySelector('.sidebar-controls [role="separator"]'), null);
    assert.equal(page.document.querySelector('[role="region"]')?.getAttribute('aria-label'), 'Catalog');
    const press = (key: string) => page.document.activeElement?.dispatchEvent(new page.dom.window.KeyboardEvent('keydown', { key, bubbles: true }));
    page.document.querySelector<HTMLButtonElement>('#section-heading-catalog')!.focus();
    press('ArrowLeft');
    assert.equal(page.document.querySelector('#section-heading-catalog')?.getAttribute('aria-expanded'), 'false');
    assert.equal(page.document.querySelector<HTMLElement>('#section-body-catalog')?.hidden, true);
    assert.equal(page.document.activeElement?.id, 'section-heading-catalog');
    press('ArrowRight');
    assert.equal(page.document.querySelector('#section-heading-catalog')?.getAttribute('aria-expanded'), 'true');
    press('ArrowDown');
    assert.equal(page.document.activeElement?.id, 'section-heading-installed');
    press('End');
    assert.equal(page.document.activeElement?.id, 'section-heading-updates');
    press('Home');
    assert.equal(page.document.activeElement?.id, 'section-heading-catalog');
    assert.ok(page.document.querySelector('#search'));
  } finally { page.dom.window.close(); }
});
test('package sections do not require workspace setup but still require trust and CLI', () => {
  const page = browser('catalog');
  try {
    page.state.projectPresent = undefined; page.update();
    assert.equal(page.document.querySelectorAll('.package-row').length, 4);
    page.state.projectPresent = false; page.update();
    assert.equal(page.document.querySelectorAll('.package-row').length, 4);
    page.state.scopeKey = 'global:/user/.apm'; page.update();
    assert.equal(page.document.querySelectorAll('.package-row').length, 4);
    page.state.version = undefined; page.update();
    assert.equal(page.document.querySelectorAll('.package-row').length, 0);
    page.state.version = '0.35.0'; page.state.trusted = false; page.update();
    assert.equal(page.document.querySelectorAll('.package-row').length, 0);
  } finally { page.dom.window.close(); }
});
test('section sizes and collapse state survive recreation and filter changes', () => {
  const page = browser(undefined, { sizes: { catalog: 150, installed: 50, updates: -1 }, collapsed: { updates: true } });
  try {
    assert.equal(page.document.querySelector<HTMLElement>('[data-section="catalog"]')!.style.flexGrow, '150');
    assert.equal(page.document.querySelector<HTMLElement>('[data-section="installed"]')!.style.flexGrow, '50');
    assert.equal(page.document.querySelector<HTMLElement>('[data-section="updates"]')!.style.flexGrow, '100');
    assert.equal(page.document.querySelector('#section-heading-updates')?.getAttribute('aria-expanded'), 'false');
    assert.equal(page.document.querySelectorAll('[role="separator"]').length, 1);
    page.state.installed.push({ ...page.state.installed[0], id: 'another' }); page.update();
    assert.equal(page.document.querySelector('#section-count-updates')?.textContent, '2');
    page.document.querySelector<HTMLButtonElement>('#section-heading-catalog')!.click();
    const restored = browser(undefined, page.saved());
    try {
      assert.equal(restored.document.querySelector('#section-heading-catalog')?.getAttribute('aria-expanded'), 'false');
      assert.equal(restored.document.querySelector<HTMLElement>('[data-section="catalog"]')!.style.flexGrow, '150');
      const filter = (value: string) => restored.dom.window.dispatchEvent(new restored.dom.window.MessageEvent('message', { data: { type: 'setSearch', search: value } }));
      filter('@dependencies');
      assert.match(restored.document.querySelector('.dependency-group-heading')?.textContent ?? '', /Direct dependencies/);
      filter('');
      assert.equal(restored.document.querySelector('#section-heading-catalog')?.getAttribute('aria-expanded'), 'false');
      assert.equal(restored.document.querySelector('.sidebar-controls [role="separator"]'), null);
    } finally { restored.dom.window.close(); }
  } finally { page.dom.window.close(); }
});
test('update empty states are plain-language and stale checks use one badge', () => {
  const page = browser('updates');
  try {
    page.state.installed[0].updateStatus = 'current';
    page.update();
    assert.match(page.document.body.textContent ?? '', /All installed packages are up to date/);

    page.state.installed[0].updateStatus = 'failed';
    page.state.installed[0].updateStale = true;
    page.state.errors = ['Updates: network unavailable'];
    page.state.browserSearch = '@installed'; page.update();
    const installed = page.document.querySelector('.section-body')!;
    assert.equal(installed.querySelectorAll('.badge').length, 1);
    assert.match(installed.textContent ?? '', /Showing saved update status/);
    page.state.browserSearch = '@updates'; page.update();
    const updates = page.document.querySelector('.section-body')!;
    assert.match(updates.textContent ?? '', /Could not check for updates/);
    assert.ok([...updates.querySelectorAll('button')].some(button => button.textContent === 'Show APM Output'));
  } finally { page.dom.window.close(); }
});
test('filter button opens the native VS Code menu and applies host filter changes', () => {
  const page = browser();
  try {
    const labels = [...page.document.querySelectorAll('.sidebar-controls button')].map(b => b.textContent);
    for (const removed of ['Install package', 'Marketplaces', 'Tools', 'Refresh']) assert.ok(!labels.includes(removed), removed);
    assert.equal(page.document.querySelectorAll('.sidebar-controls select, .filter-popup').length, 0);
    assert.equal(JSON.stringify(page.messages.find(m => m.type === 'filters')), JSON.stringify({ type: 'filters', search: '' }));
    const filter = page.document.querySelector<HTMLButtonElement>('.filter-button')!;
    assert.deepEqual(JSON.parse(filter.dataset.vscodeContext!), { webviewSection: 'filter', preventDefaultContextMenuItems: true });
    let menus = 0;
    page.document.addEventListener('contextmenu', event => { menus++; assert.equal(event.target, filter); });
    filter.click();
    assert.equal(menus, 1);
    page.dom.window.dispatchEvent(new page.dom.window.MessageEvent('message', { data: { type: 'setSearch', search: '@marketplace:two' } }));
    assert.equal(page.document.querySelector<HTMLInputElement>('#search')!.value, '@marketplace:two');
    assert.equal(page.document.querySelectorAll('.package-row').length, 1);
    assert.equal(JSON.stringify(page.messages.at(-1)), JSON.stringify({ type: 'filters', search: '@marketplace:two' }));
    assert.equal(page.document.querySelectorAll('.section-heading').length, 3);
  } finally { page.dom.window.close(); }
});
test('large catalogs render incrementally and filtering resets the page limit', () => {
  const page = browser('catalog');
  try {
    page.state.installed = [];
    page.state.catalog = Array.from({ length: 250 }, (_, index) => ({
      id: `one::package-${index}`, name: `package-${String(index).padStart(3, '0')}`,
      marketplace: 'one', version: '1.0.0', installed: false
    }));
    page.update();
    assert.equal(page.document.querySelectorAll('.package-row').length, 100);
    [...page.document.querySelectorAll('button')].find(button => button.textContent === 'Show more (150 remaining)')!.click();
    assert.equal(page.document.querySelectorAll('.package-row').length, 200);
    page.state.browserSearch = 'package-2'; page.update();
    assert.equal(page.document.querySelectorAll('.package-row').length, 50);
    page.state.browserSearch = ''; page.update();
    assert.equal(page.document.querySelectorAll('.package-row').length, 100);
  } finally { page.dom.window.close(); }
});
test('package pages do not expose generic command forms', () => {
  const page = browser();
  try {
    for (const mode of ['browser', 'details'] as const) {
      page.state.mode = mode; page.state.item = page.state.catalog[1]; page.update();
      assert.equal(page.document.querySelector('#command-form, #command-selector'), null);
      assert.doesNotMatch(page.document.body.textContent ?? '', /APM Tools|Review and run|Command help/);
    }
  } finally { page.dom.window.close(); }
});
test('audit results show incomplete coverage, remediation and decoded coordinates safely', () => {
  const page = browser();
  try {
    Object.assign(page.state, { mode: 'details', item: page.state.installed[0], details: {} });
    page.state.actionResult = {
      action: 'audit', title: 'Audit sample', command: 'apm audit sample --format json', status: 'failed',
      audit: {
        passed: false, summary: { files_scanned: 0 },
        coverage: { complete: false, primitives: [{ file: '.github/hooks.json', pointer: '/hooks/0', target: 'copilot', kind: 'hooks', status: 'incomplete', diagnostic: '<img src=x onerror=alert(1)> Unsupported prompt.' }] },
        findings: [
          { severity: 'warning', file: '.github/hooks.json', pointer: '/hooks/0', decodedLine: 3, decodedColumn: 7, category: 'unicode', message: 'Hidden character', remediation: 'Review the decoded prompt.' },
          { severity: 'critical', file: 'a.md', line: 2, column: 8, message: 'Physical source finding' }
        ]
      }
    };
    page.update();
    assert.match(page.document.querySelector('.audit-coverage')?.textContent ?? '', /coverage is incomplete.*not a clean result/s);
    assert.match(page.document.querySelector('.coverage-diagnostics')?.textContent ?? '', /\.github\/hooks\.json.*\/hooks\/0.*copilot.*hooks.*incomplete.*Unsupported prompt/s);
    assert.equal(page.document.querySelector('.audit-coverage img'), null);
    assert.match(page.document.querySelector('.findings')?.textContent ?? '', /\/hooks\/0 decoded 3:7 - unicode.*Remediation: Review the decoded prompt/s);
    assert.match(page.document.querySelector('.findings')?.textContent ?? '', /line 2:8/);
    page.state.actionResult.audit!.coverage = { complete: true, primitives: [] };
    page.update();
    assert.match(page.document.querySelector('.audit-coverage')?.textContent ?? '', /coverage is complete/);
    assert.equal(page.document.querySelector('.coverage-diagnostics'), null);
  } finally { page.dom.window.close(); }
});
test('details present tags, contents and nested metadata without raw JSON', () => {
  const { html } = renderMarkdown('# Title\n\n<script>alert(1)</script>\n\n[x](command:danger)\n\n[site](https://example.com)\n\n![x](javascript:alert(1))');
  assert.ok(html.includes('<h1>Title</h1>')); assert.ok(!html.includes('<script>')); assert.ok(!html.includes('href="command:')); assert.ok(!html.includes('src="javascript:'));
  const page = browser();
  try {
    page.state.mode = 'details';
    page.state.item = { ...page.state.catalog[0], name: 'azure-cost-health-check', installed: false };
    page.state.details = {
      plugin: {
        name: 'azure-cost-health-check', author: { name: 'Example author', url: 'https://example.com/author' },
        license: 'MIT', keywords: ['azure', 'cost-management', 'azure'],
        source: { source: 'github', repo: 'microsoft/azure-dev-tools', path: 'canvases/azure-cost-health-check' }
      },
      packageManifest: {
        skills: ['./skills/azure-cost-health-check/'],
        agents: [{ name: 'Planner', path: './agents/planner.agent.md', description: 'Plans work safely.' }]
      },
      contents: [
        { kind: 'skills', items: [{ name: 'azure-cost-health-check', path: 'skills/azure-cost-health-check/SKILL.md', description: 'Review cost and forecasts.' }] },
        { kind: 'prompts', items: [{ name: 'summarize', path: '.apm/prompts/summarize.prompt.md' }] }
      ],
      marketplace: { name: 'awesome-copilot', plugins: [{ name: 'other-plugin' }] },
      customFutureField: { answer: 42, nested: ['one', 'two'], unsafeLink: 'javascript:alert(1)' },
      rawOutput: '{"shouldNotBeVisible": true}'
    };
    page.state.readmeHtml = html;
    page.update();
    assert.deepEqual([...page.document.querySelectorAll('.detail-tag')].map(element => element.textContent), ['azure', 'cost-management']);
    assert.deepEqual([...page.document.querySelectorAll('.content-group h3')].map(element => element.textContent?.trim()), ['Skills1', 'Agents1', 'Prompts1']);
    assert.equal(page.document.querySelectorAll('.content-item').length, 3);
    assert.match(page.document.querySelector('.content-list')?.textContent ?? '', /Review cost and forecasts/);
    assert.equal(page.document.querySelectorAll('.content-icon, .content-path').length, 0);
    assert.match(page.document.body.textContent ?? '', /Description not available/);
    assert.match(page.document.body.textContent ?? '', /Custom Future Field/);
    assert.match(page.document.body.textContent ?? '', /Answer42/);
    assert.match(page.document.body.textContent ?? '', /microsoft\/azure-dev-tools/);
    assert.doesNotMatch(page.document.body.textContent ?? '', /shouldNotBeVisible|other-plugin|\{"name"/);
    assert.equal(page.document.querySelectorAll('.details-section pre, .raw').length, 0);
    assert.equal(page.document.querySelector('a[href^="javascript:"]'), null);
    const author = page.document.querySelector<HTMLAnchorElement>('a[href="https://example.com/author"]')!;
    assert.equal(author.textContent, 'Example author');
    author.click();
    const message = page.messages.at(-1);
    assert.equal(message?.type, 'external');
    assert.equal(message?.type === 'external' && message.url, 'https://example.com/author');
    assert.equal(page.document.querySelector('.readme h1')?.textContent, 'Title');
    assert.equal(page.document.querySelectorAll('script').length, 0);
  } finally { page.dom.window.close(); }
});
test('package and MCP README rendering sanitizes HTML received by the webview', () => {
  const page = browser();
  try {
    const unsafe = '<h1>Readme</h1><p onclick="alert(1)">Text <a href="javascript:alert(1)">bad</a> <a href="https://example.com">good</a></p>' +
      '<img src="x" onerror="alert(1)"><script>alert(1)</script><svg onload="alert(1)"></svg>';
    page.state.mode = 'details'; page.state.item = page.state.catalog[0]; page.state.readmeHtml = unsafe;
    page.update();
    const check = () => {
      const article = page.document.querySelector('.readme')!;
      assert.equal(article.querySelector('h1')?.textContent, 'Readme');
      assert.equal(article.querySelector('a[href="https://example.com"]')?.textContent, 'good');
      assert.equal(article.querySelector('script, svg, [onclick], [onerror], a[href^="javascript:"]'), null);
    };
    check();
    Object.assign(page.state, { mode: 'gallery', gallery: true, mcpDetail: {
      scope: 'project', name: 'example', loading: false,
      server: { name: 'example', remotes: [], packages: [] }, readmeHtml: unsafe
    } });
    page.dom.window.dispatchEvent(new page.dom.window.MessageEvent('message', { data: { type: 'showSection', section: 'mcp' } }));
    page.update();
    check();
  } finally { page.dom.window.close(); }
});
test('README images remain blocked without inline notification banners', () => {
  const source = '![chart](https://images.example.test/chart.png)';
  const blocked = renderMarkdown(source);
  assert.deepEqual(blocked.blockedImages, { https: true, insecure: false });
  assert.doesNotMatch(blocked.html, /src="https:/);
  assert.match(blocked.html, /Image blocked: chart/);
  const allowed = renderMarkdown(source, true);
  assert.deepEqual(allowed.blockedImages, { https: false, insecure: false });
  assert.match(allowed.html, /src="https:\/\/images\.example\.test\/chart\.png"/);
  const insecure = renderMarkdown('![chart](http://images.example.test/chart.png)', true);
  assert.deepEqual(insecure.blockedImages, { https: false, insecure: true });
  assert.doesNotMatch(insecure.html, /src="http:/);
  const unsafeAlt = renderMarkdown('![<img src=x onerror=alert(1)>](https://images.example.test/chart.png)');
  assert.equal(JSDOM.fragment(unsafeAlt.html).querySelector('img, [onerror]'), null);
  const protocolRelative = renderMarkdown('![chart](//images.example.test/chart.png)', true);
  assert.deepEqual(protocolRelative.blockedImages, { https: false, insecure: true });
  assert.doesNotMatch(protocolRelative.html, /<img/);
  const page = browser();
  try {
    page.state.mode = 'details'; page.state.item = page.state.catalog[0];
    page.state.readmeHtml = blocked.html; page.state.readmeImagesBlocked = blocked.blockedImages; page.update();
    assert.doesNotMatch(page.document.body.textContent ?? '', /Remote README images are blocked for privacy/);
    assert.equal([...page.document.querySelectorAll('button')].some(button => button.textContent === 'Open Image Settings'), false);
    page.state.readmeHtml = insecure.html; page.state.readmeImagesBlocked = insecure.blockedImages; page.update();
    assert.doesNotMatch(page.document.body.textContent ?? '', /insecure HTTP or protocol-relative URLs are always blocked/);
    assert.equal([...page.document.querySelectorAll('button')].some(button => button.textContent === 'Open Image Settings'), false);
  } finally { page.dom.window.close(); }
});
test('plugin details describe update state and mark cached results', () => {
  const page = browser();
  try {
    page.state.mode = 'details';
    page.state.item = { ...page.state.installed[0], version: '1.0.0', updateStatus: 'outdated', latestVersion: '2.0.0', updateStale: true };
    page.state.details = {};
    page.update();
    const notice = page.document.querySelector('.notice.warning');
    assert.match(notice?.textContent ?? '', /Major update available: 1\.0\.0 → 2\.0\.0/);
    assert.match(notice?.textContent ?? '', /may include incompatible changes/);
    assert.match(notice?.textContent ?? '', /last known result; refresh to verify/);
    assert.doesNotMatch(notice?.textContent ?? '', /outdated/);
  } finally { page.dom.window.close(); }
});

test('update rows show SemVer bump badges with a generic fallback for unstable versions', () => {
  const page = browser('updates');
  try {
    const item = { ...page.state.installed[0], scope: page.state.scopes[0] };
    for (const [current, latest, label] of [
      ['1.2.3', '1.2.4', 'Patch update'],
      ['1.2.3', '1.3.0', 'Minor update'],
      ['1.2.3', '2.0.0', 'Major update'],
      ['0.2.3', '0.3.0', 'Update available']
    ]) {
      page.state.installed = [{ ...item, version: current, latestVersion: latest, updateStatus: 'outdated' }];
      page.update();
      const badge = page.document.querySelector<HTMLSpanElement>('#section-body-updates .badge');
      assert.equal(badge?.textContent, `Project: ${label}`);
      if (label !== 'Update available') assert.ok(badge?.classList.contains(`update-type-${label.split(' ')[0].toLowerCase()}`));
    }
  } finally { page.dom.window.close(); }
});

test('post-update CLI results reconcile section count, activity badge and open plugin actions', () => {
  const sidebar = browser('updates'), details = browser();
  try {
    const dotnet = {
      ...sidebar.state.installed[0], name: 'dotnet', id: 'one::dotnet',
      metadata: { cliIdentity: 'netfabric/intelligentium/plugins/dotnet' }
    };
    const other = { ...dotnet, name: 'skills', id: 'installed::skills', metadata: { cliIdentity: 'anthropics/skills/skills/skill-creator' } };
    sidebar.state.installed = [dotnet, other];
    sidebar.update();
    details.state.mode = 'details'; details.state.item = dotnet; details.update();
    assert.equal(sidebar.document.querySelectorAll('.package-row').length, 2);
    assert.equal(getUpdateBadge(sidebar.state)?.value, 2);
    assert.ok([...details.document.querySelectorAll('button')].some(button => button.textContent === 'Update'));
    const rows = parseOutdated(
      '| Package | Current | Latest | Status | Source |\n' +
      '| netfabric/intelligentium/plugins/dotnet | dotnet-v0.8.0 | dotnet-v0.8.0 | up-to-date | git tags |\n' +
      '| anthropics/skills/skills/skill-creator | (default) | ca45fc49 | outdated | git branch |'
    );
    sidebar.state.installed = applyUpdateRows(sidebar.state.installed, rows);
    const scope = sidebar.state.scopes[0];
    const context = { scope, item: dotnet };
    reconcileDetailContexts([context], scope, sidebar.state.catalog, sidebar.state.installed, () => {});
    details.state.item = context.item;
    sidebar.update(); details.update();
    const updates = sidebar.document.querySelector('.section-body')!;
    assert.equal(updates.querySelectorAll('.package-row').length, 1);
    assert.doesNotMatch(updates.textContent ?? '', /dotnet/);
    assert.equal(getUpdateBadge(sidebar.state)?.value, 1);
    assert.equal([...details.document.querySelectorAll('button')].some(button => button.textContent === 'Update'), false);
    assert.match(details.document.body.textContent ?? '', /This package is up to date/);
  } finally { sidebar.dom.window.close(); details.dom.window.close(); }
});
test('an open plugin page switches actions when refreshed installation and update state changes', () => {
  const page = browser();
  try {
    page.state.mode = 'details'; page.state.item = page.state.installed[0]; page.state.details = {}; page.update();
    assert.ok([...page.document.querySelectorAll('button')].some(button => button.textContent === 'Update'));
    page.state.item = { ...page.state.item, updateStatus: 'current' }; page.update();
    assert.equal([...page.document.querySelectorAll('button')].some(button => button.textContent === 'Update'), false);
    assert.ok([...page.document.querySelectorAll('button')].some(button => button.textContent === 'Uninstall'));
    page.state.item = { ...page.state.catalog[0], installed: false, updateStatus: undefined }; page.update();
    assert.ok([...page.document.querySelectorAll('button')].some(button => button.textContent === 'Install'));
    assert.equal([...page.document.querySelectorAll('button')].some(button => button.textContent === 'Uninstall'), false);
  } finally { page.dom.window.close(); }
});

test('unavailable contents and unsafe metadata are displayed as text, not markup', () => {
  const page = browser();
  try {
    page.state.mode = 'details';
    page.state.item = page.state.catalog[0];
    page.state.details = {
      plugin: { keywords: ['<img src=x onerror=alert(1)>'] },
      contentsNotice: 'Package source is not available.',
      custom: { '<script>': '<b>untrusted</b>' }
    };
    page.update();
    assert.match(page.document.body.textContent ?? '', /Package contents are not available/);
    assert.match(page.document.body.textContent ?? '', /<b>untrusted<\/b>/);
    assert.equal(page.document.querySelectorAll('script, img, b').length, 0);
  } finally { page.dom.window.close(); }
});

test('extensions are listed and composition warnings appear directly under the Contents heading', () => {
  const page = browser();
  try {
    page.state.mode = 'details';
    page.state.item = page.state.catalog[0];
    page.state.details = {
      contents: [{ kind: 'extensions', items: [{ name: 'board', path: 'extensions/board', description: 'Kanban board.' }] }],
      contentsNotes: ['Declared for the published build.'],
      packageManifest: { extensions: { 'com.github.awesome-copilot': { extensions: ['./extensions/board'] } } }
    };
    page.update();
    const contents = page.document.querySelector('.content-group');
    assert.match(contents?.textContent ?? '', /Extensions1board.*Kanban board\./s);
    const note = page.document.querySelector('.content-note');
    assert.equal(note?.textContent, 'Declared for the published build.');
    assert.ok(note?.classList.contains('warning'));
    assert.equal(note?.previousElementSibling?.textContent, 'Contents');
    assert.doesNotMatch(page.document.body.textContent ?? '', /contents are not available|No listed skills/);
  } finally { page.dom.window.close(); }
});
test('dependency mode groups current-scope packages in the browser and supports filtering, navigation and returning', () => {
  const page = browser();
  try {
    page.state.installed = [
      { ...page.state.installed[0], direct: true },
      { id: 'transitive', name: 'child', version: '1.2.0', installed: true, marketplace: 'two', direct: false },
      { id: 'unknown', name: 'unclassified', version: '1.0.0', installed: true, marketplace: '' }
    ];
    page.state.host = 'Remote: ssh-remote';
    page.update();
    const search = (value: string) => page.dom.window.dispatchEvent(new page.dom.window.MessageEvent('message', { data: { type: 'setSearch', search: value } }));
    search('@dependencies');
    assert.match(page.document.querySelector('.dependency-summary')?.textContent ?? '', /Project — Remote: ssh-remote/);
    assert.match(page.document.querySelector('.dependency-summary')?.textContent ?? '', /Installed dependencies/);
    assert.equal(page.document.querySelector('[aria-label="More APM actions"]'), null);
    assert.equal(page.document.querySelectorAll('.searchbar button').length, 2);
    [...page.document.querySelectorAll('button')].find(button => button.textContent === 'View dependency tree')!.click();
    assert.equal(page.messages.at(-1)?.type, 'dependencyTree');
    assert.doesNotMatch(page.document.body.textContent ?? '', /\/project|Catalog|dependency graph/);
    const groupLabels = { direct: 'Direct dependencies', transitive: 'Transitive dependencies', unclassified: 'Unclassified dependencies' };
    for (const section of ['direct', 'transitive', 'unclassified'] as const) {
      page.state.browserSearch = '@dependencies'; page.update();
      assert.equal(page.document.querySelectorAll(`#section-body-${section} .package-row`).length, 1);
      const heading = [...page.document.querySelectorAll('.dependency-group-heading')].find(node => node.textContent?.startsWith(groupLabels[section]));
      assert.equal(heading?.textContent, `${groupLabels[section]} (1)`);
    }
    page.document.querySelector<HTMLButtonElement>('#package-Transitive\\ dependencies-transitive')!.click();
    assert.equal(JSON.stringify(page.messages.at(-1)), '{"type":"details","id":"transitive"}');
    page.state.browserSearch = '@dependencies @marketplace:two'; page.update();
    assert.equal(page.document.querySelectorAll('.package-row').length, 1);
    page.state.browserSearch = '@dependencies'; page.update();
    search('child @dependencies @sort:name-desc');
    [...page.document.querySelectorAll('button')].find(button => button.textContent === 'Back to packages')!.click();
    assert.equal(page.document.querySelector<HTMLInputElement>('#search')?.value, 'child @sort:name-desc');
    assert.equal(page.document.querySelector('.dependency-summary'), null);
    search('@dependencies');
    page.state.scopeKey = 'global:/user/.apm'; page.state.scopes.push({ kind: 'global', label: 'User', path: '/user/.apm' });
    page.state.installed = []; page.state.busy = true; page.update();
    assert.match(page.document.querySelector('.dependency-summary')?.textContent ?? '', /User — Remote: ssh-remote/);
    page.state.busy = false; page.state.browserSearch = '@dependencies'; page.update();
    assert.match(page.document.body.textContent ?? '', /No dependencies in this group/);
    page.state.errors = ['Installed: CLI failed'];
    page.state.installed = [{ id: 'stale', name: 'stale', version: '1', installed: true, marketplace: '', direct: true }];
    page.update();
    assert.equal(page.document.querySelectorAll('.package-row').length, 0);
    assert.match(page.document.body.textContent ?? '', /Dependencies unavailable/);
    [...page.document.querySelectorAll('button')].find(button => button.textContent === 'Refresh dependencies')!.click();
    assert.equal(page.messages.at(-1)?.type, 'refresh');
  } finally { page.dom.window.close(); }
});

test('dependency navigation survives the browser being opened for the first time', () => {
  const page = browser();
  try {
    // A new webview receives the host search before its first filter report.
    const dom = new JSDOM('<main id="app"></main>', { runScripts: 'outside-only' });
    try {
      const messages: Message[] = [];
      Object.defineProperty(dom.window, 'acquireVsCodeApi', { value: () => ({ getState: () => ({ search: '@updates' }), setState: () => {}, postMessage: (message: Message) => messages.push(message) }) });
      dom.window.eval(bundle);
      dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: { type: 'state', state: { ...page.state, browserSearch: '@dependencies' } } }));
      assert.equal(dom.window.document.querySelector<HTMLInputElement>('#search')?.value, '@dependencies');
      assert.equal(JSON.stringify(messages.at(-1)), '{"type":"filters","search":"@dependencies"}');
    } finally { dom.window.close(); }
  } finally { page.dom.window.close(); }
});

test('plugin page buttons run package actions and show results in place', async () => {
  const page = browser();
  let clipboardDenied = false;
  const copied: string[] = [];
  Object.defineProperty(page.dom.window.navigator, 'clipboard', {
    value: {
      writeText: async (text: string) => {
        if (clipboardDenied) throw new Error('Clipboard permission denied');
        copied.push(text);
      }
    }
  });
  const installed = { ...page.state.installed[0], scope: page.state.scopes[0] };
  page.state.installed = [installed];
  Object.assign(page.state, { mode: 'details', item: installed, details: {} });
  page.update();
  const click = (text: string) => [...page.document.querySelectorAll('button')].find(b => b.textContent === text)!.click();
  for (const text of ['Update', 'Uninstall', 'Change version…', 'Audit']) click(text);
  assert.deepEqual(page.messages.filter(m => m.type === 'packageAction').map(m => 'action' in m && m.action), ['update', 'uninstall', 'installWithOptions', 'audit']);
  click('Explain dependency');
  assert.equal(JSON.stringify(page.messages.at(-1)), JSON.stringify({ type: 'dependencyWhy', id: installed.id, scopeKey: 'workspace:/project' }));
  click('View project dependencies');
  assert.equal(JSON.stringify(page.messages.at(-1)), '{"type":"dependencies"}');

  page.state.actionResult = { action: 'update', title: 'Update sample', status: 'running', command: 'apm update sample --yes' };
  page.update();
  assert.match(page.document.querySelector('.action-result')!.textContent!, /Update sample.*Running/);
  assert.equal(page.document.querySelector<HTMLButtonElement>('#package-action-update')!.disabled, true);
  click('Cancel');
  assert.equal(JSON.stringify(page.messages.at(-1)), '{"type":"cancel"}');

  const commandOutput = 'project\nwith details\n';
  page.state.actionResult = { action: 'update', title: 'Update sample', status: 'success', command: 'apm update sample',
    summary: 'Completed successfully.', output: commandOutput, exitCode: 0, scope: 'project' };
  page.update();
  click('Open full result');
  assert.equal(JSON.stringify(page.messages.at(-1)), '{"type":"openActionResult"}');
  assert.equal(page.document.querySelector<HTMLDetailsElement>('.action-output')!.open, true);
  assert.equal([...page.document.querySelectorAll('button')].some(b => b.textContent === 'Available versions'), false);
  const copy = page.document.querySelector<HTMLButtonElement>('.action-output-copy')!;
  assert.equal(copy.getAttribute('aria-label'), 'Copy output');
  assert.ok(copy.querySelector('svg'));
  copy.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(copied, [commandOutput]);
  assert.equal(page.document.querySelector('[role="status"]')!.textContent, 'Output copied to clipboard.');
  clipboardDenied = true;
  copy.click();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(page.document.querySelector('[role="status"]')!.textContent, 'Could not copy output to clipboard.');

  page.state.actionResult = { action: 'audit', title: 'Audit sample', status: 'failed', command: 'apm audit sample --format json', summary: 'Findings reported',
    audit: { passed: false, summary: { critical: 1 }, findings: [{ severity: 'critical', file: 'a.md', message: 'Hidden Unicode' }] } };
  page.update();
  assert.match(page.document.querySelector('.findings')!.textContent!, /critical a\.md — Hidden Unicode/);

  Object.assign(page.state, { item: page.state.catalog[1], actionResult: undefined, scopeKey: 'global:/home/.apm' });
  page.update();
  const labels = [...page.document.querySelectorAll('.toolbar button')].map(b => b.textContent);
  assert.deepEqual(labels.slice(0, 2), ['Install', 'Install version…']);
  click('Install as dev…');
  assert.equal(JSON.stringify(page.messages.at(-1)), '{"type":"packageAction","action":"installDev"}');
  assert.equal(labels.includes('Audit'), false);
});

test('package detail actions show descriptive tooltips on hover and keyboard focus', () => {
  const page = browser();
  try {
    const tooltip = page.document.querySelector<HTMLElement>('#apm-webview-tooltip')!;
    const check = (button: HTMLButtonElement, description: RegExp) => {
      button.dispatchEvent(new page.dom.window.MouseEvent('mouseenter'));
      assert.equal(tooltip.hidden, false);
      assert.match(tooltip.textContent ?? '', description);
      assert.equal(button.getAttribute('aria-describedby'), tooltip.id);
      button.dispatchEvent(new page.dom.window.MouseEvent('mouseleave'));
      assert.equal(tooltip.hidden, true);
      assert.equal(button.hasAttribute('aria-describedby'), false);
    };
    for (const gallery of [false, true]) {
      Object.assign(page.state, { mode: 'details', gallery, item: page.state.catalog[1], actionResult: undefined });
      page.update();
      for (const [action, description] of [
        ['install', /destination.*confirm/i], ['installWithOptions', /version or ref/i],
        ['previewInstall', /without changing files/i], ['previewWithOptions', /version or ref.*preview/i],
        ['installDev', /preview or install.*development dependency/i]
      ] as const) {
        check(page.document.querySelector<HTMLButtonElement>(`#package-action-${action}`)!, description);
      }
      const dev = page.document.querySelector<HTMLButtonElement>('#package-action-installDev')!;
      dev.focus();
      assert.equal(tooltip.hidden, false);
      assert.equal(dev.getAttribute('aria-describedby'), tooltip.id);
      dev.blur();
      assert.equal(tooltip.hidden, true);
    }

    const installed = { ...page.state.installed[0], scope: page.state.scopes[0] };
    Object.assign(page.state, { item: installed, installed: [installed], actionResult: {
      action: 'previewInstall', title: 'Preview install', status: 'success', command: 'apm install --dry-run', preview: true
    } });
    page.update();
    for (const [action, description] of [
      ['update', /current scope.*confirmation/i], ['previewUpdate', /without changing files/i],
      ['uninstall', /current scope.*confirmation/i], ['audit', /security findings/i], ['applyPreview', /confirm.*preview/i]
    ] as const) {
      check(page.document.querySelector<HTMLButtonElement>(`#package-action-${action}`)!, description);
    }
    for (const [label, description] of [
      ['Explain dependency', /why this package is required/i],
      ['View project dependencies', /all installed dependencies in this scope/i]
    ] as const) {
      const button = [...page.document.querySelectorAll<HTMLButtonElement>('.toolbar button')].find(node => node.textContent === label)!;
      check(button, description);
    }
  } finally { page.dom.window.close(); }
});

test('package browser manages project and user marketplaces in one section', () => {
  const page = browser();
  try {
    Object.assign(page.state, { mode: 'gallery', gallery: true, browserSearch: '', marketplaceConfig: {
      user: [
        { name: 'team', source: 'https://github.com/acme/team', manifest: true, shadowed: true,
          auth: { status: 'account', repository: 'https://github.com/acme/team', provider: 'github', account: 'octocat',
            checked: { via: 'anonymous', at: '2026-01-01T12:00:00.000Z' } } },
        { name: 'custom', source: 'https://github.com/acme/custom', copyBlocked: 'It uses the custom catalog path x.json, which apm.yml cannot declare.',
          auth: { status: 'token', repository: 'https://github.com/acme/custom', provider: 'github', github: true } },
        { name: 'json', source: 'https://example.test/marketplace.json' },
        { name: 'enterprise', source: 'https://git.example.test/team/catalog', auth: { status: 'host', host: 'https://git.example.test' } },
        { name: 'gitlab', source: 'https://gitlab.com/group/catalog',
          auth: { status: 'token', repository: 'https://gitlab.com/group/catalog', provider: 'gitlab', github: false } }
      ],
      project: { label: 'project', manifest: true, entries: [{ name: 'team', source: 'acme/team', ref: 'v1',
        auth: { status: 'none', repository: 'https://github.com/acme/team', provider: 'github', github: true } }] }
    } });
    page.update();
    page.dom.window.dispatchEvent(new page.dom.window.MessageEvent('message', { data: { type: 'showSection', section: 'marketplaces' } }));
    const document = page.document;
    assert.equal(document.querySelector('#gallery-nav-marketplaces')!.getAttribute('aria-current'), 'page');
    assert.equal(document.querySelector('#gallery-nav-marketplaces .gallery-nav-count')!.textContent, '6');
    assert.equal(document.querySelector('.gallery-filter-panel, .gallery-filters'), null, 'Package filters are hidden');
    assert.deepEqual([...document.querySelectorAll('.marketplace-group .gallery-group-heading > span:first-child')].map(node => node.textContent),
      ['Project marketplaces', 'User marketplaces']);
    const projectRow = document.querySelector('#marketplace-project-team')!;
    assert.match(projectRow.textContent!, /ref: v1/);
    const userRow = document.querySelector('#marketplace-user-team')!;
    assert.match(userRow.textContent!, /From ~\/\.apm\/apm\.yml/);
    assert.match(userRow.textContent!, /Overridden in this project/);
    assert.match(userRow.textContent!, /Saved account: octocat/);
    assert.match(userRow.textContent!, /GitHub repository: https:\/\/github\.com\/acme\/team/);
    assert.match(userRow.textContent!, /Last access check: anonymous \(2026-01-01T12:00:00.000Z\)/);
    assert.match(document.querySelector('#marketplace-user-custom')!.textContent!, /Saved token/);
    assert.match(document.querySelector('#marketplace-user-enterprise')!.textContent!, /APM authentication/);
    assert.match(document.querySelector('#marketplace-user-gitlab')!.textContent!, /Package installs use APM CLI authentication/);
    const actions = (id: string) => [...document.querySelectorAll<HTMLButtonElement>(`#${id} .marketplace-actions button`)];
    const findAction = (id: string, label: string) => actions(id).find(node => node.getAttribute('aria-label') === label);
    const projectActions = actions('marketplace-project-team');
    assert.deepEqual(projectActions.map(node => node.title), ['Change ref', 'Copy to user', 'Show in apm.yml', 'Add authentication', 'Check access', 'Remove']);
    assert.ok(projectActions.every(node => node.classList.contains('icon-button') && node.textContent === '' && node.querySelector('svg[aria-hidden="true"]')));
    for (const [label, action] of [
      ['Change the ref of team', 'ref'], ['Copy team to user marketplaces', 'copy'], ['Show team in apm.yml', 'reveal'],
      ['Add authentication for team', 'auth'], ['Check repository access for team', 'checkAccess'], ['Remove team', 'remove']
    ]) {
      findAction('marketplace-project-team', label)!.click();
      assert.equal(JSON.stringify(page.messages.at(-1)), JSON.stringify({ type: 'marketplace', action, scope: 'project', name: 'team', projectKey: 'workspace:/project' }));
    }
    const check = findAction('marketplace-project-team', 'Check repository access for team')!;
    check.focus();
    const tooltip = document.querySelector<HTMLElement>('#apm-webview-tooltip')!;
    assert.equal(tooltip.textContent, 'Check access');
    assert.equal(tooltip.hidden, false);
    assert.equal(check.getAttribute('aria-describedby'), tooltip.id);
    check.blur();
    assert.equal(tooltip.hidden, true);
    assert.ok(findAction('marketplace-user-team', 'Authentication for team'));
    assert.ok(!findAction('marketplace-user-enterprise', 'Check repository access for enterprise'));
    assert.ok(!findAction('marketplace-user-json', 'Check repository access for json'));
    assert.ok(!actions('marketplace-user-json').some(node => /auth/i.test(node.getAttribute('aria-label')!)), 'Direct JSON URLs have no repository authentication');
    findAction('marketplace-user-enterprise', 'Approve host for enterprise')!.click();
    assert.equal(JSON.stringify(page.messages.at(-1)), JSON.stringify({ type: 'marketplace', action: 'auth', scope: 'user', name: 'enterprise' }));
    document.querySelector<HTMLButtonElement>('#marketplace-accounts')!.click();
    assert.equal(JSON.stringify(page.messages.at(-1)), JSON.stringify({ type: 'marketplace', action: 'accounts' }));
    const blockedCopy = findAction('marketplace-user-custom', 'Copy custom to project')!;
    assert.ok(blockedCopy.disabled, 'Undeclarable catalogs cannot be copied');
    assert.match(blockedCopy.title, /custom catalog path x\.json/);
    blockedCopy.dispatchEvent(new page.dom.window.MouseEvent('mouseenter'));
    assert.equal(tooltip.textContent, blockedCopy.title);
    assert.ok(!findAction('marketplace-user-json', 'Change the ref of json'), 'marketplace.json URLs have no ref');
    findAction('marketplace-user-team', 'Copy team to project')!.click();
    assert.equal(JSON.stringify(page.messages.at(-1)), JSON.stringify({ type: 'marketplace', action: 'copy', scope: 'user', name: 'team', projectKey: 'workspace:/project' }));
    document.querySelector<HTMLButtonElement>('#marketplace-add-project')!.click();
    assert.equal(JSON.stringify(page.messages.at(-1)), JSON.stringify({ type: 'marketplace', action: 'add', scope: 'project', projectKey: 'workspace:/project' }));
    document.querySelector<HTMLButtonElement>('#marketplace-add')!.click();
    assert.equal(JSON.stringify(page.messages.at(-1)), JSON.stringify({ type: 'marketplace', action: 'add' }));

    page.state.marketplaceConfig = { user: [], project: { label: 'project', manifest: false, entries: [] } };
    page.update();
    assert.equal(document.querySelector('#marketplace-add-project'), null);
    assert.match(document.querySelector('.marketplace-group')!.textContent!, /has no apm\.yml yet/);
    [...document.querySelectorAll<HTMLButtonElement>('.marketplace-group button')].find(button => button.textContent === 'Initialize APM project')!.click();
    assert.equal(JSON.stringify(page.messages.at(-1)), JSON.stringify({ type: 'workflow', workflow: 'initialize', scopeKey: 'workspace:/project' }));
    assert.ok(document.querySelector<HTMLButtonElement>('#marketplace-add')!.disabled === false);
  } finally { page.dom.window.close(); }
});

test('package browser manages project and global MCP servers without showing setting values', () => {
  const page = browser();
  try {
    Object.assign(page.state, { mode: 'gallery', gallery: true, browserSearch: '', mcpConfig: {
      project: { label: 'project', manifest: true, servers: [
        { name: 'io.github.example/server', origin: 'registry', version: '1.2.0', configured: true, targets: ['claude', 'copilot'] },
        { name: 'fetch', origin: 'selfDefined', transport: 'stdio', detail: 'npx -y server-fetch', dev: true, settings: ['API_TOKEN'], configured: false, targets: [] },
        { name: 'from-package', origin: 'dependency', configured: true, targets: ['copilot'], requiredBy: ['acme/plugin'] },
        { name: 'leftover', origin: 'stale', configured: true, targets: [] }
      ] },
      global: { label: 'User', manifest: false, servers: [] }
    } });
    page.update();
    page.dom.window.dispatchEvent(new page.dom.window.MessageEvent('message', { data: { type: 'showSection', section: 'mcp' } }));
    const document = page.document;
    assert.equal(document.querySelector('#gallery-nav-mcp')!.getAttribute('aria-current'), 'page');
    assert.equal(document.querySelector('#gallery-nav-mcp .gallery-nav-count')!.textContent, '4');
    assert.equal(document.querySelector('.gallery-header h1')!.textContent, 'MCP servers');
    assert.equal(document.querySelector('.gallery-filter-panel, .gallery-filters'), null, 'Package filters are hidden');
    const browse = document.querySelector<HTMLButtonElement>('#mcp-browse')!;
    browse.dispatchEvent(new page.dom.window.MouseEvent('mouseenter'));
    const tooltip = document.querySelector<HTMLElement>('#apm-webview-tooltip')!;
    assert.equal(tooltip.textContent, 'Search MCP registry (may use network)');
    assert.equal(tooltip.hidden, false);
    assert.equal(browse.getAttribute('aria-describedby'), tooltip.id);
    browse.dispatchEvent(new page.dom.window.MouseEvent('mouseleave'));
    assert.deepEqual([...document.querySelectorAll('.marketplace-group .gallery-group-heading > span:first-child')].map(node => node.textContent),
      ['Project MCP servers', 'User MCP servers']);
    const row = (name: string) => document.getElementById(`mcp-project-${name}`)!;
    const actions = (name: string) => [...row(name).querySelectorAll<HTMLButtonElement>('.marketplace-actions button')];
    assert.match(row('io.github.example/server').textContent!, /Registry.*1\.2\.0.*Configured for: claude, copilot/);
    assert.equal(row('io.github.example/server').querySelector('.version')!.textContent, '1.2.0');
    assert.equal(row('io.github.example/server').querySelector('.version.badge'), null);
    assert.equal(row('fetch').querySelector('.version'), null, 'Servers without a version do not show one');
    assert.match(row('fetch').textContent!, /Self-defined.*stdio.*Dev.*Not installed.*npx -y server-fetch.*Settings: API_TOKEN/);
    assert.match(row('from-package').textContent!, /From a dependency.*Required by acme\/plugin/);
    assert.match(row('leftover').textContent!, /No longer declared/);
    const checks = ['Check server (may use network)', 'Test server (starts the server after confirmation)'];
    assert.deepEqual(actions('io.github.example/server').map(node => node.title), ['Registry details', 'Show in apm.yml', 'Remove', ...checks]);
    assert.deepEqual(actions('fetch').map(node => node.title), ['Show in apm.yml', 'Remove', ...checks]);
    assert.deepEqual(actions('from-package').map(node => node.title), checks);
    assert.deepEqual(actions('leftover').map(node => node.title), checks);
    assert.ok(actions('fetch').every(node => node.classList.contains('icon-button') && node.textContent === '' && node.querySelector('svg[aria-hidden="true"]')));
    for (const [label, action] of [
      ['Show registry details for io.github.example/server', 'details'], ['Show io.github.example/server in apm.yml', 'reveal'], ['Remove io.github.example/server', 'remove'],
      ['Check io.github.example/server', 'check'], ['Test io.github.example/server', 'test']
    ]) {
      actions('io.github.example/server').find(node => node.getAttribute('aria-label') === label)!.click();
      assert.equal(JSON.stringify(page.messages.at(-1)), JSON.stringify({ type: 'mcp', action, scope: 'project', name: 'io.github.example/server', projectKey: 'workspace:/project' }));
    }
    page.state.mcpConfig!.project!.servers[0].check = { status: 'failed', details: ['Missing environment variables: API_TOKEN.'] };
    page.state.mcpConfig!.project!.servers[0].test = { status: 'passed', details: ['Tools: example.'] };
    page.update();
    assert.match(row('io.github.example/server').textContent!, /Check: failed.*Test: passed.*Missing environment variables: API_TOKEN.*Tools: example/);
    for (const [id, message] of [
      ['mcp-add', { type: 'mcp', action: 'add' }], ['mcp-browse', { type: 'mcpSearch', action: 'open', projectKey: 'workspace:/project' }], ['mcp-registry', { type: 'mcp', action: 'registry' }],
      ['mcp-add-project', { type: 'mcp', action: 'add', scope: 'project', projectKey: 'workspace:/project' }], ['mcp-add-global', { type: 'mcp', action: 'add', scope: 'global' }],
      ['mcp-install-project', { type: 'mcp', action: 'install', scope: 'project', projectKey: 'workspace:/project' }]
    ] as const) {
      document.querySelector<HTMLButtonElement>(`#${id}`)!.click();
      assert.equal(JSON.stringify(page.messages.at(-1)), JSON.stringify(message), id);
    }
    assert.match(document.querySelector('#mcp-group-global')!.parentElement!.textContent!, /No user MCP servers/);
    assert.equal(document.querySelector('#mcp-install-global'), null, 'Install needs a manifest');

    page.state.mcpConfig = { ...page.state.mcpConfig!, global: { label: 'User', manifest: true, servers: [] } };
    page.update();
    assert.ok(document.querySelector('#mcp-install-global'), 'Install stays available after the last server disappears');

    page.state.mcpConfig = { ...page.state.mcpConfig!, global: { label: 'User', manifest: true, servers: [{ name: 'edited', origin: 'selfDefined', configured: true, targets: ['copilot'] }] } };
    page.update();
    assert.ok(document.querySelector('#mcp-install-global'), 'Install stays available so edited declarations can be reapplied');

    page.state.mcpConfig = { global: { label: 'User', manifest: true, lockfileError: 'The lockfile is invalid.', servers: [
      { name: 'unknown', origin: 'selfDefined', configured: null, targets: [] }
    ] } };
    page.update();
    assert.match(document.querySelector('#mcp-global-unknown')!.textContent!, /Status unknown/);
    assert.doesNotMatch(document.querySelector('#mcp-global-unknown')!.textContent!, /Not installed/);
    assert.match(document.querySelector('#mcp-group-global')!.parentElement!.textContent!, /apm\.lock\.yaml: The lockfile is invalid/);
    assert.ok(document.querySelector('#mcp-global-unknown .marketplace-actions button'));

    page.state.mcpConfig = { global: { label: 'User', manifest: true, servers: [], error: 'bad yaml', lockfileError: 'bad lockfile' } };
    page.update();
    assert.match(document.querySelector('#mcp-group-global')!.parentElement!.textContent!, /Could not read apm\.yml: bad yaml.*apm\.lock\.yaml: bad lockfile/);

    page.state.mcpConfig = { global: { label: 'User', manifest: true, servers: [], error: 'bad yaml' }, project: { label: 'project', manifest: false, servers: [] } };
    page.update();
    assert.equal(document.querySelector('#mcp-add-project'), null);
    assert.equal(document.querySelector('#mcp-add-global'), null);
    assert.match(document.querySelector('#mcp-group-project')!.parentElement!.textContent!, /has no apm\.yml yet/);
    assert.match(document.querySelector('#mcp-group-global')!.parentElement!.textContent!, /Could not read apm\.yml: bad yaml/);
    page.state.busy = true; page.update();
    assert.ok(document.querySelector<HTMLButtonElement>('#mcp-add')!.disabled);
  } finally { page.dom.window.close(); }
});

test('package browser shows MCP registry details in place without setting values', () => {
  const page = browser();
  try {
    const server = { name: 'io.github.example/server', origin: 'customRegistry', version: '1.2.0', configured: true, targets: ['copilot'], settings: ['API_KEY'] };
    Object.assign(page.state, { mode: 'gallery', gallery: true, browserSearch: '', mcpConfig: {
      project: { label: 'project', manifest: true, servers: [server] }, global: { label: 'User', manifest: true, servers: [] }
    } });
    page.update();
    page.dom.window.dispatchEvent(new page.dom.window.MessageEvent('message', { data: { type: 'showSection', section: 'mcp' } }));
    const document = page.document;
    const details = [...document.querySelectorAll<HTMLButtonElement>('#mcp-project-io\\.github\\.example\\/server .marketplace-actions button')][0];
    assert.equal(details.title, 'Registry details', 'Custom-registry servers offer registry details');
    details.click();
    assert.equal(JSON.stringify(page.messages.at(-1)), JSON.stringify({ type: 'mcp', action: 'details', scope: 'project', name: server.name, projectKey: 'workspace:/project' }));

    page.state.mcpDetail = { scope: 'project', projectKey: 'workspace:/project', name: server.name, version: '1.2.0', loading: true };
    page.update();
    assert.equal(document.querySelector('[data-page]')!.getAttribute('data-page'), 'details');
    assert.equal(document.activeElement?.id, 'gallery-back');
    assert.match(document.querySelector('#gallery-main')!.textContent!, /Loading registry details/);

    page.state.mcpDetail = { ...page.state.mcpDetail, loading: false, fetchedAt: '2025-01-01T00:00:00Z',
      registry: { url: 'https://registry.example', source: 'explicit' },
      server: { name: server.name, title: 'Example', description: 'Does things', version: '1.2.0', status: 'deprecated', isLatest: false,
        repositoryUrl: 'https://github.com/example/server',
        remotes: [{ type: 'streamable-http', url: 'https://mcp.example/', headers: [{ name: 'Authorization', required: true, secret: true }] }],
        packages: [{ registryType: 'npm', identifier: '@example/server', version: '1.2.0', transport: 'stdio', environmentVariables: [{ name: 'API_KEY', required: true, secret: true }], arguments: [] }] },
      readmeHtml: '<h1>Readme</h1>' };
    page.update();
    const main = document.querySelector('#gallery-main')!;
    assert.equal(main.querySelector('h1')!.textContent, 'Example');
    assert.match(main.textContent!, /Declared in.*project\/apm\.yml.*Installed.*Configured for copilot.*Settings.*API_KEY \(values are not shown\).*Registry.*https:\/\/registry\.example — declared on this server in apm\.yml/);
    assert.match(main.textContent!, /marks this server as deprecated/);
    assert.match(main.textContent!, /pins version 1\.2\.0; the registry has a newer version/);
    assert.match(main.textContent!, /Remote endpoints.*streamable-http.*https:\/\/mcp\.example\/.*Authorization.*Required.*Secret/);
    assert.match(main.textContent!, /Packages.*npm.*@example\/server@1\.2\.0.*Transport: stdio.*API_KEY/);
    assert.equal(main.querySelector('article.readme h1')!.textContent, 'Readme');
    const toolbar = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('#gallery-main .toolbar button')].find(node => node.textContent === text)!;
    for (const [text, message] of [
      ['Add to…', { type: 'mcp', action: 'add', name: server.name }],
      ['Show in apm.yml', { type: 'mcp', action: 'reveal', scope: 'project', name: server.name, projectKey: 'workspace:/project' }],
      ['Open APM report', { type: 'mcp', action: 'report', scope: 'project', name: server.name, projectKey: 'workspace:/project' }],
      ['Refresh details', { type: 'mcp', action: 'refreshDetails', scope: 'project', name: server.name, projectKey: 'workspace:/project' }]
    ] as const) {
      toolbar(text).click();
      assert.equal(JSON.stringify(page.messages.at(-1)), JSON.stringify(message), text);
    }
    main.querySelector<HTMLAnchorElement>('.toolbar a')!.click();
    assert.equal(JSON.stringify(page.messages.at(-1)), JSON.stringify({ type: 'external', url: 'https://github.com/example/server' }));

    page.state.mcpDetail.server = { ...page.state.mcpDetail.server!, repositoryUrl: 'javascript:alert(1)', websiteUrl: 'https://user:password@example.com' };
    page.update();
    assert.equal(document.querySelector('#gallery-main .toolbar a'), null);
    page.state.mcpDetail.server = { ...page.state.mcpDetail.server, repositoryUrl: 'https://github.com/example/server', websiteUrl: 'https://example.com/' };
    page.update();
    assert.equal(document.querySelectorAll('#gallery-main .toolbar a').length, 2);

    page.state.mcpConfig = { ...page.state.mcpConfig!, project: { label: 'project', manifest: true, servers: [] } };
    page.update();
    assert.match(document.querySelector('#gallery-main')!.textContent!, /no longer declared/);
    assert.ok(toolbar('Show in apm.yml').disabled && toolbar('Remove').disabled && !toolbar('Add to…').disabled);

    document.querySelector<HTMLButtonElement>('#gallery-back')!.click();
    assert.equal(JSON.stringify(page.messages.at(-1)), JSON.stringify({ type: 'back' }));
    document.querySelector<HTMLButtonElement>('#gallery-nav-installed')!.click();
    assert.equal(JSON.stringify(page.messages.at(-1)), JSON.stringify({ type: 'back' }), 'Leaving the section closes the detail page');
  } finally { page.dom.window.close(); }
});

test('registry discovery details work for undeclared servers without local-manifest actions', () => {
  const page = browser();
  try {
    Object.assign(page.state, {
      mode: 'gallery', gallery: true, browserSearch: '',
      scopes: [{ kind: 'workspace', label: 'project', path: '/project' }],
      scopeKey: 'workspace:/project',
      mcpConfig: { project: { label: 'project', manifest: true, servers: [] }, global: { label: 'User', manifest: false, servers: [] } },
      mcpDetail: {
        scope: 'project', projectKey: 'workspace:/project', name: 'io.github.example/unlisted', lookup: true, loading: false,
        registry: { url: 'https://registry.example', source: 'default' },
        server: { name: 'io.github.example/unlisted', remotes: [], packages: [] }
      }
    });
    page.update();
    page.dom.window.dispatchEvent(new page.dom.window.MessageEvent('message', { data: { type: 'showSection', section: 'mcp' } }));
    const document = page.document;
    const main = document.querySelector('#gallery-main')!;
    const button = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('#gallery-main .toolbar button')].find(node => node.textContent === text)!;
    assert.match(main.textContent!, /no matching registry declaration/);
    assert.equal(button('Add to…').disabled, false);
    assert.equal(button('Show in apm.yml').disabled, true);
    assert.equal(button('Remove').disabled, true);
    assert.equal(button('Open APM report').disabled, false);
    assert.equal(button('Refresh details').disabled, false);
    button('Open APM report').click();
    assert.equal(JSON.stringify(page.messages.at(-1)), JSON.stringify({ type: 'mcp', action: 'report', scope: 'project', name: 'io.github.example/unlisted', projectKey: 'workspace:/project' }));
    button('Refresh details').click();
    assert.equal(JSON.stringify(page.messages.at(-1)), JSON.stringify({ type: 'mcp', action: 'refreshDetails', scope: 'project', name: 'io.github.example/unlisted', projectKey: 'workspace:/project' }));

    page.state.mcpDetail = { ...page.state.mcpDetail!, registryChanged: true };
    page.update();
    assert.match(document.querySelector('#gallery-main')!.textContent!, /registry setting changed/);
    assert.equal(button('Add to…').disabled, true, 'Do not add from details loaded from a different registry');
    assert.equal(button('Refresh details').disabled, false);
  } finally { page.dom.window.close(); }
});

test('package browser searches the MCP registry in place and returns from details to results', () => {
  const page = browser();
  try {
    Object.assign(page.state, {
      mode: 'gallery', gallery: true, browserSearch: '',
      scopes: [{ kind: 'workspace', label: 'project', path: '/project' }], scopeKey: 'workspace:/project',
      mcpConfig: { project: { label: 'project', manifest: true, servers: [] }, global: { label: 'User', manifest: false, servers: [] } }
    });
    page.update();
    page.dom.window.dispatchEvent(new page.dom.window.MessageEvent('message', { data: { type: 'showSection', section: 'mcp' } }));
    const document = page.document;
    const message = () => JSON.stringify(page.messages.at(-1));
    page.state.mcpSearch = { scope: 'project', projectKey: 'workspace:/project', query: '', results: [], more: false, loading: true };
    page.update();
    assert.equal(document.querySelector('[data-page]')!.getAttribute('data-page'), 'search');
    assert.equal(document.activeElement?.id, 'mcp-search-input', 'Opening search focuses its input');
    assert.match(document.querySelector('#gallery-main')!.textContent!, /Searching the MCP registry/);
    assert.equal(document.querySelector<HTMLButtonElement>('#mcp-search-refresh')!.disabled, true, 'Wait for the initial page before refreshing');

    const input = document.querySelector<HTMLInputElement>('#mcp-search-input')!;
    input.value = '--registry'; input.dispatchEvent(new page.dom.window.Event('input'));
    assert.equal(document.querySelector<HTMLButtonElement>('#mcp-search-submit')!.disabled, true, 'Reject flag-like queries');
    input.value = ' issues '; input.dispatchEvent(new page.dom.window.Event('input'));
    input.dispatchEvent(new page.dom.window.KeyboardEvent('keydown', { key: 'Enter' }));
    assert.equal(message(), JSON.stringify({ type: 'mcpSearch', action: 'search', query: 'issues', projectKey: 'workspace:/project' }));

    page.state.mcpSearch = { ...page.state.mcpSearch, query: 'issues', loading: false, more: true, fetchedAt: '2025-01-01T00:00:00Z',
      registry: { url: 'https://registry.example', source: 'config' },
      results: [
        { name: 'io.example/issues', title: 'Issues', description: 'Tracks issues', version: '1.0.0', status: 'deprecated', remotes: ['streamable-http'], packages: ['npm'] },
        { name: 'io.example/other', remotes: [], packages: [] }
      ] };
    page.update();
    const main = document.querySelector('#gallery-main')!;
    assert.match(main.textContent!, /Registry.*https:\/\/registry\.example — from APM config.*Retrieved/);
    assert.match(main.textContent!, /Results for "issues"\s*2/);
    assert.match(main.textContent!, /2 loaded/);
    const result = document.getElementById('mcp-result-io.example/issues')!.closest('li')!;
    assert.match(result.textContent!, /io\.example\/issues.*deprecated.*streamable-http.*npm.*1\.0\.0.*Issues.*Tracks issues/);
    assert.equal(result.querySelector('.version')!.textContent, '1.0.0');
    assert.deepEqual([...result.querySelectorAll('.badge')].map(node => node.textContent), ['deprecated', 'streamable-http', 'npm']);
    assert.equal(document.getElementById('mcp-result-io.example/other')!.closest('li')!.querySelector('.version'), null);
    document.querySelector<HTMLButtonElement>('#mcp-search-more')!.click();
    assert.equal(message(), JSON.stringify({ type: 'mcpSearch', action: 'more', projectKey: 'workspace:/project' }));
    document.querySelector<HTMLButtonElement>('#mcp-search-refresh')!.click();
    assert.equal(message(), JSON.stringify({ type: 'mcpSearch', action: 'refresh', projectKey: 'workspace:/project' }));
    document.querySelector<HTMLButtonElement>('#mcp-search-report')!.click();
    assert.equal(message(), JSON.stringify({ type: 'mcpSearch', action: 'report', query: 'issues', projectKey: 'workspace:/project' }));

    document.getElementById('mcp-result-io.example/issues')!.click();
    assert.equal(message(), JSON.stringify({ type: 'mcp', action: 'lookup', scope: 'project', name: 'io.example/issues', projectKey: 'workspace:/project' }));
    page.state.mcpDetail = { scope: 'project', projectKey: 'workspace:/project', name: 'io.example/issues', lookup: true, loading: true };
    page.update();
    assert.equal(document.querySelector<HTMLButtonElement>('#gallery-back')!.title, 'Back to search results');
    page.state.mcpDetail = undefined;
    page.update();
    assert.equal(document.activeElement?.id, 'mcp-result-io.example/issues', 'Returning from details focuses the opened result');

    page.state.mcpSearch = { ...page.state.mcpSearch, limited: true, more: false };
    page.update();
    assert.match(document.querySelector('#gallery-main')!.textContent!, /500-result limit was reached/);
    assert.equal(document.querySelector('#mcp-search-more'), null);

    page.state.mcpSearch = { ...page.state.mcpSearch, limited: false, more: true, registryChanged: true };
    page.update();
    assert.match(document.querySelector('#gallery-main')!.textContent!, /registry setting changed after these results loaded/);
    assert.equal(document.querySelector<HTMLButtonElement>('#mcp-search-more')!.disabled, true, 'Do not continue a search from another registry');

    page.state.mcpSearch = { ...page.state.mcpSearch, registryChanged: false, results: [], more: false, error: 'HTTP 503' };
    page.update();
    assert.match(document.querySelector('#gallery-main')!.textContent!, /Could not search the MCP registry: HTTP 503/);
    assert.doesNotMatch(document.querySelector('#gallery-main')!.textContent!, /No registry servers match/);
    const retrySearch = document.querySelector<HTMLButtonElement>('#mcp-search-retry')!;
    retrySearch.focus();
    retrySearch.click();
    assert.equal(message(), JSON.stringify({ type: 'mcpSearch', action: 'refresh', projectKey: 'workspace:/project' }));
    assert.equal(document.activeElement?.id, 'mcp-search-input', 'Move focus before removing a focused retry button');
    const report = document.querySelector<HTMLButtonElement>('#mcp-search-report')!;
    report.focus();
    retrySearch.click();
    assert.equal(document.activeElement?.id, 'mcp-search-report', 'Do not steal focus from another control');

    page.state.mcpSearch = { ...page.state.mcpSearch, results: [{ name: 'io.example/kept', remotes: [], packages: [] }], more: true };
    page.update();
    assert.match(document.querySelector('#gallery-main')!.textContent!, /Could not load more MCP registry results: HTTP 503/);
    assert.ok(document.getElementById('mcp-result-io.example/kept'), 'Keep earlier results on a continuation error');
    assert.equal(document.querySelector('#mcp-search-more')!.textContent, 'Retry loading more');
    document.querySelector<HTMLButtonElement>('#mcp-search-more')!.click();
    assert.equal(message(), JSON.stringify({ type: 'mcpSearch', action: 'more', projectKey: 'workspace:/project' }));

    document.querySelector<HTMLButtonElement>('#gallery-back')!.click();
    assert.equal(message(), JSON.stringify({ type: 'back' }));
    document.querySelector<HTMLButtonElement>('#gallery-nav-installed')!.click();
    assert.equal(message(), JSON.stringify({ type: 'mcpSearch', action: 'close' }), 'Leaving the section closes search and details');
  } finally { page.dom.window.close(); }
});

test('MCP search preserves its scope across global and stale project actions', () => {
  const page = browser();
  try {
    Object.assign(page.state, {
      mode: 'gallery', gallery: true, browserSearch: '',
      scopes: [
        { kind: 'workspace', label: 'project', path: '/project' },
        { kind: 'workspace', label: 'other', path: '/other' }
      ],
      scopeKey: 'workspace:/project',
      mcpConfig: { project: { label: 'project', manifest: true, servers: [] }, global: { label: 'User', manifest: false, servers: [] } },
      mcpSearch: {
        scope: 'global', query: 'issues', results: [{ name: 'io.example/issues', remotes: [], packages: [] }],
        more: true, loading: false
      }
    });
    page.update();
    page.dom.window.dispatchEvent(new page.dom.window.MessageEvent('message', { data: { type: 'showSection', section: 'mcp' } }));
    const document = page.document;
    const message = () => JSON.stringify(page.messages.at(-1));
    assert.doesNotMatch(document.querySelector('#gallery-main')!.textContent!, /selected project changed/);
    assert.equal((document.getElementById('mcp-result-io.example/issues') as HTMLButtonElement).disabled, false);
    document.getElementById('mcp-result-io.example/issues')!.click();
    assert.equal(message(), JSON.stringify({ type: 'mcp', action: 'lookup', scope: 'global', name: 'io.example/issues' }));
    document.querySelector<HTMLButtonElement>('#mcp-search-more')!.click();
    assert.equal(message(), JSON.stringify({ type: 'mcpSearch', action: 'more' }));
    document.querySelector<HTMLButtonElement>('#mcp-search-refresh')!.click();
    assert.equal(message(), JSON.stringify({ type: 'mcpSearch', action: 'refresh' }));
    document.querySelector<HTMLButtonElement>('#mcp-search-report')!.click();
    assert.equal(message(), JSON.stringify({ type: 'mcpSearch', action: 'report', query: 'issues' }));

    page.state.mcpSearch = {
      scope: 'project', projectKey: 'workspace:/project', query: 'issues',
      results: [{ name: 'io.example/issues', remotes: [], packages: [] }], more: true, loading: false
    };
    page.state.scopeKey = 'workspace:/other';
    page.update();
    assert.match(document.querySelector('#gallery-main')!.textContent!, /selected project changed/);
    assert.equal(document.querySelector<HTMLButtonElement>('#mcp-search-more')!.disabled, true);
    document.querySelector<HTMLButtonElement>('#mcp-search-refresh')!.click();
    assert.equal(message(), JSON.stringify({ type: 'mcpSearch', action: 'refresh', projectKey: 'workspace:/project' }));
    document.querySelector<HTMLButtonElement>('#mcp-search-report')!.click();
    assert.equal(message(), JSON.stringify({ type: 'mcpSearch', action: 'report', query: 'issues', projectKey: 'workspace:/project' }));
    const input = document.querySelector<HTMLInputElement>('#mcp-search-input')!;
    input.value = 'new query';
    input.dispatchEvent(new page.dom.window.Event('input'));
    document.querySelector<HTMLButtonElement>('#mcp-search-submit')!.click();
    assert.equal(message(), JSON.stringify({ type: 'mcpSearch', action: 'search', query: 'new query', projectKey: 'workspace:/other' }));
  } finally { page.dom.window.close(); }
});

test('MCP registry results mark only known declarations in the matching project and global manifests', () => {
  const page = browser();
  try {
    const row = (name: string, origin: 'registry' | 'customRegistry' | 'selfDefined' | 'dependency' | 'stale') =>
      ({ name, origin, configured: false, targets: [] });
    Object.assign(page.state, {
      mode: 'gallery', gallery: true, browserSearch: '',
      scopes: [{ kind: 'workspace', label: 'project', path: '/project' }, { kind: 'workspace', label: 'other', path: '/other' }],
      scopeKey: 'workspace:/project',
      mcpConfig: {
        project: { label: 'project', manifest: true, servers: [row('server', 'selfDefined'), row('dependency', 'dependency'), row('stale', 'stale')] },
        global: { label: 'User', manifest: true, servers: [row('server', 'customRegistry'), row('global', 'registry')] }
      },
      mcpSearch: {
        scope: 'project', projectKey: 'workspace:/project', query: '',
        results: ['server', 'dependency', 'stale', 'global'].map(name => ({ name, remotes: [], packages: [] })),
        more: false, loading: false
      }
    });
    page.update();
    page.dom.window.dispatchEvent(new page.dom.window.MessageEvent('message', { data: { type: 'showSection', section: 'mcp' } }));
    const tags = (name: string) => [...page.document.getElementById(`mcp-result-${name}`)!.closest('li')!.querySelectorAll('.badge')].map(tag => tag.textContent);
    assert.deepEqual(tags('server'), ['Declared: Project', 'Declared: User']);
    assert.deepEqual(tags('global'), ['Declared: User']);
    assert.deepEqual(tags('dependency'), []);
    assert.deepEqual(tags('stale'), []);
    page.state.scopeKey = 'workspace:/other';
    page.update();
    assert.deepEqual(tags('server'), ['Declared: User'], 'A changed project must not be attributed to the old search');
    page.state.mcpConfig!.global.error = 'Could not read manifest';
    page.update();
    assert.deepEqual(tags('global'), [], 'Do not claim declarations from an unreadable manifest');
  } finally { page.dom.window.close(); }
});

test('MCP search filters only loaded results and retains filters across pagination and details', () => {
  const page = browser();
  try {
    Object.assign(page.state, {
      mode: 'gallery', gallery: true, browserSearch: '',
      mcpConfig: { project: { label: 'project', manifest: true, servers: [] }, global: { label: 'User', manifest: false, servers: [] } },
      mcpSearch: {
        scope: 'project', projectKey: 'workspace:/project', query: 'servers', more: true, loading: false,
        results: [
          { name: 'local', remotes: [], packages: ['npm'], transports: ['stdio'] },
          { name: 'remote', remotes: ['streamable-http'], packages: [] },
          { name: 'both', remotes: ['streamable-http'], packages: ['oci'], transports: ['streamable-http', 'stdio'] }
        ]
      }
    });
    page.update();
    page.dom.window.dispatchEvent(new page.dom.window.MessageEvent('message', { data: { type: 'showSection', section: 'mcp' } }));
    const document = page.document;
    const choose = (id: string, value: string) => {
      const select = document.querySelector<HTMLSelectElement>(id)!;
      select.focus(); select.value = value; select.dispatchEvent(new page.dom.window.Event('change'));
      assert.equal(document.activeElement?.id, id.slice(1));
    };
    const names = () => [...document.querySelectorAll('.mcp-row .marketplace-name')].map(node => node.textContent);
    const messages = page.messages.length;
    choose('#mcp-filter-transport', 'stdio');
    assert.deepEqual(names(), ['local', 'both']);
    assert.match(document.querySelector('#gallery-main')!.textContent!, /2 of 3 loaded/);
    assert.match(document.querySelector('#mcp-search-status')!.textContent!, /2 of 3 loaded MCP servers match filters/);
    choose('#mcp-filter-package', 'npm');
    assert.deepEqual(names(), ['local']);
    choose('#mcp-filter-package', 'oci');
    assert.deepEqual(names(), ['both']);
    choose('#mcp-filter-transport', 'streamable-http');
    choose('#mcp-filter-package', 'npm');
    assert.deepEqual(names(), []);
    assert.match(document.querySelector('#gallery-main')!.textContent!, /No loaded results match these filters/);
    assert.equal(page.messages.length, messages, 'Local filters must not send requests to the host');

    page.state.mcpSearch!.results.push({ name: 'new', remotes: ['streamable-http'], packages: ['npm'] });
    page.update();
    assert.deepEqual(names(), ['new'], 'New pages are filtered using the current selections');
    document.getElementById('mcp-result-new')!.click();
    page.state.mcpDetail = { scope: 'project', projectKey: 'workspace:/project', name: 'new', lookup: true, loading: true };
    page.update();
    page.state.mcpDetail = undefined;
    page.update();
    assert.deepEqual(names(), ['new'], 'Returning from details preserves the filters');
    assert.equal((document.querySelector('#mcp-filter-transport') as HTMLSelectElement).value, 'streamable-http');
    page.state.mcpSearch = { ...page.state.mcpSearch!, query: 'another' };
    page.update();
    assert.equal((document.querySelector('#mcp-filter-transport') as HTMLSelectElement).value, '');
    assert.equal((document.querySelector('#mcp-filter-package') as HTMLSelectElement).value, '');
    assert.equal(names().length, 4, 'A new query resets local filters');
  } finally { page.dom.window.close(); }
});

test('management pages expose workspace selection without changing header add destinations', () => {
  const page = browser();
  try {
    page.state.mode = 'gallery'; page.state.gallery = true;
    page.state.scopes = [
      { kind: 'workspace', label: 'project', path: '/project' },
      { kind: 'workspace', label: 'project', path: '/other' },
      { kind: 'global', label: 'User', path: '/user/.apm' }
    ];
    page.state.scopeKey = 'global:/user/.apm'; page.state.browserSearch = '@scope:user';
    page.state.marketplaceConfig = { user: [], project: { label: 'project', manifest: true, entries: [] } };
    page.state.mcpConfig = { global: { label: 'User', manifest: false, servers: [] }, project: { label: 'project', manifest: true, servers: [] } };
    page.update();
    for (const section of ['marketplaces', 'mcp'] as const) {
      page.dom.window.dispatchEvent(new page.dom.window.MessageEvent('message', { data: { type: 'showSection', section } }));
      const select = page.document.querySelector<HTMLSelectElement>('#gallery-workspace')!;
      assert.ok(select.closest('label')?.textContent?.includes('Project folder'));
      assert.equal(select.value, 'workspace:/project');
      assert.deepEqual([...select.options].map(option => option.textContent), ['project (/project)', 'project (/other)']);
      select.value = 'workspace:/other';
      select.dispatchEvent(new page.dom.window.Event('change'));
      assert.equal(JSON.stringify(page.messages.at(-1)), JSON.stringify({ type: 'scope', key: 'workspace:/other' }));
      page.document.querySelector<HTMLButtonElement>(section === 'mcp' ? '#mcp-add' : '#marketplace-add')!.click();
      assert.equal(JSON.stringify(page.messages.at(-1)), JSON.stringify({ type: section === 'mcp' ? 'mcp' : 'marketplace', action: 'add' }));
    }
    page.state.busy = true; page.update();
    assert.ok(page.document.querySelector<HTMLSelectElement>('#gallery-workspace')!.disabled);
    page.state.busy = false; page.state.mcpConfig = undefined; page.update();
    assert.match(page.document.body.textContent!, /Could not load MCP servers/);
  } finally { page.dom.window.close(); }
});

test('package browser groups cards by marketplace, filters in place and opens details with a back button', () => {
  const page = browser();
  try {
    page.state.installed.push({ id: 'direct::tool', name: 'tool', marketplace: '', version: '3.0.0', installed: true, description: 'Direct install',
      scope: { kind: 'global', path: '/home/.apm', label: 'User' } });
    page.state.scopes.push({ kind: 'global', path: '/home/.apm', label: 'User' });
    Object.assign(page.state, { mode: 'gallery', gallery: true, browserSearch: '' });
    page.update();
    const root = page.document.querySelector<HTMLElement>('#app')!;
    assert.equal(root.className, 'gallery');
    assert.deepEqual([...page.document.querySelectorAll('.gallery-nav-item')].map(item =>
      [item.querySelector('.gallery-nav-label')?.textContent, item.querySelector('.gallery-nav-count')?.textContent]),
    [['Catalog', '2'], ['Installed', '2'], ['Updates', '1'], ['Dependencies', '2'], ['Marketplaces', '0'], ['MCP servers', '0']]);
    assert.equal(page.document.querySelector('#gallery-nav-catalog')!.getAttribute('aria-current'), 'page');
    assert.equal(page.document.querySelector('.gallery-header h1')!.textContent, 'Browse packages');
    assert.deepEqual([...page.document.querySelectorAll('.gallery-group-heading > span:first-child')].map(node => node.textContent), ['one', 'two']);
    assert.equal(page.document.querySelector('.gallery-main img'), null, 'Packages have no icons');

    page.document.querySelector<HTMLButtonElement>('#gallery-nav-catalog')!.focus();
    const press = (key: string) => page.document.activeElement?.dispatchEvent(new page.dom.window.KeyboardEvent('keydown', { key, bubbles: true }));
    press('ArrowDown');
    assert.equal(page.document.activeElement?.id, 'gallery-nav-installed');
    press('End');
    assert.equal(page.document.activeElement?.id, 'gallery-nav-mcp');
    press('ArrowUp');
    assert.equal(page.document.activeElement?.id, 'gallery-nav-marketplaces');
    press('Home');
    assert.equal(page.document.activeElement?.id, 'gallery-nav-catalog');

    page.document.querySelector<HTMLButtonElement>('#gallery-nav-installed')!.click();
    assert.equal(page.document.querySelector('.gallery-header h1')!.textContent, 'Installed packages');
    const galleryInstall = page.document.querySelector<HTMLButtonElement>('#gallery-install-plugin');
    assert.equal(galleryInstall?.title, 'Install plugin');
    assert.ok(galleryInstall?.querySelector('svg'));
    galleryInstall!.click();
    assert.equal(JSON.stringify(page.messages.at(-1)), '{"type":"install"}');
    const headings = (selector: string) => [...page.document.querySelectorAll(`${selector} > span:first-child`)].map(node => node.textContent);
    assert.deepEqual(headings('h2.gallery-group-heading'), ['Project packages', 'User packages']);
    assert.deepEqual(headings('#gallery-scope-group-project ~ .gallery-subgroup h3'), ['one']);
    assert.deepEqual(headings('#gallery-scope-group-global ~ .gallery-subgroup h3'), ['Other sources']);
    assert.match(page.document.querySelector('#gallery-scope-group-global ~ .gallery-subgroup .package-card')!.textContent!, /tool.*3\.0\.0.*Direct install/);
    page.document.querySelector<HTMLButtonElement>('#gallery-install-project')!.click();
    assert.equal(JSON.stringify(page.messages.at(-1)), '{"type":"install","scopeKey":"workspace:/project"}');
    page.document.querySelector<HTMLButtonElement>('#gallery-install-global')!.click();
    assert.equal(JSON.stringify(page.messages.at(-1)), '{"type":"install","scopeKey":"global:/home/.apm"}');
    page.state.browserSearch = '@scope:user'; page.update();
    assert.deepEqual(headings('h2.gallery-group-heading'), ['Project packages', 'User packages'], 'The gallery ignores the sidebar scope filter');
    assert.equal(page.document.querySelector<HTMLInputElement>('#search')!.value, '');
    page.state.browserSearch = ''; page.state.loading = ['installed', 'updates']; page.update();
    assert.ok(page.document.querySelector('#gallery-scope-group-global ~ .gallery-subgroup .package-card'), 'Cached cards stay visible while refreshing');
    page.state.loading = undefined; page.update();
    page.document.querySelector<HTMLButtonElement>('#gallery-nav-updates')!.click();
    assert.deepEqual(headings('h2.gallery-group-heading'), ['Project updates', 'User updates']);
    const globalUpdates = () => page.document.querySelector('#gallery-scope-group-global')!.parentElement!.textContent!;
    assert.match(globalUpdates(), /All installed packages are up to date/);
    const globalItem = page.state.installed.find(item => item.scope?.kind === 'global')!;
    globalItem.updateStatus = 'failed'; page.update();
    assert.match(globalUpdates(), /some packages could not be checked/, 'A failed check is not reported as up to date');
    globalItem.updateStatus = undefined; page.state.errors = ['Updates: project: offline']; page.update();
    assert.match(globalUpdates(), /All installed packages are up to date/, 'Another scope\'s update error does not affect this group');
    page.state.errors = ['Updates: User: offline']; page.update();
    assert.match(globalUpdates(), /Could not check for updates/);
    globalItem.updateStatus = 'current';
    const projectItem = page.state.installed.find(item => item.scope?.kind === 'workspace') ?? page.state.installed[0];
    projectItem.updateStatus = 'current';
    page.state.errors = ['Updates: project: offline']; page.update();
    assert.deepEqual(headings('h2.gallery-group-heading'), ['Project updates', 'User updates'], 'All-current results keep both scope groups');
    assert.match(page.document.querySelector('#gallery-scope-group-project')!.parentElement!.textContent!, /Could not check for updates/);
    assert.match(globalUpdates(), /All installed packages are up to date/);
    page.state.errors = [];
    projectItem.updateStatus = 'outdated';
    page.update();
    page.state.actionResult = { action: 'update', title: 'Update all packages — project', status: 'running', command: 'apm update' }; page.update();
    assert.match(page.document.querySelector('.gallery .action-result, .action-result')!.textContent!, /Update all packages — project.*Running/);
    page.document.querySelector<HTMLButtonElement>('.action-result button')!.click();
    assert.equal(JSON.stringify(page.messages.at(-1)), '{"type":"cancel"}');
    page.state.actionResult = undefined; page.update();
    page.messages.length = 0;
    assert.ok(page.document.querySelector<HTMLButtonElement>('#gallery-update-global')!.disabled, 'Nothing to update globally');
    page.document.querySelector<HTMLButtonElement>('#gallery-update-project')!.click();
    assert.equal(JSON.stringify(page.messages.at(-1)), '{"type":"updateAll","scopeKey":"workspace:/project"}');
    page.document.querySelector<HTMLButtonElement>('#gallery-nav-catalog')!.click();

    assert.equal(page.document.querySelector('.filter-button'), null, 'The gallery exposes filters instead of a funnel menu');
    page.document.querySelector<HTMLInputElement>('#gallery-marketplace input[value="two"]')!.click();
    assert.equal(JSON.stringify(page.messages.at(-1)), '{"type":"filters","search":"@marketplace:two"}');
    assert.deepEqual([...page.document.querySelectorAll('.package-card strong')].map(node => node.textContent), ['sample']);
    page.state.browserSearch = '@marketplace:two'; page.update();
    assert.equal(page.document.querySelector<HTMLInputElement>('#gallery-marketplace input:checked')!.value, 'two');

    const card = page.document.querySelector<HTMLButtonElement>('.package-card')!;
    const cardId = card.id;
    card.click();
    assert.equal(JSON.stringify(page.messages.at(-1)), '{"type":"details","id":"two::sample"}');
    Object.assign(page.state, { mode: 'details', item: page.state.catalog[1] });
    page.update();
    assert.equal(root.dataset.page, 'details');
    assert.ok(page.document.querySelector('.gallery-nav'), 'Details keep the section navigation');
    assert.equal(page.document.querySelector('.gallery-filters'), null, 'List filters do not interfere with package details');
    assert.equal(page.document.querySelector('#gallery-nav-catalog')!.getAttribute('aria-current'), null);
    const back = page.document.querySelector<HTMLButtonElement>('#gallery-back')!;
    assert.equal(page.document.activeElement, back);
    back.click();
    assert.equal(JSON.stringify(page.messages.at(-1)), '{"type":"back"}');
    page.state.actionResult = { action: 'install', title: 'Install sample', status: 'running', command: 'apm install sample' };
    page.update();
    assert.equal(page.document.querySelector<HTMLButtonElement>('#gallery-back')!.disabled, true);

    Object.assign(page.state, { mode: 'gallery', item: undefined, actionResult: undefined });
    page.update();
    assert.equal(root.dataset.page, 'list');
    assert.equal(page.document.activeElement?.id, cardId, 'Returning restores focus to the opened card');
  } finally { page.dom.window.close(); }
});

test('gallery filter panel and ordering combine with text and stay synchronized with shared search', () => {
  const page = browser();
  try {
    const workspace = page.state.scopes[0], global = { kind: 'global' as const, path: '/home/.apm', label: 'User' };
    const item = page.state.installed[0];
    const installed = [
      { ...item, id: 'one::alpha', name: 'alpha', scope: workspace, direct: true, description: 'shared helper' },
      { ...item, id: 'one::zulu', name: 'zulu', scope: workspace, direct: false, description: 'shared helper' },
      { ...item, id: 'one::global', name: 'global', scope: global, description: 'shared helper' },
      { ...item, id: 'two::beta', name: 'beta', marketplace: 'two', scope: workspace, description: 'shared helper' }
    ];
    Object.assign(page.state, { mode: 'gallery', gallery: true, scopes: [workspace, global], installed,
      catalog: withInstallations(installed.map(entry => ({ ...entry, scope: undefined, installed: false })), installed), browserSearch: 'helper' });
    page.update();
    const names = () => [...page.document.querySelectorAll('.package-card strong')].map(node => node.textContent);
    const check = (key: string, value: string) => page.document.querySelector<HTMLInputElement>(`#gallery-${key} input[value="${value}"]`)!.click();
    const order = () => page.document.querySelector<HTMLInputElement>('#gallery-sort input:checked')!.value;
    assert.equal(page.document.querySelector('#gallery-scope'), null);
    check('marketplace', 'one'); check('sort', 'name-desc');
    assert.deepEqual(names(), ['zulu', 'global', 'alpha']);
    assert.equal(JSON.stringify(page.messages.at(-1)), '{"type":"filters","search":"helper @marketplace:one @sort:name-desc"}');
    assert.equal(page.document.querySelector('#gallery-nav-catalog .gallery-nav-count')!.textContent, '3');
    for (const section of ['installed', 'updates', 'dependencies']) {
      page.document.querySelector<HTMLButtonElement>(`#gallery-nav-${section}`)!.click();
      assert.equal(page.document.querySelectorAll('.package-card').length, 3);
      assert.equal(order(), 'name-desc');
    }
    page.document.querySelector<HTMLButtonElement>('#dependency-view-tree')!.click();
    assert.equal(page.document.querySelectorAll('#gallery-sort input:disabled').length, 3);
    const messageCount = page.messages.length;
    check('sort', 'name');
    assert.equal(page.messages.length, messageCount);
    assert.equal(order(), 'name-desc');
    page.document.querySelector<HTMLButtonElement>('#dependency-view-list')!.click();
    assert.equal(page.document.querySelectorAll('#gallery-sort input:disabled').length, 0);

    page.state.browserSearch = 'helper @scope:user @sort:marketplace';
    page.update();
    assert.equal(page.document.querySelector<HTMLInputElement>('#search')!.value, 'helper @sort:marketplace');
    assert.equal(page.document.querySelector<HTMLInputElement>('#gallery-marketplace input:checked')!.value, '');
    assert.equal(order(), 'marketplace');
    assert.deepEqual(names(), ['alpha', 'zulu', 'global', 'beta']);
    page.document.querySelector<HTMLButtonElement>('#gallery-nav-catalog')!.click();
    check('sort', 'name');
    assert.deepEqual(names(), ['alpha', 'global', 'zulu', 'beta']);
    assert.equal(JSON.stringify(page.messages.at(-1)), '{"type":"filters","search":"helper"}');

    const input = page.document.querySelector<HTMLInputElement>('#search')!;
    input.value = 'helper @marketplace:"missing alias" @sort:name-desc'; input.dispatchEvent(new page.dom.window.Event('input'));
    assert.equal(page.document.querySelector<HTMLInputElement>('#gallery-marketplace input:checked')!.value, 'missing alias');
    assert.equal(order(), 'name-desc');
    check('marketplace', '');
    assert.equal(JSON.stringify(page.messages.at(-1)), '{"type":"filters","search":"helper @sort:name-desc"}');
    page.document.querySelector<HTMLButtonElement>('[aria-label="Clear search and filters"]')!.click();
    assert.equal(order(), 'name');
    assert.equal((page.saved() as { search: string }).search, '');
    assert.ok(page.messages.every(message => message.type === 'ready' || message.type === 'filters'), 'Filtering and sorting never run APM');
  } finally { page.dom.window.close(); }
});

test('gallery filter panel keeps workspace selection without a scope filter', () => {
  const page = browser();
  try {
    const other = { kind: 'workspace' as const, path: '/other', label: 'Other project' };
    Object.assign(page.state, { mode: 'gallery', gallery: true, browserSearch: '@scope:project' });
    page.state.scopes.push(other);
    page.update();
    const select = page.document.querySelector<HTMLSelectElement>('#gallery-workspace')!;
    assert.equal(select.value, 'workspace:/project');
    select.value = 'workspace:/other'; select.dispatchEvent(new page.dom.window.Event('change'));
    assert.equal(JSON.stringify(page.messages.at(-1)), '{"type":"scope","key":"workspace:/other"}');
    page.state.scopeKey = 'workspace:/other'; page.update();
    assert.equal(page.document.querySelector<HTMLSelectElement>('#gallery-workspace')!.value, 'workspace:/other');
    assert.equal(page.document.querySelector('#gallery-scope'), null);

    Object.assign(page.state, { scopes: [{ kind: 'global', path: '/home/.apm', label: 'User' }], scopeKey: 'global:/home/.apm', browserSearch: '' });
    page.update();
    assert.equal(page.document.querySelector('#gallery-workspace'), null);
    assert.equal(page.document.querySelector('#gallery-scope'), null);
    page.state.trusted = false; page.update();
    assert.equal(page.document.querySelector('.gallery-filters'), null);
  } finally { page.dom.window.close(); }
});

test('package browser dependencies page lists parents and loads an accessible tree only on request', () => {
  const page = browser();
  try {
    const workspace = page.state.scopes[0], global = { kind: 'global' as const, path: '/home/.apm', label: 'User' };
    const parent = { id: 'one::parent', name: 'parent', marketplace: 'one', version: '1.0.0', installed: true, direct: true, scope: workspace,
      metadata: { lockIdentity: 'team/parent' } };
    const child = { id: 'two::child', name: 'child', marketplace: 'two', version: '2.0.0', installed: true, direct: false, scope: workspace,
      description: 'Shared helper', requiredBy: [{ name: 'parent', id: parent.id }, { name: 'team/missing' }], metadata: { lockIdentity: 'team/child' } };
    Object.assign(page.state, { mode: 'gallery', gallery: true, browserSearch: '', scopes: [workspace, global], installed: [parent, child] });
    page.update();
    const messages = () => page.messages.map(message => JSON.stringify(message));
    page.document.querySelector<HTMLButtonElement>('#gallery-nav-dependencies')!.click();
    assert.equal(page.document.querySelector('.gallery-header h1')!.textContent, 'Dependencies');
    assert.deepEqual([...page.document.querySelectorAll('.gallery-group-heading > span:first-child')].map(node => node.textContent),
      ['Direct dependencies', 'Transitive dependencies']);
    assert.equal(page.document.querySelector('#card-transitive-workspace\\:\\/project-two\\:\\:child .required-by')?.textContent, 'Required by parent, team/missing');

    page.document.querySelector<HTMLButtonElement>('#dependency-view-tree')!.click();
    assert.equal(page.document.querySelector('#dependency-view-tree')!.getAttribute('aria-pressed'), 'true');
    assert.equal(page.document.querySelector('[role="tree"]'), null);
    assert.ok(!messages().some(message => message.includes('dependencyTree')), 'Choosing the tree view does not run APM');
    assert.deepEqual([...page.document.querySelectorAll<HTMLOptionElement>('#dependency-tree-scope option')].map(option => option.textContent), ['Project', 'User']);
    page.document.querySelector<HTMLButtonElement>('#dependency-tree-load')!.click();
    assert.equal(messages().at(-1), '{"type":"dependencyTree","scopeKey":"workspace:/project"}');

    page.state.dependencyTrees = { 'workspace:/project': { loading: true } }; page.update();
    assert.equal(page.document.querySelector<HTMLButtonElement>('#dependency-tree-load')!.disabled, true);
    assert.match(page.document.querySelector('[role="status"]')!.textContent!, /Loading dependency tree/);
    const packageNode = (key: string, version: string, children: DependencyTreeNode[] = [], note?: DependencyTreeNode['note']): DependencyTreeNode =>
      ({ label: `${key}@${version}`, packageName: key, version, ...(note ? { note } : {}), children });
    page.state.dependencyTrees = { 'workspace:/project': { root: { label: 'project (local)', children: [
      packageNode('team/parent', '1.0.0', [packageNode('team/child', '2.0.0', [packageNode('team/parent', '1.0.0', [], 'circular')]), { label: '16 skills', children: [] }])
    ] } } };
    page.update();
    const items = () => [...page.document.querySelectorAll<HTMLElement>('[role="treeitem"]')];
    assert.deepEqual(items().map(item => [item.getAttribute('aria-level'), item.getAttribute('aria-label')]),
      [['1', 'parent, 1.0.0'], ['2', 'child, 2.0.0'], ['3', 'parent, 1.0.0, Circular'], ['2', '16 skills']]);
    assert.equal(items()[0].getAttribute('aria-expanded'), 'true');
    assert.equal(items()[0].querySelector('.dependency-key')?.textContent, 'team/parent');
    assert.deepEqual(items().map(item => item.tabIndex), [0, -1, -1, -1]);
    const key = (name: string) => page.document.activeElement!.dispatchEvent(new page.dom.window.KeyboardEvent('keydown', { key: name, bubbles: true }));
    items()[0].focus();
    key('ArrowDown');
    assert.equal(page.document.activeElement, items()[1]);
    key('ArrowLeft');
    assert.equal(items()[1].getAttribute('aria-expanded'), 'false');
    assert.equal(items().length, 3);
    assert.equal(page.document.activeElement, items()[1], 'Collapsing keeps keyboard focus');
    key('ArrowRight');
    assert.equal(items().length, 4);
    key('Enter');
    assert.equal(messages().at(-1), '{"type":"details","id":"two::child","scopeKey":"workspace:/project"}');
    page.document.querySelector<HTMLButtonElement>('#dependency-tree-text')!.click();
    assert.equal(messages().at(-1), '{"type":"dependencyTreeText","scopeKey":"workspace:/project"}');

    page.state.browserSearch = 'helper'; page.update();
    assert.deepEqual(items().map(item => item.getAttribute('aria-label')), ['parent, 1.0.0', 'child, 2.0.0', '16 skills'], 'Filters keep matching packages and their ancestors');
    page.state.browserSearch = 'nothing'; page.update();
    assert.match(page.document.querySelector('.gallery-content')!.textContent!, /No dependencies match your filters/);
    page.state.browserSearch = '';
    page.state.dependencyTrees!['workspace:/project'].stale = true; page.update();
    assert.match(page.document.querySelector('.notice.warning')!.textContent!, /Reload it to see current dependencies/);
    assert.equal(page.document.querySelector('#dependency-tree-load')!.textContent, 'Reload');
    const scope = page.document.querySelector<HTMLSelectElement>('#dependency-tree-scope')!;
    scope.value = 'global:/home/.apm'; scope.dispatchEvent(new page.dom.window.Event('change'));
    assert.equal(page.document.querySelector('[role="tree"]'), null);
    assert.equal(page.document.querySelector('#dependency-tree-load')!.textContent, 'Load dependency tree');
    assert.equal((page.saved() as { dependencyView?: string }).dependencyView, 'tree');

    Object.assign(page.state, { mode: 'details', item: child, scopeKey: 'workspace:/project' }); page.update();
    assert.equal(page.document.querySelector('.dependency-relation')!.textContent,
      'Transitive dependency required by parent, team/missing — update its parent to change the pin.');
    page.document.querySelector<HTMLButtonElement>('.dependency-relation .link-button')!.click();
    assert.equal(messages().at(-1), '{"type":"details","id":"one::parent","scopeKey":"workspace:/project"}');
    [...page.document.querySelectorAll('button')].find(button => button.textContent === 'View project dependencies')!.click();
    assert.equal(messages().at(-1), '{"type":"back"}', 'The window shows dependencies on its own page');

    Object.assign(page.state, { mode: 'browser', gallery: false, item: undefined, browserSearch: '@dependencies' }); page.update();
    assert.equal(page.document.querySelector('#section-body-transitive .badge:last-child')?.getAttribute('title'), 'Required by parent, team/missing');
  } finally { page.dom.window.close(); }
});
