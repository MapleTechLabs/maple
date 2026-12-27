---
"@maple-dev/alchemy": minor
---

New resources: `Maple.Slo`, `Maple.EscalationChain`, `Maple.OnCallSchedule`, `Maple.MaintenanceWindow`, `Maple.Source`, `Maple.IngestRule`, `Maple.AttributeMapping` and `Maple.ScrapeTarget`.

- Take over existing objects: `monitorId`, `destinationId`, `statusPageId`, and an ID prop on every new resource, like `dashboardId`. A raw UUID works too.
- `Maple.AlertRule` takes `thresholds` (one per severity, with an escalation chain), `environments`, `evaluation_interval_minutes` and `breaches_out_of`.
- `Maple.AlertDestination` takes `type: "chat"`.
