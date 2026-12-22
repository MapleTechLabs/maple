import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { Array as Arr, DateTime, Effect, Schema, String as Str } from "effect"
import { OrgId, UserId } from "@maple/domain/http"
import { normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import { systemTenant } from "../auth/system-tenant"
import {
	applyRealMigrations,
	clickhouseE2eEnabled,
	clickhouseExec,
	uniqueDatabase,
} from "@maple/backend-testing/clickhouse-e2e-support"
import { compileShadow } from "./shadow-queries"

const database = uniqueDatabase("maple_shadow_e2e")
// Last hour at :03 so the window overlaps one of the pre-window sort buckets.
const start = Math.floor(DateTime.nowUnsafe().epochMilliseconds / 3600000) * 3600 - 3600 + 180
const at = (offset: number) =>
	Str.slice(0, 19)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe((start + offset) * 1000))))
const input = {
	tenant: systemTenant(OrgId.make("org_shadow"), UserId.make("system-smart-alerts")),
	startTime: at(0),
	endTime: at(60),
}
const sources = ["column", "attribute"] as const
const decode = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			data: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
		}),
	),
)
const read = async (sql: string) =>
	decode(await clickhouseExec(normalizeSqlForClickHouseClient(sql), database, { default_format: "JSON" }))
		.data

describe.skipIf(!clickhouseE2eEnabled)("shadow completion window", () => {
	beforeAll(async () => {
		await clickhouseExec(`CREATE DATABASE ${database}`)
		await applyRealMigrations(database)
		const row = (
			id: string,
			offset: number,
			seconds: number,
			attrs: string,
			parent = "",
			org = "org_shadow",
			service = parent ? "orders" : "edge",
			env = "production",
		) =>
			`('${org}', '${at(offset)}', '${parent || id}', '${id}', '${parent}', 'request', 'Server', '${service}', ${seconds * 1000000000}, 'Error', 1, '', ${attrs}, map('deployment.environment.name','${env}'))`
		const modern = "map('http.response.status_code','503','http.status_code','200')"
		const rows = [
			// No older span for this service can admit it via the bucket lookup.
			row("current", 5, 2, modern, "", "org_shadow", "checkout"),
			row("parent", -600, 630, modern),
			row("child", -30, 40, "map()", "parent"),
			row("legacy", -10, 10, "map('http.status_code','502')"),
			row("before", -600, 599, modern),
			row("exclusive", -30, 90, modern),
			row("foreign", -600, 630, modern, "", "org_other"),
			row("staging", 5, 2, modern, "", "org_shadow", "checkout", "staging"),
		]
		await clickhouseExec(
			`INSERT INTO traces
 (OrgId, Timestamp, TraceId, SpanId, ParentSpanId, SpanName, SpanKind, ServiceName, Duration, StatusCode, SampleRate, TraceState, SpanAttributes, ResourceAttributes)
 VALUES ${Arr.join(rows, ",\n")}`,
			database,
		)
	}, 180000)
	afterAll(async () => {
		await clickhouseExec(`DROP DATABASE IF EXISTS ${database}`)
	}, 30000)
	it.each(sources)(
		"links the earlier parent once and excludes completions outside the window (%s)",
		async (source) => {
			const q = await Effect.runPromise(compileShadow(input, source).traces)
			const rows = Arr.flatMap(
				await Effect.runPromise(q.decodeRows(await read(q.sql))),
				(r) => r.series,
			)
			expect(Arr.filter(rows, (r) => r[3] === "0")).toEqual(
				expect.arrayContaining([
					[start, "edge", 1, "0", 2, 2, expect.closeTo(568), 2, 2, -1, ""],
					[start, "checkout", 1, "0", 1, 1, 2, 1, 1, -1, ""],
					[start, "orders", 1, "0", 1, 1, 40, 1, 1, 1, ""],
				]),
			)
			expect(rows).toHaveLength(7)
			expect(Arr.filter(rows, (r) => r[2] === 2)).toEqual([
				[start, "edge", 2, expect.any(String), 1, 1, 40, 1, 1, 1, "orders"],
			])
		},
	)
	it.each(sources)(
		"counts both http.response.status_code and legacy fallback failures on root spans (%s)",
		async (source) => {
			const q = await Effect.runPromise(compileShadow(input, source).context)
			const rows = Arr.flatMap(
				await Effect.runPromise(q.decodeRows(await read(q.sql))),
				(r) => r.series,
			)
			const http = Arr.filter(rows, (r) => r[2] === "http")
			expect(http).toHaveLength(2)
			expect(http).toEqual(
				expect.arrayContaining([
					[start, "checkout", "http", "", "", 1, 1, 1, 0, 1, 2, 2, 1, 1, 1],
					[start, "edge", "http", "", "", 2, 2, 2, 0, 2, expect.closeTo(568), 630, 2, 2, 2],
				]),
			)
		},
	)
})
