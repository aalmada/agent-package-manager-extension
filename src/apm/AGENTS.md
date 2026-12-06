# APM Adapter Instructions

Follow the [root guidance](../../AGENTS.md) and [source guidance](../AGENTS.md).

- Load `apm-extension-features` for cross-file product behavior.
- Regenerate `contract.json` from the pinned APM release with `scripts/sync-contract.py`; validate contract changes against the matching real CLI.
- Probe command and flag availability for every non-baseline CLI while preserving compatibility warnings and unsupported-workflow rejection.
- Build argument arrays with `buildCommandArguments`. Execute processes shell-free, preserve cancellation, exit status, stdout, stderr, startup failures, timeouts, and termination on disposal.
- Route `compile --watch` through its managed task; keep raw interactive initialization in the terminal unless the native, `--yes`, discovery, or apply path is explicit.
- Confirmed `runtime remove --yes` may use the visual runner; other interactive runtime removal requires a terminal.
- `execute` defaults to bounded capture. Managed streaming tasks may explicitly disable timeout and capture; preserve the 16 MB pending-line/output safety limits and cancellation.
- Treat unrecognized or truncated output as an explicit error. Preserve incomplete audit coverage diagnostics and distinguish decoded prompt offsets from physical source positions.
- Treat lockfiles and caches as read-only. Preserve path and symlink containment, marketplace-qualified identities, stale/failed/unknown update states, and local package-root verification.
- Match direct Git installs to catalogs by resolved repository and subdirectory. Keep CLI and lock identities for mutations.
- Derive `catalogMarketplace` from the registered spelling or the single matching catalog marketplace. Keep a failed registered source labeled; never send that display value to APM or use it for update comparisons. Use `marketplaceLabel` for display, filtering, and sorting.
- Reuse package identity and update semantics between previews and apply. Keep previews nonmutating and label incomplete or offline plans.
- Mask prompted MCP values and verbatim output echoes regardless of variable name. Do not clone repositories to render documentation.

Run `npx tsx --test test/apm/commands.test.ts` for contract or argument changes; select the matching files under `test/apm/` for process, adapter, and metadata changes.
