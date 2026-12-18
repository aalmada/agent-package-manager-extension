# Changelog

## 0.13.0

- Normalize captured APM command results with structured status, scope, command, diagnostics, and separate stdout/stderr, while preserving specialized package, audit, dependency, MCP, and terminal experiences.
- Add cancellable progress and bounded audit tasks, plus focused audit controls for CI policy enforcement, package/file scope, reduced coverage, and hidden-character remediation.
- Add duplicate skill comparison across project and user inventories, with provenance, active-owner metadata, file opening, and VS Code side-by-side diffs.
- Improve report safety and reliability for malformed output, cancellation, timeouts, zero-exit execution failures, symlink changes, and marketplace or MCP postconditions.

## 0.12.4

- Remove the redundant scope filter from the package browser modal while preserving separate Project and User listings.
- Normalize package, marketplace, and MCP scope terminology to **Project** and **User**, with migration support for existing scope filters.

## 0.12.3

- Recover private marketplace authentication across GitHub and other Git transports, including organization authorization, expired retries, and pending marketplace registration.
- Preserve repository credentials and installation state during sign-in retries, extension-host restarts, and concurrent repository access.

## 0.12.2

- Match GitHub repository credentials case-insensitively and reconcile legacy case-variant bindings safely.
- Recover authentication binding state after extension-host crashes and serialize cross-window credential changes.
- Preserve saved credentials during stale selections, partial cleanup failures, and concurrent reconnect or disconnect operations.

## 0.12.1

- Add a product website with screenshots and VSIX downloads, and link to it from the extension.
- Clarify documentation on editor compatibility, installation, marketplace registration, and APM version requirements.

## 0.12.0

- Add a **Get Started with APM** walkthrough covering CLI setup, projects, packages, MCP servers, private repositories, and compilation.
- Search the MCP registry and inspect server details inside the package browser, with pagination, local filters, declaration indicators, and retry actions.
- Warn when the configured MCP registry changes and prevent stale search or details from being used to add servers.
- Improve global policy reports, marketplace health reports, lifecycle testing, and folder-scoping for scripts and project actions.
- Offer Workspace Trust guidance for restricted-workspace errors and keep **More APM Actions** relevant to the open workspace.

## 0.11.1

- Publish the validated extension package to GitHub Releases and Open VSX as well as the VS Code Marketplace.

## 0.11.0

- Add confirmed normal and frozen dependency restore workflows, and support development-dependency installation and previews.
- Add workspace selectors to the Marketplaces and MCP servers pages, and support version pins when installing MCP servers from the registry.
- Improve marketplace source resolution and authentication for subdirectories, cross-repository sources, and GitHub Enterprise hosts.
- Show unknown MCP installation state when lockfile data cannot be interpreted.
- Recognize ASCII dependency trees and add tooltips to package-detail actions.

## 0.10.0

- Update the APM CLI compatibility baseline and command contract to 0.39.2.
- Manage project and user marketplaces together in the package browser instead of the `apm.marketplaces` setting. Add, copy, remove, and change refs with compact icon actions; keep `netfabric/intelligentium` as the default marketplace.
- Manage marketplace authentication and approved repository hosts from the same page, and explicitly check repository access without changing saved credentials.
- Explain catalog failures with contextual reports and recovery actions that retain the original project in multi-root workspaces.
- Keep marketplace credentials, catalog versions, and installation badges aligned with their project or user scope.
- Check the latest stable APM release weekly and open a follow-up issue if the compatibility canary fails.
- Update development tooling to address minimatch and cross-spawn vulnerabilities.

## 0.9.0

- Add an **Install plugin** button with a hollow plug icon to the Installed section and package browser page, including direct-source installation.
- Show cached catalogs and individual package refresh results progressively while preserving search focus.
- Explain Git subpath errors reported by APM without restricting accepted source formats in the extension.
- Rename **APM: More APM Actions** to **More APM Action...**.
- Exclude local analysis caches from extension packages.

## 0.8.0

- Update development dependencies, including VS Code and Node.js type definitions.

## 0.7.1

- Reuse a single package-details tab across packages and scopes, with an APM title and transparent icon.
- Remove the **Close All APM Tabs** command.

## 0.7.0

- Add local IntelliSense, field documentation, and live structural validation for manually edited `apm.yml` and `apm.lock.yaml`, including nested fields and value suggestions.

## 0.6.0

- Show available package updates as color-coded Patch, Minor, or Major changes.
- Offer a confirmed **Force Update** retry for file collisions that APM can resolve, while keeping invalid local materialization evidence on APM's explicit recovery path.

## 0.5.2

- Fix duplicate Installed and Updates entries when GitHub repository casing differs between the lockfile and installed directory, while preserving case-sensitive package subpaths.
- Use canonical lockfile identities for updates and update previews so mixed-case installed paths do not cause package-not-found errors.

## 0.5.1

- Replace the package browser window's filter menu with a left filter panel containing **Order by**, **Scope**, and **Marketplace** radio groups, plus a workspace selector in multi-root workspaces. The panel stays synchronized with the search box, and ordering is disabled while viewing a dependency tree.

## 0.5.0

- Add a large package browser window, opened from the **Open Package Browser** icon in the view toolbar or **APM: Open Package Browser**, with Catalog, Installed, Updates, and Dependencies pages, full package descriptions, and in-place package details.
- Browse dependencies in the window as a list of direct and transitive packages, or load an interactive, keyboard-accessible dependency tree for the workspace or global scope. The tree runs `apm deps tree` only when you choose **Load dependency tree** or **Reload**, and can be opened as text.
- Show which packages require each transitive dependency on package cards, the **Transitive** badge tooltip, and the package page.

## 0.4.4

- List the extension in the Marketplace AI category.

## 0.4.3

- Use the same compact scope and status badges in Catalog, Installed, Updates, and package details, without repeating the workspace name.
- Match packages installed directly from a Git repository to their catalog entries, so Catalog shows their installation badges and every list opens the same package page.
- Show the marketplace alias currently registered with APM everywhere, including custom `name=` aliases, aliases renamed after installation, and packages installed directly from Git. Marketplace search, filter, and sort use the same name.
- Render all badges with one borderless style.

## 0.4.2

- Expand the user guide into topic pages with screenshots, covering the APM view, command, context menu, settings, and task entry points for each operation.
- Show the package browser in the Marketplace overview and describe the different ways to run operations.

## 0.4.1

- Fix discovery of installed private packages and exclude synthetic local entries from repository account selection.
- Reduce refresh and authentication overhead, show catalog update results sooner, and match APM update results case-insensitively.
- Simplify the Marketplace overview and link to the detailed user guide and introductory post.

## 0.4.0

- Add dependency tree and dependency explanation workflows, executable trust and policy management, and marketplace health checks.
- Add MCP registry discovery and installation, lifecycle workflow management, outdated dependency reports, and CycloneDX/SPDX SBOM export.
- Keep dependency categories within the Installed section and expose APM workflows through the Agent Package Manager view's **More APM Actions** menu.
- Improve dependency scope handling, package navigation, and report access.

## 0.3.0

- Show global and current-workspace installations and updates together, including global packages without a workspace manifest. Distinguish both catalog installation tags and scope-bound entries, and ask for an installation destination before package/version selection or previews.
- Debounce command/file-watcher refreshes and reuse automatic remote marketplace and update checks for five minutes, including failures, to reduce API rate-limit pressure. Explicit refresh and post-mutation update verification remain immediate.
- Reuse read-only repository access probes and authenticate known private metadata requests directly, avoiding repeated anonymous requests while preserving fresh CLI access checks.
- Use verified existing accounts when anonymous repository requests are rate-limited, and show actionable retry guidance when no account can be verified.
- Add repository-specific GitHub account selection and secure token management through **APM: Manage Repository Accounts**.
- Load private package contents and README from GitHub, GitHub Enterprise, GitLab, and Azure DevOps using repository-scoped credentials.
- Route separate marketplace operations to their selected credentials and reject mixed-account resolver operations that require unsupported upstream APM credential routing before starting the CLI.

## 0.2.1

- Default marketplace settings to NetFabric Intelligentium.

## 0.2.0

- Add native project initialization, compilation previews, manifest validation, diagnostics, and APM tasks.
- Reuse task discovery between requests and refresh it when manifests, workspace folders, or script settings change.
- Serialize catalog refreshes with marketplace mutations to avoid concurrent registry writes.
- Collect optional project metadata and deployment targets during initialization.
- Keep search and filters fixed above resizable package sections with saved layouts and item counts.
- Add a native Views menu for section visibility and checkmarks for selected view and filter options.
- Integrate direct and transitive dependency browsing into the package browser.
- Use native progress indicators and non-modal notifications for confirmations, warnings, and errors.
- Add GitHub sign-in integration and refresh package sources when authentication changes.
- Improve package update verification, standalone skill discovery, and package content navigation.
- Replace the generic package icon with a plug-and-spark design.

## 0.1.0

- Browse APM catalogs, installed packages, and updates in a dedicated VS Code view.
- View package contents and documentation, and run package actions from editor tabs.
- Manage marketplaces and supported APM configuration through native VS Code Settings.
- Run APM commands through guided forms, with workspace trust checks and confirmation for changes.
- Protect prompted values and credentials, and block remote README images by default.
