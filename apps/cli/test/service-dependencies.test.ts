// "What does this service call, and who calls it" against a real ClickHouse engine (chDB).
// Every span is seeded twice: once in a sealed hour (read from the rollups) and once in a
// partial hour (read from raw `traces`), so the read is held to the same answer in both tiers.

import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import schemaSql from "@maple/local-server/schema/local-schema.sql" with { type: "text" }
import { Chdb } from "@maple/local-server/chdb"
import { decodeJsonEachRow } from "@maple/local-server/chdb-rows"
import { serviceMapRollupInserts } from "@maple/local-server/service-map-rollup"
import {
	makeWarehouseExecutor,
	normalizeSqlForClickHouseClient,
	WarehouseDriverError,
	type WarehouseSqlClient,
} from "@maple/query-engine/execution"
import {
	serviceDependencies,
	WarehouseExecutor,
	type ServiceDependenciesInput,
	type ServiceDependency,
} from "@maple/query-engine/observability"
import { UserId } from "@maple/primitives"
import { Array as Arr, DateTime, Effect, Number as Num, Record as Rec, Schema, String as Str } from "effect"
import { LOCAL_ORG_ID } from "../src/core/executor"
import { describeWithChdb } from "./libchdb-test-support"

const HOUR_MS = 3_600_000
const MINUTE_MS = 60_000
const SERVICE = "checkout"

const iso = (ms: number) =>
	Str.replace("Z", "")(Str.replace("T", " ")(DateTime.formatIso(DateTime.makeUnsafe(ms))))
const seconds = (ms: number) => Str.slice(0, 19)(iso(ms))
const mapLiteral = (attributes: Readonly<Record<string, string>>) =>
	`map(${Arr.join(
		Arr.flatMap(Rec.toEntries(attributes), ([key, value]) => [`'${key}'`, `'${value}'`]),
		", ",
	)})`

interface SeedSpan {
	readonly id: string
	readonly kind?: "Client" | "Producer"
	readonly service?: string
	readonly org?: string
	readonly status?: "Ok" | "Error"
	/** The service whose Server span answers this call: what makes it a service edge. */
	readonly answeredBy?: string
	readonly calleeStatus?: "Ok" | "Error"
	readonly attributes: Readonly<Record<string, string>>
}

const POSTGRES = { "db.system.name": "postgresql", "db.namespace": "orders" }

const SPANS: ReadonlyArray<SeedSpan> = [
	// Two traced calls into `inventory`, one of which the callee failed.
	{ id: "inventory-1", answeredBy: "inventory", attributes: { "server.address": "inventory.internal" } },
	{
		id: "inventory-2",
		answeredBy: "inventory",
		calleeStatus: "Error",
		attributes: { "server.address": "inventory.internal" },
	},
	{ id: "pg-1", attributes: POSTGRES },
	{ id: "pg-2", attributes: POSTGRES },
	{ id: "pg-3", status: "Error", attributes: POSTGRES },
	{ id: "redis", attributes: { "db.system.name": "redis" } },
	{ id: "stripe-1", attributes: { "server.address": "api.stripe.com" } },
	// Kept one in four: it stands for four calls in the estimate.
	{ id: "stripe-2", attributes: { "server.address": "api.stripe.com", SampleRate: "4" } },
	{ id: "cart", attributes: { "rpc.system.name": "grpc", "rpc.service": "shop.Cart" } },
	{
		id: "orders-topic",
		kind: "Producer",
		attributes: { "messaging.system": "kafka", "messaging.destination.name": "orders" },
	},
	// Who calls checkout.
	{ id: "web-call", service: "web", answeredBy: SERVICE, attributes: { "server.address": "checkout" } },
	// Neither end is checkout, and another org's checkout: none of it may show.
	{ id: "billing-call", service: "billing", answeredBy: "inventory", attributes: {} },
	{ id: "billing-http", service: "billing", attributes: { "server.address": "tax.example.com" } },
	{ id: "other-org", org: "other", attributes: { "server.address": "leak.example.com" } },
]

const INSERT_COLUMNS =
	"OrgId, Timestamp, TraceId, SpanId, ParentSpanId, SpanName, SpanKind, ServiceName, Duration, StatusCode, SpanAttributes"

const spanRows = (span: SeedSpan, atMs: number, tier: string): ReadonlyArray<string> => {
	const org = span.org ?? LOCAL_ORG_ID
	const caller = `('${org}', '${iso(atMs)}', 't-${tier}-${span.id}', 's-${tier}-${span.id}', '', 'call', '${span.kind ?? "Client"}', '${span.service ?? SERVICE}', 5000000, '${span.status ?? "Ok"}', ${mapLiteral(span.attributes)})`
	if (span.answeredBy === undefined) return [caller]
	const callee = `('${org}', '${iso(atMs)}', 't-${tier}-${span.id}', 'c-${tier}-${span.id}', 's-${tier}-${span.id}', 'GET /items', 'Server', '${span.answeredBy}', 1000000, '${span.calleeStatus ?? "Ok"}', map('http.route', '/items'))`
	return [caller, callee]
}

const decodeAnyRows = decodeJsonEachRow(Schema.Record(Schema.String, Schema.Unknown))

/** The fields a list is compared on; latency is asserted apart, it is not an exact figure. */
const facts = (rows: ReadonlyArray<ServiceDependency>) =>
	Arr.map(
		rows,
		(row) =>
			`${row.kind} ${row.system || "-"} ${row.name} x${row.callCount} ~${row.estimatedCallCount} err${row.errorCount}`,
	)

const OUTBOUND = [
	"database postgresql orders x3 ~3 err1",
	"service - inventory x2 ~2 err1",
	"http - api.stripe.com x2 ~5 err0",
	"database redis redis x1 ~1 err0",
	"rpc grpc shop.Cart x1 ~1 err0",
	"messaging kafka orders x1 ~1 err0",
]
const INBOUND = ["service - web x1 ~1 err0"]

describeWithChdb("service dependencies", () => {
	let root = ""
	let db: Chdb
	const currentHourMs = Num.multiply(
		Math.floor(Num.divideUnsafe(DateTime.nowUnsafe().epochMilliseconds, HOUR_MS)),
		HOUR_MS,
	)
	const hoursBack = (hours: number, minutes = 0) =>
		Num.sum(Num.subtract(currentHourMs, Num.multiply(hours, HOUR_MS)), Num.multiply(minutes, MINUTE_MS))
	const sealedAt = hoursBack(3, 10)
	const liveAt = hoursBack(1, 10)
	// Whole hours only: every row comes from a rollup.
	const sealedWindow = { startTime: seconds(hoursBack(5)), endTime: seconds(hoursBack(1)) }
	// Inside one hour: every row comes from raw `traces`.
	const liveWindow = { startTime: seconds(hoursBack(1, 5)), endTime: seconds(hoursBack(1, 30)) }
	// Whole hours and a partial one: the two tiers spliced.
	const bothWindow = { startTime: seconds(hoursBack(5)), endTime: seconds(hoursBack(1, 30)) }

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "maple-service-dependencies-"))
		db = Chdb.open({ dataDir: join(root, "data"), schemaSql })
		const rows = [
			...Arr.flatMap(SPANS, (span) => spanRows(span, sealedAt, "sealed")),
			...Arr.flatMap(SPANS, (span) => spanRows(span, liveAt, "live")),
		]
		db.exec(`INSERT INTO traces (${INSERT_COLUMNS}) VALUES ${Arr.join(rows, ", ")}`)
	})

	// The service edges and the address lookup are sealed by the rollup, one completed hour at a time.
	beforeAll(async () => {
		for (const hourMs of [hoursBack(3), hoursBack(1)]) {
			const [resolutions, edges] = await Effect.runPromise(serviceMapRollupInserts(hourMs))
			db.exec(resolutions)
			db.exec(edges)
		}
	})

	afterAll(() => {
		db?.close()
		if (root) rmSync(root, { recursive: true, force: true })
	})

	const read = (input: Omit<ServiceDependenciesInput, "service"> & { readonly service?: string }) => {
		const client: WarehouseSqlClient = {
			sql: (statement) =>
				Effect.sync(() => ({
					data: decodeAnyRows(db.query(normalizeSqlForClickHouseClient(statement.text))),
				})),
			insert: () =>
				Effect.fail(new WarehouseDriverError({ reason: "config", message: "read-only test" })),
		}
		const executor = makeWarehouseExecutor({
			createClient: () => Effect.succeed(client),
			resolveRoute: () =>
				Effect.succeed({
					source: "managed" as const,
					config: {
						kind: "chdb" as const,
						url: "",
						username: "",
						password: "",
						database: "default",
					},
					clientCacheKey: "test",
				}),
		}).asExecutor({
			orgId: LOCAL_ORG_ID,
			userId: Schema.decodeSync(UserId)("test"),
			authMode: "local" as const,
		})
		return Effect.runPromise(
			serviceDependencies({ service: SERVICE, ...input }).pipe(
				Effect.provideService(WarehouseExecutor, executor),
			),
		)
	}

	test("what a service calls, by kind and busiest first, from the rollups", async () => {
		const result = await read({ timeRange: sealedWindow })
		expect(facts(result.outbound)).toEqual(OUTBOUND)
		// The default direction asks for no callers.
		expect(result.inbound).toEqual([])
	})

	test("the same spans read from raw traces give the same list", async () => {
		expect(facts((await read({ timeRange: liveWindow })).outbound)).toEqual(OUTBOUND)
	})

	test("a window over sealed and partial hours counts each call once", async () => {
		const result = await read({ timeRange: bothWindow, direction: "both" })
		expect(Arr.map(result.outbound, (row) => `${row.name} x${row.callCount}`)).toEqual([
			"orders x6",
			"inventory x4",
			"api.stripe.com x4",
			"redis x2",
			"shop.Cart x2",
			"orders x2",
		])
		expect(Arr.map(result.inbound, (row) => `${row.name} x${row.callCount}`)).toEqual(["web x2"])
	})

	test("error rate and latency: a percentile only where the rollup holds one", async () => {
		const { outbound } = await read({ timeRange: sealedWindow })
		const [postgres, inventory, stripe] = outbound
		expect(postgres?.errorRate).toBeCloseTo(1 / 3, 5)
		expect(postgres?.avgDurationMs).toBeCloseTo(5, 3)
		expect(postgres?.p95DurationMs).toBeCloseTo(5, 1)
		expect(postgres?.maxDurationMs).toBe(5)
		expect(stripe?.p95DurationMs).toBeCloseTo(5, 1)
		// A service edge is timed by the callee's span, and its rollup stores a sum and a max.
		expect(inventory?.errorRate).toBe(0.5)
		expect(inventory?.avgDurationMs).toBeCloseTo(1, 3)
		expect(inventory?.maxDurationMs).toBe(1)
		expect(inventory?.p95DurationMs).toBeNull()
	})

	test("who calls a service, with and without what it calls", async () => {
		const both = await read({ timeRange: sealedWindow, direction: "both" })
		expect(facts(both.outbound)).toEqual(OUTBOUND)
		expect(facts(both.inbound)).toEqual(INBOUND)
		const inbound = await read({ timeRange: liveWindow, direction: "inbound" })
		expect(inbound.outbound).toEqual([])
		expect(facts(inbound.inbound)).toEqual(INBOUND)
	})

	test("a blank service has no dependencies, not the whole org's", async () => {
		const result = await read({ service: "", timeRange: sealedWindow, direction: "both" })
		expect(result.outbound).toEqual([])
		expect(result.inbound).toEqual([])
	})

	test("a read under its row limit says nothing was cut", async () => {
		expect((await read({ timeRange: sealedWindow, direction: "both" })).capped).toBe(false)
	})

	test("an environment no span carries has no dependencies", async () => {
		const result = await read({ timeRange: sealedWindow, environment: "staging", direction: "both" })
		expect(result.outbound).toEqual([])
		expect(result.inbound).toEqual([])
	})
})
