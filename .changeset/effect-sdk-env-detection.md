---
"@maple-dev/effect-sdk": minor
---

Detect `VERCEL_ENV` and `NODE_ENV` before falling back to `"development"` when resolving `deployment.environment.name` (priority: `MAPLE_ENVIRONMENT` > `RAILWAY_ENVIRONMENT_NAME` > `DEPLOYMENT_ENV` > `VERCEL_ENV` > `NODE_ENV` > `"development"`). Deployments that set `NODE_ENV=production` without any of those higher-priority environment variables — and without an explicit `deployment.environment.name` resource attribute — now report `"production"` instead of `"development"`; set `MAPLE_ENVIRONMENT=development` to keep the previous label.
