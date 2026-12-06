# Product Site Instructions

Follow the [root guidance](../AGENTS.md) for repository-wide commands and managed-file rules.

- Keep the GitHub Pages product site static, accessible, analytics-free, and independent of third-party runtime services.
- Reuse fictional screenshots from `docs/images/`. Distinguish VS Code editor compatibility from APM harness support.
- `scripts/build-site.mjs` generates `_site/`; never edit generated output by hand.
- Run `npm run build:site` before `npm run test:site`. Site tests must stay offline and cover keyboard navigation, mobile layouts, URL-prefix assets, and the no-JavaScript fallback.
- When copied screenshots change, update `.github/workflows/pages.yml` `paths` filters in the same change.
- Preserve the Pages canonical/social URLs and README link when the domain changes.
