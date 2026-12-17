import { afterAll, beforeAll, beforeEach, describe, expect, it } from "@effect/vitest"
import { Array as Arr, Schema, String as Str } from "effect"
import { ServiceDependenciesOutput } from "@maple/domain/mcp-outputs"
import type { McpToolResult } from "../types"
import { installFakeWarehouse, restoreWarehouse, type FixtureRule } from "../../__evals__/fake-warehouse"
import { makeEvalRuntime, markdown, runToolDirect, type EvalRuntime } from "../../__evals__/eval-runtime"

// The tool runs through the registry against a fake warehouse: the real edge queries are
// compiled and their rows decoded, only the wire call answers from fixtures.

const WINDOW = { start_time: "2026-12-01 00:00:00", end_time: "2026-12-01 06:00:00" }

// The external read names the service map table too (its traced-callee lookup), so it is matched first.
const readsExternal = Str.includes("FROM service_external_edges_hourly")
const readsDatabases = (sql: string) => Str.includes("service_map_db_edges_hourly")(sql)
const readsMinuteTier = Str.includes("service_map_db_edges_minutely")
const readsServices = (sql: string) =>
	Str.includes("FROM service_map_edges_hourly")(sql) && !readsExternal(sql) && !readsDatabases(sql)

const edge = (callCount: number, errorCount: number, avgDurationMs: number, maxDurationMs: number) => ({
	callCount: String(callCount),
	errorCount: String(errorCount),
	avgDurationMs,
	maxDurationMs,
	estimatedSpanCount: callCount,
})

const SERVICE_EDGES = [
	{ sourceService: "checkout", targetService: "inventory", ...edge(400, 40, 12, 900) },
	{ sourceService: "web", targetService: "checkout", ...edge(900, 9, 30, 2000) },
	{ sourceService: "mobile-bff", targetService: "checkout", ...edge(100, 0, 25, 300) },
]
const DB_EDGES = [
	{
		sourceService: "checkout",
		dbSystem: "postgresql",
		dbNamespace: "orders",
		p95DurationMs: 18,
		...edge(1200, 0, 4, 250),
	},
	// A database whose spans name no namespace, and no digest for the window.
	{ sourceService: "checkout", dbSystem: "redis", dbNamespace: "", p95DurationMs: 0, ...edge(50, 0, 1, 9) },
]
const EXTERNAL_EDGES = [
	{
		sourceService: "checkout",
		targetType: "http",
		targetSystem: "",
		targetName: "api.stripe.com",
		p95DurationMs: 640,
		...edge(300, 3, 210, 4000),
		// Kept one in four.
		estimatedSpanCount: 1200,
	},
	{
		sourceService: "checkout",
		targetType: "messaging",
		targetSystem: "kafka",
		targetName: "orders",
		p95DurationMs: 3,
		...edge(20, 0, 2, 5),
	},
]

const issued: Array<string> = []
/** Switched per case: what the reads answer with, and whether the minute tier exists. */
const world = { empty: false, minuteTier: true, callers: 0 }

/** `count` callers of checkout, each busier than its one traced callee. */
const callers = (count: number) =>
	Arr.makeBy(count, (index) => ({
		sourceService: `caller-${index}`,
		targetService: "checkout",
		...edge(1000, 0, 5, 50),
	}))

const fixtures: FixtureRule[] = [
	{
		match: (sql) => {
			issued.push(sql)
			return false
		},
		rows: [],
	},
	{ match: () => world.empty, rows: [] },
	{ match: readsExternal, rows: EXTERNAL_EDGES },
	{
		match: (sql) => readsDatabases(sql) && readsMinuteTier(sql) && !world.minuteTier,
		failure: {
			message: "Unknown table expression identifier 'service_map_db_edges_minutely'",
			type: "UNKNOWN_TABLE",
		},
	},
	{ match: readsDatabases, rows: DB_EDGES },
	{
		// One read per direction: the edges into the service, or the edges out of it.
		match: readsServices,
		rows: (sql) =>
			Str.includes("TargetService = 'checkout'")(sql)
				? world.callers > 0
					? callers(world.callers)
					: Arr.filter(SERVICE_EDGES, (row) => row.targetService === "checkout")
				: Arr.filter(SERVICE_EDGES, (row) => row.sourceService === "checkout"),
	},
]

let rt: EvalRuntime

beforeAll(() => {
	installFakeWarehouse(fixtures)
	rt = makeEvalRuntime()
})

beforeEach(() => {
	issued.length = 0
	world.empty = false
	world.minuteTier = true
	world.callers = 0
})

afterAll(async () => {
	restoreWarehouse()
	await rt.dispose()
})

const call = (params: Record<string, unknown>): Promise<McpToolResult> =>
	runToolDirect(rt, "service_dependencies", { ...WINDOW, service: "checkout", ...params })
const decode = (result: McpToolResult) =>
	Schema.decodeUnknownSync(ServiceDependenciesOutput)(result.structuredContent)

describe("service_dependencies", () => {
	it("lists what a service calls and who calls it, busiest first", async () => {
		const result = await call({})
		const output = decode(result)
		expect(output.direction).toBe("both")
		expect(Arr.map(output.outbound, (row) => `${row.kind} ${row.system ?? "-"} ${row.name}`)).toEqual([
			"database postgresql orders",
			"service - inventory",
			"http - api.stripe.com",
			"database redis redis",
			"messaging kafka orders",
		])
		expect(Arr.map(output.inbound, (row) => `${row.name} x${row.callCount}`)).toEqual([
			"web x900",
			"mobile-bff x100",
		])
		expect(output.truncated).toBe(false)
		// Edges out, edges in, the databases and the external targets: four reads.
		expect(issued.length).toBe(4)
	})

	it("reports a percentile only where the rollup holds one", async () => {
		const { outbound } = decode(await call({ direction: "outbound" }))
		const [postgres, inventory, stripe, redis] = outbound
		expect(postgres?.p95DurationMs).toBe(18)
		expect(inventory).toMatchObject({ errorRate: 0.1, avgDurationMs: 12, maxDurationMs: 900 })
		expect(inventory !== undefined && "p95DurationMs" in inventory).toBe(false)
		expect(redis !== undefined && "p95DurationMs" in redis).toBe(false)
		expect(stripe).toMatchObject({ callCount: 300, estimatedCallCount: 1200, errorRate: 0.01 })
	})

	it("renders both tables, an estimate beside sampled calls and a next step for the failing target", async () => {
		const text = markdown(await call({}))
		expect(text).toContain("Calls (5)")
		expect(text).toContain("Called by (2)")
		expect(text).toContain("300 (~1,200 est.)")
		// inventory fails one call in ten: the worst target, and a service.
		expect(text).toMatch(/diagnose_service[^\n]*inventory/)
	})

	it("reads only the service's own edges when callers are not asked for", async () => {
		const output = decode(await call({ direction: "outbound" }))
		expect(output.inbound).toEqual([])
		expect(output.outbound.length).toBe(5)
		const services = Arr.filter(issued, readsServices)
		expect(services.length).toBe(1)
		expect(services[0]).not.toContain("TargetService = 'checkout'")
	})

	it("reads one statement for callers alone", async () => {
		const output = decode(await call({ direction: "inbound" }))
		expect(output.outbound).toEqual([])
		expect(Arr.map(output.inbound, (row) => row.name)).toEqual(["web", "mobile-bff"])
		expect(issued.length).toBe(1)
	})

	it("passes the environment to every read", async () => {
		await call({ environment: "production" })
		expect(issued.length).toBe(4)
		expect(Arr.every(issued, Str.includes("'production'"))).toBe(true)
	})

	it("cuts each direction at the limit and says so", async () => {
		const result = await call({ limit: 1 })
		const output = decode(result)
		expect(Arr.map(output.outbound, (row) => row.name)).toEqual(["orders"])
		expect(Arr.map(output.inbound, (row) => row.name)).toEqual(["web"])
		expect(output.truncated).toBe(true)
	})

	it("keeps what the service calls when its callers fill their own read", async () => {
		world.callers = 200
		const output = decode(await call({ limit: 200 }))
		expect(output.inbound.length).toBe(200)
		expect(Arr.map(output.outbound, (row) => row.name)).toContain("inventory")
		// The callers' read came back full, so quieter callers may be missing.
		expect(output.truncated).toBe(true)
	})

	it("keeps a follow-up call on the window and environment it answered for", async () => {
		const text = markdown(await call({ environment: "staging" }))
		const next = Arr.findFirst(Str.split("\n")(text), Str.includes("diagnose_service"))
		expect(next._tag).toBe("Some")
		const line = next._tag === "Some" ? next.value : ""
		expect(line).toContain("inventory")
		expect(line).toContain(WINDOW.start_time)
		expect(line).toContain(WINDOW.end_time)
		expect(line).toContain("staging")
	})

	it("falls back to raw spans on a cluster without the database minute tier", async () => {
		world.minuteTier = false
		const output = decode(await call({ direction: "outbound" }))
		expect(Arr.map(output.outbound, (row) => row.name)).toContain("orders")
		const databases = Arr.filter(issued, readsDatabases)
		expect(Arr.map(databases, readsMinuteTier)).toEqual([true, false])
	})

	it("says which span attributes name a dependency when a service has none", async () => {
		world.empty = true
		const result = await call({})
		const output = decode(result)
		expect(output.outbound).toEqual([])
		expect(output.inbound).toEqual([])
		const text = markdown(result)
		expect(text).toContain('No dependencies found for "checkout"')
		for (const attribute of [
			"peer.service",
			"db.system.name",
			"server.address",
			"rpc.system.name",
			"messaging.system",
		]) {
			expect(text).toContain(attribute)
		}
	})

	it("requires a service", async () => {
		const result = await runToolDirect(rt, "service_dependencies", WINDOW)
		expect(result.isError).toBe(true)
	})

	it("refuses a blank service before it reads anything", async () => {
		const result = await call({ service: "  " })
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain("service is required")
		expect(issued).toEqual([])
	})
})
