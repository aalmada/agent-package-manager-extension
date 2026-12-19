# Managing packages

Install, preview, update, uninstall, and audit APM packages from a package page or the Command Palette. APM resolves and changes packages; the extension collects your choices, asks for confirmation, and shows the results.

## Choose a destination

Packages can be installed in two scopes:

- **Project**: an initialized workspace folder with an `apm.yml` manifest. [Initialize a project](projects.md#initialize-a-project) first if the folder has none.
- **User**: your user-level APM installation, available without a workspace manifest.

Every install, install preview, and [MCP server installation](mcp-servers.md#add-an-mcp-server) asks for a destination first. The picker defaults to an initialized workspace when one is available, and to **User** otherwise. The view's scope filter does not choose the destination. Package choices and details use the destination's marketplaces, including any project overrides.

A package installed in both scopes appears as two separate entries, each with its own version, status, and actions. Once an operation starts, it keeps the scope it started with.

## Install a package

| Where | What to do |
| --- | --- |
| Package page | Select a catalog package, then choose **Install**. |
| APM view | Select **Install plugin** in the **Installed** header, or choose **Install a package** when the list is empty. |
| Package browser window | Select **Install plugin** on the **Installed** page, or select the install button on the **Project packages** or **User packages** group to install directly into that scope. |
| Command Palette | Run **APM: Install Package**. |

**APM: Install Package** asks for:

1. The destination.
2. A catalog package, or **Enter plugin or package source...** to type a source such as `owner/repository` or `package@marketplace`.
3. Confirmation.

When installation finishes, choose **Open Package** in the notification to open the package page.

APM validates source formats, including repositories hosted outside GitHub. If it rejects a Git URL with an embedded subpath, the notification explains how to declare `git:`, `path:`, and `ref:` separately in `apm.yml`, or use APM-supported host-qualified shorthand. **Show APM Output** preserves the CLI's original diagnostic and examples. The extension does not guess the branch or rewrite your source.

To install a package that is already installed in one scope into another, choose **Install in…** on its page. Select a **Project** or **User** installation badge to switch between existing installations; hover over a badge to see its installed version.

Installs leave target selection to APM and the project's `apm.yml`; the extension does not pass target overrides. To change the default targets, see [Deployment targets](projects.md#deployment-targets).

### Add an Install in VS Code link

On a package page, choose **Copy Install Link** and select an editor URI, a Markdown link, or a Markdown badge. Package authors can also construct an install URI directly:

```text
vscode://antao-almada.apm-package-manager/install?package=owner%2Frepository
```

URL-encode the complete package reference as the `package` value. For example, encode `/` as `%2F` and `#` as `%23`. Use only the `package` parameter. References containing `&`, URL credentials, or control characters are not supported in install links.

The copied URI uses the current editor's scheme. It opens the install flow with the reference prefilled; users still choose a destination and confirm before APM installs anything. Links require the APM extension, and an untrusted workspace shows Workspace Trust guidance. URI schemes are editor-specific, such as `vscode` or `vscode-insiders`.

For clickable links in GitHub READMEs, wrap the install URI in the `vscode.dev` redirect:

```markdown
[Install in VS Code](https://vscode.dev/redirect?url=vscode%3A%2F%2Fantao-almada.apm-package-manager%2Finstall%3Fpackage%3Downer%252Frepository)
```

The redirect's `url` parameter encodes the complete install URI, including the already-encoded package reference.

The **Markdown link** and **Markdown badge** formats are ready to paste into a GitHub README. The badge uses Shields.io to render an **Install with APM** button and links through `vscode.dev` to the same install flow.

## Install a development dependency

| Where | What to do |
| --- | --- |
| Package page | Choose **Install as dev…**. |
| Command Palette | Run **APM: Install Development Dependency** and choose a catalog package or enter a source. |
| More APM Actions | Choose **Install Development Dependency**. |

Choose a destination, then choose **Preview development dependency** or **Install development dependency** and select a version or ref. The extension runs `apm install --dev` in that scope. APM writes the package to `devDependencies` and may move an existing declaration there from `dependencies`; review the confirmation before installing. A preview from a package page can be applied with **Review and apply preview options**, retaining the destination, version, and `--dev`. A Command Palette preview opens a read-only report.

## Restore declared dependencies

| Where | What to do |
| --- | --- |
| Command Palette | Run **APM: Restore Dependencies** or **APM: Restore Dependencies (Frozen)**. |
| More APM Actions | Choose **Restore Dependencies** or **Restore Dependencies (Frozen)**. |
| Package browser | On **MCP servers**, choose **Install declared servers** for the project or user group. |

Choose a project or user manifest independently of the view's scope filter, then confirm. Normal restore runs `apm install --no-frozen`; frozen restore runs `apm install --frozen` and fails if the lockfile is missing or out of sync. User restore also uses `--global`. Both may download dependencies, change deployed files and agent configurations, and execute trusted lifecycle scripts. The result opens in a read-only document.

After upgrading to APM 0.39.4, run a normal restore once to re-render sibling-skill links; otherwise APM may report them as audit drift.

## Choose a version

- **Install version…** on a package that is not installed, or **Change version…** on an installed package, opens a version picker.
- **Install as dev…** also opens the picker after you choose whether to preview or install.
- The picker lists tags and branches reported by `apm view <package> versions`. Choose **Default** for the version pinned by the marketplace (or the default branch), or **Enter a ref…** to type a tag, branch, or commit SHA.

Listing versions can access the network using your configured repository authentication. If the lookup fails, the picker still offers **Default** and manual ref entry; review **APM** output for the diagnostic.

## Preview changes

Preview an operation before changing files. Previews run APM with `--dry-run` and show the plan on the package page.

![A package page showing a successful installation preview and the Review and apply preview options button](images/install-preview.png)

| Button | Previews |
| --- | --- |
| **Preview install** | Installing the default version. |
| **Preview version…** | Installing a version or ref you pick. |
| **Preview update** | Updating an outdated installation. |

After a successful preview, **Review and apply preview options** runs the same operation without `--dry-run`. It still asks for confirmation.

APM's dry-run output is a plan, not a file-by-file diff. Offline plans can be incomplete, and resolution can change before you apply them.

## Update packages

| Where | What to do |
| --- | --- |
| Package page | Choose **Update**. It appears when an update is available. |
| APM view | Choose **Update All** in **Updates**, or open an outdated package to update it individually. |
| Package browser window | On the **Updates** page, select the update button on the **Project updates** or **User updates** group to update only that scope. |

**Update All** in the APM view runs `apm update` once in each scope that has an available update. APM refreshes all dependencies in each affected scope, not just package rows left after text filtering. Use `@scope:project` or `@scope:user` to limit which scopes are updated. In the package browser window, each group's update button updates only its own scope. The confirmation lists the affected scopes.

Packages pinned to a tag move to the latest tag reported by APM. The extension runs `apm install <package>#<tag>` to change the manifest pin. Other packages use `apm update` with the canonical lockfile identity, which can differ in casing from the installed directory. **Preview update** uses the same package identity as **Update**.

After updating, the extension checks the refreshed package status, including every affected package in **Update All**. It reports an unverified or still-outdated result instead of assuming that a successful exit means the package was upgraded.

When APM reports a deployed-file collision that `--force` can resolve, the error notification offers **Force Update**. Choosing it retries the update in the same scope with `--force`, after a separate confirmation. APM may overwrite locally-authored files and deploy despite critical security findings, so use this only when you accept those risks. **Force Update** does not bypass APM's local materialization-evidence checks. If command output reports invalid or untrustworthy evidence, follow APM's recovery instructions in the output; preserve local edits and repair the invalid receipt as directed before retrying.

## Uninstall a package

Choose **Uninstall** on the package page. The package is removed from the scope shown on the page only.

## Confirmations and progress

Install, update (including **Update All**), and uninstall ask for confirmation in a non-modal notification. The message names the scope, the execution host, and the risk: APM may write manifests and deployed files or run package scripts. Choose the matching action to proceed; dismissing the notification makes no changes. A **Force Update** retry has a separate confirmation that warns it may overwrite local files and deploy despite critical security findings.

While an action runs, VS Code reports progress with elapsed time and the latest redacted APM output line when available; the package page shows a **Cancel** button. When it finishes, the page shows a summary, any audit findings, and recent output. Choose **Open full result** for the normalized command, scope, exit code, diagnostics, and separate stdout and stderr. The live stream remains in the **APM** output channel.

## MCP server values

If a package configures an MCP server that needs a value, such as an API key, your editor asks for it in an input box. Answers are hidden as you type, and verbatim echoes are redacted from captured output. Values already set as environment variables are used without asking.

For Gemini and Codex with APM 0.39.4, make referenced variables available when starting the harness. See [Environment references](mcp-servers.md#environment-references-in-apm-0394).

## Audit a package

Choose **Audit** on the page of a package installed in a workspace. APM audits scan a project, so user installations cannot be audited.

![A package page showing an audit summary with critical and warning findings and Open finding buttons](images/package-audit.png)

- The summary counts scanned files and findings by severity.
- **Scan coverage** states whether the scan was complete and lists incomplete-scan diagnostics separately from findings. Incomplete coverage is never shown as a clean audit.
- Each finding shows its severity, file, message, location, category, and remediation when available. Choose **Open finding** to go to the source.
- Findings inside decoded structured prompts open a read-only decoded document instead of pointing at the wrong physical source line.
- **Recent command output** contains a concise tail of APM's output. **Open full result** preserves the redacted stdout and stderr.

To audit the whole workspace and publish findings to the **Problems** panel, see [Audit the workspace](projects.md#audit-the-workspace).

## Other package actions

- **Explain dependency** shows why APM installed the package. See [Explain a dependency](dependencies.md#explain-a-dependency).
- **View project dependencies** or **View user dependencies** switches the view to [dependency mode](dependencies.md#browse-dependencies).
