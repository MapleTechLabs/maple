import { hypot } from "@maple/math"
import { describe, expect, it } from "vitest"
import {
	buildFlowElements,
	computeFlatPositions,
	computeNodePositions,
	dbNodeId,
	getPlatformColor,
	getServiceMapNodeColor,
	parseDbNodeId,
	topologyKey,
} from "./service-map-utils"
import type {
	ServiceMapDbEdgeRow,
	ServiceMapEdgeRow,
	ServiceMapOverviewRow,
	ServicePlatform,
} from "./service-map-types"
import { Number as Num, Array as Arr, String as Str, Option } from "effect"

const nodeById = <N extends { id: string }>(nodes: ReadonlyArray<N>, id: string): N =>
	Option.getOrThrow(Arr.findFirst(nodes, (n) => n.id === id))

const baseEdge = (overrides: Partial<ServiceMapEdgeRow> = {}): ServiceMapEdgeRow => ({
	sourceService: "api",
	targetService: "auth",
	callCount: 100,
	estimatedCallCount: 100,
	errorCount: 0,
	errorRate: 0,
	avgDurationMs: 5,
	maxDurationMs: 10,
	hasSampling: false,
	samplingWeight: 1,
	...overrides,
})

const baseDbEdge = (overrides: Partial<ServiceMapDbEdgeRow> = {}): ServiceMapDbEdgeRow => ({
	sourceService: "api",
	dbSystem: "clickhouse",
	dbNamespace: "",
	callCount: 50,
	estimatedCallCount: 50,
	errorCount: 0,
	errorRate: 0,
	avgDurationMs: 8,
	maxDurationMs: 20,
	p95DurationMs: 12,
	hasSampling: false,
	samplingWeight: 1,
	...overrides,
})

const baseOverview = (overrides: Partial<ServiceMapOverviewRow> = {}): ServiceMapOverviewRow => ({
	serviceName: "api",
	serviceNamespace: "",
	throughput: 10,
	tracedThroughput: 10,
	hasSampling: false,
	samplingWeight: 1,
	errorRate: 0,
	p50LatencyMs: 5,
	...overrides,
})

describe("buildFlowElements", () => {
	it("marks a throughput-weighted mean of environment medians as a combined value", () => {
		const { nodes } = buildFlowElements({
			edges: [],
			durationSeconds: 60,
			serviceOverviews: [
				baseOverview({ throughput: 3, p50LatencyMs: 10 }),
				baseOverview({ throughput: 1, p50LatencyMs: 1000 }),
				baseOverview({ serviceName: "web" }),
			],
		})
		expect(Arr.findFirst(nodes, (n) => n.id === "api").pipe(Option.getOrThrow).data).toMatchObject({
			avgLatencyMs: 257.5,
			hasMultipleEnvironments: true,
		})
		expect(Arr.findFirst(nodes, (n) => n.id === "web").pipe(Option.getOrThrow).data).toMatchObject({
			avgLatencyMs: 5,
			hasMultipleEnvironments: false,
		})
	})

	it("emits a database node and edge when given a db edge", () => {
		const result = buildFlowElements({
			edges: [baseEdge()],
			dbEdges: [baseDbEdge()],
			serviceOverviews: [baseOverview()],
			durationSeconds: 60,
		})

		const dbNode = Option.getOrUndefined(
			Arr.findFirst(result.nodes, (n) => n.id === dbNodeId("clickhouse", "")),
		)
		expect(dbNode).toBeDefined()
		const data = dbNode!.data
		expect(data.kind).toBe("database")
		expect(data.label).toBe("clickhouse")
		expect(data.dbSystem).toBe("clickhouse")
		expect(data.throughput).toBeCloseTo(50 / 60)
		expect(data.avgLatencyMs).toBe(8)

		const dbEdge = Option.getOrUndefined(
			Arr.findFirst(result.edges, (e) => e.target === dbNodeId("clickhouse", "")),
		)
		expect(dbEdge).toBeDefined()
		expect(dbEdge!.source).toBe("api")
	})

	it("attaches resolved hyperdrive configs to the Hyperdrive node and draws a dashed origin edge", () => {
		const result = buildFlowElements({
			edges: [baseEdge()],
			dbEdges: [
				baseDbEdge({ dbSystem: "postgresql", dbNamespace: "hyperdrive" }),
				baseDbEdge({ sourceService: "worker", dbSystem: "mysql", dbNamespace: "maple" }),
			],
			serviceOverviews: [baseOverview()],
			durationSeconds: 60,
			planetscaleDatabases: new Map([
				["maple", { name: "maple", kind: "mysql", branchCount: 1, branches: [] }],
			]),
			hyperdriveConfigs: [
				{
					id: Str.repeat(32)("a"),
					name: "maple-db",
					originHost: "aws.connect.psdb.cloud",
					originPort: 3306,
					originScheme: "mysql",
					originDatabase: "maple",
					originUser: "reader",
				},
			],
		})

		const hyperdriveNode = Option.getOrUndefined(
			Arr.findFirst(result.nodes, (n) => n.id === dbNodeId("postgresql", "hyperdrive")),
		)
		expect(hyperdriveNode).toBeDefined()
		const data = hyperdriveNode!.data
		expect(data.hyperdrive).toHaveLength(1)
		expect(Arr.getUnsafe(data.hyperdrive!, 0).matched).toEqual({ name: "maple", kind: "mysql" })

		// Other db nodes stay clean.
		const psNode = Option.getOrUndefined(
			Arr.findFirst(result.nodes, (n) => n.id === dbNodeId("mysql", "maple")),
		)
		expect(psNode!.data.hyperdrive).toBeUndefined()

		const originEdge = Option.getOrUndefined(
			Arr.findFirst(result.edges, (e) => e.data?.relation === "hyperdrive-origin"),
		)
		expect(originEdge).toBeDefined()
		expect(originEdge!.source).toBe(dbNodeId("postgresql", "hyperdrive"))
		expect(originEdge!.target).toBe(dbNodeId("mysql", "maple"))
		expect(originEdge!.data!.callCount).toBe(0)
	})

	it("skips the dashed origin edge when the matched PlanetScale node is not on the map", () => {
		const result = buildFlowElements({
			edges: [baseEdge()],
			dbEdges: [baseDbEdge({ dbSystem: "postgresql", dbNamespace: "hyperdrive" })],
			serviceOverviews: [baseOverview()],
			durationSeconds: 60,
			planetscaleDatabases: new Map([
				["maple", { name: "maple", kind: "mysql", branchCount: 1, branches: [] }],
			]),
			hyperdriveConfigs: [
				{
					id: Str.repeat(32)("a"),
					name: "maple-db",
					originHost: "aws.connect.psdb.cloud",
					originPort: 3306,
					originScheme: "mysql",
					originDatabase: "maple",
					originUser: "reader",
				},
			],
		})

		// The panel data is still attached…
		const hyperdriveNode = Option.getOrUndefined(
			Arr.findFirst(result.nodes, (n) => n.id === dbNodeId("postgresql", "hyperdrive")),
		)
		expect(hyperdriveNode!.data.hyperdrive).toHaveLength(1)
		// …but no synthetic edge points at a node that doesn't exist.
		expect(Arr.some(result.edges, (e) => e.data?.relation === "hyperdrive-origin")).toBe(false)
	})

	it("attaches platform info to service nodes", () => {
		const platforms = new Map<string, ServicePlatform>([
			["api", "cloudflare"],
			["auth", "kubernetes"],
		])

		const result = buildFlowElements({
			edges: [baseEdge()],
			serviceOverviews: [baseOverview()],
			durationSeconds: 60,
			platforms,
		})

		const apiNode = Option.getOrUndefined(Arr.findFirst(result.nodes, (n) => n.id === "api"))
		const authNode = Option.getOrUndefined(Arr.findFirst(result.nodes, (n) => n.id === "auth"))
		expect(apiNode!.data.platform).toBe("cloudflare")
		expect(authNode!.data.platform).toBe("kubernetes")
	})

	it("aggregates multiple callers into one db node", () => {
		const result = buildFlowElements({
			edges: [],
			dbEdges: [
				baseDbEdge({ sourceService: "api", callCount: 50, errorCount: 0 }),
				baseDbEdge({ sourceService: "worker", callCount: 30, errorCount: 3 }),
			],
			serviceOverviews: [],
			durationSeconds: 60,
		})

		const dbNodes = Arr.filter(result.nodes, (n) => Str.startsWith("db:")(n.id))
		expect(dbNodes).toHaveLength(1)
		const data = Arr.getUnsafe(dbNodes, 0).data
		expect(data.errorRate).toBeCloseTo(3 / 80)

		const dbEdges = Arr.filter(result.edges, (e) => e.target === dbNodeId("clickhouse", ""))
		expect(dbEdges).toHaveLength(2)
	})

	it("splits databases of the same system by namespace", () => {
		const result = buildFlowElements({
			edges: [],
			dbEdges: [
				baseDbEdge({ sourceService: "api", dbSystem: "postgresql", dbNamespace: "orders" }),
				baseDbEdge({ sourceService: "api", dbSystem: "postgresql", dbNamespace: "billing" }),
				baseDbEdge({ sourceService: "worker", dbSystem: "postgresql", dbNamespace: "orders" }),
			],
			serviceOverviews: [],
			durationSeconds: 60,
		})

		const dbNodes = Arr.filter(result.nodes, (n) => Str.startsWith("db:")(n.id))
		expect(Arr.map(dbNodes, (n) => n.id).sort()).toEqual([
			dbNodeId("postgresql", "billing"),
			dbNodeId("postgresql", "orders"),
		])
		const orders = Option.getOrUndefined(
			Arr.findFirst(result.nodes, (n) => n.id === dbNodeId("postgresql", "orders")),
		)
		const data = orders!.data
		// Named databases show the namespace as the node label…
		expect(data.label).toBe("orders")
		expect(data.dbSystem).toBe("postgresql")
		expect(data.dbNamespace).toBe("orders")
		// …and both callers of "orders" target the same node.
		const orderEdges = Arr.filter(result.edges, (e) => e.target === dbNodeId("postgresql", "orders"))
		expect(Arr.map(orderEdges, (e) => e.source).sort()).toEqual(["api", "worker"])
	})

	it("round-trips db node ids through parseDbNodeId, including ':' in components", () => {
		const id = dbNodeId("postgre:sql", "orders:main")
		expect(parseDbNodeId(id)).toEqual({ dbSystem: "postgre:sql", dbNamespace: "orders:main" })
		expect(parseDbNodeId(dbNodeId("clickhouse", ""))).toEqual({
			dbSystem: "clickhouse",
			dbNamespace: "",
		})
	})
})

describe("buildFlowElements database node metrics", () => {
	// A database node and the drill-down panel that opens when you click it read
	// the SAME edges, so they must render the same statistic. The node used to
	// divide the RAW `callCount` and hardcode `hasSampling: false` while the panel
	// showed the sample-weighted estimate: at a sample rate of 10 a Scylla node
	// read 3k/s under a panel reading 30k/s.
	it("reports the sample-weighted estimate, not the raw count", () => {
		const { nodes } = buildFlowElements({
			edges: [],
			dbEdges: [
				baseDbEdge({
					dbSystem: "scylladb",
					dbNamespace: "events",
					callCount: 3_000,
					estimatedCallCount: 30_000,
					hasSampling: true,
					samplingWeight: 10,
				}),
			],
			serviceOverviews: [baseOverview()],
			durationSeconds: 1,
		})

		const db = Option.getOrUndefined(Arr.findFirst(nodes, (n) => n.id === dbNodeId("scylladb", "events")))
		expect(db?.data.throughput).toBe(30_000)
		expect(db?.data.tracedThroughput).toBe(3_000)
		expect(db?.data.hasSampling).toBe(true)
		expect(db?.data.samplingWeight).toBe(10)
	})

	// The edge rollups store a max and carry no quantile state, so the node has no
	// p95 to show. It rendered one anyway, from the max, beside a panel showing a
	// real tDigest p95 off the same node — 3s against 7ms. `p95LatencyMs` stays
	// undefined on a database node so the two can never be confused again.
	// Migration 0022 gave the edge rollups a t-digest, so the node shows a real
	// p95 whenever there is one to merge.
	it("prefers the rollup p95 and keeps the max beside it", () => {
		const { nodes } = buildFlowElements({
			edges: [],
			dbEdges: [
				baseDbEdge({
					dbSystem: "scylladb",
					dbNamespace: "events",
					maxDurationMs: 3_000,
					p95DurationMs: 7,
				}),
			],
			serviceOverviews: [baseOverview()],
			durationSeconds: 1,
		})

		const db = Option.getOrUndefined(Arr.findFirst(nodes, (n) => n.id === dbNodeId("scylladb", "events")))
		expect(db?.data.p95LatencyMs).toBe(7)
		expect(db?.data.maxLatencyMs).toBe(3_000)
	})

	// Buckets sealed before 0022 hold an empty digest, which the query reports as
	// 0. The node must fall back to the max rather than render a fabricated 0ms
	// p95 — and the card relabels itself when it does.
	it("leaves p95 undefined when the window has no digest, so the card can relabel", () => {
		const { nodes } = buildFlowElements({
			edges: [],
			dbEdges: [
				baseDbEdge({
					dbSystem: "scylladb",
					dbNamespace: "events",
					maxDurationMs: 3_000,
					p95DurationMs: 0,
				}),
			],
			serviceOverviews: [baseOverview()],
			durationSeconds: 1,
		})

		const db = Option.getOrUndefined(Arr.findFirst(nodes, (n) => n.id === dbNodeId("scylladb", "events")))
		expect(db?.data.p95LatencyMs).toBeUndefined()
		expect(db?.data.maxLatencyMs).toBe(3_000)
	})

	it("exposes the max as maxLatencyMs and never as a p95", () => {
		const { nodes } = buildFlowElements({
			edges: [],
			dbEdges: [baseDbEdge({ dbSystem: "scylladb", dbNamespace: "events", maxDurationMs: 3_000 })],
			serviceOverviews: [baseOverview()],
			durationSeconds: 1,
		})

		const db = Option.getOrUndefined(Arr.findFirst(nodes, (n) => n.id === dbNodeId("scylladb", "events")))
		expect(db?.data.maxLatencyMs).toBe(3_000)
	})

	// Several services calling one database collapse to a single node; the
	// estimates add up and any sampled caller makes the whole node an estimate.
	it("sums estimates across callers and inherits sampling from any of them", () => {
		const { nodes } = buildFlowElements({
			edges: [],
			dbEdges: [
				baseDbEdge({
					sourceService: "api",
					dbSystem: "scylladb",
					dbNamespace: "events",
					callCount: 100,
					estimatedCallCount: 1_000,
					hasSampling: true,
					samplingWeight: 10,
					maxDurationMs: 500,
				}),
				baseDbEdge({
					sourceService: "worker",
					dbSystem: "scylladb",
					dbNamespace: "events",
					callCount: 200,
					estimatedCallCount: 200,
					maxDurationMs: 900,
				}),
			],
			serviceOverviews: [baseOverview()],
			durationSeconds: 1,
		})

		const db = Option.getOrUndefined(Arr.findFirst(nodes, (n) => n.id === dbNodeId("scylladb", "events")))
		expect(db?.data.throughput).toBe(1_200)
		expect(db?.data.tracedThroughput).toBe(300)
		expect(db?.data.hasSampling).toBe(true)
		expect(db?.data.maxLatencyMs).toBe(900)
		// The worst caller's p95 — see the note on the fold. An upper bound on the
		// node's true p95, and still a p95 rather than a different statistic.
		expect(db?.data.p95LatencyMs).toBe(baseDbEdge().p95DurationMs)
	})
})

describe("buildFlowElements namespace", () => {
	it("gives a database its callers' namespace when they all share one", () => {
		const result = buildFlowElements({
			edges: [baseEdge()],
			dbEdges: [
				baseDbEdge({ sourceService: "api", dbSystem: "postgresql" }),
				baseDbEdge({ sourceService: "auth", dbSystem: "postgresql" }),
			],
			serviceOverviews: [
				baseOverview({ serviceName: "api", serviceNamespace: "backend" }),
				baseOverview({ serviceName: "auth", serviceNamespace: "backend" }),
			],
			durationSeconds: 60,
		})
		expect(nodeById(result.nodes, "api").data.namespace).toBe("backend")
		expect(nodeById(result.nodes, dbNodeId("postgresql", "")).data.namespace).toBe("backend")
	})

	it("leaves a database out when its callers' namespaces differ or one has none", () => {
		const result = buildFlowElements({
			edges: [baseEdge({ sourceService: "api", targetService: "auth" })],
			dbEdges: [
				baseDbEdge({ sourceService: "api", dbSystem: "postgresql" }),
				baseDbEdge({ sourceService: "web", dbSystem: "postgresql" }),
				baseDbEdge({ sourceService: "api", dbSystem: "redis" }),
				baseDbEdge({ sourceService: "auth", dbSystem: "redis" }),
			],
			serviceOverviews: [
				baseOverview({ serviceName: "api", serviceNamespace: "backend" }),
				baseOverview({ serviceName: "web", serviceNamespace: "frontend" }),
			],
			durationSeconds: 60,
		})
		expect(nodeById(result.nodes, dbNodeId("postgresql", "")).data.namespace).toBeUndefined()
		expect(nodeById(result.nodes, dbNodeId("redis", "")).data.namespace).toBeUndefined()
	})

	it("ignores the dashed Hyperdrive origin edge when choosing a database's namespace", () => {
		const result = buildFlowElements({
			edges: [baseEdge()],
			dbEdges: [
				baseDbEdge({ sourceService: "api", dbSystem: "postgresql", dbNamespace: "hyperdrive" }),
				baseDbEdge({ sourceService: "worker", dbSystem: "mysql", dbNamespace: "maple" }),
			],
			serviceOverviews: [
				baseOverview({ serviceName: "api", serviceNamespace: "edge" }),
				baseOverview({ serviceName: "worker", serviceNamespace: "data" }),
			],
			durationSeconds: 60,
			planetscaleDatabases: new Map([
				["maple", { name: "maple", kind: "mysql", branchCount: 1, branches: [] }],
			]),
			hyperdriveConfigs: [
				{
					id: Str.repeat(32)("a"),
					name: "maple-db",
					originHost: "aws.connect.psdb.cloud",
					originPort: 3306,
					originScheme: "mysql",
					originDatabase: "maple",
					originUser: "reader",
				},
			],
		})
		expect(Arr.some(result.edges, (e) => e.data?.relation === "hyperdrive-origin")).toBe(true)
		expect(nodeById(result.nodes, dbNodeId("postgresql", "hyperdrive")).data.namespace).toBe("edge")
		expect(nodeById(result.nodes, dbNodeId("mysql", "maple")).data.namespace).toBe("data")
	})

	it("treats an empty namespace string as no namespace", () => {
		const result = buildFlowElements({
			edges: [baseEdge()],
			serviceOverviews: [baseOverview({ serviceName: "api", serviceNamespace: "" })],
			durationSeconds: 60,
		})
		const apiNode = Option.getOrUndefined(Arr.findFirst(result.nodes, (n) => n.id === "api"))
		expect(apiNode!.data.namespace).toBeUndefined()
	})
})

describe("computeNodePositions namespace clustering", () => {
	it("matches the flat layout when no namespace is defined", () => {
		const { nodes, edges } = buildFlowElements({
			edges: [baseEdge({ sourceService: "api", targetService: "auth" })],
			serviceOverviews: [],
			durationSeconds: 3600,
		})
		expect(computeNodePositions(nodes, edges)).toEqual(computeFlatPositions(nodes, edges))
	})

	it("places each namespace's services in disjoint vertical bands", () => {
		const { nodes, edges } = buildFlowElements({
			edges: [
				baseEdge({ sourceService: "api", targetService: "auth" }),
				baseEdge({ sourceService: "web", targetService: "cart" }),
			],
			serviceOverviews: [
				baseOverview({ serviceName: "api", serviceNamespace: "backend" }),
				baseOverview({ serviceName: "auth", serviceNamespace: "backend" }),
				baseOverview({ serviceName: "web", serviceNamespace: "frontend" }),
				baseOverview({ serviceName: "cart", serviceNamespace: "frontend" }),
			],
			durationSeconds: 3600,
		})
		const pos = computeNodePositions(nodes, edges)
		const bandOf = (ids: string[]) => {
			const ys = Arr.map(ids, (id) => pos.get(id)!.y)
			return { min: Num.ReducerMin.combineAll(ys), max: Num.ReducerMax.combineAll(ys) }
		}
		const backend = bandOf(["api", "auth"])
		const frontend = bandOf(["web", "cart"])
		const NODE_H = 70
		const disjoint = backend.max + NODE_H <= frontend.min || frontend.max + NODE_H <= backend.min
		expect(disjoint).toBe(true)
	})

	it("places a database inside its callers' namespace lane", () => {
		const { nodes, edges } = buildFlowElements({
			edges: [
				baseEdge({ sourceService: "api", targetService: "auth" }),
				baseEdge({ sourceService: "web", targetService: "cart" }),
			],
			dbEdges: [baseDbEdge({ sourceService: "auth", dbSystem: "postgresql" })],
			serviceOverviews: [
				baseOverview({ serviceName: "api", serviceNamespace: "backend" }),
				baseOverview({ serviceName: "auth", serviceNamespace: "backend" }),
				baseOverview({ serviceName: "web", serviceNamespace: "frontend" }),
				baseOverview({ serviceName: "cart", serviceNamespace: "frontend" }),
			],
			durationSeconds: 3600,
		})
		const pos = computeNodePositions(nodes, edges)
		const ys = (ids: string[]) => Arr.map(ids, (id) => pos.get(id)!.y)
		const NODE_H = 70
		const backend = ys(["api", "auth", dbNodeId("postgresql", "")])
		const frontend = ys(["web", "cart"])
		// The backend lane, database included, does not overlap the frontend lane.
		const backendMax = Num.ReducerMax.combineAll(backend) + NODE_H
		const frontendMax = Num.ReducerMax.combineAll(frontend) + NODE_H
		expect(
			backendMax <= Num.ReducerMin.combineAll(frontend) ||
				frontendMax <= Num.ReducerMin.combineAll(backend),
		).toBe(true)
	})

	it("lays out a database shared across namespaces below the namespaced clusters", () => {
		const { nodes, edges } = buildFlowElements({
			edges: [baseEdge({ sourceService: "api", targetService: "auth" })],
			dbEdges: [
				baseDbEdge({ sourceService: "api", dbSystem: "postgresql" }),
				baseDbEdge({ sourceService: "web", dbSystem: "postgresql" }),
			],
			serviceOverviews: [
				baseOverview({ serviceName: "api", serviceNamespace: "backend" }),
				baseOverview({ serviceName: "auth", serviceNamespace: "backend" }),
				baseOverview({ serviceName: "web", serviceNamespace: "frontend" }),
			],
			durationSeconds: 3600,
		})
		const pos = computeNodePositions(nodes, edges)
		const dbY = pos.get(dbNodeId("postgresql", ""))!.y
		const maxServiceY = Num.ReducerMax.combineAll([
			pos.get("api")!.y,
			pos.get("auth")!.y,
			pos.get("web")!.y,
		])
		expect(dbY).toBeGreaterThan(maxServiceY)
	})
})

describe("getServiceMapNodeColor", () => {
	it("colors database nodes with the dedicated db palette regardless of mode", () => {
		const dbData = { label: "clickhouse", kind: "database" as const, errorRate: 0 }
		expect(getServiceMapNodeColor(dbData, "service")).toBe(getServiceMapNodeColor(dbData, "health"))
		expect(getServiceMapNodeColor(dbData, "platform")).toBe(getServiceMapNodeColor(dbData, "service"))
	})

	it("returns severity colors in health mode based on error-rate buckets", () => {
		const base = { label: "api", kind: "service" as const, platform: undefined }
		expect(getServiceMapNodeColor({ ...base, errorRate: 0.06 }, "health")).toBe("var(--severity-error)")
		expect(getServiceMapNodeColor({ ...base, errorRate: 0.02 }, "health")).toBe("var(--severity-warn)")
		expect(getServiceMapNodeColor({ ...base, errorRate: 0 }, "health")).toBe("var(--severity-info)")
	})

	it("derives platform colors in platform mode", () => {
		const k8s = getServiceMapNodeColor(
			{ label: "api", kind: "service", errorRate: 0, platform: "kubernetes" },
			"platform",
		)
		const cf = getServiceMapNodeColor(
			{ label: "api", kind: "service", errorRate: 0, platform: "cloudflare" },
			"platform",
		)
		const unknown = getServiceMapNodeColor(
			{ label: "api", kind: "service", errorRate: 0, platform: undefined },
			"platform",
		)
		expect(k8s).toBe(getPlatformColor("kubernetes"))
		expect(cf).toBe(getPlatformColor("cloudflare"))
		expect(unknown).toBe(getPlatformColor(undefined))
		expect(k8s).not.toBe(cf)
	})

	it("falls back to per-service legend color in service mode", () => {
		const apiColor = getServiceMapNodeColor({ label: "api", kind: "service", errorRate: 0 }, "service")
		const authColor = getServiceMapNodeColor({ label: "auth", kind: "service", errorRate: 0 }, "service")
		expect(apiColor).not.toBe(authColor)
	})
})

describe("topologyKey", () => {
	it("is stable when only metric values change (no re-layout on refresh)", () => {
		const a = buildFlowElements({
			edges: [baseEdge()],
			serviceOverviews: [baseOverview()],
			durationSeconds: 60,
		})
		const b = buildFlowElements({
			edges: [baseEdge({ callCount: 999_999, errorRate: 0.5, avgDurationMs: 1234 })],
			serviceOverviews: [baseOverview({ throughput: 9999 })],
			durationSeconds: 60,
		})
		expect(topologyKey(a.nodes, a.edges)).toBe(topologyKey(b.nodes, b.edges))
	})

	it("changes when an edge introduces a new node", () => {
		const a = buildFlowElements({
			edges: [baseEdge()],
			serviceOverviews: [baseOverview()],
			durationSeconds: 60,
		})
		const b = buildFlowElements({
			edges: [baseEdge(), baseEdge({ sourceService: "api", targetService: "billing" })],
			serviceOverviews: [baseOverview()],
			durationSeconds: 60,
		})
		expect(topologyKey(a.nodes, a.edges)).not.toBe(topologyKey(b.nodes, b.edges))
	})

	it("is order-independent for the same topology", () => {
		const built = buildFlowElements({
			edges: [
				baseEdge({ sourceService: "api", targetService: "auth" }),
				baseEdge({ sourceService: "api", targetService: "billing" }),
			],
			serviceOverviews: [baseOverview()],
			durationSeconds: 60,
		})
		const reversed = {
			nodes: [...built.nodes].reverse(),
			edges: [...built.edges].reverse(),
		}
		expect(topologyKey(built.nodes, built.edges)).toBe(topologyKey(reversed.nodes, reversed.edges))
	})
})

describe("layout anchoring on the synchronous fallback", () => {
	// Two independent pairs, so they form two connected components that the flat
	// layout stacks vertically. Component order is the thing that used to flip.
	const twoComponents = (extra: string[] = []) =>
		buildFlowElements({
			edges: [
				baseEdge({ sourceService: "api", targetService: "auth" }),
				baseEdge({ sourceService: "web", targetService: "cart" }),
				...Arr.map(extra, (name) => baseEdge({ sourceService: name, targetService: `${name}-db` })),
			],
			serviceOverviews: [],
			durationSeconds: 3600,
		})

	it("is unchanged when no previous layout is supplied", () => {
		const { nodes, edges } = twoComponents()
		expect(computeFlatPositions(nodes, edges, undefined, undefined)).toEqual(
			computeFlatPositions(nodes, edges),
		)
	})

	it("keeps components in the vertical order the previous layout had", () => {
		const { nodes, edges } = twoComponents()
		const natural = computeFlatPositions(nodes, edges)

		// Previous layout with the two components swapped top-to-bottom.
		const flipped = new Map(
			Arr.map([...natural], ([id, at]) => [
				id,
				{ x: at.x, y: ["api", "auth"].includes(id) ? at.y + 10_000 : at.y - 10_000 },
			]),
		)
		const anchored = computeFlatPositions(nodes, edges, undefined, flipped)

		const midY = (ids: string[]) =>
			Arr.reduce(ids, 0, (sum, id) => sum + anchored.get(id)!.y) / ids.length
		// The anchored layout follows the previous order: web/cart above api/auth.
		expect(midY(["web", "cart"])).toBeLessThan(midY(["api", "auth"]))
		// ...which is the opposite of what it produces unanchored.
		const naturalMid = (ids: string[]) =>
			Arr.reduce(ids, 0, (sum, id) => sum + natural.get(id)!.y) / ids.length
		expect(naturalMid(["api", "auth"])).toBeLessThan(naturalMid(["web", "cart"]))
	})

	it("holds surviving nodes closer to where they were when the graph grows", () => {
		const before = twoComponents()
		const previous = computeFlatPositions(before.nodes, before.edges)

		// A third component appears — the kind of delta a sliding time window makes.
		const after = twoComponents(["billing"])
		const survivors = Arr.filter([...previous.keys()], (id) => Arr.some(after.nodes, (n) => n.id === id))
		const drift = (positions: Map<string, { x: number; y: number }>) =>
			Arr.reduce(survivors, 0, (sum, id) => {
				const from = previous.get(id)!
				const to = positions.get(id)!
				return sum + hypot(to.x - from.x, to.y - from.y)
			}) / survivors.length

		const unanchored = drift(computeFlatPositions(after.nodes, after.edges))
		const anchored = drift(computeFlatPositions(after.nodes, after.edges, undefined, previous))

		expect(survivors.length).toBeGreaterThan(0)
		// Unanchored, a new component shifts every survivor (mean 85 units here).
		// Anchored, the survivors do not move at all.
		expect(unanchored).toBeGreaterThan(0)
		expect(anchored).toBe(0)
	})
})
