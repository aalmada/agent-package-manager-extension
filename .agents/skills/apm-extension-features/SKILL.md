---
name: apm-extension-features
description: "Implement or change Agent Package Manager behavior in this VS Code extension. USE FOR: package browser, dependencies, marketplaces, MCP registry and servers, trust, policy, authentication, lifecycle, outdated reports, restore, SBOM, and project/global scope behavior. DO NOT USE FOR: generic VS Code extension APIs or webview security; use vscode-extension."
---

# APM Extension Features

APM owns package resolution and mutations. This extension owns VS Code integration, focused actions, state, and presentation.

## Workflow

1. Read the nearest `AGENTS.md`; keep implementation details in that scope.
2. Use `vscode-extension` for generic VS Code APIs, UX, webviews, Workspace Trust, and process boundaries.
3. Load the smallest reference below for product behavior that spans host, webview, tests, and documentation.
4. Preserve the selected project/global scope across asynchronous work and reject stale project actions after selection changes.
5. Keep discovery read-only. Run network, report, lifecycle, trust, install, uninstall, restore, or script work only after the required explicit action and confirmation.

## References

| Reference | Load when |
| --- | --- |
| [package-browser-and-navigation.md](references/package-browser-and-navigation.md) | Changing package browsing, dependency trees, details, filtering, or editor navigation. |
| [reports-and-workflows.md](references/reports-and-workflows.md) | Changing reports, lifecycle operations, restore, SBOM, policy, trust, or More APM Actions. |
| [marketplaces-and-mcp.md](references/marketplaces-and-mcp.md) | Changing marketplace sources, MCP registry results, or project/global MCP servers. |
| [trust-auth-and-caching.md](references/trust-auth-and-caching.md) | Changing authentication, credential routing, cache freshness, mutations, or asynchronous result handling. |

## Cross-file invariant

When behavior changes, inspect `package.json`, host registration and validation, the typed webview protocol, tests, and user documentation. Do not make a webview-only or host-only product change.
