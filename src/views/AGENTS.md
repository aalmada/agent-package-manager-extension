# View Shell Instructions

Follow the [root guidance](../../AGENTS.md) and [source guidance](../AGENTS.md).

- This folder owns the host-created webview shell and sanitized Markdown, not browser-side UI behavior.
- Keep CSP generation in `html.ts` synchronized with the webview's script, style, image, and navigation requirements.
- `markdown.ts` is the only path for converting untrusted README Markdown to renderable HTML. Preserve sanitization, blocked-image policy, and host-validated links.
- `apm.allowRemoteImages` is a machine-scoped opt-in for HTTPS README images; keep the setting, sanitizer, and CSP synchronized.
- Cover CSP or sanitized-Markdown changes with focused unit tests plus the browser security/rendering paths.
