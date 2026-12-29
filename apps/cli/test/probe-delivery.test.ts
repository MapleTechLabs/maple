import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { OrgId } from "@maple/domain"
import * as CH from "@maple/query-engine/ch"
import { normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { Schema, String as Str } from "effect"
import { describeWithChdb } from "./libchdb-test-support"

const orgId = Schema.decodeSync(OrgId)("org_probes")
const event = {
	service: "checkout",
	environment: "prod",
	span_name: "payments.charge",
	revision: 1,
	target: "checkout.charge",
	parameter: "provider",
	start: 1_800_000_000_000,
	end: 1_800_000_060_000,
}
const trace = "1234567890abcdef1234567890abcdef"
const span = "1234567890abcdef"
let dir = ""
let db: Chdb
const read = (selection: typeof event & { root_operation?: string } = event, tenant = orgId) =>
	Str.trim(
		db.query(
			normalizeSqlForClickHouseClient(
				CH.compileUnsafe(CH.probeDeliveryQuery(selection), {
					orgId: tenant,
					startTime: "2027-01-15 07:55:00",
					endTime: "2027-01-15 08:02:00",
				}).sql,
			),
		),
	)
const attrs =
	"map('maple.probe.revision','1','maple.probe.target','checkout.charge','maple.probe.duration_ms','15','maple.probe.arg.provider','private-value')"
const insert = (names: string, attributes: string, times: string, traceId = trace) =>
	db.exec(
		`INSERT INTO traces (OrgId, Timestamp, ServiceName, ResourceAttributes, TraceId, SpanId, SpanName, EventsName, EventsAttributes, EventsTimestamp)
	VALUES ('org_probes','2027-01-15 07:59:30','checkout',map('deployment.environment.name','prod'),'${traceId}','${span}','payments.charge',[${names}],[${attributes}],[${times}])`,
	)

describeWithChdb("probe delivery evidence", () => {
	// Cold native library startup and schema initialization can take several seconds.
	beforeAll(
		() => {
			dir = mkdtempSync(join(tmpdir(), "maple-probe-"))
			db = Chdb.open({ dataDir: dir, schemaSql })
		},
		{ timeout: 30_000 },
	)
	afterAll(() => {
		db.close()
		rmSync(dir, { recursive: true, force: true })
	})
	test("requires one complete event in the activation window, even on a previously open span", () => {
		const at = "'2027-01-15 08:00:00.123'"
		insert("'maple.probe','other'", `map(),${attrs}`, `${at},${at}`)
		insert("'maple.probe'", attrs, "'2027-01-15 08:01:00'")
		insert("'maple.probe'", attrs, "'2027-01-15 07:59:59.999'")
		expect(read()).toBe("")
		insert("'other','maple.probe'", `map(),${attrs}`, `${at},${at}`)
		expect(read()).toBe(JSON.stringify({ trace_id: trace, span_id: span }))
		for (const change of [
			{ revision: 3 },
			{ service: "other" },
			{ environment: "dev" },
			{ parameter: "other" },
			{ target: "other" },
			{ span_name: "other" },
		])
			expect(read({ ...event, ...change })).toBe("")
		expect(read(event, Schema.decodeSync(OrgId)("org_other"))).toBe("")
	}, 30_000)
	test("accepts an event without a duration, which a single probe() call has", () => {
		const point = Str.replace("'maple.probe.duration_ms','15',", "")(attrs)
		expect(point).not.toContain("duration_ms")
		insert(
			"'maple.probe'",
			Str.replace("revision','1'", "revision','9'")(point),
			"'2027-01-15 08:00:00.123'",
		)
		expect(read({ ...event, revision: 9 })).toBe(JSON.stringify({ trace_id: trace, span_id: span }))
	})

	test("returns one overflow row when cited traces contain repeated targets", () => {
		const affected = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
		const reference = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
		const count = (comparison: boolean) => {
			const query = CH.probeBasisQuery({
				...event,
				trace_id: affected,
				...(comparison ? { reference_trace_id: reference } : undefined),
			})
			const { sql } = CH.compileUnsafe(query, {
				orgId,
				startTime: "2027-01-15 07:55:00",
				endTime: "2027-01-15 08:02:00",
			})
			return Str.split("\n")(Str.trim(db.query(normalizeSqlForClickHouseClient(sql)))).length
		}
		const addSpan = (id: string, parent: string, operation: string) =>
			db.exec(`INSERT INTO traces (OrgId, Timestamp, ServiceName, ResourceAttributes, TraceId, SpanId, SpanName, ParentSpanId)
				SELECT 'org_probes','2027-01-15 07:59:30','checkout',map('deployment.environment.name','prod'),trace,'${id}','${operation}','${parent}'
				FROM (SELECT arrayJoin(['${affected}','${reference}']) AS trace)`)
		addSpan("1111111111111111", "", "POST /checkout")
		addSpan("2222222222222222", "1111111111111111", event.span_name)
		addSpan("3333333333333333", "1111111111111111", "other")
		expect(count(false)).toBe(2)
		expect(count(true)).toBe(4)
		addSpan("4444444444444444", "1111111111111111", event.span_name)
		addSpan("5555555555555555", "1111111111111111", event.span_name)
		expect(count(false)).toBe(3)
		expect(count(true)).toBe(5)
	}, 30_000)
	test("selects both outcomes across a fleet and rejects competing roots per trace", () => {
		const params = { orgId, startTime: "2027-01-15 07:55:00", endTime: "2027-01-15 08:02:00" }
		const selection = { ...event, revision: 9, root_operation: "POST /checkout" }
		const tagged = Str.replace("'1'", "'9'")(attrs)
		// 0 has two roots. 1..101 are references, 102 is the only affected request,
		// and 103 is the only capture for another operation.
		db.exec(`INSERT INTO traces (OrgId, Timestamp, ServiceName, ResourceAttributes, TraceId, SpanId, SpanName, ParentSpanId, EventsName, EventsAttributes, EventsTimestamp)
			SELECT 'org_probes','2027-01-15 07:59:30','checkout',map('deployment.environment.name','prod'),
				leftPad(toString(number), 32, '0'),'2222222222222222','payments.charge','1111111111111111',
				['maple.probe'],[${tagged}],['2027-01-15 08:00:00.123'] FROM numbers(104)`)
		db.exec(`INSERT INTO traces (OrgId, Timestamp, ServiceName, ResourceAttributes, TraceId, SpanId, SpanName, ParentSpanId, StatusCode, Duration)
			SELECT 'org_probes','2027-01-15 07:59:30','checkout',map('deployment.environment.name','prod'),
				leftPad(toString(number % 104), 32, '0'),'1111111111111111',if(number >= 103,'POST /refund','POST /checkout'),'',
				if(number IN (0, 102),'Error','Ok'),if(number = 101,40000000,10000000) FROM numbers(105)`)
		const samples = (
			comparison: { kind: "error" } | { kind: "latency"; threshold_ms: number },
			scope: typeof event & { readonly root_operation?: string } = selection,
		) =>
			Str.trim(
				db.query(
					normalizeSqlForClickHouseClient(
						CH.compileUnsafe(CH.probeSamplesQuery(scope, comparison), params).sql,
					),
				),
			)
		const id = Str.padStart(32, "0")
		const error = samples({ kind: "error" })
		expect(Str.split("\n")(error)).toHaveLength(2)
		expect(error).toContain(id("1"))
		expect(error).toContain(id("102"))
		expect(error).not.toContain("private-value")
		// Manual MCP probes are not pinned to a particular root operation.
		const manual = samples({ kind: "error" }, { ...event, revision: 9 })
		expect(manual).toContain(id("1"))
		expect(manual).toContain(id("102"))
		const latency = samples({ kind: "latency", threshold_ms: 40 })
		expect(latency).toContain(id("101"))
		expect(latency).not.toContain(id("102"))
		expect(samples({ kind: "error" }, { ...selection, root_operation: "POST /refund" })).toContain(
			id("103"),
		)
		expect(read({ ...selection, root_operation: "POST /refund" })).toContain(id("103"))
		expect(read({ ...selection, root_operation: "GET /absent" })).toBe("")
	}, 30_000)
	test("excludes retries across spans, including a sibling with multiple matching events", () => {
		const params = { orgId, startTime: "2027-01-15 07:55:00", endTime: "2027-01-15 08:02:00" }
		const tagged = Str.replace("'1'", "'11'")(attrs)
		const at = "'2027-01-15 08:00:00.123'"
		const verify = () =>
			Str.trim(
				db.query(
					normalizeSqlForClickHouseClient(
						CH.compileUnsafe(
							CH.probeSamplesQuery({ ...event, revision: 11 }, { kind: "error" }),
							params,
						).sql,
					),
				),
			)
		insert("'maple.probe'", tagged, at)
		expect(verify()).toContain(span)
		const retry = (id: string, count: number, spanId = "9999999999999999") =>
			db.exec(`INSERT INTO traces (OrgId, Timestamp, ServiceName, ResourceAttributes, TraceId, SpanId, SpanName, ParentSpanId, EventsName, EventsAttributes, EventsTimestamp)
			SELECT 'org_probes','2027-01-15 07:59:30','checkout',map('deployment.environment.name','prod'),'${id}','${spanId}','payments.charge','1111111111111111',
				arrayWithConstant(${count}, 'maple.probe'),arrayWithConstant(${count}, ${tagged}),arrayWithConstant(${count}, ${at})`)
		retry(trace, 1)
		expect(verify()).toBe("")
		const other = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
		retry(other, 1)
		expect(verify()).toContain(other)
		retry(other, 2, "8888888888888888")
		expect(verify()).toBe("")
	}, 30_000)
	test("compares only unambiguous in-window events without returning the argument", () => {
		const at = "'2027-01-15 08:00:00.123'"
		const params = { orgId, startTime: "2027-01-15 07:55:00", endTime: "2027-01-15 08:02:00" }
		const samples = (selection = event, tenant = orgId) =>
			Str.trim(
				db.query(
					normalizeSqlForClickHouseClient(
						CH.compileUnsafe(CH.probeSamplesQuery(selection, { kind: "error" }), {
							...params,
							orgId: tenant,
						}).sql,
					),
				),
			)
		// Isolate this case from the single-event delivery test.
		const selection = { ...event, revision: 7 }
		const tagged = Str.replace("'1'", "'7'")(attrs)
		insert(
			"'maple.probe','maple.probe'",
			`${tagged},${tagged}`,
			`${at},${at}`,
			"ffffffffffffffffffffffffffffffff",
		)
		insert("'maple.probe'", tagged, "'2027-01-15 08:01:00'")
		expect(samples(selection)).toBe("")
		insert("'other','maple.probe'", `map(),${tagged}`, `${at},${at}`)
		expect(JSON.parse(samples(selection))).toMatchObject({
			trace_id: trace,
			span_id: span,
			argument_group: "1",
		})
		expect(samples(selection, Schema.decodeSync(OrgId)("org_other"))).toBe("")
		expect(samples({ ...selection, environment: "local" })).toBe("")
		expect(samples({ ...selection, parameter: "other" })).toBe("")
		expect(samples({ ...selection, span_name: "other" })).toBe("")
	}, 30_000)
})
