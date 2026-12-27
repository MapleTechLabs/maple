// The hourly slices against real ClickHouse: the timeline opens an hour for its slowest request, so
// the digest must still show one slow request among tens of thousands, across merged inserts.

import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest"
import { DateTime, Array as Arr, Order, Schema, String as Str } from "effect"
import { OrgId } from "@maple/domain/http"
import * as CH from "@maple/query-engine/ch"
import { normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import {
	applyRealMigrations,
	clickhouseE2eEnabled,
	clickhouseExec,
	uniqueDatabase,
} from "@maple/backend-testing/clickhouse-e2e-support"
import { activeHours, notableRequests } from "./users-reads"

const database = uniqueDatabase("maple_users_hours_e2e")
const ORG_ID = Schema.decodeSync(OrgId)("org_users_hours")

const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
const chDateTime = (epochMs: number): string =>
	Str.slice(0, 19)(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(epochMs))))
/** Anchored to now: the tables' TTLs drop rows older than their horizon at insert. */
const BASE_MS = Math.floor((DateTime.nowUnsafe().epochMilliseconds - 2 * DAY_MS) / DAY_MS) * DAY_MS
const at = (hours: number): string => chDateTime(BASE_MS + hours * HOUR_MS)

const window = { orgId: ORG_ID, startTime: at(0), endTime: at(24) }

/** Requests in one insert, each lasting `durationMs` (SQL over the row's `number`). */
const requests = (user: string, hour: number, count: number, durationMs: string) =>
	clickhouseExec(
		`INSERT INTO traces
		 (OrgId, Timestamp, TraceId, SpanId, ParentSpanId, SpanName, SpanKind, ServiceName, Duration, StatusCode, SampleRate, TraceState, SpanAttributes, ResourceAttributes)
		 SELECT '${ORG_ID}', '${at(hour)}', toString(number), toString(number), '', 'op', 'Server', 'api', toUInt64((${durationMs}) * 1000000), 'Ok', 1, '', map('user.id', '${user}'), map()
		 FROM numbers(${count})`,
		database,
	)

const seed = async () => {
	// Hour 1: 60,000 fast requests over three inserts, and a slow one in a fourth.
	await requests("bot", 1, 20_000, "10 + number % 40")
	await requests("bot", 1, 20_000, "10 + number % 40")
	await requests("bot", 1, 20_000, "10 + number % 40")
	await requests("bot", 1, 1, "2000")
	// Hour 2: durations spread right up to the bar, which the digest could average the slow one into.
	await requests("bot", 2, 60_000, "if(number = 7, 2000, number % 1900)")
	// Hour 3: nothing slow.
	await requests("bot", 3, 20_000, "number % 1900")
}

const Slices = Schema.fromJsonString(
	Schema.Struct({
		data: Schema.Array(
			Schema.Struct({
				serviceName: Schema.String,
				serviceNamespace: Schema.String,
				spanCount: Schema.Number,
				requestCount: Schema.Number,
				logCount: Schema.Number,
				hours: Schema.Array(Schema.Number),
				hourRequests: Schema.Array(Schema.Number),
				hourFailedRequests: Schema.Array(Schema.Number),
				hourSlowestMs: Schema.Array(Schema.Number),
				hourLogs: Schema.Array(Schema.Number),
				hourWarnLogs: Schema.Array(Schema.Number),
			}),
		),
	}),
)

const read = (sql: string) =>
	clickhouseExec(normalizeSqlForClickHouseClient(sql), database, {
		default_format: "JSON",
		output_format_json_quote_64bit_integers: "0",
	})

if (clickhouseE2eEnabled) {
	beforeAll(async () => {
		await clickhouseExec(`CREATE DATABASE ${database}`)
		await applyRealMigrations(database)
		await seed()
	}, 180_000)

	afterAll(async () => {
		await clickhouseExec(`DROP DATABASE IF EXISTS ${database}`)
	}, 30_000)
}

describe.skipIf(!clickhouseE2eEnabled)("a user's active hours", () => {
	it("opens the hours holding one slow request in 60,000, and not the hour without one", async () => {
		const sql = CH.compileUnsafe(CH.userActivitySlicesQuery({ userId: "bot" }), window).sql
		const slices = Schema.decodeSync(Slices)(await read(sql)).data
		const hours = Arr.sortWith(activeHours(slices, notableRequests), (hour) => hour.atMs, Order.Number)
		assert.deepStrictEqual(
			Arr.map(hours, (hour) => [(hour.atMs - BASE_MS) / HOUR_MS, hour.requests, hour.rows]),
			[
				[1, 60_001, 1],
				[2, 60_000, 1],
				[3, 20_000, 0],
			],
		)
	})

	it("counts a window as covered only when the rollup held spans the day before it", async () => {
		const Rows = Schema.fromJsonString(Schema.Struct({ data: Schema.Array(Schema.Unknown) }))
		const covers = async (hour: number) => {
			const params = { orgId: ORG_ID, startTime: at(hour) }
			const body = await read(CH.compileUnsafe(CH.userActivityCoverageQuery(), params).sql)
			return Schema.decodeSync(Rows)(body).data.length > 0
		}
		assert.deepStrictEqual([await covers(1), await covers(2), await covers(40)], [false, true, false])
	})
})
