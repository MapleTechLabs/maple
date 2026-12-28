---
title: "Cloudflare integration: edge & Workers"
description: "Connect Cloudflare with OAuth to collect zone traffic, Workers, firewall, DNS, Queues, and Durable Objects analytics every 5 minutes."
group: "Integrations"
order: 6
icon: "cloudflare"
navLabel: "Cloudflare"
---

The Cloudflare integration connects one or more Cloudflare accounts to Maple through OAuth. Maple polls Cloudflare's GraphQL Analytics API every 5 minutes and stores the results as OpenTelemetry metrics. You do not need to set up Logpush or run an agent.

You get:

- Zone traffic, cache and latency.
- Workers invocations, errors and CPU time.
- Firewall and DNS activity.
- Queues and Durable Objects stats.

The data appears under **Infrastructure → Cloudflare**, on the service map and in the [metrics explorer](/docs/explore/metrics).

## Prerequisites

- You are an admin or engineer in the Maple organization.
- You can authorize OAuth applications on the Cloudflare account.

## Connect

1. In Maple, open **Sources**, click **Connect source** and pick **Cloudflare**.
2. Click **Connect Cloudflare**. Cloudflare opens in a new window.
3. Sign in, choose the accounts Maple may read and approve. One authorization can cover several accounts.

The step reads **Cloudflare authorized**, and Maple starts collecting right away. The source page lists your **Connected accounts**.

### Permissions requested

| Scope                                                                                                                                            | Used for                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `account-analytics.read`                                                                                                                         | Workers, Queues and Durable Objects analytics.                                                |
| `analytics.read`                                                                                                                                 | Zone HTTP, firewall and DNS analytics.                                                        |
| `zone.read`                                                                                                                                      | Listing your zones.                                                                           |
| `query-cache.read`                                                                                                                               | Listing Hyperdrive configs for the service map. Optional.                                     |
| `account-settings.read`, `workers-scripts.read`, `workers-scripts.write`, `workers-observability.write`, `workers-observability-telemetry.write` | Also requested on the consent screen. Analytics collection needs only the first three scopes. |

Maple also requests `offline_access` so the connection can refresh its token without you reconnecting.

## What Maple collects

Maple reads these Cloudflare datasets in 5-minute buckets: HTTP requests (with breakdowns by path, country and client), Workers invocations, firewall events, DNS queries, Queue backlog and consumers, and Durable Object invocations. On connect it backfills the last 24 hours, or less if your Cloudflare plan keeps less history.

The data is stored as metrics named `cloudflare.*`, for example:

| Metric                                                                                                                                                | Service name                      |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `cloudflare.http.requests`, `cloudflare.http.bytes`, `cloudflare.http.edge.ttfb`, `cloudflare.http.origin.duration`                                   | `cloudflare/<zone name>`          |
| `cloudflare.firewall.events`, `cloudflare.dns.queries`                                                                                                | `cloudflare/<zone name>`          |
| `cloudflare.worker.requests`, `cloudflare.worker.errors`, `cloudflare.worker.subrequests`, `cloudflare.worker.cpu_time`, `cloudflare.worker.duration` | `cloudflare-worker/<script name>` |
| `cloudflare.queue.backlog.messages`, `cloudflare.queue.consumer.concurrency`                                                                          | `cloudflare-queue/<queue id>`     |

Counters are delta sums per 5-minute bucket. Latency percentiles are gauges with a `quantile` attribute (`0.5`, `0.95`, `0.99`). Chart and alert on them like any other metric.

## Where the data shows

### Infrastructure → Cloudflare

- **Zones**: **Zone**, **Requests**, **Status mix**, **5xx**, **Cache hit**, **TTFB p99** (when your plan reports latency) and **Bandwidth**.
- **Workers**: **Worker**, **Invocations**, **Errors**, **CPU p99** and **Duration p99**.
- **Platform**: Queues (backlog and consumers) and Durable Objects (requests and error rate).

Click a zone for its detail page:

- Charts: **Requests** by status class, **Errors** as the 4xx and 5xx share, **Cache hit** of cacheable traffic and, when your plan reports it, **Latency** (TTFB and origin p99).
- A rail with the zone's account, bandwidth and visits.
- **Security events by action** and a table of top security rules (**Rule**, **Source**, **Action**, **Host**, **Events**).
- **DNS queries by response code** and a table of query names with their **Queries** and **NXDOMAIN** share.

### Service map

When a Worker also sends traces, Maple matches the script to the traced service by service name or `faas.name`. The service's panel on the [service map](/docs/explore/service-map) then gets a **Cloudflare edge** section with edge-reported (unsampled) **Requests**, **Error rate**, **CPU p99** and **Duration p99**. Scripts without a matching traced service, and zones, do not create nodes of their own.

### The Cloudflare source

The source page shows each connected account, a **Zones** board with a status per zone (**Live**, **Issues**, **No data**, **Paused** or **Disabled**) and 24-hour request counts, and a **Workers** card.

**Manage zones** on the board picks which zones Maple collects, per account. Unchecked zones are paused, and data already collected for them stays. **Collect new zones automatically** adds zones created in Cloudflare later. Changing zones needs the org admin or engineer role.

## Verify

Cloudflare publishes analytics in 5-minute batches and needs about 10 minutes before a batch is complete.

1. Open **Infrastructure → Cloudflare**. It shows **Finding your zones and Workers**, then **Collecting your first Cloudflare data**, with how many zones are reporting and the backfill percentage.
2. Within about 15 minutes of connecting, it reads **Receiving Cloudflare data** and the zones table fills in.

## Troubleshooting

- **"No Cloudflare data has arrived" after 30 minutes.** Check that the zones received traffic in the last day and that the authorization included the accounts you expect. Reconnect to pick different accounts.
- **"Update access to collect analytics".** The connection predates a required scope. Click **Update access** and approve the new permissions.
- **"Cloudflare access was revoked".** Click **Reconnect**.
- **"Analytics isn't enabled for this zone in Cloudflare."** Enable analytics for the zone in Cloudflare.
- **"Some analytics aren't available on this Cloudflare plan."** Some datasets require a higher Cloudflare plan. Maple collects what your plan allows.
- **"This zone was removed from your Cloudflare account."** The zone no longer exists in the connected account.
- **A Worker has no Cloudflare edge section on the service map.** The Worker's traced `service.name` (or `faas.name`) must match its script name.

## Disconnect

On the Cloudflare source in **Sources**, click **Disconnect** (or **Disconnect all** with several accounts). To change which accounts are connected, click **Reconnect** and pick them again on Cloudflare's consent screen.

## Next steps

- [Service map](/docs/explore/service-map): Workers and Hyperdrive on the map.
- [Metrics](/docs/explore/metrics): chart any `cloudflare.*` metric.
- [Alert rules](/docs/alerting/alert-rules): alert on zone error rate or Worker errors.
