---
"@maple-dev/effect-sdk": minor
---

Add `Maple.profilingLayer()` for Node.js and Bun. It exports CPU profiles and links samples to spans from your existing Effect tracer while preserving its context hook. Use `Maple.profilingLayer({ serviceName: "my-app" }).pipe(Layer.provideMerge(MyTracerLive))` to keep your current OpenTelemetry provider and exporters.
