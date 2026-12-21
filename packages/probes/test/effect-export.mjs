// The packed pilot and Maple's own tracer share only Effect. No global OpenTelemetry provider.
import assert from "node:assert/strict"
import { once } from "node:events"
import { createServer } from "node:http"
import { Clock, Effect, Layer } from "effect"
import { Maple } from "@maple-dev/effect-sdk/server"
import { probes } from "./effect-register.ts"
import { quote } from "./effect-app.ts"

const scope = { service: "checkout", environment: "staging" }
const reported = Promise.withResolvers()
const spans = []
const server = createServer((req, res) => {
	let body = ""
	req.setEncoding("utf8")
	req.on("data", (chunk) => {
		body += chunk
	})
	req.on("end", () => {
		if (req.url.startsWith("/v2/")) {
			assert.equal(req.headers.authorization, "Bearer probe-test")
			if (req.method === "GET") {
				return res.end(
					JSON.stringify({
						...scope,
						snapshot: {
							revision: 1,
							target: "Pricing.quote",
							span_name: "Pricing.quote",
							parameter: "plan",
							expires_at_ms: Effect.runSync(Clock.currentTimeMillis) + 30000,
							max_events: 1,
						},
					}),
				)
			}
			assert.equal(req.url, "/v2/probe_reports")
			reported.resolve(JSON.parse(body))
		} else if (req.url === "/v1/traces") {
			for (const resource of JSON.parse(body).resourceSpans)
				for (const scope of resource.scopeSpans) spans.push(...scope.spans)
		}
		res.end()
	})
})
server.listen(0, "127.0.0.1")
await once(server, "listening")
try {
	const endpoint = "http://127.0.0.1:" + server.address().port
	/** @type {Layer.Layer<never>} */
	const telemetry = Layer.merge(
		Maple.layer({
			serviceName: scope.service,
			environment: scope.environment,
			endpoint,
			ingestKey: "ingest-test",
			traceSampleRate: 1,
		}),
		probes.layer({ ...scope, apiUrl: endpoint, apiKey: "probe-test", reportTargets: true }),
	)
	const saved = quote("pro")
	await Effect.runPromise(
		Effect.gen(function* () {
			const report = yield* Effect.promise(() => reported.promise)
			assert.equal(report.revision, 1)
			assert.deepEqual(report.targets, probes.manifest().targets)
			yield* saved
			yield* quote("free")
		}).pipe(Effect.withSpan("POST /checkout"), Effect.provide(telemetry)),
	)
	assert.equal(probes.manifest().revision, undefined)
	const root = spans.find((s) => s.name === "POST /checkout")
	const quotes = spans.filter((s) => s.name === "Pricing.quote")
	assert.equal(quotes.length, 2)
	assert.equal(quotes[0].parentSpanId, root.spanId)
	assert.equal(quotes[0].events.length, 1)
	assert.equal(quotes[1].events.length, 0)
	const event = quotes[0].events[0]
	assert.equal(event.name, "maple.probe")
	const attributes = Object.fromEntries(event.attributes.map(({ key, value }) => [key, value]))
	assert.equal(attributes["maple.probe.arg.plan"].stringValue, "pro")
	assert.equal(attributes["maple.probe.target"].stringValue, "Pricing.quote")
	assert.equal(Number(attributes["maple.probe.revision"].intValue), 1)
} finally {
	server.close()
}
