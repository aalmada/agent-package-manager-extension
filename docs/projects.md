# APM projects

An APM project is a workspace folder with an `apm.yml` manifest. This page covers creating a project, editing its manifest, and running project workflows such as compilation, validation, audits, tasks, and lifecycle scripts.

Project workflows require a trusted workspace with an open folder. Context actions accept only a workspace-root folder or its root `apm.yml`; nested and external resources are rejected. Other entry points use the current folder or ask you to choose a project. A running workflow keeps the folder it started with.

## Initialize a project

| Where | What to do |
| --- | --- |
| APM view | Choose **Initialize APM project**. It appears when the current folder has no manifest. |
| Command Palette | Run **APM: Initialize Project**. |
| Explorer | Right-click a workspace-root folder and choose **APM: Initialize Project**. |

The extension asks for each value in a native input box:

1. **Project name** (required). It defaults to the folder name.
2. **Version**, **Description**, and **Author** (optional). Leave a value blank to use APM's default.
3. **Target harnesses**, in a multi-select picker. Leave it empty for APM auto-detection.

A confirmation notification then shows every value. Choose **Run** to create `apm.yml` in the selected folder. No terminal wizard opens, and no nested project is created. If the folder already has a manifest, the extension opens it instead of overwriting it.

## Edit manifests and lockfiles

APM generates and uses `apm.yml` and `apm.lock.yaml`; both can also be edited manually. In a trusted workspace, the extension provides:

- Context-aware IntelliSense for known top-level and nested fields, including package, MCP, and LSP dependencies, compilation options, and resolved lockfile dependencies.
- Value suggestions for targets, transports, compilation modes, and booleans.
- Completion inside quoted values, inline mappings and lists, and partially typed keys or values. Replacing an existing key preserves its colon and value; new mapping and list fields include an indented snippet.
- Hover documentation for known fields.
- Live YAML syntax and local structural validation with error underlines in the editor and entries in **Problems**, including incorrect field types, list entries, supported enum values, and missing manifest identity fields. Empty values underline their field key. Unknown fields remain allowed for forward compatibility.

Press **Ctrl+Space** to request suggestions at the cursor, including inside quoted values.

For `apm.yml`, dependency entries also link to their sources, the `targets` list has a **Select deployment targets** picker, and the editor title bar offers **APM: Validate Manifest and Primitives** and **APM: Preview Compilation**.

The target picker preserves comments and other manifest content. If the file changes while the picker is open, reopen it to apply your selection. APM 0.39.2 rejects YAML anchors and aliases in `apm.yml`; expand them into ordinary values before using APM.

These features work locally on unsaved edits: they never run APM, execute scripts, or make network requests. No additional language server is required. If the Red Hat YAML extension is active, it supplies syntax diagnostics while APM continues its local structural checks.

Manifests without a `$schema` use APM's working-draft format. The extension does not assign a published OpenAPM subset schema, change a project's contract, or claim complete schema validation. An explicit `$schema` stays authoritative; the CLI and the selected schema must agree.

When either file selects an explicit `$schema`, the extension leaves structural validation to that contract and defers completion to the active Red Hat YAML extension, if available. Local checks do not verify remote references, commit availability, hashes, dependency resolution, or deployment consistency. Manual lockfile edits can affect reproducibility and ownership records; review changes carefully.

Manifest-driven features such as LSP declarations, lifecycle definitions, and replacement rules stay managed by APM. Edit the manifest, then run the relevant workflow.

## Compile, preview, and validate

| Workflow | Command Palette | Editor title (`apm.yml`) | Explorer (`apm.yml`) | Task |
| --- | --- | --- | --- | --- |
| Compile | **APM: Compile** | | | `compile` |
| Preview compilation | **APM: Preview Compilation** | Yes | | |
| Validate | **APM: Validate Manifest and Primitives** | Yes | Yes | `validate` |
| Watch and recompile | | | | `watch` |

- **Compile** runs `apm compile` after a confirmation notification, because APM may write files. Preview first to inspect planned changes.
- **Preview compilation** runs `apm compile --dry-run` and opens the plan in read-only editors.
- **Validate** runs `apm compile --validate`. Success shows a notification with **Show Output**; failure shows an error with [recovery actions](troubleshooting.md#recovery-actions).

These commands run with cancellable progress, show the elapsed time and latest redacted output line when available, and log to the **APM** output channel. A completed, failed, or cancelled captured command opens its normalized result document before reporting the outcome. Watch runs only as a [task](#tasks-and-scripts).

## Audit the workspace

| Where | What to do |
| --- | --- |
| Command Palette | Run **APM: Audit Workspace**. |
| Explorer | Right-click `apm.yml` and choose **APM: Audit Workspace**. |
| Tasks | Run the `audit` task, which uses `apm audit --ci`. |

The workspace command runs `apm audit --format json` and opens a read-only report with the result, finding counts, remediation guidance, and scan coverage. It also publishes navigable findings to the **Problems** panel and opens it. Findings in decoded structured prompts open a read-only decoded document instead of a misleading physical line. Incomplete coverage is reported, never as a clean scan. Editing an affected document clears its stale Problems entries; run the audit again for an up-to-date report. The full CLI output remains in the **APM** output channel.

Run **APM: Audit with Options...** from the Command Palette or **More APM Actions** to choose:

- Workspace, whole-project CI/policy gate, installed-package, or file scope.
- Automatic, custom, or skipped policy discovery.
- Fresh policy retrieval instead of the cache.
- Complete scanning after individual checks fail. This is off by default because exhaustive scans can take much longer; enable it only when the initial bounded audit requires every check.
- Harmless findings, equivalent to `--verbose`.
- Skipping the install-replay drift check for a faster but explicitly reduced-coverage audit.

Policy, policy-cache, no-fail-fast, and install-replay drift controls are available only for the explicit **Whole-project CI audit**. Content-only audits for a package or file omit these CI-gate flags because APM does not apply them there. The result records the selected coverage and preserves the complete APM output. Normal workspace, package, file, and task audits use APM's fail-fast default. `--no-fail-fast` is opt-in through the CI audit options.

To inspect a single file from the Command Palette, choose **APM: Audit File**, or use the file's Explorer or editor context menu.

**APM: Strip Hidden Characters...** is a separate mutation. It first runs `apm audit --strip --dry-run` in text mode, because APM 0.39.2 does not allow JSON with strip/dry-run. It opens the preview report, and only after a separate confirmation runs the removal. The confirmation names the file and host; APM preserves emoji and ordinary whitespace.

To audit a single package, use **Audit** on its page; see [Audit a package](managing-packages.md#audit-a-package).

## Deployment targets

Targets decide which coding harnesses receive deployed files.

- **In the project:** set targets when you [initialize the project](#initialize-a-project), or edit `targets` in `apm.yml`.
- **As a default:** set `apm.config.target` in Settings. It applies to `apm install` and `apm update` when neither `--target` nor the manifest sets targets. Leave it empty for auto-detection.
- **Explain targets:** when an operation fails because of targets, the error notification offers **Show Targets**. It lists the targets APM resolves, with their status, source, and deployment folder, and selecting one opens the `targets` entry in `apm.yml`.

Package installs and previews never pass target overrides; they follow the manifest and APM's configuration.

## Tasks and scripts

**Tasks: Run Task** lists APM's `compile`, `watch`, `validate`, and `audit` workflows for each workspace manifest. Task discovery reads manifests only; it never runs APM or makes network requests. No task runs when a folder opens.

To save a task in `.vscode/tasks.json`, use the `apm` task type:

```json
{
  "version": "2.0.0",
  "tasks": [
    {
      "label": "APM: validate",
      "type": "apm",
      "workflow": "validate"
    }
  ]
}
```

Supported `workflow` values are `compile`, `watch`, `validate`, `audit`, and `script`. Built-in workflows stream through a managed task terminal that redacts output. Running `compile` or `watch` asks for confirmation naming the workspace and host; `validate` and `audit` do not. Tasks check CLI capabilities when they run. Watch has no time limit and does not block package actions or settings synchronization.

Audit tasks emit a one-minute heartbeat while APM is silent and stop with an explicit timeout after 30 minutes. Compile, validate, and watch retain their existing unbounded task behavior.

### Manifest scripts

Named scripts in `apm.yml` run project-defined commands, so they are off by default.

1. Enable `apm.tasks.includeScripts` for the project folder in Settings. APM's experimental script support must also be enabled.
2. Run **APM: Run Script** from the Command Palette and pick a script, or run its `script: <name>` task from **Tasks: Run Task**. Saved script tasks also set `"script": "<name>"`.
3. Confirm the run.

**APM: Run Script** appears in the Command Palette when a trusted workspace has a folder. The selected project's setting is checked before a script can run. Interactive scripts run in their own terminal. Script tasks keep their existing environment and Git or SSH authentication; they do not receive the extension's repository credentials.

Stop any task with **Tasks: Terminate Task**. Task output stays in its terminal; native workflow logs stay in the **APM** output channel. Compilation and script tasks can change project files, so inspect the project and preview compilation when appropriate.

## Lifecycle workflows

APM lifecycle scripts run around package installs, updates, uninstalls, and compilation. Run **APM: Manage Lifecycle Workflows** from the Command Palette or **More APM Actions**, choose a project, then choose an action:

| Action | Effect | Confirmation |
| --- | --- | --- |
| **Inspect discovered lifecycle scripts** | Lists scripts APM discovers from project, user, and policy sources. | No |
| **Validate lifecycle scripts** | Checks discovered script files without running them. | No |
| **Test lifecycle event (dry run)** | Previews the scripts matching `pre-install`, `post-install`, `pre-update`, `post-update`, `pre-uninstall`, `post-uninstall`, or `pre-compile`. | No |
| **Execute lifecycle event scripts** | Runs the scripts for the chosen event. | Yes |
| **Trust project lifecycle scripts** | Allows the project's lifecycle block to run during supported APM operations. | Yes |
| **Revoke lifecycle trust** | Prevents the project's lifecycle block from running during supported APM operations. | Yes |
| **Add starter lifecycle block** | Adds an example block to `apm.yml`. Edit and validate it before trusting it. | Yes |
| **Replace lifecycle block (overwrite)** | Overwrites the existing lifecycle definition. | Yes |

Reports open in read-only documents. Lifecycle workflows never run during discovery or refresh.
