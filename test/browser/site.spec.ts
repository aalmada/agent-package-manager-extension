import { test, expect, type Page } from '@playwright/test';
import { resolve, extname } from 'node:path';

const base = 'https://pages.example/agent-package-manager-extension/';
const mimeTypes: Record<string, string> = {
  '.html': 'text/html', '.css': 'text/css', '.mjs': 'text/javascript', '.png': 'image/png', '.svg': 'image/svg+xml'
};

async function openSite(page: Page) {
  await page.route(`${base}**`, async route => {
    const file = new URL(route.request().url()).pathname.slice(new URL(base).pathname.length) || 'index.html';
    await route.fulfill({
      path: resolve('_site', file),
      contentType: mimeTypes[extname(file)]
    });
  });
  await page.goto(base);
}

test('site loads from a project Pages path with working assets, anchors, and installation links', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await openSite(page);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Your AI toolkit.One place to manage it.');
  await expect(page.getByRole('tablist')).toBeVisible();
  for (const tab of await page.getByRole('tab').all()) {
    await tab.click();
    const panel = page.locator(`#${await tab.getAttribute('aria-controls')}`);
    await expect(panel).toBeVisible();
    await expect(panel.locator('img')).toBeVisible();
    await expect.poll(() => panel.locator('img').evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0)).toBe(true);
    const fullScreenshot = panel.getByRole('link');
    expect(await fullScreenshot.getAttribute('href')).toBe(await panel.locator('img').getAttribute('src'));
  }
  for (const link of await page.locator('a[href^="#"]').all()) {
    const href = await link.getAttribute('href');
    await expect(page.locator(href!)).toHaveCount(1);
  }
  await expect(page.locator('.hero-screen img')).toHaveJSProperty('naturalWidth', 2200);
  await expect(page.getByRole('link', { name: 'Install from Marketplace' })).toHaveCount(2);
  await expect(page.getByRole('link', { name: 'Install from Marketplace' }).first()).toHaveAttribute('href', 'https://marketplace.visualstudio.com/items?itemName=antao-almada.apm-package-manager');
  await expect(page.getByRole('link', { name: 'Get it on Open VSX' }).first()).toHaveAttribute('href', 'https://open-vsx.org/extension/antao-almada/apm-package-manager');
  await expect(page.getByRole('link', { name: 'Download VSIX' })).toHaveCount(2);
  for (const link of await page.getByRole('link', { name: 'Download VSIX' }).all()) {
    await expect(link).toHaveAttribute('href', 'https://github.com/aalmada/agent-package-manager-extension/releases');
  }
  expect(errors).toEqual([]);
});

test('showcase supports click, arrow wraparound, Home, End, and focusable panels', async ({ page }) => {
  await openSite(page);
  await page.keyboard.press('Tab');
  await expect(page.getByRole('link', { name: 'Skip to content' })).toBeFocused();
  await expect(page.getByRole('link', { name: 'Skip to content' })).toHaveCSS('clip-path', 'none');
  const tabs = page.getByRole('tab');
  await tabs.first().focus();
  await page.keyboard.press('ArrowLeft');
  await expect(tabs.last()).toBeFocused();
  await expect(tabs.last()).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowRight');
  await expect(tabs.first()).toBeFocused();
  await page.keyboard.press('End');
  await expect(tabs.last()).toBeFocused();
  await page.keyboard.press('Home');
  await expect(tabs.first()).toBeFocused();
  await tabs.nth(2).click();
  await expect(page.getByRole('tabpanel')).toHaveCount(1);
  await expect(page.getByRole('tabpanel')).toHaveAccessibleName('Discover MCP servers');
  await page.keyboard.press('Tab');
  await expect(page.getByRole('tabpanel')).toBeFocused();
  await expect(page.getByRole('tabpanel')).toHaveCSS('outline-offset', '-4px');
  await expect(page.getByRole('tab', { selected: true })).toHaveCount(1);
});

test('mobile layouts fit without horizontal scrolling, including expanded FAQs', async ({ page }, testInfo) => {
  await openSite(page);
  for (const summary of await page.locator('summary').all()) {
    await summary.click();
  }
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: testInfo.outputPath(`site-${width}.png`), fullPage: true });
  }
});

test('essential content and all screenshots remain available without JavaScript', async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  try {
    const page = await context.newPage();
    await openSite(page);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByRole('tablist')).toBeHidden();
    for (const panel of await page.locator('.showcase-panel').all()) {
      await expect(panel).toBeVisible();
    }
    await page.getByText('Do I still need the APM CLI?', { exact: true }).click();
    await expect(page.getByText('Yes. APM resolves and installs the packages;', { exact: false })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Install from Marketplace' }).first()).toBeVisible();
  } finally {
    await context.close();
  }
});
