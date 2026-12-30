---
"@maple-dev/effect-sdk": minor
---

`MapleFlush.make` from `/client` takes `errors`, to choose which captured errors become issues: `ignore`, `allowUrls`, `denyUrls`, `beforeCapture` and `defaultFilters`, as in `@maple-dev/browser`. They apply to uncaught errors, unhandled rejections and `captureException`, which now also skips errors thrown from browser extensions.
