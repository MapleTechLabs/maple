// SAFETY-FILE: JSON is emitted by the isolated ClickHouse fixture and decoded by the real query schema.
// The days a service already has in Maple, read from the rollups the real schema fills.

import { afterAll, assert, beforeAll, describe, it } from "@effect/vitest"
import { Array as Arr, DateTime, Effect, Number as Num, String as Str } from "effect"
import { OrgId } from "@maple/domain"
import { CH } from "@maple/query-engine"
import { normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import {
	applyRealMigrations,
	clickhouseE2eEnabled,
	clickhouseExec,
	uniqueDatabase,
} from "@maple/backend-testing/clickhouse-e2e-support"

const database = uniqueDatabase("maple_migration_known_days_e2e")
const ORG = "org_migration_days"

// Near now, so the tables' TTL keeps the rows.
const dayBefore = (days: number) =>
	Str.slice(0, 10)(DateTime.formatIso(DateTime.subtract(DateTime.nowUnsafe(), { days })))
const OLDER = dayBefore(4)
const IMPORTED = dayBefore(3)
const NEWER = dayBefore(2)
const OUTSIDE = dayBefore(9)

const ROWS = [
	{ service: "api", environment: "production", at: `${OLDER} 09:40:00` },
	{ service: "api", environment: "production", at: `${OLDER} 11:00:00` },
	{ service: "api", environment: "development", at: `${NEWER} 23:59:59` },
	{ service: "api", environment: "production", at: `${OUTSIDE} 09:00:00` },
	{ service: "nobody-asked", environment: "production", at: `${NEWER} 09:00:00` },
	{ org: "org_other", service: "api", environment: "production", at: `${NEWER} 09:00:00` },
	{ scope: CH.MIGRATION_SCOPE, service: "api", environment: "production", at: `${IMPORTED} 09:00:00` },
	{ scope: CH.MIGRATION_SCOPE, service: "api", environment: "production", at: `${OLDER} 01:00:00` },
]
const valuesOf = (row: (at: string, resource: string) => string) =>
	Arr.join(
		Arr.map(ROWS, ({ org, scope, service, environment, at }) => {
			const resource = `map('deployment.environment.name', '${environment}')`
			return `('${org ?? ORG}', '${service}', '${scope ?? ""}', ${row(`'${at}'`, resource)})`
		}),
		", ",
	)

const params = {
	orgId: OrgId.make(ORG),
	startTime: `${dayBefore(6)} 00:00:00`,
	endTime: `${dayBefore(0)} 00:00:00`,
}
const read = async (sql: string) => {
	const body = await clickhouseExec(normalizeSqlForClickHouseClient(sql), database, {
		default_format: "JSON",
		output_format_json_quote_64bit_integers: "0",
	})
	return (JSON.parse(body) as { readonly data: ReadonlyArray<Record<string, unknown>> }).data
}
const daysOf = async (query: ReturnType<typeof CH.migrationOwnDaysQuery>) => {
	const compiled = Effect.runSync(CH.compileUnion(query, params))
	const rows = await Effect.runPromise(compiled.decodeRows(await read(compiled.sql)))
	return Arr.map(rows, (row) => [row.environment, row.day, Str.slice(0, 19)(row.firstSeen)]).sort()
}

describe.skipIf(!clickhouseE2eEnabled)("the days a migration finds in Maple", () => {
	beforeAll(
		async () => {
			await clickhouseExec(`CREATE DATABASE ${database}`)
			await applyRealMigrations(database)
			await clickhouseExec(
				`INSERT INTO logs (OrgId, ServiceName, ScopeName, Timestamp, TimestampTime, Body, SeverityText, ResourceAttributes) VALUES ${valuesOf(
					(at, resource) => `${at}, ${at}, 'line', 'INFO', ${resource}`,
				)}`,
				database,
			)
			await clickhouseExec(
				`INSERT INTO traces (OrgId, ServiceName, ScopeName, Timestamp, TraceId, SpanId, SpanName, SpanKind, Duration, StatusCode, ResourceAttributes) VALUES ${valuesOf(
					(at, resource) => `${at}, 't', 's', 'GET /', 'Server', 1000000, 'Ok', ${resource}`,
				)}`,
				database,
			)
			await clickhouseExec(
				`INSERT INTO metrics_gauge (OrgId, ServiceName, ScopeName, StartTimeUnix, TimeUnix, MetricName, Value, ResourceAttributes) VALUES ${valuesOf(
					(at, resource) => `${at}, ${at}, 'queue.depth', 1, ${resource}`,
				)}`,
				database,
			)
		},
		Num.multiply(2, 60_000),
	)

	afterAll(async () => {
		await clickhouseExec(`DROP DATABASE IF EXISTS ${database}`)
	})

	it("names each day per environment with the hour of its first log or span", async () => {
		const days = [
			["development", NEWER, `${NEWER} 23:00:00`],
			["production", OLDER, `${OLDER} 01:00:00`],
			["production", IMPORTED, `${IMPORTED} 09:00:00`],
		]
		assert.deepStrictEqual(await daysOf(CH.migrationKnownDaysQuery("logs", ["api"])), days)
		assert.deepStrictEqual(await daysOf(CH.migrationKnownDaysQuery("traces", ["api"])), days)
	})

	it("reads the raw rows without imported ones", async () => {
		const own = [
			["development", NEWER, `${NEWER} 23:59:59`],
			["production", OLDER, `${OLDER} 09:40:00`],
		]
		assert.deepStrictEqual(await daysOf(CH.migrationOwnDaysQuery("logs", ["api"])), own)
		assert.deepStrictEqual(await daysOf(CH.migrationOwnDaysQuery("traces", ["api"])), own)
		assert.deepStrictEqual(await daysOf(CH.migrationOwnDaysQuery("metrics", ["api"])), own)
	})

	it("names the days the usage rollup has metric points of", async () => {
		const compiled = Effect.runSync(CH.compile(CH.migrationMetricDaysQuery(["api"]), params))
		const rows = await Effect.runPromise(compiled.decodeRows(await read(compiled.sql)))
		assert.deepStrictEqual(Arr.map(rows, ({ day }) => day).sort(), [OLDER, IMPORTED, NEWER])
	})
})
