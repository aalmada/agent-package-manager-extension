# Marketplaces and MCP

## Marketplaces

- Manage user-registered and project `apm.yml` `marketplaces:` entries together on the package browser's **Marketplaces** page. Do not add a VS Code marketplace setting.
- `apm.marketplaces` opens that page. In multi-root workspaces, show a folder selector and reject stale project actions after selection changes.
- Select registered validation/audit sources from the CLI's `APM_HOME`, not a same-named project override. These reports work without a workspace.
- Check/outdated reports retain the selected project and require its authored `marketplace:` block or legacy `marketplace.yml`, not only the consumer `marketplaces:` list.
- Keep catalog-error recovery tied to its original marketplace and project. Reselect that project before review, or report that it closed.
- Check repository access only after explicit request. Do not change bindings or refresh catalogs. Present the result as a past repository API check, not proof of catalog, ref, or current access.

## MCP registry

- Query the registry only after explicit request. Opening registry search loads its first page.
- Render summary-only search results and details in place. Preserve results when returning from details; keep cursors host-side and place Add only on the details page.
- Use anonymous `/v0.1` requests through APM registry precedence and proxy-only mode. Wait for pending settings synchronization.
- Cache results for five minutes; Refresh bypasses the cache. If the resolved registry changes, mark loaded results stale and block Load more and Add until reload.
- Filters apply only to loaded results. Retain them across pagination and details; reset them for a new query or scope.
- Preserve `apm mcp search`, `list`, and `show` output, including nonzero exits, in read-only reports.

## MCP servers

- `apm.mcpServers` opens the same page. Local management reads manifests and lockfiles only.
- Add registry, stdio, and remote servers through canonical `apm install --mcp`. Allow optional registry version pins.
- Never collect, display, or route environment or header values.
- APM rejects MCP `uninstall`; remove the declaration by editing `dependencies.mcp` in place, then run `apm install`.
- Ask for a destination independently of scope filters and retain mutation confirmation.
- In the details view, disable project actions if the project is stale or the declaration no longer exists.
