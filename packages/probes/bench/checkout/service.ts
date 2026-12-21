import { EventEmitter } from "node:events"
import assert from "node:assert/strict"
import { context, SpanStatusCode } from "@opentelemetry/api"
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks"
import { JsonTraceSerializer } from "@opentelemetry/otlp-transformer"
import { resourceFromAttributes } from "@opentelemetry/resources"
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace"
import type { Snapshot } from "../../src/index.ts"
import { probes } from "./register.ts"
import { charge, load, route } from "./operations.ts"

const incident = process.argv[2]
const exporter = new InMemorySpanExporter()
const provider = new TracerProvider({
	resource: resourceFromAttributes({ "service.name": "checkout", "deployment.environment.name": "test" }),
	spanProcessors: [new SimpleSpanProcessor({ exporter })],
})
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
const tracer = provider.getTracer("checkout")

function traced(name: string, operation: (traceId: string) => Promise<void>) {
	return tracer.startActiveSpan(name, async (span) => {
		try {
			await operation(span.spanContext().traceId)
		} catch (error) {
			span.setStatus({ code: SpanStatusCode.ERROR, message: "Checkout failed" })
			throw error
		} finally {
			span.end()
		}
	})
}

async function checkout(affected: boolean) {
	const fault = affected ? incident : undefined
	let traceId: string | undefined
	try {
		await traced("POST /checkout", async (id) => {
			traceId = id
			await traced("SELECT inventory", () => load(fault === "batch" ? 512 : 8))
			await traced("payments.charge", () => charge(fault === "provider" ? "orion" : "nova"))
			await traced("checkout.route", () =>
				route(fault === "branch" ? "deferred" : "direct", fault === "shared"),
			)
			if (fault === "visible")
				await traced("shipping.quote", async () => {
					throw new Error("Checkout failed")
				})
		})
		assert.ok(fault !== "branch" && fault !== "shared" && fault !== "visible")
	} catch (error) {
		assert.ok(fault === "branch" || fault === "shared" || fault === "visible")
		assert.equal((error as Error).message, "Checkout failed")
	}
	assert.ok(traceId)
	return traceId
}

// One process per pair. Keep the original module bindings alive across activation and stop.
try {
	for await (const [snapshot] of EventEmitter.on(process, "message", { close: ["disconnect"] })) {
		const { config, compare } = snapshot as { config: Snapshot; compare: boolean }
		const status = probes.apply(config)
		const referenceTraceId = config.revision === 0 || compare ? await checkout(false) : undefined
		const traceId = await checkout(true)
		await provider.forceFlush()
		const spans = exporter.getFinishedSpans()
		// Export order is independent of request identity, including on the error path.
		const eventTraceIds = spans.flatMap((span) =>
			span.events.filter((event) => event.name === "maple.probe").map(() => span.spanContext().traceId),
		)
		const expected = referenceTraceId ? [referenceTraceId, traceId] : [traceId]
		assert.deepEqual(eventTraceIds.sort(), status === "active" ? expected.sort() : [])
		const bytes = JsonTraceSerializer.serializeRequest(spans)
		assert.ok(bytes)
		process.send?.({
			status,
			manifest: probes.manifest(),
			traces: new TextDecoder().decode(bytes),
			events: eventTraceIds.length,
			referenceTraceId,
			traceId,
		})
		exporter.reset()
	}
} finally {
	probes.close()
	await provider.shutdown()
	context.disable()
}
