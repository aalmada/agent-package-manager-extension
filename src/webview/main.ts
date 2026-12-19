import DOMPurify from 'dompurify';
import type { BrowserSection, MarketplaceAction, MarketplaceRow, MarketplaceScope, McpAction, McpDetailView, McpScope, McpSearchAction, McpSearchView, McpServerGroup, McpServerRow, State, Message } from '../protocol';
import type { McpRegistrySource, McpServerInput, McpServerSummary } from '../apm/mcpRegistry';
import type { PackageAction } from '../apm/actions';
import type { PackageItem, Scope } from '../apm/types';
import { dependencyTreeItem, type DependencyTreeNode } from '../apm/dependencyTree';
import { marketplaceLabel, samePackage } from '../apm/packageState';
import { versionUpdateKind } from '../apm/versions';
import { externalLink, renderActionResult, renderDetailSections } from './details';
import { countHeading, el, setRoleLabel } from './dom';
import { filterPackages, filterTokens, normalizeScopeTokens, sectionPackages, withStatus, withToken, type Filters } from './filter';
import type { Workflow } from '../apm/workflows';
import { scopeKey, scopeKindLabel, validMcpSearchQuery } from '../protocol';

declare function acquireVsCodeApi(): { postMessage(message: Message): void; getState(): unknown; setState(value: unknown): void };
const api = acquireVsCodeApi();
const root = document.getElementById('app')!;
const tooltipNode = el('div', 'webview-tooltip');
tooltipNode.id = 'apm-webview-tooltip';
tooltipNode.setAttribute('role', 'tooltip');
tooltipNode.hidden = true;
const mcpSearchStatus = el('div', 'visually-hidden');
mcpSearchStatus.id = 'mcp-search-status';
mcpSearchStatus.setAttribute('role', 'status');
document.body.append(tooltipNode, mcpSearchStatus);
let tooltipTarget: HTMLElement | undefined;
type PackageSection = 'catalog' | 'installed' | 'updates' | 'dependencies';
type GallerySection = PackageSection | 'marketplaces' | 'mcp';
const gallerySections: GallerySection[] = ['catalog', 'installed', 'updates', 'dependencies', 'marketplaces', 'mcp'];
const managementSection = (section: GallerySection): section is 'marketplaces' | 'mcp' => section === 'marketplaces' || section === 'mcp';
type DependencyView = 'list' | 'tree';
type Saved = { search?: string; limit?: Record<string, number>; collapsed?: Partial<Record<BrowserSection, boolean>>; sizes?: Partial<Record<BrowserSection, number>>;
  gallerySection?: GallerySection; dependencyView?: DependencyView; dependencyScope?: string };
const saved = api.getState() as Saved | undefined;
let state: State;
let search = saved?.search ?? '';
let limits: Record<string, number> = saved?.limit ?? {};
const collapsed = saved?.collapsed ?? {};
const sizes = saved?.sizes ?? {};
let gallerySection: GallerySection = gallerySections.find(section => section === saved?.gallerySection) ?? 'catalog';
let dependencyView: DependencyView = saved?.dependencyView === 'tree' ? 'tree' : 'list';
let dependencyScope = typeof saved?.dependencyScope === 'string' ? saved.dependencyScope : '';
const collapsedTree = new Set<string>();
let treeFocus = '';
let galleryScroll = 0;
let mcpSearchScroll = 0;
let galleryFocus = '';
/** Unsubmitted registry search text, and the submitted query it was last synchronized with. */
let mcpQueryDraft = '';
let mcpQuerySeen: string | undefined;
/** Search page element to focus when returning from details. */
let mcpSearchFocus = '';
let pendingMcpMore: { key: string; count: number; loading: boolean } | undefined;
let mcpFilterKey = '', mcpTransportFilter = '', mcpPackageFilter = '';
let stopResize: (() => void) | undefined;
const send = (message: Message) => api.postMessage(message);
function save() { api.setState({ search, limit: limits, collapsed, sizes, gallerySection, dependencyView, dependencyScope }); }
const codicons = {
  cloudDownload: '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" fill="none"><path d="M5.5 10.5H4.25a2.75 2.75 0 0 1-.18-5.49A4.25 4.25 0 0 1 12.5 4.5a2.75 2.75 0 0 1 0 5.5H10.5" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5"/><path d="M8 6.25v6m0 0-2.25-2.25M8 12.25l2.25-2.25M5.75 14.25h4.5" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5"/></svg>',
  clearAll: '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" fill="currentColor"><path d="M13.5004 12.0004C13.7762 12.0006 14.0004 12.2245 14.0004 12.5004C14.0002 12.7761 13.7761 13.0002 13.5004 13.0004H2.50037C2.22449 13.0004 2.00056 12.7762 2.00037 12.5004C2.00037 12.2244 2.22437 12.0004 2.50037 12.0004H13.5004Z"/><path d="M13.5004 9.00037C13.7762 9.00056 14.0004 9.22449 14.0004 9.50037C14.0002 9.77608 13.7761 10.0002 13.5004 10.0004H2.50037C2.22449 10.0004 2.00056 9.7762 2.00037 9.50037C2.00037 9.22437 2.22437 9.00037 2.50037 9.00037H13.5004Z"/><path d="M13.5004 6.00037C13.7762 6.00056 14.0004 6.22449 14.0004 6.50037C14.0002 6.77608 13.7761 7.00017 13.5004 7.00037H7.50037C7.22449 7.00037 7.00056 6.7762 7.00037 6.50037C7.00037 6.22437 7.22437 6.00037 7.50037 6.00037H13.5004Z"/><path d="M5.50037 0.999023C5.63295 0.999115 5.76009 1.05179 5.85388 1.14551C5.94777 1.23939 6.00037 1.36722 6.00037 1.5C6.00027 1.63265 5.94769 1.75971 5.85388 1.85352L3.7074 4L5.85388 6.14551C5.94777 6.23939 6.00037 6.36722 6.00037 6.5C6.00027 6.63265 5.94769 6.75971 5.85388 6.85352C5.76008 6.94732 5.63302 6.99991 5.50037 7C5.36759 7 5.23976 6.9474 5.14587 6.85352L3.00037 4.70703L0.853882 6.85352C0.760077 6.94732 0.633017 6.99991 0.500366 7C0.36759 7 0.239761 6.9474 0.145874 6.85352C0.0521583 6.75972 -0.000519052 6.63258 -0.000610352 6.5C-0.000610354 6.36722 0.0519875 6.23939 0.145874 6.14551L2.29333 4L0.145874 1.85352C0.0521583 1.75972 -0.000519119 1.63258 -0.000610352 1.5C-0.000610351 1.36722 0.0519874 1.23939 0.145874 1.14551C0.239761 1.05162 0.36759 0.999023 0.500366 0.999023C0.63295 0.999115 0.76009 1.05179 0.853882 1.14551L3.00037 3.29297L5.14587 1.14551C5.23976 1.05162 5.36759 0.999023 5.50037 0.999023Z"/><path d="M13.5004 3.00037C13.7762 3.00056 14.0004 3.22449 14.0004 3.50037C14.0002 3.77608 13.7761 4.00017 13.5004 4.00037H7.50037C7.22449 4.00037 7.00056 3.7762 7.00037 3.50037C7.00037 3.22437 7.22437 3.00037 7.50037 3.00037H13.5004Z"/></svg>',
  filter: '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" fill="currentColor"><path d="M9.5 14H6.5C6.224 14 6 13.776 6 13.5V9.329C6 8.928 5.844 8.552 5.561 8.268L1.561 4.268C1.205 3.911 1 3.418 1 2.914C1 1.858 1.858 1 2.914 1H13.086C14.142 1 15 1.858 15 2.914C15 3.417 14.796 3.911 14.439 4.267L10.439 8.267C10.156 8.551 10 8.927 10 9.328V13.499C10 13.775 9.776 13.999 9.5 13.999V14ZM7 13H9V9.329C9 8.661 9.26 8.033 9.732 7.561L13.732 3.561C13.902 3.391 14 3.155 14 2.915C14 2.411 13.59 2.001 13.086 2.001H2.914C2.41 2.001 2 2.411 2 2.915C2 3.155 2.098 3.391 2.268 3.562L6.268 7.562C6.741 8.034 7 8.662 7 9.33V13.001V13Z"/></svg>',
  back: '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" fill="currentColor"><path d="M13.5 7.5H3.707l4.147-4.146a.5.5 0 1 0-.708-.708l-5 5a.5.5 0 0 0 0 .708l5 5a.5.5 0 0 0 .708-.708L3.707 8.5H13.5a.5.5 0 0 0 0-1Z"/></svg>',
  refresh: '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" fill="currentColor"><path d="M3 8a5 5 0 0 1 9-3h-2a.5.5 0 0 0 0 1h3a.5.5 0 0 0 .5-.5v-3a.5.5 0 0 0-1 0v1.531A6 6 0 1 0 13.978 8.518a.5.5 0 1 0-.997-.085A5 5 0 0 1 3 8Z"/></svg>',
  add: '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M8 3v10M3 8h10"/></svg>',
  branch: '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"><circle cx="4" cy="3" r="1.5"/><circle cx="4" cy="13" r="1.5"/><circle cx="12" cy="3" r="1.5"/><path d="M4 4.5v7M12 4.5c0 3-2 4-8 4"/></svg>',
  copy: '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5 1.75h8.5v10.5H5zM2.5 4.25v10h8.5"/></svg>',
  fileCode: '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 1.75h6L12.5 4.75v9.5h-9zM9.5 1.75v3h3M6.5 7l-1.25 1.5L6.5 10M9.5 7l1.25 1.5L9.5 10"/></svg>',
  key: '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"><circle cx="5.25" cy="5.25" r="2.75"/><path d="m7.25 7.25 6 6m-2.5-2.5 1.5-1.5m.5 3.5 1.5-1.5"/></svg>',
  shield: '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"><path d="M8 1.5 2.5 3.5v3.7c0 3 2 5.4 5.5 7.3 3.5-1.9 5.5-4.3 5.5-7.3V3.5zM8 5v5M5.5 7.5h5"/></svg>',
  shieldCheck: '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"><path d="M8 1.5 2.5 3.5v3.7c0 3 2 5.4 5.5 7.3 3.5-1.9 5.5-4.3 5.5-7.3V3.5zM5.25 8l1.75 1.75 3.75-4"/></svg>',
  trash: '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4h10M6 4V2.5h4V4M4.5 4l.5 9.5h6l.5-9.5M7 6.5v4.5M9 6.5v4.5"/></svg>',
  info: '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="6.25"/><path d="M8 7.25v4M8 4.75h.01"/></svg>',
  search: '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"><circle cx="6.75" cy="6.75" r="4.5"/><path d="m10 10 4.25 4.25"/></svg>',
  settings: '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"><path d="M6.6 1.75h2.8l.4 1.7 1.2.7 1.7-.5 1.4 2.4-1.3 1.2v1.5l1.3 1.2-1.4 2.4-1.7-.5-1.2.7-.4 1.7H6.6l-.4-1.7-1.2-.7-1.7.5-1.4-2.4 1.3-1.2V7.25L1.9 6.05l1.4-2.4 1.7.5 1.2-.7z"/><circle cx="8" cy="8" r="2"/></svg>',
  account: '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" xmlns="http://www.w3.org/2000/svg" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="5" r="2.75"/><path d="M2.5 13.5c.5-2.5 2.5-4 5.5-4s5 1.5 5.5 4"/></svg>',
};
function button(text: string, action: (event: MouseEvent) => void, className = '') {
  const node = el('button', className, text); node.type = 'button'; node.addEventListener('click', action); return node;
}
function action(text: string, type: 'refresh' | 'marketplaces' | 'setup' | 'output' | 'settings' | 'cancel') {
  return button(text, () => send({ type }));
}
function workflowButton(text: string, workflow: Workflow) { return button(text, () => send({ type: 'workflow', workflow })); }
function scopeSummary() {
  const scope = state.scopes.find(scope => `${scope.kind}:${scope.path}` === state.scopeKey);
  return scope ? `${scopeKindLabel(scope)} — ${state.host ?? 'Local'}` : 'Select an APM scope';
}
function badge(text: string) { return el('span', 'badge', text); }
function origin(item: PackageItem) { return marketplaceLabel(item) || item.source || 'Direct source'; }
function installationTag(section: BrowserSection | 'details', installation: PackageItem, select?: () => void) {
  const outdated = installation.updateStatus === 'outdated';
  const kind = outdated ? versionUpdateKind(installation.version, installation.latestVersion) : undefined;
  const updateLabel = kind === undefined ? undefined : kind === 'available' ? 'Update available'
    : `${kind[0].toUpperCase()}${kind.slice(1)} update`;
  const status = section === 'updates' ? outdated ? `${updateLabel}${installation.updateStale ? ' (cached)' : ''}`
    : installation.updateStale ? 'Cached' : undefined
    : outdated ? `${updateLabel}${installation.updateStale ? ' (cached)' : ''}`
      : installation.updateStale ? 'Showing saved update status'
        : installation.updateStatus === 'failed' || installation.updateStatus === 'unknown' ? 'Could not check for updates'
          : installation.updateStatus === 'not-comparable' ? 'Version could not be compared'
            : section === 'catalog' || section === 'details' ? 'Installed' : undefined;
  const scope = installation.scope ? scopeKindLabel(installation.scope) : undefined;
  const text = scope && status ? `${scope}: ${status}` : scope ?? status;
  if (!text) return undefined;
  const tag = select ? button(text, select, 'badge') : badge(text);
  if (kind) {
    tag.classList.add('update-type', `update-type-${kind}`);
    if (installation.latestVersion) {
      const note = kind === 'major' ? 'This may include incompatible changes; review release notes before updating.'
        : kind === 'available' ? 'Review release notes to understand the changes.'
          : 'This label describes the SemVer version bump; review release notes for exact changes.';
      tag.title = `${installation.version} → ${installation.latestVersion}. ${note}`;
    }
  }
  return tag;
}
const packageActionTips: Record<PackageAction, string> = {
  install: 'Choose a destination and confirm installation.',
  installWithOptions: 'Choose a destination and a version or ref, then confirm installation.',
  installDev: 'Choose a destination, then preview or install as a development dependency.',
  uninstall: 'Remove this package from the current scope after confirmation.',
  update: 'Update this package in the current scope after confirmation.',
  audit: 'Scan this installed package for security findings in the workspace.',
  previewInstall: 'Preview an installation without changing files.',
  previewUpdate: 'Preview an update in the current scope without changing files.',
  previewWithOptions: 'Choose a destination and a version or ref, then preview without changing files.',
  applyPreview: 'Review and confirm the previously previewed options.'
};
function packageAction(text: string, name: PackageAction, className = '') {
  const node = button(text, () => send({ type: 'packageAction', action: name }), className);
  node.id = `package-action-${name}`;
  node.disabled = state.actionResult?.status === 'running' || !state.trusted || !state.version;
  attachTooltip(node, packageActionTips[name]);
  return node;
}
function packageListActionsDisabled() {
  return state.busy || state.actionResult?.status === 'running' || !state.trusted || !state.version;
}
function appendActionResult(content: HTMLElement) {
  if (state.actionResult) content.append(renderActionResult(state.actionResult, () => send({ type: 'cancel' }),
    id => send({ type: 'navigate', id }), () => send({ type: 'openActionResult' })));
}
function header(title: string, subtitle?: string) {
  const node = el('header', 'page-header'); node.append(el('h1', '', title));
  if (subtitle) node.append(el('p', 'muted', subtitle));
  return node;
}
function iconButton(label: string, icon: keyof typeof codicons, action: (event: MouseEvent) => void, className = '') {
  const node = button('', action, `icon-button codicon ${className}`.trim());
  node.title = label; node.setAttribute('aria-label', label); node.innerHTML = codicons[icon];
  return node;
}
function hideTooltip(target?: HTMLElement) {
  if (target && tooltipTarget !== target) return;
  tooltipTarget?.removeAttribute('aria-describedby');
  tooltipTarget = undefined;
  tooltipNode.hidden = true;
}
function attachTooltip(target: HTMLElement, label: string) {
  const active = { hovered: false, focused: false };
  const update = () => {
    if (!active.hovered && !active.focused) { hideTooltip(target); return; }
    tooltipTarget?.removeAttribute('aria-describedby');
    tooltipTarget = target;
    tooltipNode.textContent = label;
    tooltipNode.hidden = false;
    const rect = target.getBoundingClientRect(), tip = tooltipNode.getBoundingClientRect();
    tooltipNode.style.left = `${Math.max(4, Math.min(rect.left, window.innerWidth - tip.width - 4))}px`;
    tooltipNode.style.top = `${Math.min(rect.bottom + 4, window.innerHeight - tip.height - 4)}px`;
    target.setAttribute('aria-describedby', tooltipNode.id);
  };
  for (const [enter, leave, key] of [['mouseenter', 'mouseleave', 'hovered'], ['focus', 'blur', 'focused']] as const) {
    const updateActive = (event: Event) => { active[key] = event.type === enter; update(); };
    target.addEventListener(enter, updateActive);
    target.addEventListener(leave, updateActive);
  }
}
function isGallery() { return state.mode === 'gallery' || !!state.gallery; }
function mcpMatchesFilters(server: McpServerSummary) {
  return (!mcpTransportFilter || (server.transports ?? server.remotes).includes(mcpTransportFilter))
    && (!mcpPackageFilter || server.packages.includes(mcpPackageFilter));
}
function render() {
  stopResize?.();
  const focused = document.activeElement instanceof HTMLElement ? document.activeElement.id : '';
  const selection = document.activeElement instanceof HTMLInputElement && document.activeElement.type === 'text' ? document.activeElement.selectionStart : null;
  const scroll = new Map([...root.querySelectorAll<HTMLElement>('.section-body, .gallery-sidebar')].map(body => [body.id, body.scrollTop]));
  hideTooltip();
  const main = document.getElementById('gallery-main');
  const page = root.dataset.page, pageItem = root.dataset.item;
  if (main && page === 'list') galleryScroll = main.scrollTop;
  if (main && page === 'search') mcpSearchScroll = main.scrollTop;
  const detailsScroll = main && page !== 'list' ? main.scrollTop : 0;
  root.replaceChildren();
  const gallery = isGallery();
  root.className = state.mode === 'browser' ? 'sidebar' : gallery ? 'gallery' : 'editor';
  root.setAttribute('aria-busy', String(state.busy));
  const mcpDetail = mcpDetailShown(), mcpSearch = mcpDetail ? undefined : mcpSearchShown();
  const itemKey = mcpDetail ? `mcp|${mcpDetail.scope}|${mcpDetail.name}` : mcpSearch ? `mcp-search|${mcpSearch.scope}|${mcpSearch.projectKey ?? ''}|${mcpSearch.query ?? ''}`
    : state.item ? `${state.scopeKey}|${state.item.id}` : '';
  if (!mcpSearch && !mcpDetail) mcpFilterKey = '';
  if (mcpSearch && mcpFilterKey !== itemKey) {
    mcpFilterKey = itemKey; mcpTransportFilter = ''; mcpPackageFilter = '';
  }
  const filteredStatus = mcpSearch && (mcpTransportFilter || mcpPackageFilter)
    ? `${mcpSearch.results.filter(mcpMatchesFilters).length} of ${mcpSearch.results.length} loaded MCP servers match filters.`
    : `${mcpSearch?.results.length ?? 0} MCP servers loaded.`;
  const status = !mcpSearch || mcpSearch.query === undefined ? '' : mcpSearch.loading
    ? mcpSearch.results.length ? `Loading more MCP servers. ${mcpSearch.results.length} loaded.` : 'Searching the MCP registry.'
    : mcpSearch.error ? `MCP registry search failed. ${mcpSearch.results.length} loaded.`
      : `${filteredStatus}${mcpSearch.limited ? ' Result limit reached.' : ''}`;
  if (mcpSearchStatus.textContent !== status) mcpSearchStatus.textContent = status;
  let moreFocus: string | undefined;
  if (pendingMcpMore) {
    if (!mcpSearch || pendingMcpMore.key !== itemKey || (pendingMcpMore.loading && focused !== 'mcp-search-more')) pendingMcpMore = undefined;
    else if (mcpSearch.loading) pendingMcpMore.loading = true;
    else if (pendingMcpMore.loading) {
      const next = mcpSearch.results.slice(pendingMcpMore.count).find(mcpMatchesFilters);
      const visible = mcpSearch.results.filter(mcpMatchesFilters);
      moreFocus = next ? `mcp-result-${next.name}` : mcpSearch.more ? 'mcp-search-more'
        : visible.length ? `mcp-result-${visible.at(-1)!.name}` : 'mcp-search-input';
      pendingMcpMore = undefined;
    }
  }
  if (gallery) Object.assign(root.dataset, { page: state.mode === 'details' || mcpDetail ? 'details' : mcpSearch ? 'search' : 'list', item: itemKey });
  else { delete root.dataset.page; delete root.dataset.item; }
  const returningFromMcpDetails = page === 'details' && root.dataset.page === 'search' && pageItem?.startsWith('mcp|');
  if (state.mode === 'browser') renderBrowser();
  else if (gallery) renderGallery();
  else renderDetails(root);
  for (const body of root.querySelectorAll<HTMLElement>('.section-body, .gallery-sidebar')) body.scrollTop = scroll.get(body.id) ?? 0;
  const nextMain = document.getElementById('gallery-main');
  if (nextMain) nextMain.scrollTop = root.dataset.page === 'list' ? galleryScroll
    : returningFromMcpDetails ? mcpSearchScroll : page === root.dataset.page && pageItem === itemKey ? detailsScroll : 0;
  if (gallery && page && page !== root.dataset.page) {
    const target = root.dataset.page === 'details' ? document.getElementById('gallery-back')
      : root.dataset.page === 'search' ? (mcpSearchFocus && document.getElementById(mcpSearchFocus)) || document.getElementById('mcp-search-input')
      : document.getElementById(galleryFocus) ?? document.getElementById('search');
    target?.focus({ preventScroll: true });
  } else if (moreFocus) {
    const target = document.getElementById(moreFocus);
    if (target instanceof HTMLButtonElement && target.disabled) document.getElementById('mcp-search-input')?.focus();
    else target?.focus();
  } else if (focused) {
    const input = document.getElementById(focused);
    input?.focus({ preventScroll: true });
    if (input instanceof HTMLInputElement && input.type === 'text' && selection !== null) input.setSelectionRange(selection, selection);
  }
}
function filters(): Filters { return { text: search, marketplace: '', status: '', sort: 'name' }; }
function withoutScopeFilter(value: string) { return withToken(value, '@scope:', ''); }
function acceptedSearch(value: string) {
  const normalized = normalizeScopeTokens(value);
  return isGallery() ? withoutScopeFilter(normalized) : normalized;
}
function applySearch(value: string) {
  search = acceptedSearch(value); limits = {}; save();
  const input = document.getElementById('search') as HTMLInputElement | null;
  if (input) input.value = search;
  const clear = document.querySelector<HTMLButtonElement>('.searchbar .icon-button');
  if (clear) clear.disabled = !search;
  render(); reportFilters();
}
function reportFilters() { send({ type: 'filters', search }); }
function welcome(className: string) {
  const node = el('div', className);
  if (!state.trusted) {
    node.append(el('p', '', 'Trust this workspace to browse and manage APM packages.'), button('Manage Workspace Trust', () => send({ type: 'trust' })));
  } else if (state.busy) {
    node.append(el('p', 'empty', 'Loading packages…'));
  } else {
    node.append(el('p', '', 'APM CLI is not available. Install it to browse and manage packages.'), action('Install APM CLI', 'setup'));
    if (state.error || state.errors.length) {
      const output = action('Show Output', 'output'); output.className = 'secondary'; node.append(output);
    }
  }
  return node;
}
function searchBar(showMenu = true) {
  const searchbar = el('div', 'searchbar');
  const input = el('input'); input.type = 'text'; input.id = 'search'; input.placeholder = 'Search packages or @filters'; input.title = 'Search by name or description. Filters: @marketplace:<name>, @installed, @updates, @dependencies, @sort:<order>.'; input.setAttribute('aria-label', 'Filter packages by text or use @marketplace:<name>, @installed, @updates, @dependencies, or @sort:<order>'); input.value = search;
  if (showMenu) {
    input.title += ' Scope filters: @scope:project, @scope:user.';
    input.setAttribute('aria-label', `${input.getAttribute('aria-label')}, @scope:project, or @scope:user`);
  }
  input.addEventListener('input', () => {
    search = acceptedSearch(input.value);
    if (input.value !== search) input.value = search;
    limits = {}; save(); render(); reportFilters();
  });
  const clear = iconButton('Clear Search Results and Filters', 'clearAll', () => { applySearch(''); document.getElementById('search')?.focus(); });
  clear.setAttribute('aria-label', 'Clear search and filters'); clear.disabled = !search;
  searchbar.append(input, clear);
  if (showMenu) {
    const filter = iconButton('Filter and sort packages', 'filter', event => {
      const box = filter.getBoundingClientRect();
      event.preventDefault(); event.stopPropagation();
      filter.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: box.left, clientY: box.bottom }));
    }, 'filter-button');
    filter.setAttribute('aria-haspopup', 'menu');
    filter.dataset.vscodeContext = JSON.stringify({ webviewSection: 'filter', preventDefaultContextMenuItems: true });
    searchbar.append(filter);
  }
  return searchbar;
}
function renderBrowser() {
  if (!state.trusted || !state.version) {
    root.append(welcome('sidebar-welcome'));
    return;
  }
  const controls = el('div', 'sidebar-controls');
  if (state.scopes.some(scope => scope.kind === 'workspace') && state.projectPresent === false) controls.append(workflowButton('Initialize APM project', 'initialize'));
  controls.append(searchBar());
  root.append(controls);
  root.append(el('div', 'browser-context'));
  renderBrowserContents();
}
function renderBrowserContents() {
  const container = root.querySelector('.browser-context');
  if (!container) return;
  container.replaceChildren();
  if (filterTokens(search).dependencies) {
    const summary = el('div', 'dependency-summary');
    summary.append(el('h2', '', 'Installed dependencies'), el('p', 'muted', scopeSummary()),
      el('p', 'muted', 'User and current project dependencies. Use @scope:user or @scope:project to filter.'),
      button('View dependency tree', () => send({ type: 'dependencyTree' }), 'secondary'),
      button('Back to packages', () => applySearch(withStatus(search, '')), 'secondary'));
    container.append(summary);
  }
  const tokens = filterTokens(search);
  const candidates: BrowserSection[] = tokens.dependencies
    ? ['installed']
    : tokens.installed ? ['installed'] : tokens.updates ? ['updates'] : ['catalog', 'installed', 'updates'];
  const sections = candidates.filter(section => !((section === 'catalog' || section === 'installed' || section === 'updates') && state.hiddenSections?.includes(section)));
  const lists = el('div', 'sections');
  container.append(lists);
  let previous: { section: BrowserSection; node: HTMLElement } | undefined;
  for (const section of sections) {
    const node = el('section', 'package-section');
    node.dataset.section = section;
    node.setAttribute('aria-busy', String(sectionLoading(section)));
    node.classList.toggle('collapsed', !!collapsed[section]);
    node.style.flexGrow = String(sectionSize(section));
    const name = sectionNames[section];
    const headingRow = el('div', 'section-heading-row');
    const heading = button('', () => { collapsed[section] = !collapsed[section]; save(); render(); }, 'section-heading');
    heading.id = `section-heading-${section}`;
    heading.setAttribute('aria-expanded', String(!collapsed[section]));
    heading.setAttribute('aria-controls', `section-body-${section}`);
    const twistie = el('span', 'twistie');
    twistie.setAttribute('aria-hidden', 'true');
    const count = filterPackages(sectionPackages(section, state), filters()).length;
    const countBadge = el('span', 'count-badge', String(count));
    heading.append(twistie, el('span', 'section-title', name));
    if (section === 'updates' || section === 'installed') {
      const updating = section === 'updates';
      countBadge.id = `section-count-${section}`;
      heading.setAttribute('aria-label', `${name}, ${count} ${updating ? 'updates' : 'installed'}`);
      headingRow.append(heading);
      const control = updating
        ? iconButton('Update All', 'cloudDownload', () => send({ type: 'updateAll' }), 'update-all-button')
        : iconButton('Install plugin', 'add', () => send({ type: 'install' }), 'install-plugin-button');
      control.id = updating ? 'update-all' : 'install-plugin';
      attachTooltip(control, control.title);
      control.disabled = packageListActionsDisabled() || (updating && count === 0);
      headingRow.append(control, countBadge);
    } else {
      heading.append(countBadge);
      headingRow.append(heading);
    }
    heading.addEventListener('keydown', event => {
      const index = sections.indexOf(section);
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault(); collapsed[section] = event.key === 'ArrowLeft'; save(); render();
      } else {
        focusSection(event, sections, index, 'section-heading');
      }
    });
    if (!collapsed[section] && previous) lists.append(sectionSash(previous, { section, node }));
    lists.append(node);
    node.append(headingRow);
    const body = renderList(section);
    body.id = `section-body-${section}`;
    body.hidden = !!collapsed[section];
    node.append(body);
    if (!collapsed[section]) previous = { section, node };
  }
}
const sectionNames: Record<BrowserSection, string> = { catalog: 'Catalog', installed: 'Installed', updates: 'Updates',
  direct: 'Direct dependencies', transitive: 'Transitive dependencies', unclassified: 'Unclassified dependencies' };
function focusSection(event: KeyboardEvent, sections: readonly string[], index: number, prefix: string) {
  const target = event.key === 'ArrowDown' ? sections[index + 1] : event.key === 'ArrowUp' ? sections[index - 1] :
    event.key === 'Home' ? sections[0] : event.key === 'End' ? sections.at(-1) : undefined;
  if (target) { event.preventDefault(); document.getElementById(`${prefix}-${target}`)?.focus(); }
}
function dependencyGroups(): BrowserSection[] {
  return ['direct', 'transitive', ...(state.installed.some(item => item.direct === undefined) ? ['unclassified' as const] : [])];
}
function packageTitle(item: PackageItem) {
  const title = el('span', 'package-title');
  title.append(el('strong', '', item.name), el('span', 'version', item.version));
  return title;
}
function sectionSize(section: BrowserSection) {
  const size = sizes[section];
  return typeof size === 'number' && Number.isFinite(size) && size > 0 ? size : 100;
}
function sectionSash(before: { section: BrowserSection; node: HTMLElement }, after: { section: BrowserSection; node: HTMLElement }) {
  const sash = el('div', 'section-sash');
  sash.id = `section-sash-${before.section}-${after.section}`;
  sash.tabIndex = 0;
  sash.setAttribute('role', 'separator');
  sash.setAttribute('aria-orientation', 'horizontal');
  sash.setAttribute('aria-label', `Resize ${sectionNames[before.section]} and ${sectionNames[after.section]}`);
  sash.setAttribute('aria-controls', `section-body-${before.section} section-body-${after.section}`);
  const updateValue = () => {
    sash.setAttribute('aria-valuemin', '0');
    sash.setAttribute('aria-valuemax', '100');
    sash.setAttribute('aria-valuenow', String(Math.round(sectionSize(before.section) / (sectionSize(before.section) + sectionSize(after.section)) * 100)));
  };
  updateValue();
  const resizer = () => {
    const first = before.node.getBoundingClientRect().height - 28;
    const second = after.node.getBoundingClientRect().height - 28;
    const available = first + second;
    const total = sectionSize(before.section) + sectionSize(after.section);
    const minimum = Math.min(20, available / 2);
    return (delta: number) => {
      if (available <= 0) return;
      const next = Math.max(minimum, Math.min(available - minimum, first + delta));
      sizes[before.section] = total * next / available;
      sizes[after.section] = total - sizes[before.section]!;
      before.node.style.flexGrow = String(sizes[before.section]);
      after.node.style.flexGrow = String(sizes[after.section]);
      updateValue();
    };
  };
  sash.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    event.preventDefault();
    stopResize?.();
    sash.focus();
    const resize = resizer(), start = event.clientY;
    sash.setPointerCapture(event.pointerId);
    root.classList.add('resizing');
    const move = (next: PointerEvent) => { if (next.pointerId === event.pointerId) resize(next.clientY - start); };
    const stop = () => {
      sash.removeEventListener('pointermove', move);
      sash.removeEventListener('pointerup', stop);
      sash.removeEventListener('pointercancel', stop);
      sash.removeEventListener('lostpointercapture', stop);
      if (sash.hasPointerCapture(event.pointerId)) sash.releasePointerCapture(event.pointerId);
      root.classList.remove('resizing');
      stopResize = undefined;
      save();
    };
    sash.addEventListener('pointermove', move);
    sash.addEventListener('pointerup', stop);
    sash.addEventListener('pointercancel', stop);
    sash.addEventListener('lostpointercapture', stop);
    stopResize = stop;
  });
  sash.addEventListener('keydown', event => {
    const delta = event.key === 'ArrowUp' ? -10 : event.key === 'ArrowDown' ? 10 :
      event.key === 'Home' ? -Infinity : event.key === 'End' ? Infinity : undefined;
    if (delta === undefined) return;
    event.preventDefault(); resizer()(delta); save();
  });
  return sash;
}
function renderList(section: BrowserSection) {
  if (section === 'installed' && filterTokens(search).dependencies) {
    const body = el('div', 'section-body dependency-groups');
    setRoleLabel(body, 'region', 'Installed dependencies');
    for (const group of dependencyGroups()) {
      const items = filterPackages(sectionPackages(group, state), filters());
      const sectionElement = el('section', 'dependency-group');
      const groupBody = renderList(group);
      groupBody.id = `section-body-${group}`;
      sectionElement.append(el('h3', 'dependency-group-heading', `${sectionNames[group]} (${items.length})`), groupBody);
      body.append(sectionElement);
    }
    return body;
  }
  const name = sectionNames[section];
  const items = sectionPackages(section, state);
  const dependencies = ['direct', 'transitive', 'unclassified'].includes(section);
  const visible = filterPackages(items, filters());
  const body = el('div', 'section-body');
  setRoleLabel(body, 'region', name);
  const installedErrors = state.errors.filter(error => error.startsWith('Installed:'));
  if (dependencies && installedErrors.length && !visible.some(item => {
    const scope = item.scope;
    return scope && !installedErrors.some(error => error.startsWith(`Installed: ${scope.label}:`));
  })) {
    body.append(el('p', 'empty', 'Dependencies unavailable.'), action('Refresh dependencies', 'refresh'));
    return body;
  }
  if (!visible.length) body.append(...emptyContent(section, items.length));
  const limit = limits[name] ?? 100;
  const list = el('div', 'package-list'); list.setAttribute('role', 'list');
  for (const item of visible.slice(0, limit)) {
    const wrapper = el('div'); wrapper.setAttribute('role', 'listitem');
    const row = button('', () => send({ type: 'details', id: item.id, ...(item.scope ? { scopeKey: scopeKey(item.scope) } : {}) }), 'package-row');
    row.id = `package-${name}-${item.scope ? `${scopeKey(item.scope)}-` : ''}${item.id}`;
    const content = el('span', 'package-content');
    content.append(packageTitle(item));
    if (item.description) content.append(el('span', 'description', item.description));
    content.append(el('span', 'marketplace', origin(item)));
    const tags = packageTags(section, item);
    if (tags) content.append(tags);
    row.append(content); wrapper.append(row); list.append(wrapper);
  }
  body.append(list);
  if (visible.length > limit) body.append(button(`Show more (${visible.length - limit} remaining)`, () => { limits[name] = limit + 100; save(); render(); }, 'secondary'));
  return body;
}
function sectionLoading(section: BrowserSection): boolean {
  const packages = ['direct', 'transitive', 'unclassified'].includes(section) ? 'installed' : section;
  return state.loading?.some(value => value === packages) ?? (section === 'updates' && state.busy);
}
function emptyContent(section: BrowserSection, total: number) {
  const dependencies = ['direct', 'transitive', 'unclassified'].includes(section);
  const narrowed = !!withToken(withStatus(search, ''), '@sort:', '');
  const updateError = state.errors.some(error => error.startsWith('Updates:'));
  const uncertainUpdates = state.installed.some(item =>
    ['unchecked', 'unknown', 'failed'].includes(item.updateStatus ?? '') || item.updateStale
  );
  const incomparableUpdates = state.installed.some(item => item.updateStatus === 'not-comparable');
  const loading = sectionLoading(section);
  const text = loading ? section === 'updates' ? 'Checking for updates…' : section === 'catalog' ? 'Loading catalog…' : 'Loading installed packages…' :
    section === 'catalog' && !state.marketplaces.length ? 'No marketplaces registered.' :
      dependencies ? total ? 'No dependencies match your filters.' : 'No dependencies in this group.' :
        narrowed ? 'No packages match your filters.' :
          section === 'updates' ? !state.installed.length ? 'No installed packages to check for updates.' :
            updateError ? 'Could not check for updates. See APM Output for details.' :
              uncertainUpdates ? 'No updates found, but some packages could not be checked.' :
                incomparableUpdates ? 'No updates found, but some package versions could not be compared.' :
                  'All installed packages are up to date.' :
            'No packages found.';
  const nodes: HTMLElement[] = [el('p', 'empty', text)];
  if (section === 'updates' && updateError && !narrowed) nodes.push(action('Show APM Output', 'output'));
  if (!loading && section === 'catalog' && !state.marketplaces.length) nodes.push(action('Add marketplace', 'marketplaces'));
  if (!loading && section === 'installed' && !total && !narrowed) nodes.push(button('Install a package', () => send({ type: 'install' })));
  return nodes;
}
function packageTags(section: BrowserSection, item: PackageItem) {
  const tags = el('span', 'tags');
  const scopeFilter = filterTokens(search).scope;
  const installations = section !== 'catalog' ? [item]
    : item.installations?.filter(installation => !scopeFilter || installation.scope?.kind === scopeFilter) ?? (item.installed ? [item] : []);
  for (const installation of installations) {
    const tag = installationTag(section, installation);
    if (tag) tags.append(tag);
  }
  if (item.metadata?.stale) tags.append(badge('Cached catalog'));
  if (item.direct === false) {
    const transitive = badge('Transitive');
    if (item.requiredBy?.length) transitive.title = requiredByText(item);
    tags.append(transitive);
  }
  return tags.childElementCount ? tags : undefined;
}
function requiredByText(item: PackageItem) { return `Required by ${item.requiredBy!.map(parent => parent.name).join(', ')}`; }
function openPackage(item: PackageItem) {
  send({ type: 'details', id: item.id, ...(item.scope ? { scopeKey: scopeKey(item.scope) } : {}) });
}
const galleryHeadings: Record<GallerySection, [string, string, string]> = {
  catalog: ['Catalog', 'Browse packages', 'Discover agent packages from your registered marketplaces.'],
  installed: ['Installed', 'Installed packages', 'Packages installed in the current project and for your user.'],
  updates: ['Updates', 'Package updates', 'Installed packages with a newer version available.'],
  dependencies: ['Dependencies', 'Dependencies', 'Direct and transitive packages installed in the current project and for your user.'],
  marketplaces: ['Marketplaces', 'Marketplaces', 'Catalogs APM resolves plugin@marketplace references from, for you and for this project.'],
  mcp: ['MCP servers', 'MCP servers', 'Model Context Protocol servers APM configures for your agents, for you and for this project.']
};
function currentGallerySection(): GallerySection {
  if (managementSection(gallerySection)) return gallerySection;
  const tokens = filterTokens(search);
  return tokens.dependencies ? 'dependencies' : tokens.installed ? 'installed' : tokens.updates ? 'updates' : gallerySection;
}
function galleryCount(section: GallerySection) {
  if (section === 'mcp') return (state.mcpConfig?.global.servers.length ?? 0) + (state.mcpConfig?.project?.servers.length ?? 0);
  if (section !== 'marketplaces') return filterPackages(galleryPackages(section), galleryFilters()).length;
  const config = state.marketplaceConfig;
  return (config?.user.length ?? 0) + (config?.project?.entries.length ?? 0);
}
function galleryPackages(section: PackageSection) { return section === 'dependencies' ? state.installed : sectionPackages(section, state); }
function galleryFilters(): Filters { return { ...filters(), text: withStatus(search, '') }; }
function selectGallerySection(section: GallerySection) {
  gallerySection = section; galleryScroll = 0; galleryFocus = `gallery-nav-${section}`;
  save();
  const leaving = state.mode === 'details' || !!state.mcpDetail || !!state.mcpSearch;
  if (state.mcpSearch) send({ type: 'mcpSearch', action: 'close' });
  else if (leaving) send({ type: 'back' });
  const next = withStatus(search, '');
  if (next !== search) applySearch(next);
  else if (!leaving) render();
}
function renderGallery() {
  const ready = state.trusted && !!state.version;
  const current = currentGallerySection();
  const sidebar = el('div', 'gallery-sidebar'); sidebar.id = 'gallery-sidebar';
  const nav = el('nav', 'gallery-nav');
  nav.setAttribute('aria-label', 'Package sections');
  for (const section of gallerySections) {
    const item = button('', () => selectGallerySection(section), 'gallery-nav-item');
    item.id = `gallery-nav-${section}`;
    item.classList.toggle('selected', section === current);
    if (section === current && state.mode !== 'details') item.setAttribute('aria-current', 'page');
    item.append(el('span', 'gallery-nav-label', galleryHeadings[section][0]));
    if (ready) item.append(el('span', 'gallery-nav-count', String(galleryCount(section))));
    item.disabled = !ready;
    item.addEventListener('keydown', event => {
      const index = gallerySections.indexOf(section);
      focusSection(event, gallerySections, index, 'gallery-nav');
    });
    nav.append(item);
  }
  const main = el('div', 'gallery-main'); main.id = 'gallery-main';
  const content = el('div', 'gallery-content');
  main.append(content);
  sidebar.append(nav);
  if (ready && state.mode !== 'details' && !managementSection(current)) sidebar.append(galleryFilterPanel(current));
  root.append(sidebar, main);
  if (!ready) content.append(welcome('gallery-welcome'));
  else if (state.mode === 'details') renderDetails(content);
  else if (current === 'marketplaces') renderMarketplaces(content);
  else if (current === 'mcp') {
    if (state.mcpDetail) renderMcpDetail(content, state.mcpDetail);
    else if (state.mcpSearch) renderMcpSearch(content, state.mcpSearch);
    else renderMcpServers(content);
  }
  else renderGalleryList(content, current);
}
function managementProjectKey() {
  const project = state.scopes.find(scope => scope.kind === 'workspace' && scopeKey(scope) === state.scopeKey)
    ?? state.scopes.find(scope => scope.kind === 'workspace');
  return project && scopeKey(project);
}
const marketplaceSend = (action: MarketplaceAction, scope?: MarketplaceScope, name?: string) => {
  const projectKey = scope === 'project' || (scope === 'user' && (action === 'copy' || action === 'add')) ? managementProjectKey() : undefined;
  send({ type: 'marketplace', action, ...(scope ? { scope } : {}), ...(name ? { name } : {}), ...(projectKey ? { projectKey } : {}) });
};
function managementRow(kind: 'marketplace' | 'mcp', scope: MarketplaceScope | McpScope, name: string) {
  const node = el('li', kind === 'mcp' ? 'marketplace-row mcp-row' : 'marketplace-row');
  node.id = `${kind}-${scope}-${name}`;
  const info = el('div', 'marketplace-info');
  const title = el('div', 'marketplace-title');
  title.append(el('span', 'marketplace-name', name));
  return { node, info, title };
}
function appendManagementAction(actions: HTMLElement, text: string, icon: keyof typeof codicons, label: string, action: () => void, blocked?: string) {
  const control = iconButton(text, icon, action);
  control.setAttribute('aria-label', label);
  control.disabled = state.busy || !state.trusted || !!blocked;
  if (blocked) control.title = `${text}: ${blocked}`;
  attachTooltip(control, control.title);
  actions.append(control);
}
function marketplaceRow(scope: MarketplaceScope, row: MarketplaceRow, projectAvailable: boolean) {
  const { node, info, title } = managementRow('marketplace', scope, row.name);
  if (row.ref) title.append(badge(`ref: ${row.ref}`));
  if (row.manifest) {
    const tag = badge('From ~/.apm/apm.yml');
    attachTooltip(tag, 'Registered by apm install -g from your user manifest.');
    title.append(tag);
  }
  if (row.shadowed) {
    const tag = badge('Overridden in this project');
    attachTooltip(tag, 'The project apm.yml declares a marketplace with this name, so project commands use that one.');
    title.append(tag);
  }
  const auth = row.auth;
  if (auth && auth.status !== 'none') {
    const [text, tip] = auth.status === 'account' ? [`Saved account: ${auth.account}`, `Saved VS Code account for ${auth.repository}; this is not proof of access.`]
      : auth.status === 'host' ? ['APM authentication', `APM can use Git/SSH authentication for ${auth.host}. Remote contents browsing requires a supported provider and explicit host approval.`]
        : ['Saved token', `A repository token is saved in VS Code SecretStorage for ${auth.repository}; this is not proof of access.`];
    const tag = badge(text);
    attachTooltip(tag, tip);
    title.append(tag);
  }
  info.append(title, el('span', 'marketplace-source', row.source));
  if (auth && auth.status !== 'host') {
    const provider = { github: 'GitHub', gitlab: 'GitLab', azure: 'Azure DevOps' }[auth.provider];
    info.append(el('span', 'marketplace-source', `${provider} repository: ${auth.repository}`));
    if (auth.provider !== 'github') info.append(el('span', 'marketplace-source', 'Package installs use APM CLI authentication; saved tokens also support remote contents browsing.'));
    if (auth.checked) {
      const checked = el('span', 'marketplace-source', `Last access check: ${auth.checked.via} (${auth.checked.at})`);
      attachTooltip(checked, 'A past repository API check; it does not verify the catalog, ref, or current access.');
      info.append(checked);
    }
  }
  const actions = el('div', 'marketplace-actions');
  const add = (text: string, icon: keyof typeof codicons, act: MarketplaceAction, label: string, blocked?: string) =>
    appendManagementAction(actions, text, icon, label, () => marketplaceSend(act, scope, row.name), blocked);
  if (!/^https?:\/\/.*\.json(?:[?#]|$)/i.test(row.source)) add('Change ref', 'branch', 'ref', `Change the ref of ${row.name}`);
  if (scope === 'user') add('Copy to project', 'copy', 'copy', `Copy ${row.name} to project`, !projectAvailable ? 'Open a workspace folder with an apm.yml to copy marketplaces into it.' : row.copyBlocked);
  else add('Copy to user', 'copy', 'copy', `Copy ${row.name} to user marketplaces`);
  if (scope === 'project') add('Show in apm.yml', 'fileCode', 'reveal', `Show ${row.name} in apm.yml`);
  if (auth) {
    const text = auth.status === 'host' ? 'Approve host' : auth.status === 'none' ? 'Add authentication' : 'Authentication';
    add(text, auth.status === 'host' ? 'shield' : 'key', 'auth', `${text} for ${row.name}`);
    if (auth.status !== 'host') add('Check access', 'shieldCheck', 'checkAccess', `Check repository access for ${row.name}`);
  }
  add('Remove', 'trash', 'remove', `Remove ${row.name}`);
  node.append(info, actions);
  return node;
}
function galleryHeader(title: string, subtitle: string, controls: HTMLElement[] = []) {
  const head = el('header', 'gallery-header');
  const titles = el('div', 'gallery-titles');
  titles.append(el('h1', '', title), el('p', 'muted', subtitle));
  head.append(titles, ...controls);
  return head;
}
function galleryRefresh(label: string, tooltip = false) {
  const refresh = iconButton(label, 'refresh', () => send({ type: 'refresh' }));
  refresh.id = 'gallery-refresh'; refresh.disabled = state.busy;
  if (tooltip) attachTooltip(refresh, refresh.title);
  return refresh;
}
function managementControl(id: string, label: string, icon: keyof typeof codicons, action: () => void, tip = label) {
  const node = iconButton(label, icon, action);
  node.id = id; node.disabled = state.busy || !state.trusted;
  attachTooltip(node, tip);
  return node;
}
function managementAdd(id: string, label: string, action: () => void) {
  const node = managementControl(id, label, 'add', action);
  node.classList.add('marketplace-add');
  return node;
}
function appendGalleryProgress(content: HTMLElement, label: string, management = false) {
  if (!state.busy) return;
  const progress = el('div', management ? 'gallery-progress marketplace-progress' : 'gallery-progress');
  setRoleLabel(progress, 'progressbar', label);
  content.append(progress);
}
function appendManagementHeader(content: HTMLElement, title: string, subtitle: string, controls: HTMLElement[], label: 'marketplaces' | 'MCP servers') {
  content.append(galleryHeader(title, subtitle, [...controls, galleryRefresh(`Refresh ${label}`, true)]));
  appendGalleryProgress(content, `Refreshing ${label}`, true);
  const selector = workspaceSelector();
  if (selector) { selector.classList.add('management-workspace'); content.append(selector); }
}
function labelledList(className: string, heading: HTMLElement) {
  const list = el('ul', className);
  list.setAttribute('role', 'list');
  list.setAttribute('aria-labelledby', heading.id);
  return list;
}
function appendListOrEmpty(section: HTMLElement, heading: HTMLElement, rows: HTMLElement[], empty: HTMLElement[]) {
  if (!rows.length) {
    section.append(...empty);
    return;
  }
  const list = labelledList('marketplace-list', heading);
  list.append(...rows);
  section.append(list);
}
function managementGroup(id: string, title: string, count: number, description: string) {
  const section = el('section', 'gallery-group marketplace-group');
  const heading = countHeading('h2', title, count, 'gallery-nav-count', 'gallery-group-heading');
  heading.id = id;
  section.append(heading, el('p', 'muted marketplace-group-description', description));
  return { section, heading };
}
function manifestError(error: string) {
  return el('p', 'empty error', `Could not read apm.yml: ${error}`);
}
function projectManagementEmpty(project: { label: string; manifest: boolean; error?: string } | undefined, kind: 'marketplaces' | 'MCP servers') {
  if (!project) return [el('p', 'empty', `Open a local workspace folder to declare project ${kind}.`)];
  if (project.error) return [manifestError(project.error)];
  if (!project.manifest) {
    const key = managementProjectKey();
    return [el('p', 'empty', `${project.label} has no apm.yml yet.`),
      button('Initialize APM project', () => send({ type: 'workflow', workflow: 'initialize', ...(key ? { scopeKey: key } : {}) }))];
  }
  return [el('p', 'empty', `This project declares no ${kind}.`)];
}
function marketplaceGroup(content: HTMLElement, id: string, title: string, description: string, rows: HTMLElement[], empty: HTMLElement[], addScope?: MarketplaceScope) {
  const { section, heading } = managementGroup(`marketplace-group-${id}`, title, rows.length, description);
  if (addScope) heading.append(managementAdd(`marketplace-add-${addScope}`, `Add ${addScope} marketplace`, () => marketplaceSend('add', addScope)));
  appendListOrEmpty(section, heading, rows, empty);
  content.append(section);
}
function renderMarketplaces(content: HTMLElement) {
  const [, title, subtitle] = galleryHeadings.marketplaces;
  const add = managementControl('marketplace-add', 'Add marketplace', 'add', () => marketplaceSend('add'));
  const accounts = managementControl('marketplace-accounts', 'Repository accounts', 'account', () => marketplaceSend('accounts'),
    'Repository accounts: connect GitHub accounts, add repository tokens, manage approved hosts, or remove saved authentication.');
  appendManagementHeader(content, title, subtitle, [add, accounts], 'marketplaces');
  const config = state.marketplaceConfig;
  if (!config) { content.append(el('p', 'empty', state.busy ? 'Loading marketplaces…' : 'Could not load marketplaces. Refresh or review APM Output.')); return; }
  const project = config.project;
  if (!project) {
    marketplaceGroup(content, 'project', 'Project marketplaces', 'Declared in the root apm.yml of a workspace folder and shared with everyone who uses the project.', [],
      projectManagementEmpty(project, 'marketplaces'));
  } else {
    const description = `Declared in ${project.label}/apm.yml, shared with everyone who uses the project, and used instead of a user marketplace with the same name.`;
    const empty = projectManagementEmpty(project, 'marketplaces');
    marketplaceGroup(content, 'project', 'Project marketplaces', description,
      project.error ? [] : project.entries.map(row => marketplaceRow('project', row, true)), empty, project.manifest && !project.error ? 'project' : undefined);
  }
  const projectAvailable = !!project?.manifest && !project.error;
  marketplaceGroup(content, 'user', 'User marketplaces', 'Registered with APM for your user and available to you in every project on this host.',
    config.userError ? [] : config.user.map(row => marketplaceRow('user', row, projectAvailable)),
    [el('p', config.userError ? 'empty error' : 'empty', config.userError ? `Could not read registered marketplaces: ${config.userError}` : 'No user marketplaces registered.')], 'user');
}
const mcpSend = (action: McpAction, scope?: McpScope, name?: string, projectKey?: string, useCurrentProject = true) => {
  const destination = useCurrentProject && scope === 'project' ? managementProjectKey() : projectKey;
  send({ type: 'mcp', action, ...(scope ? { scope } : {}), ...(name ? { name } : {}), ...(destination ? { projectKey: destination } : {}) });
};
const mcpOrigins: Record<McpServerRow['origin'], [string, string]> = {
  registry: ['Registry', 'Resolved from the configured MCP registry.'],
  customRegistry: ['Custom registry', 'Resolved from a registry declared in apm.yml.'],
  selfDefined: ['Self-defined', 'Defined in apm.yml with registry: false.'],
  dependency: ['From a dependency', 'Declared by an installed package, not by this apm.yml.'],
  stale: ['No longer declared', 'Still recorded by the last install. Choose Install declared servers to remove it from agent configurations.']
};
function mcpCheckResults(title: HTMLElement, info: HTMLElement, row: McpServerRow) {
  for (const [label, result] of [['Check', row.check], ['Test', row.test]] as const) {
    if (!result) continue;
    const node = badge(`${label}: ${result.status}`);
    if (result.details.length) {
      attachTooltip(node, result.details.join(' '));
      info.append(el('span', 'marketplace-source', result.details.join(' ')));
    }
    title.append(node);
  }
}
function mcpRow(scope: McpScope, row: McpServerRow) {
  const { node, info, title } = managementRow('mcp', scope, row.name);
  const tag = (text: string, tip?: string) => {
    const node = badge(text);
    if (tip) attachTooltip(node, tip);
    title.append(node);
  };
  const [origin, originTip] = mcpOrigins[row.origin];
  tag(origin, originTip);
  if (row.transport) tag(row.transport, 'Transport');
  if (row.dev) tag('Dev', 'Declared in devDependencies; excluded from packed plugins.');
  const declared = row.origin !== 'dependency' && row.origin !== 'stale';
  if (declared && row.configured === false) tag('Not installed', 'Not recorded by the last install. Choose Install declared servers to configure it for your agents.');
  if (declared && row.configured === null) tag('Status unknown', 'The lockfile could not be read, so the last installation state is unknown.');
  if (row.version) title.append(el('span', 'version', row.version));
  info.append(title);
  mcpCheckResults(title, info, row);
  if (row.detail) info.append(el('span', 'marketplace-source', row.detail));
  if (row.targets.length) info.append(el('span', 'marketplace-source', `Configured for: ${row.targets.join(', ')}`));
  if (row.requiredBy?.length) info.append(el('span', 'marketplace-source', `Required by ${row.requiredBy.join(', ')}`));
  if (row.settings?.length) {
    const settings = el('span', 'marketplace-source', `Settings: ${row.settings.join(', ')}`);
    attachTooltip(settings, 'Environment variables and headers declared in apm.yml. Values are not shown.');
    info.append(settings);
  }
  const actions = el('div', 'marketplace-actions');
  const add = (text: string, icon: keyof typeof codicons, act: McpAction, label: string) =>
    appendManagementAction(actions, text, icon, label, () => mcpSend(act, scope, row.name));
  if (row.origin === 'registry' || row.origin === 'customRegistry') add('Registry details', 'info', 'details', `Show registry details for ${row.name}`);
  if (declared) {
    add('Show in apm.yml', 'fileCode', 'reveal', `Show ${row.name} in apm.yml`);
    add('Remove', 'trash', 'remove', `Remove ${row.name}`);
  }
  add('Check server (may use network)', 'search', 'check', `Check ${row.name}`);
  add('Test server (starts the server after confirmation)', 'shieldCheck', 'test', `Test ${row.name}`);
  node.append(info, actions);
  return node;
}
function mcpGroup(content: HTMLElement, scope: McpScope, title: string, description: string, group: McpServerGroup | undefined, empty: HTMLElement[], canAdd: boolean) {
  const rows = group && !group.error ? group.servers.map(row => mcpRow(scope, row)) : [];
  const { section, heading } = managementGroup(`mcp-group-${scope}`, title, rows.length, description);
  const scopeLabel = scope === 'global' ? 'user' : 'project';
  if (canAdd) heading.append(managementAdd(`mcp-add-${scope}`, `Add ${scopeLabel} MCP server`, () => mcpSend('add', scope)));
  if (canAdd && group?.manifest && !group.error) {
    heading.append(managementControl(`mcp-install-${scope}`, `Install declared ${scopeLabel} MCP servers`, 'cloudDownload', () => mcpSend('install', scope),
      `Install declared servers: restore all dependencies${scope === 'global' ? ' in the user scope' : ''} so agent configurations match apm.yml.`));
  }
  const lockfileError = group?.lockfileError && el('p', 'empty error', `Could not determine MCP installation state from apm.lock.yaml: ${group.lockfileError}`);
  appendListOrEmpty(section, heading, rows, lockfileError && !rows.length ? [...(group?.error ? empty : []), lockfileError] : empty);
  if (lockfileError && rows.length) section.append(lockfileError);
  content.append(section);
}
function renderMcpServers(content: HTMLElement) {
  const [, title, subtitle] = galleryHeadings.mcp;
  appendManagementHeader(content, title, subtitle, [
    managementControl('mcp-add', 'Add MCP server', 'add', () => mcpSend('add')),
    managementControl('mcp-browse', 'Search MCP registry', 'search', () => { galleryFocus = 'mcp-browse'; mcpSearchFocus = ''; mcpSearchSend('open'); },
      'Search MCP registry (may use network)'),
    managementControl('mcp-registry', 'MCP registry settings', 'settings', () => mcpSend('registry'), 'MCP registry settings: choose the registry APM queries.')
  ], 'MCP servers');
  const config = state.mcpConfig;
  if (!config) { content.append(el('p', 'empty', state.busy ? 'Loading MCP servers…' : 'Could not load MCP servers. Refresh or review APM Output.')); return; }
  const project = config.project;
  if (!project) {
    mcpGroup(content, 'project', 'Project MCP servers', 'Declared in the root apm.yml of a workspace folder and shared with everyone who uses the project.', undefined,
      projectManagementEmpty(project, 'MCP servers'), false);
  } else {
    const empty = projectManagementEmpty(project, 'MCP servers');
    mcpGroup(content, 'project', 'Project MCP servers', `Declared in ${project.label}/apm.yml and shared with everyone who uses the project.`, project, empty, project.manifest && !project.error);
  }
  const global = config.global;
  mcpGroup(content, 'global', 'User MCP servers', 'Declared in your user manifest (~/.apm/apm.yml) and configured for your agents in every project.', global,
    [global.error ? manifestError(global.error) : el('p', 'empty', 'No user MCP servers.')], !global.error);
}
const mcpSearchSend = (action: McpSearchAction, query?: string, projectKey?: string, useCurrentProject = true) => {
  const destination = useCurrentProject ? managementProjectKey() : projectKey;
  send({ type: 'mcpSearch', action, ...(query !== undefined ? { query } : {}), ...(destination ? { projectKey: destination } : {}) });
};
function mcpSearchShown() { return isGallery() && state.mcpSearch && currentGallerySection() === 'mcp' ? state.mcpSearch : undefined; }
function mcpSearchRow(view: McpSearchView, server: McpServerSummary, blocked: string | undefined) {
  const node = el('li', 'marketplace-row mcp-row');
  const info = el('div', 'marketplace-info'), title = el('div', 'marketplace-title');
  title.append(el('span', 'marketplace-name', server.name));
  if (server.status && server.status !== 'active') title.append(badge(server.status));
  for (const type of server.remotes) { const tag = badge(type); attachTooltip(tag, 'Remote transport'); title.append(tag); }
  for (const type of server.packages) { const tag = badge(type); attachTooltip(tag, 'Package registry'); title.append(tag); }
  const project = view.scope !== 'project' || view.projectKey === managementProjectKey() ? state.mcpConfig?.project : undefined;
  for (const [label, group] of [['Project', project], ['User', state.mcpConfig?.global]] as const) {
    if (group && !group.error && group.servers.some(row => row.name === server.name && row.origin !== 'dependency' && row.origin !== 'stale')) {
      const tag = badge(`Declared: ${label}`);
      attachTooltip(tag, `A server with this name is declared in the ${label.toLowerCase()} manifest. Its source may differ; this does not indicate installation.`);
      title.append(tag);
    }
  }
  if (server.version) title.append(el('span', 'version', server.version));
  info.append(title);
  if (server.title && server.title !== server.name) info.append(el('span', 'marketplace-source', server.title));
  if (server.description) info.append(el('span', 'marketplace-source', server.description));
  const actions = el('div', 'marketplace-actions');
  const id = `mcp-result-${server.name}`;
  appendManagementAction(actions, 'Details', 'info', `Show registry details for ${server.name}`, () => {
    mcpSearchFocus = id; mcpSend('lookup', view.scope, server.name, view.projectKey, false);
  }, blocked);
  const details = actions.lastElementChild;
  if (details) details.id = id;
  node.append(info, actions);
  return node;
}
function renderMcpSearch(content: HTMLElement, view: McpSearchView) {
  if (view.query !== mcpQuerySeen) { mcpQuerySeen = view.query; mcpQueryDraft = view.query ?? ''; }
  const head = header('Search MCP registry', 'Find servers in the registry APM uses, then open their details to add them. Searching uses the network.');
  const back = iconButton('Back to MCP servers', 'back', () => send({ type: 'back' }), 'back-button');
  back.id = 'gallery-back';
  head.prepend(back);
  content.append(head);
  content.setAttribute('aria-busy', String(view.loading));
  const stale = view.scope === 'project' && view.projectKey !== managementProjectKey();
  const searchbar = el('div', 'searchbar mcp-search');
  searchbar.setAttribute('role', 'search');
  const input = el('input'); input.type = 'text'; input.id = 'mcp-search-input'; input.maxLength = 200;
  input.placeholder = 'Search by name, or leave empty to list servers'; input.value = mcpQueryDraft;
  input.setAttribute('aria-label', 'Search the MCP registry by server name');
  const submit = button('Search', () => run(), '');
  submit.id = 'mcp-search-submit';
  const run = () => {
    if (submit.disabled) return;
    mcpSearchFocus = ''; mcpQueryDraft = input.value;
    mcpSearchSend('search', input.value.trim(), view.scope === 'project' ? managementProjectKey() : undefined, false);
  };
  const validate = () => {
    const valid = validMcpSearchQuery(input.value);
    input.setAttribute('aria-invalid', String(!valid));
    submit.disabled = !valid || !state.trusted;
    submit.title = valid ? '' : 'Remove leading flags, control characters, or URL credentials.';
  };
  input.addEventListener('input', () => { mcpQueryDraft = input.value; validate(); });
  input.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); run(); } });
  validate();
  searchbar.append(input, submit);
  const toolbar = el('div', 'toolbar');
  const control = (id: string, text: string, act: () => void, tip: string, blocked: boolean) => {
    const node = button(text, act, 'secondary');
    node.id = id; node.disabled = blocked || !state.trusted;
    attachTooltip(node, tip);
    toolbar.append(node);
  };
  const capturedProjectKey = view.scope === 'project' ? view.projectKey : undefined;
  control('mcp-search-refresh', 'Refresh', () => mcpSearchSend('refresh', undefined, capturedProjectKey, false), 'Run the current search again, bypassing cached results. Uses the network.', view.loading || view.query === undefined);
  control('mcp-search-report', 'Open APM report', () => mcpSearchSend('report', view.query ?? mcpQueryDraft.trim(), capturedProjectKey, false),
    'Run apm mcp search, or apm mcp list for an empty query, and open its report in a read-only editor. Uses the network.', !validMcpSearchQuery(view.query ?? mcpQueryDraft));
  control('mcp-registry-settings', 'Registry settings', () => mcpSend('registry'), 'Choose the registry APM queries.', false);
  content.append(searchbar, toolbar);
  if (view.registry || view.fetchedAt) {
    const fields = el('dl', 'detail-fields mcp-local');
    const field = (term: string, value: string) => fields.append(el('dt', '', term), el('dd', '', value));
    if (view.registry) field('Registry', `${view.registry.url} — ${mcpRegistrySources[view.registry.source]}`);
    if (view.fetchedAt) field('Retrieved', new Date(view.fetchedAt).toLocaleString());
    content.append(fields);
  }
  if (stale) content.append(el('p', 'notice warning', 'The selected project changed after this search. Search again to query the registry APM uses for it.'));
  if (view.registryChanged) content.append(el('p', 'notice warning', 'The MCP registry setting changed after these results loaded. Search again to query the registry APM now uses.'));
  if (view.error) {
    content.append(el('p', 'notice error', `${view.results.length ? 'Could not load more MCP registry results' : 'Could not search the MCP registry'}: ${view.error}`));
    if (!view.results.length && view.query !== undefined) {
      const retry = button('Retry search', () => {
        if (document.activeElement === retry) document.getElementById('mcp-search-input')?.focus();
        mcpSearchSend('refresh', undefined, capturedProjectKey, false);
      }, 'secondary');
      retry.id = 'mcp-search-retry';
      retry.disabled = view.loading || stale || !state.trusted;
      content.append(retry);
    }
  }
  if (view.query === undefined) {
    if (!view.loading) content.append(el('p', 'muted', 'Enter a server name or keyword and choose Search. Leave the field empty to list servers.'));
    return;
  }
  if (view.loading && !view.results.length) { content.append(el('p', 'muted', 'Searching the MCP registry…')); return; }
  const blocked = stale ? 'The selected project changed. Search again.' : undefined;
  const filtered = view.results.filter(mcpMatchesFilters);
  const filtering = !!mcpTransportFilter || !!mcpPackageFilter;
  const { section, heading } = managementGroup('mcp-search-results', view.query ? `Results for "${view.query}"` : 'Registry servers', filtered.length,
    `${filtering ? `${filtered.length} of ${view.results.length}` : view.results.length} loaded. Showing the latest version of each server. Open details to review its packages, remotes, and required settings before adding it.`);
  if (view.results.length || filtering) {
    const filters = el('div', 'mcp-search-filters');
    const filter = (id: string, label: string, all: string, value: string, values: string[], update: (next: string) => void) => {
      const wrapper = el('label', 'field');
      wrapper.append(el('span', '', label));
      const select = el('select'); select.id = id;
      select.append(new Option(all, ''), ...[...new Set([...values, ...(value ? [value] : [])])].sort((a, b) => a.localeCompare(b)).map(option => new Option(option, option)));
      select.value = value;
      select.addEventListener('change', () => { update(select.value); render(); });
      wrapper.append(select); filters.append(wrapper);
    };
    filter('mcp-filter-transport', 'Transport', 'All transports', mcpTransportFilter,
      view.results.flatMap(server => server.transports ?? server.remotes), value => { mcpTransportFilter = value; });
    filter('mcp-filter-package', 'Package type', 'All package types', mcpPackageFilter,
      view.results.flatMap(server => server.packages), value => { mcpPackageFilter = value; });
    section.append(el('p', 'muted', 'Filters apply only to loaded results.'), filters);
  }
  appendListOrEmpty(section, heading, filtered.map(server => mcpSearchRow(view, server, blocked)),
    filtering && view.results.length ? [el('p', 'empty', 'No loaded results match these filters.')]
      : view.error ? [] : [el('p', 'empty', view.query ? `No registry servers match "${view.query}".` : 'The registry returned no servers.')]);
  if (view.limited) section.append(el('p', 'notice', 'The 500-result limit was reached. Refine your search to see other servers.'));
  content.append(section);
  if (view.more || (view.loading && view.results.length)) {
    const more = button(view.loading ? 'Loading more…' : view.error ? 'Retry loading more' : 'Load more',
      () => {
        if (view.loading) return;
        if (document.activeElement === more) pendingMcpMore = {
          key: `mcp-search|${view.scope}|${view.projectKey ?? ''}|${view.query ?? ''}`, count: view.results.length, loading: false
        };
        mcpSearchSend('more', undefined, capturedProjectKey, false);
      }, 'secondary');
    more.id = 'mcp-search-more';
    more.disabled = !!view.registryChanged || stale || !state.trusted;
    more.setAttribute('aria-disabled', String(view.loading || more.disabled));
    if (view.registryChanged) attachTooltip(more, 'The MCP registry changed. Search again.');
    content.append(more);
  }
}
/** The MCP detail page applies only while the MCP servers section is current. */
function mcpDetailShown() { return isGallery() && state.mcpDetail && currentGallerySection() === 'mcp' ? state.mcpDetail : undefined; }
const mcpRegistrySources: Record<McpRegistrySource, string> = {
  explicit: 'declared on this server in apm.yml', environment: 'from MCP_REGISTRY_URL', config: 'from APM config', default: 'APM default registry'
};
function mcpInputs(title: string, inputs: McpServerInput[]) {
  if (!inputs.length) return undefined;
  const node = el('div', 'mcp-inputs');
  node.append(el('span', 'mcp-inputs-title', title));
  const list = el('ul', 'detail-values');
  for (const input of inputs) {
    const item = el('li');
    item.append(el('code', '', input.name));
    if (input.required) item.append(' ', badge('Required'));
    if (input.secret) item.append(' ', badge('Secret'));
    if (input.description) item.append(el('span', 'muted', ` — ${input.description}`));
    list.append(item);
  }
  node.append(list);
  return node;
}
function readme(html: string) {
  const article = el('article', 'readme');
  const fragment = DOMPurify.sanitize(html, { RETURN_DOM_FRAGMENT: true, USE_PROFILES: { html: true }, FORBID_ATTR: ['style'], ALLOW_DATA_ATTR: false });
  if (!fragment) throw new Error('Cannot safely render README content.');
  article.append(fragment);
  return article;
}
function renderMcpDetail(content: HTMLElement, detail: McpDetailView) {
  const server = detail.server;
  const head = header(server?.title ?? detail.name, server?.description);
  const back = iconButton(state.mcpSearch ? 'Back to search results' : 'Back to MCP servers', 'back', () => send({ type: 'back' }), 'back-button');
  back.id = 'gallery-back';
  head.prepend(back);
  content.append(head);
  content.setAttribute('aria-busy', String(detail.loading));
  const summary = [server?.title ? server.name : undefined, server?.version ? `Version ${server.version}` : detail.version ? `Version ${detail.version}` : undefined,
    detail.version ? 'pinned in apm.yml' : 'latest', server?.license].filter(Boolean).join(' • ');
  content.append(el('p', 'muted', summary));
  const project = detail.scope === 'project' ? state.mcpConfig?.project : state.mcpConfig?.global;
  const stale = detail.scope === 'project' && detail.projectKey !== managementProjectKey();
  const registryActions = detail.lookup && !stale;
  const row = stale ? undefined : project?.servers.find(candidate => candidate.name === detail.name &&
    ['registry', 'customRegistry'].includes(candidate.origin));
  const where = detail.scope === 'global' ? 'User (~/.apm/apm.yml)' : `Project${project ? ` (${project.label}/apm.yml)` : ''}`;
  const status = el('dl', 'detail-fields mcp-local');
  const field = (term: string, value: string | HTMLElement) => { const dd = el('dd'); dd.append(value); status.append(el('dt', '', term), dd); };
  field('Declared in', row ? `${where}${row.dev ? ' — devDependencies' : ''}` : stale ? 'The selected project changed.' :
    `${where} — ${detail.lookup ? 'no matching registry declaration' : 'no longer declared'}`);
  if (row) {
    field('Installed', row.configured === null ? 'Unknown: the lockfile could not be read' : row.configured ? row.targets.length ? `Configured for ${row.targets.join(', ')}` : 'Yes' : 'Not recorded by the last install');
    if (row.requiredBy?.length) field('Required by', row.requiredBy.join(', '));
    if (row.settings?.length) field('Settings', `${row.settings.join(', ')} (values are not shown)`);
  }
  if (detail.registry) field('Registry', `${detail.registry.url} — ${mcpRegistrySources[detail.registry.source]}`);
  if (detail.fetchedAt) field('Retrieved', new Date(detail.fetchedAt).toLocaleString());
  content.append(status);
  const toolbar = el('div', 'toolbar');
  const disabled = detail.loading || state.busy || !state.trusted;
  const control = (text: string, act: () => void, className = 'secondary', tip?: string, blocked = !row) => {
    const node = button(text, act, className);
    node.disabled = disabled || blocked;
    if (tip) attachTooltip(node, tip);
    toolbar.append(node);
  };
  control('Add to…', () => mcpSend('add', undefined, detail.name), '', detail.registryChanged
    ? 'The MCP registry changed after these details loaded. Refresh details first.' : 'Declare this registry server in another project or the user manifest.', !server || !!detail.registryChanged);
  control('Show in apm.yml', () => mcpSend('reveal', detail.scope, detail.name));
  control('Remove', () => mcpSend('remove', detail.scope, detail.name));
  control('Open APM report', () => mcpSend('report', detail.scope, detail.name), 'secondary', 'Run apm mcp show and open its report in a read-only editor. Uses the network.', !row && !registryActions);
  control('Refresh details', () => mcpSend('refreshDetails', detail.scope, detail.name), 'secondary', 'Query the registry again. Uses the network.', !row && !registryActions);
  if (server?.repositoryUrl) {
    const link = externalLink('Repository', server.repositoryUrl);
    if (link) toolbar.append(link);
  }
  if (server?.websiteUrl) {
    const link = externalLink('Website', server.websiteUrl);
    if (link) toolbar.append(link);
  }
  content.append(toolbar);
  if (detail.loading) { content.append(el('p', 'muted', 'Loading registry details…')); return; }
  if (detail.registryChanged) {
    content.append(el('p', 'notice warning', 'The MCP registry setting changed after these details loaded. Refresh details to query the registry APM now uses.'));
  }
  if (detail.error) content.append(el('p', 'notice error', `Could not load registry details: ${detail.error}`));
  if (!server) return;
  if (server.status && server.status !== 'active') {
    content.append(el('p', 'notice warning', `The registry marks this server as ${server.status}. Review it before adding or keeping it.`));
  }
  if (server.isLatest === false && detail.version) {
    content.append(el('p', 'notice', `apm.yml pins version ${detail.version}; the registry has a newer version. Remove the pin to follow the latest version.`));
  }
  if (server.remotes.length) {
    const section = el('section', 'details-section');
    section.append(el('h2', '', 'Remote endpoints'));
    const list = el('ul', 'mcp-entries');
    for (const remote of server.remotes) {
      const item = el('li');
      item.append(badge(remote.type), ' ', el('code', '', remote.url ?? 'URL not shown'));
      const headers = mcpInputs('Headers', remote.headers);
      if (headers) item.append(headers);
      list.append(item);
    }
    section.append(list);
    content.append(section);
  }
  if (server.packages.length) {
    const section = el('section', 'details-section');
    section.append(el('h2', '', 'Packages'));
    const list = el('ul', 'mcp-entries');
    for (const entry of server.packages) {
      const item = el('li');
      if (entry.registryType) item.append(badge(entry.registryType), ' ');
      item.append(el('code', '', `${entry.identifier}${entry.version ? `@${entry.version}` : ''}`));
      const facts = [entry.transport && `Transport: ${entry.transport}`, entry.runtimeHint && `Runtime: ${entry.runtimeHint}`].filter(Boolean).join(' • ');
      if (facts) item.append(el('span', 'muted', ` ${facts}`));
      for (const inputs of [mcpInputs('Environment variables', entry.environmentVariables), mcpInputs('Arguments', entry.arguments)]) if (inputs) item.append(inputs);
      list.append(item);
    }
    section.append(list);
    content.append(section);
  }
  if (detail.readmeHtml) {
    content.append(readme(detail.readmeHtml));
  } else content.append(el('p', 'muted', 'This registry provides no README for this server.'));
}
function renderGalleryList(content: HTMLElement, section: PackageSection) {
  content.setAttribute('aria-busy', String(sectionLoading(section === 'dependencies' ? 'installed' : section)));
  const [, title, subtitle] = galleryHeadings[section];
  const headerControls: HTMLElement[] = [];
  if (section === 'installed') {
    const install = iconButton('Install plugin', 'add', () => send({ type: 'install' }));
    install.id = 'gallery-install-plugin';
    attachTooltip(install, 'Install plugin');
    install.disabled = packageListActionsDisabled();
    headerControls.push(install);
  }
  headerControls.push(galleryRefresh('Refresh packages'));
  const head = galleryHeader(title, subtitle, headerControls);
  const controls = el('div', 'gallery-controls');
  controls.append(searchBar(false));
  appendGalleryProgress(controls, 'Refreshing packages');
  content.append(head, controls);
  if (state.scopes.some(scope => scope.kind === 'workspace') && state.projectPresent === false) {
    const toolbar = el('div', 'toolbar'); toolbar.append(workflowButton('Initialize APM project', 'initialize')); content.append(toolbar);
  }
  if (section === 'dependencies') { renderDependencies(content); return; }
  if (section !== 'catalog') appendActionResult(content);
  const items = filterPackages(sectionPackages(section, state), galleryFilters());
  if (section !== 'catalog') { renderScopeGroups(content, section, items); return; }
  renderGalleryGroups(content, section, marketplaceGroups(items).map(([label, items]) => ({ key: section, title: label, items })),
    () => emptyContent(section, sectionPackages(section, state).length));
}
function marketplaceGroups(items: PackageItem[]): [string, PackageItem[]][] {
  const groups = new Map<string, PackageItem[]>();
  for (const item of items) {
    const label = marketplaceLabel(item);
    groups.set(label, [...groups.get(label) ?? [], item]);
  }
  return [...groups].sort(([a], [b]) => !a ? 1 : !b ? -1 : a.localeCompare(b)).map(([label, items]) => [label || 'Other sources', items]);
}
/** Mirrors emptyContent's update uncertainty for one scope's installed rows. */
function updatesEmptyText(installed: PackageItem[], scope: Scope) {
  if (!installed.length) return 'No installed packages to check for updates.';
  if (state.errors.some(error => error.startsWith(`Updates: ${scope.label}:`))) return 'Could not check for updates. See APM Output for details.';
  if (installed.some(item => ['unchecked', 'unknown', 'failed'].includes(item.updateStatus ?? '') || item.updateStale)) return 'No updates found, but some packages could not be checked.';
  if (installed.some(item => item.updateStatus === 'not-comparable')) return 'No updates found, but some package versions could not be compared.';
  return 'All installed packages are up to date.';
}
/** Installed and Updates show the current project and global installations as separate groups, like Marketplaces and MCP servers. */
function renderScopeGroups(content: HTMLElement, section: 'installed' | 'updates', items: PackageItem[]) {
  const total = sectionPackages(section, state).length;
  if (!items.length && sectionLoading(section) && section !== 'updates') {
    const empty = el('div', 'gallery-empty');
    empty.append(...emptyContent(section, total));
    content.append(empty);
    return;
  }
  const selected = state.scopes.find(scope => scopeKey(scope) === state.scopeKey);
  const project = selected?.kind === 'workspace' ? selected : state.scopes.find(scope => scope.kind === 'workspace');
  const global = state.scopes.find(scope => scope.kind === 'global') ?? items.find(item => item.scope?.kind === 'global')?.scope;
  const narrowed = !!withToken(withStatus(search, ''), '@sort:', '');
  const blocked = packageListActionsDisabled();
  const key = `gallery:${section}`, limit = limits[key] ?? 200;
  let remaining = limit;
  for (const scope of [project, global]) {
    if (!scope) continue;
    const kind = scope.kind === 'global' ? 'global' : 'project';
    const scoped = items.filter(item => (item.scope ?? selected)?.kind === scope.kind);
    const node = el('section', 'gallery-group marketplace-group');
    const heading = countHeading('h2', `${kind === 'global' ? 'User' : 'Project'} ${section === 'updates' ? 'updates' : 'packages'}`,
      scoped.length, 'gallery-nav-count', 'gallery-group-heading');
    heading.id = `gallery-scope-group-${kind}`;
    const command = section === 'installed'
      ? iconButton(`Install plugin in ${kind === 'global' ? 'user scope' : scope.label}`, 'add', () => send({ type: 'install', scopeKey: scopeKey(scope) }), 'marketplace-add')
      : iconButton(`Update all ${kind} packages`, 'cloudDownload', () => send({ type: 'updateAll', scopeKey: scopeKey(scope) }), 'marketplace-add');
    command.id = `gallery-${section === 'installed' ? 'install' : 'update'}-${kind}`;
    command.disabled = blocked || (section === 'updates' && !scoped.some(item => item.updateStatus === 'outdated'))
      || (kind === 'project' && state.projectPresent === false);
    attachTooltip(command, command.title);
    heading.append(command);
    node.append(heading, el('p', 'muted marketplace-group-description', kind === 'global'
      ? 'Installed in your user scope (~/.apm) and available to your agents in every project.'
      : `Installed in ${scope.label}/apm.yml and shared with everyone who uses the project.`));
    if (!scoped.length) {
      const installed = state.installed.filter(item => (item.scope ?? selected)?.kind === scope.kind);
      const updateError = section === 'updates' && state.errors.some(error => error.startsWith(`Updates: ${scope.label}:`));
      node.append(el('p', 'empty', sectionLoading(section) ? section === 'updates' ? 'Checking for updates…' : 'Loading installed packages…'
        : narrowed ? 'No packages match your filters.'
          : section === 'updates' ? updatesEmptyText(installed, scope)
            : kind === 'project' && state.projectPresent === false ? `${scope.label} has no apm.yml yet.` : 'No packages installed.'));
      if (updateError && !narrowed) node.append(action('Show APM Output', 'output'));
    }
    for (const [label, group] of marketplaceGroups(scoped)) {
      if (remaining <= 0) break;
      const sub = el('section', 'gallery-subgroup');
      const subheading = countHeading('h3', label, group.length, 'gallery-nav-count', 'gallery-group-heading gallery-subgroup-heading');
      subheading.id = `gallery-group-${kind}-${label.replace(/[^A-Za-z0-9_-]/g, '-')}`;
      const list = labelledList('package-cards', subheading);
      for (const item of group.slice(0, remaining)) {
        const entry = el('li'); entry.append(packageCard(section, item)); list.append(entry);
      }
      remaining -= group.length;
      sub.append(subheading, list);
      node.append(sub);
    }
    content.append(node);
  }
  appendGalleryMore(content, items.length, key, limit);
}
function renderDependencies(content: HTMLElement) {
  const views = el('div', 'toolbar dependency-views');
  setRoleLabel(views, 'group', 'Dependency view');
  for (const [view, label] of [['list', 'List'], ['tree', 'Tree']] as const) {
    const toggle = button(label, () => { dependencyView = view; save(); render(); }, 'secondary');
    toggle.id = `dependency-view-${view}`;
    toggle.setAttribute('aria-pressed', String(dependencyView === view));
    views.append(toggle);
  }
  content.append(views);
  if (dependencyView === 'tree') { renderDependencyTree(content); return; }
  renderGalleryGroups(content, 'dependencies', dependencyGroups().map(group => ({
    key: group, title: sectionNames[group], items: filterPackages(sectionPackages(group, state), galleryFilters())
  })), () => state.installed.length ? [el('p', 'empty', 'No dependencies match your filters.')]
    : [el('p', 'empty', 'No dependencies installed.'), button('Install a package', () => send({ type: 'install' }))]);
}
/** The tree runs in the current project or user scope selected by the tree controls. */
function dependencyScopes(): Scope[] {
  const workspace = state.scopes.find(scope => scope.kind === 'workspace' && scopeKey(scope) === state.scopeKey) ?? state.scopes.find(scope => scope.kind === 'workspace');
  const global = state.scopes.find(scope => scope.kind === 'global');
  return [workspace, global].filter((scope): scope is Scope => !!scope);
}
function renderDependencyTree(content: HTMLElement) {
  const scopes = dependencyScopes();
  const scope = scopes.find(candidate => scopeKey(candidate) === dependencyScope) ?? scopes[0];
  if (!scope) { content.append(el('p', 'empty', 'No package scope matches your filters.')); return; }
  const key = scopeKey(scope), tree = state.dependencyTrees?.[key], loaded = !!tree?.root || !!tree?.error;
  const toolbar = el('div', 'toolbar dependency-tree-toolbar');
  if (scopes.length > 1) {
    const select = el('select', 'scope-select');
    select.id = 'dependency-tree-scope'; select.title = 'Dependency tree scope'; select.setAttribute('aria-label', 'Dependency tree scope');
    select.append(...scopes.map(candidate => new Option(scopeKindLabel(candidate), scopeKey(candidate))));
    select.value = key;
    select.addEventListener('change', () => { dependencyScope = select.value; save(); render(); });
    toolbar.append(select);
  } else toolbar.append(el('span', 'muted', scopeKindLabel(scope)));
  const load = button(loaded ? 'Reload' : 'Load dependency tree', () => send({ type: 'dependencyTree', scopeKey: key }), loaded ? 'secondary' : '');
  load.id = 'dependency-tree-load'; load.disabled = !!tree?.loading;
  toolbar.append(load);
  if (loaded && !tree?.loading) {
    const text = button('Open as text', () => send({ type: 'dependencyTreeText', scopeKey: key }), 'secondary');
    text.id = 'dependency-tree-text'; text.title = 'Open the APM report in a read-only editor';
    toolbar.append(text);
  }
  content.append(toolbar);
  if (tree?.loading) {
    const status = el('p', 'muted', 'Loading dependency tree…'); status.setAttribute('role', 'status'); content.append(status);
  }
  if (tree?.error) content.append(el('p', 'notice warning', tree.error));
  if (tree?.root && tree.stale) content.append(el('p', 'notice warning', 'Installed packages changed after this tree was loaded. Reload it to see current dependencies.'));
  if (!tree?.root) {
    if (!tree) content.append(el('p', 'empty', `Load the tree to see how ${scopeKindLabel(scope).toLowerCase()} packages depend on each other. It runs apm deps tree for this scope.`));
    return;
  }
  const items = state.installed.filter(item => item.scope && scopeKey(item.scope) === key);
  const found = new Map<DependencyTreeNode, PackageItem | undefined>();
  const itemFor = (node: DependencyTreeNode) => {
    if (!node.packageName) return undefined;
    if (!found.has(node)) found.set(node, dependencyTreeItem(node.packageName, items));
    return found.get(node);
  };
  const marketplace = filterTokens(search).marketplace;
  const terms = (withStatus(search, '').match(/(?:[^\s"]+|"[^"]*")+/g) ?? []).filter(term => !term.startsWith('@')).map(term => term.replaceAll('"', '').toLowerCase());
  const filtering = !!marketplace || terms.length > 0;
  const shown = new Map<DependencyTreeNode, boolean>();
  // A package stays visible when it or a descendant package matches; summary rows follow their parent.
  const visible = (node: DependencyTreeNode): boolean => {
    if (!node.packageName) return !filtering;
    if (!shown.has(node)) {
      const item = itemFor(node);
      const text = `${node.label} ${item?.name ?? ''} ${item?.description ?? ''} ${item ? marketplaceLabel(item) : ''}`.toLowerCase();
      shown.set(node, ((!marketplace || (!!item && marketplaceLabel(item) === marketplace)) && terms.every(term => text.includes(term))) ||
        node.children.some(child => !!child.packageName && visible(child)));
    }
    return shown.get(node)!;
  };
  const top = tree.root.children.filter(visible);
  if (!top.length) { content.append(el('p', 'empty', 'No dependencies match your filters.')); return; }
  const list = el('ul', 'dependency-tree');
  list.id = 'dependency-tree'; list.setAttribute('role', 'tree');
  list.setAttribute('aria-label', `Dependency tree: ${tree.root.label}`);
  const add = (parent: HTMLElement, nodes: DependencyTreeNode[], level: number, path: string) => nodes.forEach((node, index) => {
    const id = `dependency-tree-${path}${index}`, treeKey = `${key}|${id}`, item = itemFor(node);
    const children = node.children.filter(child => !child.packageName || visible(child));
    const expanded = children.length > 0 && !collapsedTree.has(treeKey);
    const entry = el('li', 'dependency-node');
    entry.id = id; entry.tabIndex = -1; entry.dataset.key = treeKey;
    entry.setAttribute('role', 'treeitem');
    entry.setAttribute('aria-level', String(level)); entry.setAttribute('aria-setsize', String(nodes.length)); entry.setAttribute('aria-posinset', String(index + 1));
    if (children.length) entry.setAttribute('aria-expanded', String(expanded));
    const row = el('div', `dependency-row${children.length && !expanded ? ' collapsed' : ''}`);
    row.style.paddingLeft = `${(level - 1) * 16 + 4}px`;
    const twistie = el('span', children.length ? 'twistie' : 'twistie-space'); twistie.setAttribute('aria-hidden', 'true');
    twistie.addEventListener('click', event => { event.stopPropagation(); toggleTreeItem(entry); });
    row.append(twistie);
    const name = item?.name ?? node.packageName;
    const version = node.version ?? item?.version;
    if (name) {
      row.append(el('strong', '', name));
      if (version) row.append(el('span', 'version', version));
      if (node.packageName && node.packageName !== name) row.append(el('span', 'dependency-key muted', node.packageName));
    } else row.append(el('span', 'muted', node.label));
    const note = node.note === 'circular' ? 'Circular' : node.note === 'unresolved' ? 'Not placed: run apm install' : undefined;
    if (note) row.append(badge(note));
    entry.setAttribute('aria-label', [name ?? node.label, version, note].filter(Boolean).join(', '));
    if (item) {
      entry.dataset.id = item.id; row.title = item.description ? `${item.description}\n\nOpen package details` : 'Open package details';
    }
    row.addEventListener('click', () => { focusTreeItem(entry); activateTreeItem(entry, key); });
    entry.append(row);
    if (expanded) {
      const group = el('ul'); group.setAttribute('role', 'group');
      add(group, children, level + 1, `${path}${index}-`);
      entry.append(group);
    }
    parent.append(entry);
  });
  add(list, top, 1, '');
  const treeItems = [...list.querySelectorAll<HTMLElement>('[role="treeitem"]')];
  (treeItems.find(entry => entry.id === treeFocus) ?? treeItems[0]).tabIndex = 0;
  list.addEventListener('keydown', event => {
    const current = event.target instanceof Element ? event.target.closest<HTMLElement>('[role="treeitem"]') : null;
    if (!current) return;
    const all = [...list.querySelectorAll<HTMLElement>('[role="treeitem"]')], index = all.indexOf(current);
    const expanded = current.getAttribute('aria-expanded');
    let target: HTMLElement | null | undefined;
    switch (event.key) {
      case 'ArrowDown': target = all[index + 1]; break;
      case 'ArrowUp': target = all[index - 1]; break;
      case 'Home': target = all[0]; break;
      case 'End': target = all.at(-1); break;
      case 'ArrowRight':
        if (expanded === 'false') toggleTreeItem(current);
        else if (expanded === 'true') target = current.querySelector<HTMLElement>('[role="treeitem"]');
        break;
      case 'ArrowLeft':
        if (expanded === 'true') toggleTreeItem(current);
        else target = current.parentElement?.closest<HTMLElement>('[role="treeitem"]');
        break;
      case 'Enter': case ' ': activateTreeItem(current, key); break;
      default: return;
    }
    event.preventDefault();
    if (target) focusTreeItem(target);
  });
  content.append(list);
}
function focusTreeItem(entry: HTMLElement) {
  for (const other of entry.closest('[role="tree"]')?.querySelectorAll<HTMLElement>('[role="treeitem"]') ?? []) other.tabIndex = -1;
  entry.tabIndex = 0; treeFocus = entry.id; entry.focus();
}
function toggleTreeItem(entry: HTMLElement) {
  const key = entry.dataset.key;
  if (!key || !entry.hasAttribute('aria-expanded')) return;
  if (!collapsedTree.delete(key)) collapsedTree.add(key);
  treeFocus = entry.id; entry.focus(); render();
}
function activateTreeItem(entry: HTMLElement, key: string) {
  if (entry.dataset.id) { galleryFocus = treeFocus = entry.id; send({ type: 'details', id: entry.dataset.id, scopeKey: key }); }
  else toggleTreeItem(entry);
}
function galleryFilterGroup(title: string, key: 'sort' | 'marketplace', options: { label: string; value: string; disabled?: boolean }[], current: string) {
  const group = el('fieldset', 'gallery-filter-group');
  group.id = `gallery-${key}`;
  group.append(el('legend', '', title));
  for (const option of options) {
    const label = el('label', 'gallery-filter-option');
    const input = el('input');
    input.type = 'radio'; input.name = `gallery-${key}`; input.id = `gallery-${key}-${encodeURIComponent(option.value)}`;
    input.value = option.value; input.checked = option.value === current; input.disabled = !!option.disabled;
    input.addEventListener('change', () => {
      if (input.checked) applySearch(withToken(search, `@${key}:`, key === 'sort' && input.value === 'name' ? '' : input.value));
    });
    label.append(input, el('span', '', option.label));
    group.append(label);
  }
  return group;
}
function workspaceSelector() {
  const folders = state.scopes.filter(scope => scope.kind === 'workspace');
  if (folders.length < 2) return undefined;
  const label = el('label', 'gallery-workspace');
  label.append(el('span', '', 'Project folder'));
  const select = el('select'); select.id = 'gallery-workspace';
  select.append(...folders.map(folder => new Option(
    folders.some(other => other !== folder && other.label === folder.label) ? `${folder.label} (${folder.path})` : folder.label, scopeKey(folder))));
  select.value = scopeKey(folders.find(folder => scopeKey(folder) === state.scopeKey) ?? folders[0]);
  select.disabled = state.busy;
  select.title = 'Changing the project folder refreshes packages and marketplaces and may use the network.';
  select.addEventListener('change', () => send({ type: 'scope', key: select.value }));
  label.append(select);
  return label;
}
function galleryFilterPanel(section: GallerySection) {
  const panel = el('aside', 'gallery-filters');
  panel.setAttribute('aria-label', 'Package filters');
  panel.append(el('h2', '', 'Filters'));
  const tokens = filterTokens(search);
  const order = galleryFilterGroup('Order by', 'sort', [
    { label: 'Name (A-Z)', value: 'name' }, { label: 'Name (Z-A)', value: 'name-desc' }, { label: 'Marketplace', value: 'marketplace' }
  ], tokens.sort);
  order.disabled = section === 'dependencies' && dependencyView === 'tree';
  if (order.disabled) order.title = 'Dependency trees keep APM dependency order. Switch to List to sort packages.';
  panel.append(order);
  const workspace = workspaceSelector();
  if (workspace) panel.append(workspace);
  const names = [...new Set(state.marketplaces.map(marketplace => marketplace.name))].sort((a, b) => a.localeCompare(b));
  if (tokens.marketplace && !names.includes(tokens.marketplace)) names.push(tokens.marketplace);
  panel.append(galleryFilterGroup('Marketplace', 'marketplace', [
    { label: 'All marketplaces', value: '' }, ...names.map(name => ({ label: name, value: name }))
  ], tokens.marketplace));
  return panel;
}
function renderGalleryGroups(content: HTMLElement, section: GallerySection, groups: { key: BrowserSection; title: string; items: PackageItem[] }[], emptyNodes: () => HTMLElement[]) {
  const total = groups.reduce((sum, group) => sum + group.items.length, 0);
  if (!total) {
    const empty = el('div', 'gallery-empty');
    empty.append(...emptyNodes());
    content.append(empty);
    return;
  }
  const key = `gallery:${section}`, limit = limits[key] ?? 200;
  let remaining = limit;
  groups.forEach((group, index) => {
    if (!group.items.length || remaining <= 0) return;
    const node = el('section', 'gallery-group');
    const heading = countHeading('h2', group.title, group.items.length, 'gallery-nav-count', 'gallery-group-heading');
    heading.id = `gallery-group-${index}`;
    const list = labelledList('package-cards', heading);
    for (const item of group.items.slice(0, remaining)) {
      const entry = el('li'); entry.append(packageCard(group.key, item)); list.append(entry);
    }
    remaining -= group.items.length;
    node.append(heading, list);
    content.append(node);
  });
  appendGalleryMore(content, total, key, limit);
}
function appendGalleryMore(content: HTMLElement, total: number, key: string, limit: number) {
  if (total > limit) content.append(button(`Show more (${total - limit} remaining)`, () => { limits[key] = limit + 200; save(); render(); }, 'secondary gallery-more'));
}
function packageCard(section: BrowserSection, item: PackageItem) {
  const card = button('', () => { galleryFocus = card.id; openPackage(item); }, 'package-card');
  card.id = `card-${section}-${item.scope ? `${scopeKey(item.scope)}-` : ''}${item.id}`;
  card.append(packageTitle(item));
  if (!marketplaceLabel(item)) card.append(el('span', 'marketplace', origin(item)));
  card.append(item.description ? el('span', 'description', item.description) : el('span', 'description muted', 'No description'));
  if (item.direct === false && item.requiredBy?.length) card.append(el('span', 'required-by', requiredByText(item)));
  const tags = packageTags(section, item);
  if (tags) card.append(tags);
  return card;
}
function renderDetails(container: HTMLElement) {
  const item = state.item;
  if (!item) { container.append(el('p', '', 'Package details are loading...')); return; }
  const head = header(item.name, item.description);
  if (state.gallery) {
    const back = iconButton('Back to packages', 'back', () => send({ type: 'back' }), 'back-button');
    back.id = 'gallery-back'; back.disabled = state.actionResult?.status === 'running';
    head.prepend(back);
  }
  container.append(head, el('p', 'muted', `${origin(item)} • ${item.version}`));
  const installations = state.installed.filter(installation => samePackage(installation, item) && installation.scope);
  if (installations.length) {
    const scopes = el('div', 'toolbar installation-tags');
    setRoleLabel(scopes, 'group', 'Package installations');
    for (const installation of installations) {
      const scope = installation.scope!;
      const key = scopeKey(scope);
      const tag = installationTag('details', installation,
        () => send({ type: 'details', id: installation.id, scopeKey: key }));
      if (tag) {
        tag.id = `installation-${key}`;
        tag.title = `${scopeKindLabel(scope)}: ${installation.version}`;
        tag.setAttribute('aria-pressed', String(key === state.scopeKey));
        scopes.append(tag);
      }
    }
    container.append(scopes);
  }
  container.append(dependencyRelation(item));
  const toolbar = el('div', 'toolbar');
  const global = state.scopeKey.startsWith('global:');
  if (item.installed) {
    if (item.updateStatus === 'outdated') toolbar.append(packageAction('Update', 'update'), packageAction('Preview update', 'previewUpdate', 'secondary'));
    toolbar.append(packageAction('Uninstall', 'uninstall', 'secondary'), packageAction('Change version…', 'installWithOptions', 'secondary'));
    if (!global) toolbar.append(packageAction('Audit', 'audit', 'secondary'));
    if (item.scope) {
      const explain = button('Explain dependency', () =>
        send({ type: 'dependencyWhy', id: item.id, scopeKey: scopeKey(item.scope!) }), 'secondary');
      attachTooltip(explain, 'Show why this package is required in its installation scope.');
      toolbar.append(explain);
    }
    const scope = state.scopes.find(scope => `${scope.kind}:${scope.path}` === state.scopeKey);
    const dependencies = button(scope?.kind === 'global' ? 'View user dependencies' : 'View project dependencies', () => {
      // The package browser window shows dependencies on its own page instead of the sidebar.
      if (state.gallery) { dependencyScope = state.scopeKey; selectGallerySection('dependencies'); }
      else send({ type: 'dependencies' });
    }, 'secondary');
    dependencies.title = 'Shows all installed dependencies in this scope.';
    attachTooltip(dependencies, dependencies.title);
    toolbar.append(dependencies);
    toolbar.append(packageAction('Install in…', 'install', 'secondary'));
  } else toolbar.append(packageAction('Install', 'install'), packageAction('Install version…', 'installWithOptions', 'secondary'));
  toolbar.append(packageAction('Preview install', 'previewInstall', 'secondary'), packageAction('Preview version…', 'previewWithOptions', 'secondary'),
    packageAction('Install as dev…', 'installDev', 'secondary'));
  if (state.actionResult?.preview && state.actionResult.status === 'success') toolbar.append(packageAction('Review and apply preview options', 'applyPreview'));
  container.append(toolbar);
  appendActionResult(container);
  const updateKind = item.updateStatus === 'outdated'
    ? versionUpdateKind(item.version, item.latestVersion) : undefined;
  const updateLabel = updateKind && updateKind !== 'available'
    ? `${updateKind[0].toUpperCase()}${updateKind.slice(1)} update available` : 'Update available';
  const updateMessage = item.updateStatus === 'outdated'
    ? `${updateLabel}${item.latestVersion ? `: ${item.version} → ${item.latestVersion}` : ''}.${updateKind === 'major' ? ' This may include incompatible changes; review release notes before updating.'
      : updateKind === 'available' ? ' Review release notes to understand the changes.'
        : ' SemVer describes the version bump, not the exact release contents; review release notes for details.'}${item.updateStale ? ' This is the last known result; refresh to verify.' : ''}`
    : item.updateStatus === 'current' ? 'This package is up to date.'
      : item.updateStatus === 'failed' || item.updateStatus === 'unknown'
        ? `Could not check for updates${item.updateStale ? '; showing the last known result' : ''}.`
        : item.updateStatus === 'not-comparable' ? 'Could not compare this package version with the latest version.'
          : item.updateStatus === 'unchecked' ? 'Update status has not been checked yet.' : undefined;
  if (updateMessage) container.append(el('p', `notice${item.updateStale || updateKind === 'major' ? ' warning' : ''}`, updateMessage));
  container.append(renderDetailSections(item, state.details, state.busy, id => send({ type: 'navigate', id })));
  if (state.readmeHtml) {
    container.append(readme(state.readmeHtml));
  } else container.append(el('p', 'muted', state.busy ? 'Loading README...' : 'README is not available from this source.'));
}
function dependencyRelation(item: PackageItem) {
  const node = el('p', 'muted dependency-relation');
  if (item.direct !== false) { node.textContent = item.installed ? 'Direct dependency' : 'Not installed in this scope'; return node; }
  node.append('Transitive dependency');
  if (item.requiredBy?.length) {
    node.append(' required by ');
    item.requiredBy.forEach((parent, index) => {
      if (index) node.append(', ');
      const parentScope = item.scope;
      if (parent.id && parentScope) {
        const link = button(parent.name, () => send({ type: 'details', id: parent.id!, scopeKey: scopeKey(parentScope) }), 'link-button');
        link.title = `Open ${parent.name} details`;
        node.append(link);
      } else node.append(el('strong', '', parent.name));
    });
  }
  node.append(' — update its parent to change the pin.');
  return node;
}
root.addEventListener('click', event => {
  const link = event.target instanceof Element ? event.target.closest('a') : null;
  if (link) { event.preventDefault(); if (link.href) send({ type: 'external', url: link.href }); }
});
let filtersReported = false;
const isGalleryState = (value?: State) => value?.mode === 'gallery' || !!value?.gallery;
const sharesSearch = (value?: State) => value?.mode === 'browser' || isGalleryState(value);
function acceptedStateSearch(value: State, search: string) {
  const normalized = normalizeScopeTokens(search);
  return isGalleryState(value) ? withoutScopeFilter(normalized) : normalized;
}
window.addEventListener('message', (event: MessageEvent<{ type: string; state?: State; search?: string; section?: string }>) => {
  const shown = event.data?.section;
  if (event.data?.type === 'showSection' && (shown === 'marketplaces' || shown === 'mcp')) {
    gallerySection = shown; galleryScroll = 0; galleryFocus = `gallery-nav-${shown}`; save();
    if (state?.mcpSearch && shown !== 'mcp') send({ type: 'mcpSearch', action: 'close' });
    else if (state?.mode === 'details' || (state?.mcpDetail && shown !== 'mcp')) send({ type: 'back' });
    else if (state) render();
    return;
  }
  if (event.data?.type === 'setSearch' && typeof event.data.search === 'string' && sharesSearch(state)) { applySearch(event.data.search); return; }
  if (event.data?.type !== 'state' || !event.data.state) return;
  if (sharesSearch(event.data.state) && event.data.state.browserSearch !== undefined) {
    if (search !== event.data.state.browserSearch) limits = {};
    search = acceptedStateSearch(event.data.state, event.data.state.browserSearch);
  }
  if (event.data.state.mode === 'browser' && !filtersReported) {
    filtersReported = true; send({ type: 'filters', search });
  }
  state = event.data.state;
  render();
});
send({ type: 'ready' });
