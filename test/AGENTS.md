# Test Instructions

Follow the [root guidance](../AGENTS.md) for repository-wide commands and managed-file rules.

- Unit tests use `node:test` and `node:assert/strict`. `npm test` runs `*.test.ts`, not Playwright or Extension Host suites.
- `apm/live.test.ts` uses `APM_TEST_EXECUTABLE` and APM 0.39.2 unless `APM_TEST_VERSION` overrides it. `apm/legacy.test.ts` uses `APM_LEGACY_EXECUTABLE` and APM 0.28.0. Both use disposable homes and never install or upgrade APM.
- `apm/taskRouting.test.ts` tests dispatch against a mocked VS Code task API. `apm/nativeUx.test.ts` uses a mocked host and disposable files.
- Browser tests use the built webview and CSS. Site tests require `npm run build:site` and stay offline behind a local Pages URL prefix.
- `extension/suite.ts` requires a built test bundle and an APM executable. The isolated host uses a temporary profile with `--disable-extensions`; the runner downloads VS Code unless `VSCODE_EXECUTABLE_PATH` is set. Linux CI uses Xvfb.
- Keep tests isolated from developer APM state. Use temporary fixtures and expose malformed or missing data as failures.
- Use synthetic credentials and mocked provider responses for account-routing tests; cover same-host accounts, redirect and host isolation, token removal, silent lookup, and mixed-credential rejection before process startup.
