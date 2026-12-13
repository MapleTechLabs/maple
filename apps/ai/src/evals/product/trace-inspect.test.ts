/**
 * `inspect_trace` and `inspect_span` on a real ClickHouse engine (chDB), through the registered
 * tools: one seeded trace with no stored root, sampled 1 in 4, whose consumer span recorded
 * events and links and ran on a Kubernetes pod. What the tools print is what a model reads.
 *
 * Needs a libchdb and bun; skipped where there is none, and required under MAPLE_REQUIRE_LIBCHDB.
 * `TRACE_INSPECT_SHOW=1` prints both pages.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
	Array as Arr,
	DateTime,
	Effect,
	Exit,
	Option,
	Record as Rec,
	Schema,
	Scope,
	String as Str,
} from "effect"
import { FetchHttpClient } from "effect/http"
import { InspectSpanOutput, InspectTraceOutput } from "@maple/domain/mcp-outputs"
import { makeEvalRuntime, markdown, runToolDirect, type EvalRuntime } from "../../mcp/__evals__/eval-runtime"
import { restoreWarehouse } from "../../mcp/__evals__/fake-warehouse"
import { FIXTURES } from "../../mcp/__evals__/utils"
import { chdbAvailable, chdbRequired, startChdbWarehouse } from "./chdb-warehouse"

const TRACE = "7e57ace000000000000000000000c0de"
const LINKED_TRACE = "7e57ace000000000000000000000beef"
const MISSING_ROOT = "7e57ace0000000ff"
const BATCH_SPAN = "7e57ace000000002"
/** An hour ago on the second: recent, so the table's TTL keeps it. */
const AT_MS = Math.floor(DateTime.nowUnsafe().epochMilliseconds / 1000) * 1000 - 3_600_000

/** `YYYY-MM-DD HH:MM:SS.mmm`, UTC. */
const ts = (ms: number) =>
	Str.slice(0, 23)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(ms))))
const quote = (value: string) => `'${Str.replace(/[\\']/g, "\\$&")(value)}'`
const map = (entries: Readonly<Record<string, string>>) =>
	`map(${Arr.join(
		Arr.map(Rec.toEntries(entries), ([key, value]) => `${quote(key)}, ${quote(value)}`),
		", ",
	)})`
const strings = (values: ReadonlyArray<string>) => `[${Arr.join(Arr.map(values, quote), ", ")}]`

const POD = { "k8s.pod.name": "worker-7c9f-x2x", "k8s.namespace.name": "jobs", "k8s.node.name": "node-a" }
const STACK = Str.repeat(60)("    at processBatch (worker.js:42:7)\n")
const EVENTS: ReadonlyArray<readonly [string, Readonly<Record<string, string>>]> = [
	["batch.received", { "batch.size": "2" }],
	["retry", { attempt: "1" }],
	[
		"exception",
		{
			"exception.type": "TimeoutError",
			"exception.message": "queue visibility timeout",
			"exception.stacktrace": STACK,
		},
	],
]

interface SeedSpan {
	readonly spanId: string
	readonly parentSpanId: string
	readonly name: string
	readonly service: string
	readonly offsetMs: number
	readonly resource?: Readonly<Record<string, string>>
	readonly scope?: readonly [name: string, version: string]
	readonly events?: typeof EVENTS
	readonly links?: ReadonlyArray<{
		readonly traceId: string
		readonly spanId: string
		readonly attributes: Readonly<Record<string, string>>
	}>
}

const COLUMNS =
	"OrgId, Timestamp, TraceId, SpanId, ParentSpanId, SpanName, SpanKind, ServiceName, ResourceAttributes, ScopeName, ScopeVersion, Duration, StatusCode, SpanAttributes, EventsTimestamp, EventsName, EventsAttributes, LinksTraceId, LinksSpanId, LinksTraceState, LinksAttributes"

const span = (seed: SeedSpan) => {
	const at = AT_MS + seed.offsetMs
	const events = seed.events ?? []
	const links = seed.links ?? []
	const [scopeName, scopeVersion] = seed.scope ?? ["", ""]
	const maps = (values: ReadonlyArray<Readonly<Record<string, string>>>) =>
		`[${Arr.join(Arr.map(values, map), ", ")}]`
	return `(${Arr.join(
		[
			quote(FIXTURES.orgId),
			quote(ts(at)),
			quote(TRACE),
			quote(seed.spanId),
			quote(seed.parentSpanId),
			quote(seed.name),
			"'Consumer'",
			quote(seed.service),
			map({ "service.name": seed.service, ...seed.resource }),
			quote(scopeName),
			quote(scopeVersion),
			"40000000",
			"'Ok'",
			map({ SampleRate: "4" }),
			strings(Arr.map(events, (_, index) => ts(at + 5 * (index + 1)))),
			strings(Arr.map(events, ([name]) => name)),
			maps(Arr.map(events, ([, attributes]) => attributes)),
			strings(Arr.map(links, (link) => link.traceId)),
			strings(Arr.map(links, (link) => link.spanId)),
			strings(Arr.map(links, () => "")),
			maps(Arr.map(links, (link) => link.attributes)),
		],
		", ",
	)})`
}

const INSERT = `INSERT INTO traces (${COLUMNS}) VALUES ${Arr.join(
	[
		span({
			spanId: "7e57ace000000001",
			parentSpanId: MISSING_ROOT,
			name: "charge card",
			service: "billing",
			offsetMs: 0,
		}),
		span({
			spanId: BATCH_SPAN,
			parentSpanId: MISSING_ROOT,
			name: "process batch",
			service: "worker",
			offsetMs: 10,
			resource: POD,
			scope: ["@acme/queue", "1.2.0"],
			events: EVENTS,
			links: [
				{
					traceId: LINKED_TRACE,
					spanId: "7e57ace0000000aa",
					attributes: { "messaging.message.id": "m-1" },
				},
			],
		}),
		span({
			spanId: "7e57ace000000003",
			parentSpanId: BATCH_SPAN,
			name: "store receipt",
			service: "worker",
			offsetMs: 20,
		}),
	],
	", ",
)}`

// One kubelet reading for the pod the span ran on, so the suggested infra call has an entity to find.
const POD_METRIC = `INSERT INTO metrics_gauge (OrgId, ResourceAttributes, ServiceName, MetricName, Attributes, TimeUnix, Value) VALUES (${quote(FIXTURES.orgId)}, ${map(POD)}, 'kubelet', 'k8s.pod.cpu.usage', map(), ${quote(ts(AT_MS))}, 0.25)`

/** `key="value"` pairs of the first printed call to `tool`, as the arguments a model would send. */
const printedCall = (page: string, tool: string): Record<string, string> => {
	const line = Arr.findFirst(Str.split("\n")(page), Str.startsWith(`- \`${tool} `))
	return Rec.fromEntries(
		Arr.map(
			[...Str.matchAll(/(\w+)="([^"]*)"/g)(Option.getOrElse(line, () => ""))],
			(match) => [match[1] ?? "", match[2] ?? ""] as const,
		),
	)
}

const show = (label: string, page: string) => {
	if (process.env.TRACE_INSPECT_SHOW === "1") console.info(`\n----- ${label} -----\n${page}\n`)
}

describe.skipIf(!chdbRequired() && !chdbAvailable())("trace tools on a real engine", () => {
	const scope = Scope.makeUnsafe()
	let rt: EvalRuntime | undefined

	beforeAll(async () => {
		await Effect.runPromise(
			Effect.flatMap(startChdbWarehouse, (warehouse) =>
				Effect.andThen(warehouse.exec(INSERT), warehouse.exec(POD_METRIC)),
			).pipe(
				Scope.provide(scope),
				// Starting the suite's engine is an entry point: the client is built for it.
				Effect.provide(FetchHttpClient.layer),
			),
		)
		rt = makeEvalRuntime()
	}, 120_000)

	afterAll(async () => {
		restoreWarehouse()
		await rt?.dispose()
		await Effect.runPromise(Scope.close(scope, Exit.void))
	})

	const run = async (tool: string, args: Record<string, unknown>) => {
		if (rt === undefined) throw new Error("the engine did not start")
		const result = await runToolDirect(rt, tool, args, "chat")
		expect(result.isError, `${tool} failed: ${markdown(result)}`).not.toBe(true)
		return result
	}

	it("inspect_trace says the root is missing, the trace is sampled, and which span has events", async () => {
		const result = await run("inspect_trace", { trace_id: TRACE })
		const page = markdown(result)
		show("inspect_trace", page)
		const output = Schema.decodeUnknownSync(InspectTraceOutput)(result.structuredContent)
		expect(output).toMatchObject({
			spanCount: 3,
			rootMissing: true,
			orphanSpanCount: 2,
			signalsRead: true,
			sampling: { sampledSpanCount: 3, minSampleRate: 4, maxSampleRate: 4 },
			events: { spanCount: 1, eventCount: 3, exceptionCount: 1 },
		})
		expect(page).toContain("(2 services, 3 spans, root span missing)")
		expect(page).toContain("Note: Sampled 1 in 4")
		expect(page).toContain("Note: The root span is missing: no span read is a trace root.")
		expect(page).toContain(`orphan: parent span="${MISSING_ROOT}" not found`)
		expect(page).toContain('events: 3 ["batch.received", "retry", "exception"]')
		expect(page).toContain('exception: "TimeoutError": "queue visibility timeout"')
	})

	it("inspect_span lists the events and links, and its printed inspect_infra call finds the pod", async () => {
		const result = await run("inspect_span", { trace_id: TRACE, span_id: BATCH_SPAN })
		const page = markdown(result)
		show("inspect_span", page)
		const output = Schema.decodeUnknownSync(InspectSpanOutput)(result.structuredContent)
		expect(Arr.map(output.events ?? [], (event) => [event.name, event.offsetMs])).toEqual([
			["batch.received", 5],
			["retry", 10],
			["exception", 15],
		])
		// The stack trace is clipped, and says by how much.
		expect(output.events?.[2]?.attributes["exception.stacktrace"]).toContain(
			`(+${STACK.length - 500} chars)`,
		)
		expect(output.links).toEqual([
			{
				traceId: LINKED_TRACE,
				spanId: "7e57ace0000000aa",
				attributes: { "messaging.message.id": "m-1" },
			},
		])
		expect(output.scope).toEqual({ name: "@acme/queue", version: "1.2.0" })
		expect(output.sampleRate).toBe(4)
		expect(output.infra).toEqual([
			{ kind: "pod", name: "worker-7c9f-x2x", namespace: "jobs" },
			{ kind: "node", name: "node-a" },
		])
		// The printed call, sent as printed, finds the pod and its reading inside the suggested window.
		const call = printedCall(page, "inspect_infra")
		expect(call).toMatchObject({ kind: "pod", name: "worker-7c9f-x2x", namespace: "jobs" })
		expect(Rec.keys(call)).toEqual(["kind", "name", "namespace", "start_time", "end_time"])
		const infra = markdown(await run("inspect_infra", call))
		show("inspect_infra", infra)
		expect(infra).not.toContain("No pod named")
		expect(infra).toContain("Node: node-a")
	})
})
