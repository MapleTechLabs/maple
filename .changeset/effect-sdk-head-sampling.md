---
"@maple-dev/effect-sdk": minor
---

Add head sampling, more OpenTelemetry environment variables and baggage attributes. All of it is opt-in: with no new option or variable set, the SDK exports what it did before.

- `traceSampleRate` on `Maple.layer`, `MapleFlush.make` and the Cloudflare `make`: the share of new traces to export, `0` to `1`. The decision is made from the trace id where a trace starts, and a span that joins a trace follows that trace's decision. Kept traces carry the W3C threshold (`tracestate: ot=th:...`), so Maple weights them by the inverse of the rate.
- `OTEL_TRACES_SAMPLER` and `OTEL_TRACES_SAMPLER_ARG` set the same sampler on `Maple.layer` and `MapleFlush.make` when the option is not passed (`always_on`, `always_off`, `traceidratio` and their `parentbased_` forms).
- `OTEL_EXPORTER_OTLP_HEADERS` adds headers to the trace, log, metric and profile export requests when `OTEL_EXPORTER_OTLP_ENDPOINT` is the endpoint in use. They are ignored for any other endpoint, so a credential set for another backend is never sent to Maple. The SDK's own headers win, and an ingest key replaces an `Authorization` entry.
- `baggageAttributes` on every preset: an allowlist of W3C Baggage keys copied onto each span as attributes. On a server they are read from the `baggage` header of the request being served; baggage set through Effect's `HttpTraceContext.CurrentBaggage` (effect 4.1.8 or later) wins. Off by default.
