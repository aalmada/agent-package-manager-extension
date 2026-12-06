# Configuration Instructions

Follow the [root guidance](../../AGENTS.md) and [source guidance](../AGENTS.md).

- Load `apm-extension-features` for marketplace and project/global behavior.
- Keep `cliConfig.ts`, `package.json` settings, defaults, and explicit first-sync precedence consistent.
- Synchronize only trusted workspaces. Serialize changes through the existing queue; read and write CLI state through APM, not directly.
- Keep project marketplace edits in `projectMarketplaces.ts`. Change only `marketplaces:`, preserve comments/fields/line endings, reject unsupported YAML anchors or unsaved changes, and validate declarations with APM's rules.
- Keep the one-time default marketplace seed in `sync.ts`. Record the seed so a removed default is not restored; log failures and retry only on the documented refresh/setup/session paths.
- Verify registry mutations by rereading state and preserve the previous registration on failure.
- Preserve source normalization plus transport, alias, and ref validation in `marketplaces.ts`. Reject HTTP URL userinfo and password-bearing HTTP or MCP registry URLs. Retain valid SSH usernames, but reject credential-bearing project registrations and custom-path project copies.

Run `npx tsx --test test/config/marketplaces.test.ts`. Cover host interactions in `test/extension/suite.ts` and the Marketplaces UI in `test/webview/ui.test.ts`.
