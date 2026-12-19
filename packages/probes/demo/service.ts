import assert from "node:assert/strict"
import { context } from "@opentelemetry/api"
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks"
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace"
import { poll } from "../src/index.ts"
import { charge } from "./checkout.ts"
import { probes } from "./register.ts"

const exporter = new InMemorySpanExporter()
const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] })
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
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
	assert.equal(exporter.getFinishedSpans().length, 3)
} finally {
	probes.close()
	await provider.shutdown()
	context.disable()
}
