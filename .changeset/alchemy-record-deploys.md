---
"@maple-dev/alchemy": minor
---

`Maple.recordDeploys(store)` wraps a stack's state store so each deploy shows on Maple's Deployments page, with its release, outcome and resource graph, and no CI step. Writes go to your store untouched, and only resource identity and wiring are sent: never props, outputs or secrets. Dev runs and destroys are not recorded. A missing `MAPLE_API_KEY` or an unreachable API is a warning, never a failed deploy.
