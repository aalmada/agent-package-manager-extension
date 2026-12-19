# Package browser

The **Agent Package Manager** view is the visual home of the extension. Select the **APM** icon in the Activity Bar to open it. It shows the packages in your marketplaces, the packages installed in the current project and for your user, and the updates available for them.

![The Agent Package Manager view with the search box above the Catalog, Installed, and Updates sections](images/package-browser.png)

## Layout

- The search box and filter (funnel) button stay fixed at the top while the lists scroll.
- **Catalog** lists packages from your registered [marketplaces](marketplaces.md).
- **Installed** lists packages installed in the current project and for your user.
- **Updates** lists installed packages that have a newer version.

Each section has a collapsible header with a right-aligned count of the items that match the current search. To resize sections, drag the separators between them, or focus a separator and use the arrow keys. Section sizes and collapsed state are saved.

## View toolbar

The top-right toolbar of the view has:

- **Refresh**: reload packages and check marketplaces and updates now.
- **Open Package Browser** (full-screen icon): browse packages in a large window. See [Package browser window](#package-browser-window).
- The **...** menu:
  - **Views**: show or hide **Catalog**, **Installed**, and **Updates**. Visibility is saved per workspace and is independent of search filters.
  - **Settings**: open the extension's settings in the Settings editor. See [Settings](settings.md).
  - **More APM Action...**: open the **More APM Actions** picker of dependency, trust, marketplace, MCP, and lifecycle workflows. It appears only in trusted workspaces. See [Commands](commands.md#more-apm-actions).

**Refresh** and **Settings** are available only from this toolbar, not from the Command Palette.

## Package browser window

When the side bar is too small to scan many packages, select **Open Package Browser** in the view toolbar, or run **APM: Open Package Browser** from the Command Palette. The browser opens as a large modal window over the editor, similar to the editor's customization windows; use its title bar to maximize or close it, or press `Escape` to close it.

![The package browser window with page navigation and Order by and Marketplace radio groups on the left, and packages in two columns](images/package-browser-window.png)

- The left side lists **Catalog**, **Installed**, **Updates**, and **Dependencies** with the number of matching packages, **Marketplaces** with the number of configured marketplaces, and **MCP servers** with the number of project and user MCP servers. Select one to show it, or use the arrow keys. **Marketplaces** manages project and user marketplaces; see [Marketplaces](marketplaces.md#manage-marketplaces). **MCP servers** manages project and user MCP servers; see [MCP servers](mcp-servers.md#manage-mcp-servers).
- Below the page navigation, **Filters** shows matching **Order by** and **Marketplace** radio-button groups. Select **All marketplaces** to remove that restriction. In multi-root workspaces, **Project folder** selects the current project; it changes the project data rather than filtering package scopes.
- **Order by** offers **Name (A-Z)**, **Name (Z-A)**, and **Marketplace**. Name ordering applies within each group; dependency trees keep APM's order, so the ordering choices are disabled in **Tree**.
- The controls share the same search and `@` tokens as the APM view. Typing a filter updates its selected choice, and **Clear** resets the search, filters, and order. The window uses visible controls instead of a funnel menu; the compact APM view keeps its funnel.
- **Catalog** groups packages by marketplace, in as many columns as fit, with their full descriptions. Packages without a marketplace, such as direct Git installations that no single marketplace lists, appear under **Other sources**.
- **Installed** and **Updates** show separate **Project** and **User** groups, like **Marketplaces** and **MCP servers**. Each group has its own install or update-all button that targets that scope without asking for a destination; **Installed** further groups each scope's packages by marketplace.
- **Dependencies** groups installed packages into direct and transitive dependencies under **List**, and shows each transitive package's **Required by** parents. **Tree** loads APM's dependency tree in the window after you choose **Load dependency tree**. See [Tree in the package browser window](dependencies.md#tree-in-the-package-browser-window).
- Select a package to open its [details](#package-details) in the same window. Select the back arrow (**Back to packages**) to return to the list at the same position.

The filter panel scrolls independently of the package list. At narrow widths, it moves above the list and remains scrollable.

Running the command again shows the open window instead of opening another one. When `workbench.editor.useModal` is `off`, or the host editor does not support modal editors, the browser opens in an editor tab instead.

## Search and filters

Type in the search box to match package names, descriptions, and marketplaces. To narrow the lists, use the APM view's filter (funnel) menu, the package browser window's filter panel, or an `@` token in the search box; the controls insert the same tokens. Combine tokens with text, and choose **Clear** to reset the search. **Installed**, **Updates**, and **Dependencies** are mutually exclusive; choosing one replaces the others.

![The search box filtered with @installed @scope:project, showing only project installations](images/search-filters.png)

| Filter | Funnel menu | Search token |
| --- | --- | --- |
| Installed packages only | **Installed** | `@installed` |
| Packages with updates | **Updates** | `@updates` |
| [Dependency mode](dependencies.md#browse-dependencies) | **Dependencies** | `@dependencies` |
| Project or user scope | **Scope** > **Project** or **User**; **All Scopes** clears it | `@scope:project` or `@scope:user` |
| One marketplace | **Marketplace** > **Choose Marketplace...**; **All Marketplaces** clears it | `@marketplace:<name>` |
| Sort order | **Sort By** > **Name (A-Z)**, **Name (Z-A)**, or **Marketplace** | `@sort:name`, `@sort:name-desc`, or `@sort:marketplace` |

In the funnel menu, choosing the active scope again clears the scope filter; choosing **Project** in a multi-root workspace also asks for the current folder. Scope filters apply to the APM view and its package actions; the package browser window always shows its separate Project and User listings. In the window, **Project folder** changes the current project. Installing always asks for a destination separately unless a listing's action already targets its group.

Existing saved searches that use `@scope:workspace` or `@scope:global` continue to work and are normalized to `@scope:project` or `@scope:user`.

## Badges

Package lists and details pages use the same scope/status badges. An update or update-check status implies the package is installed in that scope, so the scope is never repeated:

| Section | Up to date | Newer version available |
| --- | --- | --- |
| **Catalog** and package details | **Project: Installed**, **User: Installed** | **Project: Minor update**, **User: Minor update** |
| **Installed** | **Project**, **User** | **Project: Minor update**, **User: Minor update** |
| **Updates** | | **Project: Minor update**, **User: Minor update** |

A package installed in both scopes has two badges in **Catalog**, and a separate entry for each scope in **Installed** and **Updates**. When a project overrides a marketplace with a different source, installations are matched against the catalog for their own scope. In the APM view, an active scope filter makes **Catalog** show only the badge for that scope. The package browser window always shows both. Update status is conveyed by text, not an extra border.

For stable SemVer versions, update badges are colored and labeled **Patch update** (blue), **Minor update** (green), or **Major update** (amber) based on the version component that changed. A major update may include incompatible changes, so package details show a warning and recommend reviewing release notes. The label describes only the version bump, not the exact release contents. For `0.x`, pre-release, or unparseable versions, the badge stays **Update available** rather than guessing. The text label remains visible so the meaning does not rely on color alone.

Direct Git installations also appear as installed in **Catalog** when their repository and package subdirectory match a catalog entry. Matching does not rely on the package name alone. If exactly one marketplace lists that source, **Installed**, **Updates**, and package details show that marketplace name instead of the repository, and marketplace search, filter, and sort include the package. A source listed by several marketplaces keeps its repository label.

Marketplace labels always use the alias currently registered with APM, including a custom `name=` alias. If a package was installed through a marketplace alias that has since been renamed, it shows the new alias when exactly one marketplace lists its source. A different-case spelling of the alias also shows as the registered name. Updates and other operations still use the source or marketplace name recorded when the package was installed.

On package details pages, select a scope badge to view that installation. The active scope is bold, and hovering a badge shows its installed version. **Project** refers to the current project folder; badges omit the folder name.

The status part of a scope badge can also be:

| Status | Meaning |
| --- | --- |
| **Patch/Minor/Major update (cached)**, or **Update available (cached)** | The update result comes from an earlier check. |
| **Showing saved update status** | The latest update check failed, so the last known result is shown. |
| **Could not check for updates** | APM could not determine the update status. |
| **Version could not be compared** | APM could not compare the installed version with the latest one. |

Other badges:

| Badge | Meaning |
| --- | --- |
| **Transitive** | Installed as a dependency of another package, not declared directly. Hover it to see the packages that require it. |
| **Cached catalog** | Last known entries are shown while the marketplace refreshes, or because its refresh failed. |

The **APM** Activity Bar icon shows a badge with the number of project and user updates, regardless of search filters, plus one when the extension recommends a CLI upgrade. Its tooltip identifies results saved from an earlier check. The badge disappears when there are no updates, the CLI is unavailable, or the workspace is untrusted.

## Refresh and caching

- The view refreshes automatically when project or user manifests and lockfiles, the APM marketplace registry or configuration, extension settings, or accounts change.
- Both the view and package browser window show results progressively: cached catalog entries appear before network refreshes, each marketplace and installation scope appears when ready, and update results arrive independently per scope. Empty lists show a loading message until their data is ready.
- Automatic refreshes reload installed packages locally but reuse remote marketplace and update checks for five minutes, including failed checks. This reduces API rate-limit pressure.
- **Refresh** checks immediately. Changing accounts clears cached remote results, and installing, updating, or uninstalling forces a fresh update check for that scope.
- Refresh progress appears as the editor's native view progress indicator. Repeated refresh warnings are shown once until they change or clear.

Catalog installation badges appear as soon as installed packages are loaded, without waiting for other marketplaces or scopes. Comparing installed and freshly loaded catalog versions supplies the initial update status; APM's `apm outdated` check then refines it during the same refresh. Update checks wait for marketplace refreshes to finish to avoid reading APM's cache while it is being written.

## Package details

Select a package in the APM view to open its page in an editor tab titled **APM: \<package name\>**. Selecting another package or installation scope reuses that tab. In the [package browser window](#package-browser-window), the page opens in the same window instead. Installed packages show their installed version, local contents, and update/uninstall actions regardless of which list you opened them from. Wait for a running package action to finish or cancel it before switching pages.

![A package page with actions, tags, contents, package information, and README](images/package-details.png)

The editor title bar has page-level actions for both the standalone details tab and details opened inside the package browser:

- **Refresh Package Details** reloads the current package page without refreshing every package list.
- **Copy Package Reference** copies the package identity appropriate for the displayed installation or catalog entry.
- **Copy Install Link** copies an editor URI, a GitHub-ready Markdown link, or a Markdown badge for the package.

Package mutations such as install, update, uninstall, and audit remain in the page's **Actions** area, where their scope and confirmation are visible.

The page shows:

- Compact installation badges with the active scope marked, without a separate project-name line. Keyword tags from package metadata use the same badge style.
- Whether the package is a direct or transitive dependency. A transitive package links to the packages that require it; see [See why a package is installed](dependencies.md#see-why-a-package-is-installed).
- **Actions** for the package in that scope. See [Managing packages](managing-packages.md).
- **Contents**: skills, agents, instructions, prompts, Copilot extensions, and other primitives. Items that exist locally open the verified file; items missing from local metadata are listed without a link.
- **Package information**: other metadata from the package manifest and APM, such as author, license, and repository.
- **README** and other available documentation. Remote images are blocked unless you enable `apm.allowRemoteImages`; see [Remote images](security-and-trust.md#remote-images).

For awesome-copilot plugins, APM installs only the plugin's manifest and README. The page resolves the contents declared for the published build from the repository and labels them.

The extension also recognizes standalone skills, skill bundles, and marketplace plugins recorded in the lockfile when the package cache is missing. It verifies deployed files locally, without repository authentication. A manifest entry, stale lock entry, or leftover files alone do not count as installed.

When the same skill name is deployed in multiple project or user locations, run **APM: Compare Duplicate Skills** from the Command Palette or More APM Actions. The report lists each relative and absolute path, owning package, version, source, dependency kind, and APM active-owner state. **Compare Files** opens a VS Code side-by-side diff; **Open Copy** opens one file directly.

The comparison is an on-disk inventory from `apm.lock.yaml`. It does **not** claim which duplicate Copilot or VS Code actually loaded; those products do not expose a verified loaded-copy result through this extension.
