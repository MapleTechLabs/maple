/**
 * Fixture world for the provider infra kinds: Cloudflare zones and Workers, Railway services,
 * PlanetScale databases and Vercel projects, answered by the aliases their queries select. One zone
 * serves 5xx above the 5% line, one Railway service runs at its CPU limit, one database's storage is
 * filling up, one Vercel project fails 8% of its requests.
 */
import { parseWarehouseDateTime } from "@maple/query-engine"
import type { FixtureRule } from "./fake-warehouse"
import { Number as Num, DateTime, Array as Arr, Option, String as Str } from "effect"

export const PROVIDER_WORLD = {
	failingZone: "api.example.com",
	hotRailwayService: "api",
	fullDatabase: "maple-prod",
	failingVercelProject: "storefront",
} as const

const BUCKETS = 12

const has = (sql: string, alias: string) => Str.includes(` AS ${alias}`)(sql)
const bucketed = (sql: string) => has(sql, "bucket")
const mentions = (sql: string, text: string) => Str.includes(text)(sql)

const windowOf = (sql: string): { start: number; end: number } => {
	const stamps = Arr.map(Arr.fromIterable(Str.matchAll(/'(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)'/g)(sql)), (m) =>
		parseWarehouseDateTime(m[1] ?? ""),
	)
	const start = stamps[0] ?? parseWarehouseDateTime("2026-10-01 06:00:00")
	return { start, end: stamps[1] ?? Num.sum(start, 3_600_000) }
}

/** Bucket starts across the window, with the shape `t` in 0..1 for curves. */
const buckets = (sql: string) => {
	const { start, end } = windowOf(sql)
	const step = Num.divideUnsafe(Num.subtract(end, start), BUCKETS)
	return Array.from({ length: BUCKETS }, (_, i) => ({
		at: Num.sum(start, Num.multiply(i, step)),
		t: Num.divideUnsafe(i, BUCKETS),
	}))
}
const isoZ = (ms: number) => `${Str.slice(0, 19)(DateTime.formatIso(DateTime.makeUnsafe(ms)))}Z`
const wire = (ms: number) =>
	Str.replace("T", " ")(Str.slice(0, 19)(DateTime.formatIso(DateTime.makeUnsafe(ms))))

interface Zone {
	readonly name: string
	readonly requests: number
	readonly rate5xx: number
	readonly cacheHit: number
	readonly ttfbP95: number
}

const FAILING_ZONE: Zone = {
	name: PROVIDER_WORLD.failingZone,
	requests: 410_000,
	rate5xx: 0.065,
	cacheHit: 0.12,
	ttfbP95: 890,
}
const ZONES: ReadonlyArray<Zone> = [
	{ name: "shop.example.com", requests: 1_240_000, rate5xx: 0.003, cacheHit: 0.81, ttfbP95: 142 },
	FAILING_ZONE,
	{ name: "status.example.com", requests: 8_200, rate5xx: 0, cacheHit: 0.95, ttfbP95: 38 },
]

/** The zone a single-zone query names, or the failing one. */
const zoneFor = (sql: string): Zone =>
	Option.getOrElse(
		Arr.findFirst(ZONES, (zone) => mentions(sql, `'cloudflare/${zone.name}'`)),
		() => FAILING_ZONE,
	)

const WORKERS = [
	{
		name: "edge-router",
		accountId: "acc_7f3e",
		requests: 2_100_000,
		errors: 44_000,
		cpuP99: 18,
		durP99: 210,
	},
	{
		name: "image-resizer",
		accountId: "acc_7f3e",
		requests: 96_000,
		errors: 120,
		cpuP99: 140,
		durP99: 1_900,
	},
] as const

const RAILWAY = [
	{
		service: "api",
		env: "production",
		envId: "env_prod",
		id: "svc_api",
		cpu: 1.85,
		cpuMax: 1.98,
		cpuLimit: 2,
		memGiB: 1.4,
	},
	{
		service: "worker",
		env: "production",
		envId: "env_prod",
		id: "svc_worker",
		cpu: 0.3,
		cpuMax: 0.6,
		cpuLimit: 2,
		memGiB: 0.6,
	},
	{
		service: "api",
		env: "staging",
		envId: "env_stg",
		id: "svc_api",
		cpu: 0.05,
		cpuMax: 0.1,
		cpuLimit: 1,
		memGiB: 0.3,
	},
] as const
const GiB = 1024 ** 3

const DATABASES = [
	{
		database: PROVIDER_WORLD.fullDatabase,
		cpu: 64,
		mem: 71,
		lag: 0.4,
		storage: 78.5,
		conns: 42,
		connsMax: 118,
	},
	{ database: "maple-analytics", cpu: 12, mem: 33, lag: 0, storage: 21, conns: 4, connsMax: 9 },
] as const

const VERCEL_PROJECTS = [
	{
		id: "prj_store",
		name: PROVIDER_WORLD.failingVercelProject,
		requests: 52_000,
		rate5xx: 0.08,
		errorLogs: 3_900,
	},
	{ id: "prj_docs", name: "docs", requests: 230_000, rate5xx: 0.001, errorLogs: 12 },
] as const

/** Vercel queries read the log drain's records, all under `cloud.provider = 'vercel'`. */
const vercelLogs = (sql: string) => mentions(sql, "= 'vercel'")

export const providerFixtureRules = (): FixtureRule[] => [
	// Vercel projects, from the log drain.
	{
		// The busiest-paths and bucketed queries count cache lookups too; they are matched below.
		match: (sql) => vercelLogs(sql) && has(sql, "cacheLookups") && !has(sql, "path") && !bucketed(sql),
		rows: Arr.map(VERCEL_PROJECTS, (p) => ({
			projectId: p.id,
			projectName: p.name,
			serviceName: p.name,
			requests: p.requests,
			requests4xx: Num.round(Num.multiply(p.requests, 0.03), 0),
			requests5xx: Num.round(Num.multiply(p.requests, p.rate5xx), 0),
			cacheHits: Num.round(Num.multiply(p.requests, 0.4), 0),
			cacheLookups: Num.round(Num.multiply(p.requests, 0.8), 0),
			errorLogs: p.errorLogs,
			lastSeen: "2026-10-01 11:59:00",
		})),
	},
	{
		match: (sql) => vercelLogs(sql) && has(sql, "requests5xx") && bucketed(sql),
		rows: (sql) =>
			Arr.map(buckets(sql), ({ at, t }) => ({
				bucket: isoZ(at),
				requests: 4_300,
				requests2xx: 3_800,
				requests3xx: 0,
				requests4xx: 130,
				requests5xx: t > 0.66 ? 900 : 60,
				cacheHits: 1_700,
				cacheLookups: 3_900,
				errorLogs: t > 0.66 ? 800 : 40,
			})),
	},
	{
		match: (sql) => vercelLogs(sql) && has(sql, "path"),
		rows: [
			{
				path: "/",
				requests: 30_000,
				requests4xx: 40,
				requests5xx: 20,
				cacheHits: 27_000,
				cacheLookups: 29_000,
			},
			{
				path: "/api/checkout",
				requests: 9_400,
				requests4xx: 120,
				requests5xx: 3_800,
				cacheHits: 0,
				cacheLookups: 0,
			},
		],
	},
	{
		match: (sql) => vercelLogs(sql) && has(sql, "spanId"),
		rows: Arr.map(Arr.range(1, 40), (i) => ({
			timestamp: `2026-10-01 11:${Str.padStart(2, "0")(String(Num.subtract(58, i)))}:00.000000000`,
			body: `Error: connect ETIMEDOUT 10.0.4.${i}:5432`,
			source: "lambda",
			traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
			spanId: "00f067aa0ba902b7",
		})),
	},
	// Cloudflare zones: the fleet list, then single-zone views.
	{
		match: (sql) => has(sql, "cacheableRequests"),
		rows: Arr.map(ZONES, (zone) => ({
			serviceName: `cloudflare/${zone.name}`,
			requests: zone.requests,
			errors5xx: Num.round(Num.multiply(zone.requests, zone.rate5xx), 0),
			errors4xx: Num.round(Num.multiply(zone.requests, 0.02), 0),
			requests2xx: Num.round(Num.multiply(zone.requests, 0.9), 0),
			requests3xx: Num.round(Num.multiply(zone.requests, 0.05), 0),
			cacheHits: Num.round(Num.multiply(Num.multiply(zone.requests, 0.7), zone.cacheHit), 0),
			cacheableRequests: Num.round(Num.multiply(zone.requests, 0.7), 0),
			bytes: Num.multiply(zone.requests, 18_000),
			visits: Num.round(Num.multiply(zone.requests, 0.1), 0),
		})),
	},
	{
		match: (sql) => has(sql, "ttfbP95Ms") && !bucketed(sql),
		rows: Arr.map(ZONES, (zone) => ({
			serviceName: `cloudflare/${zone.name}`,
			ttfbP50Ms: Num.divideUnsafe(zone.ttfbP95, 3),
			ttfbP95Ms: zone.ttfbP95,
			ttfbP99Ms: Num.multiply(zone.ttfbP95, 1.8),
			originP50Ms: Num.divideUnsafe(zone.ttfbP95, 4),
			originP95Ms: Num.multiply(zone.ttfbP95, 0.8),
			originP99Ms: Num.multiply(zone.ttfbP95, 1.5),
		})),
	},
	{
		match: (sql) => has(sql, "statusClass") && bucketed(sql),
		rows: (sql) => {
			const zone = zoneFor(sql)
			const per = Num.divideUnsafe(zone.requests, BUCKETS)
			// 5xx climb in the last third: the incident an agent should find.
			return Arr.flatMap(buckets(sql), ({ at, t }) => [
				{ bucket: isoZ(at), statusClass: "2xx", requests: Num.round(Num.multiply(per, 0.9), 0) },
				{ bucket: isoZ(at), statusClass: "4xx", requests: Num.round(Num.multiply(per, 0.02), 0) },
				{
					bucket: isoZ(at),
					statusClass: "5xx",
					requests: Num.round(
						Num.multiply(Num.multiply(per, zone.rate5xx), t > 0.66 ? 2.5 : 0.25),
						0,
					),
				},
			])
		},
	},
	{
		match: (sql) => has(sql, "cacheStatus") && bucketed(sql),
		rows: (sql) => {
			const zone = zoneFor(sql)
			const per = Num.divideUnsafe(zone.requests, BUCKETS)
			return Arr.flatMap(buckets(sql), ({ at }) => [
				{
					bucket: isoZ(at),
					cacheStatus: "hit",
					requests: Num.round(Num.multiply(Num.multiply(per, 0.7), zone.cacheHit), 0),
				},
				{
					bucket: isoZ(at),
					cacheStatus: "miss",
					requests: Num.round(
						Num.multiply(Num.multiply(per, 0.7), Num.subtract(1, zone.cacheHit)),
						0,
					),
				},
				{ bucket: isoZ(at), cacheStatus: "dynamic", requests: Num.round(Num.multiply(per, 0.3), 0) },
			])
		},
	},
	{
		match: (sql) => has(sql, "ttfbP95Ms") && bucketed(sql),
		rows: (sql) => {
			const zone = zoneFor(sql)
			return Arr.map(buckets(sql), ({ at, t }) => ({
				bucket: isoZ(at),
				ttfbP50Ms: Num.divideUnsafe(zone.ttfbP95, 3),
				ttfbP95Ms: Num.multiply(zone.ttfbP95, t > 0.66 ? 1.6 : 0.8),
				ttfbP99Ms: Num.multiply(zone.ttfbP95, 2),
				originP50Ms: Num.divideUnsafe(zone.ttfbP95, 4),
				originP95Ms: Num.multiply(zone.ttfbP95, t > 0.66 ? 1.4 : 0.7),
				originP99Ms: Num.multiply(zone.ttfbP95, 1.6),
			}))
		},
	},
	{
		match: (sql) => has(sql, "key") && has(sql, "errors5xx"),
		rows: [
			{ key: "/v1/checkout", requests: 120_000, errors5xx: 21_000, bytes: 2.1e9 },
			{ key: "/v1/cart", requests: 98_000, errors5xx: 4_100, bytes: 1.2e9 },
			{ key: "/health", requests: 60_000, errors5xx: 0, bytes: 1.2e7 },
		],
	},
	{
		match: (sql) => has(sql, "ruleId"),
		rows: [
			{
				source: "firewallManaged",
				action: "block",
				ruleId: "100015",
				host: PROVIDER_WORLD.failingZone,
				events: 5_400,
			},
			{
				source: "ratelimit",
				action: "challenge",
				ruleId: "rl-login",
				host: PROVIDER_WORLD.failingZone,
				events: 1_200,
			},
		],
	},
	{
		match: (sql) => has(sql, "action") && has(sql, "events") && bucketed(sql),
		rows: (sql) =>
			Arr.flatMap(buckets(sql), ({ at, t }) => [
				{
					bucket: isoZ(at),
					action: "block",
					events: Num.round(Num.sum(300, Num.multiply(600, t)), 0),
				},
				{ bucket: isoZ(at), action: "challenge", events: 100 },
			]),
	},
	{
		match: (sql) => has(sql, "queryName"),
		rows: [
			{ queryName: "api.example.com", queries: 88_000, nxdomain: 0 },
			{ queryName: "old-api.example.com", queries: 3_100, nxdomain: 3_100 },
		],
	},
	{
		match: (sql) => has(sql, "responseCode") && bucketed(sql),
		rows: (sql) =>
			Arr.flatMap(buckets(sql), ({ at }) => [
				{ bucket: isoZ(at), responseCode: "NOERROR", queries: 7_300 },
				{ bucket: isoZ(at), responseCode: "NXDOMAIN", queries: 260 },
			]),
	},
	// Cloudflare Workers.
	{
		match: (sql) => has(sql, "subrequests"),
		rows: Arr.map(WORKERS, (w) => ({
			serviceName: `cloudflare-worker/${w.name}`,
			accountId: w.accountId,
			requests: w.requests,
			errors: w.errors,
			subrequests: Num.multiply(w.requests, 2),
		})),
	},
	{
		match: (sql) => has(sql, "doWallP99Ms"),
		rows: (sql) =>
			Arr.map(buckets(sql), ({ at }) => ({
				bucket: isoZ(at),
				cpuP50Ms: 4,
				cpuP99Ms: 18,
				durationP50Ms: 40,
				durationP99Ms: 210,
				doWallP50Ms: 0,
				doWallP99Ms: 0,
			})),
	},
	{
		match: (sql) => has(sql, "cpuP99Ms") && !bucketed(sql),
		rows: Arr.map(WORKERS, (w) => ({
			serviceName: `cloudflare-worker/${w.name}`,
			accountId: w.accountId,
			cpuP50Ms: Num.divideUnsafe(w.cpuP99, 4),
			cpuP99Ms: w.cpuP99,
			durationP50Ms: Num.divideUnsafe(w.durP99, 5),
			durationP99Ms: w.durP99,
		})),
	},
	{
		match: (sql) => bucketed(sql) && mentions(sql, "cloudflare.durable_object.requests"),
		rows: [],
	},
	{
		match: (sql) => has(sql, "status") && bucketed(sql) && mentions(sql, "cloudflare.worker.requests"),
		rows: (sql) =>
			Arr.flatMap(buckets(sql), ({ at }) => [
				{ bucket: isoZ(at), status: "success", requests: 170_000 },
				{ bucket: isoZ(at), status: "scriptThrewException", requests: 3_700 },
			]),
	},
	// Railway.
	{
		match: (sql) => has(sql, "networkRx"),
		rows: (sql) => {
			const service = Option.getOrElse(
				Arr.findFirst(RAILWAY, (s) => mentions(sql, `'${s.envId}'`) && mentions(sql, `'${s.id}'`)),
				() => RAILWAY[0],
			)
			return Arr.map(buckets(sql), ({ at, t }) => ({
				bucket: wire(at),
				cpuAvg: Num.multiply(service.cpu, Num.sum(0.8, Num.multiply(0.3, t))),
				cpuMax: Num.ReducerMin.combine(
					service.cpuLimit,
					Num.multiply(service.cpuMax, Num.sum(0.8, Num.multiply(0.25, t))),
				),
				cpuLimit: service.cpuLimit,
				memoryAvg: Num.multiply(service.memGiB, GiB),
				memoryMax: Num.multiply(Num.multiply(service.memGiB, GiB), 1.1),
				memoryLimit: Num.multiply(4, GiB),
				networkRx: 2.4e6,
				networkTx: 9.1e6,
				diskVolume: 0,
				diskEphemeral: 1.1e8,
				replicas: 2,
			}))
		},
	},
	{
		match: (sql) => has(sql, "replicas") && has(sql, "projectName"),
		rows: (sql) =>
			Arr.map(RAILWAY, (s) => ({
				environmentId: s.envId,
				serviceId: s.id,
				serviceName: s.service,
				projectName: "shop",
				environmentName: s.env,
				cpuAvg: s.cpu,
				cpuMax: s.cpuMax,
				cpuLimit: s.cpuLimit,
				memoryAvg: Num.multiply(s.memGiB, GiB),
				memoryMax: Num.multiply(Num.multiply(s.memGiB, GiB), 1.1),
				memoryLimit: Num.multiply(4, GiB),
				replicas: 2,
				lastSeen: wire(Num.subtract(windowOf(sql).end, 60_000)),
			})),
	},
	// PlanetScale: the bucketed series first, since it also selects cpuMaxPercent.
	{
		match: (sql) => has(sql, "connectionsAvg") && bucketed(sql),
		rows: (sql) => {
			const db = Option.getOrElse(
				Arr.findFirst(DATABASES, (d) => mentions(sql, `'${d.database}'`)),
				() => DATABASES[0],
			)
			return Arr.map(buckets(sql), ({ at, t }) => ({
				bucket: wire(at),
				connectionsAvg: db.conns,
				cpuMaxPercent: Num.multiply(db.cpu, Num.sum(0.7, Num.multiply(0.4, t))),
				memMaxPercent: db.mem,
				replicaLagMaxSeconds: db.lag,
				storageUsedPercent: Num.sum(Num.subtract(db.storage, 2), Num.multiply(2, t)),
				storageSamples: 4,
			}))
		},
	},
	{
		match: (sql) => has(sql, "cpuMaxPercent"),
		rows: Arr.map(DATABASES, (d) => ({
			database: d.database,
			cpuMaxPercent: d.cpu,
			memMaxPercent: d.mem,
			replicaLagMaxSeconds: d.lag,
		})),
	},
	{
		match: (sql) => has(sql, "connectionsMax"),
		rows: Arr.map(DATABASES, (d) => ({
			database: d.database,
			connectionsAvg: d.conns,
			connectionsMax: d.connsMax,
		})),
	},
	{
		match: (sql) => has(sql, "storageSamples"),
		rows: Arr.map(DATABASES, (d) => ({
			database: d.database,
			storageUsedPercent: d.storage,
			storageSamples: 40,
		})),
	},
]
