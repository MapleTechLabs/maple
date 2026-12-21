import assert from "node:assert/strict"
import { context } from "@opentelemetry/api"
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks"
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace"
import { charge } from "../demo/checkout.ts"
import { probes } from "../demo/register.ts"

const exporter = new InMemorySpanExporter()
const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] })
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
const tracer = provider.getTracer("test")
assert.equal(
	probes.apply({
		revision: 1,
		target: "checkout.charge",
		parameter: "provider",
		maxEvents: 3,
		expiresAt: Date.now() + 10_000,
	}),
	"active",
)

try {
	await Promise.all(
		["stripe", "offline"].map((name) =>
			tracer.startActiveSpan("POST /checkout", async (span) => {
				span.setAttribute("case", name)
				try {
					if (name === "offline") {
						await assert.rejects(charge(name, "42"), { message: "Provider unavailable" })
					} else {
						assert.equal(await charge(name, "42"), "stripe:42")
					}
				} finally {
					span.end()
				}
			}),
		),
	)
	await tracer.startActiveSpan("POST /checkout", async (span) => {
		span.setAttribute("case", "pending")
		const pending = charge("visa", "42")
		probes.apply({ revision: 2, target: null })
		assert.equal(await pending, "visa:42")
		span.end()
	})
	await provider.forceFlush()
	const calls = exporter
		.getFinishedSpans()
		.map((span) => [
			span.attributes.case,
			span.events.map((event) => event.attributes?.["maple.probe.arg.provider"]),
		])
	process.stdout.write(JSON.stringify(Object.fromEntries(calls)))
} finally {
	probes.close()
	await provider.shutdown()
	context.disable()
}
