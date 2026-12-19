// `searchTraces` (the MCP search_traces tool) through the real executor on chDB: any-span
// predicates match on any span of a trace, each on its own, and kind, status and `has`
// filter the entry span. The compiled SQL is checked against the table's indexes.

import { afterAll, beforeAll, expect, test } from "bun:test"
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
import { searchTraces, WarehouseExecutor, type SearchTracesInput } from "@maple/query-engine/observability"
import { describeWithChdb } from "./libchdb-test-support"

const ORG_ID = Schema.decodeSync(OrgId)("org_search_traces_any_span")
const OTHER_ORG_ID = "org_search_traces_any_span_other"
const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
/** Anchored to now: the tables' TTL drops rows older than their horizon at insert. */
const BASE_MS = Math.floor((DateTime.toEpochMillis(DateTime.nowUnsafe()) - 2 * DAY_MS) / DAY_MS) * DAY_MS
const at = (hours: number): string =>
	Str.slice(
		0,
		19,
	)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(BASE_MS + hours * HOUR_MS))))

const quote = (value: string) => `'${Str.replace(/[\\']/g, "\\$&")(value)}'`
const mapLiteral = (entries: Record<string, string> = {}) =>
	`map(${Arr.join(
		Arr.flatMap(Rec.toEntries(entries), ([key, value]) => [quote(key), quote(value)]),
		", ",
	)})`

interface SeedSpan {
	readonly kind?: string
	readonly service?: string
	readonly status?: string
	readonly statusMessage?: string
	readonly attributes?: Record<string, string>
	readonly resource?: Record<string, string>
	/** Hours after the trace's root, for a span that starts outside the search window. */
	readonly later?: number
}

interface SeedTrace {
	readonly org?: string
	readonly name: string
	/** Carries the trace id of the trace with this name: ids are unique per org only. */
	readonly sameIdAs?: string
	/** The first span is the root; each later span is a child of the one before it. */
	readonly spans: ReadonlyArray<SeedSpan>
}

const POSTGRES = { "db.system": "postgres" }

// One trace an hour, oldest first, so the newest-first page order is the reverse of this list.
const traces: ReadonlyArray<SeedTrace> = [
	{
		name: "root-only",
		spans: [
			{
				kind: "Server",
				status: "Error",
				statusMessage: "upstream timeout",
				attributes: { tenant: "acme", tags: '["red"]' },
			},
			{ kind: "Internal" },
		],
	},
	{
		name: "child-only",
		spans: [
			{ kind: "Server" },
			{
				kind: "Client",
				service: "payments",
				status: "Error",
				statusMessage: "deadlock detected",
				attributes: { ...POSTGRES, tags: '["blue","green"]', "retry.count": "3" },
			},
		],
	},
	{
		name: "different-spans",
		spans: [
			{ kind: "Server", attributes: { tenant: "acme" } },
			{ kind: "Client", attributes: POSTGRES },
			{ kind: "Internal", service: "payments", resource: { "k8s.pod.name": "pay-1" } },
		],
	},
	// A root that is not a Server span, and no span with any of the attributes.
	{ name: "plain", spans: [{ kind: "Internal" }, { kind: "Internal" }] },
	// The matching child starts after the window's end, inside the hour the read is padded by.
	{ name: "late-child", spans: [{ kind: "Server" }, { kind: "Client", attributes: POSTGRES, later: 1.5 }] },
	{
		org: OTHER_ORG_ID,
		name: "other-org",
		spans: [{ kind: "Server", attributes: { tenant: "acme", ...POSTGRES, tags: '["blue"]' } }],
	},
	// Another org's span under `plain`'s trace id: only the org filter keeps it out of `plain`.
	{
		org: OTHER_ORG_ID,
		name: "other-org-same-id",
		sameIdAs: "plain",
		spans: [{ kind: "Client", attributes: { tenant: "acme", ...POSTGRES, tags: '["blue"]' } }],
	},
]

const hex = (value: number, width: number) => Str.padStart(width, "0")(value.toString(16))
const traceIdOf = (index: number) => {
	const shared = traces[index]?.sameIdAs
	const owner = Arr.findFirstIndex(traces, (trace) => trace.name === shared)
	return hex(Option.getOrElse(owner, () => index) + 1, 32)
}
const spanIdOf = (trace: number, span: number) => hex((trace + 1) * 16 + span, 16)
/** `late-child` roots at hour 23, half an hour before the window ends; the rest an hour apart. */
const rootHour = (trace: SeedTrace, index: number) => (trace.name === "late-child" ? 23 : index + 1)

const rows = Arr.flatMap(traces, (trace, index) =>
	Arr.map(
		trace.spans,
		(span, position) =>
			`(${quote(trace.org ?? ORG_ID)}, ${quote(at(rootHour(trace, index) + (span.later ?? 0)))}, ${quote(traceIdOf(index))}, ${quote(spanIdOf(index, position))}, ${quote(position === 0 ? "" : spanIdOf(index, position - 1))}, ${quote(`${trace.name}-${position}`)}, ${quote(span.kind ?? "Internal")}, ${quote(span.service ?? "api")}, 1000000, ${quote(span.status ?? "Unset")}, ${quote(span.statusMessage ?? "")}, 1, '', ${mapLiteral(span.attributes)}, ${mapLiteral(span.resource)})`,
	),
)

// This org's traces only: another org's span may carry one of their ids.
const nameByTraceId = Rec.fromEntries(
	Arr.flatMap(traces, (trace, index): ReadonlyArray<readonly [string, string]> =>
		trace.org === undefined ? [[traceIdOf(index), trace.name]] : [],
	),
)
const decodeRows = decodeJsonEachRow(Schema.Record(Schema.String, Schema.Unknown))
const ExplainLine = Schema.Struct({ explain: Schema.String })
const decodeExplain = decodeJsonEachRow(ExplainLine)

/** How often `needle` occurs in `text`. */
const occurrences = (text: string, needle: string) => Str.split(needle)(text).length - 1

type AnySpan = NonNullable<SearchTracesInput["anySpanFilters"]>[number]
const span = (key: string, rest: Omit<AnySpan, "key" | "scope"> = {}): AnySpan => ({
	scope: "span",
	key,
	...rest,
})

describeWithChdb("search_traces any-span filters on chDB", () => {
	let root: string | undefined
	let db: Chdb
	let statements: Array<string> = []

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-search-traces-any-span-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		db.exec(
			`INSERT INTO traces (OrgId, Timestamp, TraceId, SpanId, ParentSpanId, SpanName, SpanKind, ServiceName, Duration, StatusCode, StatusMessage, SampleRate, TraceState, SpanAttributes, ResourceAttributes) VALUES ${Arr.join(rows, ", ")}`,
		)
	})

	afterAll(() => {
		db?.close()
		if (root !== undefined) rmSync(root, { recursive: true, force: true })
	})

	const client = (): WarehouseSqlClient => ({
		sql: (statement) =>
			Effect.sync(() => {
				statements.push(statement.text)
				return { data: decodeRows(db.query(normalizeSqlForClickHouseClient(statement.text))) }
			}),
		insert: () => Effect.fail(new WarehouseDriverError({ reason: "config", message: "read-only test" })),
	})

	const run = (input: Omit<SearchTracesInput, "timeRange">) => {
		const executor = makeWarehouseExecutor({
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
			orgId: ORG_ID,
			userId: Schema.decodeSync(UserId)("test"),
			authMode: "local" as const,
		})
		statements = []
		// The window ends half an hour after `late-child` roots, before its child starts.
		return searchTraces({ timeRange: { startTime: at(0), endTime: at(23.5) }, limit: 50, ...input }).pipe(
			Effect.provideService(WarehouseExecutor, executor),
		)
	}

	/** Seed names of the traces a search returns, newest first. */
	const search = (input: Omit<SearchTracesInput, "timeRange">) =>
		Effect.runPromise(
			Effect.map(run(input), (out) =>
				Arr.map(out.spans, (row) => nameByTraceId[row.traceId] ?? "unknown"),
			),
		)
	const refusal = (input: Omit<SearchTracesInput, "timeRange">) =>
		Effect.runPromise(
			run(input).pipe(
				Effect.as("ran"),
				Effect.catchTag("@maple/http/errors/WarehouseValidationError", (error) =>
					Effect.succeed(error.message),
				),
			),
		)

	const ALL = ["late-child", "plain", "different-spans", "child-only", "root-only"]

	test("without filters every trace's entry span comes back, newest first", async () => {
		expect(await search({})).toEqual(ALL)

		{
			// an any-span predicate matches a trace on a child span only, or on its root only
			const onChild = [span("db.system", { value: "postgres" })]
			expect(await search({ anySpanFilters: onChild })).toEqual([
				"late-child",
				"different-spans",
				"child-only",
			])
			const onRoot = [span("tenant", { value: "acme" })]
			expect(await search({ anySpanFilters: onRoot })).toEqual(["different-spans", "root-only"])
			// The same key as an entry-span filter never sees the child.
			expect(await search({ attributeFilters: [{ key: "db.system", value: "postgres" }] })).toEqual([])
		}

		// two predicates may match on different spans of one trace
		expect(
			await search({
				anySpanFilters: [span("tenant", { value: "acme" }), span("db.system", { value: "postgres" })],
			}),
		).toEqual(["different-spans"])

		{
			// a negated predicate keeps the traces no span of which matches
			const noDb = span("db.system", { mode: "exists", negated: true })
			expect(await search({ anySpanFilters: [noDb] })).toEqual(["plain", "root-only"])
			expect(await search({ anySpanFilters: [span("tenant", { value: "acme" }), noDb] })).toEqual([
				"root-only",
			])
		}
		{
			// every mode works on any span: exists, contains, numbers, a set and array membership
			const names = (filter: AnySpan) => search({ anySpanFilters: [filter] })
			expect(await names(span("retry.count", { mode: "exists" }))).toEqual(["child-only"])
			expect(await names(span("db.system", { mode: "contains", value: "POSTGR" }))).toEqual([
				"late-child",
				"different-spans",
				"child-only",
			])
			expect(await names(span("retry.count", { mode: "gte", value: "3" }))).toEqual(["child-only"])
			expect(await names(span("retry.count", { mode: "lt", value: "3" }))).toEqual([])
			expect(await names(span("tenant", { mode: "in", values: ["acme", "globex"] }))).toEqual([
				"different-spans",
				"root-only",
			])
			expect(await names(span("tags", { mode: "has", value: "blue" }))).toEqual(["child-only"])
			expect(await names(span("tags", { mode: "has", value: "red" }))).toEqual(["root-only"])
			expect(await names(span("tags", { mode: "has", value: "blue", negated: true }))).toEqual([
				"late-child",
				"plain",
				"different-spans",
				"root-only",
			])
		}
		{
			// kind, status and resource attributes are any-span keys too
			const names = (filter: AnySpan) => search({ anySpanFilters: [filter] })
			expect(await names(span("status.code", { value: "ERROR" }))).toEqual(["child-only", "root-only"])
			expect(await names(span("span.kind", { value: "client" }))).toEqual([
				"late-child",
				"different-spans",
				"child-only",
			])
			expect(await names(span("status.message", { mode: "contains", value: "DEADLOCK" }))).toEqual([
				"child-only",
			])
			expect(await names({ scope: "resource", key: "k8s.pod.name", value: "pay-1" })).toEqual([
				"different-spans",
			])
		}
	})

	test("entry-span filters still apply to the row beside the any-span ones", async () => {
		{
			const postgres = [span("db.system", { value: "postgres" })]
			expect(await search({ anySpanFilters: postgres, hasError: false })).toEqual([
				"late-child",
				"different-spans",
				"child-only",
			])
			expect(
				await search({
					anySpanFilters: postgres,
					attributeFilters: [{ key: "tenant", value: "acme" }],
				}),
			).toEqual(["different-spans"])
			expect(await search({ anySpanFilters: postgres, limit: 1 })).toEqual(["late-child"])
			expect(await search({ anySpanFilters: postgres, limit: 1, offset: 1 })).toEqual([
				"different-spans",
			])
			expect(await search({ anySpanFilters: postgres, limit: 1, offset: 3 })).toEqual([])
		}
		{
			// the entry span is filtered by kind, status, status message and array membership
			const entry = (filter: NonNullable<SearchTracesInput["attributeFilters"]>[number]) =>
				search({ attributeFilters: [filter] })
			expect(await entry({ key: "span.kind", value: "server" })).toEqual([
				"late-child",
				"different-spans",
				"child-only",
				"root-only",
			])
			expect(await entry({ key: "span.kind", value: "SPAN_KIND_INTERNAL" })).toEqual(["plain"])
			expect(await entry({ key: "status.code", value: "error" })).toEqual(["root-only"])
			expect(await entry({ key: "status.message", mode: "contains", value: "TIMEOUT" })).toEqual([
				"root-only",
			])
			expect(await entry({ key: "tags", mode: "has", value: "red" })).toEqual(["root-only"])
			// Several entry-span filters at root level, which the single-filter params could not carry.
			expect(
				await search({
					attributeFilters: [
						{ key: "span.kind", value: "server" },
						{ key: "tenant", value: "acme" },
						{ key: "status.code", value: "error", negated: true },
					],
				}),
			).toEqual(["different-spans"])
		}
		{
			// another org's spans never match, and never bring their trace in
			const blue = span("tags", { mode: "has", value: "blue" })
			// `plain` shares its trace id with a blue span of another org.
			expect(await search({ anySpanFilters: [blue] })).toEqual(["child-only"])
			expect(await search({ anySpanFilters: [{ ...blue, negated: true }] })).toContain("plain")
			// The narrowing set is org-bound too: that span is also the other org's tenant=acme client.
			expect(
				await search({
					anySpanFilters: [
						span("tenant", { value: "acme" }),
						span("span.kind", { value: "internal" }),
					],
				}),
			).toEqual(["different-spans", "root-only"])
			expect(
				await search({
					anySpanFilters: [
						span("span.kind", { value: "client" }),
						span("db.system", { value: "postgres" }),
					],
				}),
			).not.toContain("plain")
		}
		{
			// kind, status and negated conditions give the same traces beside a narrowing condition
			const acme = span("tenant", { value: "acme" })
			const postgres = span("db.system", { value: "postgres" })
			const client = span("span.kind", { value: "client" })
			const failed = span("status.code", { value: "error" })
			// Narrowed by the exact condition, whichever position it has.
			expect(await search({ anySpanFilters: [client, postgres] })).toEqual([
				"late-child",
				"different-spans",
				"child-only",
			])
			expect(await search({ anySpanFilters: [failed, acme] })).toEqual(["root-only"])
			expect(await search({ anySpanFilters: [acme, failed] })).toEqual(["root-only"])
			expect(await search({ anySpanFilters: [{ ...client, negated: true }, acme] })).toEqual([
				"root-only",
			])
			expect(
				await search({ anySpanFilters: [{ ...failed, negated: true }, postgres, client] }),
			).toEqual(["late-child", "different-spans"])
			// Narrowed by a substring condition when no exact one is given.
			expect(
				await search({
					anySpanFilters: [failed, span("db.system", { mode: "contains", value: "POSTGR" })],
				}),
			).toEqual(["child-only"])
			// Nothing to narrow by: the sets are read over the whole window.
			expect(await search({ anySpanFilters: [failed, { ...client, negated: true }] })).toEqual([
				"root-only",
			])
		}
		{
			// shapes that cannot be served are refused with the reason
			const postgres = span("db.system", { value: "postgres" })
			expect(await refusal({ anySpanFilters: [postgres], spanName: "x" })).toContain("root-level")
			expect(await refusal({ anySpanFilters: Arr.replicate(postgres, 5) })).toContain("At most 4")
			expect(await refusal({ anySpanFilters: [span("db.system", { value: "" })] })).toContain(
				"non-empty value",
			)
			expect(
				await refusal({ anySpanFilters: [span("db.system", { mode: "in", values: [""] })] }),
			).toContain("non-empty value")
			expect(await refusal({ anySpanFilters: [postgres], spanName: "x", rootOnly: true })).toBe("ran")
		}
	})

	test("the compiled SQL is bounded by time and read through the sort key and the attribute index", async () => {
		await search({
			anySpanFilters: [
				span("db.system", { value: "postgres" }),
				span("tenant", { mode: "exists", negated: true }),
			],
		})
		// The executor probes the warehouse's capabilities first; one statement reads spans.
		const reads = Arr.filter(statements, Str.includes("FROM traces"))
		expect(reads).toHaveLength(1)
		const sql = Arr.join(reads, "")
		// One page read behind the semi-joins, then a seek of its keys. The negated set is matched
		// among the exact condition's traces, so that set appears a second time inside it.
		expect(occurrences(sql, "TraceId IN (SELECT")).toBe(2)
		expect(occurrences(sql, "TraceId NOT IN (SELECT")).toBe(1)
		expect(sql).toContain("(traces.ServiceName, toStartOfFiveMinutes(traces.Timestamp), traces.TraceId")
		expect(occurrences(sql, "subtractHours(")).toBe(3)
		expect(occurrences(sql, "addHours(")).toBe(3)

		const explain = (statement: string) =>
			Arr.join(
				Arr.map(decodeExplain(db.query(`EXPLAIN indexes = 1 ${statement}`)), (line) => line.explain),
				"\n",
			)
		// The page's keys seek the sort key; the wide columns are read for the page's rows only.
		const seek = explain(Str.replace(/\s+FORMAT\s+\w+\s*$/, "")(sql))
		expect(seek).toContain("(ServiceName, toStartOfFiveMinutes(Timestamp), TraceId) in")
		expect(seek).toContain("Lazily read columns")

		// One predicate's trace set: the org and the padded window on the key, the attribute on its index.
		const afterIn = Str.split("TraceId IN (")(sql)[1] ?? ""
		const predicate = Str.replace(/\)\s*$/, "")(Str.split("AND TraceId NOT IN")(afterIn)[0] ?? "")
		const set = explain(predicate)
		expect(set).toContain("PrimaryKey")
		expect(set).toContain("idx_span_attr_keys")
		expect(set).toContain("idx_span_attr_vals")

		// The negated set, narrowed: still on the key and the attribute index.
		const negated = Str.replace(
			/\)\s*ORDER BY ts DESC[\s\S]*$/,
			"",
		)(Str.split("TraceId NOT IN (")(sql)[1] ?? "")
		const narrowed = explain(negated)
		// The narrowing set's ids reach the sort key, which holds TraceId, and the trace id index.
		expect(narrowed).toMatch(/TraceId in \d+-element set/)
		expect(narrowed).toContain("idx_trace_id")
		expect(narrowed).toContain("idx_span_attr_keys")
	})
})
