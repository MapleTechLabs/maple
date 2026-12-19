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
const read = (selection = event, tenant = orgId) =>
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
const insert = (names: string, attributes: string, times: string) =>
	db.exec(
		`INSERT INTO traces (OrgId, Timestamp, ServiceName, ResourceAttributes, TraceId, SpanId, SpanName, EventsName, EventsAttributes, EventsTimestamp)
	VALUES ('org_probes','2027-01-15 07:59:30','checkout',map('deployment.environment.name','prod'),'${trace}','${span}','payments.charge',[${names}],[${attributes}],[${times}])`,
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
	test("retains competing roots so verification can reject ambiguous requests", () => {
		const id = "abcdef0123456789abcdef0123456789"
		for (const operation of ["POST /checkout", "GET /other"]) {
			db.exec(`INSERT INTO traces (OrgId, Timestamp, ServiceName, ResourceAttributes, TraceId, SpanId, SpanName, ParentSpanId)
				VALUES ('org_probes','2027-01-15 07:59:30','checkout',map('deployment.environment.name','prod'),'${id}','${operation === "POST /checkout" ? "1234567890abcdef" : "abcdef0123456789"}','${operation}','')`)
		}
		const query = CH.probeRootsQuery({ ...event, root_operation: "POST /checkout" }, [id])
		const output = db.query(
			normalizeSqlForClickHouseClient(
				CH.compileUnsafe(query, {
					orgId,
					startTime: "2027-01-15 07:55:00",
					endTime: "2027-01-15 08:02:00",
				}).sql,
			),
		)
		expect(output).toContain('"root_span_id":"1234567890abcdef"')
		expect(output).toContain('"root_span_id":"abcdef0123456789"')
	}, 30_000)
	test("compares only unambiguous in-window events without returning the argument", () => {
		const at = "'2027-01-15 08:00:00.123'"
		const params = { orgId, startTime: "2027-01-15 07:55:00", endTime: "2027-01-15 08:02:00" }
		const samples = (selection = event, tenant = orgId) =>
			Str.trim(
				db.query(
					normalizeSqlForClickHouseClient(
						CH.compileUnsafe(CH.probeSamplesQuery(selection), { ...params, orgId: tenant }).sql,
					),
				),
			)
		// Isolate this case from the single-event delivery test.
		const selection = { ...event, revision: 7 }
		const tagged = Str.replace("'1'", "'7'")(attrs)
		insert("'maple.probe','maple.probe'", `${tagged},${tagged}`, `${at},${at}`)
		insert("'maple.probe'", tagged, "'2027-01-15 08:01:00'")
		expect(samples(selection)).toBe("")
		insert("'other','maple.probe'", `map(),${tagged}`, `${at},${at}`)
		expect(samples(selection)).toBe(
			JSON.stringify({ trace_id: trace, span_id: span, argument_group: "1" }),
		)
		expect(samples(selection, Schema.decodeSync(OrgId)("org_other"))).toBe("")
		expect(samples({ ...selection, environment: "local" })).toBe("")
		expect(samples({ ...selection, parameter: "other" })).toBe("")
		expect(samples({ ...selection, span_name: "other" })).toBe("")
	}, 30_000)
})
