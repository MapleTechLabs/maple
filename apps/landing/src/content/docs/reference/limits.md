---
title: "Service limits and quotas"
description: "Maple Cloud limits for OTLP ingest, sources, ingest rules, query time ranges, raw SQL, alert rules, event fields, and REST API and MCP rate limits."
group: "Reference"
order: 9
navLabel: "Limits"
---

Service limits, payload bounds, query time windows, and rate limits across Maple Cloud's ingest gateway, query engine, raw SQL, alerting, REST API, and MCP server.

## Ingest

See [Ingest API](/docs/reference/ingest) for status codes and retry guidance.

| Limit               | Value                                                                                        | Over the limit               |
| ------------------- | -------------------------------------------------------------------------------------------- | ---------------------------- |
| Request body        | 20 MiB compressed, 160 MiB decompressed                                                      | `413`                        |
| Request duration    | 30 seconds                                                                                   | `503`, retry after 5 s       |
| Concurrent requests | 1,000 in flight per organization                                                             | `429`, retry after 1 s       |
| Source token rate   | Set per [source token](/docs/reference/authentication#source-tokens), in requests per second | `429`, retry after 1 s       |
| Compression         | gzip only                                                                                    | `415`                        |
| Session replay      | 1 GiB of uncompressed data per recording                                                     | Recording stops at the limit |

### Sources

| Limit                                                                           | Value                       |
| ------------------------------------------------------------------------------- | --------------------------- |
| Sources per organization                                                        | 100                         |
| Resource attributes per source                                                  | 20                          |
| Highest [source token](/docs/reference/authentication#source-tokens) rate limit | 100,000 requests per second |

### Ingest rules

| Limit                                  | Value                            |
| -------------------------------------- | -------------------------------- |
| Rules per organization                 | 50                               |
| Conditions per rule                    | 20                               |
| Values per condition                   | 100, up to 1,024 characters each |
| Redacted keys per rule                 | 32                               |
| Custom patterns per rule               | 10, up to 512 characters each    |
| Steps per parse rule                   | 10                               |
| Parse pattern                          | 1,024 characters                 |
| Parse prefix                           | 64 characters                    |
| JSON one parse step reads              | 64 KiB, 16 levels, 128 fields    |
| Keys and values one parse step writes  | 64 KiB                           |
| Rule name                              | 120 characters                   |
| Bytes of one value a redact rule scans | 16 KiB                           |

## Product events and session events

See [Product events API](/docs/product-events/api). An event that breaks a limit marked **Dropped** is discarded silently. The rest of the batch is still stored. Other fields are truncated to their limit.

| Field                                | Limit                                                                       | Over the limit |
| ------------------------------------ | --------------------------------------------------------------------------- | -------------- |
| Event name                           | 128 bytes; no `$` prefix except `$screen`, `$identify` and `$groupidentify` | Dropped        |
| Event timestamp                      | 30 days in the past to 1 day in the future                                  | Dropped        |
| User, visitor, session and group IDs | 256 bytes                                                                   | Truncated      |
| Page path                            | 1 KiB                                                                       | Truncated      |
| URL                                  | 2 KiB                                                                       | Truncated      |
| Session event message                | 1 KiB                                                                       | Truncated      |
| Session event attributes             | 32 per event; keys 64 bytes, values 1 KiB                                   | Truncated      |

## Queries

The dashboard, the API and the MCP tools share these limits.

| Query                                                 | Longest time range                          |
| ----------------------------------------------------- | ------------------------------------------- |
| Charts and time series                                | 367 days                                    |
| Time series and service overviews through the API | 32 days                                     |
| Trace and log lists                                   | 7 days                                      |
| Breakdowns (top-N by service, route, …)               | 32 days                                     |
| Breakdowns over product events                        | 93 days                                     |
| Breakdowns with no filter (product events are exempt) | 24 hours                                    |
| Attribute and metric discovery                        | 30 days                                     |
| Log pattern mining                                    | 24 hours                                    |
| Service lists and summaries, environments and the service map in the API | 365 days                                    |
| Other queries                                         | 32 days                                     |
| [PromQL](/docs/reference/prometheus) lookback range   | 400 days (5M samples loaded, 500K returned) |

Raw traces and logs are kept for 30 days by default (configurable from 3 to 730 days in **Settings → Retention**), so charts wider than your raw retention read hourly rollups. See [Retention](/docs/reference/retention).

Each kind of query has its own time limit:

| Query                                                        | Times out after |
| ------------------------------------------------------------ | --------------- |
| Aggregations, such as charts, time series and breakdowns     | 30 seconds      |
| Row lists, such as trace and log lists                       | 15 seconds      |
| Raw SQL                                                      | 10 seconds      |
| Discovery and quick lookups, such as attribute value pickers | 5 seconds       |

A time series returns at most **1,500 points**. Bucket width is chosen from the range, from 1 minute up to 1 day.

## Raw SQL

See [SQL reference](/docs/reference/sql).

| Limit          | Value                                                                                                                                                                                     |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Query text     | 32,768 characters                                                                                                                                                                         |
| Rows returned  | 1,000. More is an error in dashboards, alert rules and the API. The MCP `run_sql` tool fetches up to 1,000, shows the first 100 with the total count, and says when it stopped at the cap |
| Result size    | 5 MB of JSON; 64,000 characters per cell                                                                                                                                                  |
| Execution time | 10 seconds; 5 to 25 seconds inside an alert rule, by its [check interval](/docs/alerting/rule-evaluation#query-time-limits)                                                               |

## Alert rules

| Limit                     | Value                                                                              |
| ------------------------- | ---------------------------------------------------------------------------------- |
| Enabled rules             | 100 per organization. Uptime monitor and SLO rules do not count                    |
| Evaluation window         | 1 minute to 24 hours                                                               |
| Check interval            | 1, 5, 10, 15, 30 or 60 minutes. Auto is a fifth of the window, from 1 to 5 minutes |
| Groups per raw-SQL alert  | 100                                                                                |
| Tags per rule             | 20, up to 32 characters each                                                       |
| Notification template     | 4,000 characters for the title and for the body                                    |
| Webhook response time     | 15 seconds                                                                         |
| Webhook delivery attempts | 5                                                                                  |

## Items per organization

At the limit, creating another is refused until you delete one.

| Item                                                                | Limit                   |
| ------------------------------------------------------------------- | ----------------------- |
| [SLOs](/docs/alerting/slos)                                         | 50                      |
| [On-call schedules](/docs/alerting/on-call-schedules)               | 50                      |
| [Escalation chains](/docs/alerting/escalation-chains)               | 100                     |
| Maintenance windows                                                 | 100 current or upcoming |
| Silences                                                            | 200 active or scheduled |
| [Audit log detections](/docs/alerting/audit-log-detections)         | 50                      |
| [Error grouping rules](/docs/errors/grouping)                       | 100                     |
| [Cost budgets](/docs/cost/overview)                                 | 50                      |
| [Prometheus scrape targets](/docs/integrations/prometheus)          | 50                      |

## API and MCP rate limits

| Surface                                    | Limit                               | Over the limit           |
| ------------------------------------------ | ----------------------------------- | ------------------------ |
| [Maple API](/docs/reference/api) (`/v2`)   | 600 requests per 60 seconds per key | `429`, `Retry-After: 60` |
| [MCP server](/docs/reference/mcp) requests | 120 per 10 seconds per key or user  | `429`, `Retry-After: 10` |
| API list pages                             | `limit` 1 to 100, default 20        | `400`                    |

Rate limits are counted per edge location, so treat them as approximate rather than an exact global budget.
