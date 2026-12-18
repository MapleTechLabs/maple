import { describe, expect, it } from "vitest"
import { Array as Arr, Schema, String as Str } from "effect"
import { McpToolOutputs, type InspectSpanOutput } from "@maple/domain/mcp-outputs"
import type { SpanDetailResult } from "@maple/query-engine/observability"
import { MAX_NAME_CHARS, boundLinkedFrom } from "../../lib/span-detail-fields"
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

	it("adds nothing for a span whose projected cloudflare.* keys are empty", () => {
		const { output, text } = inspect(
			found({
				spanAttributes: { "http.route": "/orders", "cloudflare.colo": "", "cloud.platform": "" },
			}),
		)
		expect(output).not.toHaveProperty("platform")
		expect(text).not.toContain("Cloudflare")
		expect(text).not.toContain("Workers limits")
	})

	it("shows the stored name beside a rewritten HTTP display name", () => {
		const { output, text } = inspect(found({}))
		expect(output).toMatchObject({ spanName: "GET /orders", rawSpanName: "GET" })
		expect(text).toContain("Name: GET /orders")
		expect(text).toContain("Stored name: GET")
		// The follow-up reads the trace around the span's own start, not unbounded.
		expect(text).toContain(`inspect_trace trace_id="${TRACE_ID}" timestamp="2026-10-27 07:48:56"`)
	})

	it.each([
		["Unset", "", "Status: Unset"],
		["Ok", "", "Status: Ok"],
		["Error", "", "Status: Error"],
		["Error", "upstream 503", 'Status: Error: "upstream 503"'],
	])("renders status %s with message %j as %j", (statusCode, statusMessage, line) => {
		const base = found({})
		const span = base.span === undefined ? expect.unreachable("fixture has a span") : base.span
		const { output, text } = inspect({ ...base, span: { ...span, statusCode, statusMessage } })
		expect(output.statusCode).toBe(statusCode)
		expect(Str.split("\n")(text)).toContain(line)
	})

	it("summarizes a non-Cloudflare FaaS span from OpenTelemetry semantics", () => {
		const { output, text } = inspect(
			found({
				resourceAttributes: {
					"cloud.provider": "aws",
					"cloud.platform": "aws_lambda",
					"cloud.region": "eu-west-1",
					"faas.name": "checkout",
				},
				spanAttributes: { "faas.coldstart": "true" },
			}),
		)
		expect(output.platform).toEqual({
			_tag: "cloud",
			provider: "aws",
			platform: "aws_lambda",
			region: "eu-west-1",
			functionName: "checkout",
			coldStart: true,
		})
		expect(text).toContain("Cloud platform")
		expect(text).toContain("Cold start: true")
		expect(text).not.toContain("Workers limits")
	})

	it("reports a missing span without span fields or a platform", () => {
		const { output, text } = inspect({
			found: false,
			traceId: TRACE_ID,
			spanId: SPAN_ID,
			spanAttributes: {},
			resourceAttributes: {},
		})
		expect(output).toEqual({
			traceId: TRACE_ID,
			spanId: SPAN_ID,
			found: false,
			attributes: {},
			resourceAttributes: {},
		})
		expect(text).toContain(`Span ${SPAN_ID} not found in trace ${TRACE_ID}`)
		expect(text).not.toContain("Status:")
	})

	describe("events, links, scope and sampling", () => {
		const event = (name: string, offsetMs: number, attributes: Record<string, string> = {}) => ({
			name,
			timestamp: "2026-10-27T07:48:56.123Z",
			offsetMs,
			attributes,
		})

		it("lists each event with its offset and attributes", () => {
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
			expect(output.eventCount).toBe(2)
			expect(text).toContain("### Events (2)")
			expect(text).toContain('+1.5ms "cache.miss"')
			expect(text).toContain('    "cache.key": "orders:42"')
			expect(text).toContain('    "exception.type": "TypeError"')
		})

		it("caps the events, keeps the exception and says how many were left out", () => {
			const { output, text } = inspect(
				found({
					events: [
						...Array.from({ length: 30 }, (_, index) => event("retry", index)),
						event("exception", 99, { "exception.type": "TimeoutError" }),
					],
				}),
			)
			expect(output.eventCount).toBe(31)
			expect(output.events).toHaveLength(20)
			// The exception is the last event in time and the first one kept.
			expect(output.events?.at(-1)?.name).toBe("exception")
			expect(output.events?.at(0)?.offsetMs).toBe(0)
			expect(text).toContain(
				"### Events (20 of 31 shown, 11 events left out; exception events are kept first)",
			)
		})

		it("clips long attribute text and counts the attributes it drops", () => {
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
			expect(Object.keys(kept?.attributes ?? {})).toHaveLength(10)
			expect(kept?.omittedAttributes).toBe(3)
			expect(kept?.attributes["exception.stacktrace"]).toHaveLength(
				500 + `… (+${stack.length - 500} chars)`.length,
			)
			expect(text).toContain(`(+${stack.length - 500} chars)`)
			expect(text).toContain("(+3 more attributes)")
		})

		it("keeps an exception's type and message when the attribute cut drops others", () => {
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
			expect(kept.slice(0, 2)).toEqual(["exception.message", "exception.type"])
			expect(output.events?.[0]?.omittedAttributes).toBe(4)
		})

		it("bounds event names and attribute keys, and signs an event stamped before the span", () => {
			const { output, text } = inspect(
				found({ events: [event("n".repeat(900), -5, { ["k".repeat(900)]: "v" })] }),
			)
			const kept = output.events?.[0]
			expect(kept?.name).toHaveLength(200 + "… (+700 chars)".length)
			expect(Object.keys(kept?.attributes ?? {})[0]).toHaveLength(200 + "… (+700 chars)".length)
			expect(text).toContain('-5.0ms "nnn')
			expect(text).not.toContain("+-")
		})

		it("reads a weight that rounds to 1 in 1 as unsampled", () => {
			const { output, text } = inspect(found({ sampleRate: 1.005 }))
			expect(output).not.toHaveProperty("sampleRate")
			expect(text).not.toContain("Sampled")
		})

		it("shows links, the scope and the sampling weight", () => {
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
			expect(output.linkCount).toBe(2)
			expect(output.scope).toEqual({ name: "@acme/queue", version: "" })
			expect(text).toContain("### Links (2)")
			expect(text).toContain(`trace="${TRACE_ID}" span="a1a1a1a1a1a1a1a1" (same trace)`)
			expect(text).toContain('    "messaging.message.id": "m-1"')
			expect(text).toContain('Scope: "@acme/queue"')
			expect(text).toContain("Sampled: 1 in 10: this stored span stands for about 10 spans")
			expect(text).toContain(
				`inspect_span trace_id="${TRACE_ID}" span_id="a1a1a1a1a1a1a1a1"\`: the span this one links to, in the same trace`,
			)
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

	describe("flags and what the SDK dropped", () => {
		it("returns the flags decoded and each dropped count, and says the span is incomplete", () => {
			const { output, text } = inspect(
				found({
					flags: 0x301,
					droppedAttributesCount: 12,
					droppedEventsCount: 0,
					droppedLinksCount: 1,
				}),
			)
			expect(output).toMatchObject({
				flags: 0x301,
				sampledFlag: true,
				parentIsRemote: true,
				droppedAttributesCount: 12,
				droppedEventsCount: 0,
				droppedLinksCount: 1,
			})
			expect(text).toContain("Flags: 0x301: W3C sampled flag set, parent span ran in another process")
			expect(text).toContain("Dropped by SDK: 12 attributes, 1 link (the SDK cut them")
		})

		it("keeps a known zero as 0 and draws no dropped line for it", () => {
			const { output, text } = inspect(
				found({
					flags: 0x100,
					droppedAttributesCount: 0,
					droppedEventsCount: 0,
					droppedLinksCount: 0,
				}),
			)
			expect(output).toMatchObject({
				flags: 0x100,
				sampledFlag: false,
				parentIsRemote: false,
				droppedAttributesCount: 0,
				droppedEventsCount: 0,
				droppedLinksCount: 0,
			})
			expect(text).toContain("Flags: 0x100: W3C sampled flag clear")
			expect(text).not.toContain("another process")
			expect(text).not.toContain("Dropped by SDK")
		})

		it("leaves every field out for a span stored before they were recorded", () => {
			const { output, text } = inspect(
				found({
					flags: null,
					droppedAttributesCount: null,
					droppedEventsCount: null,
					droppedLinksCount: null,
				}),
			)
			expect(output).not.toHaveProperty("flags")
			expect(output).not.toHaveProperty("sampledFlag")
			expect(output).not.toHaveProperty("parentIsRemote")
			expect(output).not.toHaveProperty("droppedAttributesCount")
			expect(output).not.toHaveProperty("droppedEventsCount")
			expect(output).not.toHaveProperty("droppedLinksCount")
			expect(text).not.toContain("Flags")
			expect(text).not.toContain("Dropped by SDK")
		})

		it("reads flags of 0 as an SDK that reports none: the value stays, no bit is claimed", () => {
			const { output, text } = inspect(found({ flags: 0 }))
			expect(output).toMatchObject({ flags: 0 })
			expect(output).not.toHaveProperty("sampledFlag")
			expect(output).not.toHaveProperty("parentIsRemote")
			expect(text).not.toContain("Flags")
		})
	})

	describe("where the span ran", () => {
		it.each([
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
		])("offers %s", (_label, resourceAttributes, infra) => {
			const { output } = inspect(found({ resourceAttributes }))
			expect(output.infra).toEqual(infra)
		})

		it("suggests inspect_infra with the entity and the minutes around the span", () => {
			const { text } = inspect(
				found({ resourceAttributes: { "container.name": "api", "host.name": "vm-7" } }),
			)
			expect(text).toContain(
				'inspect_infra kind="container" name="api" start_time="2026-10-27 07:33:56" end_time="2026-10-27 08:03:56"',
			)
			expect(text).toContain('inspect_infra kind="host" name="vm-7"')
		})

		it("suggests inspect_infra with cluster for a cluster-tagged node span", () => {
			const { text } = inspect(
				found({
					resourceAttributes: { "k8s.node.name": "worker-1", "k8s.cluster.name": "eu-west-1" },
				}),
			)
			expect(text).toContain('inspect_infra kind="node" name="worker-1" cluster="eu-west-1"')
		})

		it("suggests nothing when the resource names no entity, or a value that is no entity name", () => {
			const { output, text } = inspect(
				found({
					resourceAttributes: {
						"service.name": "api",
						"host.name": "",
						"k8s.pod.name": "x".repeat(300),
					},
				}),
			)
			expect(output).not.toHaveProperty("infra")
			expect(text).not.toContain("inspect_infra")
		})
	})
})

describe("inspect_span linked from", () => {
	const linking = (count: number) => ({
		traceId: "7d3e9a1c5b2f48d6a0c4e8f1b3d5a7c9",
		spanId: null,
		links: Arr.makeBy(count, (index) => ({
			traceId: index === 0 ? TRACE_ID : "7d3e9a1c5b2f48d6a0c4e8f1b3d5a7c9",
			spanId: `c4d5e6f7a8b9c0d${index % 10}`,
			serviceName: "billing",
			spanName: "invoices.settle process",
			spanKind: "Consumer",
			timestamp: "2026-10-27 07:49:01.500",
			linkedSpanId: SPAN_ID,
		})),
		truncated: false,
	})
	const render = (result: Parameters<typeof boundLinkedFrom>[0]) => {
		const output = { ...spanDetailOutput(found({})), ...boundLinkedFrom(result) }
		return { output, text: renderOutput(output) }
	}

	it("lists each linking span and offers the first two as next steps", () => {
		const { output, text } = render(linking(3))
		expect(output.linkedFrom).toHaveLength(3)
		expect(text).toContain("### Linked from (3)")
		expect(text).toContain('service="billing" kind="Consumer" name="invoices.settle process"')
		expect(text).toContain("(same trace)")
		expect(text.split("recorded a link to this one").length - 1).toBe(2)
	})

	it("presents a link as its producer's reference, not as work the inspected span caused", () => {
		const { text } = render(linking(1))
		expect(text).toContain("a reference the linking span's producer recorded")
		expect(text).toContain("does not by itself show that this span caused them")
		expect(text).toContain("a span whose producer recorded a link to this one, in the same trace")
		expect(text).not.toContain("work it caused")
		expect(text).not.toContain("a message it produced")
	})

	it("says the list is the first part when more spans link here", () => {
		const { output, text } = render({ ...linking(2), truncated: true })
		expect(output.linkedFromTruncated).toBe(true)
		expect(text).toContain("### Linked from (first 2)")
	})

	it("draws no section when nothing links to the span", () => {
		const { output, text } = render({ ...linking(1), links: [] })
		expect(output.linkedFrom).toEqual([])
		expect(text).not.toContain("Linked from")
	})

	it("clips a linking span's name so one span cannot flood the result", () => {
		const long = linking(1)
		const { output } = render({
			...long,
			links: Arr.map(long.links, (link) => ({ ...link, spanName: "x".repeat(5_000) })),
		})
		expect(output.linkedFrom?.[0]?.spanName.length).toBeLessThan(MAX_NAME_CHARS + 50)
	})
})
