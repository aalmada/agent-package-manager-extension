# Getting started

This page takes you from installing the extension to installing your first APM package. Each section lists the entry points available for that step, including the APM view, Command Palette, and your editor's settings.

## Requirements

| Editor | Compatibility |
| --- | --- |
| VS Code desktop | Version 1.96 or later. |
| Compatible VS Code-based desktop editor | Compatibility depends on the editor version and supported extension APIs. The project does not publish fork-specific version guarantees; check your editor's extension registry for availability. |
| Browser-only editor or virtual workspace | Not supported because the APM CLI cannot run there. |

- **The APM CLI** on the host where the extension runs. The extension does not bundle the CLI. It targets APM 0.39.2; see [APM version compatibility](troubleshooting.md#apm-version-compatibility).
- **A trusted workspace.** The extension does not run APM or read package sources until the workspace is trusted. See [Workspace Trust](security-and-trust.md#workspace-trust).

## Install the extension

1. In your editor's **Extensions** view, search for **APM - Agent Package Manager** and choose **Install**. The extension is published in two registries:
   - [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=antao-almada.apm-package-manager), used by VS Code.
   - [Open VSX](https://open-vsx.org/extension/antao-almada/apm-package-manager), used by VS Code-based editors such as Cursor, Windsurf, Kiro, and Antigravity. Compatibility depends on the editor and its version.

   If your editor can't reach either registry, download the `.vsix` file from [GitHub Releases](https://github.com/aalmada/agent-package-manager-extension/releases) and run **Extensions: Install from VSIX...**.
2. If you previously installed a development VSIX with the identifier `apm-local.apm-package-manager`, uninstall it first. Otherwise you get duplicate views and commands.

## Walkthrough

The **Get Started with APM** walkthrough covers the steps on this page with action buttons and screenshots. Open it from **Help** > **Welcome** > **Walkthroughs**, by running **APM: Get Started**, or from **More APM Actions**.

| Step | Completes when |
| --- | --- |
| Set up the APM CLI | The extension finds a working APM CLI. Choose **Check existing APM setup** first to detect an already-installed CLI before using the install or upgrade action. |
| Open a project folder | You choose **Open Folder**. Shown only without a workspace folder. |
| Initialize a project | The selected workspace folder has an `apm.yml`. Shown only with a workspace folder. |
| Add marketplaces | You open **Manage Marketplaces**. |
| Install a package | At least one package is installed in the workspace or global scope. |
| Add MCP servers | You open **Manage MCP Servers**, discover servers, or add one. |
| Connect private repositories | You sign in or manage repository accounts. Skip it for public sources. |
| Compile agent instructions | You preview or run compilation. Shown only with a workspace folder. |

Walkthrough buttons run the same commands as the rest of the extension, so they keep Workspace Trust checks and confirmations.

## Open the APM view

Select the **APM** icon in the Activity Bar to open the **Agent Package Manager** view. In an untrusted workspace, the view shows **Manage Workspace Trust** instead of package lists.

The [package browser](package-browser.md) page describes the view in detail.

## Set up the APM CLI

If the extension cannot find the APM CLI, the view shows a setup message instead of package lists.

![The APM view showing that the APM CLI is not available, with Install APM CLI and Show Output buttons](images/missing-cli.png)

| Where | What to do |
| --- | --- |
| APM view | Choose **Install APM CLI**. **Show Output** opens the APM output channel with the detection details. |
| Command Palette | Run **APM: Install or Upgrade CLI**. |
| Settings | Set `apm.executablePath` to the name or full path of an existing APM executable. |
| Terminal | Install APM yourself by following the [APM installation guide](https://microsoft.github.io/apm/getting-started/installation/), then choose **Refresh** in the view. |

The installer offers Homebrew (WinGet on Windows) or Python pip (Python 3.10 or later). When APM is already installed, it also offers `apm self-update` and pipx upgrades. **Show installation guide** opens the APM documentation instead. The installer asks for confirmation, then runs the chosen command in a terminal task.

## Add a marketplace

The catalog lists packages from your user marketplaces, registered with APM, and from the project marketplaces declared in the root `apm.yml`. If APM has no marketplaces yet, the extension registers the default `netfabric/intelligentium` marketplace once, unless it finds a saved retired marketplace setting or a previous synchronization record. If registration fails, fix the CLI or connection and choose **Refresh** to retry. Once registered, the default is not re-added if you remove it.

| Where | What to do |
| --- | --- |
| APM view | Choose **Add marketplace** when the catalog has no marketplaces. |
| Package browser | Choose **Marketplaces** in the section list. |
| Command Palette | Run **APM: Manage Marketplaces**. |

Choose **Add marketplace**, pick **User** or **Project**, and enter the source. See [Marketplaces](marketplaces.md#manage-marketplaces) for the accepted source formats.

## Initialize a project

You can browse the catalog and install packages globally without a project. To install packages into the current workspace, it needs an `apm.yml` manifest. When the workspace has none, the view shows **Initialize APM project**.

![The APM view with the Initialize APM project button above the package lists](images/initialize-project.png)

| Where | What to do |
| --- | --- |
| APM view | Choose **Initialize APM project**. |
| Command Palette | Run **APM: Initialize Project**. |
| Explorer | Right-click a folder and choose **APM: Initialize Project**. |

See [Initialize a project](projects.md#initialize-a-project) for the steps.

## Install your first package

1. Select a package in the **Catalog** to open its page.
2. Choose **Install**.
3. Pick a destination: an initialized workspace folder or **Global (user)**.
4. Confirm the notification.

You can also run **APM: Install Package** from the Command Palette and enter a package source directly. See [Managing packages](managing-packages.md#install-a-package).

## Remote Development

The extension runs on the workspace host: the local machine, an SSH host, WSL, or a dev container. The APM CLI, local marketplace paths, and existing Git and SSH credentials must be available on that host. `apm.executablePath` can be set per remote in Remote Settings.

## Next steps

- [Package browser](package-browser.md): search, filter, and inspect packages.
- [Managing packages](managing-packages.md): install, preview, update, uninstall, and audit.
- [Private repositories](private-repositories.md): connect accounts and tokens.
