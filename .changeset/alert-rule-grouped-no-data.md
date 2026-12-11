---
"@maple-dev/alchemy": patch
---

`AlertRule` accepts `alert_on_no_data: true` together with `group_by`. The API now takes the combination: the rule fires for a group it has seen that stops reporting.
