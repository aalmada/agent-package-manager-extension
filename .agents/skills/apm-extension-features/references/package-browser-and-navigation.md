# Package Browser and Navigation

## Layout and state

- Keep sidebar search and filters fixed above custom package sections.
- Preserve right-aligned filtered counts, accessible resize handles, and saved section sizes and collapse state.
- Reuse one standalone package-detail tab across packages and scopes. Keep the package browser and unrelated tabs separate.
- `apm.openPackageBrowser` opens one read-only `apm.packageBrowser` custom editor through `_workbench.openWith` in the modal group, with an editor-tab fallback.
- Keep details and the `webview/context` filter menus available in both `apm.packageBrowser` and `apm.browser`.
- Package browser groups are separate Project and Global sections for Installed, Updates, Marketplaces, and MCP servers.
- Reuse shared badge and scope/status components. Keep tag colors and borders centralized and retain keyboard focus and forced-colors outlines.

## Gallery behavior

- Gallery cards wrap full descriptions and show no package icons; sidebar cards keep one-line descriptions.
- Render package details in place and restore list focus and scroll on Back.
- Keep gallery radio groups in this order: Order by, Scope, Marketplace.
- Share filter tokens between gallery and sidebar controls. Keep search, filters, and counts synchronized; disable ordering for dependency trees.
- Group actions carry an explicit `scopeKey`; header add/install actions still ask for a destination.
- MCP details return to preserved search results. Leaving the section sends an MCP search `close` only while search is open; otherwise it sends `back`.

## Dependencies and navigation

- Keep dependency browsing, dependency tree reports, and `apm deps why` inside the Agent Package Manager view.
- Run `apm deps tree` only from an explicit Load or Reload action. Load the selected scope in place, mark it stale after installed changes, and reuse stored output for **Open as text**.
- Derive required-by parents from lockfile data, never by running APM. File-owner actions use `apm find`.
- Save the dependency page's List/Tree selection and tree scope. Render the tree as an ARIA tree with roving tabindex and path-based item IDs so focus survives rerendering.
- Validate file links on the host and reject nested or external resources instead of targeting another workspace root.
