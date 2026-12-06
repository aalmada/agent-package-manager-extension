# Reports and Workflows

## Explicit execution

- Run policy, pending-approval, effective-trust, explain, validation, check, audit, outdated, lifecycle, and compile reports only from explicit commands.
- Label network versus offline execution. Preserve nonzero report output in read-only result documents.
- Global reports pass `--global`. Project reports retain the selected workspace and require the appropriate authored marketplace manifest.
- Keep lifecycle listing, validation, and dry-run tests read-only, including `pre-compile`; never run lifecycle operations during discovery.
- Lifecycle operations require a selected workspace project.
- Route test execution, trust changes, lifecycle block writes, and script execution through explicit confirmation.

## Scope and actions

- Keep global and current-workspace installations distinct by package identity and scope. Ask for destinations independently of scope filters.
- List global packages even when no workspace manifest exists.
- Development dependency installs use `--dev`. Warn before moving an existing declaration and preserve its selected ref and `--dev` when applying a preview.
- Approve/deny keeps package scope and policy destination distinct and requires confirmation.
- Hide project-only More APM Actions when no workspace folder is open. Keep global trust and registered-marketplace reports available.
- The package-browser UI captures scope before asynchronous work and ignores late results after scope or authentication changes.

## Maintenance workflows

- Run outdated checks only after an explicit action. Show catalog semver status first, let definitive APM rows override it, keep unknown rows, ignore stale catalog entries, and preserve cached package-update results.
- Never run `apm outdated` concurrently with `apm marketplace update`; APM writes the marketplace cache non-atomically.
- Export SBOMs from the selected workspace or global lockfile. Confirm only when writing a chosen output file.
- Restore only after destination selection and confirmation. Normal restore uses `--no-frozen`; frozen restore uses `--frozen`; both may execute trusted lifecycle scripts.
- Keep MCP restore available when no server rows remain.

## Walkthrough and tasks

- `apm.getStarted` only links existing commands and never runs APM.
- Complete walkthrough steps through `apm.cliReady`, `apm.projectReady`, `apm.packagesInstalled`, or command use.
- Keep completion and task discovery offline and read-only. Script execution requires `apm.tasks.includeScripts`, a trusted selected folder, and confirmation.
- Do not restore APM Tools or install target overrides.
