# Contributing

Thanks for helping improve APM for VS Code. Keep changes focused, include tests for behavior changes, and update user documentation when a change affects how the extension is used.

## Before you start

- Follow the [code of conduct](CODE_OF_CONDUCT.md).
- Search [existing issues](https://github.com/aalmada/agent-package-manager-extension/issues) before submitting a [bug report or feature request](https://github.com/aalmada/agent-package-manager-extension/issues/new/choose).
- Report vulnerabilities privately using the [security policy](SECURITY.md), not a public issue.
- For questions and support, start in [Q&A](https://github.com/aalmada/agent-package-manager-extension/discussions/categories/q-a). For a substantial feature or UX idea, start in [Ideas](https://github.com/aalmada/agent-package-manager-extension/discussions/categories/ideas), then convert it to an issue once the scope is clear. Small fixes and documentation improvements can go straight to a pull request.
- Look for [`good first issue`](https://github.com/aalmada/agent-package-manager-extension/labels/good%20first%20issue) or [`help wanted`](https://github.com/aalmada/agent-package-manager-extension/labels/help%20wanted) labels. Comment before starting an existing issue to avoid duplicating work.

APM owns package resolution and mutations; this repository supplies the VS Code interface and adapters. If a problem reproduces directly in the CLI, check [APM's issues](https://github.com/microsoft/apm/issues).

## Good first contribution

Start with an issue labeled [`good first issue`](https://github.com/aalmada/agent-package-manager-extension/labels/good%20first%20issue). Comment on it with your intended approach, then wait for a maintainer to confirm the scope. For a larger change, use an early draft pull request and keep the patch focused.

When an issue is unclear, ask in [Discussions Q&A](https://github.com/aalmada/agent-package-manager-extension/discussions/categories/q-a) instead of guessing requirements. Use [Ideas](https://github.com/aalmada/agent-package-manager-extension/discussions/categories/ideas) for proposals that are not yet implementation-ready.

## Development setup

Fork the repository, clone your fork, and create a focused branch from `main`. Use Node.js 22, matching CI. Install dependencies from the lockfile and run the core checks:

```bash
npm ci
npm run typecheck
npm run lint
npm test
npm run build
```

Press **F5** in VS Code to launch the Extension Development Host. Run `npm run watch` to rebuild TypeScript as you edit; rerun the build after changing webview CSS.

To investigate Node deprecation warnings, select **Run APM Extension (Trace Deprecations)** in Run and Debug, then press **F5**. This optional [launch configuration](.vscode/launch.json) preserves existing `NODE_OPTIONS` and adds `--trace-deprecation`. Inspect the warning's stack in the Debug Console to identify the calling file or extension; other enabled extensions share the host, so a warning forwarded by `extensionHostProcess.js` does not identify APM as its source. Do not suppress warnings or share raw logs containing private data.

The workspace disables VS Code's experimental Debug Network view to avoid a [Node inspector crash](https://github.com/nodejs/node/issues/64308) when the extension host starts or reloads. Other debugging features remain available. In a multi-root workspace, set `debug.javascript.enableNetworkView` to `false` in the workspace-level settings instead; restart the debug session after changing it.

## Tests

- `npm test` runs the unit tests. Tests that require a real APM CLI are skipped unless configured.
- `npm run test:browser` runs the Playwright browser tests after `npm run build` and `npm run build:site`. Install Chromium first with `npx playwright install chromium`.
- `npm run test:extension` runs the VS Code extension-host tests. It downloads a VS Code test build if `VSCODE_EXECUTABLE_PATH` is not set.
- `npm run package` creates a VSIX package.

The extension-host runner creates the project manifest before VS Code starts and overrides the default marketplaces with local fixtures. Keep these tests independent of remote repository access and credentials.

To run the real-CLI tests, provide an isolated APM 0.39.2 executable. The tests use disposable homes and workspaces; they do not install or upgrade your CLI.

```bash
APM_TEST_EXECUTABLE=/path/to/apm-0.39.2 npm test
```

An optional legacy CLI executable can be provided with `APM_LEGACY_EXECUTABLE` for compatibility tests.

To opt into the isolated private direct-install test, set `APM_TEST_EXECUTABLE` to APM 0.39.2, `APM_PRIVATE_TEST_SOURCE` to a private GitHub.com package source, and `APM_PRIVATE_TEST_TOKEN` to a token with access to it. The test writes to a temporary home and project and performs a real installation. Never commit the token.

```bash
npx tsx --test test/apm/privateLive.test.ts
```

Commit `apm.yml`, `apm.lock.yaml`, and APM-deployed agent files, including `.agents/skills/`, so dependency changes are reviewable and skills are available immediately after cloning. Keep the `apm_modules/` dependency cache gitignored. Update deployed files through APM, not by hand; review and commit them alongside manifest and lockfile changes. See [APM's commit guidance](https://github.com/microsoft/apm/blob/main/docs/src/content/docs/consumer/install-packages.md#what-to-commit).

## Publishing

The manually triggered [publishing workflow](.github/workflows/publish.yml) reruns the cross-platform CI checks and publishes the same validated Linux VSIX to GitHub Releases, the VS Code Marketplace, and Open VSX. Both marketplaces use trusted publishing, not stored personal access tokens.

Before the first release, create a Trusted Publishing policy for the `antao-almada` Marketplace publisher with these values:

- Repository owner: `aalmada`
- Repository: `agent-package-manager-extension`
- Workflow: `publish.yml`
- Environment: leave empty

For Open VSX, sign the publisher agreement and configure a [trusted publisher](https://github.com/eclipse-openvsx/openvsx/blob/master/cli/README.md#trusted-publishing) for the `antao-almada` namespace that matches this repository and `publish.yml`. The workflow does not use a GitHub Actions environment.

To release, update the version in `package.json` and `package-lock.json` with `npm version <version> --no-git-tag-version`, update [CHANGELOG.md](CHANGELOG.md), and merge the changes into the default branch. Then run **Publish extension** from the repository's Actions tab. The workflow accepts only the default branch, creates a GitHub release and `v<version>` tag at the validated commit, and fails if that tag already exists.

The three publishing jobs run independently. If one fails, inspect each destination and rerun only failed jobs after correcting the cause; do not republish a version that already succeeded. If GitHub release creation partially succeeded and left its tag behind, inspect the tag and release, then complete the release manually with the validated workflow artifact rather than overwriting the tag.

## Documentation

The [user guide](docs/user-guide.md) is the root of the user documentation; each topic has its own page in [`docs/`](docs/). When a change adds or moves an operation, update every entry point it lists: the APM view, Command Palette, context menus, More APM Actions, settings, and tasks. Update [Commands](docs/commands.md) and [Settings](docs/settings.md) when changing `package.json` contributions.

Screenshots in [`docs/images/`](docs/images/) are rendered from the built webview with fictional fixture data, so they never contain private packages or credentials. After changing the webview, regenerate them:

```bash
npm run build
npm run docs:screenshots
```

Pass `-- --output <directory>` to write the images elsewhere for comparison. Install Chromium first with `npx playwright install chromium`. The `docs/` folder is excluded from the VSIX; the Marketplace resolves the README's relative image links against the GitHub repository.

### Product website

The GitHub Pages landing page lives in [`site/`](site/). Keep it static, accessible, and free of analytics and third-party runtime dependencies. Reuse fictional-data screenshots from [`docs/images/`](docs/images/); [`scripts/build-site.mjs`](scripts/build-site.mjs) copies the selected images and site files into the generated `_site/` directory.

```bash
npm run build:site
npm run test:site
```

For a local preview, run `python3 -m http.server 4173 --bind 127.0.0.1 --directory _site` and open <http://127.0.0.1:4173/>. Stop the server after previewing. Site tests also check assets under the project's Pages URL prefix, keyboard navigation, narrow layouts, and the no-JavaScript fallback.

The [Pages workflow](.github/workflows/pages.yml) builds and tests the site before deploying it. It runs only when a `main` push changes a deployed input (site source, the build script, a selected screenshot, the favicon, or the workflow), or when started manually on `main`. When you change the screenshots copied by the build script, update the workflow's `paths` list too. Configure **Settings > Pages > Build and deployment > Source** as **GitHub Actions**, and retain the `github-pages` environment's deployment restrictions. The site inherits the account's Pages domain and is published at <https://antaoalmada.dev/agent-package-manager-extension/>. If that domain changes, update the page's canonical/social URLs and README link. Site source and `_site/` are excluded from the VSIX.

## Updating the visual command contract

The generated command contract in `src/apm/contract.json` is pinned to APM 0.39.2. To regenerate it, run:

```bash
python3 scripts/sync-contract.py
```

The script downloads the pinned APM source and statically reads its Click declarations; it does not execute the downloaded Python. When changing the supported baseline, regenerate the contract and run the real-CLI tests against that release.

## Pull requests

Before submitting a pull request, run the checks relevant to your change. For changes to command forms or CLI compatibility, include contract and real-CLI test results where possible. Do not include credentials or private marketplace data in tests, screenshots, or logs.

Open the pull request against `main` and fill in the template with the motivation, related issues, and validation results. Use a draft pull request when you want early feedback. Documentation-only changes do not require local code checks.

CI runs on Linux, Windows, and macOS. Merging requires those checks to pass, the branch to be up to date, one approving review, and review conversations to be resolved. New commits dismiss stale approvals. Administrators retain a bypass for exceptional maintenance; contributors cannot bypass these requirements. A maintainer is automatically requested for review through [CODEOWNERS](.github/CODEOWNERS).

The separate [latest APM compatibility canary](.github/workflows/apm-canary.yml) runs weekly and on manual request. It checks the newest stable release on Linux against the live CLI and extension-host tests. A default-branch failure opens one follow-up issue if none is already open; review the linked run to distinguish compatibility failures from infrastructure problems. Its result does not replace the pinned cross-platform release baseline.

Contributions are accepted under the repository's [MIT license](LICENSE). No contributor license agreement or Developer Certificate of Origin sign-off is currently required.

## GitHub maintenance

Issue forms, the pull request template, CODEOWNERS, and Dependabot configuration live in [`.github/`](.github/). These become active after they are merged into the default branch. Keep GitHub Actions pinned to full commit SHAs when reviewing dependency updates. Dependabot proposes weekly npm and Actions updates; it does not manage APM dependencies.

The following settings are managed on GitHub, not by these files. Recheck them when transferring or recreating the repository:

- Protect `main` with required checks `test (ubuntu-latest)`, `test (windows-latest)`, and `test (macos-latest)`, using the GitHub Actions app. Require up-to-date branches, one approval, stale-review dismissal, and resolved conversations. Block force pushes and branch deletion.
- Enable private vulnerability reporting and retain secret scanning, push protection, and Dependabot security updates.
- Keep the default Actions token read-only and prevent Actions from creating or approving pull requests. Review workflows from forks before allowing them to run; never execute untrusted pull request code through `pull_request_target` with privileged credentials.
- Automatically delete merged branches. Apply `bug`, `enhancement`, `documentation`, `good first issue`, and `help wanted` labels as appropriate; issue-form labels must already exist.

Discussions are enabled for Q&A, ideas, polls, and community examples. Keep implementation-ready work in Issues and direct feature proposals to Ideas before opening an issue. Funding links, automatic merging, and additional bots remain optional; add them only when there is a clear use and capacity to maintain them. Avoid inactive-issue automation that can discourage contributors.
