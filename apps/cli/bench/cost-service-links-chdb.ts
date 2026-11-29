// What service links cost a cost read, on a scratch chDB store seeded well past a real org's
// `cost_daily` (sources x days x rows per source-day). Each case runs the read's compiled SQL as
// the API would; "0 links" is the SQL a read compiled to before links existed.
//
//   bun run bench:cost-links:chdb [--sources 12] [--days 180] [--rows 400] [--iterations 30] [--out <file>]

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Chdb } from "@maple/local-server/chdb"
import { LOCAL_SCHEMA_SQL } from "@maple/local-server/schema-identity"
import { CH } from "@maple/query-engine"
import { normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import { OrgId } from "@maple/domain"
import type { CostServiceLinkRule } from "@maple/domain/cost"
import { Array as Arr, Schema, String as Str } from "effect"
import { environment, flag, summarize, writeReport } from "./report"

const sources = Number(flag("sources", "12"))
const days = Number(flag("days", "180"))
const rowsPerDay = Number(flag("rows", "400"))
const iterations = Number(flag("iterations", "30"))
const ORG = "org_bench"

const root = mkdtempSync(join(tmpdir(), "maple-cost-links-bench-"))
const db = Chdb.open({ dataDir: join(root, "data"), schemaSql: LOCAL_SCHEMA_SQL })

// Row n of a source-day: 40 cloud services, 300 resources, 4 regions, one account per source.
db.exec(`
INSERT INTO cost_daily
SELECT
	'${ORG}', concat('src_', toString(s)), 'gcp', concat('acct_', toString(s)),
	toDateTime('2026-11-28 00:00:00') - toIntervalDay(d),
	concat('svc_', toString(n % 40)), 'Compute', concat('usage_', toString(n % 25)),
	concat('region_', toString(n % 4)), concat('res_', toString(n % 300)), '', '', 'usage', 'billed', 'USD',
	(n % 97) / 7.0, (n % 97) / 7.0, (n % 97) / 7.0, 0, '', map(), 0, toDateTime64('2026-11-28 06:00:00', 3)
FROM (
	SELECT
		intDiv(number, ${days * rowsPerDay}) AS s,
		intDiv(number, ${rowsPerDay}) % ${days} AS d,
		number % ${rowsPerDay} AS n
	FROM numbers(${sources * days * rowsPerDay})
)
`)
const seeded = db.query("SELECT count() AS n FROM cost_daily FORMAT JSONEachRow")

/** `count` links: resources first, then cloud services and accounts, over 60 services. */
const linksOf = (count: number): ReadonlyArray<CostServiceLinkRule> =>
	Arr.makeBy(count, (i) =>
		i < 300
			? { match: "resource", value: `res_${i}`, serviceName: `app_${i % 60}` }
			: i < 340
				? { match: "cloud_service", value: `svc_${i - 300}`, serviceName: `app_${i % 60}` }
				: { match: "account", value: `acct_${i - 340}`, serviceName: `app_${i % 60}` },
	)

const sourceIds = Arr.makeBy(sources, (s) => `src_${s}`)
const params = {
	orgId: Schema.decodeSync(OrgId)(ORG),
	previousStartDate: "2026-09-30 00:00:00",
	startDate: "2026-10-30 00:00:00",
	endDate: "2026-11-28 00:00:00",
}

const sqlOf = (compiled: { readonly sql: string }) => normalizeSqlForClickHouseClient(compiled.sql)
const byService = (n: number) => ({
	sourceIds,
	currency: "USD",
	serviceLinks: linksOf(n),
})

/** Each case's name and its compiled SQL, as the client sends it. */
const cases: ReadonlyArray<readonly [string, string]> = [
	[
		"breakdown by cloud service",
		sqlOf(
			CH.compileUnsafe(
				CH.costBreakdownQuery({ sourceIds, currency: "USD", dimension: "cloud_service" }),
				params,
			),
		),
	],
	...Arr.flatMap([0, 50, 500], (n): ReadonlyArray<readonly [string, string]> => [
		[
			`breakdown by service, ${n} links`,
			sqlOf(CH.compileUnsafe(CH.costBreakdownQuery({ ...byService(n), dimension: "service" }), params)),
		],
		[
			`timeseries by service, ${n} links`,
			sqlOf(
				CH.compileUnsafe(
					CH.costTimeseriesQuery({
						...byService(n),
						dimension: "service",
						keys: ["app_1", "app_2", "app_3"],
					}),
					params,
				),
			),
		],
	]),
	[
		"totals filtered to 3 services, 500 links",
		sqlOf(
			CH.compileUnsafe(
				CH.costTotalsQuery({ ...byService(500), values: { service: ["app_1", "app_2", "app_3"] } }),
				params,
			),
		),
	],
]

const results = Arr.map(cases, ([name, sql]) => {
	db.query(sql) // warm
	const samples = Arr.makeBy(iterations, () => {
		const start = performance.now()
		db.query(sql)
		return performance.now() - start
	})
	const summary = summarize(samples)
	console.log(
		`${Str.padEnd(44, " ")(name)} p50 ${summary.p50.toFixed(1)} ms  p95 ${summary.p95.toFixed(1)} ms  sql ${sql.length} B`,
	)
	return { name, sqlBytes: sql.length, ...summary }
})

db.close()
rmSync(root, { recursive: true, force: true })
const out = writeReport("cost-service-links-chdb.json", {
	environment: environment(),
	rows: seeded.trim(),
	sources,
	days,
	rowsPerDay,
	results,
})
console.log(`report: ${out}`)
