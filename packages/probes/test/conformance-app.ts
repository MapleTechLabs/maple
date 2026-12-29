// The JavaScript side of conformance/run.ts. See "Checking an SDK" in protocol/README.md.
import { createInterface } from "node:readline"
import { context, trace } from "@opentelemetry/api"
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks"
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace"
import { createProbes, probe } from "../src/probe.ts"

const exporter = new InMemorySpanExporter()
const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] })
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
trace.setGlobalTracerProvider(provider)

const { env } = process
createProbes({
	apiUrl: env.MAPLE_PROBE_API_URL ?? "",
	apiKey: env.MAPLE_PROBE_SDK_KEY,
	service: env.MAPLE_PROBE_SERVICE ?? "",
	environment: env.MAPLE_PROBE_ENVIRONMENT ?? "",
	intervalMs: Number(env.MAPLE_PROBE_INTERVAL_MS),
	onProblem: () => undefined,
}).start()

for await (const line of createInterface({ input: process.stdin })) {
	const { span: name, target, values } = JSON.parse(line)
	try {
		if (name)
			provider.getTracer("conformance").startActiveSpan(name, (span) => {
				probe(target, values)
				span.end()
			})
		else probe(target, values)
		await provider.forceFlush()
		const events = exporter.getFinishedSpans().flatMap((span) => span.events)
		console.log(JSON.stringify({ events: events.map(({ name, attributes }) => ({ name, attributes })) }))
	} catch (error) {
		console.log(JSON.stringify({ error: String(error) }))
	}
	exporter.reset()
}
