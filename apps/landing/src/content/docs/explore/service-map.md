---
title: "Service map and dependency graph"
description: "A live graph of your services and the databases they call, drawn from trace context, with call volume, error rate, and latency on every node and edge."
group: "Explore"
order: 5
navLabel: "Service map"
---

The **Service map** draws your services and the databases they call as a graph. Maple builds it from your traces: an edge appears when one service calls another with trace context propagated, or when a service calls a database. Traced nodes show throughput, error rate and latency. Traffic edges show call volume and errors. In 2D, recorded deployments can also show connections without traced calls. Click a node to see its details.

## What creates nodes and edges

### Service to service

Maple draws an edge from service A to service B when a `Client` or `Producer` span in A has a child `Server` or `Consumer` span in B, in the same trace. Calls within one service do not draw an edge.

Both sides must be instrumented, and the caller must propagate trace context (the `traceparent` header) so the callee's span becomes a child of the client span. Instrumented HTTP and RPC clients do this for you. `peer.service` does not create map edges. On a client span with no host it names an external dependency on the **Dependencies** tab.

### Service to database

A `Client` or `Producer` span with `db.system.name` (or the older `db.system`) creates a database node. Maple splits nodes by database name, taken from `db.namespace`, then `db.name`, then `server.address`, then `net.peer.name`. Services that call the same database share one node.

Database nodes are labeled by category from the `db.system.name` value:

| Category | Systems                                                   |
| -------- | --------------------------------------------------------- |
| Cache    | `redis`, `memcached`, `hazelcast`                         |
| Queue    | `kafka`, `rabbitmq`, `pulsar`, `nats`, `activemq`, `sqs`  |
| Search   | `elasticsearch`, `opensearch`, `solr`                     |
| Database | Everything else, such as `postgresql`, `mysql`, `mongodb` |

When the [PlanetScale integration](/docs/integrations/planetscale) is connected, PlanetScale databases are marked on their nodes. Databases reached through Cloudflare Hyperdrive are grouped into one **Hyperdrive** node.

### Calls the map does not draw

Outbound HTTP calls to hosts you do not instrument, and messaging or RPC calls without `db.system.name`, do not appear on the map. They appear on the **Dependencies** tab of the calling [service](/docs/explore/services#dependencies), keyed by `server.address`, `messaging.system` or `rpc.system`.

See [OpenTelemetry conventions](/docs/concepts/otel-conventions#service-map) for the attributes to set.

## Read the map

Service nodes show requests per second (**req/s** or **calls/s**), error percentage (**err%**) and average latency (**avg**). A badge shows the runtime platform, such as **Kubernetes**, **Cloudflare Workers**, **AWS Lambda** or **Web (browser)**. With Kubernetes infrastructure monitoring set up, nodes also show a pod count.

<figure class="shot">
  <img src="/screenshots/docs/service-map-01-map.webp" alt="The Service map in 2D: services grouped by namespace, each node showing requests per second, error percentage and average latency, with animated edges to databases such as Postgres, ClickHouse and Tinybird on the right." loading="lazy" />
  <figcaption>The Service map. Databases, caches, and queues tagged with `db.system.name` sit to the right of the services that call them.</figcaption>
</figure>

Node color follows error rate. The legend shows **Healthy**, **Degraded** (above 1%) and **Error** (above 5%).

Each traffic edge shows its call rate and, when above zero, its error percentage. When your SDK samples traces, Maple estimates call counts from span weights and prefixes them with `~`. See [Sampling and throughput](/docs/concepts/sampling-throughput).

The map shows up to 200 traced service pairs, ranked by call count. Database connections and declared-only connections have separate limits.

## Controls

| Control                                 | What it does                                                                                                                                                                   |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **2D** / **3D**                         | Switch between a flat layout (the default) and a 3D view.                                                                                                                      |
| Environment                             | Show one `deployment.environment`, or **All environments**. Defaults to `production` when it exists.                                                                           |
| Time range                              | Defaults to the last 12 hours.                                                                                                                                                 |
| **Focus a service…**                    | Center the map on one service and its neighbors. Pick **1 hop** or **2 hops**. **Hide rest** hides everything outside the focus instead of dimming it. **Clear focus** resets. |
| Traffic threshold                       | **All traffic**, or hide edges below 0.1%, 1% or 5% of the busiest edge. A button shows how many services and edges are hidden.                                                |
| **Color nodes by**                      | **Service**, **Health** or **Platform**.                                                                                                                                       |
| **Re-sort**                             | Discard manual positions and auto-arrange.                                                                                                                                     |
| **Zoom In**, **Zoom Out**, **Fit View** | Canvas zoom. You can also scroll to zoom and drag nodes to arrange them.                                                                                                       |

The focused service, hop count and hide mode are kept in the URL, so you can share a focused view.

## Deployment wiring

In **2D**, select one environment to see deployment links on service cards. When a recorded snapshot maps a resource to a service, the card links to the newest matching deployment as of the end of the time range. A failed deployment can leave a partial snapshot.

Hover over the release or focus it with the keyboard to see the deployment outcome and connection counts. The map compares direct service and Durable Object bindings with traced calls between mapped services.

- **Confirmed** edges show a check beside the call rate. Traces confirm that one service called the other. They do not identify which binding or deployment carried the call.
- **Declared only** edges use a dashed arrow without a traffic rate. A connected service with no spans appears as a dashed card. Traffic thresholds leave these connections visible.
- **Unverified** appears in the wiring dialog when the map reaches its limit of 200 traced service pairs. Quieter calls may be missing, so Maple skips dashed arrows for unmatched bindings.
- **Observed only** means traces show a call between mapped services with no matching binding in the snapshots.

Select a binding name to open the latest snapshot that declared the connection. When space is tight, the map prioritizes traffic rates.

The 2D map draws up to 200 declared-only connections with at least one traced endpoint. Open **Deployment wiring** to see all pairs in the comparison, including those beyond this limit and those between two services with no spans.

## Node details

Click a node to open its side panel. Click the canvas to close it. Click a collapsed namespace to expand it.

A service panel has two tabs:

- **Service**: **Throughput**, **Error rate**, **P50 latency** and **P95 latency**, plus **Dependencies** and **Called by** lists. **View service** opens the [service page](/docs/explore/services).
- **Infrastructure**: the Kubernetes workloads running the service. See [Kubernetes](/docs/infrastructure/kubernetes) to set it up.

A database panel shows:

- **Metrics**: **Queries**, **Throughput**, **Error rate**, **P50 latency**, **P95 latency** and **Avg latency**.
- **Query activity** over the time range.
- **Top query shapes**.
- **Called by**: the services that call the database.
- **Hyperdrive configs**, for a database behind a Hyperdrive config from the [Cloudflare integration](/docs/integrations/cloudflare).
- **PlanetScale**, for a database from the [PlanetScale integration](/docs/integrations/planetscale).

## Query the map from an assistant

The [MCP server](/docs/reference/mcp) tool `service_map` returns the edges with call counts, error rates and latency, filtered by service and environment.

## Troubleshooting

- **"No service calls in this window".** Traces are arriving, but no service calls another one yet. Propagate trace context on outgoing HTTP calls so both sides share a trace, or add database instrumentation. If your services are active, widen the time range.
- **Two services are not connected.** The callee is not instrumented, or the caller drops the `traceparent` header (common across proxies, queues and custom HTTP clients). Open a trace for the call and check that the callee's `Server` span has the client span as its parent.
- **Every database collapses into one node.** Set `db.namespace` on database spans, or at least `server.address`.
- **The same database appears twice.** Services name it differently: one sets `db.namespace` and another leaves it out, so its node is named after the host. Set the same `db.namespace` everywhere. The spelling of `db.system.name` is not the cause: Maple lowercases it and folds the older OpenTelemetry values, so `PostgreSQL`, `postgres` and `postgresql` are one system.
- **The Infrastructure tab says "Not linked to any infrastructure".** The service matches no connected platform resource and no Kubernetes workload. Set `OTEL_SERVICE_NAME` to the name of its Cloud Run service, Lambda function, ECS service, Railway service or Cloudflare Worker, and connect that platform. On Kubernetes, see [Kubernetes](/docs/infrastructure/kubernetes).

## Next steps

- [OpenTelemetry conventions](/docs/concepts/otel-conventions#service-map): attributes that shape the map.
- [Services](/docs/explore/services): per-service metrics and all outbound dependencies.
- [Traces](/docs/explore/traces): inspect the calls behind an edge.
