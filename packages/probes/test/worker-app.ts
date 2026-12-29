// Run in workerd by worker.test.ts: a Worker that calls probe() and checks with Maple per request.
import { createProbes, probe } from "../src/probe.ts"

interface Env {
	readonly API_URL: string
}
let events: unknown[] = []
let probes: ReturnType<typeof createProbes> | undefined

export default {
	async fetch(_request: Request, env: Env, context: { waitUntil(promise: Promise<unknown>): void }) {
		probes ??= createProbes({
			apiUrl: env.API_URL,
			apiKey: "test",
			service: "worker",
			environment: "test",
			intervalMs: 0,
			// Stands in for the application's tracer, which is not under test.
			activeSpan: () => ({ addEvent: (name, attributes) => events.push({ name, attributes }) }),
		})
		context.waitUntil(probes.refresh())
		events = []
		probe("checkout.charge", { provider: "stripe" })
		return Response.json(events)
	},
}
