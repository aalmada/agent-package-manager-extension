# GitHub Automation Instructions

Follow the [root guidance](../AGENTS.md) for repository-wide commands and managed-file rules.

- Pin every `uses:` dependency to a full commit SHA and retain the release comment.
- CI uses Node.js 22 and validates the baseline APM CLI on Linux, Windows, and macOS. The scheduled canary is additive and does not replace release validation.
- The publish workflow must rerun CI and publish the same validated VSIX to GitHub Releases, VS Code Marketplace, and Open VSX.
- Keep OIDC/trusted publishing for both marketplaces; do not introduce stored publishing tokens.
- Keep Pages builds restricted to source, selected screenshot, favicon, build-script, and workflow path changes relevant to deployment.
- Update workflow guidance in this scope when changing job, artifact, environment, or publishing behavior.
