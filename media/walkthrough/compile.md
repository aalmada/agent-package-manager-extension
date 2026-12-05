# Compile agent instructions

APM compiles the instructions from your installed packages into files your coding agents read, such as `AGENTS.md`.

| Command | What it does |
| --- | --- |
| **APM: Preview Compilation** | Runs `apm compile --dry-run` and opens the plan in read-only editors. |
| **APM: Compile** | Runs `apm compile` after confirmation, because it may write files. |
| **APM: Validate Manifest and Primitives** | Runs `apm compile --validate` without writing files. |

Preview before compiling so hand-authored guidance is not changed unexpectedly. **Preview Compilation** is also available in the editor title of `apm.yml`.

See [Compile, preview, and validate](https://github.com/aalmada/agent-package-manager-extension/blob/main/docs/projects.md#compile-preview-and-validate) for details.
