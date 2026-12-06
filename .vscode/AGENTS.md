# VS Code Workspace Instructions

Follow the [root guidance](../AGENTS.md) for repository-wide commands and managed-file rules.

- **Run APM Extension** builds before launching the Extension Development Host. Use it for manual and visual testing.
- Keep `npm.packageManager` pinned to `npm` so the APM lockfile does not trigger package-manager auto-detection warnings.
- Keep `debug.javascript.enableNetworkView` disabled to avoid the Node inspector crash when the Extension Host reloads. Set it at workspace level in a multi-root workspace.
- Do not use the isolated Extension Host test profile to inspect normal Extensions UI or installed extensions; it intentionally disables extension loading and uses a temporary profile.
- On macOS, do not redirect `HOME` for ad hoc GUI sessions and do not reset or modify the user's keychain.
