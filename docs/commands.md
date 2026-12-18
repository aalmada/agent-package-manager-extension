# Commands

Every extension command starts with **APM:** in the Command Palette (**View** > **Command Palette**, or `Ctrl+Shift+P` / `Cmd+Shift+P`). Many commands are also available from the APM view, context menus, the editor title bar, or **More APM Actions**. This page lists where to find each one.

## Command output

APM commands use a consistent read-only result view with a summary, status, scope, command, parsed tables or JSON, diagnostics, and separate stdout and stderr in an expandable redacted-output section. Package actions and other specialized views also offer **Open full result** after completion.

Long-running captured commands show cancellable progress in the current view or a notification. Progress includes elapsed time and the latest redacted APM output line when available; the APM output channel retains the full live stream. Interactive commands and project scripts remain in a dedicated VS Code terminal, while audits, dependency trees, targets, and MCP discovery retain their specialized views.

Concise notifications report the outcome without duplicating multiline CLI output. Failed and cancelled commands preserve their captured result before showing an error. User-invoked output is treated as redacted because APM credentials and prompted secret values are never displayed.

The extension exposes curated controls rather than arbitrary APM flags. It keeps output format, CI mode, output-file routing, and package installation transport handled by the workflow. Experimental external scanners, raw compiler cleanup modes, executable-trust bypasses, and registry credentials remain CLI or configuration concerns until they have a dedicated, safe editor workflow. Useful read-only and reproducibility controls such as policy refresh, strict marketplace audits, prereleases, outdated concurrency, and SBOM timestamps are available in their focused commands.

APM result previews are read-only editor tabs managed by the extension, so they do not expose an unnecessary source-document action. They use editor-title actions instead of adding commands to the Command Palette:

- **Show APM Output** opens the full output channel.
- **Copy Result** copies the rendered, redacted result.
- **Copy APM Command** is available when the result recorded a command.
- **Rerun Command** is available only for explicitly supported read-only workflows. Mutating commands never gain a one-click replay action.

## Command Palette commands

"Trusted" means the command appears only in a trusted workspace. "Folder" means it also needs an open workspace folder.

### Packages and setup

| Command | What it does | Also available from | Shown when |
| --- | --- | --- | --- |
| **APM: Install Package** | Install a catalog package or a package source. See [Install a package](managing-packages.md#install-a-package). | **Install a package** in the APM view | Always |
| **APM: Install Development Dependency** | Preview or install a catalog package or source in `devDependencies`. See [Install a development dependency](managing-packages.md#install-a-development-dependency). | **Install as dev…** on package pages; More APM Actions | Always |
| **APM: Restore Dependencies** | Install all dependencies declared in a chosen manifest. See [Restore declared dependencies](managing-packages.md#restore-declared-dependencies). | **Install declared servers** on the MCP servers page; More APM Actions | Trusted |
| **APM: Restore Dependencies (Frozen)** | Restore only if the lockfile matches the chosen manifest. | More APM Actions | Trusted |
| **APM: Open Package Browser** | Browse packages in a large window. See [Package browser window](package-browser.md#package-browser-window). | **Open Package Browser** in the APM view toolbar | Always |
| **APM: Manage Marketplaces** | Open the package browser on **Marketplaces** to add, change, copy, or remove project and user marketplaces. See [Marketplaces](marketplaces.md#manage-marketplaces). | **Add marketplace** in the APM view; **Marketplaces** in the package browser; More APM Actions | Always; changes require a trusted workspace |
| **APM: Install or Upgrade CLI** | Install or upgrade the APM CLI. See [Set up the APM CLI](getting-started.md#set-up-the-apm-cli). | **Install APM CLI** in the APM view; **Update APM** in compatibility notifications | Always |
| **APM: Get Started** | Open the **Get Started with APM** walkthrough. See [Walkthrough](getting-started.md#walkthrough). | **Welcome** > **Walkthroughs**; More APM Actions | Always |
| **APM: Run Doctor** | Run `apm doctor` and open the health check in a read-only document. | **Run Doctor** in error notifications | Trusted |
| **APM: Sign in to GitHub** | Authorize a GitHub account through VS Code Accounts. See [Private repositories](private-repositories.md). | Authentication error notifications | Always |
| **APM: Manage MCP Servers** | Open the package browser on **MCP servers** to add, remove, or inspect project and user MCP servers. See [Manage MCP servers](mcp-servers.md#manage-mcp-servers). | **MCP servers** in the package browser; More APM Actions | Always; changes require a trusted workspace |
| **APM: Manage Repository Accounts** | Connect accounts, add tokens, approve hosts, or remove repository credentials. | Authentication error notifications, **Repository accounts** on the package browser's **Marketplaces** page | Always |

### Projects

| Command | What it does | Also available from | Shown when |
| --- | --- | --- | --- |
| **APM: Initialize Project** | Create `apm.yml` in a folder. See [Initialize a project](projects.md#initialize-a-project). | **Initialize APM project** in the APM view; Explorer folder context menu | Trusted, folder |
| **APM: Compile** | Run `apm compile` after confirmation. | `compile` task | Trusted, folder |
| **APM: Preview Compilation** | Open the `apm compile --dry-run` plan in read-only editors. | `apm.yml` editor title | Trusted, folder |
| **APM: Validate Manifest and Primitives** | Run `apm compile --validate`. | `apm.yml` editor title; `apm.yml` Explorer context menu; `validate` task | Trusted, folder |
| **APM: Audit Workspace** | Open a read-only audit report and publish findings to **Problems**. | `apm.yml` Explorer context menu; `audit` task | Trusted, folder |
| **APM: Audit with Options...** | Choose workspace, package, or file scope; policy handling; policy-cache refresh; complete-scan behavior; harmless findings; and drift coverage. | More APM Actions | Trusted, folder |
| **APM: Audit File** | Audit one selected file in the project. | Explorer and editor context menus | Trusted, folder |
| **APM: Strip Hidden Characters...** | Preview then confirm removal of hidden Unicode characters from one file. | Explorer and editor context menus; More APM Actions | Trusted, folder |
| **APM: Run Script** | Pick and run a named manifest script as a task. See [Manifest scripts](projects.md#manifest-scripts). | **Tasks: Run Task** | Trusted, folder; the selected folder must enable `apm.tasks.includeScripts` to run |
| **APM: Manage Lifecycle Workflows** | Inspect, test, run, and trust lifecycle scripts. See [Lifecycle workflows](projects.md#lifecycle-workflows). | More APM Actions | Trusted, folder |

### Dependencies

| Command | What it does | Also available from | Shown when |
| --- | --- | --- | --- |
| **APM: View Dependency Tree** | Open `apm deps tree` for the current scope. See [Dependencies](dependencies.md#view-the-dependency-tree). | **View dependency tree** in dependency mode; **Tree** on the package browser window's **Dependencies** page; More APM Actions | Trusted |
| **APM: Explain Dependency** | Explain why an installed package is present. | **Explain dependency** on package pages; More APM Actions | Trusted |
| **APM: Find File Owner** | Find which package deployed a file. | Explorer and editor context menus; More APM Actions | Trusted, folder |
| **APM: Compare Duplicate Skills** | Compare same-name skill copies found in project and user lockfiles. Shows deployment paths, APM active ownership, package source, and a side-by-side diff. | More APM Actions | Trusted |
| **APM: Dependency Reports** | Check outdated dependencies, or view or save an SBOM. | More APM Actions | Trusted |

### Trust, marketplaces, and MCP

| Command | What it does | Also available from | Shown when |
| --- | --- | --- | --- |
| **APM: Review Executable Trust** | Open policy status, pending approvals, or effective trust decisions. See [Security and trust](security-and-trust.md#executable-trust-and-policy). | More APM Actions | Trusted |
| **APM: Explain Package Policy** | Explain a package's effective policy decision. | **Explain Policy** in error notifications; More APM Actions | Trusted |
| **APM: Manage Executable Trust** | Approve or deny a package's executable primitives. | More APM Actions | Trusted |
| **APM: Check Marketplace Health** | Run marketplace checks, outdated reports, validation, or audits. See [Check marketplace health](marketplaces.md#check-marketplace-health). | More APM Actions | Trusted; authoring checks also require a folder |
| **APM: Discover MCP Servers** | List or search the registry, or open server details, in the package browser. See [Discover MCP servers](mcp-servers.md#discover-mcp-servers). | **Search MCP registry** on the package browser's **MCP servers** page; More APM Actions | Trusted |
| **APM: Add MCP Server** | Add a registry, local command, or remote MCP server to a project or your user manifest. See [Add an MCP server](mcp-servers.md#add-an-mcp-server). | **Add MCP server** on the package browser's **MCP servers** page; More APM Actions | Trusted |
| **APM: More APM Action...** | Open the More APM Actions picker. | **More APM Action...** in the APM view's **...** menu | Trusted |

## More APM Actions

**More APM Actions** groups the less frequent workflows in one searchable picker. Open **More APM Action...** from the **...** menu at the top right of the APM view, or run **APM: More APM Action...** from the Command Palette. It contains:

- **Audit with Options** and **Strip Hidden Characters**.
- **Dependency Reports**, **Compare Duplicate Skills**, **View Dependency Tree**, **Explain Dependency**, and **Find File Owner**.
- **Restore Dependencies** and **Restore Dependencies (Frozen)**.
- **Install Development Dependency**.
- **Review Executable Trust**, **Manage Executable Trust**, and **Explain Package Policy**.
- **Manage Marketplaces** and **Check Marketplace Health**.
- **Discover MCP Servers**, **Add MCP Server**, and **Manage MCP Servers**.
- **Manage Lifecycle Workflows**.
- **Get Started**, which opens the walkthrough.

**Find File Owner** and **Manage Lifecycle Workflows** appear only when a workspace folder is open. User-level trust and registered-marketplace reports remain available without one.

## Commands outside the Command Palette

Some commands appear only where they make sense:

| Command | Where to find it |
| --- | --- |
| **APM: Refresh** | The refresh button in the APM view toolbar. |
| **Settings** | The APM view's **...** menu. |
| **Views** > **Catalog**, **Installed**, **Updates** | The APM view's **...** menu. |
| Filters: **Installed**, **Updates**, **Dependencies**, **Scope**, **Marketplace**, **Sort By** | The filter (funnel) button next to the search box. |
| **APM: Show Output** | **Show Output** or **Show APM Output** in notifications and the CLI setup message. You can also open **View** > **Output** and select **APM**. |
| **APM: Explain Deployment Targets** | **Show Targets** in error notifications about targets. See [Deployment targets](projects.md#deployment-targets). |

## Keyboard shortcuts

The extension contributes no default keyboard shortcuts. To add one, open **Preferences: Open Keyboard Shortcuts**, search for `APM`, and assign a key. Commands hidden from the Command Palette, such as `apm.refresh`, can be bound by ID in `keybindings.json`.
