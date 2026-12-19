# APM - Agent Package Manager

[![Validate extension](https://github.com/aalmada/agent-package-manager-extension/actions/workflows/ci.yml/badge.svg)](https://github.com/aalmada/agent-package-manager-extension/actions/workflows/ci.yml)
[![VS Code Marketplace](https://img.shields.io/visual-studio-marketplace/v/antao-almada.apm-package-manager?label=VS%20Code%20Marketplace&logo=visualstudiocode)](https://marketplace.visualstudio.com/items?itemName=antao-almada.apm-package-manager)
[![Open VSX](https://img.shields.io/open-vsx/v/antao-almada/apm-package-manager?label=Open%20VSX)](https://open-vsx.org/extension/antao-almada/apm-package-manager)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

**APM for your editor**

Share a code-review skill across your team's AI coding agents without copying files or asking anyone to switch editors.

Browse agent packages, preview what an install will change, and update your tools without leaving your editor. The extension runs in VS Code and compatible AI-focused forks.

[Agent Package Manager (APM)](https://microsoft.github.io/apm/) is the open-source command-line tool behind those installs. It manages skills, instructions, plugins, and MCP servers as project dependencies, so teammates can install the same versions. APM is harness-agnostic: its [supported tools](https://microsoft.github.io/apm/reference/targets-matrix/) include Cursor, Windsurf, Kiro, Antigravity, GitHub Copilot, Claude Code, Codex, and Gemini CLI.

This extension is independently developed and is not part of the APM project.

[Explore the extension](https://antaoalmada.dev/agent-package-manager-extension/) | [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=antao-almada.apm-package-manager) | [Open VSX](https://open-vsx.org/extension/antao-almada/apm-package-manager) | [Discussions](https://github.com/aalmada/agent-package-manager-extension/discussions)

## Quick start

1. Install **APM - Agent Package Manager** from the VS Code Marketplace or Open VSX.
2. Open a trusted workspace and select the **APM** icon in the Activity Bar.
3. Browse a marketplace, select a package, preview the install, and choose **Project** or **User** as the destination.

<img src="docs/images/package-browser.png" width="340" alt="The APM view listing catalog, installed, and update packages with search and filters">

### See it in action

![Browse packages, inspect installed packages, and open package details in the APM extension](docs/images/apm-demo.gif)

## Highlights

- **Get the APM CLI ready:** install or upgrade it from the extension, or point the extension to an existing executable.
- **Browse and inspect packages:** search and filter marketplace catalogs, then explore package contents and documentation.
- **Install with confidence:** preview changes, select versions, and install packages to a Project or User scope. Update or remove them from the same interface.
- **Share install links:** add an [Install in VS Code link](docs/managing-packages.md#add-an-install-in-vs-code-link) to a package README so users can open a prefilled, confirmed install.
- **See what needs updating:** view installed packages and available updates separately for Project and User scopes.
- **Manage APM projects:** initialize projects, edit `apm.yml` and lockfiles with IntelliSense and local validation, and run project validation, compilation, and audits.
- **Manage sources and access:** configure user and project marketplaces, connect to private repositories, and manage MCP servers.
- **Use security and dependency tools:** inspect dependencies, export SBOMs, manage executable trust, and check marketplace health.

## Work your way

Most operations are available from more than one place:

| Where | What you can do there |
| --- | --- |
| **APM view** | Select the **APM** icon in the Activity Bar to browse and filter packages, or choose **Open Package Browser** in its toolbar for a large window with catalog, installed, update, and dependency pages. Package pages offer install, preview, version, update, uninstall, audit, and dependency actions. |
| **Command Palette** | Run **APM:** commands to install packages, initialize, compile, validate, and audit projects, inspect dependencies, manage trust, and add MCP servers. |
| **Context menus** | Right-click a folder, `apm.yml`, or a deployed file in the Explorer or editor, or use the buttons above an open `apm.yml`. |
| **More APM Actions** | Open the view's **...** menu for one searchable list of dependency, trust, marketplace, MCP, and lifecycle workflows. |
| **Settings** | Configure the CLI path (`apm.executablePath`) and APM configuration such as default targets and the MCP registry. Settings stay synchronized with APM. |
| **Tasks** | Run compile, watch, validate, audit, and opt-in manifest scripts with **Tasks: Run Task**. |

See [Commands](docs/commands.md) and [Settings](docs/settings.md) for the full lists.

## Get started

In your editor's **Extensions** view, search for **APM - Agent Package Manager** and choose **Install**. If installing manually, download a VSIX from [GitHub Releases](https://github.com/aalmada/agent-package-manager-extension/releases) and choose **Extensions: Install from VSIX...**. For a guided tour, run **APM: Get Started** to open the walkthrough.

1. Open a trusted workspace and select the **APM** icon in the Activity Bar.
2. If the APM CLI is unavailable, choose **Install APM CLI**. To upgrade it, run **APM: Install or Upgrade CLI**; to use an existing executable, set `apm.executablePath`.
3. Browse the catalog. To add a user or project marketplace, choose **Add marketplace** in the view or run **APM: Manage Marketplaces**.
4. Select a package and choose **Install**, then pick a Project or User destination and confirm.

To install into a workspace that has no `apm.yml`, first choose **Initialize APM project** in the view or run **APM: Initialize Project**.

See [Getting started](docs/getting-started.md) for a detailed walkthrough.

## Access to private marketplaces and packages

An [APM marketplace](docs/marketplaces.md) is a catalog of packages. A Git repository can host the catalog, the packages it lists, or both. For example, a public catalog can list a skill from a private repository: anyone can browse the listing, but installing the skill requires read access to that repository.

Run **APM: Sign in to GitHub** to connect a GitHub account, or **APM: Manage Repository Accounts** to choose an account or token for a specific repository. The extension stores repository tokens in your editor's secret storage, not in settings or project files. Background refresh never prompts you to sign in. See [Private repositories](docs/private-repositories.md) for SSO requirements and limits on installs that need different credentials.

## Requirements

- **A compatible desktop editor:** VS Code 1.96 or later is the declared baseline. Other VS Code-based editors may work when they support the required extension APIs, but compatibility varies and no fork-specific version guarantees are published. See [editor compatibility](docs/getting-started.md#requirements). For remote workspaces (SSH, WSL, or dev containers), the extension runs on the remote host.
- **APM CLI** must be available on the host where the extension runs. Install or upgrade it from the extension, or configure an existing executable with `apm.executablePath`. The extension targets APM 0.39.2 and checks command compatibility.
- **Workspace Trust** before running APM or reading package sources.

Browser-only editors and virtual workspaces are not supported. Package changes require confirmation; APM handles package resolution and installation.

## Learn more

- [User guide](docs/user-guide.md): every workflow, with UI, command, and settings entry points.
- [Troubleshooting](docs/troubleshooting.md): recovery actions, diagnostics, and common problems.
- [APM, Now with a VS Code Interface | Antão Almada](https://antaoalmada.dev/posts/APM-Now-with-a-VS-Code-Interface/).
- [APM documentation](https://microsoft.github.io/apm/).
- [Report an issue](https://github.com/aalmada/agent-package-manager-extension/issues).
- [Contributing](CONTRIBUTING.md).
- [Discussions](https://github.com/aalmada/agent-package-manager-extension/discussions).
- [Code of conduct](CODE_OF_CONDUCT.md).
- [Security policy and private reporting](SECURITY.md).
