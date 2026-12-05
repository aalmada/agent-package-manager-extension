# Private repositories

Packages and marketplaces can live in private repositories on GitHub.com, GitHub Enterprise, GitLab, Azure DevOps, or other approved hosts.

| Action | Use it to |
| --- | --- |
| **APM: Sign in to GitHub** | Authorize a GitHub account through VS Code Accounts. |
| **APM: Manage Repository Accounts** | Bind an account or repository token to a repository, or approve a custom host. |

- Sign-in is requested only after an explicit action. Background refresh never prompts.
- Tokens are scoped to one repository and stored in VS Code SecretStorage, never in settings or project files.
- The extension tests accounts you already authorized before asking for another.

See [Private repositories](https://github.com/aalmada/agent-package-manager-extension/blob/main/docs/private-repositories.md) for details.
