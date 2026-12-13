import { SpanId, TraceId } from "@maple/domain"
import { DateTime, Number as Num, Array as Arr, Schema, String as Str } from "effect"
import type { SpanNodeData, TraceData } from "../traces/trace-data"

// Test traces for the trace views: span trees with HTTP, database, cache, Worker, LLM and
// missing spans, deep chains and code locations, so every row branch draws.

export const FIXTURE_TRACE_ID = Schema.decodeSync(TraceId)("6843a8853182b32339b2dd5120d423f2")
export const FIXTURE_START = "2026-10-01T11:43:32.411Z"

/** A 16-character span id from a short name. */
export const spanIdOf = (id: string): string => Str.padEnd(16, "0")(id)

export type NodeOptions = Partial<Omit<SpanNodeData, "children" | "depth" | "spanId">>

/** One span named `span <id>`, its children re-parented under it. */
export const spanNode = (
	id: string,
	depth: number,
	children: ReadonlyArray<SpanNodeData> = [],
	options: NodeOptions = {},
): SpanNodeData => ({
	traceId: FIXTURE_TRACE_ID,
	spanId: Schema.decodeSync(SpanId)(spanIdOf(id)),
	parentSpanId: "",
	spanName: `span ${id}`,
	serviceName: "storefront",
	spanKind: "Server",
	durationMs: 10,
	startTime: FIXTURE_START,
	statusCode: "Ok",
	statusMessage: "",
	spanAttributes: {},
	resourceAttributes: {},
	...options,
	children: Arr.map(children, (child) => ({ ...child, parentSpanId: spanIdOf(id) })),
	depth,
})

/** The spans of a tree, flattened in order. */
export const spansOf = (nodes: ReadonlyArray<SpanNodeData>): ReadonlyArray<SpanNodeData> =>
	Arr.flatMap(nodes, (node) => [node, ...spansOf(node.children)])

export const traceOf = (rootSpans: ReadonlyArray<SpanNodeData>, totalDurationMs = 120): TraceData => ({
	traceId: FIXTURE_TRACE_ID,
	spans: Arr.map(spansOf(rootSpans), ({ children: _children, depth: _depth, ...span }) => span),
	rootSpans,
	totalDurationMs,
	traceStartTime: FIXTURE_START,
})

/** `FIXTURE_START` in epoch ms. */
const FIXTURE_START_MS = 1_790_855_012_411

const at = (offsetMs: number) => DateTime.formatIso(DateTime.makeUnsafe(Num.sum(FIXTURE_START_MS, offsetMs)))

/** A chain `prefix0 → prefix1 → …` `length` deep, starting at `depth`. */
export const chain = (prefix: string, depth: number, length: number): SpanNodeData =>
	spanNode(
		`${prefix}${depth}`,
		depth,
		length <= 1 ? [] : [chain(prefix, Num.increment(depth), Num.decrement(length))],
		{
			startTime: at(depth),
			durationMs: 5,
		},
	)

/** One span of every kind a row draws differently. */
export const RICH_TRACE: TraceData = traceOf([
	spanNode(
		"root",
		0,
		[
			spanNode("http", 1, [], {
				spanName: "GET /api/orders/:id",
				spanKind: "Client",
				durationMs: 40,
				startTime: at(5),
				spanAttributes: {
					"http.request.method": "GET",
					"http.route": "/api/orders/:id",
					"http.response.status_code": "503",
				},
				statusCode: "Error",
			}),
			spanNode("db", 1, [], {
				spanName: "SELECT orders",
				startTime: at(50),
				spanAttributes: { "db.system.name": "postgresql", "error.type": "timeout" },
				resourceAttributes: { "telemetry.sdk.name": "effect", "process.runtime.name": "bun" },
			}),
			spanNode("cache", 1, [], {
				spanName: "cache get",
				spanAttributes: { "cache.system": "redis", "cache.result": "hit" },
			}),
			spanNode(
				"call",
				1,
				[
					spanNode("inner", 2, [], {
						spanName: "OrderRepo.find(id)",
						spanAttributes: { "code.file.path": "src/orders/repo.ts", "code.line.number": "88" },
					}),
				],
				{
					spanName: "OrderService.load(id)",
					spanAttributes: { "code.file.path": "src/orders/repo.ts", "code.line.number": "42" },
				},
			),
			spanNode("worker", 1, [], {
				serviceName: "edge",
				spanName: "fetch",
				resourceAttributes: {
					"cloud.platform": "cloudflare.workers",
					"process.runtime.name": "workerd",
				},
			}),
			spanNode("llm", 1, [], {
				serviceName: "agent",
				spanName: "chat claude",
				spanAttributes: { "gen_ai.provider.name": "anthropic" },
				resourceAttributes: { "telemetry.sdk.language": "python" },
			}),
			spanNode("gone", 1, [spanNode("orphan", 2)], { isMissing: true, statusCode: "" }),
			chain("deep", 2, 12),
		],
		{
			durationMs: 120,
			resourceAttributes: { "telemetry.sdk.name": "effect", "process.runtime.name": "bun" },
		},
	),
])

/** root → a → b → c: three parents, four rows. */
export const SMALL_TRACE: TraceData = traceOf(
	[spanNode("r", 0, [spanNode("a", 1, [spanNode("b", 2, [spanNode("c", 3)])])])],
	10,
)
