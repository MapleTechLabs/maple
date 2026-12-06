---
"@maple-dev/alchemy": minor
---

`Maple.recordDeploys(store)` wraps a stack's state store so each deploy shows on Maple's Deployments page, with its release, outcome and resource graph, and no CI step. Writes go to your store untouched. Maple receives resource identity and wiring (never props, outputs or secrets) and the CI run's commit, actor and URL. Runs that change nothing (dev, plan, destroy, a no-change deploy) are not recorded. A missing `MAPLE_API_KEY` or an unreachable API is a warning, never a failed deploy.

`Maple.recordDeploysWith(api, options)(store)` does the same with a Maple client you build yourself, for a key read from your own secrets setup rather than `MAPLE_API_KEY`.
