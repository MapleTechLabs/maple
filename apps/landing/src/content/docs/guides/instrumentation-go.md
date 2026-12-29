---
title: "Go OpenTelemetry instrumentation"
description: "Set up the OpenTelemetry Go SDK with otelhttp, otelgrpc, otelsql, and slog to send traces, logs, and metrics to Maple."
group: "Instrumentation"
order: 8
navLabel: "Go"
sdk: "go"
---

This guide sets up the OpenTelemetry Go SDK so your application sends traces, logs and metrics to Maple, and adds instrumentation for `net/http`, gRPC and `database/sql`.

To have a coding agent do this setup, use the [maple-onboard](https://github.com/MapleTechLabs/maple/tree/main/skills/maple-onboard) skill. To check an existing setup, use [maple-audit](https://github.com/MapleTechLabs/maple/tree/main/skills/maple-audit).

## Prerequisites

- Go 1.23+
- An ingest key from **Settings → Ingestion** in Maple. Use the private key (`maple_sk_…`) for server applications.

## Install

```bash
go get go.opentelemetry.io/otel \
  go.opentelemetry.io/otel/sdk \
  go.opentelemetry.io/otel/sdk/metric \
  go.opentelemetry.io/otel/sdk/log \
  go.opentelemetry.io/otel/log \
  go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp \
  go.opentelemetry.io/otel/exporters/otlp/otlpmetric/otlpmetrichttp \
  go.opentelemetry.io/otel/exporters/otlp/otlplog/otlploghttp
```

## Configure

Set up the three providers at startup and shut them down on exit:

```go
package main

import (
	"context"
	"errors"
	"log"
	"os"
	"strings"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/exporters/otlp/otlplog/otlploghttp"
	"go.opentelemetry.io/otel/exporters/otlp/otlpmetric/otlpmetrichttp"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
	"go.opentelemetry.io/otel/log/global"
	"go.opentelemetry.io/otel/propagation"
	sdklog "go.opentelemetry.io/otel/sdk/log"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
)

const mapleKey = "YOUR_INGEST_KEY"

// OTEL_EXPORTER_OTLP_ENDPOINT switches to Maple Local (http://127.0.0.1:4318) without a code change.
func mapleEndpoint() string {
	if v := os.Getenv("OTEL_EXPORTER_OTLP_ENDPOINT"); v != "" {
		return strings.TrimSuffix(v, "/")
	}
	return "https://ingest.maple.dev" // EU: https://ingest.eu.maple.dev
}

func initTelemetry(ctx context.Context) (func(context.Context) error, error) {
	endpoint := mapleEndpoint()
	headers := map[string]string{"Authorization": "Bearer " + mapleKey}

	env := os.Getenv("DEPLOYMENT_ENV")
	if env == "" {
		env = "development"
	}

	res, err := resource.New(ctx,
		resource.WithTelemetrySDK(),
		resource.WithAttributes(
			attribute.String("service.name", "my-go-app"),
			attribute.String("deployment.environment.name", env),
			attribute.String("vcs.repository.url.full", "https://github.com/acme/my-go-app"),
		),
		// OTEL_SERVICE_NAME and OTEL_RESOURCE_ATTRIBUTES override the values above.
		resource.WithFromEnv(),
	)
	if errors.Is(err, resource.ErrPartialResource) {
		log.Printf("telemetry resource: %v", err) // a malformed OTEL_RESOURCE_ATTRIBUTES entry; keep the rest
	} else if err != nil {
		return nil, err
	}

	traceExporter, err := otlptracehttp.New(ctx,
		otlptracehttp.WithEndpointURL(endpoint+"/v1/traces"),
		otlptracehttp.WithHeaders(headers),
	)
	if err != nil {
		return nil, err
	}
	tp := sdktrace.NewTracerProvider(sdktrace.WithBatcher(traceExporter), sdktrace.WithResource(res))
	otel.SetTracerProvider(tp)
	otel.SetTextMapPropagator(propagation.NewCompositeTextMapPropagator(
		propagation.TraceContext{}, propagation.Baggage{},
	))

	metricExporter, err := otlpmetrichttp.New(ctx,
		otlpmetrichttp.WithEndpointURL(endpoint+"/v1/metrics"),
		otlpmetrichttp.WithHeaders(headers),
	)
	if err != nil {
		return nil, err
	}
	mp := sdkmetric.NewMeterProvider(
		sdkmetric.WithReader(sdkmetric.NewPeriodicReader(metricExporter)),
		sdkmetric.WithResource(res),
	)
	otel.SetMeterProvider(mp)

	logExporter, err := otlploghttp.New(ctx,
		otlploghttp.WithEndpointURL(endpoint+"/v1/logs"),
		otlploghttp.WithHeaders(headers),
	)
	if err != nil {
		return nil, err
	}
	lp := sdklog.NewLoggerProvider(
		sdklog.WithProcessor(sdklog.NewBatchProcessor(logExporter)),
		sdklog.WithResource(res),
	)
	global.SetLoggerProvider(lp)

	shutdown := func(ctx context.Context) error {
		return errors.Join(tp.Shutdown(ctx), mp.Shutdown(ctx), lp.Shutdown(ctx))
	}
	return shutdown, nil
}

func main() {
	ctx := context.Background()

	// A setup error only disables telemetry; it never stops the app.
	if shutdown, err := initTelemetry(ctx); err != nil {
		log.Printf("telemetry disabled: %v", err)
	} else {
		defer shutdown(ctx)
	}

	// Your application code here
}
```

The example puts the key in source and uses the cloud endpoint unless `OTEL_EXPORTER_OTLP_ENDPOINT` is set, which is how you point it at [Maple Local](/docs/local-mode). `WithEndpointURL` takes the full signal URL, so the code appends `/v1/traces`, `/v1/metrics` and `/v1/logs` itself. `resource.WithTelemetrySDK()` records the SDK name and version, and `resource.WithFromEnv()` lets `OTEL_SERVICE_NAME` and `OTEL_RESOURCE_ATTRIBUTES` override the attributes set in code.

An ingest key can only write telemetry to your organization. It cannot read data or call the Maple API. Keeping it in source means the SDK always starts with a complete configuration, so a deploy that is missing an environment variable cannot silently turn telemetry off. That is fine for a private repository. In a public repository, keep the key out of source with [environment variables](#environment-variables) or a secret store.

## Environment variables

The Go exporters read the standard OpenTelemetry variables when you create them without endpoint or header options:

```bash
export OTEL_SERVICE_NAME="my-go-app"
export OTEL_EXPORTER_OTLP_ENDPOINT="https://ingest.maple.dev"
export OTEL_EXPORTER_OTLP_PROTOCOL="http/protobuf"
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer%20YOUR_INGEST_KEY"
export OTEL_RESOURCE_ATTRIBUTES="deployment.environment.name=production,vcs.repository.url.full=https://github.com/acme/my-go-app"
```

In `initTelemetry`, call `otlptracehttp.New(ctx)`, `otlpmetrichttp.New(ctx)` and `otlploghttp.New(ctx)` with no options, and delete the `endpoint` and `headers` lines, because Go does not compile with an unused variable. `mapleKey` and `mapleEndpoint` can go too, along with the `strings` import. The resource in [Configure](#configure) already reads `OTEL_SERVICE_NAME` and `OTEL_RESOURCE_ATTRIBUTES` through `resource.WithFromEnv()`. In `OTEL_EXPORTER_OTLP_HEADERS` the space after `Bearer` is written `%20`, because the specification URL-decodes header values.

The `*http` exporters always use OTLP over HTTP; setting the protocol variable keeps the configuration explicit for any other tool that reads it.

## Auto-instrumentation

Go has no automatic library discovery. You add an instrumentation package for each library you use.

### HTTP server

```bash
go get go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp
```

```go
import "go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp"

mux := http.NewServeMux()
mux.HandleFunc("GET /api/orders", handleOrders)

// Every request becomes a server span
handler := otelhttp.NewHandler(mux, "server")
http.ListenAndServe(":8080", handler)
```

### HTTP client

Wrap the transport so outgoing requests get client spans and carry the trace context:

```go
client := &http.Client{Transport: otelhttp.NewTransport(http.DefaultTransport)}
req, _ := http.NewRequestWithContext(ctx, "GET", "https://api.example.com/data", nil)
resp, err := client.Do(req)
```

### gRPC

```bash
go get go.opentelemetry.io/contrib/instrumentation/google.golang.org/grpc/otelgrpc
```

```go
import "go.opentelemetry.io/contrib/instrumentation/google.golang.org/grpc/otelgrpc"

// Server
server := grpc.NewServer(grpc.StatsHandler(otelgrpc.NewServerHandler()))

// Client
conn, err := grpc.NewClient(addr, grpc.WithStatsHandler(otelgrpc.NewClientHandler()))
```

### Database

```bash
go get github.com/XSAM/otelsql
```

```go
import "github.com/XSAM/otelsql"

db, err := otelsql.Open("postgres", dsn)
```

Pass the request `ctx` to `db.QueryContext` and the other `...Context` methods so query spans nest under the request span.

## Custom spans

```go
import (
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
)

var tracer = otel.Tracer("my-app")

func processOrder(ctx context.Context, orderID string) error {
	ctx, span := tracer.Start(ctx, "process-order")
	defer span.End()

	span.SetAttributes(
		attribute.String("order.id", orderID),
		attribute.String("payment.method", "card"),
	)

	if err := chargePayment(ctx, orderID); err != nil {
		span.RecordError(err)
		span.SetStatus(codes.Error, err.Error())
		return err
	}
	return nil
}
```

Always pass `ctx` down the call chain so child spans link to their parent.

Service map edges come from instrumented client spans that propagate `traceparent` to an instrumented callee, not from attributes such as `peer.service`. See [Service map](/docs/explore/service-map).

## Attributes Maple uses

Most attributes are optional. These unlock specific features.

### Commits and GitHub

Set `vcs.ref.head.revision` (the full 40-character commit SHA) and `vcs.repository.url.full` on the resource. `vcs.ref.head.revision` drives deploy markers and the **Recent deploys** panel on each service page. With the [GitHub integration](/docs/integrations/github), the two attributes also drive commit hover cards on traces. Read the SHA from your CI or host at build time, such as `GITHUB_SHA` or `VERCEL_GIT_COMMIT_SHA`, not from `git` at runtime:

```bash
export OTEL_RESOURCE_ATTRIBUTES="deployment.environment.name=${DEPLOYMENT_ENV:-development},vcs.repository.url.full=https://github.com/acme/api,vcs.ref.head.revision=$GITHUB_SHA"
```

### Databases

`otelsql` and `otelpgx` wrap `database/sql` and `pgx` and set the `db.*` attributes for you. For a driver without instrumentation, set them on a `Client` span:

```go
import "go.opentelemetry.io/otel/trace"

ctx, span := tracer.Start(ctx, "SELECT users",
	trace.WithSpanKind(trace.SpanKindClient),
	trace.WithAttributes(
		attribute.String("db.system.name", "postgresql"),
		attribute.String("db.namespace", "app"),
		attribute.String("db.query.text", "SELECT * FROM users WHERE id = $1"),
	),
)
defer span.End()
```

`db.system.name` and `db.namespace` draw the database node on the [service map](/docs/explore/service-map). `db.query.text` groups statements into query shapes, so record it with placeholders, not bound values. See [Database queries](/docs/concepts/otel-conventions#database-queries) for the full list.

## Log correlation

The `otelslog` bridge sends `log/slog` records to the logger provider configured above. Records logged with a context that holds an active span carry its trace and span IDs:

```bash
go get go.opentelemetry.io/contrib/bridges/otelslog
```

```go
import "go.opentelemetry.io/contrib/bridges/otelslog"

logger := otelslog.NewLogger("my-app")
logger.InfoContext(ctx, "Order processed", "order_id", orderID)
```

Use the `...Context` methods. Without the context, the bridge cannot find the active span.

## Sampling

The SDK records every trace by default. To keep a share of new traces, set the standard sampler variables. `sdktrace.NewTracerProvider` reads them when you pass no `WithSampler` option:

```bash
export OTEL_TRACES_SAMPLER="parentbased_traceidratio"
export OTEL_TRACES_SAMPLER_ARG="0.1" # keep 10% of new traces
```

`parentbased_traceidratio` follows the decision of the caller for requests that arrive with a `traceparent`, so a trace is kept or dropped as a whole across services. Maple can only weight sampled spans back up to the traffic you served when the sample rate reaches it, as a `th` value in `tracestate` or a `SampleRate` span attribute. Read [Sampling and throughput](/docs/concepts/sampling-throughput) before you turn sampling on.

## Shutdown and flush

The batchers export in the background, so the last batch is lost unless the providers shut down. `initTelemetry` returns a function that shuts down the tracer, meter and logger providers, which flushes them. `main` defers it, so it runs when `main` returns. `os.Exit` and `log.Fatal` skip deferred calls, so call the shutdown function before them. In a server, stop on `SIGTERM` with `signal.NotifyContext`, let `main` return, and give the shutdown a context with a timeout of a few seconds.

## Verify

1. Start your application and send it a few requests.
2. In Maple, open **Explore → Traces**. The SDK sends spans in batches every 5 seconds by default, and metrics every 60 seconds.
3. Each request should show up as one trace with a single root server span, and child spans for the queries and outgoing calls it made. `otelhttp` names the server span with the operation name you pass to `NewHandler`, and records the route in `http.route`.

Your service also appears on the **Services** page once its first spans arrive.

## Troubleshooting

- **`401` responses.** The key is wrong, was copied from the other region, or the header is malformed. The header must be `Authorization: Bearer YOUR_INGEST_KEY`. In `OTEL_EXPORTER_OTLP_HEADERS` it is written `Authorization=Bearer%20YOUR_INGEST_KEY`. See [Ingest API status codes](/docs/reference/ingest#status-codes).
- **Wrong path or port.** Maple accepts OTLP over HTTP and gRPC on port 443. This guide uses the `otlp*http` exporters; the `otlp*grpc` ones also work with the base URL and no port. For the HTTP exporters, `WithEndpointURL` takes the full URL including `/v1/traces`; `OTEL_EXPORTER_OTLP_ENDPOINT` takes only the base URL.
- **Network.** From the machine running the app, run `curl -i https://ingest.maple.dev/v1/traces -X POST`. Any HTTP status code means the host can reach Maple. A timeout or DNS error means a firewall or proxy is blocking outbound HTTPS.
- **Nothing exported.** Call the shutdown function before `main` returns so the batchers flush. Code that calls `os.Exit` or `log.Fatal` skips deferred calls. Register an error handler with `otel.SetErrorHandler` to print export failures.

For handlers, levels and trace IDs on every log line with `log/slog`, see [Go slog: structured logging](/guides/go-slog).

## Next steps

- [Explore traces](/docs/explore/traces)
- [Track errors](/docs/errors/overview)
- [Create alert rules](/docs/alerting/alert-rules)
- [OpenTelemetry conventions](/docs/concepts/otel-conventions)
