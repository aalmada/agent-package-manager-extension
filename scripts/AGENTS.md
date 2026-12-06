# Script Instructions

Follow the [root guidance](../AGENTS.md) for repository-wide commands and managed-file rules.

- `build.mjs` builds the extension, browser webview, Extension Host tests, CSS, and production dependency licenses. Preserve failure for a missing required license.
- `sync-contract.py` downloads the pinned upstream release and statically parses Click declarations. Never import or execute downloaded Python; fail on unresolved choice expressions.
- `test-extension.mjs` launches VS Code with isolated home, user data, and extension directories. Preserve that isolation.
- `docs-screenshots.ts` renders the built webview with fictional fixtures into `docs/images/`. Keep fixtures free of real packages, private sources, and credentials; pass fixture state as Playwright arguments, not executable code.
- Watch mode does not recopy CSS after startup. Rebuild for CSS changes.
