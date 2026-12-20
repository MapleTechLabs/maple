import { describe, expect, it } from "vitest"

import type { GcpInfraServiceId } from "@maple/domain/gcp-infra"

import {
	GCP_DATABASE_RULES,
	GCP_SERVICE_RULES,
	GCP_SUBSCRIPTION_RULES,
	GCP_WORKLOAD_RULES,
	NO_GCP_SPARKS,
	gcpListRows,
	gcpListScope,
	gcpRequestedView,
	gcpRowsIn,
	gcpSparks,
	gcpViewCounts,
	gcpViewFailed,
	gcpViews,
	rowHealth,
	sortByAttention,
	type GcpFleetRead,
	type GcpSparks,
} from "./list-model"
import type { GcpCloudSqlInstance } from "./inventory"
import { gcpWorkloadId, type GcpMetricPoint } from "./tabs"
import { Array as Arr, Option, Order } from "effect"

const point = (
	keys: ReadonlyArray<string>,
	metric: string,
	label: string,
	total: number,
	samples = 1,
): GcpMetricPoint => ({ keys, metric, label, total, samples })

const read = (service: GcpInfraServiceId, points: ReadonlyArray<GcpMetricPoint>): GcpFleetRead => ({
	service,
	points,
	failed: false,
})

/** The fleet's window: a day. */
const DAY = 86_400

const RUN = "gcp.cloud_run"
const run = (
	name: string,
	project: string,
	signals: { ok?: number; c4xx?: number; c5xx?: number; p95?: number; billable?: number },
) => {
	const keys = [name, project, "us-central1"]
	return [
		point(keys, `${RUN}.requests`, "2xx", signals.ok ?? 0),
		point(keys, `${RUN}.requests`, "4xx", signals.c4xx ?? 0),
		point(keys, `${RUN}.requests`, "5xx", signals.c5xx ?? 0),
		...(signals.p95 === undefined ? [] : [point(keys, `${RUN}.request.duration`, "0.95", signals.p95)]),
		point(keys, `${RUN}.container.billable_time`, "", signals.billable ?? 0),
	]
}

const serviceRows = (points: ReadonlyArray<GcpMetricPoint>, functions: ReadonlyArray<GcpMetricPoint> = []) =>
	gcpListRows([read("cloudRun", points), read("cloudFunctions", functions)], NO_GCP_SPARKS, DAY).services

const names = (rows: ReadonlyArray<{ name: string }>) => Arr.map(rows, (row) => row.name)

describe("services", () => {
	const rows = serviceRows(
		[
			...run("checkout-api", "acme-prod", { ok: 9_660, c5xx: 340, p95: 1.8 }),
			...run("search", "acme-prod", { ok: 8_000, p95: 1.2 }),
			...run("web-frontend", "acme-prod", { ok: 20_000, c4xx: 400, p95: 0.1 }),
			// Half an instance billed all day without a request.
			...run("legacy-export", "acme-prod", { billable: 43_200 }),
			// A deploy's startup check: five billed minutes, no requests.
			...run("deploy-blip", "acme-prod", { billable: 300 }),
			// Too few requests to rate: half failing is two requests.
			...run("canary", "acme-staging", { ok: 2, c5xx: 2 }),
		],
		[
			point(["image-resize", "acme-data", "europe-west1"], "gcp.cloud_functions.executions", "ok", 900),
			point(
				["image-resize", "acme-data", "europe-west1"],
				"gcp.cloud_functions.executions",
				"crash",
				80,
			),
			point(
				["image-resize", "acme-data", "europe-west1"],
				"gcp.cloud_functions.executions",
				"timeout",
				20,
			),
		],
	)
	const health = (name: string) =>
		rowHealth(
			GCP_SERVICE_RULES,
			Option.getOrElse(
				Arr.findFirst(rows, (row) => row.name === name),
				() => Arr.getUnsafe(rows, 0),
			),
		)

	it("merges Cloud Run services and 1st gen functions into one list", () => {
		expect
			.soft(Arr.map(rows, (row) => [row.name, row.service]))
			.toContainEqual(["image-resize", "cloudFunctions"])
		expect
			.soft(Option.getOrUndefined(Arr.findFirst(rows, (row) => row.name === "image-resize")))
			.toMatchObject({
				requests: 1000,
				failed: 100,
				project: "acme-data",
				region: "europe-west1",
			})

		// rates each service by its worst signal
		expect.soft(health("checkout-api")).toBe("serving5xx")
		expect.soft(health("image-resize")).toBe("serving5xx")
		expect.soft(health("search")).toBe("slow")
		expect.soft(health("legacy-export")).toBe("idle")
		expect.soft(health("web-frontend")).toBe("ok")
		expect.soft(health("canary")).toBe("ok")
		expect.soft(health("deploy-blip")).toBe("ok")

		// scopes slow by latency alone, also when the service serves 5xx
		const slow = Arr.filter(rows, (row) => GCP_SERVICE_RULES.inScope(row, "slow"))
		expect.soft(Arr.sort(names(slow), Order.String)).toEqual(["checkout-api", "search"])
	})
})

describe("Pub/Sub subscriptions", () => {
	const SUB = "gcp.pubsub.subscription"
	const keys = (name: string) => [name, "acme-prod"]
	const sparks: GcpSparks = new Map([
		[
			gcpWorkloadId(keys("orders-fulfil")),
			new Map([[`${SUB}.undelivered_messages`, [2_000, 9_000, 48_000]]]),
		],
		// A batch consumer: a big backlog that stays put.
		[gcpWorkloadId(keys("analytics")), new Map([[`${SUB}.undelivered_messages`, [3_000, 3_200, 3_100]]])],
		// Small numbers: 4 to 40 is not a growing backlog.
		[gcpWorkloadId(keys("webhooks")), new Map([[`${SUB}.undelivered_messages`, [4, 40]]])],
	])
	const rows = gcpListRows(
		[
			read("pubsub", [
				point(keys("orders-fulfil"), `${SUB}.sent_messages`, "", 210_000),
				point(keys("orders-fulfil"), `${SUB}.push_requests`, "ack", 990),
				point(keys("orders-fulfil"), `${SUB}.push_requests`, "remote_server_5xx", 10),
				point(keys("analytics"), `${SUB}.sent_messages`, "", 920_000),
				point(keys("analytics"), `${SUB}.oldest_unacked_message.age`, "", 660),
				point(keys("webhooks"), `${SUB}.sent_messages`, "", 12_000),
				point(keys("email-send"), `${SUB}.sent_messages`, "", 88_000),
				point(keys("email-send"), `${SUB}.dead_lettered_messages`, "", 3),
			]),
		],
		sparks,
		DAY,
	).pubsub
	const find = (name: string) =>
		Option.getOrElse(
			Arr.findFirst(rows, (row) => row.name === name),
			() => Arr.getUnsafe(rows, 0),
		)

	it("reads push failures as every attempt not acked, and a pull subscription as none", () => {
		expect.soft(find("orders-fulfil")).toMatchObject({ pushRequests: 1000, pushFailed: 10 })
		expect.soft(find("analytics")).toMatchObject({ pushRequests: 0, pushFailed: 0 })

		// ranks dead-lettering above a stale backlog, and lists problems first
		expect.soft(rowHealth(GCP_SUBSCRIPTION_RULES, find("analytics"))).toBe("stale")
		expect.soft(rowHealth(GCP_SUBSCRIPTION_RULES, find("email-send"))).toBe("deadLettering")
		expect
			.soft(names(sortByAttention(GCP_SUBSCRIPTION_RULES, rows)))
			.toEqual(["orders-fulfil", "email-send", "analytics", "webhooks"])
	})
})

describe("Cloud SQL instances", () => {
	const DB = "gcp.cloud_sql"
	const keysOf = (name: string) => [`acme-prod:${name}`, "acme-prod", "us-central1"]
	const db = (
		name: string,
		use: {
			cpu?: number
			disk?: number
			connections?: number
			idleInTransaction?: number
			lag?: number
			p95?: number
			queries?: number
			transactionIds?: number
		},
	) => {
		const keys = keysOf(name)
		const gauge = (metric: string, label: string, value: number | undefined) =>
			value === undefined ? [] : [point(keys, metric, label, value * 2, 2)]
		return [
			...gauge(`${DB}.cpu.utilization`, "", use.cpu ?? 0.2),
			...gauge(`${DB}.disk.utilization`, "", use.disk ?? 0.3),
			...gauge(`${DB}.connection.count`, "", use.connections),
			...gauge(`${DB}.postgresql.connection.count`, "idle_in_transaction", use.idleInTransaction),
			...gauge(`${DB}.replication.lag`, "", use.lag),
			...gauge(`${DB}.query.duration`, "0.95", use.p95),
			...gauge(`${DB}.postgresql.transaction_id.utilization`, "", use.transactionIds),
			...(use.queries === undefined ? [] : [point(keys, `${DB}.queries`, "", use.queries)]),
		]
	}
	const instance = (name: string, settings: Partial<GcpCloudSqlInstance> = {}): GcpCloudSqlInstance => ({
		id: `acme-prod:${name}`,
		name,
		databaseVersion: "POSTGRES_15",
		edition: "ENTERPRISE",
		tier: "db-custom-4-16384",
		cpus: 4,
		memoryGb: 16,
		availabilityType: "REGIONAL",
		primary: null,
		diskSizeGb: 500,
		queryInsightsEnabled: true,
		maxConnections: 100,
		maxConnectionsSource: "default",
		...settings,
	})
	const rowsOf = (points: ReadonlyArray<GcpMetricPoint>, instances?: ReadonlyArray<GcpCloudSqlInstance>) =>
		gcpListRows([read("cloudSql", points)], NO_GCP_SPARKS, DAY, instances).cloudSql

	it("rates by the worst signal and lists the instance closest to a limit first", () => {
		const rows = rowsOf(
			[
				...db("users-mysql", { cpu: 0.23, disk: 0.34 }),
				...db("analytics-pg", { cpu: 0.41, disk: 0.88, p95: 2.4 }),
				...db("orders-db", { cpu: 0.62, disk: 0.71, connections: 97 }),
				...db("staging-pg", { cpu: 0.04, disk: 0.85 }),
			],
			[
				instance("users-mysql", { databaseVersion: "MYSQL_8_0", maxConnections: null }),
				instance("analytics-pg"),
				instance("orders-db"),
				instance("staging-pg"),
			],
		)
		expect(Arr.map(rows, (row) => [row.name, rowHealth(GCP_DATABASE_RULES, row)])).toEqual([
			["users-mysql", "ok"],
			["analytics-pg", "slow"],
			["orders-db", "atLimit"],
			["staging-pg", "fillingUp"],
		])
		expect(names(sortByAttention(GCP_DATABASE_RULES, rows))).toEqual([
			"orders-db",
			"analytics-pg",
			"staging-pg",
			"users-mysql",
		])
	})
})

describe("GKE, VMs and URL maps", () => {
	it("scopes a workload by its busiest limit and its error rate", () => {
		const vm = (name: string, cpu: number) =>
			point([name, "acme-prod", "us-central1-a"], "gcp.gce.cpu.utilization", "", cpu)
		const rows = gcpListRows(
			[read("computeEngine", [vm("idle", 0.1), vm("hot", 0.7), vm("full", 0.95)])],
			NO_GCP_SPARKS,
			DAY,
		).computeEngine
		expect(Arr.map(rows, (row) => rowHealth(GCP_WORKLOAD_RULES, row))).toEqual(["ok", "hot", "atLimit"])
		expect(names(sortByAttention(GCP_WORKLOAD_RULES, rows))).toEqual(["full", "hot", "idle"])
	})
})

describe("views", () => {
	it("reads a link from before the views", () => {
		expect(gcpRequestedView(undefined, "cloudRun")).toBe("services")
		expect(gcpRequestedView(undefined, "cloudFunctions")).toBe("services")
		expect(gcpRequestedView(undefined, "pubsub")).toBe("pubsub")
		expect(gcpRequestedView(undefined, "resources")).toBe("resources")
		expect(gcpRequestedView("cloudSql", "cloudRun")).toBe("cloudSql")
		expect(gcpRequestedView("nonsense", undefined)).toBeUndefined()
		expect(gcpRequestedView(undefined, undefined)).toBeUndefined()
	})

	const counts = { services: 7, pubsub: 4, cloudSql: 0, gke: 0, computeEngine: 0, loadBalancing: 0 }

	it("leaves the inventory out while no connection collects, also when it is requested", () => {
		expect.soft(gcpViews(counts, "resources", false)).toEqual({
			views: ["services", "pubsub"],
			view: "services",
		})

		// tells a view whose query failed from an empty one
		const fleet = [read("cloudRun", []), { ...read("cloudFunctions", []), failed: true }]
		expect.soft(gcpViewFailed(fleet, "services")).toBe(true)
		expect.soft(gcpViewFailed(fleet, "pubsub")).toBe(false)
	})
})

describe("projects", () => {
	const rows = gcpListRows(
		[
			read("cloudRun", [
				...run("checkout-api", "acme-prod", { ok: 880 }),
				...run("web-frontend", "acme-prod", { ok: 0 }),
				...run("search", "acme-staging", { ok: 10 }),
			]),
			read("cloudFunctions", [
				point(
					["image-resize", "acme-data", "europe-west1"],
					"gcp.cloud_functions.executions",
					"ok",
					110,
				),
			]),
			read("cloudSql", [
				point(
					["acme-prod:orders-db", "acme-prod", "us-central1"],
					"gcp.cloud_sql.cpu.utilization",
					"",
					0.5,
				),
				point(
					["acme-data:analytics-pg", "acme-data", "us-central1"],
					"gcp.cloud_sql.cpu.utilization",
					"",
					0.5,
				),
			]),
		],
		NO_GCP_SPARKS,
		DAY,
	)

	it("scopes every view to one project and region", () => {
		expect.soft(gcpViewCounts(gcpRowsIn(rows, { project: "acme-data" }))).toMatchObject({
			services: 1,
			cloudSql: 1,
		})
		expect.soft(gcpViewCounts(gcpRowsIn(rows, { region: "europe-west1" }))).toMatchObject({
			services: 1,
			cloudSql: 0,
		})

		// scopes the page to a project it knows, and resolves the view within it
		const scoped = gcpListScope(rows, { project: "acme-staging" }, false)
		expect.soft(scoped).toMatchObject({ project: "acme-staging", views: ["services"], view: "services" })
		expect
			.soft(gcpListScope(rows, { project: "acme-data" }, false).views)
			.toEqual(["services", "cloudSql"])
		// A project from another organization's link is no scope.
		expect.soft(gcpListScope(rows, { project: "elsewhere" }, false).project).toBeUndefined()
		expect
			.soft(gcpListScope(null, { view: "pubsub" }, false))
			.toMatchObject({ counts: null, view: "pubsub" })
	})
})

describe("sparklines", () => {
	it("fills a counter's quiet buckets with zeros and leaves a gauge's gaps out", () => {
		const keys = ["orders-fulfil", "acme-prod"]
		const sparks = gcpSparks(
			[
				{
					service: "pubsub",
					points: [
						{
							keys,
							bucket: "2026-10-14T00:00:00.000Z",
							metric: "gcp.pubsub.subscription.sent_messages",
							total: 5,
							samples: 30,
						},
						{
							keys,
							bucket: "2026-10-14T01:00:00.000Z",
							metric: "gcp.pubsub.subscription.sent_messages",
							total: 7,
							samples: 30,
						},
						{
							keys,
							bucket: "2026-10-14T01:00:00.000Z",
							metric: "gcp.pubsub.subscription.undelivered_messages",
							total: 300,
							samples: 30,
						},
						{
							keys,
							bucket: "2026-10-14T00:00:00.000Z",
							metric: "gcp.pubsub.subscription.undelivered_messages",
							total: 60,
							samples: 30,
						},
					],
				},
			],
			{ startTime: "2026-10-14 00:00:00", endTime: "2026-10-14 01:30:00", bucketSeconds: 1800 },
		)
		const series = sparks.get(gcpWorkloadId(keys))
		expect(series?.get("gcp.pubsub.subscription.sent_messages")).toEqual([5, 0, 7, 0])
		expect(series?.get("gcp.pubsub.subscription.undelivered_messages")).toEqual([2, 10])
	})
})
