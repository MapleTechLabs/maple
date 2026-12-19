// `infra_metrics_hourly` on a real ClickHouse engine: its two views fold raw infra points into one row per
// series and hour, keep only the page keys, and carry the stats the infra pages read.
import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as CH from "@maple/query-engine/ch"
import { OrgId } from "@maple/domain"
import { normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"
import { formatWarehouseDateTime, formatWarehouseDateTimeMs } from "@maple/query-engine"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { DateTime, Number as Num, Array as Arr, Option, Record as Rec, String as Str } from "effect"
import { describeWithChdb } from "./libchdb-test-support"

const ORG = "org_infra_rollup"
const PARITY_ORG = "org_infra_parity"
// Yesterday, so the raw tables' TTL keeps every point.
const DAY_MS = Math.floor(DateTime.nowUnsafe().epochMilliseconds / 86_400_000) * 86_400_000 - 86_400_000
const HOUR_MS = 3_600_000
const STEP_MS = 600_000
const FIRST_MS = DAY_MS + 8 * HOUR_MS + 5 * 60_000
const LAST_MS = DAY_MS + 14 * HOUR_MS + 55 * 60_000
const NOON_MS = DAY_MS + 12 * HOUR_MS

/** `YYYY-MM-DD HH:MM:SS.mmm`, and its whole-second prefix. */
const at = (ms: number) => formatWarehouseDateTimeMs(ms)
const atSecond = (ms: number) => formatWarehouseDateTime(ms)
// Both ends inside an hour, so the raw edges and the rollup interior each carry part of the window.
const WINDOW = {
	orgId: OrgId.make(PARITY_ORG),
	startTime: atSecond(DAY_MS + 9 * HOUR_MS + 20 * 60_000 + 30_000),
	endTime: atSecond(DAY_MS + 13 * HOUR_MS + 40 * 60_000 + 10_000),
}
// A long window starting on the hour: the rollup reads its first hour whole (the aligned-start case of
// the splice) and only the end edge reads raw.
const LONG_END = atSecond(DAY_MS + 14 * HOUR_MS + 40 * 60_000 + 10_000)
const LONG_WINDOW = {
	orgId: OrgId.make(PARITY_ORG),
	startTime: atSecond(DAY_MS + 8 * HOUR_MS),
	endTime: LONG_END,
}
const mapLiteral = (entries: Readonly<Record<string, string>>) =>
	`map(${Arr.join(
		Arr.map(Rec.toEntries(entries), ([key, value]) => `'${key}', '${value}'`),
		", ",
	)})`

describeWithChdb("infra_metrics_hourly views", () => {
	let root = ""
	let db: Chdb

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-infra-rollup-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		// Two cores' idle points at two scrapes (cpu1 a little later), plus a point outside the rollup's list.
		db.exec(
			`INSERT INTO metrics_gauge (OrgId, ResourceAttributes, ServiceName, MetricName, Attributes, TimeUnix, Value) VALUES
			('${ORG}', map('host.name', 'h1', 'os.type', 'linux', 'process.pid', '7'), 'hostmetrics', 'system.cpu.utilization', map('cpu', 'cpu0', 'state', 'idle'), '${at(DAY_MS + 10 * HOUR_MS + 10 * 1000)}', 0.5),
			('${ORG}', map('host.name', 'h1', 'os.type', 'linux', 'process.pid', '7'), 'hostmetrics', 'system.cpu.utilization', map('cpu', 'cpu1', 'state', 'idle'), '${at(DAY_MS + 10 * HOUR_MS + 15 * 1000)}', 0.25),
			('${ORG}', map('host.name', 'h1', 'os.type', 'linux', 'process.pid', '7'), 'hostmetrics', 'system.cpu.utilization', map('cpu', 'cpu0', 'state', 'idle'), '${at(DAY_MS + 10 * HOUR_MS + 30 * 60_000 + 10 * 1000)}', 0),
			('${ORG}', map('host.name', 'h1', 'os.type', 'linux', 'process.pid', '7'), 'hostmetrics', 'system.cpu.utilization', map('cpu', 'cpu1', 'state', 'idle'), '${at(DAY_MS + 10 * HOUR_MS + 30 * 60_000 + 20 * 1000)}', 0.75),
			('${ORG}', map('host.name', 'h1'), 'app', 'http.server.duration', map(), '${at(DAY_MS + 10 * HOUR_MS + 10 * 1000)}', 3)`,
		)
	})

	afterAll(() => {
		db.close()
		rmSync(root, { recursive: true, force: true })
	})

	// Each period is its own row, so a short-period source's hours expire with its raw points.
	test("keeps each raw point's retention period and folds a host's cores into one row per hour with every stat", () => {
		{
			db.exec(
				`INSERT INTO metrics_gauge (OrgId, ResourceAttributes, ServiceName, MetricName, Attributes, TimeUnix, Value, RetentionDays) VALUES
			('org_infra_retention', map('host.name', 'h7'), 'hostmetrics', 'system.memory.utilization', map('state', 'used'), '${at(DAY_MS + 10 * HOUR_MS)}', 0.5, 7),
			('org_infra_retention', map('host.name', 'h7'), 'hostmetrics', 'system.memory.utilization', map('state', 'used'), '${at(DAY_MS + 10 * HOUR_MS + 60_000)}', 0.7, 30)`,
			)
			const rows = db.query(
				`SELECT RetentionDays AS days, sum(Samples) AS samples FROM infra_metrics_hourly WHERE OrgId = 'org_infra_retention' GROUP BY RetentionDays ORDER BY RetentionDays FORMAT JSONEachRow`,
			)
			expect(Arr.map(Str.split(Str.trim(rows), "\n"), (line) => JSON.parse(line))).toEqual([
				{ days: 7, samples: 1 },
				{ days: 30, samples: 1 },
			])
		}

		{
			const rows = db.query(
				`SELECT MetricType, MetricName, toString(Hour) AS hour, toJSONString(Resource) AS resource, toJSONString(Point) AS point,
				sum(Total) AS total, sum(Samples) AS samples, max(Peak) AS peak, min(Floor) AS floor,
				sum(PositiveTotal) AS positiveTotal, sum(PositiveSamples) AS positiveSamples, min(PositiveFloor) AS positiveFloor,
				toString(min(FirstSeen)) AS firstSeen, toString(max(LastSeen)) AS lastSeen,
				argMinMerge(Earliest) AS earliest, argMaxMerge(Latest) AS latest, toString(argMaxMerge(PeakAt)) AS peakAt
			FROM infra_metrics_hourly WHERE OrgId = '${ORG}'
			GROUP BY MetricType, MetricName, Hour, Resource, Point
			FORMAT JSONEachRow`,
			)
			expect(Arr.map(Str.split(Str.trim(rows), "\n"), (line) => JSON.parse(line))).toEqual([
				{
					MetricType: "gauge",
					MetricName: "system.cpu.utilization",
					hour: atSecond(DAY_MS + 10 * HOUR_MS),
					resource: JSON.stringify({ "host.name": "h1", "os.type": "linux" }),
					point: JSON.stringify({ state: "idle" }),
					total: 1.5,
					samples: 4,
					peak: 0.75,
					floor: 0,
					positiveTotal: 1.5,
					positiveSamples: 3,
					positiveFloor: 0.25,
					firstSeen: `${at(DAY_MS + 10 * HOUR_MS + 10_000)}000000`,
					lastSeen: `${at(DAY_MS + 10 * HOUR_MS + 30 * 60_000 + 20_000)}000000`,
					earliest: 0.5,
					latest: 0.75,
					peakAt: `${at(DAY_MS + 10 * HOUR_MS + 30 * 60_000 + 20_000)}000000`,
				},
			])
		}
	})
})

// The infra pages read whole hours from the rollup and the partial hours at each end from raw points.
// That must read exactly what raw points alone read: the same rows, the same numbers.
interface Point {
	readonly table: "sum" | "gauge"
	readonly resource: Readonly<Record<string, string>>
	readonly metric: string
	readonly attributes: Readonly<Record<string, string>>
	readonly ms: number
	readonly value: number
}

const HOSTS = [
	{ name: "web-1", os: "linux", cloud: "aws", source: (ms: number) => (ms < NOON_MS ? "src_a" : "src_b") },
	{ name: "db-1", os: "darwin", cloud: "", source: () => "src_c" },
	{ name: "app-1", os: "linux", cloud: "gcp", source: () => "src_d" },
] as const

/**
 * Every host metric the pages read, every ten minutes, with values that move from scrape to scrape, in
 * each spelling: `web-1` the hostmetrics receiver's bare keys, `db-1` semconv's deprecated CPU keys (as
 * OTel JS host-metrics sends them), `app-1` current semconv (`cpu.mode`, `system.filesystem.*`,
 * `system.device.name`).
 */
const hostPoints = (): ReadonlyArray<Point> =>
	Arr.flatMap(HOSTS, (host, h) =>
		Arr.flatMap(Arr.range(0, (LAST_MS - FIRST_MS) / STEP_MS), (i) => {
			const ms = FIRST_MS + i * STEP_MS + h * 7_000
			const resource = {
				"host.name": host.name,
				"os.type": host.os,
				"cloud.provider": host.cloud,
				maple_source_id: host.source(ms),
				"process.pid": String(i),
			}
			const wave = (seed: number) => 0.5 + 0.4 * Math.sin(i * 0.7 + seed + h)
			const used = 4e9 * wave(1)
			const spelling = h === 0 ? "receiver" : h === 1 ? "deprecated" : "current"
			const cpuPoint = (c: number, state: string) =>
				spelling === "receiver"
					? { cpu: `cpu${c}`, state }
					: spelling === "deprecated"
						? { "system.cpu.logical_number": String(c), "system.cpu.state": state }
						: { "cpu.logical_number": String(c), "cpu.mode": state }
			const memoryPoint = (state: string) =>
				spelling === "receiver" ? { state } : { "system.memory.state": state }
			const mountPoint = (mount: string, type: string, state: string) =>
				spelling === "current"
					? {
							"system.filesystem.mountpoint": mount,
							"system.device.name": `dev${mount}`,
							"system.filesystem.type": type,
							"system.filesystem.state": state,
						}
					: { mountpoint: mount, device: `dev${mount}`, type, state }
			const disk = (mount: string, type: string, total: number, seed: number) => [
				{
					table: "sum" as const,
					resource,
					metric: "system.filesystem.usage",
					attributes: mountPoint(mount, type, "used"),
					ms,
					value: total * wave(seed),
				},
				{
					table: "sum" as const,
					resource,
					metric: "system.filesystem.usage",
					attributes: mountPoint(mount, type, "free"),
					ms,
					value: total * (1 - wave(seed)),
				},
			]
			return [
				...Arr.flatMap([0, 1], (c) => [
					{
						table: "gauge" as const,
						resource,
						metric: "system.cpu.utilization",
						attributes: cpuPoint(c, "idle"),
						ms,
						value: wave(c),
					},
					{
						table: "gauge" as const,
						resource,
						metric: "system.cpu.utilization",
						attributes: cpuPoint(c, "user"),
						ms,
						value: 1 - wave(c),
					},
				]),
				{
					table: "gauge",
					resource,
					metric: "system.memory.utilization",
					attributes: memoryPoint("used"),
					ms,
					value: wave(1),
				},
				{
					table: "gauge",
					resource,
					metric: "system.memory.utilization",
					attributes: memoryPoint("free"),
					ms,
					value: 1 - wave(1),
				},
				{
					table: "gauge",
					resource,
					metric: "system.cpu.load_average.15m",
					attributes: {},
					ms,
					value: 3 * wave(2),
				},
				{
					table: "sum",
					resource,
					metric: "system.memory.usage",
					attributes: memoryPoint("used"),
					ms,
					value: used,
				},
				// db-1 also has a second source writing the receiver's `cpu0` labels: still two cores.
				...(h === 1
					? Arr.map([0, 1], (c) => ({
							table: "sum" as const,
							resource,
							metric: "system.cpu.time",
							attributes: { cpu: `cpu${c}`, state: "user" },
							ms,
							value: i * (c + 1),
						}))
					: []),
				// Only web-1 reports its cores, and a figure apart from its two labelled ones: a reported
				// count wins. db-1 and app-1 send none, so theirs are counted from the per-core labels.
				...(h === 0
					? [
							{
								table: "sum" as const,
								resource,
								metric: "system.cpu.logical.count",
								attributes: {},
								ms,
								value: 4,
							},
						]
					: []),
				...disk("/", "ext4", 1e11, 3),
				...disk("/run", "tmpfs", 1e8, 4),
				// A volume detached at noon: it stops reporting, so it leaves the headline disk.
				...(ms < NOON_MS ? disk("/data", "xfs", 5e11, 5) : []),
				...(h === 1
					? [
							{
								table: "gauge" as const,
								resource,
								metric: "system.filesystem.utilization",
								attributes: { mountpoint: "/", device: "dev/", type: "ext4" },
								ms,
								value: wave(3),
							},
						]
					: []),
			]
		}),
	)

const POD_CLUSTER = {
	"k8s.cluster.name": "prd",
	"k8s.namespace.name": "app",
	"deployment.environment.name": "production",
}

/**
 * Pods every ten minutes: `web` runs three pods under one limit (one ends before noon), `worker` two
 * pods under different limits (so no shared figure), `db-0` a statefulset pod with no limit. The kubelet
 * sends usage and its shares; a container restarts once; the deployments send replica gauges. `worker`
 * speaks semconv: its names, and updowncounters (sums) where semconv makes them one. `mixed` has one pod
 * in each spelling, under different memory limits.
 */
const podPoints = (): ReadonlyArray<Point> => {
	const pods = [
		{ name: "web-a", uid: "u-web-a", deployment: "web", cpuLimit: 2, memLimit: 4e9, until: LAST_MS },
		{ name: "web-b", uid: "u-web-b", deployment: "web", cpuLimit: 2, memLimit: 4e9, until: LAST_MS },
		{ name: "web-c", uid: "u-web-c", deployment: "web", cpuLimit: 2, memLimit: 4e9, until: NOON_MS },
		{
			name: "worker-a",
			uid: "u-worker-a",
			deployment: "worker",
			cpuLimit: 1,
			memLimit: 1e9,
			until: LAST_MS,
		},
		{
			name: "worker-b",
			uid: "u-worker-b",
			deployment: "worker",
			cpuLimit: 4,
			memLimit: 2e9,
			until: LAST_MS,
		},
		{ name: "db-0", uid: "u-db-0", statefulset: "db", cpuLimit: 0, memLimit: 0, until: LAST_MS },
		{
			name: "mixed-a",
			uid: "u-mixed-a",
			deployment: "mixed",
			cpuLimit: 1,
			memLimit: 1e9,
			until: LAST_MS,
		},
		{
			name: "mixed-b",
			uid: "u-mixed-b",
			deployment: "mixed",
			cpuLimit: 1,
			memLimit: 2e9,
			until: LAST_MS,
		},
	] as const
	return Arr.flatMap(pods, (pod, p) =>
		Arr.flatMap(Arr.range(0, (LAST_MS - FIRST_MS) / STEP_MS), (i) => {
			const ms = FIRST_MS + i * STEP_MS + p * 3_000
			if (ms > pod.until) return []
			const resource = {
				...POD_CLUSTER,
				"k8s.pod.name": pod.name,
				"k8s.pod.uid": pod.uid,
				"k8s.node.name": `node-${p % 2}`,
				"k8s.pod.qos_class": "Burstable",
				maple_source_id: "src_k8s",
				...("deployment" in pod
					? { "k8s.deployment.name": pod.deployment }
					: { "k8s.statefulset.name": pod.statefulset }),
			}
			const cpu = 0.2 + 0.15 * (1 + Math.sin(i * 0.5 + p))
			const memory = 3e8 * (2 + Math.cos(i * 0.3 + p))
			const gauge = (metric: string, value: number): Point => ({
				table: "gauge",
				resource,
				metric,
				attributes: {},
				ms,
				value,
			})
			const semconv = ("deployment" in pod && pod.deployment === "worker") || pod.name === "mixed-b"
			const sum = (metric: string, value: number): Point => ({ ...gauge(metric, value), table: "sum" })
			// Semconv's memory ratios divide the working set, which is below the total usage.
			const workingSet = memory * (0.6 + 0.1 * Math.sin(i))
			const memoryShared = semconv ? workingSet : memory
			const restarts = i > 20 && (p === 0 || p === 3) ? 1 : 0
			return [
				gauge("k8s.pod.cpu.usage", cpu),
				semconv ? sum("k8s.pod.memory.usage", memory) : gauge("k8s.pod.memory.usage", memory),
				...(semconv ? [sum("k8s.pod.memory.working_set", workingSet)] : []),
				...(pod.cpuLimit > 0
					? [
							gauge(
								semconv ? "k8s.pod.cpu.limit.utilization" : "k8s.pod.cpu_limit_utilization",
								cpu / pod.cpuLimit,
							),
							gauge(
								semconv
									? "k8s.pod.memory.limit.utilization"
									: "k8s.pod.memory_limit_utilization",
								memoryShared / pod.memLimit,
							),
							gauge(
								semconv
									? "k8s.pod.cpu.request.utilization"
									: "k8s.pod.cpu_request_utilization",
								cpu / (pod.cpuLimit / 2),
							),
							gauge(
								semconv
									? "k8s.pod.memory.request.utilization"
									: "k8s.pod.memory_request_utilization",
								memoryShared / (pod.memLimit / 2),
							),
						]
					: []),
				{
					table: semconv ? ("sum" as const) : ("gauge" as const),
					resource: {
						...resource,
						"k8s.container.name": "app",
						"k8s.container.status.last_terminated_reason": restarts > 0 ? "OOMKilled" : "",
					},
					metric: semconv ? "k8s.container.restart.count" : "k8s.container.restarts",
					attributes: {},
					ms,
					value: restarts,
				},
			]
		}),
	)
}

const replicaPoints = (): ReadonlyArray<Point> =>
	Arr.flatMap(["web", "worker"], (deployment) =>
		Arr.flatMap(Arr.range(0, (LAST_MS - FIRST_MS) / STEP_MS), (i) => {
			const ms = FIRST_MS + i * STEP_MS
			const resource = { ...POD_CLUSTER, "k8s.deployment.name": deployment }
			const semconv = deployment === "worker"
			return [
				{
					table: semconv ? ("sum" as const) : ("gauge" as const),
					resource,
					metric: semconv ? "k8s.deployment.pod.desired" : "k8s.deployment.desired",
					attributes: {},
					ms,
					value: deployment === "web" ? 3 : 2,
				},
				{
					table: semconv ? ("sum" as const) : ("gauge" as const),
					resource,
					metric: semconv ? "k8s.deployment.pod.available" : "k8s.deployment.available",
					attributes: {},
					ms,
					value: deployment === "web" && ms > NOON_MS ? 2 : deployment === "web" ? 3 : 2,
				},
			]
		}),
	)

/** Two nodes: `node-0` the receivers' gauges, `node-1` semconv's names, its capacity as sums. */
const nodePoints = (): ReadonlyArray<Point> =>
	Arr.flatMap([0, 1], (n) =>
		Arr.flatMap(Arr.range(0, (LAST_MS - FIRST_MS) / STEP_MS), (i) => {
			const ms = FIRST_MS + i * STEP_MS + n * 5_000
			const resource = { ...POD_CLUSTER, "k8s.node.name": `node-${n}`, maple_source_id: "src_k8s" }
			const point = (table: "sum" | "gauge", metric: string, value: number): Point => ({
				table,
				resource,
				metric,
				attributes: {},
				ms,
				value,
			})
			return n === 0
				? [
						point("gauge", "k8s.node.cpu.usage", 1 + Math.sin(i)),
						point("gauge", "k8s.node.memory.working_set", 4e9),
						point("gauge", "k8s.node.allocatable_cpu", 4),
						point("gauge", "k8s.node.allocatable_memory", 16e9),
					]
				: [
						point("gauge", "k8s.node.cpu.usage", 1 + Math.cos(i)),
						point("sum", "k8s.node.memory.working_set", 4e9),
						point("sum", "k8s.node.cpu.allocatable", 4),
						point("sum", "k8s.node.memory.allocatable", 16e9),
					]
		}),
	)

const insertPoints = (db: Chdb, points: ReadonlyArray<Point>) =>
	Arr.forEach(["sum", "gauge"] as const, (table) => {
		const rows = Arr.map(
			Arr.filter(points, (point) => point.table === table),
			(point) =>
				`('${PARITY_ORG}', ${mapLiteral(point.resource)}, 'hostmetrics', '${point.metric}', ${mapLiteral(point.attributes)}, '${at(point.ms)}', ${point.value})`,
		)
		db.exec(
			`INSERT INTO metrics_${table} (OrgId, ResourceAttributes, ServiceName, MetricName, Attributes, TimeUnix, Value) VALUES ${Arr.join(rows, ", ")}`,
		)
	})

/** Numbers agree to float rounding (the tiers sum in a different order); everything else exactly. */
const expectSameRows = (
	hourly: ReadonlyArray<Record<string, unknown>>,
	raw: ReadonlyArray<Record<string, unknown>>,
) => {
	expect(hourly.length).toBe(raw.length)
	expect(raw.length).toBeGreaterThan(0)
	Arr.forEach(Arr.zip(hourly, raw), ([a, b]) => {
		expect(Rec.keys(a)).toEqual(Rec.keys(b))
		Arr.forEach(Rec.toEntries(b), ([key, value]) => {
			const actual = a[key]
			if (typeof value === "number" && typeof actual === "number") {
				expect(Math.abs(actual - value)).toBeLessThanOrEqual(
					Num.ReducerMax.combine(1e-9, Math.abs(value) * 1e-9),
				)
			} else {
				expect({ [key]: actual }).toEqual({ [key]: value })
			}
		})
	})
}

describeWithChdb("infra pages read the same through infra_metrics_hourly as from raw points", () => {
	let root = ""
	let db: Chdb
	const run = (compiled: { readonly sql: string }) =>
		Arr.map(
			Arr.filter(
				Str.split(Str.trim(db.query(normalizeSqlForClickHouseClient(compiled.sql))), "\n"),
				Str.isNonEmpty,
			),
			(line): Record<string, unknown> => JSON.parse(line),
		)

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-infra-parity-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		insertPoints(db, [...hostPoints(), ...podPoints(), ...replicaPoints(), ...nodePoints()])
	})

	afterAll(() => {
		db.close()
		rmSync(root, { recursive: true, force: true })
	})

	test("the window's whole hours are in the rollup", () => {
		{
			const hours = db.query(
				`SELECT uniqExact(Hour) AS hours FROM infra_metrics_hourly WHERE OrgId = '${PARITY_ORG}' AND Hour >= '${atSecond(DAY_MS + 10 * HOUR_MS)}' AND Hour < '${atSecond(DAY_MS + 13 * HOUR_MS)}' FORMAT JSONEachRow`,
			)
			expect(JSON.parse(Str.trim(hours))).toEqual({ hours: 3 })
		}
		{
			// hosts list
			const hourly = run(CH.compileUnsafe(CH.listHostsQuery({}), WINDOW))
			// The fixture exercises every figure: busy CPU, used memory, cores, the memory total and the
			// headline mount's bytes, for the receiver's keys (web-1), deprecated (db-1) and current semconv (app-1).
			expect(
				Arr.map(hourly, (row) => [
					row.hostName,
					Number(row.cpuPct) > 0 && Number(row.cpuPct) < 1,
					Number(row.memoryPct) > 0 && Number(row.memoryPct) < 1,
					row.cpuCores,
					Number(row.memoryTotalBytes) > 0,
					Number(row.diskTotalBytes) > 0,
				]),
			).toEqual([
				["app-1", true, true, 2, true, true],
				["db-1", true, true, 2, true, true],
				["web-1", true, true, 4, true, true],
			])
			expectSameRows(hourly, run(CH.compileUnsafe(CH.listHostsQuery({ tier: "raw" }), WINDOW)))
			expectSameRows(
				run(CH.compileUnsafe(CH.listHostsQuery({ search: "web" }), WINDOW)),
				run(CH.compileUnsafe(CH.listHostsQuery({ search: "web", tier: "raw" }), WINDOW)),
			)
		}

		// host detail
		Arr.forEach(["web-1", "db-1", "app-1"], (hostName) =>
			expectSameRows(
				run(CH.compileUnsafe(CH.hostDetailSummaryQuery({ hostName }), WINDOW)),
				run(CH.compileUnsafe(CH.hostDetailSummaryQuery({ hostName, tier: "raw" }), WINDOW)),
			),
		)
		expect(
			Arr.map(["web-1", "db-1", "app-1"], (hostName) =>
				Arr.map(run(CH.compileUnsafe(CH.hostDetailSummaryQuery({ hostName }), WINDOW)), (row) => [
					hostName,
					row.cpuCores,
				]),
			),
		).toEqual([[["web-1", 4]], [["db-1", 2]], [["app-1", 2]]])

		{
			// pods list, summary band and detail
			const hourly = run(CH.compileUnsafe(CH.listPodsQuery({ lifecycle: "all" }), WINDOW))
			// The shared limit is a figure; pods under no limit, or a limit that is not one value, get none.
			expect(
				Arr.map(hourly, (row) => [
					row.podName,
					Num.round(Number(row.cpuLimitCores), 0),
					Num.round(Number(row.memoryLimitBytes), 0),
				]),
			).toEqual(
				expect.arrayContaining([
					["web-a", 2, 4e9],
					["worker-b", 4, 2e9],
					["db-0", 0, 0],
				]),
			)
			// worker's pods send semconv names, memory as a sum: they read the same as the receiver's.
			const worker = Arr.findFirst(hourly, (row) => row.podName === "worker-a")
			expect(
				worker._tag === "Some" && [
					Number(worker.value.cpuLimitPct) > 0,
					Number(worker.value.memoryLimitPct) > 0,
					Number(worker.value.cpuRequestPct) > 0,
					Number(worker.value.memoryRequestPct) > 0,
					Number(worker.value.memoryBytesPeak) > 0,
					Num.round(Number(worker.value.cpuLimitCores), 0),
				],
			).toEqual([true, true, true, true, true, 1])
			expectSameRows(
				hourly,
				run(CH.compileUnsafe(CH.listPodsQuery({ lifecycle: "all", tier: "raw" }), WINDOW)),
			)
			expectSameRows(
				run(CH.compileUnsafe(CH.listPodsQuery({}), WINDOW)),
				run(CH.compileUnsafe(CH.listPodsQuery({ tier: "raw" }), WINDOW)),
			)
			expectSameRows(
				run(CH.compileUnsafe(CH.listPodsSummaryQuery({}), WINDOW)),
				run(CH.compileUnsafe(CH.listPodsSummaryQuery({ tier: "raw" }), WINDOW)),
			)
			// Each share's divisor over its own numerator: usage for the receiver's, working set for semconv's.
			expect(
				Arr.map(["web-a", "worker-a"], (podName) =>
					Arr.map(run(CH.compileUnsafe(CH.podDetailSummaryQuery({ podName }), WINDOW)), (row) => [
						podName,
						Num.round(Number(row.memoryLimitBytes), 0),
						Num.round(Number(row.memoryRequestBytes), 0),
					]),
				),
			).toEqual([[["web-a", 4e9, 2e9]], [["worker-a", 1e9, 5e8]]])
			Arr.forEach(["web-a", "worker-a", "db-0"], (podName) =>
				expectSameRows(
					run(CH.compileUnsafe(CH.podDetailSummaryQuery({ podName }), WINDOW)),
					run(CH.compileUnsafe(CH.podDetailSummaryQuery({ podName, tier: "raw" }), WINDOW)),
				),
			)
		}
	})

	test("workloads list and detail", () => {
		const hourly = run(CH.compileUnsafe(CH.listWorkloadsQuery({ kind: "deployment" }), WINDOW))
		// web's three pods share one limit; worker's two do not; web restarted once and lost a replica.
		expect(
			Arr.map(hourly, (row) => [
				row.workloadName,
				Num.round(Number(row.cpuLimitCores), 0),
				Number(row.restarts),
				row.lastTerminatedReason,
			]),
		).toEqual(
			expect.arrayContaining([
				["web", 2, 1, "OOMKilled"],
				["worker", 0, 1, "OOMKilled"],
			]),
		)
		// A family whose figure was rejected is not absent: mixed's two memory limits give no shared one.
		expect(
			Arr.map(hourly, (row) => [row.workloadName, Num.round(Number(row.memoryLimitBytes), 0)]),
		).toEqual(
			expect.arrayContaining([
				["web", 4e9],
				["worker", 0],
				["mixed", 0],
			]),
		)
		// worker's replica counts arrive as semconv sums.
		expect(
			Arr.map(hourly, (row) => [
				row.workloadName,
				Number(row.desiredReplicas),
				Number(row.readyReplicas),
			]),
		).toEqual(
			expect.arrayContaining([
				["web", 3, 2],
				["worker", 2, 2],
			]),
		)
		expectSameRows(
			hourly,
			run(CH.compileUnsafe(CH.listWorkloadsQuery({ kind: "deployment", tier: "raw" }), WINDOW)),
		)
		Arr.forEach(["web", "worker"], (workloadName) =>
			expectSameRows(
				run(
					CH.compileUnsafe(
						CH.workloadDetailSummaryQuery({ kind: "deployment", workloadName }),
						WINDOW,
					),
				),
				run(
					CH.compileUnsafe(
						CH.workloadDetailSummaryQuery({ kind: "deployment", workloadName, tier: "raw" }),
						WINDOW,
					),
				),
			),
		)
	})

	test("restarts, nodes and charts read semconv names from either table", () => {
		const restarts = run(CH.compileUnsafe(CH.podRestartsQuery({}), WINDOW))
		expect(
			Arr.map(
				Arr.filter(restarts, (row) => Number(row.restarts) > 0),
				(row) => [row.podName, Number(row.restarts), row.lastTerminatedReason],
			),
		).toEqual(
			expect.arrayContaining([
				["web-a", 1, "OOMKilled"],
				["worker-a", 1, "OOMKilled"],
			]),
		)
		const nodes = run(CH.compileUnsafe(CH.listNodesQuery({}), WINDOW))
		expect(
			Arr.map(nodes, (row) => [
				row.nodeName,
				Number(row.cpuAllocatable),
				Number(row.memoryAllocatable),
				Num.round(Number(row.memoryUtilization), 2),
			]),
		).toEqual(
			expect.arrayContaining([
				["node-0", 4, 16e9, 0.25],
				["node-1", 4, 16e9, 0.25],
			]),
		)
		const node1 = run(CH.compileUnsafe(CH.nodeDetailSummaryQuery({ nodeName: "node-1" }), WINDOW))
		expect(Arr.map(node1, (row) => [Number(row.cpuAllocatable), Number(row.memoryUsage)])).toEqual([
			[4, 4e9],
		])
		const chart = run(
			CH.compileUnsafe(
				CH.nodeGaugeTimeseriesQuery({
					nodeName: "node-1",
					metricName: "k8s.node.memory.working_set",
					capacityMetricName: "k8s.node.allocatable_memory",
				}),
				{ ...WINDOW, bucketSeconds: 3600 },
			),
		)
		expect(chart.length).toBeGreaterThan(0)
		expect(Arr.every(chart, (row) => Num.round(Number(row.avgValue), 2) === 0.25)).toBe(true)
		const podChart = run(
			CH.compileUnsafe(
				CH.podGaugeTimeseriesQuery({
					podName: "worker-a",
					metricName: "k8s.pod.cpu_limit_utilization",
				}),
				{ ...WINDOW, bucketSeconds: 3600 },
			),
		)
		expect(podChart.length).toBeGreaterThan(0)
		const workloadChart = run(
			CH.compileUnsafe(
				CH.workloadGaugeTimeseriesQuery({
					kind: "deployment",
					workloadName: "worker",
					metricName: "k8s.pod.memory.usage",
				}),
				{ ...WINDOW, bucketSeconds: 3600 },
			),
		)
		expect(workloadChart.length).toBeGreaterThan(0)

		// The host dashboard template's CPU and memory widgets group by `attr.state`: every host's states,
		// whichever spelling it sends, and no stateless bucket.
		// custom charts group by state in every spelling
		const statesOf = (metricName: string, metricType: "gauge" | "sum", hostName: string) =>
			Arr.sort(
				Arr.dedupe(
					Arr.map(
						run(
							CH.compileUnsafe(
								CH.metricsTimeseriesQuery({
									metricType,
									metric: "avg",
									groupBy: ["attribute"],
									groupByAttributeKey: "state",
									resourceAttributeFilters: [
										{ key: "host.name", mode: "equals", value: hostName },
									],
								}),
								{ ...WINDOW, bucketSeconds: 3600, metricName },
							),
						),
						(row) => String(row.groupName),
					),
				),
				Str.Order,
			)
		Arr.forEach(["web-1", "db-1", "app-1"], (hostName) => {
			expect([hostName, statesOf("system.cpu.utilization", "gauge", hostName)]).toEqual([
				hostName,
				["idle", "user"],
			])
			expect([hostName, statesOf("system.memory.usage", "sum", hostName)]).toEqual([hostName, ["used"]])
		})
	})

	test("a long window starting on the hour", () => {
		expectSameRows(
			run(CH.compileUnsafe(CH.listHostsQuery({}), LONG_WINDOW)),
			run(CH.compileUnsafe(CH.listHostsQuery({ tier: "raw" }), LONG_WINDOW)),
		)
		expectSameRows(
			run(CH.compileUnsafe(CH.hostDetailSummaryQuery({ hostName: "web-1" }), LONG_WINDOW)),
			run(CH.compileUnsafe(CH.hostDetailSummaryQuery({ hostName: "web-1", tier: "raw" }), LONG_WINDOW)),
		)
		expectSameRows(
			run(CH.compileUnsafe(CH.listPodsQuery({ lifecycle: "all" }), LONG_WINDOW)),
			run(CH.compileUnsafe(CH.listPodsQuery({ lifecycle: "all", tier: "raw" }), LONG_WINDOW)),
		)
		expectSameRows(
			run(CH.compileUnsafe(CH.listPodsSummaryQuery({}), LONG_WINDOW)),
			run(CH.compileUnsafe(CH.listPodsSummaryQuery({ tier: "raw" }), LONG_WINDOW)),
		)
		expectSameRows(
			run(CH.compileUnsafe(CH.podDetailSummaryQuery({ podName: "web-a" }), LONG_WINDOW)),
			run(CH.compileUnsafe(CH.podDetailSummaryQuery({ podName: "web-a", tier: "raw" }), LONG_WINDOW)),
		)
		expectSameRows(
			run(CH.compileUnsafe(CH.listWorkloadsQuery({ kind: "deployment" }), LONG_WINDOW)),
			run(CH.compileUnsafe(CH.listWorkloadsQuery({ kind: "deployment", tier: "raw" }), LONG_WINDOW)),
		)
		expectSameRows(
			run(
				CH.compileUnsafe(
					CH.workloadDetailSummaryQuery({ kind: "deployment", workloadName: "web" }),
					LONG_WINDOW,
				),
			),
			run(
				CH.compileUnsafe(
					CH.workloadDetailSummaryQuery({ kind: "deployment", workloadName: "web", tier: "raw" }),
					LONG_WINDOW,
				),
			),
		)

		// nodeGaugeTimeseriesQuery omits capacity-only and usage-only buckets while keeping measured zero
		const edgeOrg = "org_node_util_edges"
		const nodeRes = `map('k8s.node.name', 'node-edge')`
		db.exec(
			`INSERT INTO metrics_gauge (OrgId, ResourceAttributes, ServiceName, MetricName, Attributes, TimeUnix, Value) VALUES
			('${edgeOrg}', ${nodeRes}, 'k8s_cluster', 'k8s.node.allocatable_cpu', map(), '${at(DAY_MS + 10 * HOUR_MS + 60_000)}', 4),
			('${edgeOrg}', ${nodeRes}, 'kubeletstats', 'k8s.node.cpu.usage', map(), '${at(DAY_MS + 11 * HOUR_MS + 60_000)}', 1.5),
			('${edgeOrg}', ${nodeRes}, 'kubeletstats', 'k8s.node.cpu.usage', map(), '${at(DAY_MS + 12 * HOUR_MS + 60_000)}', 0),
			('${edgeOrg}', ${nodeRes}, 'k8s_cluster', 'k8s.node.allocatable_cpu', map(), '${at(DAY_MS + 12 * HOUR_MS + 60_000)}', 4),
			('${edgeOrg}', ${nodeRes}, 'kubeletstats', 'k8s.node.cpu.usage', map(), '${at(DAY_MS + 13 * HOUR_MS + 60_000)}', 1),
			('${edgeOrg}', ${nodeRes}, 'k8s_cluster', 'k8s.node.allocatable_cpu', map(), '${at(DAY_MS + 13 * HOUR_MS + 60_000)}', 4)`,
		)
		const rows = run(
			CH.compileUnsafe(
				CH.nodeGaugeTimeseriesQuery({
					nodeName: "node-edge",
					metricName: "k8s.node.cpu.usage",
					capacityMetricName: "k8s.node.allocatable_cpu",
				}),
				{
					orgId: OrgId.make(edgeOrg),
					startTime: atSecond(DAY_MS + 10 * HOUR_MS),
					endTime: atSecond(DAY_MS + 14 * HOUR_MS),
					bucketSeconds: 3600,
				},
			),
		)
		expect(Arr.map(rows, (row) => [String(row.bucket), Number(row.avgValue)])).toEqual([
			[atSecond(DAY_MS + 12 * HOUR_MS), 0],
			[atSecond(DAY_MS + 13 * HOUR_MS), 0.25],
		])
	})

	test("cluster-scoped node identity keeps same-named nodes in different clusters separate", () => {
		const multiOrg = "org_node_cluster_scope"
		const clusterA = `map('k8s.node.name', 'worker-1', 'k8s.cluster.name', 'cluster-a', 'k8s.node.uid', 'uid-a', 'k8s.kubelet.version', 'v1.30.0', 'deployment.environment.name', 'production')`
		const clusterB = `map('k8s.node.name', 'worker-1', 'k8s.cluster.name', 'cluster-b', 'k8s.node.uid', 'uid-b', 'k8s.kubelet.version', 'v1.31.0', 'deployment.environment.name', 'production')`
		const untagged = `map('k8s.node.name', 'worker-1', 'k8s.node.uid', 'uid-none', 'k8s.kubelet.version', 'v1.29.0')`
		const t1 = at(DAY_MS + 10 * HOUR_MS + 60_000)
		const t2 = at(DAY_MS + 11 * HOUR_MS + 60_000)
		db.exec(
			`INSERT INTO metrics_gauge (OrgId, ResourceAttributes, ServiceName, MetricName, Attributes, TimeUnix, Value) VALUES
			('${multiOrg}', ${clusterA}, 'kubeletstats', 'k8s.node.cpu.usage', map(), '${t1}', 1),
			('${multiOrg}', ${clusterA}, 'kubeletstats', 'k8s.node.memory.working_set', map(), '${t1}', 4000000000),
			('${multiOrg}', ${clusterA}, 'k8s_cluster', 'k8s.node.allocatable_cpu', map(), '${t1}', 4),
			('${multiOrg}', ${clusterA}, 'k8s_cluster', 'k8s.node.allocatable_memory', map(), '${t1}', 16000000000),
			('${multiOrg}', ${clusterB}, 'kubeletstats', 'k8s.node.cpu.usage', map(), '${t2}', 6),
			('${multiOrg}', ${clusterB}, 'kubeletstats', 'k8s.node.memory.working_set', map(), '${t2}', 24000000000),
			('${multiOrg}', ${clusterB}, 'k8s_cluster', 'k8s.node.allocatable_cpu', map(), '${t2}', 8),
			('${multiOrg}', ${clusterB}, 'k8s_cluster', 'k8s.node.allocatable_memory', map(), '${t2}', 32000000000),
			('${multiOrg}', ${untagged}, 'kubeletstats', 'k8s.node.cpu.usage', map(), '${t1}', 0.5),
			('${multiOrg}', ${untagged}, 'k8s_cluster', 'k8s.node.allocatable_cpu', map(), '${t1}', 2)`,
		)
		const multiWindow = {
			orgId: OrgId.make(multiOrg),
			startTime: atSecond(DAY_MS + 10 * HOUR_MS),
			endTime: atSecond(DAY_MS + 12 * HOUR_MS),
		}

		// List returns three distinct rows for the shared nodeName: cluster-a, cluster-b, and untagged ("").
		const listed = run(CH.compileUnsafe(CH.listNodesQuery({}), multiWindow))
		expect(
			Arr.map(listed, (row) => [
				row.clusterName,
				row.nodeName,
				row.nodeUid,
				Number(row.cpuUsage),
				Number(row.cpuAllocatable),
				Num.round(Number(row.cpuUtilization), 2),
				Num.round(Number(row.memoryUtilization), 2),
			]),
		).toEqual([
			["cluster-b", "worker-1", "uid-b", 6, 8, 0.75, 0.75],
			["", "worker-1", "uid-none", 0.5, 2, 0.25, 0],
			["cluster-a", "worker-1", "uid-a", 1, 4, 0.25, 0.25],
		])

		// Detail summary isolates each cluster's capacity and utilization, including explicit empty cluster "".
		const detailA = run(
			CH.compileUnsafe(
				CH.nodeDetailSummaryQuery({ nodeName: "worker-1", clusterName: "cluster-a" }),
				multiWindow,
			),
		)
		expect(
			Arr.map(detailA, (row) => [
				row.clusterName,
				row.nodeUid,
				Number(row.cpuUsage),
				Number(row.cpuAllocatable),
				Num.round(Number(row.cpuUtilization), 2),
			]),
		).toEqual([["cluster-a", "uid-a", 1, 4, 0.25]])

		const detailB = run(
			CH.compileUnsafe(
				CH.nodeDetailSummaryQuery({ nodeName: "worker-1", clusterName: "cluster-b" }),
				multiWindow,
			),
		)
		expect(
			Arr.map(detailB, (row) => [
				row.clusterName,
				row.nodeUid,
				Number(row.cpuUsage),
				Number(row.cpuAllocatable),
				Num.round(Number(row.cpuUtilization), 2),
			]),
		).toEqual([["cluster-b", "uid-b", 6, 8, 0.75]])

		const detailUntagged = run(
			CH.compileUnsafe(
				CH.nodeDetailSummaryQuery({ nodeName: "worker-1", clusterName: "" }),
				multiWindow,
			),
		)
		expect(
			Arr.map(detailUntagged, (row) => [
				row.clusterName,
				row.nodeUid,
				Number(row.cpuUsage),
				Number(row.cpuAllocatable),
				Num.round(Number(row.cpuUtilization), 2),
			]),
		).toEqual([["", "uid-none", 0.5, 2, 0.25]])

		// Omitting clusterName (legacy node-only URL) still never merges clusters into one row.
		const detailUnscoped = run(
			CH.compileUnsafe(CH.nodeDetailSummaryQuery({ nodeName: "worker-1" }), multiWindow),
		)
		expect(detailUnscoped[0]?.clusterName).toBe("cluster-b")
		expect(Number(detailUnscoped[0]?.cpuAllocatable)).toBe(8)
		expect(Num.round(Number(detailUnscoped[0]?.cpuUtilization), 2)).toBe(0.75)

		// Timeseries queries isolate each cluster's utilization buckets.
		const seriesA = run(
			CH.compileUnsafe(
				CH.nodeGaugeTimeseriesQuery({
					nodeName: "worker-1",
					clusterName: "cluster-a",
					metricName: "k8s.node.cpu.usage",
					capacityMetricName: "k8s.node.allocatable_cpu",
				}),
				{ ...multiWindow, bucketSeconds: 3600 },
			),
		)
		expect(Arr.map(seriesA, (row) => [String(row.bucket), Num.round(Number(row.avgValue), 2)])).toEqual([
			[atSecond(DAY_MS + 10 * HOUR_MS), 0.25],
		])

		const seriesB = run(
			CH.compileUnsafe(
				CH.nodeGaugeTimeseriesQuery({
					nodeName: "worker-1",
					clusterName: "cluster-b",
					metricName: "k8s.node.cpu.usage",
					capacityMetricName: "k8s.node.allocatable_cpu",
				}),
				{ ...multiWindow, bucketSeconds: 3600 },
			),
		)
		expect(Arr.map(seriesB, (row) => [String(row.bucket), Num.round(Number(row.avgValue), 2)])).toEqual([
			[atSecond(DAY_MS + 11 * HOUR_MS), 0.75],
		])

		// Node facets count distinct (cluster, node) pairs rather than collapsing shared names.
		const facets = run(CH.compileUnionUnsafe(CH.nodeFacetsQuery({}), multiWindow))
		const nodeFacet = Arr.findFirst(facets, (row) => row.facetType === "node" && row.name === "worker-1")
		const envFacet = Arr.findFirst(
			facets,
			(row) => row.facetType === "environment" && row.name === "production",
		)
		expect(Number(Option.getOrUndefined(nodeFacet)?.count)).toBe(3)
		expect(Number(Option.getOrUndefined(envFacet)?.count)).toBe(2)
	})
})
