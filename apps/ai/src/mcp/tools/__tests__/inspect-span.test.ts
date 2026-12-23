import { describe, expect, it } from "vitest"
import { Schema, String as Str } from "effect"
import { McpToolOutputs, type InspectSpanOutput } from "@maple/mcp-outputs"
import type { SpanDetailResult } from "@maple/query-engine/observability"

import { renderToolDoc } from "../../lib/tool-doc"
import { registerInspectSpanTool, spanDetailOutput } from "../inspect-span"
import type { McpToolRegistrar } from "../types"
import { ignoreFamily } from "../types"

/** The tool's render, fed the output through its schema the way the registry decodes it. */
let renderOutput: (output: typeof InspectSpanOutput.Type) => string = () =>
	expect.unreachable("inspect_span not registered")
const registrar: McpToolRegistrar = {
	family: ignoreFamily,
	define: (spec) => {
		if (spec.name !== "inspect_span") return
		renderOutput = (output) =>
			renderToolDoc(spec.render(Schema.decodeSync(McpToolOutputs[spec.name])(output)))
	},
}
registerInspectSpanTool(registrar)

const TRACE_ID = "0af7651916cd43dd8448eb211c80319c"
const SPAN_ID = "b7ad6b7169203331"

const found = (overrides: Partial<SpanDetailResult>): SpanDetailResult => ({
	found: true,
	traceId: TRACE_ID,
	spanId: SPAN_ID,
	spanAttributes: {},
	resourceAttributes: {},
	span: {
		spanName: "GET /orders",
		rawSpanName: "GET",
		serviceName: "api",
		spanKind: "Server",
		durationMs: 12,
		startTime: "2026-10-27 07:48:56.123",
		statusCode: "Unset",
		statusMessage: "",
	},
	...overrides,
})

const inspect = (result: SpanDetailResult) => {
	const output = spanDetailOutput(result)
	return { output, text: renderOutput(output) }
}

describe("inspect_span", () => {
	it("looks for the span's logs around the span, however old it is", () => {
		expect(inspect(found({})).text).toContain(
			`search_logs trace_id="${TRACE_ID}" span_id="${SPAN_ID}" start_time="2026-10-27 06:48:56" end_time="2026-10-27 08:48:56"`,
		)
	})

	it("keeps a renamed Worker custom span's stored name, ids, status and Cloudflare context", () => {
		const { output, text } = inspect(
			found({
				// `updateName()` rewrites the stored SpanName; `setStatus()` sets the span status.
				span: {
					spanName: "probe.upstream",
					serviceName: "maple-api",
					spanKind: "Internal",
					durationMs: 0,
					startTime: "2026-10-27 07:48:56.123",
					statusCode: "Error",
					statusMessage: "Probe failed",
				},
				spanAttributes: {
					cpu_time_ms: "0",
					wall_time_ms: "0",
					"cloudflare.ray_id": "8d2f1a3b4c5d6e7f",
				},
				resourceAttributes: { "cloud.platform": "cloudflare.workers", "faas.name": "maple-api" },
			}),
		)
		expect(output).toMatchObject({
			traceId: TRACE_ID,
			spanId: SPAN_ID,
			spanName: "probe.upstream",
			statusCode: "Error",
			statusMessage: "Probe failed",
			platform: {
				_tag: "cloudflare",
				scriptName: "maple-api",
				cpuTimeMs: 0,
				wallTimeMs: 0,
				rayId: "8d2f1a3b4c5d6e7f",
			},
		})
		expect(output).not.toHaveProperty("rawSpanName")
		expect(text).toContain(`Span ${SPAN_ID} (trace ${TRACE_ID})`)
		expect(text).toContain("Name: probe.upstream")
		expect(text).toContain('Status: Error: "Probe failed"')
		expect(text).toContain("Cloudflare Worker")
		expect(text).toContain("CPU time: 0ms")
		expect(text).toContain("Wall time: 0ms")
		expect(text).toContain("a 0ms span may still have done CPU work")
		// The raw maps are still there in full.
		expect(text).toContain('"cloudflare.ray_id": "8d2f1a3b4c5d6e7f"')
		expect(text).toContain('"cloud.platform": "cloudflare.workers"')
	})

	it("renders status codes with and without messages", () => {
		for (const [statusCode, statusMessage, line] of [
			["Unset", "", "Status: Unset"],
			["Ok", "", "Status: Ok"],
			["Error", "", "Status: Error"],
			["Error", "upstream 503", 'Status: Error: "upstream 503"'],
		] as const) {
			const base = found({})
			const span = base.span === undefined ? expect.unreachable("fixture has a span") : base.span
			const { output, text } = inspect({ ...base, span: { ...span, statusCode, statusMessage } })
			expect.soft(output.statusCode, String(statusCode)).toBe(statusCode)
			expect.soft(Str.split("\n")(text), String(statusCode)).toContain(line)
		}
	})

	describe("events, links, scope and sampling", () => {
		const event = (name: string, offsetMs: number, attributes: Record<string, string> = {}) => ({
			name,
			timestamp: "2026-10-27T07:48:56.123Z",
			offsetMs,
			attributes,
		})

		it("lists each event with its offset and attributes", () => {
			{
				const { output, text } = inspect(
					found({
						events: [
							event("cache.miss", 1.5, { "cache.key": "orders:42" }),
							event("exception", 8, {
								"exception.type": "TypeError",
								"exception.message": "x is not a function",
							}),
						],
					}),
				)
				expect.soft(output.eventCount).toBe(2)
				expect.soft(text).toContain("### Events (2)")
				expect.soft(text).toContain('+1.5ms "cache.miss"')
				expect.soft(text).toContain('    "cache.key": "orders:42"')
				expect.soft(text).toContain('    "exception.type": "TypeError"')
			}
			{
				// caps the events, keeps the exception and says how many were left out
				const { output, text } = inspect(
					found({
						events: [
							...Array.from({ length: 30 }, (_, index) => event("retry", index)),
							event("exception", 99, { "exception.type": "TimeoutError" }),
						],
					}),
				)
				expect.soft(output.eventCount).toBe(31)
				expect.soft(output.events).toHaveLength(20)
				// The exception is the last event in time and the first one kept.
				expect.soft(output.events?.at(-1)?.name).toBe("exception")
				expect.soft(output.events?.at(0)?.offsetMs).toBe(0)
				expect
					.soft(text)
					.toContain(
						"### Events (20 of 31 shown, 11 events left out; exception events are kept first)",
					)
			}
			{
				// clips long attribute text and counts the attributes it drops
				const stack = "at frame\n".repeat(400)
				const { output, text } = inspect(
					found({
						events: [
							event("exception", 3, {
								"exception.stacktrace": stack,
								...Object.fromEntries(
									Array.from({ length: 12 }, (_, index) => [`k${index}`, "v"]),
								),
							}),
						],
					}),
				)
				const kept = output.events?.[0]
				expect.soft(Object.keys(kept?.attributes ?? {})).toHaveLength(10)
				expect.soft(kept?.omittedAttributes).toBe(3)
				expect
					.soft(kept?.attributes["exception.stacktrace"])
					.toHaveLength(500 + `… (+${stack.length - 500} chars)`.length)
				expect.soft(text).toContain(`(+${stack.length - 500} chars)`)
				expect.soft(text).toContain("(+3 more attributes)")
			}
			{
				// keeps an exception's type and message when the attribute cut drops others
				const { output } = inspect(
					found({
						events: [
							event("exception", 3, {
								...Object.fromEntries(
									Array.from({ length: 12 }, (_, index) => [`app.k${index}`, "v"]),
								),
								"exception.type": "TypeError",
								"exception.message": "x is not a function",
							}),
						],
					}),
				)
				const kept = Object.keys(output.events?.[0]?.attributes ?? {})
				expect.soft(kept.slice(0, 2)).toEqual(["exception.message", "exception.type"])
				expect.soft(output.events?.[0]?.omittedAttributes).toBe(4)
			}
			{
				// bounds event names and attribute keys, and signs an event stamped before the span
				const { output, text } = inspect(
					found({ events: [event("n".repeat(900), -5, { ["k".repeat(900)]: "v" })] }),
				)
				const kept = output.events?.[0]
				expect.soft(kept?.name).toHaveLength(200 + "… (+700 chars)".length)
				expect
					.soft(Object.keys(kept?.attributes ?? {})[0])
					.toHaveLength(200 + "… (+700 chars)".length)
				expect.soft(text).toContain('-5.0ms "nnn')
				expect.soft(text).not.toContain("+-")
			}
			{
				// reads a weight that rounds to 1 in 1 as unsampled
				const { output, text } = inspect(found({ sampleRate: 1.005 }))
				expect.soft(output).not.toHaveProperty("sampleRate")
				expect.soft(text).not.toContain("Sampled")
			}
			{
				// shows links, the scope and the sampling weight
				const { output, text } = inspect(
					found({
						links: [
							{ traceId: TRACE_ID, spanId: "a1a1a1a1a1a1a1a1", traceState: "", attributes: {} },
							{
								traceId: "11111111111111111111111111111111",
								spanId: "b2b2b2b2b2b2b2b2",
								traceState: "vendor=1",
								attributes: { "messaging.message.id": "m-1" },
							},
						],
						scope: { name: "@acme/queue", version: "", schemaUrl: "", attributes: {} },
						sampleRate: 10.000000000000002,
					}),
				)
				expect.soft(output.linkCount).toBe(2)
				expect.soft(output.scope).toEqual({ name: "@acme/queue", version: "" })
				expect.soft(text).toContain("### Links (2)")
				expect.soft(text).toContain(`trace="${TRACE_ID}" span="a1a1a1a1a1a1a1a1" (same trace)`)
				expect.soft(text).toContain('    "messaging.message.id": "m-1"')
				expect.soft(text).toContain('Scope: "@acme/queue"')
				expect.soft(text).toContain("Sampled: 1 in 10: this stored span stands for about 10 spans")
				expect
					.soft(text)
					.toContain(
						`inspect_span trace_id="${TRACE_ID}" span_id="a1a1a1a1a1a1a1a1"\`: the span this one links to, in the same trace`,
					)
			}
		})

		it("adds nothing for a span with no events, links, scope or sampling", () => {
			const { output, text } = inspect(
				found({
					events: [],
					links: [],
					scope: { name: "", version: "", schemaUrl: "", attributes: {} },
					sampleRate: 1,
				}),
			)
			expect(output).toMatchObject({ events: [], eventCount: 0, links: [], linkCount: 0 })
			expect(output).not.toHaveProperty("scope")
			expect(output).not.toHaveProperty("sampleRate")
			expect(text).not.toContain("Events")
			expect(text).not.toContain("Links")
			expect(text).not.toContain("Sampled")
		})
	})

	describe("where the span ran", () => {
		it("offers links for the available resource attributes", () => {
			for (const [_label, resourceAttributes, infra] of [
				[
					"a pod with its namespace and node",
					{ "k8s.pod.name": "api-1", "k8s.namespace.name": "prod", "k8s.node.name": "node-a" },
					[
						{ kind: "pod", name: "api-1", namespace: "prod" },
						{ kind: "node", name: "node-a" },
					],
				],
				[
					"a node with its cluster",
					{ "k8s.node.name": "worker-1", "k8s.cluster.name": "eu-west-1" },
					[{ kind: "node", name: "worker-1", cluster: "eu-west-1" }],
				],
				[
					"a container without its host, then the host",
					{ "container.name": "api", "host.name": "vm-7" },
					[
						{ kind: "container", name: "api" },
						{ kind: "host", name: "vm-7" },
					],
				],
				["a bare host", { "host.name": "vm-7" }, [{ kind: "host", name: "vm-7" }]],
				[
					"a pod only, when host.name is the pod's hostname and the container is its own",
					{ "k8s.pod.name": "api-1", "host.name": "api-1", "container.name": "app" },
					[{ kind: "pod", name: "api-1" }],
				],
			] as const) {
				const { output } = inspect(found({ resourceAttributes }))
				expect.soft(output.infra, String(_label)).toEqual(infra)
			}
		})

		it("suggests inspect_infra with cluster for a cluster-tagged node span", () => {
			const { text } = inspect(
				found({
					resourceAttributes: { "k8s.node.name": "worker-1", "k8s.cluster.name": "eu-west-1" },
				}),
			)
			expect(text).toContain('inspect_infra kind="node" name="worker-1" cluster="eu-west-1"')
		})
	})
})
