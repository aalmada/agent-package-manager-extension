# Webview Instructions

Follow the [root guidance](../../AGENTS.md) and [source guidance](../AGENTS.md).

- Load `apm-extension-features` for package browser and gallery behavior.
- This folder runs in the browser webview. Communicate only through the typed `State` and `Message` protocol; update host validation and handling with protocol changes.
- Render untrusted package data as text. External links must use the host's validated `external` message.
- Keep VS Code theme variables, keyboard access, narrow layouts, focus outlines, and high-contrast behavior intact.
- Reuse shared badge, filter, and grouping components. Avoid introducing package-specific styling when a shared token exists.
- The build copies CSS only once; watch mode does not recopy later CSS changes. Rebuild before browser tests.

Run `npx tsx --test test/webview/filter.test.ts test/webview/ui.test.ts`. Use `npm run test:browser` for rendered layout changes.
