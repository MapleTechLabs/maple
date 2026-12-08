---
"@maple-dev/effect-sdk": minor
---

Detect `VERCEL_ENV` and `NODE_ENV` before falling back to `"development"` when resolving `deployment.environment.name`. Deployments that set `NODE_ENV=production` without `MAPLE_ENVIRONMENT`, `OTEL_RESOURCE_ATTRIBUTES`, or `VERCEL_ENV` now report `"production"` instead of `"development"`; set `MAPLE_ENVIRONMENT=development` to keep the previous label.
