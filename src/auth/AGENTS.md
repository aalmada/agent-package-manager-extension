# Authentication Instructions

Follow the [root guidance](../../AGENTS.md) and [source guidance](../AGENTS.md).

- Load the `trust-auth-and-caching` reference in `apm-extension-features`.
- `cli.ts` owns APM CLI credential compatibility, `dependencies.ts` resolves credential requirements, and `repositories.ts` handles repository access.
- Keep authentication selection on the extension host. Pass only redacted capability data or operation-specific tokens to process boundaries.
- Cover changes in the authentication, metadata, and extension integration tests that model the affected account-routing path.
