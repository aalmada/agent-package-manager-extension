# Documentation Instructions

Follow the [root guidance](../AGENTS.md) for repository-wide commands and managed-file rules.

- `user-guide.md` is the root of the user guide; keep one topic page per subject.
- Document every applicable entry point: view, Command Palette, context menu, More APM Actions, settings, and tasks.
- Keep `commands.md` and `settings.md` aligned with `package.json` contributions. Update both in the same change that adds, removes, or renames an entry.
- Screenshots under `docs/images/` must use fictional data. Regenerate them from the built webview with `npm run docs:screenshots`.
- Each walkthrough screenshot must keep its `.vscodeignore` `!` exception. `apm.getStarted` steps may only link existing commands.
- The `docs/` folder is excluded from the VSIX; Marketplace image links resolve against the repository.
