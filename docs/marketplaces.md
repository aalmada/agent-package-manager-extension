# Marketplaces

Marketplaces are package catalogs configured with APM. The **Catalog** section of the [package browser](package-browser.md) lists packages from the marketplaces effective in the selected scope.

APM does not provide a central public directory for discovering marketplaces. Get a repository or catalog source from its maintainer, then register it as a user or project marketplace. This differs from the searchable MCP server registry.

## Manage marketplaces

Marketplaces are configured in two places, and the **Marketplaces** section of the package browser shows both together:

| Scope | Stored in | Applies to |
| --- | --- | --- |
| **Project marketplaces** | The `marketplaces:` list in the workspace folder's root `apm.yml` | Everyone who uses the project. A project marketplace takes precedence over a user marketplace with the same name. |
| **User marketplaces** | APM's user marketplace registry (`apm marketplace add`) | Every project for your user on this local or remote host. |

Open the **Marketplaces** section from any of these places:

| Where | What to do |
| --- | --- |
| Package browser | Choose **Marketplaces** in the section list. |
| APM view | Choose **Add marketplace** when no marketplaces are registered. |
| Command Palette | Run **APM: Manage Marketplaces**. |

When APM has no user marketplaces, the extension attempts to register the default `netfabric/intelligentium` marketplace on GitHub.com as `intelligentium` during its first trusted synchronization, unless it finds a saved retired marketplace setting or a previous synchronization record. It uses GitHub.com even when `GITHUB_HOST` is set. If registration fails, a full refresh, successful CLI setup, or a new session retries it. Once the registry has been seeded or an existing marketplace was found, the extension does not re-add the default if you remove it.

The project group uses the selected workspace folder, or the first workspace folder while the user scope is selected. In a multi-root workspace, use **Project folder** on this page to switch projects. Changing folders refreshes package and marketplace data and may use the network. Changes require a trusted workspace.

![Project and user marketplaces with compact action buttons](images/marketplaces.png)

### Add a marketplace

Choose **Add marketplace** to pick the destination, or **Add project marketplace** or **Add user marketplace** in the respective heading. Then enter the source, the name used in `plugin@name` references, and an optional Git ref.

- A user marketplace runs `apm marketplace add`.
- A project marketplace is added to the root `apm.yml`. The extension edits only the `marketplaces:` list and keeps comments and other fields. If the project has no `apm.yml`, choose **Initialize APM project** first.

### Change, copy, or remove a marketplace

Each row offers icon buttons for these actions. Hover over or focus a button to see its tooltip.

| Action | Project marketplace | User marketplace |
| --- | --- | --- |
| **Change ref** | Updates `ref` in `apm.yml`. | Re-registers the marketplace with the new ref. |
| **Copy to user** / **Copy to project** | Registers it with APM. | Adds it to the project's `apm.yml`. |
| **Show in apm.yml** | Opens `apm.yml` at the declaration. | Not available. |
| **Add authentication** / **Authentication** / **Approve host** | Manages the marketplace repository's credentials. See [Marketplace authentication](#marketplace-authentication). | Same as project. |
| **Check access** | Checks repository access over the network. | Same as project. |
| **Remove** | Removes the declaration from `apm.yml`. | Runs `apm marketplace remove`. |

Removing, and copying over an existing marketplace with the same name, ask for confirmation first. `apm.yml` must have no unsaved changes before the extension edits it. APM 0.39.2 rejects YAML anchors and aliases in `apm.yml`; expand them into ordinary values first. A user marketplace registered with a custom catalog path cannot be copied to a project, because `apm.yml` cannot declare that path.

Rows show these labels:

- **From ~/.apm/apm.yml**: `apm install -g` registered the marketplace from your user manifest. If you remove it, the next `apm install -g` registers it again unless you also remove it from `~/.apm/apm.yml`.
- **Overridden in this project**: the project's `apm.yml` declares a marketplace with the same name, so project commands use the project's source.
- **Saved account: _name_** or **Saved token**: the extension has a repository binding. This is not proof of current access.
- **Host not approved**: the source is on an HTTPS host the extension does not know yet.

### Marketplace authentication

Credentials for a private marketplace are managed on the same page. Labels come from saved bindings only; the page never checks access or prompts while loading.

| Row action | Shown when | Choices |
| --- | --- | --- |
| **Add authentication** | The repository has no saved credentials. Public repositories and your signed-in GitHub accounts may already work. | **Connect GitHub account** (GitHub only), **Add repository token** |
| **Authentication** | An account or token is saved. | The same choices, plus **Remove saved authentication** |
| **Approve host** | The source is on an unapproved host. | Choose the provider (`github`, `gitlab`, or `azure`) for that HTTPS origin, then add credentials. |

Local paths and `marketplace.json` URLs have no row action: APM reads them without repository authentication. **Repository accounts** in the page header opens the general menu of **APM: Manage Repository Accounts**, where you can also review or revoke approved custom hosts. See [Private repositories](private-repositories.md) for how accounts and tokens are verified and stored.

An unapproved host shows **APM authentication**: APM can still use its Git/SSH authentication. **Approve host** is optional for APM operations and enables extension-managed metadata access only for GitHub, GitLab, or Azure DevOps-compatible hosts. Generic Git servers do not need to impersonate one of these providers to work with APM. Package installs involving GitLab or Azure DevOps use APM's authentication, not the extension's saved tokens.

Each supported repository row shows its provider and repository. Choose **Check access** on an approved repository to test access using anonymous access or available repository credentials, without prompting for sign-in or changing saved bindings. The row then shows the time and identity used for the last successful check in this extension session; authentication changes clear it. A past check is not proof of current access. This network check verifies repository API access, not the catalog, ref, or APM's own credential fallback. Approve an unknown host first.

### Source formats

| Format | Example |
| --- | --- |
| GitHub shorthand | `owner/repo` |
| Shorthand on another host | `host/owner/repo` |
| Git HTTPS or SSH URL | `https://github.com/owner/repo.git`, `git@github.com:owner/repo.git` |
| `marketplace.json` URL | `https://example.com/marketplace.json` |
| Local path | `/path/to/marketplace`, `~/marketplaces/team` |

- `marketplace.json` URLs do not take a ref.
- Project marketplaces must use an absolute or `~/` local path; APM rejects relative paths in `apm.yml`. For user marketplaces, a relative path is resolved against the workspace folder used for the action: the selected project, or the first workspace folder when user scope is selected. Without an open workspace folder, use an absolute or `~/` path.
- Do not put credentials in URLs; SSH usernames are allowed. Use [private repository authentication](private-repositories.md) instead.

Package details follow APM's routing for hostless plugin sources in a catalog: `owner/repo` naming the catalog's own repository uses the catalog's host, and any other `owner/repo` uses `GITHUB_HOST` (GitHub.com when unset). Explicit hosts are kept. Approve a custom host before its details can load.

For Remote Development, Git credentials and local marketplace paths must be available on the remote host.

For remote project catalogs, the extension reads APM's identity-scoped cache and never substitutes a same-named user catalog. Packages can appear after APM loads the project catalog during an install or update. User installations use the user marketplace even when a project overrides its name.

For SSH and other Git-backed project catalogs, APM may cache multiple revisions without recording which one belongs to a mutable ref. If the extension cannot identify the checkout, pin the marketplace ref to a commit SHA.

If the project's marketplace declarations are invalid, the **Marketplaces** page shows the error and the project's catalog is unavailable until `apm.yml` is fixed. User marketplaces and user installations can still refresh.

### The retired `apm.marketplaces` setting

Earlier versions mirrored user marketplaces into `apm.marketplaces` and used the older `apm.marketplaceEntries` setting. The extension checks for a saved user value only to avoid automatically adding the default; it does not apply or modify those settings or change your registry from them. A previous synchronization record also prevents reseeding. If neither a saved setting nor a record remains, such as in a new profile, the extension cannot detect earlier choices and may add the default. You can delete the retired settings from `settings.json` after synchronization.

## Browse one marketplace

To show packages from a single marketplace, open the filter (funnel) menu and choose **Marketplace** > **Choose Marketplace...**, or type `@marketplace:<name>` in the search box. Choose **All Marketplaces** to clear the filter. To group the catalog by marketplace, choose **Sort By** > **Marketplace**.

## Check marketplace health

**APM: Check Marketplace Health** runs read-only marketplace reports. Run it from the Command Palette or from **More APM Actions** in the view's **...** menu. A trusted workspace is required; registered-marketplace reports also work without an open folder.

| Report | What it does |
| --- | --- |
| **Check authored marketplace entries (network)** | Resolves entries in the project's authored marketplace. |
| **Check authored marketplace entries (offline)** | Validates the authored marketplace schema and cached refs without network access. |
| **Show outdated authored marketplace packages (network)** | Looks for available upgrades to authored entries. |
| **Show outdated authored marketplace packages (offline)** | Uses cached refs only. |
| **Show outdated authored packages including prereleases (network)** | Includes prerelease upgrades in the report. |
| **Validate a user-registered marketplace (network)** | Checks the structure and plugin schema of a marketplace from the user registry. |
| **Audit user-registered marketplace dependencies (network)** | Checks whether plugin dependencies resolve through a marketplace from the user registry. |
| **Strict audit of user-registered marketplace dependencies** | Also fails for bypasses, fetch errors, or no verified plugins. |

Authoring checks use the project selected when the command opens, or ask you to choose one if the current scope is user. They need an authored `marketplace:` block in `apm.yml` or a legacy `marketplace.yml`; a consumer `marketplaces:` list is not enough. Validation and audit use the selected user-registered source, even when a project declares a different marketplace with the same name. They read the registry from `APM_HOME` when set, otherwise from `~/.apm`; use an absolute, relative, or current-user `~` path for `APM_HOME`. Project-only marketplaces are not available for these reports. Network and offline variants are labeled separately. Reports open in read-only documents. A report that exits with a nonzero code still opens, together with a warning notification, so you can review the findings.

## Private marketplaces

A marketplace in a private repository needs repository access. Add it from the marketplace's row; see [Marketplace authentication](#marketplace-authentication) and [Private repositories](private-repositories.md). A misleading **No marketplace.json found** error usually means access is missing; see [Troubleshooting](troubleshooting.md#no-marketplacejson-found).
