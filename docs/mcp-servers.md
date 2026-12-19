# MCP servers

APM can install [Model Context Protocol](https://modelcontextprotocol.io/) (MCP) servers from an MCP registry or from definitions in `apm.yml`. The extension lets you see, add, and remove the MCP servers of your project and user manifests, and look up servers in the registry.

## Manage MCP servers

APM declares MCP servers in the `dependencies.mcp` list of an `apm.yml` and configures them for your agents when it installs. The **MCP servers** section of the [package browser](package-browser.md#package-browser-window) shows two groups:

| Group | Declared in | Applies to |
| --- | --- | --- |
| **Project MCP servers** | The root `apm.yml` of the selected workspace folder | Everyone who uses the project |
| **User MCP servers** | Your user manifest, `~/.apm/apm.yml` | Your agents in every project |

Open the **MCP servers** section from any of these places:

| Where | What to do |
| --- | --- |
| Package browser | Choose **MCP servers** in the section list. |
| Command Palette | Run **APM: Manage MCP Servers**. |
| More APM Actions | Choose **Manage MCP Servers**. |

The project group uses the selected workspace folder, or the first workspace folder while the user scope is selected. In a multi-root workspace, use **Project folder** on this page to switch projects; changing folders refreshes package and marketplace data and may use the network. The MCP lists themselves read only local `apm.yml` and `apm.lock.yaml` files and do not query the MCP registry. Changes require a trusted workspace.

![Project and user MCP servers with compact action buttons](images/mcp-servers.png)

Each row shows the server name and badges:

| Badge | Meaning |
| --- | --- |
| **Registry** | Resolved from the configured MCP registry. |
| **Custom registry** | Resolved from a registry declared in `apm.yml`. |
| **Self-defined** | Defined in `apm.yml` with `registry: false`. |
| **From a dependency** | Declared by an installed package, not by this `apm.yml`. |
| **No longer declared** | Still recorded by the last install. Choose **Install declared servers** to remove it from agent configurations. |
| **stdio**, **http**, **sse**, **streamable-http** | The transport. |
| **Dev** | Declared in `devDependencies`. |
| **Not installed** | Declared but not recorded by the last install. Choose **Install declared servers** to configure it. |
| **Status unknown** | The lockfile could not be read or uses an unsupported format. Check `apm.lock.yaml` before relying on installation state. |

Below the name, a row can show the command or URL, the agents it is configured for, the packages that require it, and the names of its environment variables and headers. Their values are never shown.

### Check and test a server

Each server row offers **Check server** and **Test server**. Both require a trusted workspace and run on the extension host, including in SSH, WSL, and dev containers. Results appear on the row until the next refresh.

- **Check server** does not start a server. It checks whether the launcher is available and whether `${NAME}` references in the server's environment and headers are set in the extension host's environment. For a remote server, it sends an unauthenticated `HEAD` request without following redirects. Any HTTP response shows that the endpoint responded, not that MCP or authentication works.
- **Test server** asks for confirmation before starting the configured command or connecting to the URL. It performs the MCP handshake and lists tool names without calling the tools. The test terminates the launcher and its ordinary child processes when finished or cancelled, and times out after 15 seconds. Direct Docker launchers are not supported because container cleanup cannot be guaranteed; do not use wrappers that start containers or other external services. Processes that detach themselves can escape cleanup; on Windows, cleanup can also fail if the launcher exits before its children. Only test servers you trust.

The test does not send configured environment or header values; servers requiring them cannot currently be tested here. A missing command or URL is reported as unknown; install declared servers to obtain the resolved configuration. These checks do not prove that the server works in every agent: harnesses can run on a different host or use different environment variables. In particular, APM 0.39.4 preserves environment references for Gemini and Codex, which must be defined where that harness starts.

### Add an MCP server

| Where | What to do |
| --- | --- |
| **MCP servers** section | Choose **Add MCP server** in the header, or the **+** button of a group. |
| Command Palette | Run **APM: Add MCP Server**. |
| More APM Actions | Choose **Add MCP Server**. |

1. Choose a destination when you did not use a group's **+** button: the selected project, another initialized workspace folder, or **User**. The view's scope filter does not affect this choice.
2. Choose the kind of server and enter its details:

   | Kind | Details | APM command |
   | --- | --- | --- |
   | **From the MCP registry** | The exact registry name and an optional version. Use **Search MCP registry** to find the name. | `apm install --mcp <name> [--mcp-version <version>]` |
   | **Local command (stdio)** | A server name and the command that starts it | `apm install --mcp <name> --transport stdio -- <command>` |
   | **Remote server (HTTP)** | A server name, the URL, and the transport | `apm install --mcp <name> --url <url> [--transport <transport>]` |

3. Review the command in the notification and choose **Add**.

Leave the registry version empty to use APM's latest version. User servers add `--global`. The result opens in a read-only document. Only add servers you trust: a local command runs on your computer whenever an agent starts it. Do not put secrets in commands or URLs; APM saves them in `apm.yml`. To limit accidental exposure, the confirmation, APM Output, and server rows show local commands with option values masked (for example `--port [redacted]`), except after flags such as `-y` that take no value.

If an MCP server needs a value such as an API key, your editor asks for it in a hidden input box. Values already set as environment variables are used without asking. See [MCP server values](managing-packages.md#mcp-server-values).

### Environment references in APM 0.39.4

APM 0.39.4 keeps environment-variable references in Gemini and Codex MCP configurations instead of resolving them at install time. Define the variables in the environment where you start the harness; a value provided only during installation may not be available there.

Codex can forward a referenced server environment variable only when its key and referenced variable have the same name, such as `API_TOKEN: ${API_TOKEN}`. A differently named reference or a reference embedded in text causes APM to skip that server for Codex and show a warning; other targets are unaffected. Correct the declaration and run **Install declared servers** again. See the [APM 0.39.4 release notes](https://github.com/microsoft/apm/releases/tag/v0.39.4).

### Row actions

Each row offers icon buttons. Hover over or focus a button to see its tooltip.

| Action | Available for | What it does |
| --- | --- | --- |
| **Registry details** | Servers from the default or a custom registry | Opens the server's [registry details](#registry-details) in place. Uses the network. |
| **Show in apm.yml** | Declared servers | Opens `apm.yml` at the server entry. |
| **Remove** | Declared servers | After confirmation, removes the entry from `apm.yml`, keeping comments and other fields, then runs `apm install` (or `apm install --global`) so APM removes the server from your agent configurations, and opens the APM output in a read-only document. The install may also install other declared dependencies and execute trusted lifecycle scripts. |

When a group has an `apm.yml`, its heading shows **Install declared servers**, even if no servers remain. Use it after adding, removing, or editing a server in `apm.yml`, including changes to its command, URL, or settings. After confirmation, it runs a [normal dependency restore](managing-packages.md#restore-declared-dependencies) so your agent configurations match `apm.yml`, then opens the APM output in a read-only document. This also installs other declared dependencies and may run trusted lifecycle scripts.

Servers from a dependency are managed by that package; remove or update the package instead. If `apm.yml` has unsaved changes, save or revert it before removing a server.

### Registry details

**Registry details** replaces the list with a page for that server. It shows:

- Where the server is declared, whether it is installed, which package requires it, the names of its settings (never their values), and which registry answered.
- The registry's title, description, status, and version. A warning appears when the registry marks the server deprecated or deleted, or when `apm.yml` pins a version that is not the latest.
- Remote endpoints and packages, with the names of the headers, environment variables, and arguments each needs and whether they are required or secret.
- The README and links to the repository and website, when the registry provides them.

The page reads the registry the same way APM does: a `registry:` URL on the server in `apm.yml` comes first, then `MCP_REGISTRY_URL`, then [`apm.config.mcpRegistryUrl`](#use-a-private-registry), then the public registry. It respects `PROXY_REGISTRY_ONLY`, sends no credentials, and requires a registry that implements the `/v0.1` API. Results are reused for five minutes; choose **Refresh details** to fetch them again. Errors appear on the page and in the APM output.

From the page you can choose **Add to…** to add the same server to another destination, **Show in apm.yml**, **Remove**, or **Open APM report** to run `apm mcp show` and open its report. Choose **Back to MCP servers** (the arrow button) or another section to return to the list; details opened from search results go **Back to search results** instead. Self-defined servers (`registry: false`) have no registry details.

You can also open this page from [registry search](#discover-mcp-servers) results, or from **APM: Discover MCP Servers** by choosing **Show MCP server details** and entering the exact registry name. This works even when the server is not declared in the selected manifest; in that case, **Add to…** remains available while local manifest actions are disabled.

## Discover MCP servers

Choose **Search MCP registry** (the magnifier) in the **MCP servers** section to open the search page and load its first 20 servers. This explicit action uses the network unless the page is cached; the main **MCP servers** page still reads only local data. Enter a server name or keyword and choose **Search** or press Enter; leave the field empty to list servers. Each result shows the server name, latest version, status when it is not active, remote transports, package types, title, and description. Choose **Details** on a result to open its [registry details](#registry-details), review what it needs, and choose **Add to…** from there. Returning from details preserves the search results.

![The package browser showing in-page search results for fictional MCP servers](images/mcp-registry-search.png)

| Control | Result |
| --- | --- |
| **Search** | Queries the registry for the latest version of each matching server, 20 at a time. |
| **Load more** | Fetches the next page of the same search, up to 500 results. |
| **Refresh** | Runs the current search again without reusing cached results. |
| **Open APM report** | Runs `apm mcp search`, or `apm mcp list` for an empty query, and opens its report in a read-only document whose title names the query and registry. Nonzero output is preserved with a warning notification. |
| **Registry settings** | Opens [`apm.config.mcpRegistryUrl`](#use-a-private-registry). |

Search uses the registry APM resolves for the selected workspace folder, or for the user scope when no folder is open: `MCP_REGISTRY_URL`, then `apm.config.mcpRegistryUrl`, then the public registry. It respects `PROXY_REGISTRY_ONLY`, sends anonymous `/v0.1/servers` requests without credentials, and reuses identical pages for five minutes. The page names the registry and when results were retrieved. Choose **Back to MCP servers** or another section to leave it.

Results also mark names declared in the selected project's or user manifest. A declaration can use a different registry or be self-defined; the label does not mean that server is installed.

The result count is the number loaded so far, not a registry-wide total. If the 500-result limit stops pagination, refine the search to find other servers.

Use **Transport** and **Package type** to filter the results already loaded, including package and remote transports. Filtering makes no registry request and does not search unloaded pages; choose **Load more** to include more results.

If a request fails, choose **Retry search** for the first page or **Retry loading more** for a later page. Retrying a later page keeps the results already loaded.

**APM: Discover MCP Servers**, from the Command Palette or **More APM Actions**, opens the same pages after you choose a scope and a query:

| Query | Input | Result |
| --- | --- | --- |
| **List MCP servers (registry/network)** | None | Opens the search page and lists servers. |
| **Search MCP servers (registry/network)** | A keyword or phrase | Opens the search page with its results. |
| **Show MCP server details (registry/network)** | The exact registry name | Opens the in-page registry details. Choose **Open APM report** there to run `apm mcp show`. |

## Use a private registry

By default, APM uses the public MCP registry. To use another registry, choose **MCP registry settings** in the **MCP servers** section or set `apm.config.mcpRegistryUrl` in Settings; leave it empty for the public registry. The setting mirrors APM's `mcp-registry-url` configuration key, and the `MCP_REGISTRY_URL` environment variable overrides it.

Do not put credentials in the registry URL. The extension rejects URLs that contain them; use APM authentication instead.

When you change the setting, the extension waits for it to reach APM's configuration before the next registry lookup. Search results and registry details that are already open and came from a different registry show a warning. **Load more** stays disabled until you search again, and **Add to…** stays disabled until you choose **Refresh details**, so you never add a server from a registry other than the one you reviewed.
