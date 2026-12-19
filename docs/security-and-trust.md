# Security and trust

APM packages can deploy agent instructions, run scripts, and configure tools. The extension requires confirmation for the potentially disruptive actions listed below. This page summarizes those checks, automatic configuration changes, and commands for reviewing and changing executable trust.

## Workspace Trust

The extension requires [Workspace Trust](https://code.visualstudio.com/docs/editing/workspaces/workspace-trust). In an untrusted workspace:

- The view shows **Manage Workspace Trust** instead of package lists.
- APM does not run, package sources are not read, and settings are not synchronized.
- Project, dependency, trust, MCP, and lifecycle commands are hidden from the Command Palette and menus.

## What runs automatically

| Activity | Runs APM | Uses the network |
| --- | --- | --- |
| Refreshing the view | Read-only commands | Marketplace and update checks, reused for five minutes |
| Manifest completion, hover, and links | No | No |
| Task discovery | No | No |
| Settings synchronization and default marketplace | `apm config` commands; one-time default marketplace registration when eligible | Default registration can fetch the marketplace |
| Other marketplace changes | `apm marketplace` commands only after an explicit action; project changes edit `apm.yml` | Adding a user marketplace can fetch it |
| Compile, validate, audit, reports, and package actions | Only after an explicit action | Depends on the action; network reports are labeled |
| Opening an [install link](managing-packages.md#add-an-install-in-vs-code-link) | No; it prefills the install flow, which asks for a destination and confirmation | No |
| MCP server checks | No | An explicit **Check server** sends an unauthenticated HEAD request for remote servers; **Test server** asks for confirmation and can start a process or connect to a server |

**APM: Run Doctor** can make a network probe. It does not install or repair anything.

## Confirmations

These operations ask for confirmation in a non-modal notification. Dismissing the notification makes no changes. Confirmations describe the action and its destination. They cover:

- Installing, updating, and uninstalling packages, including applying a previewed operation.
- Installing an MCP server.
- Testing an MCP server, which can run its local command or connect to its remote URL.
- Initializing and compiling a project, including compile and watch tasks.
- Running a manifest script or lifecycle event, changing lifecycle trust, and adding or replacing a lifecycle block.
- Approving or denying executable primitives.
- Saving an SBOM.
- Installing or upgrading the APM CLI.

Adding a marketplace or changing its ref can modify the registry or project manifest after you provide the requested inputs. Settings synchronization and eligible default marketplace registration run automatically; see [Manage marketplaces](marketplaces.md#manage-marketplaces).

**Retry** in an error notification repeats the original operation in its original scope, and asks for confirmation again.

## Executable trust and policy

APM policy decides whether a package's executable primitives may run. The extension provides three commands, available from the Command Palette and **More APM Actions**.

| Command | What it does |
| --- | --- |
| **APM: Review Executable Trust** | In the current project or user scope, open a read-only report: cached or freshly fetched **Policy status**, **Pending executable approvals**, or **Effective trust decisions**. |
| **APM: Explain Package Policy** | Pick an installed package in the current project or user scope and open its effective policy decision. Error notifications about policy also offer **Explain Policy**. |
| **APM: Manage Executable Trust** | Approve or deny a package's executable primitives. |

**APM: Manage Executable Trust** asks for:

1. The package scope: a project folder or **User**.
2. An installed package in that scope.
3. **Approve executable primitives** or **Deny executable primitives**. A deny takes precedence.
4. Where to store the decision: **Shared project policy** (`apm.yml`, offered for initialized workspaces) or **Personal policy** (`~/.apm/config.json`). The package scope does not change.
5. Confirmation with **Apply Trust Decision**.

## Audits

APM audits scan deployed agent content for security findings. Run them on a single package from its page, or on the whole workspace to publish findings in **Problems**. See [Audit a package](managing-packages.md#audit-a-package) and [Audit the workspace](projects.md#audit-the-workspace). Incomplete scan coverage is always reported, never shown as a clean result.

## Remote images

Package READMEs can reference images on third-party hosts. To avoid contacting those hosts when a package page opens, remote images are blocked by default.

To allow HTTPS images, enable `apm.allowRemoteImages` in Settings on the host where APM runs. Image hosts can then see your network address and that you opened the documentation. Insecure HTTP and protocol-relative images stay blocked.

## Credentials and privacy

- Repository tokens added through the extension are stored in VS Code SecretStorage, not settings, marketplace URLs, or project files. See [Private repositories](private-repositories.md).
- Tokens injected into APM are masked in the **APM** output channel and result documents.
- Logged APM commands mask `--env` and `--header` values and sensitive options such as `--token`, keeping variable and header names readable.
- Values you enter for package MCP servers are hidden as you type, and verbatim echoes are redacted from captured output.
- The extension rejects HTTP userinfo, password-bearing userinfo, and recognized credential query parameters in package sources, marketplace sources, and the MCP registry setting. Keep all credentials out of URLs, including parameters the extension cannot recognize.
- Package pages render README content through a sanitizer with a strict content security policy.
