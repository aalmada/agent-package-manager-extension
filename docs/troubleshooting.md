# Troubleshooting

Start with the error notification: it offers recovery actions for the problem it reports. For more detail, check the **APM** output channel or, in a trusted workspace, run **APM: Run Doctor**.

## Recovery actions

Error notifications offer only the actions relevant to the error:

| Action | What it does |
| --- | --- |
| **Show APM Output** | Opens the **APM** output channel. |
| **Manage Workspace Trust** | Opens Workspace Trust management when the workspace is untrusted. |
| **Run Doctor** | Runs **APM: Run Doctor** in the same trusted scope. |
| **Sign in to GitHub**, **Manage Repository Accounts**, **Authentication Help** | Fix repository access. See [Private repositories](private-repositories.md). **Authentication Help** opens the [APM authentication guide](https://microsoft.github.io/apm/getting-started/authentication/). |
| **Explain Policy** | Explains the package's effective executable policy. |
| **Show Targets** | Lists the deployment targets APM resolves. See [Deployment targets](projects.md#deployment-targets). |
| **Retry** | Repeats the original operation in its original scope. Changes ask for confirmation again. |
| **Show catalog report** | Opens the marketplace's existing catalog error and suggested next steps in a read-only document. |

## Output and diagnostics

- **APM output channel:** open **View** > **Output** and select **APM**, or choose **Show Output** in a notification. It logs every APM command the extension runs, with tokens masked.
- **APM: Run Doctor:** runs `apm doctor` and opens the health check in a read-only document. It can make a network probe but never installs or repairs anything.

When reporting an issue, remove private repository names, tokens, and other private data from logs and screenshots.

## The APM CLI is not found

The view shows **APM CLI is not available** when the configured executable cannot run.

1. Choose **Show Output** to see what the extension tried.
2. Install the CLI with **Install APM CLI** or **APM: Install or Upgrade CLI**, or set `apm.executablePath` to the executable's full path. See [Set up the APM CLI](getting-started.md#set-up-the-apm-cli).
3. If you installed the APM CLI separately from the extension, choose **Refresh** in the view.

For Remote Development, install APM on the remote host, not on your local machine.

## APM version compatibility

The extension's documented compatibility baseline is APM 0.39.2. Older versions get compatibility checks, and unsupported commands or options are reported instead of failing silently. Feature-specific sections call out behavior tied to later CLI versions, such as the APM 0.39.4 MCP environment-reference behavior. A newer version is not assumed to be compatible just because its version number is higher.

When the extension recommends an upgrade, a notification offers **Update APM**, and the Activity Bar badge counts it. You can also run **APM: Install or Upgrade CLI**.

Package lists support the CLI's Unicode and ASCII tables. Malformed rows and truncated package identities are reported rather than guessed.

## No marketplace.json found

A private repository can return this misleading error when access is missing. **Show catalog report** groups recognizable errors as possible access problems, missing or malformed manifests, or invalid refs; an unrecognized error stays unclassified. The report does not perform new checks.

1. For a marketplace catalog error, use **Check access** or **Manage authentication** in the notification. Unknown hosts offer **Approve host** instead. The access check uses the repository API and does not verify the catalog or ref.
2. Choose **Review marketplace** to open the Marketplaces page and inspect its source and ref, or change its ref. See [Marketplaces](marketplaces.md).
3. Sign in or add a token if needed, and grant organization SSO access if required. See [Private repositories](private-repositories.md).
4. If the error persists, check that the repository contains one of APM's supported marketplace manifests.

A `#ref` pinning warning is a separate issue from authentication.

For project marketplaces, recovery stays with the project that reported the error even if you select another workspace folder. **Review marketplace** switches back to that project; reopen the folder first if it was closed.

## Rate limits

Anonymous GitHub requests are rate-limited. The extension retries with accounts you have already authorized when they can access the repository. If none can, connect an account with **APM: Sign in to GitHub** or wait until the reset time shown in the notification. Automatic refreshes reuse remote results for five minutes to reduce requests. See [Rate limits](private-repositories.md#rate-limits).

## Duplicate APM views or commands

If you see two APM views or duplicate commands, uninstall the development VSIX with the identifier `apm-local.apm-package-manager` and keep the version installed from the Visual Studio Marketplace, Open VSX, or [GitHub Releases](https://github.com/aalmada/agent-package-manager-extension/releases).

## The view shows no packages

- **Untrusted workspace:** choose **Manage Workspace Trust**. See [Workspace Trust](security-and-trust.md#workspace-trust).
- **Empty catalog:** add a marketplace. See [Marketplaces](marketplaces.md).
- **Filters:** check the search box for `@` tokens and choose **Clear**.
- **Hidden sections:** open the view's **...** menu, then **Views**, and make sure **Catalog**, **Installed**, and **Updates** are checked.

## Unsupported environments

Browser-only VS Code (such as vscode.dev), browser-only VS Code-based editors, and virtual workspaces are not supported because they cannot run the APM CLI.
