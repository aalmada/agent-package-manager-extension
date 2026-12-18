import { test, expect, type Page } from '@playwright/test';
import { descriptors } from '../../src/apm/commands';
import type { DependencyTreeNode } from '../../src/apm/dependencyTree';
import type { State } from '../../src/protocol';
import { withInstallations } from '../../src/apm/packageState';

async function postMessage(page: Page, message: { type: 'state'; state: State } | { type: 'setSearch'; search: string }) {
  await page.evaluate(value => new Promise<void>(resolve => {
    const delivered = (event: MessageEvent) => {
      if (event.source !== window || event.data?.type !== value.type) return;
      window.removeEventListener('message', delivered);
      resolve();
    };
    window.addEventListener('message', delivered);
    window.postMessage(value, '*');
  }), message);
}

async function expectBorderlessBadges(page: Page) {
  for (const badge of await page.locator('.badge, .count-badge, .content-count').all()) {
    await expect(badge).toHaveCSS('border-width', '0px');
    await expect(badge).toHaveCSS('box-shadow', 'none');
    await expect(badge).toHaveCSS('outline-style', 'none');
  }
}

test('marketplace icon actions keep details readable and accessible at narrow widths', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 809, height: 800 });
  await page.setContent('<main id="app"></main>');
  await page.addStyleTag({ content: `:root {
    --vscode-font-family: Arial, sans-serif; --vscode-font-size: 13px;
    --vscode-foreground: #ddd; --vscode-icon-foreground: #ccc;
    --vscode-editor-background: #1e1e1e; --vscode-sideBar-background: #181818;
    --vscode-descriptionForeground: #aaa; --vscode-badge-background: #444; --vscode-badge-foreground: white;
    --vscode-focusBorder: #0078d4; --vscode-list-hoverBackground: #2b2d2e;
    --vscode-toolbar-hoverBackground: #333; --vscode-editorHoverWidget-background: #252526;
    --vscode-editorHoverWidget-foreground: #ddd; --vscode-editorHoverWidget-border: #454545;
  }` });
  await page.addStyleTag({ path: 'dist/webview.css' });
  await page.evaluate(() => {
    Object.defineProperty(window, 'acquireVsCodeApi', { value: () => ({
      getState: () => undefined, setState() {}, postMessage: (message: unknown) => {
        document.documentElement.dataset.lastMessage = JSON.stringify(message);
      }
    }) });
  });
  await page.addScriptTag({ path: 'dist/webview.js' });
  const state: State = {
    mode: 'gallery', gallery: true, trusted: true, busy: false, version: '0.39.2', errors: [],
    scopes: [
      { kind: 'workspace', label: 'project', path: '/project' },
      { kind: 'workspace', label: 'other project', path: '/other' }
    ], scopeKey: 'workspace:/project',
    commands: descriptors, availableCommands: [], marketplaces: [], catalog: [], installed: [],
    marketplaceConfig: {
      project: { label: 'project', manifest: true, entries: [{
        name: 'intelligentium', source: 'https://github.com/netfabric/intelligentium',
        auth: { status: 'none', provider: 'github', repository: 'https://github.com/netfabric/intelligentium', github: true,
          checked: { via: 'anonymous', at: '2026-01-01T12:00:00.000Z' } }
      }] },
      user: [{ name: 'team', source: 'org/team', ref: 'release', copyBlocked: 'This catalog cannot be copied to the project.',
        auth: { status: 'account', provider: 'github', repository: 'https://github.com/org/team', account: 'Example',
          checked: { via: 'account: Example', at: '2026-01-01T12:00:00.000Z' } } },
      { name: 'gitlab', source: 'https://gitlab.com/group/catalog',
        auth: { status: 'token', provider: 'gitlab', repository: 'https://gitlab.com/group/catalog', github: false } },
      { name: 'generic', source: 'https://git.example.test/team/catalog',
        auth: { status: 'host', host: 'https://git.example.test' } }]
    }
  };
  await postMessage(page, { type: 'state', state });
  await page.locator('#gallery-nav-marketplaces').click();
  const workspace = page.getByLabel('Project folder');
  await expect(workspace).toHaveValue('workspace:/project');
  await workspace.selectOption('workspace:/other');
  await expect(page.locator('html')).toHaveAttribute('data-last-message', '{"type":"scope","key":"workspace:/other"}');
  await workspace.selectOption('workspace:/project');
  const project = page.locator('#marketplace-project-intelligentium');
  const controls = project.locator('.marketplace-actions button');
  await expect(controls).toHaveCount(6);
  for (const [id, label] of [
    ['marketplace-add', 'Add marketplace'], ['marketplace-accounts', 'Repository accounts'],
    ['marketplace-add-project', 'Add project marketplace'], ['marketplace-add-user', 'Add user marketplace']
  ]) {
    const control = page.locator(`#${id}`);
    await expect(control).toHaveClass(/icon-button/);
    await expect(control).toHaveText('');
    await expect(control).toHaveAttribute('title', label);
  }
  for (const control of await controls.all()) {
    await expect(control).toHaveClass(/icon-button/);
    await expect(control).toHaveText('');
    await expect(control.locator('svg')).toHaveAttribute('aria-hidden', 'true');
    expect(await control.getAttribute('aria-label')).toBeTruthy();
  }
  const metrics = await project.evaluate(row => {
    const info = row.querySelector<HTMLElement>('.marketplace-info')!;
    const source = row.querySelector<HTMLElement>('.marketplace-source')!;
    const name = row.querySelector<HTMLElement>('.marketplace-name')!;
    return { width: info.getBoundingClientRect().width, sourceHeight: source.getBoundingClientRect().height,
      sourceFont: parseFloat(getComputedStyle(source).fontSize), nameHeight: name.getBoundingClientRect().height,
      nameFont: parseFloat(getComputedStyle(name).fontSize) };
  });
  expect(metrics.width).toBeGreaterThanOrEqual(250);
  expect(metrics.sourceHeight).toBeLessThanOrEqual(metrics.sourceFont * 1.5);
  expect(metrics.nameHeight).toBeLessThanOrEqual(metrics.nameFont * 1.5);
  const refreshWidth = (await page.locator('#gallery-refresh').boundingBox())!.width;
  expect((await controls.first().boundingBox())!.width).toBe(refreshWidth);
  await page.screenshot({ path: testInfo.outputPath('marketplace-icons.png') });

  const ref = project.getByRole('button', { name: 'Change the ref of intelligentium' });
  await ref.focus();
  const tooltip = page.locator('#apm-webview-tooltip');
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toHaveText('Change ref');
  await expect(ref).toHaveAttribute('aria-describedby', 'apm-webview-tooltip');
  await page.keyboard.press('Tab');
  await expect(project.getByRole('button', { name: 'Copy intelligentium to user marketplaces' })).toBeFocused();
  await expect(tooltip).toHaveText('Copy to user');
  await page.keyboard.press('Enter');
  await expect(page.locator('html')).toHaveAttribute('data-last-message', '{"type":"marketplace","action":"copy","scope":"project","name":"intelligentium","projectKey":"workspace:/project"}');
  const blocked = page.getByRole('button', { name: 'Copy team to project' });
  await expect(blocked).toBeDisabled();
  await blocked.hover();
  await expect(tooltip).toHaveText('Copy to project: This catalog cannot be copied to the project.');

  await page.setViewportSize({ width: 640, height: 800 });
  const wrapped = await project.evaluate(row => {
    const info = row.querySelector<HTMLElement>('.marketplace-info')!.getBoundingClientRect();
    const actions = row.querySelector<HTMLElement>('.marketplace-actions')!.getBoundingClientRect();
    return { infoWidth: info.width, infoBottom: info.bottom, actionsTop: actions.top };
  });
  expect(wrapped.infoWidth).toBeGreaterThanOrEqual(240);
  expect(wrapped.actionsTop).toBeGreaterThanOrEqual(wrapped.infoBottom);

  await page.setViewportSize({ width: 340, height: 800 });
  await page.locator('#gallery-main').evaluate(element => { element.scrollTop = 0; });
  await expect(workspace).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('marketplace-icons-narrow.png') });
  await expect(page.getByText('GitHub repository: https://github.com/org/team')).toBeVisible();
  await expect(page.getByText('Last access check: account: Example (2026-01-01T12:00:00.000Z)')).toBeVisible();
  await page.getByRole('button', { name: 'Check repository access for team' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-last-message', '{"type":"marketplace","action":"checkAccess","scope":"user","name":"team"}');
  await expect(page.locator('#marketplace-user-gitlab')).toContainText('Package installs use APM CLI authentication');
  await expect(page.locator('#marketplace-user-generic')).toContainText('APM authentication');
  await expect(page.locator('#marketplace-user-generic').getByRole('button', { name: 'Check repository access for generic' })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await page.locator('#gallery-main').evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);

  state.mcpConfig = {
    project: { label: 'project', manifest: true, servers: [{
      name: 'example', origin: 'selfDefined', configured: true, targets: [],
      check: { status: 'failed', details: ['Missing environment variables: API_TOKEN.'] }
    }] },
    global: { label: 'User', manifest: false, servers: [] }
  };
  await postMessage(page, { type: 'state', state });
  await page.locator('#gallery-nav-mcp').click();
  await expect(page.getByLabel('Project folder')).toBeVisible();
  await expect(page.locator('#mcp-project-example')).toContainText('Check: failed');
  await page.getByRole('button', { name: 'Test example' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-last-message', '{"type":"mcp","action":"test","scope":"project","name":"example","projectKey":"workspace:/project"}');
  await page.getByRole('button', { name: 'Search MCP registry' }).hover();
  await expect(tooltip).toBeVisible();
  await expect(tooltip).toHaveText('Search MCP registry (may use network)');
  await page.screenshot({ path: testInfo.outputPath('mcp-search-tooltip-narrow.png') });
  await page.getByRole('button', { name: 'Install declared project MCP servers' }).click();
  await expect(page.locator('html')).toHaveAttribute('data-last-message', '{"type":"mcp","action":"install","scope":"project","projectKey":"workspace:/project"}');
  await page.screenshot({ path: testInfo.outputPath('mcp-multi-root-narrow.png') });
  expect(await page.locator('#gallery-main').evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
});

for (const mode of ['browser', 'gallery'] as const) {
  test(`${mode} renders progressive lists while preserving search focus`, async ({ page }) => {
    await page.setContent('<main id="app"></main>');
    await page.addStyleTag({ path: 'dist/webview.css' });
    await page.evaluate(() => {
      Object.defineProperty(window, 'acquireVsCodeApi', {
        value: () => ({ getState: () => undefined, setState() {}, postMessage() {} })
      });
    });
    await page.addScriptTag({ path: 'dist/webview.js' });
    const state: State = {
      mode, trusted: true, busy: true, loading: ['catalog', 'installed', 'updates'], errors: [],
      scopes: [{ kind: 'workspace', label: 'project', path: '/project' }], scopeKey: 'workspace:/project',
      commands: descriptors, availableCommands: [], marketplaces: [], catalog: [], installed: []
    };
    await postMessage(page, { type: 'state', state });
    await expect(page.getByText('Loading packages…', { exact: true })).toBeVisible();
    state.version = '0.35.0';
    await postMessage(page, { type: 'state', state });
    await expect(page.getByText('Loading catalog…', { exact: true })).toBeVisible();
    await expect(page.getByText('No marketplaces registered.', { exact: true })).toHaveCount(0);
    if (mode === 'browser') {
      await expect(page.getByText('Loading installed packages…', { exact: true })).toBeVisible();
      await expect(page.getByText('Checking for updates…', { exact: true })).toBeVisible();
      await expect(page.locator('[data-section="installed"]')).toHaveAttribute('aria-busy', 'true');
    }
    await page.locator('#search').focus();
    state.installed = [{
      id: 'one::sample', name: 'sample', marketplace: 'one', version: '1.0.0', installed: true, scope: state.scopes[0]
    }];
    await postMessage(page, { type: 'state', state });
    if (mode === 'browser') await expect(page.locator('#section-body-installed .package-row')).toHaveCount(1);
    else await expect(page.locator('#gallery-nav-installed .gallery-nav-count')).toHaveText('1');
    await expect(page.locator('#search')).toBeFocused();
    state.marketplaces = [{ name: 'one', source: 'org/catalog' }];
    state.catalog = withInstallations([{ ...state.installed[0], installed: false, version: '2.0.0', metadata: { stale: true } }], state.installed);
    await postMessage(page, { type: 'state', state });
    await expect(page.getByText('Cached catalog', { exact: true })).toBeVisible();
    await expect(page.locator('#search')).toBeFocused();
    state.installed = state.installed.map(item => ({ ...item, updateStatus: 'outdated', latestVersion: '2.0.0' }));
    state.catalog = withInstallations(state.catalog.map(item => ({ ...item, metadata: {} })), state.installed);
    state.loading = ['installed'];
    await postMessage(page, { type: 'state', state });
    await expect(page.getByText('Cached catalog', { exact: true })).toHaveCount(0);
    if (mode === 'browser') {
      await expect(page.locator('#section-body-updates .package-row')).toHaveCount(1);
      await expect(page.locator('[data-section="catalog"]')).toHaveAttribute('aria-busy', 'false');
    } else await expect(page.locator('#gallery-nav-updates .gallery-nav-count')).toHaveText('1');
    await expect(page.locator('#app')).toHaveAttribute('aria-busy', 'true');
    await expect(page.locator('#search')).toBeFocused();
  });
}

for (const theme of ['dark', 'light', 'high-contrast']) {
  test(`sidebar is functional at a narrow width in ${theme}`, async ({ page }, testInfo) => {
    const dark = theme !== 'light';
    await page.setViewportSize({ width: 340, height: 900 });
    await page.setContent('<main id="app"></main>');
    await page.addStyleTag({ content: `:root {
      --vscode-font-family: Arial, sans-serif; --vscode-font-size:13px;
      --vscode-foreground:${dark ? '#ddd' : '#222'};
      --vscode-editor-background:${dark ? '#1e1e1e' : '#fff'};
      --vscode-sideBar-background:${dark ? '#181818' : '#f3f3f3'};
      --vscode-input-background:${dark ? '#252526' : '#fff'};
      --vscode-input-foreground:${dark ? '#ddd' : '#222'};
      --vscode-input-border:${theme === 'high-contrast' ? '#fff' : '#454545'};
      --vscode-button-background:#0078d4; --vscode-button-foreground:white;
      --vscode-button-hoverBackground:#026ec1; --vscode-descriptionForeground:${dark ? '#aaa' : '#555'};
      --vscode-badge-background:#444; --vscode-badge-foreground:white;
      --vscode-focusBorder:#0078d4; --vscode-editorWarning-foreground:#cca700;
      --vscode-textLink-foreground:${dark ? '#4daafc' : '#006ab1'};
      --vscode-testing-iconPassed:${dark ? '#73c991' : '#388a34'};
      --vscode-inputValidation-warningBackground:${dark ? '#4b3b00' : '#fff4ce'};
      --vscode-inputValidation-warningForeground:${dark ? '#f6d365' : '#9a6700'};
      --vscode-list-hoverBackground:${dark ? '#2b2d2e' : '#e5e5e5'};
      --vscode-icon-foreground:${dark ? '#ccc' : '#333'};
      --vscode-menu-background:${dark ? '#252526' : '#fff'};
      --vscode-menu-foreground:${dark ? '#ddd' : '#222'};
    }` });
    await page.addStyleTag({ path: 'dist/webview.css' });
    await page.evaluate(() => {
      Object.defineProperty(window, 'acquireVsCodeApi', { value: () => ({ getState: () => undefined, setState: (value: unknown) => { document.documentElement.dataset.saved = JSON.stringify(value); }, postMessage: (message: unknown) => {
        document.documentElement.dataset.lastMessage = JSON.stringify(message);
      } }) });
    });
    await page.addScriptTag({ path: 'dist/webview.js' });
    const state: State = {
      mode: 'browser', trusted: true, busy: false, errors: [], version: '0.35.0',
      host: 'Remote: ssh-remote', projectPresent: true,
      scopes: [{ kind: 'workspace', label: 'My agent project', path: '/project' }, { kind: 'global', label: 'User', path: '/home/user/.apm' }],
      scopeKey: 'workspace:/project', commands: descriptors, availableCommands: ['install', 'marketplace'],
      marketplaces: [{ name: 'copilot-plugins', source: 'github/copilot-plugins' }, { name: 'team-skills', source: 'example/team-skills' }],
      checkedAt: '2026-11-05T10:00:00Z',
      catalog: [
        { id: 'copilot-plugins::code-review', name: 'code-review', marketplace: 'copilot-plugins', description: 'Review code with focused agent workflows', version: '2.1.0', installed: true, updateStatus: 'outdated', latestVersion: '2.1.0' },
        { id: 'team-skills::frontend-design', name: 'frontend-design', marketplace: 'team-skills', description: 'Build accessible, polished interfaces', version: '1.3.0', installed: false }
      ],
      installed: [{ id: 'copilot-plugins::code-review', name: 'code-review', marketplace: 'copilot-plugins', description: 'Review code with focused agent workflows', version: '2.0.0', installed: true, updateStatus: 'outdated', latestVersion: '2.1.0' }]
    };
    await postMessage(page, { type: 'state', state });
    await expect(page.locator('.package-row')).toHaveCount(4);
    await expect(page.getByRole('button', { name: 'Initialize APM project', exact: true })).toHaveCount(0);
    const initialControls = (await page.locator('.sidebar-controls').boundingBox())!;
    const initialSearchbar = (await page.locator('.searchbar').boundingBox())!;
    expect(initialSearchbar.y - initialControls.y).toBe(8);
    await expect(page.locator('#scope-selector')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /APM installation scope/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Getting started', exact: true })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Deployment targets' })).toHaveCount(0);
    await page.keyboard.press('Tab');
    await expect(page.locator('#search')).toBeFocused();
    await postMessage(page, { type: 'state', state });
    await expect(page.locator('#search')).toBeFocused();
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(page.locator('#search')).toHaveCSS('animation-name', 'none');
    await expect(page.locator('footer')).toHaveCount(0);
    await expect(page.locator('.section-heading')).toHaveCount(3);
    await expect(page.locator('.count-badge')).toHaveText(['2', '1', '1']);
    const updateAll = page.locator('#update-all');
    await updateAll.hover();
    const updateTooltip = page.locator('#apm-webview-tooltip');
    await expect(updateTooltip).toBeVisible();
    await expect(updateTooltip).toHaveText('Update All');
    await expect(updateAll).toHaveAttribute('aria-describedby', 'apm-webview-tooltip');
    await page.mouse.move(10, 890);
    await expect(updateTooltip).toBeHidden();
    const badgeBox = (await page.locator('.count-badge').first().boundingBox())!;
    expect(badgeBox.x + badgeBox.width).toBe(328);
    expect(await page.locator('.count-badge').first().evaluate(element => getComputedStyle(element).borderRadius)).toBe('11px');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`sidebar-${theme}.png`), fullPage: true });
    const sourceIdentity = 'code-review-source';
    const workspace = { ...state.installed[0], id: 'installed::team/plugins/code-review', marketplace: '', sourceIdentity, scope: state.scopes[0] };
    const global = { ...state.installed[0], sourceIdentity, scope: state.scopes[1], version: '1.0.0' };
    const mixed = { ...state, installed: [global, workspace],
      catalog: withInstallations(state.catalog.map(item => item.id === global.id ? { ...item, sourceIdentity } : item), [global, workspace]) };
    await postMessage(page, { type: 'state', state: mixed });
    await expect(page.locator('.count-badge')).toHaveText(['2', '2', '2']);
    await expect(page.locator('#section-body-catalog .package-row').first().locator('.badge'))
      .toHaveText(['User: Major update', 'Project: Minor update']);
    const installedRows = page.locator('#section-body-installed .package-row');
    const updateRows = page.locator('#section-body-updates .package-row');
    await expect(installedRows.nth(0).locator('.badge')).toHaveText(['User: Major update']);
    await expect(installedRows.nth(0).locator('.badge')).toHaveClass(/update-type-major/);
    await expect(installedRows.nth(1).locator('.badge')).toHaveText(['Project: Minor update']);
    await expect(installedRows.nth(1).locator('.badge')).toHaveClass(/update-type-minor/);
    await expect(updateRows.locator('.badge')).toHaveText(['User: Major update', 'Project: Minor update']);
    const majorColor = await installedRows.nth(0).locator('.badge').evaluate(element => getComputedStyle(element).backgroundColor);
    const minorColor = await installedRows.nth(1).locator('.badge').evaluate(element => getComputedStyle(element).backgroundColor);
    expect(majorColor).not.toBe(minorColor);
    await expectBorderlessBadges(page);
    await page.screenshot({ path: testInfo.outputPath(`dual-scope-${theme}.png`), fullPage: true });
    await installedRows.first().click();
    await expect(page.locator('html')).toHaveAttribute('data-last-message', JSON.stringify({
      type: 'details', id: global.id, scopeKey: 'global:/home/user/.apm'
    }));
    await installedRows.nth(1).click();
    await expect(page.locator('html')).toHaveAttribute('data-last-message', JSON.stringify({
      type: 'details', id: workspace.id, scopeKey: 'workspace:/project'
    }));
    await updateRows.nth(1).click();
    await expect(page.locator('html')).toHaveAttribute('data-last-message', JSON.stringify({
      type: 'details', id: workspace.id, scopeKey: 'workspace:/project'
    }));
    await page.locator('#search').fill('@scope:user');
    await expect(page.locator('.count-badge')).toHaveText(['1', '1', '1']);
    await page.locator('#search').fill('');
    await postMessage(page, { type: 'state', state: { ...mixed, projectPresent: false, installed: [global],
      catalog: withInstallations(state.catalog, [global]) } });
    await expect(page.locator('#search')).toBeVisible();
    await expect(page.locator('.count-badge')).toHaveText(['2', '1', '1']);
    await expect(page.locator('#section-body-installed .badge')).toHaveText(['User: Major update']);
    await expect(page.locator('#section-body-catalog').getByText(/^Project:/)).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const crowded = { ...state, catalog: Array.from({ length: 60 }, (_, i) => ({ ...state.catalog[0], id: `catalog-${i}`, name: `Package ${i}` })) };
    await postMessage(page, { type: 'state', state: crowded });
    await expect(page.locator('#search')).toBeVisible();
    await expect(page.locator('.count-badge')).toHaveText(['60', '1', '1']);
    await expect(page.getByRole('separator')).toHaveCount(2);
    const catalogBody = page.locator('#section-body-catalog');
    expect(await catalogBody.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
    await catalogBody.evaluate(element => { element.scrollTop = 300; });
    await postMessage(page, { type: 'state', state: crowded });
    expect(await catalogBody.evaluate(element => element.scrollTop)).toBe(300);
    expect(await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight)).toBe(true);
    const controlsBox = await page.locator('.sidebar-controls').boundingBox();
    const catalogBox = (await page.locator('[data-section="catalog"]').boundingBox())!;
    const installedBox = (await page.locator('[data-section="installed"]').boundingBox())!;
    const updatesBox = (await page.locator('[data-section="updates"]').boundingBox())!;
    const sash = page.getByRole('separator').first();
    expect(await sash.evaluate(element => getComputedStyle(element).cursor)).toBe('row-resize');
    const sashBox = (await sash.boundingBox())!;
    await page.mouse.move(sashBox.x + sashBox.width / 2, sashBox.y + 2);
    await page.mouse.down();
    await page.mouse.move(sashBox.x + sashBox.width / 2, sashBox.y + 62);
    await page.mouse.up();
    expect((await page.locator('[data-section="catalog"]').boundingBox())!.height).toBeCloseTo(catalogBox.height + 60, 0);
    expect((await page.locator('[data-section="installed"]').boundingBox())!.height).toBeCloseTo(installedBox.height - 60, 0);
    expect((await page.locator('[data-section="updates"]').boundingBox())!.height).toBeCloseTo(updatesBox.height, 0);
    expect(await page.locator('.sidebar-controls').boundingBox()).toEqual(controlsBox);
    const resized = (await page.locator('[data-section="catalog"]').boundingBox())!.height;
    await postMessage(page, { type: 'state', state: crowded });
    expect((await page.locator('[data-section="catalog"]').boundingBox())!.height).toBeCloseTo(resized, 0);
    expect(await page.locator('html').getAttribute('data-saved')).toContain('"sizes"');
    const value = Number(await sash.getAttribute('aria-valuenow'));
    await sash.focus(); await page.keyboard.press('ArrowUp');
    expect(Number(await sash.getAttribute('aria-valuenow'))).toBeLessThan(value);
    await postMessage(page, { type: 'state', state: crowded });
    await expect(sash).toBeFocused();
    await page.keyboard.press('Home');
    expect((await catalogBody.boundingBox())!.height).toBeCloseTo(20, 0);
    await page.keyboard.press('End');
    expect((await page.locator('#section-body-installed').boundingBox())!.height).toBeCloseTo(20, 0);
    const heading = page.locator('#section-heading-catalog');
    const background = await heading.evaluate(element => getComputedStyle(element).backgroundColor);
    await heading.hover();
    expect(await heading.evaluate(element => getComputedStyle(element).backgroundColor)).toBe(background);
    await heading.focus(); await page.keyboard.press('ArrowLeft');
    await expect(heading).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('#section-body-catalog')).toBeHidden();
    expect((await page.locator('[data-section="catalog"]').boundingBox())!.height).toBe(28);
    expect(await page.locator('.sidebar-controls').boundingBox()).toEqual(controlsBox);
    await page.keyboard.press('ArrowRight');
    await expect(heading).toHaveAttribute('aria-expanded', 'true');
    await postMessage(page, { type: 'state', state });
    await page.evaluate(() => document.addEventListener('contextmenu', event => { document.documentElement.dataset.contextMenu = (event.target as HTMLElement).dataset.vscodeContext ?? ''; }));
    await page.getByLabel('Filter and sort packages').click();
    await expect(page.locator('html')).toHaveAttribute('data-context-menu', /"webviewSection":"filter"/);
    await postMessage(page, { type: 'setSearch', search: '@marketplace:team-skills' });
    await expect(page.locator('#search')).toHaveValue('@marketplace:team-skills');
    await expect(page.locator('.package-row')).toHaveCount(1);
    await expect(page.locator('.count-badge')).toHaveText(['1', '0', '0']);
    await page.getByRole('button', { name: 'Clear search and filters' }).click();
    await expect(page.locator('.package-row')).toHaveCount(4);
    await page.locator('.package-row').first().click();
    await expect(page.locator('html')).toHaveAttribute('data-last-message', '{"type":"details","id":"copilot-plugins::code-review"}');

    const dependencies = { ...state, installed: [
      { ...state.installed[0], direct: true },
      { id: 'team-skills::helper', name: 'helper', marketplace: 'team-skills', version: '1.0.0', installed: true, direct: false }
    ] };
    await postMessage(page, { type: 'state', state: dependencies });
    await postMessage(page, { type: 'setSearch', search: '@dependencies' });
    await expect(page.getByRole('heading', { name: 'Installed dependencies', exact: true })).toBeVisible();
    await expect(page.getByLabel('More APM actions')).toHaveCount(0);
    await expect(page.locator('.dependency-summary')).toContainText('Project — Remote: ssh-remote');
    await page.getByRole('button', { name: 'View dependency tree' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-last-message', '{"type":"dependencyTree"}');
    await expect(page.locator('.package-row')).toHaveCount(2);
    await expect(page.locator('.count-badge')).toHaveText(['2']);
    await expect(page.locator('.dependency-group-heading')).toHaveText(['Direct dependencies (1)', 'Transitive dependencies (1)']);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`dependencies-${theme}.png`), fullPage: true });
    await page.locator('#search').fill('helper @dependencies');
    await expect(page.locator('.package-row')).toHaveCount(1);
    await page.locator('.package-row').click();
    await expect(page.locator('html')).toHaveAttribute('data-last-message', '{"type":"details","id":"team-skills::helper"}');
    await page.getByRole('button', { name: 'Back to packages', exact: true }).focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('.dependency-summary')).toHaveCount(0);
    await expect(page.locator('#search')).toHaveValue('helper');
    await page.getByRole('button', { name: 'Clear search and filters' }).click();

    await postMessage(page, { type: 'state', state: { ...state, browserSearch: '', hiddenSections: ['installed'] } });
    await expect(page.locator('.section-title')).toHaveText(['Catalog', 'Updates']);
    await expect(page.getByRole('separator')).toHaveCount(1);
    await expect(page.locator('#search')).toBeVisible();
    await postMessage(page, { type: 'state', state: { ...state, browserSearch: '', hiddenSections: ['catalog', 'installed', 'updates'] } });
    await expect(page.locator('.section-heading')).toHaveCount(0);
    await expect(page.getByRole('separator')).toHaveCount(0);
    await expect(page.locator('#search')).toBeVisible();
    await postMessage(page, { type: 'state', state: { ...state, browserSearch: '' } });
    await expect(page.locator('.section-heading')).toHaveCount(3);

    await page.setViewportSize({ width: 340, height: 250 });
    await expect(page.locator('#search')).toBeInViewport();
    for (const header of await page.locator('.section-heading').all()) await expect(header).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollHeight <= window.innerHeight)).toBe(true);
    await page.setViewportSize({ width: 340, height: 900 });

    await postMessage(page, { type: 'state', state: {
      ...state, version: undefined, error: 'Could not start APM: spawn apm ENOENT'
    } });
    await expect(page.getByText('APM CLI is not available. Install it to browse and manage packages.')).toBeVisible();
    await expect(page.locator('.sidebar-controls, .package-section, footer, [role="alert"]')).toHaveCount(0);
    const install = page.getByRole('button', { name: 'Install APM CLI', exact: true });
    await expect(install).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const welcome = await page.locator('.sidebar-welcome').boundingBox();
    const installBox = await install.boundingBox();
    expect(installBox?.width).toBe(300);
    expect(welcome?.y).toBe(0);
    await page.screenshot({ path: testInfo.outputPath(`missing-cli-${theme}.png`), fullPage: true });
    await page.keyboard.press('Tab');
    await expect(install).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('html')).toHaveAttribute('data-last-message', '{"type":"setup"}');
    await page.getByRole('button', { name: 'Show Output', exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('data-last-message', '{"type":"output"}');

    await postMessage(page, { type: 'state', state: { ...state, projectPresent: false } });
    await expect(page.locator('#search')).toBeVisible();
    await expect(page.locator('.package-section')).toHaveCount(3);
    const initialize = page.getByRole('button', { name: 'Initialize APM project', exact: true });
    await expect(initialize).toBeVisible();
    for (const width of [340, 220]) {
      await page.setViewportSize({ width, height: 900 });
      const initializeBox = (await initialize.boundingBox())!;
      const searchbarBox = (await page.locator('.searchbar').boundingBox())!;
      expect(searchbarBox.y - (initializeBox.y + initializeBox.height)).toBeGreaterThanOrEqual(8);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    }
    await page.setViewportSize({ width: 340, height: 900 });
    await initialize.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('html')).toHaveAttribute('data-last-message', '{"type":"workflow","workflow":"initialize"}');
    await page.screenshot({ path: testInfo.outputPath(`initialize-project-${theme}.png`), fullPage: true });

    await postMessage(page, { type: 'state', state });
    await expect(page.locator('.sidebar-welcome')).toHaveCount(0);
    await expect(page.locator('#search')).toBeVisible();
    await expect(page.locator('.section-heading')).toHaveCount(3);
    await expect(page.locator('.package-row')).toHaveCount(4);
  });

  test(`plugin details show readable metadata at a narrow width in ${theme}`, async ({ page }, testInfo) => {
    const dark = theme !== 'light';
    await page.setViewportSize({ width: 420, height: 900 });
    await page.setContent('<main id="app"></main>');
    await page.addStyleTag({ content: `:root {
      --vscode-font-family: Arial, sans-serif; --vscode-font-size:13px;
      --vscode-foreground:${dark ? '#ddd' : '#222'};
      --vscode-editor-background:${dark ? '#1e1e1e' : '#fff'};
      --vscode-sideBar-background:${dark ? '#181818' : '#f3f3f3'};
      --vscode-input-border:${theme === 'high-contrast' ? '#fff' : '#808080'};
      --vscode-contrastBorder:${theme === 'high-contrast' ? '#fff' : 'transparent'};
      --vscode-button-background:#0078d4; --vscode-button-foreground:white;
      --vscode-button-hoverBackground:#026ec1; --vscode-descriptionForeground:${dark ? '#aaa' : '#555'};
      --vscode-badge-background:${dark ? '#444' : '#d6d6d6'}; --vscode-badge-foreground:${dark ? '#fff' : '#111'};
      --vscode-focusBorder:#0078d4; --vscode-textLink-foreground:#3794ff;
    }` });
    await page.addStyleTag({ path: 'dist/webview.css' });
    await page.evaluate(() => {
      Object.defineProperty(window, 'acquireVsCodeApi', { value: () => ({ getState: () => undefined, setState: () => {}, postMessage: (message: unknown) => {
        document.documentElement.dataset.lastMessage = JSON.stringify(message);
      } }) });
    });
    await page.addScriptTag({ path: 'dist/webview.js' });
    const item = {
      id: 'awesome-copilot::azure-cost-health-check', name: 'azure-cost-health-check', marketplace: 'awesome-copilot',
      description: 'Read-only Azure cost, forecasts and budget alerts.', version: '0.4.5', installed: false, sourceIdentity: 'cost-health-source'
    };
    const state: State = {
      mode: 'details', trusted: true, busy: false, errors: [], version: '0.35.0',
      scopes: [{ kind: 'workspace', label: 'My project', path: '/project' }], scopeKey: 'workspace:/project',
      commands: descriptors, availableCommands: ['install', 'view'], catalog: [item], installed: [], marketplaces: [], item,
      details: {
        plugin: { author: { name: 'Example author', url: 'https://example.com/author' }, license: 'MIT',
          keywords: ['azure', 'cost-management', 'monitoring'], source: { source: 'github', repo: 'microsoft/azure-dev-tools' } },
        contents: [
          { kind: 'skills', items: [{ name: 'azure-cost-health-check', description: 'Review Azure costs and forecasts.', path: 'skills/azure-cost-health-check/SKILL.md' }] },
          { kind: 'agents', items: [{ name: 'reviewer', path: 'agents/reviewer.agent.md' }] }
        ],
        rawOutput: '{"hidden":true}'
      },
      readmeHtml: '<h2>Overview</h2><p>Package documentation.</p>'
    };
    await postMessage(page, { type: 'state', state });
    await expect(page.locator('.detail-tag.badge')).toHaveText(['azure', 'cost-management', 'monitoring']);
    await expect(page.locator('.installation-tags')).toHaveCount(0);
    await expect(page.locator('.scope-summary')).toHaveCount(0);
    await expect(page.locator('#app')).not.toContainText('Project — Local');
    await expect(page.locator('#app')).not.toContainText('My project');
    await expect(page.locator('.content-item')).toHaveCount(2);
    await expect(page.getByText('Review Azure costs and forecasts.')).toBeVisible();
    await expect(page.locator('.content-icon, .content-path')).toHaveCount(0);
    await expect(page.locator('.details-section pre, .raw')).toHaveCount(0);
    await expect(page.getByText('{"hidden":true}')).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Example author' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`plugin-details-${theme}.png`), fullPage: true });
    const devInstall = page.getByRole('button', { name: 'Install as dev…' });
    await expect(devInstall).toBeVisible();
    await devInstall.hover();
    const tooltip = page.locator('#apm-webview-tooltip');
    await expect(tooltip).toBeVisible();
    await expect(tooltip).toHaveText('Choose a destination, then preview or install as a development dependency.');
    await expect(devInstall).toHaveAttribute('aria-describedby', 'apm-webview-tooltip');
    const bounds = await tooltip.boundingBox();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(420);
    await devInstall.focus();
    await page.mouse.move(0, 0);
    await expect(tooltip).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(page.locator('html')).toHaveAttribute('data-last-message', '{"type":"packageAction","action":"installDev"}');
    await page.getByRole('link', { name: 'Example author' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-last-message', '{"type":"external","url":"https://example.com/author"}');

    state.scopes.push({ kind: 'global', label: 'User', path: '/home/user/.apm' });
    state.installed = [
      { ...item, id: 'installed::microsoft/azure-dev-tools/plugins/cost-health', marketplace: '', source: 'microsoft/azure-dev-tools',
        installed: true, scope: state.scopes[0], updateStatus: 'outdated', updateStale: true },
      { ...item, installed: true, scope: state.scopes[1], updateStatus: 'current', version: '0.4.4' }
    ];
    state.item = state.installed[0];
    await postMessage(page, { type: 'state', state });
    const installationTags = page.getByRole('group', { name: 'Package installations' }).getByRole('button');
    await expect(installationTags).toHaveText(['Project: Update available (cached)', 'User: Installed']);
    await expect(installationTags.first()).toHaveAttribute('aria-pressed', 'true');
    await expect(installationTags.last()).toHaveAttribute('title', 'User: 0.4.4');
    await expect(installationTags.first()).toHaveCSS('border-radius', '10px');
    await expect(page.locator('.detail-tag').first()).toHaveCSS('border-radius', '10px');
    await expectBorderlessBadges(page);
    await installationTags.first().hover();
    await expectBorderlessBadges(page);
    await expect(installationTags.first()).toHaveCSS('font-weight', '600');
    await expect(page.locator('#app')).not.toContainText('My project');
    await expect(page.getByRole('button', { name: 'Install as dev…' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`plugin-installations-${theme}.png`), fullPage: true });
    await installationTags.first().focus();
    await page.keyboard.press('Tab');
    await expect(installationTags.last()).toBeFocused();
    await expect(installationTags.last()).toHaveCSS('outline-style', 'solid');
    await expect(installationTags.last()).toHaveCSS('outline-width', '1px');
    await page.keyboard.press('Enter');
    await expect(page.locator('html')).toHaveAttribute('data-last-message', JSON.stringify({
      type: 'details', id: item.id, scopeKey: 'global:/home/user/.apm'
    }));
    state.scopeKey = 'global:/home/user/.apm'; state.item = state.installed[1];
    await postMessage(page, { type: 'state', state });
    await expect(installationTags.last()).toBeFocused();
    await expect(installationTags.last()).toHaveAttribute('aria-pressed', 'true');
    await expect(installationTags.first()).toHaveAttribute('aria-pressed', 'false');
    await expect(installationTags.last()).toHaveCSS('font-weight', '600');
    await expect(installationTags.first()).not.toHaveCSS('font-weight', '600');
    await expect(page.locator('.scope-summary')).toHaveCount(0);
    await expect(page.locator('#app')).not.toContainText('User — Local');
    await page.emulateMedia({ forcedColors: 'active' });
    for (const badge of await page.locator('.badge, .content-count').all()) {
      await expect(badge).toHaveCSS('border-width', '1px');
    }
    await page.emulateMedia({ forcedColors: 'none' });

    state.actionResult = {
      action: 'audit', title: 'Audit package', status: 'failed', command: 'apm audit sample --format json',
      summary: 'Audit failed; scan coverage is incomplete.',
      audit: {
        passed: false, summary: { files_scanned: 0 },
        coverage: { complete: false, primitives: [{ file: '.github/hooks.json', pointer: '/hooks/0', target: 'copilot', kind: 'hooks', status: 'incomplete', diagnostic: 'The structured prompt could not be inspected. Review this primitive before trusting the scan.' }] },
        findings: [{ severity: 'warning', file: '.github/hooks.json', pointer: '/hooks/0', decodedLine: 3, decodedColumn: 7, category: 'unicode', message: 'Hidden character in decoded prompt.', remediation: 'Review the source prompt.' }]
      }
    };
    await postMessage(page, { type: 'state', state });
    await expect(page.locator('.audit-coverage')).toContainText('not a clean result');
    await expect(page.locator('.coverage-diagnostics')).toContainText('could not be inspected');
    await expect(page.locator('.findings')).toContainText('decoded 3:7');
    await expect(page.locator('.findings')).toContainText('Remediation: Review the source prompt.');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`audit-coverage-${theme}.png`), fullPage: true });
  });

  test(`package browser shows a two-column gallery and in-place details in ${theme}`, async ({ page }, testInfo) => {
    const dark = theme !== 'light';
    await page.setViewportSize({ width: 1200, height: 640 });
    await page.setContent('<main id="app"></main>');
    await page.addStyleTag({ content: `:root {
      --vscode-font-family: Arial, sans-serif; --vscode-font-size:13px;
      --vscode-foreground:${dark ? '#ddd' : '#222'};
      --vscode-editor-background:${dark ? '#1e1e1e' : '#fff'};
      --vscode-sideBar-background:${dark ? '#181818' : '#f3f3f3'};
      --vscode-widget-border:${theme === 'high-contrast' ? '#fff' : dark ? '#313131' : '#e5e5e5'};
      --vscode-input-background:${dark ? '#252526' : '#fff'};
      --vscode-input-border:${theme === 'high-contrast' ? '#fff' : '#454545'};
      --vscode-button-background:#0078d4; --vscode-button-foreground:white;
      --vscode-descriptionForeground:${dark ? '#aaa' : '#555'};
      --vscode-badge-background:${dark ? '#444' : '#d6d6d6'}; --vscode-badge-foreground:${dark ? '#fff' : '#111'};
      --vscode-list-hoverBackground:${dark ? '#2b2d2e' : '#e5e5e5'};
      --vscode-list-inactiveSelectionBackground:${dark ? '#37373d' : '#e4e6f1'};
      --vscode-focusBorder:#0078d4; --vscode-progressBar-background:#0078d4;
    }` });
    await page.addStyleTag({ path: 'dist/webview.css' });
    await page.evaluate(() => {
      Object.defineProperty(window, 'acquireVsCodeApi', { value: () => ({ getState: () => undefined, setState: () => {}, postMessage: (message: unknown) => {
        document.documentElement.dataset.lastMessage = JSON.stringify(message);
      } }) });
    });
    await page.addScriptTag({ path: 'dist/webview.js' });
    const catalog = Array.from({ length: 24 }, (_, i) => ({
      id: `${i % 2 ? 'team-skills' : 'copilot-plugins'}::package-${i}`, name: `package-${String(i).padStart(2, '0')}`,
      marketplace: i % 2 ? 'team-skills' : 'copilot-plugins', description: `Agent workflow ${i} with a description long enough to wrap inside a card.`,
      version: `1.${i}.0`, installed: i === 0
    }));
    const workspace = { kind: 'workspace' as const, label: 'My project', path: '/project' };
    const state: State = {
      mode: 'gallery', gallery: true, trusted: true, busy: false, errors: [], version: '0.35.0', browserSearch: '', projectPresent: true,
      scopes: [workspace], scopeKey: 'workspace:/project', commands: descriptors, availableCommands: ['install', 'view'],
      marketplaces: [{ name: 'copilot-plugins', source: 'github/copilot-plugins' }, { name: 'team-skills', source: 'example/team-skills' }],
      catalog: withInstallations(catalog, [{ ...catalog[0], scope: workspace }]), installed: [{ ...catalog[0], scope: workspace }]
    };
    await postMessage(page, { type: 'state', state });
    await expect(page.locator('.gallery-nav-count')).toHaveText(['24', '1', '0', '1', '0', '0', '12', '12']);
    await expect(page.locator('.gallery-group-heading > span:first-child')).toHaveText(['copilot-plugins', 'team-skills']);
    await expect(page.locator('.gallery-main img')).toHaveCount(0);
    const cards = page.locator('.package-card');
    const packageVersionStyle = await cards.first().locator('.version').evaluate(element => ({
      color: getComputedStyle(element).color, fontSize: getComputedStyle(element).fontSize
    }));
    const [first, second] = [(await cards.nth(0).boundingBox())!, (await cards.nth(1).boundingBox())!];
    expect(second.y).toBe(first.y);
    expect(second.x).toBeGreaterThan(first.x + first.width);
    await expect(cards.first().locator('.badge')).toHaveText(['Project: Installed']);
    expect(await cards.first().locator('.description').evaluate(element => element.scrollWidth <= element.clientWidth
      && element.getBoundingClientRect().height > parseFloat(getComputedStyle(element).lineHeight) * 1.5)).toBe(true);
    await expectBorderlessBadges(page);
    const nav = (await page.locator('.gallery-nav').boundingBox())!, main = (await page.locator('#gallery-main').boundingBox())!;
    expect(nav.x + nav.width).toBeLessThan(main.x);
    const filters = page.getByRole('complementary', { name: 'Package filters' });
    const filterBox = (await filters.boundingBox())!;
    expect(filterBox.x + filterBox.width).toBeLessThan(main.x);
    expect(filterBox.y).toBeGreaterThan(nav.y + nav.height);
    const order = filters.getByRole('group', { name: 'Order by', exact: true });
    await expect(filters.locator('legend')).toHaveText(['Order by', 'Marketplace']);
    await expect(filters.getByRole('group', { name: 'Scope', exact: true })).toHaveCount(0);
    await expect(order.getByRole('radio')).toHaveCount(3);
    const orderBox = (await order.boundingBox())!, marketplaceBox = (await filters.getByRole('group', { name: 'Marketplace', exact: true }).boundingBox())!;
    expect(orderBox.y + orderBox.height).toBeLessThan(marketplaceBox.y);
    expect(orderBox.x + orderBox.width).toBeLessThan(main.x);
    await expect(page.locator('.gallery-controls select')).toHaveCount(0);
    await expect(page.locator('.filter-button')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth && document.documentElement.scrollHeight <= window.innerHeight)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`package-browser-${theme}.png`) });

    await filters.getByRole('radio', { name: 'team-skills', exact: true }).check();
    await expect(cards).toHaveCount(12);
    await order.getByRole('radio', { name: 'Name (A-Z)', exact: true }).focus();
    await page.keyboard.press('ArrowDown');
    await expect(cards.first().locator('strong')).toHaveText('package-23');
    await expect(order.getByRole('radio', { name: 'Name (Z-A)', exact: true })).toBeChecked();
    await expect(order.getByRole('radio', { name: 'Name (Z-A)', exact: true })).toBeFocused();
    await filters.getByRole('radio', { name: 'All marketplaces', exact: true }).focus();
    await page.keyboard.press('ArrowDown');
    await expect(filters.getByRole('radio', { name: 'copilot-plugins', exact: true })).toBeChecked();
    await expect(filters.getByRole('radio', { name: 'copilot-plugins', exact: true })).toBeFocused();
    await expect(cards.first().locator('strong')).toHaveText('package-22');
    await page.getByRole('button', { name: 'Clear search and filters', exact: true }).click();
    await expect(cards).toHaveCount(24);
    await expect(order.getByRole('radio', { name: 'Name (A-Z)', exact: true })).toBeChecked();

    const scrolled = await page.locator('#gallery-main').evaluate(element => { element.scrollTop = 200; return element.scrollTop; });
    expect(scrolled).toBe(200);
    await expect(page.locator('.gallery-controls')).toBeInViewport();
    await expect(filters.getByRole('radio', { name: 'All marketplaces', exact: true })).toBeInViewport();
    expect((await page.locator('.gallery-controls').boundingBox())!.y).toBeCloseTo(main.y + 1, 0);
    await postMessage(page, { type: 'state', state: { ...state, busy: true } });
    await expect(page.getByRole('progressbar', { name: 'Refreshing packages' })).toBeVisible();
    expect(await page.locator('#gallery-main').evaluate(element => element.scrollTop)).toBe(scrolled);
    await postMessage(page, { type: 'state', state });

    const opened = page.locator('.package-card', { hasText: 'package-07' });
    await opened.click();
    await expect(page.locator('html')).toHaveAttribute('data-last-message', '{"type":"details","id":"team-skills::package-7"}');
    await postMessage(page, { type: 'state', state: { ...state, mode: 'details', item: catalog[7], readmeHtml: '<p>Package documentation.</p>' } });
    const back = page.getByRole('button', { name: 'Back to packages' });
    await expect(back).toBeFocused();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('package-07');
    const backBox = (await back.boundingBox())!, titleBox = (await page.getByRole('heading', { level: 1 }).boundingBox())!;
    expect(backBox.x + backBox.width).toBeLessThan(titleBox.x);
    expect(await page.locator('#gallery-main').evaluate(element => element.scrollTop)).toBe(0);
    await page.screenshot({ path: testInfo.outputPath(`package-browser-details-${theme}.png`) });
    await page.keyboard.press('Enter');
    await expect(page.locator('html')).toHaveAttribute('data-last-message', '{"type":"back"}');
    await postMessage(page, { type: 'state', state });
    await expect(opened).toBeFocused();
    expect(await page.locator('#gallery-main').evaluate(element => element.scrollTop)).toBe(scrolled);

    await page.setViewportSize({ width: 520, height: 640 });
    const narrowNav = (await page.locator('.gallery-nav').boundingBox())!;
    expect(narrowNav.y + narrowNav.height).toBeLessThanOrEqual((await page.locator('#gallery-main').boundingBox())!.y);
    expect((await cards.nth(1).boundingBox())!.y).toBeGreaterThan((await cards.nth(0).boundingBox())!.y);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await filters.getByRole('radio', { name: 'team-skills', exact: true }).check();
    await expect(cards).toHaveCount(12);
    await order.getByRole('radio', { name: 'Name (Z-A)', exact: true }).check();
    await expect(cards.first().locator('strong')).toHaveText('package-23');
    await page.getByRole('button', { name: 'Clear search and filters', exact: true }).click();
    await page.screenshot({ path: testInfo.outputPath(`package-browser-narrow-${theme}.png`) });
    await page.setViewportSize({ width: 320, height: 640 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.emulateMedia({ forcedColors: 'active' });
    await expect(page.locator('#gallery-nav-catalog')).toHaveCSS('forced-color-adjust', 'none');
    await page.emulateMedia({ forcedColors: 'none' });

    await page.setViewportSize({ width: 1200, height: 640 });
    const installed = [{ ...catalog[0], scope: workspace, direct: true, metadata: { lockIdentity: 'github/copilot-plugins/package-0' } }];
    const node = (packageName: string, version: string, children: DependencyTreeNode[] = []): DependencyTreeNode => ({ label: `${packageName}@${version}`, packageName, version, children });
    const tree = { label: 'My project (local)', children: [
      node('github/copilot-plugins/package-0', '1.0.0', [node('example/shared-helpers', '2.4.1', [node('example/text-tools', '0.9.0')]), { label: '3 skills', children: [] }])
    ] };
    await postMessage(page, { type: 'state', state: { ...state, installed, dependencyTrees: { 'workspace:/project': { root: tree } } } });
    await page.locator('#gallery-nav-dependencies').click();
    await page.getByRole('button', { name: 'Tree' }).click();
    const treeItems = page.getByRole('treeitem');
    await expect(treeItems).toHaveCount(4);
    const rows = page.locator('.dependency-row');
    for (const radio of await order.getByRole('radio').all()) await expect(radio).toBeDisabled();
    await expect(rows.first().locator('strong')).toHaveText('package-00');
    expect((await rows.nth(1).boundingBox())!.x).toBeLessThan((await rows.nth(1).locator('strong').boundingBox())!.x - 16);
    await treeItems.first().focus();
    await page.keyboard.press('ArrowDown');
    await expect(treeItems.nth(1)).toBeFocused();
    await expect(rows.nth(1)).not.toHaveCSS('outline-style', 'none');
    await page.screenshot({ path: testInfo.outputPath(`package-browser-dependency-tree-${theme}.png`) });

    await page.locator('#gallery-nav-catalog').click();
    await postMessage(page, { type: 'state', state: { ...state, marketplaces: Array.from({ length: 30 }, (_, i) => ({
      name: `marketplace-${i}-with-a-long-name`, source: `example/marketplace-${i}`
    })) } });
    const lastFilter = filters.getByRole('radio', { name: 'marketplace-9-with-a-long-name', exact: true });
    await lastFilter.check();
    await expect(lastFilter).toBeChecked();
    await expect(lastFilter).toBeInViewport();
    expect(await page.locator('#gallery-sidebar').evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    await page.locator('#gallery-nav-mcp').click();
    const mcpSearch: State = {
      ...state,
      mcpSearch: {
        scope: 'project', projectKey: 'workspace:/project', query: 'issues',
        registry: { url: 'https://registry.example', source: 'config' },
        results: [
          { name: 'io.example/issues', title: 'Issues', description: 'A fictional issue-tracking server with a deliberately long summary to exercise wrapping in narrow layouts.', version: '1.0.0', status: 'deprecated', remotes: ['streamable-http'], packages: ['npm'] },
          { name: 'io.example/other', title: 'Another fictional server', remotes: [], packages: [] }
        ],
        more: true, loading: false
      }
    };
    await postMessage(page, { type: 'state', state: mcpSearch });
    await expect(page.getByRole('heading', { name: 'Registry servers' })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Results for "issues"' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Load more' })).toBeVisible();
    await page.setViewportSize({ width: 809, height: 640 });
    const result = page.locator('.mcp-row').first(), version = result.locator('.version');
    await expect(version).toHaveText('1.0.0');
    await expect(version).toHaveCSS('color', packageVersionStyle.color);
    await expect(version).toHaveCSS('font-size', packageVersionStyle.fontSize);
    await expect(version).not.toHaveClass(/badge/);
    const resultTitleBox = (await result.locator('.marketplace-title').boundingBox())!, versionBox = (await version.boundingBox())!;
    expect(versionBox.x + versionBox.width).toBeCloseTo(resultTitleBox.x + resultTitleBox.width, 0);
    await page.evaluate(() => { document.documentElement.dataset.lastMessage = 'unchanged'; });
    const transportFilter = page.getByRole('combobox', { name: 'Transport', exact: true });
    await transportFilter.focus();
    await transportFilter.selectOption('streamable-http');
    await expect(transportFilter).toBeFocused();
    await expect(page.locator('.mcp-row')).toHaveCount(1);
    await expect(page.locator('html')).toHaveAttribute('data-last-message', 'unchanged');
    await expect(page.getByRole('status')).toHaveText('1 of 2 loaded MCP servers match filters.');
    await transportFilter.selectOption('');
    await page.getByRole('textbox', { name: 'Search the MCP registry by server name' }).focus();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`mcp-registry-search-${theme}.png`) });
    await page.setViewportSize({ width: 320, height: 640 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await page.locator('#gallery-main').evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`mcp-registry-search-narrow-${theme}.png`) });
    const longVersion = '1.' + '2'.repeat(254);
    mcpSearch.mcpSearch!.results[1].version = longVersion;
    await postMessage(page, { type: 'state', state: mcpSearch });
    await expect(page.locator('.mcp-row').last().locator('.version')).toHaveText(longVersion);
    expect(await page.locator('#gallery-main').evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);

    await page.setViewportSize({ width: 809, height: 640 });
    const resultName = 'io.example/server-19';
    const scrollSearch: State = {
      ...mcpSearch,
      mcpSearch: {
        ...mcpSearch.mcpSearch!,
        results: Array.from({ length: 20 }, (_, i) => ({
          name: `io.example/server-${i}`, title: `Server ${i}`, description: `Description for server ${i}`,
          remotes: [], packages: []
        }))
      }
    };
    await postMessage(page, { type: 'state', state: scrollSearch });
    const openedResult = page.locator('.mcp-row').last().getByRole('button', { name: `Show registry details for ${resultName}` });
    await openedResult.scrollIntoViewIfNeeded();
    const searchScroll = await page.locator('#gallery-main').evaluate(element => element.scrollTop);
    expect(searchScroll).toBeGreaterThan(0);
    await openedResult.click();
    await postMessage(page, { type: 'state', state: {
      ...scrollSearch,
      mcpDetail: { scope: 'project', projectKey: 'workspace:/project', name: resultName, lookup: true, loading: true }
    } });
    await expect(page.locator('#gallery-main')).toHaveJSProperty('scrollTop', 0);
    await page.getByRole('button', { name: 'Back to search results' }).click();
    await postMessage(page, { type: 'state', state: scrollSearch });
    const restoredResult = page.locator('.mcp-row').last().getByRole('button', { name: `Show registry details for ${resultName}` });
    await expect(restoredResult).toBeFocused();
    await expect(restoredResult).toBeInViewport();
    expect(await page.locator('#gallery-main').evaluate(element => element.scrollTop)).toBe(searchScroll);

    const more = page.getByRole('button', { name: 'Load more' });
    await more.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('html')).toHaveAttribute('data-last-message', '{"type":"mcpSearch","action":"more","projectKey":"workspace:/project"}');
    await postMessage(page, { type: 'state', state: { ...scrollSearch, mcpSearch: { ...scrollSearch.mcpSearch!, loading: true } } });
    await expect(page.getByRole('button', { name: 'Loading more…' })).toBeFocused();
    await expect(page.getByRole('status')).toHaveText('Loading more MCP servers. 20 loaded.');
    await page.evaluate(() => { document.documentElement.dataset.lastMessage = 'unchanged'; });
    await page.keyboard.press('Enter');
    await expect(page.locator('html')).toHaveAttribute('data-last-message', 'unchanged');
    await postMessage(page, { type: 'state', state: { ...scrollSearch, mcpSearch: {
      ...scrollSearch.mcpSearch!,
      results: [...scrollSearch.mcpSearch!.results, { name: 'io.example/next', remotes: [], packages: [] }],
      more: false
    } } });
    await expect(page.getByRole('status')).toHaveText('21 MCP servers loaded.');
    const nextResult = page.getByRole('button', { name: 'Show registry details for io.example/next' });
    await expect(nextResult).toBeFocused();
    await expect(nextResult).toBeInViewport();

    await postMessage(page, { type: 'state', state: scrollSearch });
    await page.getByRole('button', { name: 'Load more' }).focus();
    await page.keyboard.press('Enter');
    await postMessage(page, { type: 'state', state: { ...scrollSearch, mcpSearch: { ...scrollSearch.mcpSearch!, loading: true } } });
    const failedSearch: State = {
      ...scrollSearch, mcpSearch: { ...scrollSearch.mcpSearch!, results: [], more: false, error: 'HTTP 503' }
    };
    await postMessage(page, { type: 'state', state: failedSearch });
    const retrySearch = page.getByRole('button', { name: 'Retry search' });
    await retrySearch.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('html')).toHaveAttribute('data-last-message', '{"type":"mcpSearch","action":"refresh","projectKey":"workspace:/project"}');
    const searchInput = page.getByRole('textbox', { name: 'Search the MCP registry by server name' });
    await expect(searchInput).toBeFocused();
    await postMessage(page, { type: 'state', state: {
      ...failedSearch, mcpSearch: { ...failedSearch.mcpSearch!, error: undefined, loading: true }
    } });
    await expect(searchInput).toBeFocused();
    await expect(page.getByRole('status')).toHaveText('Searching the MCP registry.');
    await postMessage(page, { type: 'state', state: failedSearch });
    await expect(searchInput).toBeFocused();
    await expect(page.getByRole('status')).toHaveText('MCP registry search failed. 0 loaded.');

    const filteredSearch: State = {
      ...scrollSearch, mcpSearch: { ...scrollSearch.mcpSearch!,
        results: scrollSearch.mcpSearch!.results.map(server => ({ ...server, transports: ['stdio'] })) }
    };
    await postMessage(page, { type: 'state', state: filteredSearch });
    await page.getByRole('combobox', { name: 'Transport', exact: true }).selectOption('stdio');
    await page.getByRole('button', { name: 'Load more' }).focus();
    await page.keyboard.press('Enter');
    await postMessage(page, { type: 'state', state: { ...filteredSearch, mcpSearch: { ...filteredSearch.mcpSearch!, loading: true } } });
    await postMessage(page, { type: 'state', state: { ...filteredSearch, mcpSearch: {
      ...filteredSearch.mcpSearch!, more: false,
      results: [...filteredSearch.mcpSearch!.results,
        { name: 'io.example/hidden', remotes: ['sse'], packages: [], transports: ['sse'] },
        { name: 'io.example/visible', remotes: [], packages: ['npm'], transports: ['stdio'] }]
    } } });
    await expect(page.getByRole('button', { name: 'Show registry details for io.example/visible' })).toBeFocused();
    await expect(page.getByRole('status')).toHaveText('21 of 22 loaded MCP servers match filters.');
  });
}
