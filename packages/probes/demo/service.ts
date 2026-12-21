import assert from "node:assert/strict"
import { context, trace, SpanKind } from "@opentelemetry/api"
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks"
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace"
import { poll } from "../src/index.ts"
import { charge } from "./checkout.ts"
import { probes } from "./register.ts"

const exporter = new InMemorySpanExporter()
const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] })
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
trace.setGlobalTracerProvider(provider)
const tracer = provider.getTracer("checkout")
assert.deepEqual(probes.boundTargets(), ["checkout.charge"])
async function request(phase: string) {
	await tracer.startActiveSpan("POST /checkout", async (span) => {
		try {
			assert.equal(await charge("stripe", "order-123"), "stripe:order-123")
		} finally {
			span.end()
		}
	})
	await provider.forceFlush()
	const span = exporter.getFinishedSpans().at(-1)
	assert.ok(span)
	console.log(JSON.stringify({ phase, traceId: span.spanContext().traceId, events: span.events }))
}
try {
	let discovered = false
	for await (const status of poll(
		probes,
		{
			apiUrl: `http://127.0.0.1:${process.argv[2]}`,
			apiKey: "demo-sdk",
			reportTargets: true,
			service: "checkout",
			environment: "local",
		},
		AbortSignal.timeout(5000),
		50,
	)) {
		assert.ok(status === "active" || status === "stopped", status)
		if (!discovered) {
			assert.equal(status, "stopped")
			await request("before")
			discovered = true
			continue
		}
		await request(status)
		if (status === "stopped") break
	}
	await provider.forceFlush()
	const requests = exporter.getFinishedSpans().filter((span) => span.kind === SpanKind.CLIENT)
	assert.deepEqual(
		requests.map((span) => span.name),
		Array(3).fill(["GET /v2/probes/config", "POST /v2/probe_reports"]).flat(),
	)
	for (const span of requests) {
		assert.equal(span.instrumentationScope.name, "maple-probes")
		assert.equal(span.parentSpanContext, undefined)
		assert.deepEqual(span.attributes, {
			"server.address": "127.0.0.1",
			"http.request.method": span.name.startsWith("GET") ? "GET" : "POST",
			"http.response.status_code": 200,
		})
	}
	assert.equal(exporter.getFinishedSpans().length, 9)
} finally {
	probes.close()
	await provider.shutdown()
	trace.disable()
	context.disable()
}
