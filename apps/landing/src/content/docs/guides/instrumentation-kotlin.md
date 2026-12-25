---
title: "Kotlin & Ktor OpenTelemetry setup"
description: "Instrument Kotlin, Ktor, and Spring Boot apps with the OpenTelemetry Java agent or SDK to send traces, logs, and metrics to Maple."
group: "Instrumentation"
order: 11
navLabel: "Kotlin"
sdk: "kotlin"
---

This guide instruments a Kotlin JVM application (Ktor, Spring Boot or plain JVM) so it sends traces, logs and metrics to Maple. Kotlin runs on the JVM, so the OpenTelemetry Java agent works without code changes. For Android, see the [opentelemetry-android](https://github.com/open-telemetry/opentelemetry-android) project.

To have a coding agent do this setup, use the [maple-onboard](https://github.com/MapleTechLabs/maple/tree/main/skills/maple-onboard) skill. To check an existing setup, use [maple-audit](https://github.com/MapleTechLabs/maple/tree/main/skills/maple-audit).

## Prerequisites

- Kotlin 1.9+ on JDK 11+
- An ingest key from **Settings → Ingestion** in Maple. Use the private key (`maple_sk_…`) for server applications.

## Install

Download the agent jar from the [opentelemetry-java-instrumentation releases](https://github.com/open-telemetry/opentelemetry-java-instrumentation/releases):

```bash
curl -L -o opentelemetry-javaagent.jar \
  https://github.com/open-telemetry/opentelemetry-java-instrumentation/releases/latest/download/opentelemetry-javaagent.jar
```

## Configure

Start your application with the agent attached:

```bash
java \
  -javaagent:opentelemetry-javaagent.jar \
  -Dotel.service.name=my-kotlin-app \
  -Dotel.exporter.otlp.endpoint=https://ingest.maple.dev \
  -Dotel.exporter.otlp.protocol=http/protobuf \
  -Dotel.exporter.otlp.headers="Authorization=Bearer YOUR_INGEST_KEY" \
  -Dotel.resource.attributes="deployment.environment.name=production,vcs.repository.url.full=https://github.com/acme/my-kotlin-app" \
  -jar build/libs/app.jar
```

For an EU organization, use `https://ingest.eu.maple.dev`. The endpoint is the base URL: the agent appends `/v1/traces`, `/v1/logs` and `/v1/metrics` itself.

A `-Dotel.*` system property wins over the matching environment variable. To send to [Maple Local](/docs/local-mode) during development, drop the `-Dotel.exporter.otlp.endpoint` flag and set `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318`, or point the flag at that address.

The agent (version 2.x) exports traces, metrics and logs over OTLP by default, so there is no separate metrics or logs setup. `http/protobuf` is already its default protocol. Setting it explicitly does no harm and documents what you expect.

## Environment variables

Every `-Dotel.*` property has an environment variable equivalent, which suits containers:

```bash
export JAVA_TOOL_OPTIONS="-javaagent:/opt/opentelemetry-javaagent.jar"
export OTEL_SERVICE_NAME="my-kotlin-app"
export OTEL_EXPORTER_OTLP_ENDPOINT="https://ingest.maple.dev"
export OTEL_EXPORTER_OTLP_PROTOCOL="http/protobuf"
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer%20YOUR_INGEST_KEY"
export OTEL_RESOURCE_ATTRIBUTES="deployment.environment.name=production,vcs.repository.url.full=https://github.com/acme/my-kotlin-app"
```

## Auto-instrumentation

The agent instruments Ktor, Spring, gRPC, JDBC, Kafka and [many more libraries](https://github.com/open-telemetry/opentelemetry-java-instrumentation/blob/main/docs/supported-libraries.md). Each incoming request becomes a server span, and queries and outgoing HTTP calls become child spans. The agent also reports JVM runtime metrics such as memory, garbage collection and thread counts.

## Manual SDK setup

Use the manual SDK setup when you cannot attach the agent, for example in native images or restricted runtimes.

### Install dependencies

In `build.gradle.kts`:

```kotlin
dependencies {
    implementation(platform("io.opentelemetry:opentelemetry-bom:1.51.0"))
    implementation("io.opentelemetry:opentelemetry-api")
    implementation("io.opentelemetry:opentelemetry-sdk")
    implementation("io.opentelemetry:opentelemetry-exporter-otlp")
}
```

### Configure the SDK

```kotlin
// Telemetry.kt
import io.opentelemetry.api.common.Attributes
import io.opentelemetry.api.trace.propagation.W3CTraceContextPropagator
import io.opentelemetry.context.propagation.ContextPropagators
import io.opentelemetry.exporter.otlp.http.logs.OtlpHttpLogRecordExporter
import io.opentelemetry.exporter.otlp.http.metrics.OtlpHttpMetricExporter
import io.opentelemetry.exporter.otlp.http.trace.OtlpHttpSpanExporter
import io.opentelemetry.sdk.OpenTelemetrySdk
import io.opentelemetry.sdk.logs.SdkLoggerProvider
import io.opentelemetry.sdk.logs.export.BatchLogRecordProcessor
import io.opentelemetry.sdk.metrics.SdkMeterProvider
import io.opentelemetry.sdk.metrics.export.PeriodicMetricReader
import io.opentelemetry.sdk.resources.Resource
import io.opentelemetry.sdk.trace.SdkTracerProvider
import io.opentelemetry.sdk.trace.export.BatchSpanProcessor
import io.opentelemetry.sdk.trace.samplers.Sampler

private val MAPLE_ENDPOINT =
    (System.getenv("OTEL_EXPORTER_OTLP_ENDPOINT").takeUnless { it.isNullOrEmpty() } ?: "https://ingest.maple.dev").trimEnd('/') // EU: https://ingest.eu.maple.dev
private const val MAPLE_AUTH = "Bearer YOUR_INGEST_KEY"

object Telemetry {
    fun init(): OpenTelemetrySdk {
        val resource = Resource.getDefault().merge(
            Resource.create(
                Attributes.builder()
                    .put("service.name", "my-kotlin-app")
                    .put("deployment.environment.name", System.getenv("DEPLOYMENT_ENV") ?: "development")
                    .put("vcs.repository.url.full", "https://github.com/acme/my-kotlin-app")
                    .build()
            )
        )

        val tracerProvider = SdkTracerProvider.builder()
            .setResource(resource)
            .setSampler(Sampler.parentBased(Sampler.alwaysOn()))
            .addSpanProcessor(
                BatchSpanProcessor.builder(
                    OtlpHttpSpanExporter.builder()
                        .setEndpoint("$MAPLE_ENDPOINT/v1/traces")
                        .addHeader("Authorization", MAPLE_AUTH)
                        .build()
                ).build()
            )
            .build()

        val meterProvider = SdkMeterProvider.builder()
            .setResource(resource)
            .registerMetricReader(
                PeriodicMetricReader.builder(
                    OtlpHttpMetricExporter.builder()
                        .setEndpoint("$MAPLE_ENDPOINT/v1/metrics")
                        .addHeader("Authorization", MAPLE_AUTH)
                        .build()
                ).build()
            )
            .build()

        val loggerProvider = SdkLoggerProvider.builder()
            .setResource(resource)
            .addLogRecordProcessor(
                BatchLogRecordProcessor.builder(
                    OtlpHttpLogRecordExporter.builder()
                        .setEndpoint("$MAPLE_ENDPOINT/v1/logs")
                        .addHeader("Authorization", MAPLE_AUTH)
                        .build()
                ).build()
            )
            .build()

        val sdk = OpenTelemetrySdk.builder()
            .setTracerProvider(tracerProvider)
            .setMeterProvider(meterProvider)
            .setLoggerProvider(loggerProvider)
            .setPropagators(ContextPropagators.create(W3CTraceContextPropagator.getInstance()))
            .buildAndRegisterGlobal()

        Runtime.getRuntime().addShutdownHook(Thread { sdk.close() })
        return sdk
    }
}
```

The endpoint comes from `OTEL_EXPORTER_OTLP_ENDPOINT` when it is set, with Maple's cloud URL as the fallback, and the code appends each signal path. Set `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318` to send to [Maple Local](/docs/local-mode). Maple Local ignores the `Authorization` header unless you started it with an ingest key of its own.

The example puts the key in source. An ingest key can only write telemetry to your organization. It cannot read data or call the Maple API. Keeping it in source means the SDK always starts with a complete configuration, so a deploy that is missing an environment variable cannot silently turn telemetry off. That is fine for private code. In a public repository, read the key from an environment variable or your secret store instead.

Call `Telemetry.init()` once, first thing in `main`. It registers the SDK globally, so calling it a second time throws.

### Ktor

Without the agent, add the Ktor instrumentation library for server and client spans:

```kotlin
dependencies {
    implementation("io.opentelemetry.instrumentation:opentelemetry-ktor-3.0:2.16.0-alpha")
}
```

```kotlin
import io.ktor.client.HttpClient
import io.ktor.client.engine.cio.CIO
import io.ktor.server.application.Application
import io.ktor.server.application.install
import io.opentelemetry.api.GlobalOpenTelemetry
import io.opentelemetry.instrumentation.ktor.v3_0.KtorClientTelemetry
import io.opentelemetry.instrumentation.ktor.v3_0.KtorServerTelemetry

fun Application.configureMonitoring() {
    install(KtorServerTelemetry) {
        setOpenTelemetry(GlobalOpenTelemetry.get())
    }
}

val client = HttpClient(CIO) {
    install(KtorClientTelemetry) {
        setOpenTelemetry(GlobalOpenTelemetry.get())
    }
}
```

## Spring Boot

Spring Boot apps in Kotlin work the same as Java apps. Use the agent, or for GraalVM native images use the [OpenTelemetry Spring Boot starter](https://opentelemetry.io/docs/zero-code/java/spring-boot-starter/), which reads the same `otel.*` properties:

```kotlin
implementation(platform("io.opentelemetry.instrumentation:opentelemetry-instrumentation-bom:2.16.0"))
implementation("io.opentelemetry.instrumentation:opentelemetry-spring-boot-starter")
```

## Sampling

The SDK keeps every trace by default. To keep a share of them, use a parent-based ratio sampler. With the agent, set it through the environment (or the matching `-Dotel.traces.sampler` properties):

```bash
export OTEL_TRACES_SAMPLER=parentbased_traceidratio
export OTEL_TRACES_SAMPLER_ARG=0.1   # keep 10% of new traces
```

With the manual SDK, which does not read these variables, change the sampler in `Telemetry.init()`:

```kotlin
.setSampler(Sampler.parentBased(Sampler.traceIdRatioBased(0.1)))
```

The ratio applies to traces that start in this service. A request that arrives with a `traceparent` header follows the caller's decision, so a trace is kept or dropped as a whole across services. Sampling changes how Maple counts requests, so read [Sampling and throughput](/docs/concepts/sampling-throughput) before you lower the ratio.

## Shutdown and flush

Spans, logs and metrics are exported in batches, so the last ones are still in memory when the process stops. The agent flushes them on a normal JVM exit. With the manual SDK, the shutdown hook in `Telemetry.init()` calls `sdk.close()`, which flushes and stops every provider. A hook does not run on `kill -9` or a crash, so a process killed that way loses its last batch.

In a short-lived job, flush before the end of `main` instead of waiting for the hook:

```kotlin
fun main() {
    Telemetry.init().use {
        runJob()
    }
}
```

## Custom spans

```kotlin
import io.opentelemetry.api.GlobalOpenTelemetry
import io.opentelemetry.api.trace.Span
import io.opentelemetry.api.trace.StatusCode
import io.opentelemetry.api.trace.Tracer

private val tracer = GlobalOpenTelemetry.getTracer("my-app")

inline fun <T> Tracer.span(name: String, block: (Span) -> T): T {
    val span = spanBuilder(name).startSpan()
    return span.makeCurrent().use {
        try {
            block(span)
        } catch (e: Throwable) {
            span.recordException(e)
            span.setStatus(StatusCode.ERROR, e.message ?: "")
            throw e
        } finally {
            span.end()
        }
    }
}

fun processOrder(orderId: String) = tracer.span("process-order") { span ->
    span.setAttribute("order.id", orderId)
    span.setAttribute("payment.method", "card")
    chargePayment(orderId)
}
```

`makeCurrent()` binds the span to the current thread. In coroutines that switch threads, wrap the work in `withContext(Context.current().asContextElement())` from the `opentelemetry-extension-kotlin` library so the span follows the coroutine.

Service map edges come from instrumented client spans that propagate `traceparent` to an instrumented callee, not from attributes such as `peer.service`. See [Service map](/docs/explore/service-map).

## Attributes Maple uses

Most attributes are optional. These unlock specific features.

### Commits and GitHub

Set `vcs.ref.head.revision` (the full 40-character commit SHA) and `vcs.repository.url.full` on the resource. `vcs.ref.head.revision` drives deploy markers and the **Recent deploys** panel on each service page. With the [GitHub integration](/docs/integrations/github), the two attributes also drive commit hover cards on traces. Read the SHA from your CI or host at build time, such as `GITHUB_SHA` or `VERCEL_GIT_COMMIT_SHA`, not from `git` at runtime:

```bash
export OTEL_RESOURCE_ATTRIBUTES="deployment.environment.name=production,vcs.repository.url.full=https://github.com/acme/api,vcs.ref.head.revision=$GITHUB_SHA"
```

### Databases

The Java agent instruments JDBC, R2DBC and the Mongo and Redis clients, and sets the `db.*` attributes for you. Without the agent, set them on a `Client` span:

```kotlin
import io.opentelemetry.api.trace.SpanKind

val span = tracer.spanBuilder("SELECT users")
    .setSpanKind(SpanKind.CLIENT)
    .setAttribute("db.system.name", "postgresql")
    .setAttribute("db.namespace", "app")
    .setAttribute("db.query.text", "SELECT * FROM users WHERE id = ?")
    .startSpan()
try {
    span.makeCurrent().use { findUser(id) }
} finally {
    span.end()
}
```

`db.system.name` and `db.namespace` draw the database node on the [service map](/docs/explore/service-map). `db.query.text` groups statements into query shapes, so record it with placeholders, not bound values. See [Database queries](/docs/concepts/otel-conventions#database-queries) for the full list.

## Log correlation

With the agent, Logback, Log4j2 and JUL records are exported as OpenTelemetry log records with the active trace and span IDs, so Maple links each log line to its trace. The agent also puts `trace_id` and `span_id` into the MDC if you want them in your console output:

```xml
<!-- src/main/resources/logback.xml -->
<encoder>
    <pattern>%d{HH:mm:ss.SSS} %-5level trace_id=%X{trace_id} span_id=%X{span_id} - %msg%n</pattern>
</encoder>
```

With the manual SDK, add the `opentelemetry-logback-appender-1.0` library, register its `OpenTelemetryAppender` in `logback.xml`, and call `OpenTelemetryAppender.install(openTelemetry)` after `Telemetry.init()`.

## Verify

1. Start your application and send it a few requests.
2. In Maple, open **Explore → Traces**. The agent sends spans in batches every 5 seconds by default, and metrics every 60 seconds.
3. Each request should show up as one trace with a single root server span, named after the method and route (for example `GET /api/orders`), and child spans for the queries and outgoing calls it made.

Your service also appears on the **Services** page once its first spans arrive.

## Troubleshooting

- **`401` responses.** The key is wrong, was copied from the other region, or the header is malformed. The header must be `Authorization: Bearer YOUR_INGEST_KEY`. In `otel.exporter.otlp.headers` it is written `Authorization=Bearer YOUR_INGEST_KEY`, and in `OTEL_EXPORTER_OTLP_HEADERS` it is `Authorization=Bearer%20YOUR_INGEST_KEY`. See [Ingest API status codes](/docs/reference/ingest#status-codes).
- **Wrong path or port.** Maple's [ingest API](/docs/reference/ingest) accepts `http/protobuf` and `grpc` on port 443, so never add `:4317` or `:4318` to the cloud endpoint. [Maple Local](/docs/local-mode) accepts OTLP over HTTP only, on port `4318`, so keep `http/protobuf` when you send to it. The agent endpoint is the base URL, while `setEndpoint` in the manual SDK takes the full signal path (`/v1/traces`).
- **Network.** From the machine running the app, run `curl -i https://ingest.maple.dev/v1/traces -X POST`. Any HTTP status code means the host can reach Maple. A timeout or DNS error means a firewall or proxy is blocking outbound HTTPS.
- **Nothing exported.** Check the startup log for a line from the OpenTelemetry agent; if it is missing, the `-javaagent` flag is not reaching the JVM. Add `-Dotel.javaagent.debug=true` to print spans and export errors.

## Next steps

- [Explore traces](/docs/explore/traces)
- [Track errors](/docs/errors/overview)
- [Create alert rules](/docs/alerting/alert-rules)
- [OpenTelemetry conventions](/docs/concepts/otel-conventions)
