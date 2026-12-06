# Extension Source Instructions

Follow the [root guidance](../AGENTS.md) for repository-wide commands and managed-file rules.

- Load `apm-extension-features` before changing APM product behavior and `vscode-extension` for platform behavior.
- `extension.ts` owns registrations and lifecycle. `workspaceScope.ts` owns workspace/project selection; `protocol.ts` is the host-webview state/message contract.
- `navigation.ts` owns verified file links and audit Problems. `manifestAssistance.ts` and `taskProvider.ts` own local editor assistance and read-only task discovery.
- When adding or changing commands, views, settings, menus, or context keys, update `package.json` registrations, runtime wiring, tests, and scoped documentation together.
- Use the more specific `AGENTS.md` under `apm/`, `auth/`, `config/`, `views/`, or `webview/` for that subtree.
