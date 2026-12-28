## Summary

<!-- Describe what this PR changes and why. -->

## Type of Change

- [ ] Bug fix (non-breaking change fixing an issue)
- [ ] New feature (non-breaking change adding functionality)
- [ ] Security hardening / CodeQL remediation
- [ ] Refactoring / Performance improvement
- [ ] Documentation / CI / Tooling

## Related Issues / Alerts

<!-- Link related GitHub Issues or Code Scanning alert numbers (e.g. Fixes #123). -->

## Verification Checklist

- [ ] `npm run lint` passes with zero warnings
- [ ] `npm run build:css` succeeds (if CSS/HTML classes changed)
- [ ] `npm test` passes (frontend + worker tests)
- [ ] Verified manually on `localhost` (desktop and mobile viewports where applicable)
- [ ] Service Worker (`sw.js`) cache list / version updated if static assets changed
- [ ] Both `pt-BR` and `en-US` updated in `js/i18n.js` (no other locales added)
- [ ] No internal AI model names exposed in user-facing UI labels
- [ ] All commits include a valid DCO `Signed-off-by:` trailer (`git commit -s`)
- [ ] New source files include `SPDX-License-Identifier: GPL-2.0-only` headers
