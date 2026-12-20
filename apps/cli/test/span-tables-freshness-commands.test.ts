// `maple span` and `maple freshness`: the local reads on chDB and their tables. The real
// binary runs in the second half of this file, against a stub workspace and the bundled catalog.

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Array as Arr, DateTime, Effect, Option, Record as Rec, Schema, String as Str } from "effect"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { OrgId, UserId } from "@maple/primitives"
import { Chdb } from "@maple/local-server/chdb"
import { decodeJsonEachRow } from "@maple/local-server/chdb-rows"
import {
	makeWarehouseExecutor,
	normalizeSqlForClickHouseClient,
	type WarehouseSqlClient,
	WarehouseDriverError,
} from "@maple/query-engine/execution"
import { ingestFreshness, spanDetail, WarehouseExecutor } from "@maple/query-engine/observability"
import { describeWithChdb } from "./libchdb-test-support"
import type { McpToolOutput } from "../src/core/mcp-client"
import { toSpanInspectOutput } from "../src/core/operations"
import { renderSections } from "../src/lib/output"
import { freshnessView, spanView } from "../src/lib/views"

const ORG = "org_cli_span_freshness"
const TRACE = "7f3a4b5c6d7e8f901234567890abcdef"
const SPAN = "c1c1c1c1c1c1c1c1"
/** An hour ago on the minute: recent, so the tables' TTL keeps it. */
const AT_MS = Math.floor(DateTime.nowUnsafe().epochMilliseconds / 60_000) * 60_000 - 3_600_000
const HOUR_MS = 3_600_000

/** `YYYY-MM-DD HH:MM:SS.mmm`, UTC. */
const ts = (ms: number) =>
	Str.slice(0, 23)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(ms))))
const seconds = (ms: number) => Str.slice(0, 19)(ts(ms))

const map = (entries: Readonly<Record<string, string>>) =>
	`map(${Arr.join(
		Arr.map(Rec.toEntries(entries), ([key, value]) => `'${key}', '${value}'`),
		", ",
	)})`

const decodeRows = decodeJsonEachRow(Schema.Record(Schema.String, Schema.Unknown))

describeWithChdb("span and freshness reads on chDB", () => {
	let root: string | undefined
	let db: Chdb

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-cli-span-freshness-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		db.exec(
			`INSERT INTO traces (OrgId, Timestamp, TraceId, SpanId, ParentSpanId, SpanName, SpanKind, ServiceName, ResourceAttributes, Duration, StatusCode, StatusMessage, SpanAttributes) VALUES ('${ORG}', '${ts(AT_MS)}', '${TRACE}', '${SPAN}', '', 'GET', 'Server', 'checkout', ${map({ "service.name": "checkout", "cloud.provider": "aws", "cloud.region": "eu-west-1" })}, 250000000, 'Error', 'upstream timed out', ${map({ "http.route": "/cart/:id", "http.response.status_code": "504" })})`,
		)
		// Three hours before the span: inside the window, outside the exact last hour.
		db.exec(
			`INSERT INTO logs (OrgId, Timestamp, TimestampTime, ServiceName, Body) VALUES ('${ORG}', '${ts(AT_MS - 3 * HOUR_MS)}', '${seconds(AT_MS - 3 * HOUR_MS)}', 'checkout', 'cart loaded')`,
		)
	})

	afterAll(() => {
		db?.close()
		if (root !== undefined) rmSync(root, { recursive: true, force: true })
	})

	const client = (): WarehouseSqlClient => ({
		sql: (statement) =>
			Effect.sync(() => ({
				data: decodeRows(db.query(normalizeSqlForClickHouseClient(statement.text))),
			})),
		insert: () => Effect.fail(new WarehouseDriverError({ reason: "config", message: "read-only test" })),
	})

	const onStore = <A, E>(effect: Effect.Effect<A, E, WarehouseExecutor>) =>
		Effect.runPromise(
			effect.pipe(
				Effect.provideService(
					WarehouseExecutor,
					makeWarehouseExecutor({
						createClient: () => Effect.succeed(client()),
						resolveRoute: () =>
							Effect.succeed({
								source: "managed" as const,
								config: {
									kind: "chdb" as const,
									url: "",
									username: "",
									password: "",
									database: "default",
								},
								clientCacheKey: "test",
							}),
					}).asExecutor({
						orgId: Schema.decodeSync(OrgId)(ORG),
						userId: Schema.decodeSync(UserId)("test"),
						authMode: "local" as const,
					}),
				),
			),
		)

	test("a span is found without a time hint, with its row, both attribute maps and platform", async () => {
		{
			const output = toSpanInspectOutput(
				await onStore(spanDetail({ traceId: TRACE, spanId: SPAN })),
				Option.none(),
			)
			// A match, not an exact shape: the read may carry more (events, links, scope) and the
			// output passes it through.
			expect(output).toMatchObject({
				found: true,
				traceId: TRACE,
				spanId: SPAN,
				spanName: "GET /cart/:id",
				rawSpanName: "GET",
				serviceName: "checkout",
				spanKind: "Server",
				durationMs: 250,
				startTime: ts(AT_MS),
				statusCode: "Error",
				statusMessage: "upstream timed out",
				platform: { _tag: "cloud", provider: "aws", region: "eu-west-1" },
				attributes: { "http.route": "/cart/:id", "http.response.status_code": "504" },
				resourceAttributes: {
					"service.name": "checkout",
					"cloud.provider": "aws",
					"cloud.region": "eu-west-1",
				},
			})
		}
		{
			// flags and dropped counts the row does not carry are left out, never printed as null
			const read = await onStore(spanDetail({ traceId: TRACE, spanId: SPAN }))
			const unknown = toSpanInspectOutput(
				{
					...read,
					flags: null,
					droppedAttributesCount: null,
					droppedEventsCount: null,
					droppedLinksCount: null,
				},
				Option.none(),
			)
			const FIELDS = [
				"flags",
				"sampledFlag",
				"parentIsRemote",
				"droppedAttributesCount",
				"droppedEventsCount",
				"droppedLinksCount",
			]
			expect(Arr.filter(FIELDS, (field) => field in unknown)).toEqual([])
			const known = toSpanInspectOutput(
				{
					...read,
					flags: 0x301,
					droppedAttributesCount: 12,
					droppedEventsCount: 0,
					droppedLinksCount: null,
				},
				Option.none(),
			)
			expect(known).toMatchObject({
				flags: 0x301,
				sampledFlag: true,
				parentIsRemote: true,
				droppedAttributesCount: 12,
				droppedEventsCount: 0,
			})
			expect("droppedLinksCount" in known).toBe(false)
		}
		{
			// a hint far from the span still finds it, and says the read was widened
			const at = seconds(AT_MS - 48 * HOUR_MS)
			const output = toSpanInspectOutput(
				await onStore(
					spanDetail({
						traceId: TRACE,
						spanId: SPAN,
						timestampHint: DateTime.toDateUtc(DateTime.makeUnsafe(AT_MS - 48 * HOUR_MS)),
					}),
				),
				Option.some(at),
			)
			expect(output).toMatchObject({
				found: true,
				serviceName: "checkout",
				timestamp: at,
				widened: true,
			})
		}
		{
			// a span id the trace does not hold is not found
			const output = toSpanInspectOutput(
				await onStore(spanDetail({ traceId: TRACE, spanId: "ffffffffffffffff" })),
				Option.none(),
			)
			expect(output).toEqual({
				found: false,
				traceId: TRACE,
				spanId: "ffffffffffffffff",
				attributes: {},
				resourceAttributes: {},
			})
		}
	})

	test("freshness tells a receiving signal from a stalled one and one never sent", async () => {
		const window = { startTime: seconds(AT_MS - 6 * HOUR_MS), endTime: seconds(AT_MS + 60_000) }
		const out = await onStore(ingestFreshness({ timeRange: window }))
		expect(out.timeRange).toEqual(window)
		expect(out.probeWindow).toEqual({
			startTime: seconds(AT_MS + 60_000 - HOUR_MS),
			endTime: window.endTime,
		})
		expect(out.signals).toEqual([
			{
				signal: "traces",
				status: "receiving",
				lastSeen: seconds(AT_MS),
				lagSeconds: 60,
				lastHourWithData: seconds(Math.floor(AT_MS / HOUR_MS) * HOUR_MS),
				windowCount: 1,
			},
			{
				signal: "logs",
				status: "stalled",
				lastHourWithData: seconds(Math.floor((AT_MS - 3 * HOUR_MS) / HOUR_MS) * HOUR_MS),
				windowCount: 1,
			},
			{ signal: "metrics", status: "none", windowCount: 0 },
		])
	})
})

describe("span output", () => {
	const found = {
		found: true,
		traceId: TRACE,
		spanId: SPAN,
		spanAttributes: { "http.route": "/cart/:id" },
		resourceAttributes: { "service.name": "checkout" },
		span: {
			spanName: "GET /cart/:id",
			serviceName: "checkout",
			spanKind: "Server",
			durationMs: 250,
			startTime: "2026-11-20 00:10:42.125",
			statusCode: "Error",
			statusMessage: "upstream timed out",
		},
		widened: false,
	}

	test("fields the shared span read adds later reach the output unchanged", () => {
		const links = [
			{
				traceId: "0af7651916cd43dd8448eb211c80319c",
				spanId: "a1a1a1a1a1a1a1a1",
				traceState: "",
				attributes: { "messaging.message.id": "m-1" },
			},
		]
		// A wider read result than today's type, as the read returns once it carries links.
		const widerRead = { ...found, links }
		const output = toSpanInspectOutput(widerRead, Option.none())
		expect(output).toMatchObject({ found: true, spanName: "GET /cart/:id", links })
		// The read's own names for the maps and the nested row do not leak beside the tool's.
		expect(output).not.toHaveProperty("spanAttributes")
		expect(output).not.toHaveProperty("span")
		expect(output).not.toHaveProperty("widened")

		// the table lists the span row, then each attribute map sorted by key
		const text = renderSections(
			spanView.table?.({
				...toSpanInspectOutput(
					{ ...found, spanAttributes: { "http.route": "/cart/:id", "error.type": "Timeout" } },
					Option.none(),
				),
				url: "http://127.0.0.1:4318/#/traces/x",
			}) ?? [],
		)
		expect(text).toMatch(/span\s+c1c1c1c1c1c1c1c1/)
		expect(text).toMatch(/duration\s+250ms/)
		expect(text).toMatch(/status\s+Error: upstream timed out/)
		expect(text).toMatch(/open\s+http:\/\/127\.0\.0\.1:4318\/#\/traces\/x/)
		expect(text).toContain("SPAN ATTRIBUTES (2)")
		expect(text).toMatch(/error\.type\s+Timeout\nhttp\.route\s+\/cart\/:id/)
		expect(text).toContain("RESOURCE ATTRIBUTES (1)")
		// No stored-name line when the display name is the stored one.
		expect(text).not.toContain("stored name")
	})
})

describe("freshness table", () => {
	test("one row per signal, with the lag and the empty cells of a signal never sent", () => {
		const text = renderSections(
			freshnessView.table?.({
				timeRange: { start: "2026-11-19 00:00:00", end: "2026-11-20 00:00:00" },
				probeWindow: { start: "2026-11-19 23:00:00", end: "2026-11-20 00:00:00" },
				signals: [
					{
						signal: "traces",
						status: "delayed",
						lastSeen: "2026-11-19 23:40:00",
						lagSeconds: 1200,
						lastHourWithData: "2026-11-19 23:00:00",
						windowCount: 12_500,
					},
					{ signal: "metrics", status: "none", windowCount: 0 },
				],
			}) ?? [],
		)
		const lines = Str.split("\n")(text)
		const row = (signal: string) =>
			Option.getOrElse(Arr.findFirst(lines, Str.startsWith(signal)), () => "")
		expect(row("traces")).toMatch(
			/^traces\s+delayed\s+2026-11-19 23:40:00Z\s+20m\s+2026-11-19 23:00:00Z\s+12,500$/,
		)
		expect(row("metrics")).toMatch(/^metrics\s+none in window\s+0$/)
		const nothing = {
			timeRange: { start: "", end: "" },
			probeWindow: { start: "", end: "" },
			signals: [],
		}
		expect(freshnessView.isEmpty?.(nothing)).toBe(false)
	})
})

const CLI = join(import.meta.dir, "..", "src", "bin.ts")

const SPAN_OUTPUT: McpToolOutput<"inspect_span"> = {
	traceId: TRACE,
	spanId: SPAN,
	found: true,
	spanName: "GET /cart/:id",
	rawSpanName: "GET",
	serviceName: "checkout",
	spanKind: "Server",
	durationMs: 250,
	startTime: "2026-11-20 00:10:42.125",
	statusCode: "Error",
	statusMessage: "upstream timed out",
	attributes: { "http.route": "/cart/:id" },
	resourceAttributes: { "service.name": "checkout" },
	ai: { _tag: "decoded", markdown: "## chat gpt-5\nuser: hi" },
	timestamp: "2026-11-20 00:10:00",
}

const TABLE_LIST: McpToolOutput<"describe_warehouse_tables"> = {
	tables: [{ name: "traces", columnCount: 31, timeColumn: "Timestamp" }],
}
const TABLE_DETAIL: McpToolOutput<"describe_warehouse_tables"> = {
	described: [
		{
			name: "traces",
			columns: [{ name: "StatusCode", type: "LowCardinality(String)" }],
			sortingKey: ["OrgId", "ServiceName"],
			notes: ["`StatusCode` values are Title Case"],
		},
	],
}

const FRESHNESS_OUTPUT: McpToolOutput<"ingest_freshness"> = {
	timeRange: { start: "2026-11-13 00:00:00", end: "2026-11-20 00:00:00" },
	probeWindow: { start: "2026-11-19 23:00:00", end: "2026-11-20 00:00:00" },
	signals: [
		{
			signal: "traces",
			status: "receiving",
			lastSeen: "2026-11-19 23:59:00",
			lagSeconds: 60,
			lastHourWithData: "2026-11-19 23:00:00",
			windowCount: 4200,
		},
		{ signal: "logs", status: "stalled", lastHourWithData: "2026-11-18 04:00:00", windowCount: 9 },
		{ signal: "metrics", status: "none", windowCount: 0 },
	],
}

const decodeToolCall = Schema.decodeUnknownSync(
	Schema.Struct({
		id: Schema.Number,
		method: Schema.String,
		params: Schema.Struct({
			name: Schema.String,
			arguments: Schema.Record(Schema.String, Schema.Unknown),
		}),
	}),
)

type ToolCall = ReturnType<typeof decodeToolCall>

const calls: Array<ToolCall> = []
const lastCall = (): ToolCall["params"] | undefined =>
	Option.getOrUndefined(Option.map(Arr.last(calls), (call) => call.params))

type StubOutput =
	| McpToolOutput<"inspect_span">
	| McpToolOutput<"describe_warehouse_tables">
	| McpToolOutput<"ingest_freshness">

/** A `tools/call` result as the workspace sends it. */
interface ToolAnswer {
	readonly content: ReadonlyArray<{ readonly type: string; readonly text: string }>
	readonly structuredContent?: StubOutput
	readonly isError?: boolean
}

const structured = (structuredContent: StubOutput): ToolAnswer => ({
	content: [{ type: "text", text: "ok" }],
	structuredContent,
})

/** What the stub workspace answers each tool with. */
const answer = (call: ToolCall["params"]): ToolAnswer => {
	switch (call.name) {
		case "inspect_span":
			return structured(
				call.arguments.span_id === SPAN
					? SPAN_OUTPUT
					: {
							traceId: TRACE,
							spanId: String(call.arguments.span_id),
							found: false,
							attributes: {},
							resourceAttributes: {},
						},
			)
		case "describe_warehouse_tables":
			return structured(call.arguments.tables === undefined ? TABLE_LIST : TABLE_DETAIL)
		case "ingest_freshness":
			return structured(FRESHNESS_OUTPUT)
		default:
			return { isError: true, content: [{ type: "text", text: `unexpected tool ${call.name}` }] }
	}
}

let server: ReturnType<typeof Bun.serve>
let home: string

beforeAll(() => {
	home = mkdtempSync(join(tmpdir(), "maple-span-tables-freshness-cli-"))
	server = Bun.serve({
		port: 0,
		async fetch(request) {
			const call = decodeToolCall(await request.json())
			calls.push(call)
			return Response.json({ jsonrpc: "2.0", id: call.id, result: answer(call.params) })
		},
	})
})

afterAll(() => {
	void server.stop(true)
	rmSync(home, { recursive: true, force: true })
})

const cli = async (args: ReadonlyArray<string>) => {
	const proc = Bun.spawn(["bun", CLI, ...args], {
		env: {
			PATH: process.env.PATH ?? "",
			HOME: home,
			MAPLE_API_URL: server.url.origin,
			MAPLE_API_TOKEN: "maple_ak_test",
			MAPLE_TELEMETRY: "0",
			MAPLE_NO_UPDATE_CHECK: "1",
			NO_COLOR: "1",
		},
		stdout: "pipe",
		stderr: "pipe",
	})
	const [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	])
	return { stdout, stderr, code }
}

const decodeJson = Schema.decodeSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))

describe("maple span against a workspace", () => {
	test("sends both ids and the normalized time to inspect_span and prints the span", async () => {
		const out = await cli([
			"span",
			Str.toUpperCase(TRACE),
			SPAN,
			"--timestamp",
			"2026-11-20T00:10:00Z",
			"--remote",
		])
		expect(out.code).toBe(0)
		expect(lastCall()).toEqual({
			name: "inspect_span",
			arguments: { trace_id: TRACE, span_id: SPAN, timestamp: "2026-11-20 00:10:00" },
		})
		expect(decodeJson(out.stdout)).toMatchObject({
			spanName: "GET /cart/:id",
			statusCode: "Error",
			// Instants print as ISO-8601 with a zone; attribute values print as stored.
			startTime: "2026-11-20T00:10:42.125Z",
			attributes: { "http.route": "/cart/:id" },
			ai: { _tag: "decoded" },
		})
	}, 30_000)

	test("the table keeps the AI decode out and points at JSON for it", async () => {
		const out = await cli(["span", TRACE, SPAN, "--remote", "--format", "table"])
		expect(out.code).toBe(0)
		expect(out.stdout).toMatch(/service\s+checkout/)
		expect(out.stdout).toContain("SPAN ATTRIBUTES (1)")
		expect(out.stdout).not.toContain("chat gpt-5")
		expect(out.stderr).toContain("--format json adds its decoded messages")
	}, 30_000)

	test("a span the trace does not hold is a not-found error", async () => {
		const out = await cli(["span", TRACE, "ffffffffffffffff", "--remote"])
		expect(out.code).toBe(1)
		expect(out.stdout).toBe("")
		expect(out.stderr).toContain(`span ffffffffffffffff not found in trace ${TRACE}`)
	}, 30_000)

	test("ids of the wrong shape are refused before any request", async () => {
		const before = calls.length
		const swapped = await cli(["span", SPAN, TRACE, "--remote"])
		expect(swapped.code).toBe(1)
		expect(swapped.stderr).toContain(`"${SPAN}" is not a trace id`)
		const twoTraceIds = await cli(["span", TRACE, TRACE, "--remote"])
		expect(twoTraceIds.code).toBe(1)
		expect(twoTraceIds.stderr).toContain("that is a trace id")
		expect(calls.length).toBe(before)
	}, 30_000)
})

describe("maple tables", () => {
	test("asks the workspace for its list, then for the named tables", async () => {
		const list = await cli(["tables", "--remote"])
		expect(list.code).toBe(0)
		expect(lastCall()).toEqual({ name: "describe_warehouse_tables", arguments: {} })
		expect(decodeJson(list.stdout)).toEqual(TABLE_LIST)

		const detail = await cli(["tables", "traces,logs", "traces", "--remote", "--format", "table"])
		expect(detail.code).toBe(0)
		expect(lastCall()).toEqual({
			name: "describe_warehouse_tables",
			arguments: { tables: ["traces", "logs"] },
		})
		expect(detail.stdout).toContain("sorting key: (OrgId, ServiceName)")
		expect(detail.stdout).toMatch(/StatusCode\s+LowCardinality\(String\)/)
		expect(detail.stdout).toContain("- `StatusCode` values are Title Case")
	}, 30_000)

	test("local mode reads the catalog this build ships, with no server running", async () => {
		const before = calls.length
		const list = await cli(["tables", "--local", "--format", "table"])
		expect(list.code).toBe(0)
		expect(list.stdout).toMatch(/^traces\s+Timestamp\s+\d+/m)
		expect(list.stdout).toMatch(/^logs\s+Timestamp\s+\d+/m)
		// The audit tables are never readable through raw SQL, so they are not listed.
		expect(list.stdout).not.toMatch(/^audit_log\b/m)

		const detail = await cli(["tables", "traces", "--local"])
		expect(detail.code).toBe(0)
		const [traces] = Schema.decodeUnknownSync(
			Schema.Struct({
				described: Schema.Array(
					Schema.Struct({
						name: Schema.String,
						columns: Schema.Array(Schema.Struct({ name: Schema.String, type: Schema.String })),
						sortingKey: Schema.Array(Schema.String),
						notes: Schema.Array(Schema.String),
					}),
				),
			}),
		)(decodeJson(detail.stdout)).described
		expect(traces?.name).toBe("traces")
		expect(Arr.map(traces?.columns ?? [], (c) => c.name)).toContain("EventsName")
		expect(traces?.sortingKey[0]).toBe("OrgId")
		expect(Arr.some(traces?.notes ?? [], Str.includes("Title Case"))).toBe(true)
		expect(calls.length).toBe(before)
	}, 30_000)

	test("an unknown table names the one it most likely meant", async () => {
		const out = await cli(["tables", "otel_spans", "--local"])
		expect(out.code).toBe(1)
		expect(out.stderr).toContain('no table named "otel_spans"')
		expect(out.stderr).toContain("did you mean traces?")
	}, 30_000)

	test("more tables than one call describes is refused in both modes", async () => {
		const out = await cli(["tables", "a", "b", "c", "d", "e", "f", "--local"])
		expect(out.code).toBe(1)
		expect(out.stderr).toContain("describe at most 5 tables at a time (got 6)")
	}, 30_000)
})

describe("maple freshness against a workspace", () => {
	test("a window longer than the read covers is refused in both modes, not narrowed", async () => {
		const before = calls.length
		const remote = await cli(["freshness", "--since", "60d", "--remote"])
		expect(remote.code).toBe(1)
		expect(remote.stderr).toContain("freshness covers at most 30d")
		expect(calls.length).toBe(before)
		const local = await cli(["freshness", "--since", "60d", "--local"])
		expect(local.code).toBe(1)
		expect(local.stderr).toContain("freshness covers at most 30d")
		const edge = await cli(["freshness", "--since", "30d", "--remote"])
		expect(edge.code).toBe(0)
	}, 30_000)

	test("sends the window to ingest_freshness and prints one row per signal", async () => {
		const out = await cli([
			"freshness",
			"--start",
			"2026-11-13 00:00:00",
			"--end",
			"2026-11-20 00:00:00",
			"--remote",
			"--format",
			"table",
		])
		expect(out.code).toBe(0)
		expect(lastCall()).toEqual({
			name: "ingest_freshness",
			arguments: { start_time: "2026-11-13 00:00:00", end_time: "2026-11-20 00:00:00" },
		})
		expect(out.stdout).toMatch(/^traces\s+receiving\s+2026-11-19 23:59:00Z\s+60s\s+.*4,200$/m)
		expect(out.stdout).toMatch(/^logs\s+stalled\s+2026-11-18 04:00:00Z\s+9$/m)
		expect(out.stdout).toMatch(/^metrics\s+none in window\s+0$/m)
	}, 30_000)

	test("the default window is the last seven days, as JSON", async () => {
		const out = await cli(["freshness", "--remote"])
		expect(out.code).toBe(0)
		const sent = lastCall()?.arguments
		const startMs = Date.parse(`${Str.replace(" ", "T")(String(sent?.start_time))}Z`)
		const endMs = Date.parse(`${Str.replace(" ", "T")(String(sent?.end_time))}Z`)
		expect(endMs - startMs).toBe(7 * 24 * HOUR_MS)
		expect(decodeJson(out.stdout)).toMatchObject({
			signals: [{ signal: "traces", lagSeconds: 60 }, { signal: "logs" }, { signal: "metrics" }],
		})
	}, 30_000)
})
