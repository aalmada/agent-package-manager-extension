# Trust, Authentication, and Caching

## APM editor behavior

- In untrusted workspaces, offer Workspace Trust guidance instead of recovery actions that require trust.
- Keep operation scope, preview options, and apply options aligned. Never map decoded audit offsets directly to physical source lines.
- Keep `apm.yml` and `apm.lock.yaml` assistance local. Allow unknown fields and defer structural checks to explicit `$schema` contracts.

## Authentication

- Route GitHub accounts through `RepositoryAuthentication`; preserve APM's CLI fallback and mask injected tokens.
- Route remote metadata through repository-scoped authentication and preserve explicit approval for custom HTTPS hosts.
- Preserve CLI compatibility gates: never retry mutations with another account or assume a global token supports mixed-account dependencies.
- When an anonymous repository probe is rate-limited, use already-authorized accounts with verified access.
- Never persist a binding after an inconclusive anonymous probe. Never rotate accounts after an authenticated rate limit.
- Do not recheck, change bindings, or refresh catalogs during an explicit past-access display.

## Freshness and late results

- Reuse automatic remote checks, including failures, for five minutes. Explicit Refresh bypasses the cache; cache only read-only probes.
- Recheck anonymously before reporting no access after a definitive anonymous denial; a denial may suppress anonymous probes for five minutes.
- CLI credential selection probes fresh for each operation. A refresh pass may reuse its own verified selections only for later read-only refresh commands, never mutations.
- Invalidate update results after package mutations. Keep cached catalogs visible as stale until refresh.
- Publish catalogs, installed scopes, and update results progressively. Keep section loading independent and reject late results after authentication changes.
- Reuse successful background CLI version/help probes per scope for five minutes. Invalidate on Refresh, executable changes, or CLI setup.
- Keep installed scans fresh. Skip `deps list` only when `apm_modules` is absent; read local catalogs without a CLI update.

