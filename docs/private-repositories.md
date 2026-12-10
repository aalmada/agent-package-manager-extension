# Private repositories

Packages and marketplaces can live in private repositories on GitHub.com, GitHub Enterprise, GitLab, Azure DevOps, or other approved hosts. The extension needs repository access to show their contents and README, and APM needs it to install them.

## Connect an account or token

| Where | What to do |
| --- | --- |
| Command Palette | Run **APM: Sign in to GitHub** to authorize a GitHub account through VS Code Accounts. |
| Command Palette | Run **APM: Manage Repository Accounts** to connect an account or token to a specific repository. |
| Package browser | On the **Marketplaces** page, choose a marketplace's **Add authentication**, **Authentication**, or **Approve host** action, or **Repository accounts** in the header. See [Marketplace authentication](marketplaces.md#marketplace-authentication). |
| Error notifications | When an operation fails because of authentication, choose **Sign in to GitHub**, **Manage Repository Accounts**, or **Authentication Help**. |

Sign-in is requested only after an explicit action. Background refresh never prompts for sign-in or consent.

**APM: Manage Repository Accounts** offers these actions:

| Action | What it does |
| --- | --- |
| **Connect GitHub account** | Binds a GitHub account from VS Code Accounts to a repository after verifying its access. |
| **Add repository token** | Stores a repository-scoped personal access token after verifying its access. |
| **Approve repository host** | Approves the HTTPS origin of a GitHub Enterprise, GitLab, or Azure DevOps host and chooses its provider type. |
| **Manage approved hosts** | Lists built-in and custom hosts and lets you revoke a custom host's approval. |
| **Remove repository authentication** | Disconnects a repository and deletes its owned token. |

When connecting an account or token, choose a repository from the list or **Enter another repository...**. The list includes configured marketplaces, known repositories, and the remote dependencies in the selected scope; local lockfile entries are not included. It is built locally, without checking access, until you choose a credential.

Direct GitHub package paths use the credentials of their parent repository. A marketplace can reference plugins in other repositories that need a different account.

GitHub owner and repository names are matched case-insensitively. A saved account or token also applies when marketplace URLs or dependency entries use different capitalization; you do not need to reconnect it.

## GitHub accounts

The extension uses VS Code Accounts for GitHub. For each repository, it silently tests accounts you have already authorized, starting with the remembered selection, and looks up other accounts only when access is denied.

To use GitHub Enterprise accounts from VS Code Accounts, set `github-enterprise.uri` to the host's origin. Otherwise, use a repository token. GitHub.com account tokens are never sent to another host.

## Personal access tokens

Enter tokens only through the masked input in **APM: Manage Repository Accounts**. Tokens are scoped to one repository and stored in VS Code SecretStorage, never in settings, marketplace URLs, or project files.

| Host | Required access |
| --- | --- |
| GitHub | Repository read access |
| GitLab | `read_api` and `read_repository` |
| Azure DevOps | Code (Read) |

Grant organization SSO access where your organization requires it.

## Enterprise and self-managed hosts

Approve a host before adding credentials for it: choose **Approve repository host**, enter its HTTPS origin without a path, and choose its provider (`github`, `gitlab`, or `azure`). Existing SSH aliases are not treated as HTTPS API hosts.

For GitHub Enterprise Cloud, approve the repository origin (`https://company.ghe.com`); the extension uses its corresponding `https://api.company.ghe.com` API.

Choose **Manage approved hosts** in **APM: Manage Repository Accounts** or under **Repository accounts** on the Marketplaces page to review hosts and revoke a custom approval. Built-in hosts cannot be revoked. Revoking prevents the extension from using credentials on that host but retains its saved bindings and tokens; approving the same host and provider again makes them available. Remove repository authentication before revoking if you also want to delete its saved token. This does not change APM's own Git or SSH authentication.

Other Git hosts keep working through the CLI and SSH, but the extension cannot browse their remote contents.

GitLab, Azure DevOps, GitHub Enterprise, and generic Git sources can be installed from the extension using APM's own authentication: provider environment variables, Git credential helpers, or SSH. For resolver operations involving these sources, the extension leaves credential routing to APM instead of injecting its saved repository tokens. The APM output explains this choice. Saved tokens still support remote contents browsing for supported providers.

Use explicit source hosts, for example `gitlab.com/group/subgroup/repo`, `dev.azure.com/org/project/repo`, or `https://git.example.com/team/repo.git`. Azure package subdirectories use `dev.azure.com/org/project/_git/repo/skills/example`. Generic hosts do not need extension host approval for APM operations; approval enables API-based browsing only for GitHub, GitLab, or Azure DevOps-compatible servers.

For self-managed GitLab or Azure DevOps Server, configure APM's `GITLAB_HOST` or `ADO_HOST` environment variable separately. Approving a host in the extension does not register its provider with APM. See [APM private-source authentication](https://microsoft.github.io/apm/getting-started/authentication/) for its supported credential chains.

## Rate limits

- Known private repositories use their selected credentials directly instead of retrying anonymously for every metadata file.
- When anonymous requests are rate-limited, the extension silently checks your existing accounts for access before using them. If none can be verified, connect an account or wait until the reset time shown in the notification.
- Read-only access checks are reused for five minutes and cleared when accounts or tokens change. Repositories that refuse anonymous access skip repeated anonymous checks for five minutes.
- Before injecting managed credentials into APM, credential selection checks access freshly. Within one refresh, each repository is checked once. Installs, updates, and other changes using managed credentials always check freshly; operations delegated to APM use its authentication chain.

## Switch or remove credentials

Run **APM: Manage Repository Accounts** again to change a repository's account or token, or choose **Remove repository authentication**. For a marketplace, use its **Authentication** action on the **Marketplaces** page. Removing does not sign the account out of VS Code Accounts or revoke the token at its provider.

Account changes clear cached authentication and reload open package pages. Running processes keep their existing environment.

## WSL and other remote hosts

Account bindings are kept per extension host. SecretStorage is managed by VS Code; do not assume it is a separate WSL-only credential vault. The APM executable and existing Git and SSH authentication belong to the remote host.

## CLI authentication compatibility

Separate marketplace registrations and refreshes can use different credentials, even for two repositories in the same organization. Workspace operations use project marketplace declarations in preference to same-named user registrations; global operations use user registrations. Remote contents, descriptions, and READMEs use the actual plugin repository's credentials.

APM does not provide enforceable per-repository credential routing for extension-managed tokens across its whole resolver. For operations involving sources outside GitHub.com, the extension uses APM's own authentication instead. For GitHub.com-only operations, it blocks conflicting managed credentials before starting the CLI, rather than retrying an install or update with another account after files may have changed.

- One GitHub account can cover multiple declared repositories.
- GitHub.com-only resolver operations with saved bindings outside their known repository context or conflicting managed credentials are blocked conservatively.
- If a marketplace package's remote repository cannot be verified by the extension, it does not inject a managed credential and leaves authentication to APM. Approve a supported repository host to enable metadata browsing, or configure APM's Git or SSH authentication.
- Mixed-account installs, updates, and transitive dependency resolution using extension-managed tokens need upstream APM support. Repository-aware Git or SSH authentication remains available through APM. A newer APM version number alone does not remove this limitation.
- Extension-managed GitHub credentials require APM 0.39.2 or newer. The extension enables APM's strict-host credential mode and requires the repository origin to match `GITHUB_HOST` (or `github.com` when unset).
- APM's strict mode distinguishes hostnames, not ports. If different HTTPS ports on one hostname have different trust boundaries, use repository-aware Git or SSH authentication instead of extension-managed CLI credentials.

Sources without managed credentials keep APM's existing environment and CLI authentication. Local workflows such as compilation and task discovery do not need repository tokens. Project script tasks keep their existing environment and Git or SSH authentication; they do not receive the extension's repository credentials.

## Credentials in URLs

Do not put credentials in HTTP(S) URLs or passwords in other URLs. Use VS Code Accounts, **APM: Manage Repository Accounts**, or APM's own authentication. The extension rejects such URLs and does not copy an existing APM marketplace registration that contains credentials into a project's `apm.yml`; remove or replace that registration in APM first.

For a misleading **No marketplace.json found** error on a private repository, see [Troubleshooting](troubleshooting.md#no-marketplacejson-found).
