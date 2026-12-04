# Agent instructions

## Project

This repository is a TypeScript VS Code extension for Microsoft's Agent Package Manager (APM). APM owns package resolution and mutations; the extension supplies the interface and adapters.

- [`src/extension.ts`](src/extension.ts) hosts VS Code integration; [`src/protocol.ts`](src/protocol.ts) defines webview messages and state.
- [`src/apm/`](src/apm/) wraps the CLI and reads package metadata; [`src/config/`](src/config/) synchronizes settings with APM.
- [`src/webview/`](src/webview/) contains the browser UI; [`src/views/`](src/views/) provides the webview shell and sanitized Markdown.
- Keep sidebar search and filters fixed above its custom sections. Preserve right-aligned filtered counts, accessible resize handles between package sections, and saved sizes and collapse state.
- `apm.openPackageBrowser` opens one read-only `apm.packageBrowser` custom editor in VS Code's modal group through `_workbench.openWith`, falling back to an editor tab. Keep its details in place and its `webview/context` filter menus enabled alongside `apm.browser`.
- Reuse one standalone package-detail tab across packages and scopes; keep the package browser and unrelated tabs separate.
- [`src/navigation.ts`](src/navigation.ts) owns verified file links and audit Problems; [`src/manifestAssistance.ts`](src/manifestAssistance.ts) provides local YAML assistance; [`src/taskProvider.ts`](src/taskProvider.ts) discovers reusable tasks.
- Keep dependency browsing, the dependency tree report, and `apm deps why` actions inside the Agent Package Manager view; run `apm deps tree` only after an explicit user action. The package browser window loads the tree in place per scope (a modal window closes when an editor opens), marks it stale after installed changes, and reuses its stored output for **Open as text**. Derive required-by parents from lockfile data, never by running APM. File-owner actions use `apm find`.
- Run policy status, pending-approval, effective-trust, and explain reports only from explicit commands; route reports to read-only result documents. Pass `--global` when explaining a globally installed package. Approve/deny must keep package scope and policy destination distinct and require confirmation.
- Manage user (APM registry) and project (root `apm.yml` `marketplaces:`) marketplaces together on the package browser's **Marketplaces** page; `apm.marketplaces` opens it. Do not reintroduce a marketplace setting. Route authentication through `RepositoryAuthentication` without sending credentials to the webview. Check repository access only on explicit request, without changing bindings or refreshing catalogs; show its result as a past repository API check, not proof of catalog, ref, or current access. Keep catalog-error recovery tied to its original marketplace and project. See [config guidance](src/config/AGENTS.md).
- Run marketplace validation, checks, audits, and outdated reports only from explicit commands; label network versus offline modes and preserve nonzero report output in read-only documents. Validation and audit select and identify the user-registered source, not a same-named project override.
- Run MCP registry list/search/show only from explicit commands and preserve reports, including nonzero output, in read-only documents. Manage project and global MCP servers on the package browser's **MCP servers** page; `apm.mcpServers` opens it, and the page reads only local manifests and lockfiles. Add registry, stdio, and remote servers through the canonical `apm install --mcp` path; allow optional registry version pins and never collect or display env or header values. APM's `uninstall` rejects MCP servers, so remove by editing `dependencies.mcp` in place, then running `apm install`. Ask for a destination independently of scope filters, and retain mutation confirmation.
- Expose a workspace folder selector on the Marketplaces and MCP servers pages in multi-root workspaces; reject stale project actions after a selection change.
- Keep lifecycle listing, validation, and dry-run tests read-only; route test execution, trust changes, and lifecycle block writes through explicit confirmation. Lifecycle operations require a selected workspace project and never run during discovery.
- Run outdated dependency checks only after an explicit user action; label their network behavior and do not invalidate cached package-update results. Export SBOMs from the selected workspace or global lockfile, and require confirmation only when writing a chosen output file.
- Restore dependencies only after scope selection and confirmation; normal restore uses `--no-frozen`, frozen restore uses `--frozen`, and both can execute trusted lifecycle scripts. Keep MCP restore available even when no server rows remain.
- [`scripts/`](scripts/) builds and generates the CLI contract; [`test/`](test/) contains unit, browser, and extension-host tests.
- [`docs/user-guide.md`](docs/user-guide.md) is the root of the user documentation and links one page per topic. Document every entry point for an operation (view, Command Palette, context menus, More APM Actions, settings, tasks) and keep [`docs/commands.md`](docs/commands.md) and [`docs/settings.md`](docs/settings.md) aligned with `package.json`.

## Development

CI uses Node.js 22 and tests the baseline APM CLI on Linux, Windows, and macOS. A separate [scheduled canary](.github/workflows/apm-canary.yml) tests the latest stable APM on Linux and does not replace release validation. Install npm dependencies from the lockfile; the [CI workflow](.github/workflows/ci.yml) contains setup and packaging steps. Run commands from the repository root.

- Use `codebase-memory-mcp` to search code structure, symbols, and relationships. Check index readiness and freshness before querying; index or update this repository when missing or stale, and refresh the index after code changes. Verify graph results against source when coverage is incomplete.
- `npm run typecheck`: check strict TypeScript types.
- `npm run lint`: lint TypeScript and JavaScript under source, tests, and scripts.
- `npm test`: run Node unit tests; real-CLI tests are opt-in.
- `npx tsx --test test/apm/commands.test.ts`: run one unit-test file.
- `npm run build`: bundle the extension, webview, and extension-host test; copy CSS and collect production licenses.
- `npm run test:browser`: after building, run Playwright tests with Chromium. Results go to `test-results/`; pass `-- --output <directory>` to preserve existing results.
- `npm run docs:screenshots`: after building, regenerate `docs/images/` from fixture data with Chromium; pass `-- --output <directory>` to write elsewhere.
- `npm run test:extension`: after building, run the VS Code host tests with an APM executable available. The runner resolves or downloads VS Code unless `VSCODE_EXECUTABLE_PATH` is set; Linux CI uses Xvfb.
- `npm run package`: build and create a VSIX. The manual [publishing workflow](.github/workflows/publish.yml) validates and publishes it to GitHub Releases, VS Code Marketplace, and Open VSX; see [release instructions](CONTRIBUTING.md#publishing).

The VS Code launch configuration builds before starting the extension development host. For manual or visual testing, use **Start Debugging** (F5) with **Run APM Extension**, or click **Run APM Extension** in the status bar; this launches the development host with the workspace extension enabled. The [workspace settings](.vscode/settings.json) disable the experimental Debug Network view to avoid a Node inspector crash on extension-host reload; in a multi-root workspace, set `debug.javascript.enableNetworkView` to `false` at workspace level. Do not use `npm run test:extension` to inspect the normal Extensions view or other installed extensions: its isolated test host deliberately passes `--disable-extensions` and uses a temporary profile. See the [test guidance](test/AGENTS.md) for optional real-CLI tests.

On macOS, do not launch ad hoc GUI test instances with a redirected `HOME`: they can display a Keychain Not Found prompt. Never reset or modify the user's keychain.

## Boundaries

- Preserve Workspace Trust checks, command confirmation, output redaction, metadata path containment, and webview sanitization and content security policy.
- Keep new compile, audit, doctor, target, preview, and script execution explicit. Completion and task discovery must not run APM or make network requests. Preserve existing refresh/settings synchronization.
- Expose focused VS Code actions, not a generic CLI browser. Collect parameters with native pickers/inputs; route findings to Problems, previews to read-only editors, and scripts/watch to tasks. Do not restore APM Tools or install target overrides.
- Use non-modal VS Code notifications for confirmations, warnings, errors, and privacy guidance. Preserve explicit mutation approval; do not use modal dialogs or webview notification banners. Keep operation results and audit findings in context.
- Capture operation scope before asynchronous work. Project workflow context actions must reject nested or external resources rather than target a different workspace root. Marketplace recovery keeps the original project and source across scope changes; reviewing it reselects that project or reports that it closed. Keep preview/apply options aligned, validate file links on the host, and never map decoded audit offsets directly to physical source lines.
- Keep global and current-workspace installations distinct by package identity and scope. List global packages without a workspace manifest; ask for installation destinations independently of scope filters, and retain update/uninstall/preview-apply scope.
- Development-dependency installs use `--dev`; warn that an existing declaration may move, and preserve the selected ref and `--dev` when applying a preview.
- Keep `apm.yml` and `apm.lock.yaml` editing assistance local, allow unknown fields, and defer structural checks to explicit `$schema` contracts. Do not assign a normative subset schema to schema-less APM working-draft files. Script tasks require `apm.tasks.includeScripts` and user confirmation.
- Keep credentials out of settings, source URLs, fixtures, and logs. Use VS Code Accounts for GitHub via [the authentication adapter](src/authentication.ts); preserve APM authentication fallback and mask injected tokens. Request sign-in only after an explicit user action. Ask before CLI installation, upgrades, or destructive mutations.
- Route remote metadata through repository-scoped authentication; approve custom HTTPS hosts explicitly and store owned tokens only in SecretStorage. Preserve [CLI authentication compatibility gates](src/auth/cli.ts): do not retry mutations with another account or assume a global token supports mixed-account dependencies.
- When anonymous repository access is rate-limited, try already-authorized accounts with verified access. Do not persist a binding from an inconclusive anonymous probe or rotate accounts after an authenticated rate limit.
- Reuse automatic remote checks, including failures, for five minutes; explicit Refresh bypasses the cache. Invalidate update results after package mutations to preserve verification. Cache only read-only access probes. CLI credential selection must probe access freshly, except that one refresh pass may reuse its own verified selections for later read-only refresh commands; never pass a refresh `AccessPass` to mutations. A definitive anonymous denial may skip anonymous probes for five minutes; recheck anonymously before reporting no access.
- Show catalog semver update status before `apm outdated`; definitive APM rows override it and unknown rows keep it. Ignore stale catalog entries. Never run `apm outdated` concurrently with `apm marketplace update`: APM writes its marketplace cache non-atomically.
- Publish catalog entries, installed scopes, and update results progressively. Show cached catalogs as stale until refreshed; keep section loading states independent and reject late results after authentication changes.
- Reuse successful background CLI version/help probes per scope for five minutes; invalidate on explicit Refresh, executable-setting changes, and CLI setup. Keep installed scans fresh; skip `deps list` only when `apm_modules` is absent, and read local catalogs without a CLI update.
- Treat `dist/`, `node_modules/`, `apm_modules/`, and `.agents/skills/` as generated or CLI-managed; do not hand-edit them. APM generates `apm.yml` and `apm.lock.yaml`, but both support manual editing. Update `package-lock.json` through npm.
- Commit APM-deployed agent files, including `.agents/skills/`, alongside `apm.yml` and `apm.lock.yaml`. Keep the `apm_modules/` dependency cache gitignored.
- The [CLI contract](src/apm/contract.json) is generated by [`scripts/sync-contract.py`](scripts/sync-contract.py), not hand-maintained.
- APM can generate distributed `AGENTS.md` files. Preview with `apm compile --dry-run` before compiling so hand-authored guidance is not inadvertently changed.
- Pin GitHub Actions to full commit SHAs. The release workflow must rerun CI, publish the validated VSIX to all three destinations, and use OIDC for both marketplaces.
- Update the relevant agent guidance when changing commands or project-wide behavior.
