# UI GO / NO-GO

The checkable baseline is [docs/ui-standard.md](../docs/ui-standard.md). From the repo root with Node 24+ and the Playwright dev dependency installed:

```sh
FACTORY_BROWSER_EXECUTABLE=/path/to/chromium \
FACTORY_UI_REPORT=/tmp/factory-ui-report.json \
FACTORY_UI_SHOTS=/tmp/factory-ui-shots \
node scripts/ui-acceptance.mjs
```

If Playwright's managed Chromium is already installed, omit the executable override. Report and fixture-only screenshots are opt-in; output goes to stdout by default. A nonzero exit with **NO-GO** identifies every failed check that could run. **GO** is evidence for the automated browser scope below; it is not a production approval.

- **Real entry points on loopback:** logged-out access, authenticated tenant home and role-scoped project handoff, reporting/operations and other console panes, public storefront and private order review, and the internal H5 console. Both services run against disposable SQLite databases, not an existing local or production database. Browser requests outside the fixture origins are denied.
- **Visual and accessible behavior:** the five published widths, light and dark themes, representative computed/composited contrast, 44 CSS px pointer targets, associated visible labels, native modal trap and trigger focus restoration, focus color and width, reduced motion, task title hierarchy, and responsive views without page-level horizontal overflow. 640 CSS px at scale-factor 2 approximates reflow of 1280px at 200%; it does not substitute for OS font zoom or a real device test.
- **Truthful states and guardrails:** exercises closed catalog against the real default-disabled service and read-only, labeled fixtures for loading/error/empty data, private order status/contract distinctions and focus/long-content rendering. Home recovery is checked separately from a genuinely empty tenant. The real service/browser flow separately performs a local, authority-pinned storefront lock and verifies an idempotent retry after a dropped acknowledgment. Another smoke checks two actual public listings with different SKUs, an authorized APNG versus an unavailable preview, and a scoped fixture lock; no financial provider is contacted.
- **Functional regression gates:** commercial production/billing sandbox, real signed project evidence and prefill, managed tenant credential enrollment/rotation, internal graybox workbench flow, and signed H5 player. Managed test credentials must stay only in page memory; legacy development-access tokens are outside that claim.
- **Not covered by the gates:** full WCAG conformance, manual screen-reader interaction, manual visual preference, real funding or settlement, real external tenant isolation, and physical iOS/Android or Douyin devices.

The screenshot files use synthetic test records only. Keep screenshots and generated reports outside the checkout.
