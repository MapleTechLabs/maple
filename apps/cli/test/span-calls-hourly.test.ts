// `span_calls_hourly` on a real ClickHouse engine: a chart takes whole hours from it and the hours
// the window cuts from raw points, which must read what raw points alone read.
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isBackfill, migrations, renderBackfillFull } from "@maple/domain/clickhouse"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { decodeJsonEachRow } from "@maple/local-server/chdb-rows"
import * as CH from "@maple/query-engine/ch"
import { normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import {
	Array as Arr,
	DateTime,
	Number as Num,
	Predicate,
	Record as Rec,
	Schema,
	String as Str,
} from "effect"
import { describeWithChdb } from "./libchdb-test-support"

const ORG = "org_span_calls"
// Yesterday, so the 90-day TTL keeps every point.
const DAY = Str.slice(
	0,
	10,
)(DateTime.formatIso(DateTime.makeUnsafe(DateTime.nowUnsafe().epochMilliseconds - 86_400_000)))
const twoDigits = (n: number): string => Str.padStart(2, "0")(String(n))
const at = (minute: number, seconds = "00"): string =>
	`${DAY} ${twoDigits(Math.floor(minute / 60))}:${twoDigits(minute % 60)}:${seconds}`

const Row = Schema.Struct({
	bucket: Schema.String,
	groupName: Schema.String,
	value: CH.CHNumber,
	dataPointCount: CH.CHNumber,
	seriesCount: CH.CHNumber,
})
const decodeRows = decodeJsonEachRow(Row)

interface Point {
	readonly minute: number
	readonly start: number
	readonly value: number
}
interface Series {
	readonly service: string
	readonly points: ReadonlyArray<Point>
	readonly metric?: string
	readonly scope?: string
	readonly kind?: string
	readonly pod?: string
	readonly delta?: boolean
	readonly flags?: number
}

// Every 7 minutes over 10 hours, so samples fall at uneven distances from each hour.
const MINUTES = Arr.makeBy(86, (step) => step * 7)
const counter = (perMinute: number, from = 0, until = 600): ReadonlyArray<Point> =>
	Arr.map(
		Arr.filter(MINUTES, (minute) => minute >= from && minute < until),
		(minute) => ({ minute, start: from, value: (minute - from) * perMinute }),
	)

const SERIES: ReadonlyArray<Series> = [
	{ service: "steady", points: counter(3) },
	{ service: "steady", points: counter(5), kind: "SPAN_KIND_CLIENT" },
	// Restarts in the middle of an hour, below and then above the value it had.
	{ service: "restart", points: [...counter(1, 0, 200), ...counter(40, 200)] },
	{ service: "restart-on-the-hour", points: [...counter(9, 0, 240), ...counter(2, 240)] },
	{
		service: "restart-twice",
		points: [...counter(4, 0, 190), ...counter(6, 190, 215), ...counter(8, 215)],
	},
	{ service: "new-pod", points: counter(2, 0, 250), pod: "old" },
	{ service: "new-pod", points: counter(2, 250), pod: "new" },
	{ service: "gap", points: Arr.filter(counter(3), ({ minute }) => minute < 130 || minute > 330) },
	{
		service: "delta",
		points: Arr.map(MINUTES, (minute) => ({ minute, start: minute - 7, value: 11 })),
		delta: true,
	},
	// The sample before a window that starts at 01:35 is older than its one-hour lookback.
	{
		service: "sparse",
		points: [
			{ minute: 5, start: 0, value: 100 },
			{ minute: 100, start: 0, value: 160 },
		],
	},
	// Drops to zero but keeps reporting its first start time.
	{
		service: "drop",
		points: Arr.map(MINUTES, (minute) => ({
			minute,
			start: 0,
			value: (minute < 205 ? minute : minute - 203) * 2,
		})),
	},
	// Every point claims to start when it was taken: not a restart.
	{ service: "start-is-time", points: Arr.map(counter(3), (p) => ({ ...p, start: p.minute })) },
	{ service: "two-scopes", points: counter(1), scope: "a" },
	{
		service: "two-scopes",
		points: Arr.map(counter(1), (p) => ({ ...p, value: p.value + 9000 })),
		scope: "b",
	},
	{ service: "other-name", points: counter(6), metric: "calls" },
	{ service: "no-value", points: counter(4) },
	{ service: "no-value", points: [{ minute: 153, start: 0, value: 0 }], flags: 1 },
]

const METRICS = ["traces.span.metrics.calls", "span.metrics.calls", "calls"]

describeWithChdb("span_calls_hourly", () => {
	let dir = ""
	let db: Chdb

	beforeAll(() => {
		dir = mkdtempSync(join(tmpdir(), "maple-span-calls-"))
		db = Chdb.open({ dataDir: dir, schemaSql })
		const rows = Arr.flatMap(SERIES, (s) =>
			Arr.map(
				s.points,
				(p) =>
					`('${ORG}', '${s.service}', '${s.metric ?? METRICS[0]}', '${s.scope ?? ""}', {'span.kind': '${s.kind ?? "SPAN_KIND_SERVER"}'}, {'k8s.pod.name': '${s.pod ?? "pod"}'}, toDateTime64('${at(0)}', 9) + toIntervalMinute(${p.start}), '${at(p.minute)}', ${p.value}, ${s.flags ?? 0}, ${s.delta ? 1 : 2}, true)`,
			),
		)
		// Several inserts, so an hour's row is merged from partial states written out of order.
		for (const part of [2, 0, 3, 1])
			db.exec(
				`INSERT INTO metrics_sum (OrgId, ServiceName, MetricName, ScopeName, Attributes, ResourceAttributes, StartTimeUnix, TimeUnix, Value, Flags, AggregationTemporality, IsMonotonic) VALUES ${Arr.join(
					Arr.filter(rows, (_, index) => index % 4 === part),
					", ",
				)}`,
			)
	})

	afterAll(() => {
		db?.close()
		rmSync(dir, { recursive: true, force: true })
	})

	const read = (
		window: { readonly start: string; readonly end: string; readonly bucketSeconds: number },
		opts: Partial<CH.MetricsRateTimeseriesOpts> = {},
	) => {
		const compiled = CH.compileUnsafe(
			CH.metricsTimeseriesRateQuery({
				metric: "increase",
				metricNames: METRICS,
				groupBy: ["service"],
				bucketSeconds: window.bucketSeconds,
				...opts,
			}),
			{
				orgId: ORG,
				metricName: "",
				startTime: window.start,
				endTime: window.end,
				bucketSeconds: window.bucketSeconds,
			},
		)
		expect(Str.includes("span_calls_hourly")(compiled.sql)).toBe(opts.rawOnly !== true)
		return Arr.map(decodeRows(db.query(normalizeSqlForClickHouseClient(compiled.sql))), (row) => ({
			...row,
			value: Num.round(row.value, 6),
		})).sort((a, b) => Str.localeCompare(`${b.bucket}${b.groupName}`)(`${a.bucket}${a.groupName}`))
	}

	const WINDOWS = {
		"whole hours": { start: at(60), end: at(540), bucketSeconds: 3600 },
		"cut at both ends": { start: at(95), end: at(511), bucketSeconds: 3600 },
		"cut mid-second": { start: at(120, "00.500"), end: at(400, "30.250"), bucketSeconds: 3600 },
		"three-hour buckets": { start: at(200), end: at(590), bucketSeconds: 10_800 },
		"inside one hour": { start: at(190), end: at(230), bucketSeconds: 3600 },
		"across one boundary": { start: at(200), end: at(265), bucketSeconds: 3600 },
		"from the first sample": { start: at(0), end: at(600), bucketSeconds: 3600 },
	}
	const READS = {
		"increase by service": {},
		"rate by service": { metric: "rate" },
		"by span kind": { groupBy: ["service", "attribute"], groupByAttributeKey: "span.kind" },
		"one span kind": {
			attributeFilters: [{ key: "span.kind", value: "SPAN_KIND_SERVER", mode: "equals" }],
		},
		"one service": { serviceName: "restart" },
		"highest series": { spaceAggregation: "max" },
	} satisfies Record<string, Partial<CH.MetricsRateTimeseriesOpts>>

	for (const [windowName, window] of Rec.toEntries(WINDOWS))
		test(`reads what raw points read: ${windowName}`, () => {
			for (const [readName, opts] of Rec.toEntries(READS)) {
				const raw = read(window, { ...opts, rawOnly: true })
				expect(raw.length, readName).toBeGreaterThan(0)
				expect(read(window, opts), readName).toEqual(raw)
			}
		})

	test("counts a restart, a new pod and delta points", () => {
		const rows = read({ start: at(180), end: at(300), bucketSeconds: 7200 })
		const total = (service: string) =>
			Arr.reduce(
				Arr.filter(rows, (row) => row.groupName === service),
				0,
				(sum, row) => sum + row.value,
			)
		// 175 to 196 before the restart, then 40 a minute from 203 to 294.
		expect(total("restart")).toBe(21 + 94 * 40)
		// The old pod to 245, the new one from its first sample at 252.
		expect(total("new-pod")).toBe(70 * 2 + 42 * 2)
		expect(total("delta")).toBe(17 * 11)
	})

	test("migration 0093 rebuilds the rows the view writes", () => {
		const dump = () =>
			db.query(
				"SELECT * EXCEPT (FirstValue, LastValue, Peak, Total, Samples, FirstSeen, LastSeen), argMinMerge(FirstValue) AS f, argMaxMerge(LastValue) AS l, max(Peak) AS p, sum(Total) AS t, sum(Samples) AS n, min(FirstSeen) AS fs, max(LastSeen) AS ls FROM span_calls_hourly GROUP BY ALL ORDER BY ALL FORMAT JSONEachRow",
			)
		const written = dump()
		expect(written.length).toBeGreaterThan(0)
		for (const statement of Arr.flatMap(migrations, (m) => (m.version === 93 ? m.statements : [])))
			if (Predicate.isString(statement)) db.exec(statement)
			else if (isBackfill(statement)) db.exec(renderBackfillFull(statement, "default"))
		expect(dump()).toBe(written)
	})
})
