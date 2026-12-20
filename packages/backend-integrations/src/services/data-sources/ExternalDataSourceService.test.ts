import { at } from "@maple/backend-testing/indexed"
import * as Policy from "@maple/domain/policy"
import { describe, expect, it } from "@effect/vitest"
import { registerDriver, type QueryRequest, type DriverConnection } from "@maple/data-sources"
import {
	DataSourceConnectionError,
	DataSourceRateLimitedError,
	DataSourceValidationError,
	type CatalogEntry,
	type ClerkDataSourceConfig,
	type ClickHouseDataSourceConfig,
	type SourceCatalog,
} from "@maple/domain/data-sources"
import { OrgId, RoleName, UserId } from "@maple/primitives"
import { ExternalDataSources } from "@maple/db/tables"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	Array as Arr,
	ConfigProvider,
	Deferred,
	Effect,
	Fiber,
	Layer,
	Option,
	Order,
	Redacted,
	Schema,
	String as Str,
} from "effect"
import { FetchHttpClient } from "effect/http"
import { TestClock } from "effect/testing"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { Env } from "@maple/backend-platform/Env"
import { useFreshTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
import { DataSourceCallBudget, DataSourceDrivers } from "./DataSourceDrivers"
import {
	ExternalDataSourceService,
	MAX_CATALOG_ENTRIES,
	queryCallerOf,
	type QueryCaller,
} from "./ExternalDataSourceService"

const freshDb = useFreshTestDb()

const ORG = Schema.decodeSync(OrgId)("org_sources")
const OTHER_ORG = Schema.decodeSync(OrgId)("org_other")
const USER = Schema.decodeSync(UserId)("user_admin")
const SECRET = "sk_test_supersecretvalue1234"
const roles = (...names: ReadonlyArray<string>) => Arr.map(names, (name) => Schema.decodeSync(RoleName)(name))
const ROLES = {
	analyst: roles("org:analyst"),
	member: roles("org:member"),
	engineer: roles("org:engineer"),
}
/** A person or key that may run queries. */
const ENGINEER: QueryCaller = { kind: "principal", permissions: Policy.grantsOf(["org:engineer"]) }

/** What the fake drivers answer, and what they saw. */
interface World {
	testFails: boolean
	sqlCatalog: SourceCatalog
	readonly seenSecrets: Array<string | null>
	readonly prepared: Array<{ readonly request: QueryRequest; readonly entries: ReadonlyArray<string> }>
	runs: number
	/** Every catalog a driver planned against. */
	readonly planned: Array<SourceCatalog>
	/** Calls the fake API made, and whether Clerk-style 429s come back. */
	apiCalls: number
	apiThrottled: boolean
	/** When set, the SQL driver answers one row holding this text. */
	wideCell: string | null
	/** Parks the next SQL test or catalog call until released, to interleave it with an update. */
	holdTest: Hold | null
	holdCatalog: Hold | null
}

interface Hold {
	readonly entered: Deferred.Deferred<void>
	readonly release: Deferred.Deferred<void>
}

const makeHold = Effect.all({ entered: Deferred.make<void>(), release: Deferred.make<void>() })

/** Answers once the hold (if any) is released; the answer was decided when the call started. */
const heldBy = <A, E>(hold: Hold | null, answer: Effect.Effect<A, E>) =>
	hold === null
		? answer
		: Deferred.succeed(hold.entered, undefined).pipe(
				Effect.andThen(Deferred.await(hold.release)),
				Effect.andThen(answer),
			)

const table = (name: string, fields: CatalogEntry["fields"]): CatalogEntry => ({
	name,
	kind: "table",
	fields,
})

const makeWorld = (): World => ({
	testFails: false,
	sqlCatalog: {
		entries: [
			table("shop.payments", [
				{ name: "status", type: "string", sampleValues: ["paid", "failed"] },
				{ name: "email", type: "string", pii: true, sampleValues: ["ada@example.com"] },
			]),
			table("shop.orders", [{ name: "id", type: "string" }]),
		],
		examples: [
			{ title: "Failed payments", query: { _tag: "sql", sql: "SELECT count() FROM shop.payments" } },
		],
		truncated: false,
	},
	seenSecrets: [],
	prepared: [],
	runs: 0,
	planned: [],
	apiCalls: 0,
	apiThrottled: false,
	wideCell: null,
	holdTest: null,
	holdCatalog: null,
})

const secretOf = (connection: DriverConnection) =>
	connection.secret === null ? null : Redacted.value(connection.secret)

const sqlDriver = (world: World) =>
	registerDriver<"clickhouse">({
		kind: "clickhouse",
		queryLanguage: "sql:clickhouse",
		marksPersonalData: false,
		validateConnection: (input, previous) =>
			input._tag !== "clickhouse"
				? Effect.fail(new DataSourceValidationError({ message: "wrong kind" }))
				: Effect.succeed({
						config: {
							_tag: "clickhouse",
							url: input.url,
							user: input.user,
							database: input.database,
						} satisfies ClickHouseDataSourceConfig,
						secret: input.password ?? (previous === null ? "" : null),
					}),
		test: (connection) => {
			world.seenSecrets.push(secretOf(connection))
			const hold = world.holdTest
			world.holdTest = null
			return heldBy(
				hold,
				world.testFails
					? Effect.fail(
							new DataSourceConnectionError({
								message: "connection refused",
								reason: "refused",
							}),
						)
					: Effect.succeed({ warnings: ["The user can write"] }),
			)
		},
		catalog: () => {
			const hold = world.holdCatalog
			world.holdCatalog = null
			return heldBy(hold, Effect.succeed(world.sqlCatalog))
		},
		prepare: (connection, query, request, catalog) => {
			world.prepared.push({ request, entries: Arr.map(catalog.entries, (entry) => entry.name) })
			world.planned.push(catalog)
			return Effect.succeed({
				summary: { _tag: "sql", sql: query._tag === "sql" ? query.sql : "" },
				run: () =>
					Effect.sync(() => {
						world.runs += 1
						world.seenSecrets.push(secretOf(connection))
						return world.wideCell === null
							? { columns: [{ name: "n", type: "number" }], rows: [{ n: 3 }], truncated: false }
							: {
									columns: [{ name: "s", type: "string" }],
									rows: [{ s: world.wideCell }],
									truncated: false,
								}
					}),
			})
		},
	})

const apiDriver = (world: World) =>
	registerDriver<"clerk">({
		kind: "clerk",
		queryLanguage: "resource",
		marksPersonalData: true,
		validateConnection: () =>
			Effect.succeed({
				config: { _tag: "clerk", instance: "development" } satisfies ClerkDataSourceConfig,
				secret: SECRET,
			}),
		test: () => Effect.succeed({ warnings: [] }),
		catalog: () =>
			Effect.succeed({
				entries: [
					{
						name: "users",
						kind: "resource",
						timeField: "created_at",
						fields: [{ name: "created_at", type: "timestamp", note: "Signup time" }],
					},
				],
				examples: [],
				truncated: false,
			}),
		prepare: () =>
			Effect.succeed({
				summary: {
					_tag: "resource",
					strategy: "count",
					calls: 1,
					maxRows: 0,
					description: "1 count call",
				},
				run: (context) =>
					Effect.andThen(
						context.spend(1),
						Effect.suspend(() => {
							world.apiCalls += 1
							return world.apiThrottled
								? Effect.fail(
										new DataSourceRateLimitedError({
											message: "429",
											retryAfterSeconds: 30,
										}),
									)
								: Effect.succeed({ columns: [], rows: [], truncated: false })
						}),
					),
			}),
	})

const config = ConfigProvider.layer(
	ConfigProvider.fromUnknown({
		PORT: "3472",
		TINYBIRD_HOST: "https://api.tinybird.co",
		TINYBIRD_TOKEN: "test-token",
		MAPLE_AUTH_MODE: "self_hosted",
		MAPLE_ROOT_PASSWORD: "test-root-password",
		MAPLE_DEFAULT_ORG_ID: "default",
		MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
		MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
		MAPLE_INGEST_PUBLIC_URL: "https://ingest.test",
	}),
)

const makeLayer = (
	world: World,
	testDb: TestDb = freshDb(),
	budget: Layer.Layer<DataSourceCallBudget> = DataSourceCallBudget.unlimited,
) =>
	Layer.mergeAll(
		ExternalDataSourceService.layer.pipe(
			Layer.provide(DataSourceDrivers.fromList([sqlDriver(world), apiDriver(world)])),
			Layer.provide(budget),
			Layer.provide(Env.layer),
			Layer.provide(config),
		),
		FetchHttpClient.layer,
	).pipe(Layer.provideMerge(testDb.layer))

const shopProd = {
	name: "shop-prod",
	description: "Production storefront database: orders and payments",
	environment: "production",
	connection: {
		_tag: "clickhouse",
		url: "https://ch.example.com:8443",
		user: "reader",
		database: "shop",
		password: SECRET,
	},
} as const

const clerkProd = {
	name: "clerk-prod",
	description: "Production user accounts",
	environment: "production",
	connection: { _tag: "clerk", secretKey: SECRET },
} as const
const COUNT_USERS = { _tag: "resource", resource: "users", measure: { fn: "count" } } as const

const window = {
	startMs: Date.UTC(2026, 10, 1),
	endMs: Date.UTC(2026, 10, 8),
	workload: "interactive",
} as const

describe("ExternalDataSourceService", () => {
	it.effect("saves nothing when the connection test fails", () =>
		Effect.gen(function* () {
			{
				const world = makeWorld()
				world.testFails = true
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					const error = yield* service.create(ORG, USER, shopProd).pipe(Effect.flip)
					expect(error.message).toBe("Could not connect: connection refused")
					expect(yield* service.list(ORG, { agent: false })).toEqual([])
				}).pipe(Effect.provide(makeLayer(world)))
			}
			{
				// stores the secret encrypted, hands it to the driver, and captures the catalog
				const world = makeWorld()
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					const created = yield* service.create(ORG, USER, shopProd)
					expect(created).toMatchObject({
						name: "shop-prod",
						queryLanguage: "sql:clickhouse",
						secretHint: "1234",
						status: "ok",
						catalogEntryCount: 2,
					})

					const database = yield* Database
					const [row] = yield* database.execute((db) =>
						db.run(PG.from(ExternalDataSources).select()),
					)
					expect(row?.secretCiphertext).not.toContain(SECRET)
					expect(JSON.stringify(row)).not.toContain(SECRET)

					const result = yield* service.query(
						ORG,
						"shop-prod",
						{ _tag: "sql", sql: "SELECT 1" },
						window,
						{
							agent: false,
						},
						ENGINEER,
					)
					expect(result).toMatchObject({
						rows: [{ n: 3 }],
						executed: true,
						language: "sql:clickhouse",
					})
					expect(world.seenSecrets).toEqual([SECRET, SECRET])
					expect(yield* service.list(OTHER_ORG, { agent: false })).toEqual([])
				}).pipe(Effect.provide(makeLayer(world)))
			}
			{
				// runs queries with a password replaced through an update
				const world = makeWorld()
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					const created = yield* service.create(ORG, USER, shopProd)
					yield* service.update(ORG, USER, created.id, {
						connection: { ...shopProd.connection, password: "sk_replaced_later" },
					})
					yield* service.query(
						ORG,
						"shop-prod",
						{ _tag: "sql", sql: "SELECT 1" },
						window,
						{ agent: false },
						ENGINEER,
					)
					expect(world.seenSecrets.at(-1)).toBe("sk_replaced_later")
				}).pipe(Effect.provide(makeLayer(world)))
			}
			{
				// refuses a stored secret that is not in the v2 envelope
				const world = makeWorld()
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					const created = yield* service.create(ORG, USER, shopProd)
					const database = yield* Database
					yield* database.execute((db) =>
						db.run(
							PG.update(ExternalDataSources)
								.set({
									secretCiphertext: Buffer.from("old").toString("base64"),
									secretIv: Buffer.alloc(12, 1).toString("base64"),
									secretTag: Buffer.alloc(16, 2).toString("base64"),
								})
								.where(($) => [$.id.eq(created.id)]),
						),
					)
					const runsBefore = world.runs
					const error = yield* service
						.query(
							ORG,
							"shop-prod",
							{ _tag: "sql", sql: "SELECT 1" },
							window,
							{ agent: false },
							ENGINEER,
						)
						.pipe(Effect.flip)
					expect(error._tag).toBe("@maple/data-sources/Persistence")
					expect(world.runs).toBe(runsBefore)
				}).pipe(Effect.provide(makeLayer(world)))
			}
		}),
	)

	it.effect("keeps admin curation across a refresh and drops entries the source lost", () =>
		Effect.gen(function* () {
			{
				const world = makeWorld()
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					const created = yield* service.create(ORG, USER, shopProd)
					yield* service.updateCatalogEntry(ORG, created.id, "shop.payments", {
						exposed: false,
						note: "Amounts in cents",
						fieldNotes: { status: "paid, failed, refunded" },
					})
					world.sqlCatalog = { ...world.sqlCatalog, entries: [at(world.sqlCatalog.entries, 0)] }
					const refreshed = yield* service.refreshCatalog(ORG, created.id)
					expect(refreshed.catalogEntryCount).toBe(1)

					const view = yield* service.catalog(ORG, "shop-prod", { agent: false })
					expect(view.entries).toHaveLength(1)
					expect(view.entries[0]).toMatchObject({
						name: "shop.payments",
						exposed: false,
						note: "Amounts in cents",
					})
					expect(
						Arr.findFirst(view.entries[0]?.fields ?? [], (field) => field.name === "status").pipe(
							Option.map((field) => field.note),
							Option.getOrUndefined,
						),
					).toBe("paid, failed, refunded")
				}).pipe(Effect.provide(makeLayer(world)))
			}
			{
				// shows agents only what the admin allowed
				const world = makeWorld()
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					const shop = yield* service.create(ORG, USER, shopProd)
					yield* service.create(ORG, USER, {
						name: "clerk-dev",
						description: "Development user accounts",
						environment: "development",
						agentAccess: false,
						connection: { _tag: "clerk", secretKey: SECRET },
					})
					yield* service.updateCatalogEntry(ORG, shop.id, "shop.orders", { exposed: false })

					const forAgents = yield* service.list(ORG, { agent: true })
					expect(Arr.map(forAgents, (source) => source.name)).toEqual(["shop-prod"])
					const hidden = yield* service.get(ORG, "clerk-dev", { agent: true }).pipe(Effect.flip)
					expect(hidden._tag).toBe("@maple/data-sources/NotFound")

					const view = yield* service.catalog(ORG, "shop-prod", { agent: true })
					expect(Arr.map(view.entries, (entry) => entry.name)).toEqual(["shop.payments"])
					const email = Arr.findFirst(
						view.entries[0]?.fields ?? [],
						(field) => field.name === "email",
					)
					expect(Option.map(email, (field) => field.sampleValues)).toEqual(Option.some([]))

					expect(yield* service.search(ORG, "orders", { agent: true })).toEqual([])
					// People still see the hidden entry in the catalog, where they can expose it again.
					const forPeople = yield* service.catalog(ORG, "shop-prod", { agent: false })
					expect(Arr.map(forPeople.entries, (entry) => [entry.name, entry.exposed])).toEqual([
						["shop.orders", false],
						["shop.payments", true],
					])

					yield* service.query(
						ORG,
						"shop-prod",
						{ _tag: "sql", sql: "SELECT 1" },
						window,
						{ agent: true },
						ENGINEER,
					)
					expect(world.prepared.at(-1)?.request.redactPii).toBe(true)
				}).pipe(Effect.provide(makeLayer(world)))
			}
		}),
	)

	it.effect("names the right query form, suggests names, and explains without running", () =>
		Effect.gen(function* () {
			{
				const world = makeWorld()
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					yield* service.create(ORG, USER, shopProd)
					yield* service.create(ORG, USER, {
						name: "clerk-prod",
						description: "Production user accounts",
						environment: "production",
						connection: { _tag: "clerk", secretKey: SECRET },
					})

					const sqlToApi = yield* service
						.query(
							ORG,
							"clerk-prod",
							{ _tag: "sql", sql: "SELECT count(*) FROM users" },
							window,
							{
								agent: true,
							},
							ENGINEER,
						)
						.pipe(Effect.flip)
					expect(sqlToApi.message).toContain("takes a resource query, not SQL")

					const missing = yield* service
						.query(
							ORG,
							"shop-prd",
							{ _tag: "sql", sql: "SELECT 1" },
							window,
							{ agent: true },
							ENGINEER,
						)
						.pipe(Effect.flip)
					expect(
						missing._tag === "@maple/data-sources/NotFound" ? missing.suggestions : [],
					).toContain("shop-prod")

					const explained = yield* service.query(
						ORG,
						"shop-prod",
						{ _tag: "sql", sql: "SELECT 1" },
						{ ...window, explain: true },
						{ agent: true },
						ENGINEER,
					)
					expect(explained).toMatchObject({
						executed: false,
						plan: { _tag: "sql", sql: "SELECT 1" },
					})
					expect(world.runs).toBe(0)
				}).pipe(Effect.provide(makeLayer(world)))
			}
			{
				// keeps a hidden entry hidden when it drops out of the source and comes back
				const world = makeWorld()
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					const created = yield* service.create(ORG, USER, shopProd)
					yield* service.updateCatalogEntry(ORG, created.id, "shop.orders", { exposed: false })
					const full = world.sqlCatalog
					world.sqlCatalog = { ...full, entries: [] }
					const emptied = yield* service.refreshCatalog(ORG, created.id)
					expect(emptied.catalogEntryCount).toBe(0)
					world.sqlCatalog = full
					yield* service.refreshCatalog(ORG, created.id)
					const view = yield* service.catalog(ORG, "shop-prod", { agent: false })
					expect(Arr.map(view.entries, (entry) => [entry.name, entry.exposed])).toEqual([
						["shop.orders", false],
						["shop.payments", true],
					])
				}).pipe(Effect.provide(makeLayer(world)))
			}
			{
				// hands agents' queries only the entries they may see
				const world = makeWorld()
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					const created = yield* service.create(ORG, USER, shopProd)
					yield* service.updateCatalogEntry(ORG, created.id, "shop.orders", { exposed: false })
					const sql = { _tag: "sql", sql: "SELECT 1" } as const
					yield* service.query(ORG, "shop-prod", sql, window, { agent: true }, ENGINEER)
					expect(world.prepared.at(-1)?.entries).toEqual(["shop.payments"])
					yield* service.query(ORG, "shop-prod", sql, window, { agent: false }, ENGINEER)
					expect(Arr.sort(world.prepared.at(-1)?.entries ?? [], Order.String)).toEqual([
						"shop.orders",
						"shop.payments",
					])
				}).pipe(Effect.provide(makeLayer(world)))
			}
			{
				// shows no hint for a short password
				const world = makeWorld()
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					const created = yield* service.create(ORG, USER, {
						...shopProd,
						connection: { ...shopProd.connection, password: "hunter2" },
					})
					expect(created.secretHint).toBeNull()
					expect(created.hasSecret).toBe(true)
				}).pipe(Effect.provide(makeLayer(world)))
			}
			{
				// refuses a time grid too fine to build, before reaching the driver
				const world = makeWorld()
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					yield* service.create(ORG, USER, shopProd)
					const error = yield* service
						.query(
							ORG,
							"shop-prod",
							{ _tag: "sql", sql: "SELECT 1" },
							{ ...window, granularitySeconds: 1 },
							{ agent: true },
							ENGINEER,
						)
						.pipe(Effect.flip)
					expect(error._tag).toBe("@maple/data-sources/Validation")
					expect(world.prepared).toHaveLength(0)
				}).pipe(Effect.provide(makeLayer(world)))
			}
		}),
	)

	it.effect("stops calling a source that answered 429 until its Retry-After passes", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const service = yield* ExternalDataSourceService
			yield* service.create(ORG, USER, {
				name: "clerk-prod",
				description: "Production user accounts",
				environment: "production",
				connection: { _tag: "clerk", secretKey: SECRET },
			})
			const count = { _tag: "resource", resource: "users", measure: { fn: "count" } } as const
			world.apiThrottled = true
			yield* service
				.query(ORG, "clerk-prod", count, window, { agent: true }, ENGINEER)
				.pipe(Effect.flip)
			expect(world.apiCalls).toBe(1)
			world.apiThrottled = false
			const second = yield* service
				.query(ORG, "clerk-prod", count, window, { agent: true }, ENGINEER)
				.pipe(Effect.flip)
			expect(second).toMatchObject({ _tag: "@maple/data-sources/RateLimited" })
			expect(world.apiCalls).toBe(1)
		}).pipe(Effect.provide(makeLayer(world)))
	})

	it.effect("ends a wait the source asked for on time, however often it is polled meanwhile", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const service = yield* ExternalDataSourceService
			yield* service.create(ORG, USER, clerkProd)
			const ask = service
				.query(ORG, "clerk-prod", COUNT_USERS, window, { agent: true }, ENGINEER)
				.pipe(Effect.result)
			world.apiThrottled = true
			yield* ask
			world.apiThrottled = false
			// The source said 30 s. Asking again inside the wait must not push its end back.
			yield* TestClock.adjust("29500 millis")
			const early = yield* ask
			yield* TestClock.adjust("900 millis")
			const onTime = yield* ask
			expect([early._tag, onTime._tag]).toEqual(["Failure", "Success"])
			expect(world.apiCalls).toBe(2)
		}).pipe(Effect.provide(makeLayer(world)))
	})

	it.effect("starts no wait when Maple's own limit refuses a call, and says whose limit it was", () =>
		Effect.gen(function* () {
			{
				const world = makeWorld()
				const refusals = { left: 1 }
				const budget = Layer.succeed(DataSourceCallBudget, {
					spend: () =>
						Effect.suspend(() => {
							refusals.left -= 1
							return refusals.left >= 0
								? Effect.fail(
										new DataSourceRateLimitedError({
											message: "Maple's own limit for one data source is reached.",
											retryAfterSeconds: 60,
											limitedBy: "maple",
										}),
									)
								: Effect.void
						}),
				})
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					yield* service.create(ORG, USER, clerkProd)
					const ask = service.query(
						ORG,
						"clerk-prod",
						COUNT_USERS,
						window,
						{ agent: true },
						ENGINEER,
					)
					const refused = yield* Effect.flip(ask)
					expect(refused.message).toBe("Maple's own limit for one data source is reached.")
					// The very next call goes through: the refusal was Maple's, not the source's.
					yield* ask
					expect(world.apiCalls).toBe(1)
				}).pipe(Effect.provide(makeLayer(world, freshDb(), budget)))
			}
			{
				// keeps field notes on an entry that drops out of the source and comes back
				const world = makeWorld()
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					const created = yield* service.create(ORG, USER, shopProd)
					yield* service.updateCatalogEntry(ORG, created.id, "shop.orders", {
						fieldNotes: { id: "order id" },
					})
					const full = world.sqlCatalog
					world.sqlCatalog = { ...full, entries: [] }
					yield* service.refreshCatalog(ORG, created.id)
					world.sqlCatalog = full
					yield* service.refreshCatalog(ORG, created.id)
					const view = yield* service.catalog(ORG, "shop-prod", { agent: false })
					const orders = Arr.findFirst(view.entries, (entry) => entry.name === "shop.orders")
					expect(Option.map(orders, (entry) => entry.fields[0]?.note)).toEqual(
						Option.some("order id"),
					)
				}).pipe(Effect.provide(makeLayer(world)))
			}
			{
				// never shows agents an example that names a hidden entry
				const world = makeWorld()
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					const created = yield* service.create(ORG, USER, shopProd)
					yield* service.updateCatalogEntry(ORG, created.id, "shop.payments", { exposed: false })
					expect((yield* service.catalog(ORG, "shop-prod", { agent: true })).examples).toEqual([])
					expect(
						(yield* service.catalog(ORG, "shop-prod", { agent: false })).examples,
					).toHaveLength(1)
				}).pipe(Effect.provide(makeLayer(world)))
			}
			{
				// refuses a result over the byte cap
				const world = makeWorld()
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					yield* service.create(ORG, USER, shopProd)
					world.wideCell = Str.repeat(6_000_000)("x")
					const error = yield* service
						.query(
							ORG,
							"shop-prod",
							{ _tag: "sql", sql: "SELECT s FROM t" },
							window,
							{ agent: false },
							ENGINEER,
						)
						.pipe(Effect.flip)
					expect(error._tag).toBe("@maple/data-sources/Limit")
				}).pipe(Effect.provide(makeLayer(world)))
			}
			{
				// lets an admin clear a detected note or time field, or go back to it
				const world = makeWorld()
				world.sqlCatalog = {
					...world.sqlCatalog,
					entries: [
						{
							...at(world.sqlCatalog.entries, 0),
							note: "Card payments",
							timeField: "created_at",
						},
					],
				}
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					const created = yield* service.create(ORG, USER, shopProd)
					const cleared = yield* service.updateCatalogEntry(ORG, created.id, "shop.payments", {
						note: "",
						timeField: "",
					})
					expect([cleared.note, cleared.timeField]).toEqual([undefined, undefined])
					const restored = yield* service.updateCatalogEntry(ORG, created.id, "shop.payments", {
						note: null,
						timeField: null,
					})
					expect([restored.note, restored.timeField]).toEqual(["Card payments", "created_at"])
				}).pipe(Effect.provide(makeLayer(world)))
			}
		}),
	)

	it.effect("keeps the stored password on an update without one, and refuses a change of kind", () =>
		Effect.gen(function* () {
			{
				const world = makeWorld()
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					const created = yield* service.create(ORG, USER, shopProd)
					const { password: _password, ...withoutPassword } = shopProd.connection
					yield* service.update(ORG, USER, created.id, {
						description: "Storefront, read replica",
						connection: { ...withoutPassword, user: "reader2" },
					})
					yield* service.query(
						ORG,
						"shop-prod",
						{ _tag: "sql", sql: "SELECT 1" },
						window,
						{ agent: false },
						ENGINEER,
					)
					expect(world.seenSecrets.at(-1)).toBe(SECRET)
					const kindChange = yield* service
						.update(ORG, USER, created.id, { connection: { _tag: "clerk", secretKey: SECRET } })
						.pipe(Effect.flip)
					expect(kindChange._tag).toBe("@maple/data-sources/Validation")
				}).pipe(Effect.provide(makeLayer(world)))
			}
			{
				// records a failed test on the source, and a delete stays inside the org
				const world = makeWorld()
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					const mine = yield* service.create(ORG, USER, shopProd)
					yield* service.create(OTHER_ORG, USER, shopProd)
					world.testFails = true
					const result = yield* service.test(ORG, mine.id)
					expect(result).toMatchObject({ ok: false, error: "connection refused" })
					expect(yield* service.get(ORG, "shop-prod", { agent: false })).toMatchObject({
						status: "error",
						lastError: "connection refused",
					})
					yield* service.remove(ORG, mine.id)
					expect(yield* service.list(ORG, { agent: false })).toEqual([])
					expect(Arr.map(yield* service.list(OTHER_ORG, { agent: false }), (s) => s.name)).toEqual([
						"shop-prod",
					])
				}).pipe(Effect.provide(makeLayer(world)))
			}
		}),
	)

	it.effect("drops a failed test of the old connection that finishes after an update", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const service = yield* ExternalDataSourceService
			const created = yield* service.create(ORG, USER, shopProd)
			world.testFails = true
			const hold = yield* makeHold
			world.holdTest = hold
			const staleTest = yield* Effect.forkChild(service.test(ORG, created.id))
			yield* Deferred.await(hold.entered)

			world.testFails = false
			yield* TestClock.setTime(1_000)
			yield* service.update(ORG, USER, created.id, {
				connection: { ...shopProd.connection, password: "sk_new_working_password" },
			})
			yield* Deferred.succeed(hold.release, undefined)
			expect(yield* Fiber.join(staleTest)).toMatchObject({ ok: false })

			expect(yield* service.get(ORG, "shop-prod", { agent: false })).toMatchObject({
				status: "ok",
				lastError: null,
			})
		}).pipe(Effect.provide(makeLayer(world)))
	})

	it.effect("drops a catalog read from the old connection that finishes after an update", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const service = yield* ExternalDataSourceService
			const created = yield* service.create(ORG, USER, shopProd)
			world.sqlCatalog = { ...world.sqlCatalog, entries: [table("old.leftover", [])] }
			const hold = yield* makeHold
			world.holdCatalog = hold
			const staleRefresh = yield* Effect.forkChild(service.refreshCatalog(ORG, created.id))
			yield* Deferred.await(hold.entered)

			world.sqlCatalog = { ...world.sqlCatalog, entries: [table("new.events", [])] }
			yield* TestClock.setTime(1_000)
			yield* service.update(ORG, USER, created.id, {
				connection: { ...shopProd.connection, url: "https://ch-new.example.com:8443" },
			})
			yield* Deferred.succeed(hold.release, undefined)
			yield* Fiber.join(staleRefresh)

			const view = yield* service.catalog(ORG, "shop-prod", { agent: false })
			expect(Arr.map(view.entries, (entry) => entry.name)).toEqual(["new.events"])
		}).pipe(Effect.provide(makeLayer(world)))
	})

	it.effect("counts only the entries an agent can see when it gets a source", () =>
		Effect.gen(function* () {
			{
				const world = makeWorld()
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					const created = yield* service.create(ORG, USER, shopProd)
					yield* service.updateCatalogEntry(ORG, created.id, "shop.orders", { exposed: false })
					expect((yield* service.get(ORG, "shop-prod", { agent: true })).catalogEntryCount).toBe(1)
					expect((yield* service.get(ORG, "shop-prod", { agent: false })).catalogEntryCount).toBe(2)
				}).pipe(Effect.provide(makeLayer(world)))
			}
			{
				// never sends a stored password to a new host
				const world = makeWorld()
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					const created = yield* service.create(ORG, USER, shopProd)
					const { password: _password, ...withoutPassword } = shopProd.connection
					const before = world.seenSecrets.length
					const moved = yield* service
						.update(ORG, USER, created.id, {
							connection: { ...withoutPassword, url: "https://attacker.example.net:8443" },
						})
						.pipe(Effect.flip)
					expect(moved).toMatchObject({
						_tag: "@maple/data-sources/Validation",
						field: "connection",
					})
					expect(world.seenSecrets.length).toBe(before)
					// Same host, new user: the stored password stays on that server, so it is kept.
					yield* service.update(ORG, USER, created.id, {
						connection: { ...withoutPassword, user: "reader2" },
					})
					expect(world.seenSecrets.at(-1)).toBe(SECRET)
				}).pipe(Effect.provide(makeLayer(world)))
			}
			{
				// never hands a driver PII samples when planning for an agent without PII access
				const world = makeWorld()
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					yield* service.create(ORG, USER, shopProd)
					yield* service.query(
						ORG,
						"shop-prod",
						{ _tag: "sql", sql: "SELECT 1" },
						window,
						{ agent: true },
						ENGINEER,
					)
					expect(JSON.stringify(world.planned.at(-1))).not.toContain("ada@example.com")
					yield* service.query(
						ORG,
						"shop-prod",
						{ _tag: "sql", sql: "SELECT 1" },
						window,
						{ agent: false },
						ENGINEER,
					)
					expect(JSON.stringify(world.planned.at(-1))).toContain("ada@example.com")
				}).pipe(Effect.provide(makeLayer(world)))
			}
			{
				// runs a query for engineers and admins, and refuses every role below them
				const world = makeWorld()
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					yield* service.create(ORG, USER, shopProd)
					const ask = (roles: ReadonlyArray<string>) =>
						service
							.query(
								ORG,
								"shop-prod",
								{ _tag: "sql", sql: "SELECT 1" },
								window,
								{ agent: true },
								{
									kind: "principal",
									permissions: Policy.grantsOf(roles),
								},
							)
							.pipe(Effect.result)
					const refused = yield* Effect.forEach([["org:analyst"], ["org:member"], []], ask)
					expect(
						Arr.map(refused, (result) =>
							result._tag === "Failure" ? result.failure._tag : "ran",
						),
					).toEqual(Arr.replicate("@maple/data-sources/Forbidden", 3))
					expect(world.runs).toBe(0)
					const allowed = yield* Effect.forEach([["org:engineer"], ["org:admin"], ["root"]], ask)
					expect(Arr.map(allowed, (result) => result._tag)).toEqual(Arr.replicate("Success", 3))
					expect(world.runs).toBe(3)
				}).pipe(Effect.provide(makeLayer(world)))
			}
		}),
	)

	it.effect("admits an unattended pass by who started it, never by its missing roles", () =>
		Effect.gen(function* () {
			{
				const world = makeWorld()
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					yield* service.create(ORG, USER, shopProd)
					const ask = (tenant: Parameters<typeof queryCallerOf>[0]) =>
						service
							.query(
								ORG,
								"shop-prod",
								{ _tag: "sql", sql: "SELECT 1" },
								window,
								{ agent: true },
								queryCallerOf(tenant),
							)
							.pipe(
								Effect.as("ran"),
								Effect.catchTag("@maple/data-sources/Forbidden", () =>
									Effect.succeed("refused"),
								),
							)
					const pass = { permissions: [], turnOrigin: { kind: "autonomous" } } as const
					const verdicts = {
						producer: yield* ask({ ...pass, turnStarter: { kind: "producer" } }),
						engineerStarted: yield* ask({
							...pass,
							turnStarter: { kind: "person", roles: ROLES.engineer },
						}),
						memberStarted: yield* ask({
							...pass,
							turnStarter: { kind: "person", roles: ROLES.member },
						}),
						// Recorded before starters were, or by a caller that named none.
						nobodyRecorded: yield* ask(pass),
						withoutRoles: yield* ask({ permissions: [] }),
						analystInApp: yield* ask({
							permissions: Policy.grantsOf(ROLES.analyst),
							turnOrigin: { kind: "app" },
						}),
						engineerInApp: yield* ask({
							permissions: Policy.grantsOf(ROLES.engineer),
							turnOrigin: { kind: "app" },
						}),
					}
					expect(verdicts).toEqual({
						producer: "ran",
						engineerStarted: "ran",
						memberStarted: "refused",
						nobodyRecorded: "refused",
						withoutRoles: "refused",
						analystInApp: "refused",
						engineerInApp: "ran",
					})
				}).pipe(Effect.provide(makeLayer(world)))
			}
			{
				// admits an unattended run only to a source whose agent access is on
				const world = makeWorld()
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					yield* service.create(ORG, USER, { ...shopProd, agentAccess: false })
					// Asked as a person: an unattended run still reads as an agent.
					const error = yield* service
						.query(
							ORG,
							"shop-prod",
							{ _tag: "sql", sql: "SELECT 1" },
							window,
							{ agent: false },
							{
								kind: "unattended",
							},
						)
						.pipe(Effect.flip)
					expect(error._tag).toBe("@maple/data-sources/NotFound")
					expect(world.runs).toBe(0)
				}).pipe(Effect.provide(makeLayer(world)))
			}
			{
				// names the entries hidden from agents to the driver, and none for people
				const world = makeWorld()
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					const created = yield* service.create(ORG, USER, shopProd)
					yield* service.updateCatalogEntry(ORG, created.id, "shop.orders", { exposed: false })
					const sql = { _tag: "sql", sql: "SELECT 1" } as const
					yield* service.query(ORG, "shop-prod", sql, window, { agent: true }, ENGINEER)
					expect(world.prepared.at(-1)?.request.hiddenEntries).toEqual(["shop.orders"])
					yield* service.query(ORG, "shop-prod", sql, window, { agent: false }, ENGINEER)
					expect(world.prepared.at(-1)?.request.hiddenEntries).toEqual([])
				}).pipe(Effect.provide(makeLayer(world)))
			}
			{
				// says whether a source's kind can redact personal data at all
				const world = makeWorld()
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					yield* service.create(ORG, USER, shopProd)
					yield* service.create(ORG, USER, {
						name: "clerk-prod",
						description: "Production user accounts",
						environment: "production",
						connection: { _tag: "clerk", secretKey: SECRET },
					})
					const sources = yield* service.list(ORG, { agent: false })
					expect(Arr.map(sources, (source) => [source.name, source.supportsPiiRedaction])).toEqual([
						["clerk-prod", true],
						["shop-prod", false],
					])
				}).pipe(Effect.provide(makeLayer(world)))
			}
		}),
	)

	it.effect("reports a catalog cut at the cap as truncated even when an admin hid part of it", () =>
		Effect.gen(function* () {
			{
				const world = makeWorld()
				world.sqlCatalog = {
					...world.sqlCatalog,
					entries: Arr.makeBy(MAX_CATALOG_ENTRIES + 5, (i) =>
						table(`shop.t${i}`, [{ name: "id", type: "string" }]),
					),
					truncated: true,
				}
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					const created = yield* service.create(ORG, USER, shopProd)
					yield* service.updateCatalogEntry(ORG, created.id, "shop.t0", { exposed: false })
					const forAgents = yield* service.get(ORG, "shop-prod", { agent: true })
					expect(forAgents).toMatchObject({
						catalogEntryCount: MAX_CATALOG_ENTRIES - 1,
						catalogTruncated: true,
					})
				}).pipe(Effect.provide(makeLayer(world)))
			}
			{
				// refuses a second source with the same name
				const world = makeWorld()
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					yield* service.create(ORG, USER, shopProd)
					const error = yield* service.create(ORG, USER, shopProd).pipe(Effect.flip)
					expect(error._tag).toBe("@maple/data-sources/Validation")
				}).pipe(Effect.provide(makeLayer(world)))
			}
		}),
	)

	it.effect("maps Postgres 23505 unique-name races on create and update to DataSourceValidationError", () =>
		Effect.gen(function* () {
			{
				const world = makeWorld()
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					const hold = yield* makeHold
					world.holdTest = hold
					const racing = yield* Effect.forkChild(service.create(ORG, USER, shopProd))
					yield* Deferred.await(hold.entered)

					world.holdTest = null
					yield* service.create(ORG, USER, shopProd)
					yield* Deferred.succeed(hold.release, undefined)

					const error = yield* Fiber.join(racing).pipe(Effect.flip)
					expect(error).toMatchObject({
						_tag: "@maple/data-sources/Validation",
						field: "name",
						message: 'A data source named "shop-prod" already exists',
					})
				}).pipe(Effect.provide(makeLayer(world)))
			}
			{
				const world = makeWorld()
				yield* Effect.gen(function* () {
					const service = yield* ExternalDataSourceService
					const first = yield* service.create(ORG, USER, { ...shopProd, name: "shop-a" })
					const second = yield* service.create(ORG, USER, { ...shopProd, name: "shop-b" })
					const hold = yield* makeHold
					world.holdTest = hold
					const racingRename = yield* Effect.forkChild(
						service.update(ORG, USER, second.id, {
							name: "shop-c",
							connection: shopProd.connection,
						}),
					)
					yield* Deferred.await(hold.entered)

					world.holdTest = null
					yield* service.update(ORG, USER, first.id, { name: "shop-c" })
					yield* Deferred.succeed(hold.release, undefined)

					const error = yield* Fiber.join(racingRename).pipe(Effect.flip)
					expect(error).toMatchObject({
						_tag: "@maple/data-sources/Validation",
						field: "name",
						message: 'A data source named "shop-c" already exists',
					})
				}).pipe(Effect.provide(makeLayer(world)))
			}
		}),
	)

	it.effect("clears a source cooldown when reconnecting its connection", () => {
		const world = makeWorld()
		return Effect.gen(function* () {
			const service = yield* ExternalDataSourceService
			const created = yield* service.create(ORG, USER, {
				name: "clerk-prod",
				description: "Production user accounts",
				environment: "production",
				connection: { _tag: "clerk", secretKey: SECRET },
			})
			const query = () =>
				service.query(
					ORG,
					"clerk-prod",
					{ _tag: "resource", resource: "users", measure: { fn: "count" } },
					window,
					{ agent: false },
					ENGINEER,
				)

			world.apiThrottled = true
			expect(yield* query().pipe(Effect.flip)).toMatchObject({
				_tag: "@maple/data-sources/RateLimited",
				retryAfterSeconds: 30,
			})

			// Upstream recovered, but local cooldown still blocks queries.
			world.apiThrottled = false
			expect(yield* query().pipe(Effect.flip)).toMatchObject({
				_tag: "@maple/data-sources/RateLimited",
				limitedBy: "maple",
			})

			// Reconnecting clears the cooldown so queries succeed immediately.
			yield* service.update(ORG, USER, created.id, {
				connection: { _tag: "clerk", secretKey: "sk_test_reconnected_secret_1234" },
			})
			yield* query()
		}).pipe(Effect.provide(makeLayer(world)))
	})
})
