import { afterEach, assert, describe, it } from "@effect/vitest"
import {
	Number as Num,
	ConfigProvider,
	DateTime,
	Effect,
	Fiber,
	Layer,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import { TestClock } from "effect/testing"
import { FetchHttpClient } from "effect/http"
import { OrgId, UserId, WarehouseUpstreamError } from "@maple/domain/http"
import { SearchConsoleSiteId, SearchConsoleSiteUrl } from "@maple/primitives"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import {
	cleanupTestDbs,
	createTestDb,
	executeSql,
	queryFirstRow,
	type TestDb,
} from "@maple/backend-testing/test-pglite"
import { makeWarehouseServiceStub } from "@maple/backend-core/warehouse/warehouse-test-support"
import * as VendorFake from "@maple/backend-testing/vendor-fake"
import { GoogleOAuthService } from "@maple/backend-integrations/oauth/GoogleOAuthService"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { addDays, daysBetween, planImport } from "./google-search-console/import-plan"
import { SearchConsoleImportService } from "./SearchConsoleImportService"
import { SearchConsoleService } from "./SearchConsoleService"

const trackedDbs: TestDb[] = []

afterEach(() => cleanupTestDbs(trackedDbs))

// 04:00 in Pacific time, so Google's day is 2026-11-08 too.
const NOW = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-11-08T12:00:00Z"))
const SITE = "sc-domain:acme.dev"
const SCOPE = "openid email https://www.googleapis.com/auth/webmasters.readonly"
const ID_TOKEN = `h.${Buffer.from(JSON.stringify({ sub: "g-1", email: "owner@acme.dev" })).toString("base64url")}.s`

const SearchAnalyticsBody = Schema.Struct({
	startDate: Schema.String,
	endDate: Schema.String,
	dimensions: Schema.Array(Schema.String),
	startRow: Schema.Number,
	rowLimit: Schema.Number,
	dataState: Schema.String,
})
type SearchAnalyticsBody = typeof SearchAnalyticsBody.Type
const decodeBody = Schema.decodeUnknownSync(Schema.fromJsonString(SearchAnalyticsBody))

/** A `search_console_daily` row as the importer hands it to `ingest`. */
const WrittenRow = Schema.Struct({
	OrgId: Schema.String,
	SiteUrl: Schema.String,
	Grain: Schema.String,
	SearchType: Schema.String,
	Date: Schema.String,
	Page: Schema.String,
	Query: Schema.String,
	Country: Schema.String,
	Device: Schema.String,
	Clicks: Schema.Number,
	Impressions: Schema.Number,
	PositionSum: Schema.Number,
	IngestedAt: Schema.String,
})
const decodeWrittenRows = Schema.decodeUnknownSync(Schema.Array(WrittenRow))

const daysOf = (start: string, end: string) =>
	Arr.map(Arr.range(0, daysBetween(start, end) - 1), (offset) => addDays(start, offset))

/** The day `queryRowsTotal` applies to; every other day holds one row per grain. */
const PAGED_DAY = "2026-11-08"

interface FakeGoogleOptions {
	/** Rows the query grain holds on `pagedDay`, served page by page; one when unset. */
	readonly queryRowsTotal?: number
	/** The day holding `queryRowsTotal` query rows, `PAGED_DAY` when unset. */
	readonly pagedDay?: string
	/** A query-grain page (day and start row) that answers 500. */
	readonly failPage?: { readonly day: string; readonly startRow: number }
	/** Days whose Search Analytics requests answer 500, at every grain. */
	readonly failDays?: ReadonlyArray<string>
	/** Status every Search Analytics request answers with. */
	readonly failStatus?: number
	/** Properties whose Search Analytics requests answer 500; the rest succeed. */
	readonly failingSites?: ReadonlyArray<string>
	/** Search Analytics requests never answer until aborted. */
	readonly hang?: boolean
	/** The first Search Analytics request for each of these days never answers; later ones do. */
	readonly hangDaysOnce?: ReadonlyArray<string>
	/** The `ingest` call (1-based) that fails once with a 503, then succeeds when sent again. */
	readonly failIngestCallOnce?: number
}

const siteOfUrl = (url: string) =>
	decodeURIComponent(Str.split("/searchAnalytics/")(Str.split("/sites/")(url)[1] ?? "")[0] ?? "")

const keyFor = (dimension: string, day: string, query: string) =>
	dimension === "date"
		? day
		: dimension === "country"
			? "usa"
			: dimension === "device"
				? "DESKTOP"
				: dimension === "page"
					? "https://acme.dev/pricing"
					: query

/** Google's token and Search Console endpoints; Search Analytics answers one row per day per grain. */
const fakeGoogle = (options: FakeGoogleOptions) => {
	const queries: SearchAnalyticsBody[] = []
	const querySites: string[] = []
	const hangWaiters: Array<() => void> = []
	const hungDays = new Set<string>()
	/** Resolves once the next hanging Search Analytics request is in flight. */
	const nextHang = () => new Promise<void>((resolve) => hangWaiters.push(resolve))
	const respond = async (request: VendorFake.VendorFakeRequest): Promise<Response> => {
		const url = request.url.href
		if (url === "https://oauth2.googleapis.com/token") {
			return VendorFake.json({
				access_token: "g-access",
				refresh_token: "g-refresh",
				expires_in: 3599,
				scope: SCOPE,
				id_token: ID_TOKEN,
			})
		}
		if (url === "https://www.googleapis.com/webmasters/v3/sites") {
			return VendorFake.json({ siteEntry: [{ siteUrl: SITE, permissionLevel: "siteOwner" }] })
		}
		if (Str.endsWith("/searchAnalytics/query")(url)) {
			const body = decodeBody(request.body)
			queries.push(body)
			querySites.push(siteOfUrl(url))
			const hangOnce =
				options.hangDaysOnce?.includes(body.startDate) === true && !hungDays.has(body.startDate)
			if (hangOnce) hungDays.add(body.startDate)
			if (options.hang === true || hangOnce) {
				Arr.forEach(hangWaiters.splice(0), (resolve) => resolve())
				return VendorFake.hang(request)
			}
			if (options.failStatus !== undefined) return VendorFake.json({}, options.failStatus)
			if (options.failingSites?.includes(siteOfUrl(url))) return VendorFake.json({}, 500)
			if (options.failDays?.includes(body.startDate)) return VendorFake.json({}, 500)
			const isQueryGrain = body.dimensions.includes("query")
			if (
				isQueryGrain &&
				options.failPage?.day === body.startDate &&
				options.failPage.startRow === body.startRow
			)
				return VendorFake.json({}, 500)
			const keys = (day: string, query: string) =>
				Arr.map(body.dimensions, (dimension) => keyFor(dimension, day, query))
			const total =
				isQueryGrain && body.startDate === (options.pagedDay ?? PAGED_DAY)
					? options.queryRowsTotal
					: undefined
			if (total === undefined) {
				return VendorFake.json({
					rows: Arr.map(daysOf(body.startDate, body.endDate), (day) => ({
						keys: keys(day, "maple observability"),
						clicks: 3,
						impressions: 40,
						ctr: 0.075,
						position: 2.5,
					})),
				})
			}
			const end = Num.ReducerMin.combine(total, body.startRow + body.rowLimit)
			return VendorFake.json({
				rows:
					body.startRow >= end
						? []
						: Arr.map(Arr.range(body.startRow, end - 1), (index) => ({
								keys: keys(body.endDate, `query ${index}`),
								clicks: 1,
								impressions: 10,
								ctr: 0.1,
								position: 4,
							})),
			})
		}
		return VendorFake.json({}, 404)
	}
	const fake = VendorFake.make({ routes: [{ respond }] })
	return { fake, queries, querySites, nextHang }
}

const config = {
	PORT: "3472",
	TINYBIRD_HOST: "https://api.tinybird.co",
	TINYBIRD_TOKEN: "test-token",
	MAPLE_AUTH_MODE: "self_hosted",
	MAPLE_ROOT_PASSWORD: "test-root-password",
	MAPLE_DEFAULT_ORG_ID: "default",
	MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
	MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
	MAPLE_INGEST_PUBLIC_URL: "https://ingest.example.com",
	GOOGLE_SEARCH_CONSOLE_CLIENT_ID: "g-client-id",
	GOOGLE_SEARCH_CONSOLE_CLIENT_SECRET: "g-client-secret",
}

const orgA = Schema.decodeSync(OrgId)("org_a")
const userA = Schema.decodeSync(UserId)("user_a")

interface SiteState {
	readonly watermark: string | null
	readonly backfill: string | null
	readonly synced: string | null
	readonly lease: string | null
	readonly error: string | null
}

const harness = (options: FakeGoogleOptions = {}) => {
	const testDb = createTestDb(trackedDbs)
	const google = fakeGoogle(options)
	const writes: Array<{
		readonly datasource: string
		readonly rows: ReadonlyArray<typeof WrittenRow.Type>
		readonly durable: boolean
	}> = []
	let ingestCalls = 0
	const warehouse = Layer.succeed(
		WarehouseQueryService,
		makeWarehouseServiceStub({
			ingest: (_tenant, datasource, rows, ingestOptions) =>
				Effect.suspend(() => {
					ingestCalls += 1
					if (ingestCalls === options.failIngestCallOnce) {
						return Effect.fail(
							new WarehouseUpstreamError({
								message: "503",
								pipeName: "ingest",
								upstreamStatus: 503,
							}),
						)
					}
					writes.push({
						datasource,
						rows: decodeWrittenRows(rows),
						durable: ingestOptions?.durable === true,
					})
					return Effect.void
				}),
		}),
	)
	const layer = Layer.mergeAll(
		Layer.effect(SearchConsoleImportService, SearchConsoleImportService.make),
		SearchConsoleService.layer,
	).pipe(
		Layer.provideMerge(GoogleOAuthService.layer),
		Layer.provide(Layer.mergeAll(warehouse, FetchHttpClient.layer)),
		Layer.provide(testDb.layer),
		Layer.provide(EnvTestLive),
		Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(config))),
		Layer.provideMerge(google.fake.layer),
	)
	const sql = (statement: string, params: unknown[] = []) =>
		Effect.promise(() => executeSql(testDb, statement, params))
	const siteState = Effect.promise(() =>
		queryFirstRow<SiteState>(
			testDb,
			`SELECT watermark_date AS watermark, backfill_date AS backfill,
			        (extract(epoch from last_synced_at) * 1000)::bigint::text AS synced,
			        (extract(epoch from lease_until) * 1000)::bigint::text AS lease, last_error AS error
			   FROM search_console_sites WHERE org_id = $1 AND site_url = $2`,
			["org_a", SITE],
		),
	)
	const nextAttemptOf = (siteUrl: string) =>
		Effect.promise(() =>
			queryFirstRow<{ next: string | null }>(
				testDb,
				`SELECT (extract(epoch from next_attempt_at) * 1000)::bigint::text AS next
				   FROM search_console_sites WHERE org_id = $1 AND site_url = $2`,
				["org_a", siteUrl],
			),
		).pipe(Effect.map((row) => row?.next ?? null))
	const backoffOf = Effect.promise(() =>
		queryFirstRow<{ failures: number; next: string | null }>(
			testDb,
			`SELECT consecutive_failures AS failures,
			        (extract(epoch from next_attempt_at) * 1000)::bigint::text AS next
			   FROM search_console_sites WHERE org_id = $1 AND site_url = $2`,
			["org_a", SITE],
		),
	)
	/** One scheduled import of the property, as its cluster entity runs it. */
	const poll = Effect.promise(() =>
		queryFirstRow<{ id: string }>(
			testDb,
			"SELECT id FROM search_console_sites WHERE org_id = $1 AND site_url = $2",
			["org_a", SITE],
		),
	).pipe(
		Effect.flatMap((row) =>
			SearchConsoleImportService.use((service) =>
				service.importSiteById(orgA, Schema.decodeUnknownSync(SearchConsoleSiteId)(row?.id)),
			),
		),
	)
	const writtenRows = () => Arr.flatMap(writes, (write) => write.rows)
	/** Google's rows only, without the completion markers. */
	const dataRows = () => Arr.filter(writtenRows(), (row) => row.SearchType === "web")
	return { layer, google, writes, writtenRows, dataRows, sql, siteState, nextAttemptOf, backoffOf, poll }
}

/** Connect Google at NOW and enable the one property. */
const connectSite = Effect.gen(function* () {
	yield* TestClock.setTime(NOW)
	const google = yield* GoogleOAuthService
	const { state } = yield* google.startConnect(orgA, userA, { callbackUrl: "https://api.example.com/cb" })
	yield* google.completeConnect("code", state, { orgId: orgA, userId: userA })
	yield* (yield* SearchConsoleService).saveSites(orgA, [Schema.decodeSync(SearchConsoleSiteUrl)(SITE)])
})

/** Fork `effect`, wait until a hanging Search Analytics request is in flight, then interrupt it. */
const killWhenHung = <A, E, R>(
	google: { readonly nextHang: () => Promise<void> },
	effect: Effect.Effect<A, E, R>,
) =>
	Effect.gen(function* () {
		const inFlight = google.nextHang()
		const fiber = yield* Effect.forkChild(effect)
		yield* Effect.promise(() => inFlight)
		yield* Fiber.interrupt(fiber)
	})

describe("SearchConsoleImportService", () => {
	it.effect("leaves a property another tick holds, and two concurrent ticks import it once", () =>
		Effect.gen(function* () {
			{
				const h = harness()
				yield* Effect.gen(function* () {
					yield* connectSite
					yield* h.sql("UPDATE search_console_sites SET lease_until = to_timestamp($1 / 1000.0)", [
						NOW + 10 * 60_000,
					])
					yield* h.poll
					assert.strictEqual(h.google.queries.length, 0)

					yield* h.sql("UPDATE search_console_sites SET lease_until = NULL")
					yield* Effect.all([h.poll, h.poll], { concurrency: "unbounded" })
					assert.strictEqual(h.google.queries.length, 14 * 3)
				}).pipe(Effect.provide(h.layer))
			}
			{
				// skips properties whose Google grant is revoked
				const h = harness()
				yield* Effect.gen(function* () {
					yield* connectSite
					yield* h.sql("UPDATE oauth_connections SET revoked_at = now() WHERE org_id = $1", [
						"org_a",
					])
					assert.deepStrictEqual(yield* h.poll, { nextAtMs: null })
					assert.deepStrictEqual([h.google.queries.length, h.writes.length], [0, 0])
				}).pipe(Effect.provide(h.layer))
			}
		}),
	)

	it.effect("holds a property out of the next tick when Google's quota is spent", () => {
		const h = harness({ failStatus: 429 })
		return Effect.gen(function* () {
			yield* connectSite
			yield* h.poll
			const state = yield* h.siteState
			assert.deepStrictEqual(
				[state?.watermark, state?.error, state?.lease],
				[null, "Search Console quota exceeded", null],
			)
			assert.strictEqual(yield* h.nextAttemptOf(SITE), String(NOW + 25 * 60_000))
			const before = h.google.queries.length
			yield* TestClock.adjust("15 minutes")
			assert.deepStrictEqual(yield* h.poll, { nextAtMs: NOW + 25 * 60_000 })
			assert.strictEqual(h.google.queries.length, before)
		}).pipe(Effect.provide(h.layer))
	})
})

const importOrg = (orgId: OrgId) => SearchConsoleImportService.use((service) => service.importOrg(orgId))

it.effect("SearchConsoleImportService.importOrg", () =>
	Effect.gen(function* () {
		{
			// imports only that org's properties
			const h = harness()
			yield* Effect.gen(function* () {
				yield* connectSite
				// org_b's property under its own grant, due as much as org_a's.
				yield* h.sql(
					"CREATE TEMP TABLE grant_b AS SELECT * FROM oauth_connections WHERE org_id = 'org_a'",
				)
				yield* h.sql("UPDATE grant_b SET id = 'grant-b', org_id = 'org_b'")
				yield* h.sql("INSERT INTO oauth_connections SELECT * FROM grant_b")
				yield* h.sql(
					`INSERT INTO search_console_sites (id, org_id, oauth_connection_id, site_url, permission_level, created_at, updated_at)
				 SELECT '0190f2b3-0000-7000-8000-00000000000b', 'org_b', c.id, 'sc-domain:other.dev', 'siteOwner', now(), now()
				   FROM oauth_connections c WHERE c.org_id = 'org_b'`,
				)
				const summary = yield* importOrg(orgA)
				assert.deepStrictEqual([summary.connected, summary.due, summary.imported], [true, 1, 1])
				assert.deepStrictEqual(Arr.dedupe(h.google.querySites), [SITE])
				assert.strictEqual((yield* h.siteState)?.watermark, "2026-11-08")
			}).pipe(Effect.provide(h.layer))
		}
		{
			// a prime cut off part-way leaves the cron's backoff as it was and keeps its days
			const h = harness({ hangDaysOnce: ["2026-10-28"] })
			yield* Effect.gen(function* () {
				yield* connectSite
				yield* h.sql(
					"UPDATE search_console_sites SET next_attempt_at = to_timestamp($1 / 1000.0), consecutive_failures = 2",
					[NOW + 60 * 60_000],
				)
				yield* killWhenHung(h.google, importOrg(orgA))
				assert.deepStrictEqual(yield* h.backoffOf, { failures: 2, next: String(NOW + 60 * 60_000) })
				const state = yield* h.siteState
				assert.deepStrictEqual(
					[state?.watermark, state?.lease],
					["2026-10-27", String(NOW + 15 * 60_000)],
				)
				// Its lease still holds the property, so a tick cannot import it twice.
				yield* h.sql("UPDATE search_console_sites SET next_attempt_at = NULL")
				const before = h.google.queries.length
				yield* h.poll
				assert.strictEqual(h.google.queries.length, before)
			}).pipe(Effect.provide(h.layer))
		}
		{
			// a failed prime records the error but leaves the cron's backoff as it was
			const h = harness({ failStatus: 500 })
			yield* Effect.gen(function* () {
				yield* connectSite
				yield* h.sql(
					"UPDATE search_console_sites SET next_attempt_at = to_timestamp($1 / 1000.0), consecutive_failures = 2",
					[NOW + 60 * 60_000],
				)
				const summary = yield* importOrg(orgA)
				assert.strictEqual(summary.failures, 1)
				assert.deepStrictEqual(yield* h.backoffOf, { failures: 2, next: String(NOW + 60 * 60_000) })
				const state = yield* h.siteState
				assert.deepStrictEqual([state?.error, state?.lease], ["Search Console returned 500", null])
			}).pipe(Effect.provide(h.layer))
		}
		{
			// reports an org without a live grant as not connected
			const h = harness()
			yield* Effect.gen(function* () {
				yield* connectSite
				yield* h.sql("UPDATE oauth_connections SET revoked_at = now() WHERE org_id = $1", ["org_a"])
				const summary = yield* importOrg(orgA)
				assert.deepStrictEqual(
					[summary.connected, summary.due, h.google.queries.length],
					[false, 0, 0],
				)
			}).pipe(Effect.provide(h.layer))
		}
	}),
)

describe("planImport", () => {
	it("restarts a head left far behind at Google's 16-month floor", () => {
		const plan = planImport(
			{ watermarkDate: "2025-01-01", backfillDate: "2024-12-01", lastSyncedAt: NOW - 400 * 86_400_000 },
			NOW,
			6 * 60 * 60_000,
		)
		assert.deepStrictEqual(plan, { mode: "head", startDate: "2025-07-08", endDate: "2025-07-21" })
	})
})
