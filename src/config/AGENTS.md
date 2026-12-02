# Settings and marketplace configuration instructions

Follow the [root guidance](../../AGENTS.md) for shared commands and safety rules.

- Keep [`cliConfig.ts`](cliConfig.ts) mappings, defaults, and the settings contributed by [`package.json`](../../package.json) consistent. On first sync an explicit VS Code value wins; otherwise import the CLI value.
- Run synchronization only for trusted workspaces and serialize mutations through the existing queue. Read CLI state and perform changes through APM rather than editing its registry or configuration files directly.
- Marketplaces have no VS Code setting. User marketplaces live in APM's registry and change through `apm marketplace add/remove` after an explicit action, except for the default seed below; project marketplaces live in the root `apm.yml` `marketplaces:` list. [`marketplaceRows.ts`](marketplaceRows.ts) builds the package browser's Marketplaces rows, and [`../marketplaceManager.ts`](../marketplaceManager.ts) runs the actions.
- [`sync.ts`](sync.ts) registers the default `https://github.com/netfabric/intelligentium` marketplace once, only when the registry is empty and the user never used the retired setting sync. Record the seed so a removed default is never re-added; log failures and retry on full refreshes, successful CLI setup, or a new session.
- Edit project marketplaces only through [`projectMarketplaces.ts`](projectMarketplaces.ts): change just the `marketplaces:` list, preserve comments, other fields, and line endings, and validate every result with APM's declaration rules (`name`, `source`, optional `ref`; no relative local paths). Report unsupported YAML anchors and aliases, and refuse edits that could affect them or overwrite unsaved `apm.yml` changes.
- Verify registry mutations by rereading the registry, and keep the previous registration when an addition or replacement fails. Confirm removals and replacements with non-modal notifications.
- Preserve marketplace source normalization and the transport, alias, and ref checks in [`marketplaces.ts`](marketplaces.ts). Reject HTTP URL userinfo and password-bearing URLs in marketplace sources and the MCP registry setting; retain SSH usernames. Do not copy credential-bearing or custom-path registrations into `apm.yml`.
- Cover this behavior in [`test/config/marketplaces.test.ts`](../../test/config/marketplaces.test.ts), the Marketplaces page in [`test/webview/ui.test.ts`](../../test/webview/ui.test.ts), and host interactions in [`test/extension/suite.ts`](../../test/extension/suite.ts).

Run `npx tsx --test test/config/marketplaces.test.ts` from the repository root. Build before running the extension-host tests.
