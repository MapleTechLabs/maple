import { assert, describe, it } from "@effect/vitest"
import {
	Cause,
	DateTime,
	Duration,
	Effect,
	Exit,
	Fiber,
	Layer,
	Option,
	Order,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import { TestClock } from "effect/testing"
import { WarehouseUpstreamError } from "@maple/domain/http"
import {
	useFreshTestDb,
	executeSql,
	insertTestSource,
	queryFirstRow,
} from "@maple/backend-testing/test-pglite"
import { makeRecordingTracer, spansNamed } from "@maple/backend-testing/recording-tracer"
import { makeWarehouseServiceStub } from "@maple/backend-core/warehouse/warehouse-test-support"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { type CostProviderAdapter, CostProviderError, type CostPullRow } from "./CostProvider"
import { CostSyncService } from "./CostSyncService"
import { AwsCostProvider } from "./providers/aws/AwsCostProvider"
import { AnthropicCostProvider } from "./providers/anthropic/AnthropicCostProvider"
import { CloudflareCostProvider } from "./providers/cloudflare/CloudflareCostProvider"
import { OpenAiCostProvider } from "./providers/openai/OpenAiCostProvider"
import { MorphCostProvider } from "./providers/morph/MorphCostProvider"
import { insertInstallation } from "./providers/github/fake-github"
import { GithubCostProvider } from "./providers/github/GithubCostProvider"
import { OpenRouterCostProvider } from "./providers/openrouter/OpenRouterCostProvider"
import {
	PlanetScaleCostProvider,
	type PlanetScaleCostProviderApi,
	PlanetScaleCostReadError,
} from "./providers/planetscale/PlanetScaleCostProvider"
import {
	VercelCostProvider,
	type VercelCostProviderApi,
	VercelCostReadError,
} from "./providers/vercel/VercelCostProvider"
import { GcpCostProvider } from "./providers/gcp/GcpCostProvider"
import { BACKFILL_REQUEST_BUDGET, daysOfWindow, MONTHLY_REQUEST_BUDGET } from "./sync-plan"

const freshDb = useFreshTestDb()

const NOW = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-11-11T12:00:00Z"))
const HOUR_MS = 60 * 60_000
const CONNECTION_A = "0190f2b3-0000-7000-8000-0000000000a1"
const CONNECTION_B = "0190f2b3-0000-7000-8000-0000000000b1"
const CONNECTION_C = "0190f2b3-0000-7000-8000-0000000000c1"
const OPENROUTER_KEY_A = "0190f2b3-0000-7000-8000-0000000000d1"
const CLOUDFLARE_TOKEN_A = "0190f2b3-0000-7000-8000-0000000000e1"
const INSTALLATION_A = "0190f2b3-0000-4000-8000-0000000000e1"
const INSTALLATION_B = "0190f2b3-0000-4000-8000-0000000000e2"
const INSTALLATION_C = "0190f2b3-0000-4000-8000-0000000000e3"
const INSTALLATION_D = "0190f2b3-0000-4000-8000-0000000000e4"
const PLANETSCALE_CONNECTION_A = "0190f2b3-0000-7000-8000-0000000000f1"
const VERCEL_CONNECTION_A = "0190f2b3-0000-7000-8000-0000000000e1"
/** What every fake pull reports as billable. */
const REQUESTS_PER_PULL = 2

/** A `cost_daily` row as the sync hands it to `ingest`. */
const WrittenRow = Schema.Struct({
	OrgId: Schema.String,
	SourceId: Schema.String,
	Provider: Schema.String,
	AccountId: Schema.String,
	Date: Schema.String,
	CloudService: Schema.String,
	ChargeCategory: Schema.String,
	Currency: Schema.String,
	BilledCost: Schema.Number,
	EffectiveCost: Schema.Number,
	Estimated: Schema.Number,
	IngestedAt: Schema.String,
})
const decodeWrittenRows = Schema.decodeUnknownSync(Schema.Array(WrittenRow))

type Reason = CostProviderError["reason"]

interface FakeProviderOptions {
	/** Every pull fails with this reason, after `failRequests` billable requests. */
	readonly failReason?: Reason
	readonly failRequests?: number
	/** Failed pulls say the customer has to reconnect the provider. */
	readonly failReconnect?: boolean
	/** Pulls of a window starting on one of these days fail as `upstream`; the rest succeed. */
	readonly failWindowsFrom?: ReadonlyArray<string>
	/** Days the provider answers no rows for. */
	readonly emptyDays?: ReadonlyArray<string>
	/** Days the provider answers a row for in every pull, whatever window was asked. */
	readonly strayDays?: ReadonlyArray<string>
	/** Another tick takes the row over while the pull is in flight. */
	readonly stealLease?: boolean
	/**
	 * The source's key is replaced while the pull is in flight: what the key service writes to the
	 * source then (its claim released, its hold and error cleared).
	 */
	readonly replaceKeyDuringPull?: boolean
	/** A second passes during each pull, so every step reads its own clock. */
	readonly pullTakesASecond?: boolean
	/** Every `ingest` call answers 503. */
	readonly failIngest?: boolean
	/** Rows the provider answers for a day; one for every other day. */
	readonly rowsOn?: Readonly<Record<string, number>>
}

const pullRow = (day: string): CostPullRow => ({
	day,
	accountId: "123456789012",
	cloudService: "Amazon Simple Storage Service",
	serviceCategory: "Storage",
	usageType: "TimedStorage-ByteHrs",
	region: "us-east-1",
	resourceId: "",
	resourceType: "",
	serviceName: "",
	chargeCategory: "usage",
	basis: "billed",
	currency: "USD",
	billedCost: 3,
	effectiveCost: 3,
	listCost: 3,
	consumedQuantity: 10,
	consumedUnit: "GB-Mo",
	tags: {},
	estimated: day >= "2026-11-01",
})

interface SourceState {
	readonly watermark: string | null
	readonly backfill: string | null
	readonly synced: string | null
	readonly settled: string | null
	readonly lease: string | null
	readonly next: string | null
	readonly failures: number
	readonly error: string | null
	readonly reason: string | null
	readonly month: string | null
	readonly requests: number
}

const ms = (column: string) => `(extract(epoch from ${column}) * 1000)::bigint::text`

const harness = (options: FakeProviderOptions = {}) => {
	const testDb = freshDb()
	const sql = (statement: string, params: unknown[] = []) =>
		Effect.promise(() => executeSql(testDb, statement, params))
	const pulls: Array<{
		readonly orgId: string
		readonly connectionRef: string
		readonly startDay: string
		readonly endDay: string
	}> = []
	// Connections another writer puts on hold while any pull is in flight, as an overlapping tick would.
	const heldDuringPulls = new Set<string>()
	const holdDuringPulls = (connectionRef: string) =>
		Effect.sync(() => {
			heldDuringPulls.add(connectionRef)
		})
	const adapterOf = (provider: CostProviderAdapter["provider"]): CostProviderAdapter => ({
		provider,
		pull: (source, window) =>
			Effect.gen(function* () {
				pulls.push({ orgId: source.orgId, connectionRef: source.connectionRef, ...window })
				yield* Effect.forEach(
					heldDuringPulls,
					(connectionRef) =>
						sql(
							`UPDATE cost_sources SET next_attempt_at = to_timestamp($1 / 1000.0)
							  WHERE connection_ref = $2`,
							[NOW + 6 * HOUR_MS, connectionRef],
						),
					{ discard: true },
				)
				if (options.pullTakesASecond === true) yield* TestClock.adjust("1 second")
				if (options.stealLease === true) {
					yield* sql("UPDATE cost_sources SET lease_until = to_timestamp($1 / 1000.0)", [
						NOW + 14 * 60_000,
					])
				}
				if (options.replaceKeyDuringPull === true) {
					yield* sql(
						`UPDATE cost_sources SET lease_until = NULL, last_error = NULL, last_error_reason = NULL,
						        next_attempt_at = NULL, consecutive_failures = 0`,
					)
				}
				const failReason =
					options.failReason ??
					(options.failWindowsFrom?.includes(window.startDay) === true ? "upstream" : undefined)
				if (failReason !== undefined) {
					return yield* new CostProviderError({
						message: `The provider answered ${failReason}`,
						provider,
						reason: failReason,
						requests: options.failRequests ?? 1,
						reconnect: options.failReconnect ?? false,
					})
				}
				return {
					rows: Arr.flatMap(
						[
							...Arr.filter(
								daysOfWindow(window),
								(day) => options.emptyDays?.includes(day) !== true,
							),
							...(options.strayDays ?? []),
						],
						(day: string) => Arr.replicate(pullRow(day), options.rowsOn?.[day] ?? 1),
					),
					requests: REQUESTS_PER_PULL,
				}
			}),
	})
	// The sync only pulls; `read` and `check` are what an add asks with, answered the same way here.
	const planetScalePull = adapterOf("planetscale")
	const asReadError = ({ message, reason }: CostProviderError) =>
		new PlanetScaleCostReadError({ message, reason, kind: "other" })
	const planetScaleAdapter: PlanetScaleCostProviderApi = {
		...planetScalePull,
		read: (source, window) => Effect.mapError(planetScalePull.pull(source, window), asReadError),
		check: () => Effect.succeed([]),
	}
	// The sync only pulls; `read` is what an add checks with, answered the same way here.
	const vercelPull = adapterOf("vercel")
	const vercelAdapter: VercelCostProviderApi = {
		...vercelPull,
		read: (source, window) =>
			vercelPull
				.pull(source, window)
				.pipe(
					Effect.mapError(
						({ message, reason }) => new VercelCostReadError({ message, reason, kind: "other" }),
					),
				),
	}
	const writes: Array<ReadonlyArray<typeof WrittenRow.Type>> = []
	const datasources: string[] = []
	const tenants: string[] = []
	const warehouse = Layer.succeed(
		WarehouseQueryService,
		makeWarehouseServiceStub({
			ingest: (tenant, datasource, rows) =>
				Effect.suspend(() => {
					if (options.failIngest === true) {
						return Effect.fail(
							new WarehouseUpstreamError({
								message: "503",
								pipeName: "ingest",
								upstreamStatus: 503,
							}),
						)
					}
					tenants.push(tenant.orgId)
					datasources.push(datasource)
					writes.push(decodeWrittenRows(rows))
					return Effect.void
				}),
		}),
	)
	const layer = Layer.effect(CostSyncService, CostSyncService.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				Layer.succeed(AwsCostProvider, adapterOf("aws")),
				Layer.succeed(OpenRouterCostProvider, adapterOf("openrouter")),
				Layer.succeed(CloudflareCostProvider, adapterOf("cloudflare")),
				Layer.succeed(AnthropicCostProvider, adapterOf("anthropic")),
				Layer.succeed(OpenAiCostProvider, adapterOf("openai")),
				Layer.succeed(GithubCostProvider, adapterOf("github")),
				Layer.succeed(VercelCostProvider, vercelAdapter),
				Layer.succeed(PlanetScaleCostProvider, planetScaleAdapter),
				Layer.succeed(GcpCostProvider, adapterOf("gcp")),
				Layer.succeed(MorphCostProvider, adapterOf("morph")),
				warehouse,
			),
		),
		Layer.provide(testDb.layer),
	)
	/** An AWS connection asking for cost; `granted` null is a role no check has read yet. */
	const connect = (connection: {
		readonly id: string
		readonly orgId?: string
		readonly account?: string
		readonly modules?: ReadonlyArray<string>
		readonly granted?: ReadonlyArray<string> | null
		readonly verified?: boolean
	}) =>
		Effect.promise(async () => {
			const orgId = connection.orgId ?? "org_a"
			const sourceId = await insertTestSource(testDb, { orgId, platform: "aws", name: connection.id })
			const granted = connection.granted === undefined ? ["inventory", "cost"] : connection.granted
			await executeSql(
				testDb,
				`INSERT INTO aws_connections
				   (id, org_id, source_id, account_id, modules, granted_modules, verified_at, created_by, created_at, updated_at)
				 VALUES ($1, $2, $3, $4, $6::jsonb, $5::jsonb, ${connection.verified === false ? "NULL" : "now()"}, 'user_a', now(), now())`,
				[
					connection.id,
					orgId,
					sourceId,
					connection.account ?? "123456789012",
					granted === null ? null : JSON.stringify(granted),
					JSON.stringify(connection.modules ?? ["inventory", "cost"]),
				],
			)
		})
	/** An org's saved OpenRouter management key, for the account it belongs to. */
	const saveOpenRouterKey = (key: { readonly id: string; readonly orgId?: string }) =>
		sql(
			`INSERT INTO openrouter_cost_connections
			   (id, org_id, key_ciphertext, key_iv, key_tag, key_label, account_id, created_at, updated_at, updated_by)
			 VALUES ($1, $2, 'sealed', 'iv', 'tag', 'sk-or-v1-abc...123', 'user_account_a', now(), now(), 'user_a')`,
			[key.id, key.orgId ?? "org_a"],
		)
	/** An org's pasted credential for a provider that keeps it in `cost_connections`. */
	const saveCostConnection = (connection: {
		readonly id: string
		readonly provider: string
		readonly orgId?: string
	}) =>
		sql(
			`INSERT INTO cost_connections
			   (id, org_id, provider, secret_ciphertext, secret_iv, secret_tag, account_id, account_label, created_at, updated_at, updated_by)
			 VALUES ($1, $2, $3, 'sealed', 'iv', 'tag', 'account_a', 'Example Account', now(), now(), 'user_a')`,
			[connection.id, connection.orgId ?? "org_a", connection.provider],
		)
	/** A GitHub App installation of an organization, and (unless `source` is false) its cost source. */
	const installGithub = (installation: {
		readonly id: string
		readonly login: string
		readonly orgId?: string
		readonly source?: boolean
	}) =>
		Effect.gen(function* () {
			const orgId = installation.orgId ?? "org_a"
			yield* insertInstallation(testDb, {
				id: installation.id,
				orgId,
				login: installation.login,
				externalId: installation.id,
			})
			if (installation.source === false) return
			yield* sql(
				`INSERT INTO cost_sources (id, org_id, provider, connection_ref, account_id, created_at, updated_at)
				 VALUES (gen_random_uuid()::text, $1, 'github', $2, $3, now(), now())`,
				[orgId, installation.id, installation.login],
			)
		})
	/** An org's PlanetScale connection, and with `asCostSource` the source the org added for it. */
	const connectPlanetScale = (connection: {
		readonly id: string
		readonly asCostSource: boolean
		readonly organization?: string
	}) =>
		Effect.promise(async () => {
			const organization = connection.organization ?? "acme"
			const sourceId = await insertTestSource(testDb, { orgId: "org_a", platform: "planetscale" })
			await executeSql(
				testDb,
				`INSERT INTO planetscale_connections
				   (id, org_id, source_id, ps_organization, connected_by_user_id, created_at, updated_at)
				 VALUES ($1, 'org_a', $2, $3, 'user_a', now(), now())`,
				[connection.id, sourceId, organization],
			)
			if (!connection.asCostSource) return
			await executeSql(
				testDb,
				`INSERT INTO cost_sources (id, org_id, provider, connection_ref, account_id, created_at, updated_at)
				 VALUES ('0190f2b3-0000-7000-8000-0000000000f4', 'org_a', 'planetscale', $1, $2, now(), now())`,
				[connection.id, organization],
			)
		})
	/** An org's Vercel connection, and with `asCostSource` the source the org added for it. */
	const connectVercel = (connection: { readonly id: string; readonly asCostSource: boolean }) =>
		Effect.promise(async () => {
			const sourceId = await insertTestSource(testDb, { orgId: "org_a", platform: "vercel" })
			await executeSql(
				testDb,
				`INSERT INTO vercel_connections
				   (id, org_id, source_id, team_id, team_slug, team_name, token_ciphertext, token_iv, token_tag,
				    connected_by_user_id, project_scope, created_at, updated_at)
				 VALUES ($1, 'org_a', $2, 'team_1', 'acme', 'Acme', 'sealed', 'iv', 'tag', 'user_a', 'all', now(), now())`,
				[connection.id, sourceId],
			)
			if (!connection.asCostSource) return
			await executeSql(
				testDb,
				`INSERT INTO cost_sources (id, org_id, provider, connection_ref, account_id, created_at, updated_at)
				 VALUES ('0190f2b3-0000-7000-8000-0000000000f1', 'org_a', 'vercel', $1, 'team_1', now(), now())`,
				[connection.id],
			)
		})
	const sourceRefs = Effect.promise(() =>
		testDb.pglite.query<{ org: string; ref: string; account: string }>(
			"SELECT org_id AS org, connection_ref AS ref, account_id AS account FROM cost_sources ORDER BY org_id, connection_ref",
		),
	).pipe(Effect.map((result) => Arr.map(result.rows, (row) => [row.org, row.ref, row.account])))
	const sourceStateOf = (orgId: string, connectionRef: string) =>
		Effect.promise(() =>
			queryFirstRow<SourceState>(
				testDb,
				`SELECT watermark_date AS watermark, backfill_date AS backfill,
				        ${ms("last_synced_at")} AS synced, ${ms("last_settled_at")} AS settled,
				        ${ms("lease_until")} AS lease, ${ms("next_attempt_at")} AS next,
				        consecutive_failures AS failures, last_error AS error, last_error_reason AS reason,
				        requests_month AS month, requests_count AS requests
				   FROM cost_sources WHERE org_id = $1 AND connection_ref = $2`,
				[orgId, connectionRef],
			),
		)
	const sourceState = sourceStateOf("org_a", CONNECTION_A)
	/** The id and switch of `org_a`'s source: what must survive a pause. */
	const sourceIdentity = Effect.promise(() =>
		queryFirstRow<{ id: string; enabled: boolean }>(
			testDb,
			"SELECT id, enabled FROM cost_sources WHERE org_id = $1 AND connection_ref = $2",
			["org_a", CONNECTION_A],
		),
	)
	const writtenRows = () => Arr.flatten(writes)
	const windows = () => Arr.map(pulls, (pull) => [pull.startDay, pull.endDay] as const)
	return {
		layer,
		pulls,
		windows,
		writes,
		writtenRows,
		datasources,
		tenants,
		sql,
		connect,
		saveOpenRouterKey,
		saveCostConnection,
		connectVercel,
		connectPlanetScale,
		installGithub,
		sourceRefs,
		sourceState,
		sourceStateOf,
		sourceIdentity,
		holdDuringPulls,
	}
}

const poll = CostSyncService.use((service) => service.pollAllSources)

/** `org_a`'s connection, granting cost, at NOW. */
const connectA = (h: ReturnType<typeof harness>) =>
	Effect.andThen(TestClock.setTime(NOW), h.connect({ id: CONNECTION_A }))

/** A source that pulled its open months an hour ago and has history left to walk. */
const seedSynced = (h: ReturnType<typeof harness>, at: number) =>
	h.sql(
		`UPDATE cost_sources SET watermark_date = '2026-11-11', backfill_date = '2026-10-01',
		        last_synced_at = to_timestamp($1 / 1000.0), last_settled_at = to_timestamp($1 / 1000.0)`,
		[at],
	)

/** Advance the test clock in small steps until the forked run settles, waiting on real I/O in between. */
const settleWithClock = <A, E>(fiber: Fiber.Fiber<A, E>) =>
	Effect.gen(function* () {
		yield* Effect.repeat(
			Effect.gen(function* () {
				yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)))
				if (fiber.pollUnsafe() !== undefined) return true
				yield* TestClock.adjust(Duration.millis(250))
				return false
			}),
			{ until: (done) => done, times: 2_000 },
		)
		return yield* Fiber.join(fiber)
	})

describe("CostSyncService OpenRouter sources", () => {
	it.effect("makes a source for a saved key and pulls only the days OpenRouter serves", () => {
		const h = harness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* h.saveOpenRouterKey({ id: OPENROUTER_KEY_A })
			const summary = yield* poll
			assert.deepStrictEqual(yield* h.sourceRefs, [["org_a", OPENROUTER_KEY_A, "user_account_a"]])
			assert.deepStrictEqual([summary.due, summary.synced], [1, 1])
			// 28 days back from 2026-11-11 through yesterday, in one pull: no older month is asked for.
			assert.deepStrictEqual(h.windows(), [["2026-10-14", "2026-11-10"]])
			const state = yield* h.sourceStateOf("org_a", OPENROUTER_KEY_A)
			assert.deepStrictEqual(
				[state?.watermark, state?.backfill, state?.error],
				["2026-11-10", "2026-10-14", null],
			)
			assert.isTrue(Arr.every(h.writtenRows(), (row) => row.Provider === "openrouter"))

			// Nothing is due until the head is, a day on: then the trailing days up to yesterday.
			yield* TestClock.adjust("1 hour")
			assert.strictEqual((yield* poll).due, 0)
			yield* TestClock.adjust("23 hours")
			assert.strictEqual((yield* poll).synced, 1)
			assert.deepStrictEqual(h.windows().slice(1), [["2026-11-08", "2026-11-11"]])
		}).pipe(Effect.provide(h.layer))
	})

	it.effect(
		"a pull that fails on the old key after the key was replaced writes no error and no hold",
		() => {
			const h = harness({ replaceKeyDuringPull: true, failReason: "auth" })
			return Effect.gen(function* () {
				yield* TestClock.setTime(NOW)
				yield* h.saveOpenRouterKey({ id: OPENROUTER_KEY_A })
				const summary = yield* poll
				// The old key's pull ran and was refused, but its claim was gone by then.
				assert.lengthOf(h.pulls, 1)
				assert.deepStrictEqual([summary.skipped, summary.failures], [1, 0])
				const state = yield* h.sourceStateOf("org_a", OPENROUTER_KEY_A)
				assert.deepStrictEqual(
					[state?.error, state?.reason, state?.next, state?.failures, state?.lease],
					[null, null, null, 0, null],
				)
				// So the new key is tried at the next tick, not hours later.
				yield* TestClock.adjust("5 minutes")
				assert.strictEqual((yield* poll).due, 1)
			}).pipe(Effect.provide(h.layer))
		},
	)

	it.effect("removes the source with its key, and leaves the org's AWS source alone", () => {
		const h = harness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* h.saveOpenRouterKey({ id: OPENROUTER_KEY_A })
			yield* h.connect({ id: CONNECTION_A })
			yield* poll
			assert.deepStrictEqual(yield* h.sourceRefs, [
				["org_a", CONNECTION_A, "123456789012"],
				["org_a", OPENROUTER_KEY_A, "user_account_a"],
			])

			yield* h.sql("DELETE FROM openrouter_cost_connections")
			yield* TestClock.adjust("1 hour")
			yield* poll
			assert.deepStrictEqual(yield* h.sourceRefs, [["org_a", CONNECTION_A, "123456789012"]])
		}).pipe(Effect.provide(h.layer))
	})
})

describe("CostSyncService sources of a pasted credential", () => {
	it.effect(
		"makes a Cloudflare source for a saved token and pulls up to yesterday, then walks a year back",
		() => {
			const h = harness()
			return Effect.gen(function* () {
				yield* TestClock.setTime(NOW)
				yield* h.saveCostConnection({ id: CLOUDFLARE_TOKEN_A, provider: "cloudflare" })
				const summary = yield* poll
				assert.deepStrictEqual(yield* h.sourceRefs, [["org_a", CLOUDFLARE_TOKEN_A, "account_a"]])
				assert.deepStrictEqual([summary.due, summary.synced], [1, 1])
				// Last month and this one through yesterday: Cloudflare has no rows for today.
				assert.deepStrictEqual(h.windows()[0], ["2026-10-01", "2026-11-10"])
				assert.isTrue(Arr.every(h.writtenRows(), (row) => row.Provider === "cloudflare"))

				// History then walks down a month per step and stops at the eleventh month back.
				yield* Effect.forEach(Arr.range(1, 12), () =>
					Effect.andThen(TestClock.adjust("5 minutes"), poll),
				)
				const state = yield* h.sourceStateOf("org_a", CLOUDFLARE_TOKEN_A)
				assert.deepStrictEqual(
					[state?.watermark, state?.backfill, state?.error],
					["2026-11-10", "2025-12-01", null],
				)
				assert.deepStrictEqual(
					Arr.last(h.windows()),
					Option.some(["2025-12-01", "2025-12-31"] as const),
				)
				assert.isTrue(Arr.every(h.windows(), ([startDay]) => startDay >= "2025-12-01"))
			}).pipe(Effect.provide(h.layer))
		},
	)

	it.effect("removes the source with its token, and leaves the org's other sources alone", () => {
		const h = harness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* h.saveCostConnection({ id: CLOUDFLARE_TOKEN_A, provider: "cloudflare" })
			yield* h.saveOpenRouterKey({ id: OPENROUTER_KEY_A })
			yield* h.connect({ id: CONNECTION_A })
			yield* poll
			assert.deepStrictEqual(yield* h.sourceRefs, [
				["org_a", CONNECTION_A, "123456789012"],
				["org_a", OPENROUTER_KEY_A, "user_account_a"],
				["org_a", CLOUDFLARE_TOKEN_A, "account_a"],
			])

			yield* h.sql("DELETE FROM cost_connections")
			yield* TestClock.adjust("1 hour")
			yield* poll
			assert.deepStrictEqual(yield* h.sourceRefs, [
				["org_a", CONNECTION_A, "123456789012"],
				["org_a", OPENROUTER_KEY_A, "user_account_a"],
			])
		}).pipe(Effect.provide(h.layer))
	})

	it.effect(
		"makes one source per org, and none for a credential of a provider it does not reconcile",
		() => {
			const h = harness()
			return Effect.gen(function* () {
				yield* TestClock.setTime(NOW)
				yield* h.saveCostConnection({ id: CLOUDFLARE_TOKEN_A, provider: "cloudflare" })
				yield* h.saveCostConnection({
					id: "0190f2b3-0000-7000-8000-0000000000e2",
					provider: "cloudflare",
					orgId: "org_b",
				})
				// A row for a provider that keeps its credential elsewhere is not this table's to reconcile.
				yield* h.saveCostConnection({ id: "0190f2b3-0000-7000-8000-0000000000e3", provider: "aws" })
				yield* poll
				assert.deepStrictEqual(yield* h.sourceRefs, [
					["org_a", CLOUDFLARE_TOKEN_A, "account_a"],
					["org_b", "0190f2b3-0000-7000-8000-0000000000e2", "account_a"],
				])
			}).pipe(Effect.provide(h.layer))
		},
	)
})

describe("CostSyncService GitHub sources", () => {
	it.effect("pulls the previous month through today, then walks history back three months", () => {
		const h = harness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* h.installGithub({ id: INSTALLATION_A, login: "example-org" })
			const summary = yield* poll
			assert.deepStrictEqual([summary.due, summary.synced], [1, 1])
			assert.deepStrictEqual(h.windows()[0], ["2026-10-01", "2026-11-11"])
			assert.isTrue(Arr.every(h.writtenRows(), (row) => row.Provider === "github"))

			// History is walked a month at a time over the next ticks, and stops at the floor.
			yield* Effect.forEach(Arr.range(1, 6), () => Effect.andThen(TestClock.adjust("5 minutes"), poll))
			assert.deepStrictEqual(h.windows().slice(1), [
				["2026-09-01", "2026-09-30"],
				["2026-08-01", "2026-08-31"],
			])
			const state = yield* h.sourceStateOf("org_a", INSTALLATION_A)
			assert.deepStrictEqual(
				[state?.watermark, state?.backfill, state?.error],
				["2026-11-11", "2026-08-01", null],
			)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("makes no source for an installation, and removes one that can no longer be read", () => {
		const h = harness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* h.installGithub({ id: INSTALLATION_A, login: "example-org" })
			yield* h.installGithub({ id: INSTALLATION_B, login: "example-paused" })
			yield* h.installGithub({ id: INSTALLATION_C, login: "example-gone" })
			yield* h.installGithub({ id: INSTALLATION_D, login: "example-plain", source: false })
			yield* h.connect({ id: CONNECTION_A })
			yield* poll
			// The installation nobody added stays without a source.
			assert.deepStrictEqual(yield* h.sourceRefs, [
				["org_a", INSTALLATION_A, "example-org"],
				["org_a", INSTALLATION_B, "example-paused"],
				["org_a", INSTALLATION_C, "example-gone"],
				["org_a", CONNECTION_A, "123456789012"],
			])

			yield* h.sql("UPDATE vcs_installations SET status = 'suspended' WHERE id = $1", [INSTALLATION_B])
			yield* h.sql("DELETE FROM vcs_installations WHERE id = $1", [INSTALLATION_C])
			yield* TestClock.adjust("1 hour")
			yield* poll
			assert.deepStrictEqual(yield* h.sourceRefs, [
				["org_a", INSTALLATION_A, "example-org"],
				["org_a", CONNECTION_A, "123456789012"],
			])

			// An installation that turned into a user account's has no billing report to read.
			yield* h.sql("UPDATE vcs_installations SET account_type = 'user' WHERE id = $1", [INSTALLATION_A])
			yield* TestClock.adjust("1 hour")
			yield* poll
			assert.deepStrictEqual(yield* h.sourceRefs, [["org_a", CONNECTION_A, "123456789012"]])
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("removes a source whose ref is another org's installation, without pulling through it", () => {
		const h = harness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* h.installGithub({
				id: INSTALLATION_A,
				login: "example-org",
				orgId: "org_b",
				source: false,
			})
			// The join is by org: to org_a the installation does not exist.
			yield* h.sql(
				`INSERT INTO cost_sources (id, org_id, provider, connection_ref, account_id, created_at, updated_at)
				 VALUES (gen_random_uuid()::text, 'org_a', 'github', $1, 'example-org', now(), now())`,
				[INSTALLATION_A],
			)
			yield* poll
			assert.deepStrictEqual(yield* h.sourceRefs, [])
			assert.deepStrictEqual(h.pulls, [])
		}).pipe(Effect.provide(h.layer))
	})
})

describe("CostSyncService Vercel sources", () => {
	it.effect("makes no source for a Vercel connection the org did not add as one", () => {
		const h = harness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* h.connectVercel({ id: VERCEL_CONNECTION_A, asCostSource: false })
			const summary = yield* poll
			assert.deepStrictEqual([yield* h.sourceRefs, summary.due, h.pulls.length], [[], 0, 0])
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("pulls an added source from the previous month through today, then a month of history", () => {
		const h = harness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* h.connectVercel({ id: VERCEL_CONNECTION_A, asCostSource: true })
			const summary = yield* poll
			assert.deepStrictEqual([summary.due, summary.synced], [1, 1])
			// Today is served, and each window is one request far under Vercel's year.
			assert.deepStrictEqual(h.windows(), [
				["2026-10-01", "2026-11-11"],
				["2026-09-01", "2026-09-30"],
				["2026-08-01", "2026-08-31"],
			])
			const state = yield* h.sourceStateOf("org_a", VERCEL_CONNECTION_A)
			assert.deepStrictEqual(
				[state?.watermark, state?.backfill, state?.error],
				["2026-11-11", "2026-08-01", null],
			)
			assert.isTrue(Arr.every(h.writtenRows(), (row) => row.Provider === "vercel"))
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("walks history down to eleven months before this one, and no further", () => {
		const h = harness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* h.connectVercel({ id: VERCEL_CONNECTION_A, asCostSource: true })
			yield* h.sql(
				`UPDATE cost_sources SET watermark_date = '2026-11-11', backfill_date = '2026-01-01',
				        last_synced_at = now(), last_settled_at = now()`,
			)
			yield* poll
			assert.deepStrictEqual(h.windows(), [["2025-12-01", "2025-12-31"]])
			// The floor is reached: a year back from today would start a day past what one request serves.
			yield* TestClock.adjust("5 minutes")
			assert.strictEqual((yield* poll).due, 0)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect(
		"pulls a source whose token was replaced at the next tick, though it synced minutes ago",
		() => {
			const h = harness()
			return Effect.gen(function* () {
				yield* TestClock.setTime(NOW)
				yield* h.connectVercel({ id: VERCEL_CONNECTION_A, asCostSource: true })
				// History walked to the floor and the head pulled just now: nothing is due for a day.
				yield* h.sql(
					`UPDATE cost_sources SET watermark_date = '2026-11-11', backfill_date = '2025-12-01',
				        last_synced_at = now(), last_settled_at = now()`,
				)
				assert.strictEqual((yield* poll).due, 0)
				// What a new token for the team writes to the source (`releaseVercelCostSources`).
				yield* h.sql(
					`UPDATE cost_sources SET last_synced_at = NULL, next_attempt_at = NULL, lease_until = NULL,
				        last_error = NULL, last_error_reason = NULL, consecutive_failures = 0`,
				)
				yield* TestClock.adjust("5 minutes")
				const summary = yield* poll
				assert.deepStrictEqual([summary.due, summary.synced], [1, 1])
				// The trailing days again, read with the new token; history is not walked twice.
				assert.deepStrictEqual(h.windows(), [["2026-11-08", "2026-11-11"]])
			}).pipe(Effect.provide(h.layer))
		},
	)

	it.effect(
		"removes the source of a connection that is gone, and leaves the org's AWS source alone",
		() => {
			const h = harness()
			return Effect.gen(function* () {
				yield* TestClock.setTime(NOW)
				yield* h.connectVercel({ id: VERCEL_CONNECTION_A, asCostSource: true })
				yield* h.connect({ id: CONNECTION_A })
				yield* poll
				assert.deepStrictEqual(yield* h.sourceRefs, [
					["org_a", CONNECTION_A, "123456789012"],
					["org_a", VERCEL_CONNECTION_A, "team_1"],
				])

				yield* h.sql("DELETE FROM vercel_connections")
				yield* TestClock.adjust("1 hour")
				yield* poll
				assert.deepStrictEqual(yield* h.sourceRefs, [["org_a", CONNECTION_A, "123456789012"]])
			}).pipe(Effect.provide(h.layer))
		},
	)
})

describe("CostSyncService PlanetScale sources", () => {
	it.effect("makes no source for a PlanetScale connection the org did not add as one", () => {
		const h = harness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* h.connectPlanetScale({ id: PLANETSCALE_CONNECTION_A, asCostSource: false })
			const summary = yield* poll
			assert.deepStrictEqual([yield* h.sourceRefs, summary.due, h.pulls.length], [[], 0, 0])
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("pulls an added source through today, then walks twelve months back", () => {
		const h = harness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* h.connectPlanetScale({ id: PLANETSCALE_CONNECTION_A, asCostSource: true })
			const summary = yield* poll
			assert.deepStrictEqual(yield* h.sourceRefs, [["org_a", PLANETSCALE_CONNECTION_A, "acme"]])
			assert.deepStrictEqual([summary.due, summary.synced], [1, 1])
			// Last month's invoice and the open month through today, whose days are a share of it.
			assert.deepStrictEqual(h.windows()[0], ["2026-10-01", "2026-11-11"])
			assert.isTrue(Arr.every(h.writtenRows(), (row) => row.Provider === "planetscale"))

			// History then walks down one invoice per step and stops twelve months back.
			yield* Effect.forEach(Arr.range(1, 12), () => Effect.andThen(TestClock.adjust("5 minutes"), poll))
			const state = yield* h.sourceStateOf("org_a", PLANETSCALE_CONNECTION_A)
			assert.deepStrictEqual(
				[state?.watermark, state?.backfill, state?.error],
				["2026-11-11", "2025-11-01", null],
			)
			assert.deepStrictEqual(Arr.last(h.windows()), Option.some(["2025-11-01", "2025-11-30"] as const))
			assert.isTrue(Arr.every(h.windows(), ([startDay]) => startDay >= "2025-11-01"))
		}).pipe(Effect.provide(h.layer))
	})

	it.effect(
		"pulls a source whose organization was authorized again at the next tick, though it synced minutes ago",
		() => {
			const h = harness()
			return Effect.gen(function* () {
				yield* TestClock.setTime(NOW)
				yield* h.connectPlanetScale({ id: PLANETSCALE_CONNECTION_A, asCostSource: true })
				// History walked to the floor and the head pulled just now, then held for a grant
				// without the invoice scope: nothing is due for hours.
				yield* h.sql(
					`UPDATE cost_sources SET watermark_date = '2026-11-11', backfill_date = '2025-11-01',
				        last_synced_at = now(), last_settled_at = now(), last_error = 'Reconnect PlanetScale',
				        last_error_reason = 'not_ready', next_attempt_at = now() + interval '6 hours'`,
				)
				assert.strictEqual((yield* poll).due, 0)
				// What a reconnect of the same organization writes to the source (`releasePlanetScaleCostSources`).
				yield* h.sql(
					`UPDATE cost_sources SET last_synced_at = NULL, next_attempt_at = NULL, lease_until = NULL,
				        last_error = NULL, last_error_reason = NULL, consecutive_failures = 0`,
				)
				yield* TestClock.adjust("5 minutes")
				const summary = yield* poll
				assert.deepStrictEqual([summary.due, summary.synced], [1, 1])
				// The open month again, read with the new grant; history is not walked twice.
				assert.deepStrictEqual(h.windows(), [["2026-11-01", "2026-11-11"]])
			}).pipe(Effect.provide(h.layer))
		},
	)

	it.effect(
		"removes the source of a connection that is gone, and leaves the org's other sources alone",
		() => {
			const h = harness()
			return Effect.gen(function* () {
				yield* TestClock.setTime(NOW)
				yield* h.connectPlanetScale({ id: PLANETSCALE_CONNECTION_A, asCostSource: true })
				yield* h.saveCostConnection({ id: CLOUDFLARE_TOKEN_A, provider: "cloudflare" })
				yield* h.connect({ id: CONNECTION_A })
				yield* poll
				assert.deepStrictEqual(yield* h.sourceRefs, [
					["org_a", CONNECTION_A, "123456789012"],
					["org_a", CLOUDFLARE_TOKEN_A, "account_a"],
					["org_a", PLANETSCALE_CONNECTION_A, "acme"],
				])

				yield* h.sql("DELETE FROM planetscale_connections")
				yield* TestClock.adjust("1 hour")
				yield* poll
				assert.deepStrictEqual(yield* h.sourceRefs, [
					["org_a", CONNECTION_A, "123456789012"],
					["org_a", CLOUDFLARE_TOKEN_A, "account_a"],
				])
			}).pipe(Effect.provide(h.layer))
		},
	)

	it.effect("removes the source of a connection that reads another organization by now", () => {
		const h = harness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* h.connectPlanetScale({ id: PLANETSCALE_CONNECTION_A, asCostSource: true })
			// The connection keeps its id when it is bound to another organization.
			yield* h.sql("UPDATE planetscale_connections SET ps_organization = 'second-org'")
			const summary = yield* poll
			// The other organization's invoices are not this source's history: it is gone, unpulled.
			assert.deepStrictEqual([yield* h.sourceRefs, summary.due, h.pulls.length], [[], 0, 0])
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("makes no source for a pasted credential filed under PlanetScale", () => {
		const h = harness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			// PlanetScale reads through its integration: a row in the pasted-credential table is not its.
			yield* h.saveCostConnection({
				id: "0190f2b3-0000-7000-8000-0000000000f3",
				provider: "planetscale",
			})
			yield* poll
			assert.deepStrictEqual(yield* h.sourceRefs, [])
		}).pipe(Effect.provide(h.layer))
	})
})

describe("CostSyncService sources", () => {
	it.effect("makes a source only for a verified connection that asks for cost and is granted it", () => {
		const h = harness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* h.connect({ id: CONNECTION_A, account: "111111111111" })
			yield* h.connect({
				id: "0190f2b3-0000-7000-8000-0000000000a2",
				account: "222222222222",
				granted: ["inventory", "security"],
			})
			yield* h.connect({
				id: "0190f2b3-0000-7000-8000-0000000000a3",
				account: "333333333333",
				granted: null,
			})
			yield* h.connect({
				id: "0190f2b3-0000-7000-8000-0000000000a4",
				account: "444444444444",
				verified: false,
			})
			// The role still grants cost, but the org no longer asks for it.
			yield* h.connect({
				id: "0190f2b3-0000-7000-8000-0000000000a5",
				account: "555555555555",
				modules: ["inventory"],
			})
			const summary = yield* poll
			assert.deepStrictEqual(yield* h.sourceRefs, [["org_a", CONNECTION_A, "111111111111"]])
			assert.deepStrictEqual([summary.due, summary.synced], [1, 1])
			// A second tick finds the source it made, and makes no other.
			yield* poll
			assert.lengthOf(yield* h.sourceRefs, 1)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("pauses a source whose grant is lost for a tick, and resumes the same source after", () => {
		const h = harness()
		const setGrant = (granted: string) =>
			h.sql("UPDATE aws_connections SET granted_modules = $2::jsonb WHERE id = $1", [
				CONNECTION_A,
				granted,
			])
		return Effect.gen(function* () {
			yield* connectA(h)
			yield* poll
			const identity = yield* h.sourceIdentity
			const state = yield* h.sourceState
			assert.strictEqual(identity?.enabled, true)

			yield* setGrant('["inventory"]')
			yield* TestClock.adjust("1 hour")
			const pullsBefore = h.pulls.length
			const paused = yield* poll
			assert.deepStrictEqual([paused.due, h.pulls.length], [0, pullsBefore])
			assert.deepStrictEqual(yield* h.sourceIdentity, { id: identity?.id, enabled: false })
			assert.deepStrictEqual(yield* h.sourceState, state)

			// The grant is back: the same source walks on from its frontier, not from the start.
			yield* setGrant('["inventory", "cost"]')
			yield* TestClock.adjust("1 hour")
			const resumed = yield* poll
			assert.strictEqual(resumed.synced, 1)
			assert.deepStrictEqual(h.windows().slice(pullsBefore), [
				["2026-07-01", "2026-07-31"],
				["2026-06-01", "2026-06-30"],
				["2026-05-01", "2026-05-31"],
			])
			assert.deepStrictEqual(yield* h.sourceIdentity, { id: identity?.id, enabled: true })
			assert.strictEqual(new Set(Arr.map(h.writtenRows(), (row) => row.SourceId)).size, 1)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("pauses a source when the org stops asking for cost, though the role still grants it", () => {
		const h = harness()
		return Effect.gen(function* () {
			yield* connectA(h)
			yield* poll
			const identity = yield* h.sourceIdentity
			yield* h.sql(`UPDATE aws_connections SET modules = '["inventory"]'::jsonb WHERE id = $1`, [
				CONNECTION_A,
			])
			yield* TestClock.adjust("1 hour")
			const pullsBefore = h.pulls.length
			const summary = yield* poll
			assert.deepStrictEqual([summary.due, h.pulls.length], [0, pullsBefore])
			assert.deepStrictEqual(yield* h.sourceIdentity, { id: identity?.id, enabled: false })
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("removes a source only when its connection is gone", () => {
		const h = harness()
		return Effect.gen(function* () {
			yield* connectA(h)
			yield* h.connect({ id: CONNECTION_B, account: "222222222222" })
			yield* poll
			assert.lengthOf(yield* h.sourceRefs, 2)
			// One loses its grant and stays; the other loses its connection and goes.
			yield* h.sql(`UPDATE aws_connections SET granted_modules = NULL WHERE id = $1`, [CONNECTION_A])
			yield* h.sql("DELETE FROM aws_connections WHERE id = $1", [CONNECTION_B])
			yield* TestClock.adjust("1 hour")
			const pullsBefore = h.pulls.length
			const summary = yield* poll
			assert.deepStrictEqual(yield* h.sourceRefs, [["org_a", CONNECTION_A, "123456789012"]])
			assert.strictEqual((yield* h.sourceIdentity)?.enabled, false)
			assert.deepStrictEqual([summary.due, h.pulls.length], [0, pullsBefore])
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("never pulls one org's connection for another org's source", () => {
		const h = harness()
		return Effect.gen(function* () {
			yield* connectA(h)
			// A source of org_b that names org_a's connection: a ref never crosses orgs.
			yield* h.sql(
				`INSERT INTO cost_sources (id, org_id, provider, connection_ref, account_id, created_at, updated_at)
				 VALUES ('0190f2b3-0000-7000-8000-00000000000b', 'org_b', 'aws', $1, '123456789012', now(), now())`,
				[CONNECTION_A],
			)
			yield* poll
			assert.deepStrictEqual(Arr.dedupe(Arr.map(h.pulls, (pull) => pull.orgId)), ["org_a"])
			assert.deepStrictEqual(Arr.dedupe(h.tenants), ["org_a"])
			assert.isTrue(Arr.every(h.writtenRows(), (row) => row.OrgId === "org_a"))
			assert.deepStrictEqual(yield* h.sourceRefs, [["org_a", CONNECTION_A, "123456789012"]])
		}).pipe(Effect.provide(h.layer))
	})
})

describe("CostSyncService", () => {
	it.effect("first pulls the open months, then two months of history, and sets the frontiers", () => {
		const h = harness()
		return Effect.gen(function* () {
			yield* connectA(h)
			const summary = yield* poll
			assert.deepStrictEqual(h.windows(), [
				["2026-10-01", "2026-11-11"],
				["2026-09-01", "2026-09-30"],
				["2026-08-01", "2026-08-31"],
			])
			assert.deepStrictEqual(
				Arr.dedupe(Arr.map(h.pulls, (pull) => `${pull.orgId}|${pull.connectionRef}`)),
				[`org_a|${CONNECTION_A}`],
			)
			assert.deepStrictEqual(summary, {
				due: 1,
				synced: 1,
				skipped: 0,
				failures: 0,
				rowsWritten: 42 + 30 + 31,
				requests: 3 * REQUESTS_PER_PULL,
			})
			assert.deepStrictEqual(Arr.dedupe(h.datasources), ["cost_daily"])
			assert.deepStrictEqual(
				Arr.map(h.writtenRows(), (row) => row.Date),
				Arr.map(
					[
						...daysOfWindow({ startDay: "2026-10-01", endDay: "2026-11-11" }),
						...daysOfWindow({ startDay: "2026-09-01", endDay: "2026-09-30" }),
						...daysOfWindow({ startDay: "2026-08-01", endDay: "2026-08-31" }),
					],
					(day) => `${day} 00:00:00`,
				),
			)
			const today = Arr.findFirst(h.writtenRows(), (row) => row.Date === "2026-11-11 00:00:00")
			assert.deepStrictEqual(
				Option.map(today, (row) => ({ ...row, SourceId: "" })),
				Option.some({
					OrgId: "org_a",
					SourceId: "",
					Provider: "aws",
					AccountId: "123456789012",
					Date: "2026-11-11 00:00:00",
					CloudService: "Amazon Simple Storage Service",
					ChargeCategory: "usage",
					Currency: "USD",
					BilledCost: 3,
					EffectiveCost: 3,
					Estimated: 1,
					IngestedAt: "2026-11-11 12:00:00.000",
				}),
			)
			assert.deepStrictEqual(yield* h.sourceState, {
				watermark: "2026-11-11",
				backfill: "2026-08-01",
				synced: String(NOW),
				settled: String(NOW),
				lease: null,
				next: null,
				failures: 0,
				error: null,
				reason: null,
				month: "2026-11",
				requests: 3 * REQUESTS_PER_PULL,
			})
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("walks the backfill on a tick within a day, then re-pulls the head a day on", () => {
		const h = harness()
		return Effect.gen(function* () {
			yield* connectA(h)
			yield* poll
			yield* TestClock.adjust("1 hour")
			const before = h.pulls.length
			yield* poll
			assert.deepStrictEqual(h.windows().slice(before), [
				["2026-07-01", "2026-07-31"],
				["2026-06-01", "2026-06-30"],
				["2026-05-01", "2026-05-31"],
			])
			const walked = yield* h.sourceState
			assert.deepStrictEqual(
				[walked?.watermark, walked?.backfill, walked?.synced],
				["2026-11-11", "2026-05-01", String(NOW)],
			)
			// A day after the first pull: the last four days, then history again.
			yield* TestClock.adjust("23 hours")
			const beforeHead = h.pulls.length
			yield* poll
			assert.deepStrictEqual(h.windows().slice(beforeHead), [
				["2026-11-09", "2026-11-12"],
				["2026-04-01", "2026-04-30"],
				["2026-03-01", "2026-03-31"],
			])
			const head = yield* h.sourceState
			assert.deepStrictEqual(
				[head?.watermark, head?.backfill, head?.synced, head?.settled],
				["2026-11-12", "2026-03-01", String(NOW + 24 * HOUR_MS), String(NOW)],
			)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("leaves a source with nothing due alone", () => {
		const h = harness()
		return Effect.gen(function* () {
			yield* connectA(h)
			yield* poll
			yield* h.sql("UPDATE cost_sources SET backfill_date = '2025-10-01'")
			yield* TestClock.adjust("1 hour")
			const before = h.pulls.length
			const summary = yield* poll
			assert.deepStrictEqual([summary.due, h.pulls.length], [0, before])
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("writes each step under one pull version of its own", () =>
		Effect.gen(function* () {
			{
				const h = harness({ pullTakesASecond: true })
				yield* Effect.gen(function* () {
					yield* connectA(h)
					yield* poll
					const versionsOf = (month: string) =>
						Arr.dedupe(
							Arr.map(
								Arr.filter(h.writtenRows(), (row) => Str.startsWith(month)(row.Date)),
								(row) => row.IngestedAt,
							),
						)
					// The settle step spans two months and is still one version.
					assert.deepStrictEqual(versionsOf("2026-10"), ["2026-11-11 12:00:00.000"])
					assert.deepStrictEqual(versionsOf("2026-11"), ["2026-11-11 12:00:00.000"])
					assert.deepStrictEqual(versionsOf("2026-09"), ["2026-11-11 12:00:01.000"])
					assert.deepStrictEqual(versionsOf("2026-08"), ["2026-11-11 12:00:02.000"])
				}).pipe(Effect.provide(h.layer))
			}
			{
				// writes a zero row for a day the provider returned nothing for
				const h = harness({ emptyDays: ["2026-10-15"] })
				yield* Effect.gen(function* () {
					yield* connectA(h)
					const summary = yield* poll
					assert.strictEqual(summary.rowsWritten, 42 + 30 + 31)
					const written = Arr.filter(h.writtenRows(), (row) => row.Date === "2026-10-15 00:00:00")
					assert.deepStrictEqual(
						Arr.map(written, (row) => [
							row.CloudService,
							row.ChargeCategory,
							row.Currency,
							row.BilledCost,
							row.EffectiveCost,
							row.Estimated,
							row.IngestedAt,
						]),
						[["", "none", "", 0, 0, 0, "2026-11-11 12:00:00.000"]],
					)
					// Every other day has the provider's row and no marker.
					assert.isFalse(
						Arr.some(
							h.writtenRows(),
							(row) => row.Date !== "2026-10-15 00:00:00" && row.CloudService === "",
						),
					)
				}).pipe(Effect.provide(h.layer))
			}
			{
				// writes no row of a day the provider returned outside the window it was asked for
				// Today's row comes back with the history pulls too: written, it would replace today with one row.
				const h = harness({ strayDays: ["2026-11-11"], emptyDays: ["2026-11-11"] })
				yield* Effect.gen(function* () {
					yield* connectA(h)
					const summary = yield* poll
					assert.lengthOf(h.pulls, 3)
					assert.strictEqual(summary.rowsWritten, 42 + 30 + 31)
					assert.deepStrictEqual(
						Arr.map(
							Arr.filter(h.writtenRows(), (row) => row.Date === "2026-11-11 00:00:00"),
							(row) => row.IngestedAt,
						),
						["2026-11-11 12:00:00.000"],
					)
				}).pipe(Effect.provide(h.layer))
			}
			{
				// leaves a source another tick holds, and two concurrent ticks sync it once
				const h = harness()
				yield* Effect.gen(function* () {
					yield* connectA(h)
					yield* poll
					yield* seedSynced(h, NOW)
					yield* h.sql("UPDATE cost_sources SET lease_until = to_timestamp($1 / 1000.0)", [
						NOW + 10 * 60_000,
					])
					const before = h.pulls.length
					const held = yield* poll
					assert.deepStrictEqual([held.due, h.pulls.length], [0, before])

					yield* h.sql("UPDATE cost_sources SET lease_until = NULL")
					const ticks = yield* Effect.all([poll, poll], { concurrency: "unbounded" })
					assert.strictEqual(
						Arr.reduce(ticks, 0, (sum, tick) => sum + tick.synced),
						1,
					)
					assert.strictEqual(h.pulls.length, before + 3)
				}).pipe(Effect.provide(h.layer))
			}
		}),
	)
})

describe("CostSyncService failures", () => {
	it.effect(
		"records a provider failure, counts its requests, holds the source and keeps the frontiers",
		() => {
			const h = harness({ failReason: "not_ready", failRequests: 1 })
			return Effect.gen(function* () {
				yield* connectA(h)
				yield* poll
				const lastSynced = NOW - 25 * HOUR_MS
				yield* seedSynced(h, lastSynced)
				yield* h.sql("UPDATE cost_sources SET watermark_date = '2026-11-10', next_attempt_at = NULL")
				const summary = yield* poll
				assert.deepStrictEqual(
					[summary.failures, summary.synced, summary.rowsWritten, summary.requests],
					[1, 0, 0, 1],
				)
				assert.lengthOf(h.writes, 0)
				assert.deepStrictEqual(yield* h.sourceState, {
					watermark: "2026-11-10",
					backfill: "2026-10-01",
					synced: String(lastSynced),
					settled: String(lastSynced),
					lease: null,
					next: String(NOW + 6 * HOUR_MS),
					failures: 2,
					error: "The provider answered not_ready",
					reason: "not_ready",
					month: "2026-11",
					requests: 2,
				})
				// Still held five hours on, due again after six.
				yield* TestClock.adjust("5 hours")
				assert.strictEqual((yield* poll).due, 0)
				yield* TestClock.adjust("1 hour")
				assert.strictEqual((yield* poll).due, 1)
			}).pipe(Effect.provide(h.layer))
		},
	)

	it.effect("holds a throttled source an hour, and any other failure for the claim's backoff", () => {
		const throttled = harness({ failReason: "rate_limited" })
		const tooLarge = harness({ failReason: "too_large" })
		const failing = harness({ failReason: "upstream" })
		return Effect.gen(function* () {
			yield* connectA(throttled).pipe(Effect.andThen(poll), Effect.provide(throttled.layer))
			const held = yield* throttled.sourceState
			assert.deepStrictEqual([held?.reason, held?.next], ["rate_limited", String(NOW + HOUR_MS)])

			// A pull too large to read is billed on every try: it waits a day, not the 15 minute backoff.
			yield* connectA(tooLarge).pipe(Effect.andThen(poll), Effect.provide(tooLarge.layer))
			const large = yield* tooLarge.sourceState
			assert.deepStrictEqual([large?.reason, large?.next], ["too_large", String(NOW + 24 * HOUR_MS)])

			yield* connectA(failing).pipe(Effect.andThen(poll), Effect.provide(failing.layer))
			assert.strictEqual((yield* failing.sourceState)?.next, String(NOW + 15 * 60_000))
			// The backoff doubles with the second failure in a row.
			yield* TestClock.adjust("15 minutes")
			yield* poll.pipe(Effect.provide(failing.layer))
			const second = yield* failing.sourceState
			assert.deepStrictEqual(
				[second?.failures, second?.next],
				[2, String(NOW + 15 * 60_000 + 30 * 60_000)],
			)
		})
	})

	it.effect("marks the failed sync's span when the customer has to reconnect, and only then", () =>
		Effect.forEach(
			[true, false],
			(failReconnect) => {
				const h = harness({ failReason: "auth", failReconnect })
				const { spans, tracer } = makeRecordingTracer()
				return Effect.gen(function* () {
					yield* connectA(h)
					yield* poll
					const failures = Arr.map(spansNamed(spans, "CostSyncService.syncFailed"), ({ status }) =>
						status._tag === "Ended" && Exit.isFailure(status.exit)
							? Cause.squash(status.exit.cause)
							: undefined,
					)
					assert.strictEqual(failures.length, 1)
					assert.include(failures[0], {
						_tag: "@maple/backend/cost/CostSyncFailedError",
						reason: "auth",
						reconnect: failReconnect,
					})
				}).pipe(Effect.provide(h.layer), Effect.withTracer(tracer))
			},
			{ discard: true },
		),
	)

	it.effect("keeps the steps before a failed one and records the failure", () => {
		const h = harness({ failWindowsFrom: ["2026-09-01"] })
		return Effect.gen(function* () {
			yield* connectA(h)
			const summary = yield* poll
			assert.deepStrictEqual(
				[summary.failures, summary.rowsWritten, summary.requests],
				[1, 42, REQUESTS_PER_PULL + 1],
			)
			assert.deepStrictEqual(h.windows(), [
				["2026-10-01", "2026-11-11"],
				["2026-09-01", "2026-09-30"],
			])
			const state = yield* h.sourceState
			assert.deepStrictEqual(
				[state?.watermark, state?.backfill, state?.synced, state?.reason, state?.requests],
				["2026-11-11", "2026-10-01", String(NOW), "upstream", REQUESTS_PER_PULL + 1],
			)
			assert.isFalse(Arr.some(h.writtenRows(), (row) => row.Date < "2026-10-01"))
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("a write the warehouse refuses moves no frontier and still counts the pull", () => {
		const h = harness({ failIngest: true })
		return Effect.gen(function* () {
			yield* connectA(h)
			const summary = yield* settleWithClock(yield* Effect.forkChild(poll))
			assert.deepStrictEqual([summary.failures, summary.rowsWritten], [1, 0])
			assert.lengthOf(h.pulls, 1)
			const state = yield* h.sourceState
			assert.deepStrictEqual(
				[
					state?.watermark,
					state?.backfill,
					state?.synced,
					state?.reason,
					state?.requests,
					state?.lease,
				],
				[null, null, null, "write", REQUESTS_PER_PULL, null],
			)
			assert.strictEqual(state?.error, "Maple could not store the cost rows: 503")
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("writes nothing of a step with more rows in one day than a request stores", () =>
		Effect.gen(function* () {
			{
				// A day split over two requests would be published by halves if the second one failed.
				const h = harness({ rowsOn: { "2026-11-10": 10_001 } })
				yield* Effect.gen(function* () {
					yield* connectA(h)
					const summary = yield* poll
					assert.deepStrictEqual(
						[summary.failures, summary.synced, summary.rowsWritten, summary.requests],
						[1, 0, 0, REQUESTS_PER_PULL],
					)
					// Not the days before the large one either: the step is whole or it is not written.
					assert.lengthOf(h.writes, 0)
					assert.deepStrictEqual(h.windows(), [["2026-10-01", "2026-11-11"]])
					const state = yield* h.sourceState
					assert.deepStrictEqual(
						[
							state?.watermark,
							state?.backfill,
							state?.synced,
							state?.reason,
							state?.next,
							state?.lease,
						],
						[null, null, null, "too_large", String(NOW + 24 * HOUR_MS), null],
					)
					assert.include(state?.error, "2026-11-10")
				}).pipe(Effect.provide(h.layer))
			}
			{
				// writes days that only together exceed a request as several batches of whole days
				const h = harness({ rowsOn: { "2026-11-10": 6_000, "2026-11-11": 6_000 } })
				yield* Effect.gen(function* () {
					yield* connectA(h)
					const summary = yield* poll
					assert.deepStrictEqual([summary.synced, summary.failures], [1, 0])
					// The first step: 40 days of one row and two of 6,000. The last day does not fit the first request.
					const [first = [], second = []] = h.writes
					assert.deepStrictEqual([first.length, second.length], [40 + 6_000, 6_000])
					assert.deepStrictEqual(Arr.dedupe(Arr.map(second, (row) => row.Date)), [
						"2026-11-11 00:00:00",
					])
					assert.isFalse(Arr.some(first, (row) => row.Date === "2026-11-11 00:00:00"))
					// One pull, so one version, over both requests.
					assert.lengthOf(Arr.dedupe(Arr.map([...first, ...second], (row) => row.IngestedAt)), 1)
					assert.strictEqual(summary.rowsWritten, 40 + 12_000 + 30 + 31)
					assert.strictEqual((yield* h.sourceState)?.watermark, "2026-11-11")
				}).pipe(Effect.provide(h.layer))
			}
			{
				// does not claim a source that was put on hold after the tick loaded it as due
				const h = harness()
				yield* Effect.gen(function* () {
					yield* connectA(h)
					yield* h.connect({ id: CONNECTION_B, account: "222222222222" })
					yield* h.connect({ id: CONNECTION_C, account: "333333333333" })
					yield* poll
					// All three due for their head; the third sorts last, so it waits for one of two slots.
					yield* seedSynced(h, NOW - 25 * HOUR_MS)
					yield* h.sql(
						"UPDATE cost_sources SET last_synced_at = to_timestamp($1 / 1000.0) WHERE connection_ref = $2",
						[NOW - 24 * HOUR_MS, CONNECTION_C],
					)
					const before = yield* h.sourceStateOf("org_a", CONNECTION_C)
					assert.isDefined(before)
					const pullsBefore = h.pulls.length
					// While the first two are pulled, an overlapping tick fails the third and holds it.
					yield* h.holdDuringPulls(CONNECTION_C)
					const summary = yield* poll
					assert.deepStrictEqual([summary.due, summary.synced, summary.skipped], [3, 2, 1])
					assert.deepStrictEqual(
						Arr.sort(
							Arr.dedupe(Arr.map(h.pulls.slice(pullsBefore), (pull) => pull.connectionRef)),
							Order.String,
						),
						[CONNECTION_A, CONNECTION_B],
					)
					// Not leased, not counted, and still on the other tick's hold.
					assert.deepStrictEqual(yield* h.sourceStateOf("org_a", CONNECTION_C), {
						...before,
						next: String(NOW + 6 * HOUR_MS),
					})
				}).pipe(Effect.provide(h.layer))
			}
			{
				// writes nothing once another tick took the row over
				const h = harness({ stealLease: true })
				yield* Effect.gen(function* () {
					yield* connectA(h)
					const summary = yield* poll
					assert.deepStrictEqual([summary.skipped, summary.synced, summary.rowsWritten], [1, 0, 0])
					assert.lengthOf(h.pulls, 1)
					assert.lengthOf(h.writes, 0)
					// The successor's lease and the row's state are as the pull left them.
					assert.deepStrictEqual(yield* h.sourceState, {
						watermark: null,
						backfill: null,
						synced: null,
						settled: null,
						lease: String(NOW + 14 * 60_000),
						next: String(NOW + 15 * 60_000),
						failures: 1,
						error: null,
						reason: null,
						month: null,
						requests: 0,
					})
				}).pipe(Effect.provide(h.layer))
			}
			{
				// a claim that moved a frontier before failing starts the backoff over
				const h = harness({ failWindowsFrom: ["2026-09-01"] })
				yield* Effect.gen(function* () {
					yield* connectA(h)
					// A source that failed three times in a row: its next claim would wait two hours.
					yield* h.sql(
						`INSERT INTO cost_sources (id, org_id, provider, connection_ref, account_id, consecutive_failures, created_at, updated_at)
				 VALUES ('0190f2b3-0000-7000-8000-00000000000a', 'org_a', 'aws', $1, '123456789012', 3, now(), now())`,
						[CONNECTION_A],
					)
					const summary = yield* poll
					assert.deepStrictEqual([summary.failures, summary.rowsWritten], [1, 42])
					const state = yield* h.sourceState
					assert.deepStrictEqual(
						[state?.watermark, state?.failures, state?.next, state?.reason, state?.error],
						[
							"2026-11-11",
							0,
							String(NOW + 15 * 60_000),
							"upstream",
							"The provider answered upstream",
						],
					)
				}).pipe(Effect.provide(h.layer))
			}
		}),
	)

	it.effect("a claim that failed before moving anything keeps counting", () => {
		const h = harness({ failReason: "upstream" })
		return Effect.gen(function* () {
			yield* connectA(h)
			yield* h.sql(
				`INSERT INTO cost_sources (id, org_id, provider, connection_ref, account_id, consecutive_failures, created_at, updated_at)
				 VALUES ('0190f2b3-0000-7000-8000-00000000000a', 'org_a', 'aws', $1, '123456789012', 3, now(), now())`,
				[CONNECTION_A],
			)
			yield* poll
			const state = yield* h.sourceState
			assert.deepStrictEqual([state?.failures, state?.next], [4, String(NOW + 2 * HOUR_MS)])
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("adds requests within a month and starts over in the next", () => {
		const h = harness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-11-30T12:00:00Z")))
			yield* h.connect({ id: CONNECTION_A })
			yield* poll
			yield* TestClock.adjust("1 hour")
			yield* poll
			const november = yield* h.sourceState
			assert.deepStrictEqual([november?.month, november?.requests], ["2026-11", 6 * REQUESTS_PER_PULL])
			// Past midnight UTC into December: the head is due, and its requests open the new month.
			yield* TestClock.adjust("23 hours")
			yield* poll
			const december = yield* h.sourceState
			assert.deepStrictEqual([december?.month, december?.requests], ["2026-12", 3 * REQUESTS_PER_PULL])
		}).pipe(Effect.provide(h.layer))
	})
})

describe("CostSyncService request budgets", () => {
	const setRequests = (h: ReturnType<typeof harness>, count: number) =>
		h.sql("UPDATE cost_sources SET requests_count = $1", [count])

	it.effect("stops walking history once the backfill budget is reached, mid-claim", () => {
		const h = harness()
		return Effect.gen(function* () {
			yield* connectA(h)
			yield* poll
			// Two more pulls reach the budget; the third step of the claim is not taken.
			yield* setRequests(h, BACKFILL_REQUEST_BUDGET - 2 * REQUESTS_PER_PULL)
			yield* TestClock.adjust("1 hour")
			const before = h.pulls.length
			const summary = yield* poll
			assert.deepStrictEqual(h.windows().slice(before), [
				["2026-07-01", "2026-07-31"],
				["2026-06-01", "2026-06-30"],
			])
			assert.strictEqual(summary.synced, 1)
			const state = yield* h.sourceState
			// Held until the head is next due; not an error, not a failure.
			assert.deepStrictEqual(
				[state?.backfill, state?.requests, state?.next, state?.failures, state?.error, state?.reason],
				["2026-06-01", BACKFILL_REQUEST_BUDGET, String(NOW + 23 * HOUR_MS), 0, null, null],
			)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("past the backfill budget it is claimed once, then only for its daily head", () => {
		const h = harness()
		return Effect.gen(function* () {
			yield* connectA(h)
			yield* poll
			yield* setRequests(h, BACKFILL_REQUEST_BUDGET)
			yield* h.sql("UPDATE cost_sources SET consecutive_failures = 2")
			yield* TestClock.adjust("1 hour")
			const before = h.pulls.length
			const held = yield* poll
			assert.deepStrictEqual([held.due, held.skipped, held.failures, h.pulls.length], [1, 1, 0, before])
			const state = yield* h.sourceState
			assert.deepStrictEqual(
				[state?.next, state?.failures, state?.error, state?.reason, state?.lease],
				[String(NOW + 23 * HOUR_MS), 2, null, null, null],
			)
			// Not selected again while it waits.
			yield* TestClock.adjust("1 hour")
			assert.strictEqual((yield* poll).due, 0)
			// The head still runs when it is due, and history stays where it was.
			yield* TestClock.adjust("21 hours")
			const head = yield* poll
			assert.strictEqual(head.synced, 1)
			assert.deepStrictEqual(h.windows().slice(before), [["2026-11-09", "2026-11-12"]])
			assert.strictEqual((yield* h.sourceState)?.backfill, "2026-08-01")
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("at the monthly budget it pulls nothing until the next month, then starts over", () => {
		const h = harness()
		return Effect.gen(function* () {
			yield* connectA(h)
			yield* poll
			yield* setRequests(h, MONTHLY_REQUEST_BUDGET)
			yield* h.sql("UPDATE cost_sources SET consecutive_failures = 2")
			yield* TestClock.adjust("1 hour")
			const before = h.pulls.length
			const held = yield* poll
			assert.deepStrictEqual([held.due, held.skipped, held.failures, h.pulls.length], [1, 1, 0, before])
			const december = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-01T00:00:00Z"))
			const state = yield* h.sourceState
			assert.deepStrictEqual(
				[state?.next, state?.failures, state?.reason, state?.lease, state?.watermark],
				[String(december), 2, "budget", null, "2026-11-11"],
			)
			assert.include(state?.error, "budget")
			// Not even the head, a day and a week on.
			yield* TestClock.adjust("1 day")
			assert.strictEqual((yield* poll).due, 0)
			yield* TestClock.adjust("7 days")
			assert.deepStrictEqual([(yield* poll).due, h.pulls.length], [0, before])

			// The first hour of December: the count starts over and the source catches up.
			yield* TestClock.setTime(december)
			const resumed = yield* poll
			assert.strictEqual(resumed.synced, 1)
			assert.deepStrictEqual(h.windows()[before], ["2026-11-01", "2026-12-01"])
			const after = yield* h.sourceState
			assert.deepStrictEqual(
				[after?.month, after?.requests, after?.next, after?.failures, after?.error, after?.reason],
				["2026-12", 3 * REQUESTS_PER_PULL, null, 0, null, null],
			)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("reaching the monthly budget mid-claim keeps what was pulled and holds the rest", () => {
		const h = harness()
		return Effect.gen(function* () {
			yield* connectA(h)
			yield* poll
			// The head is due and its pull spends the last of the budget: no history step follows.
			yield* setRequests(h, MONTHLY_REQUEST_BUDGET - REQUESTS_PER_PULL)
			yield* TestClock.adjust("23 hours")
			const before = h.pulls.length
			const summary = yield* poll
			assert.deepStrictEqual(h.windows().slice(before), [["2026-11-09", "2026-11-12"]])
			assert.deepStrictEqual([summary.synced, summary.failures], [1, 0])
			const state = yield* h.sourceState
			assert.deepStrictEqual(
				[state?.watermark, state?.requests, state?.reason, state?.failures],
				["2026-11-12", MONTHLY_REQUEST_BUDGET, "budget", 0],
			)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("a hold that ends with nothing due does not stay on as an error", () => {
		const h = harness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe("2026-11-29T20:00:00Z")))
			yield* h.connect({ id: CONNECTION_A })
			yield* poll
			// History is done, and the next day's head spends the last of the budget.
			yield* h.sql("UPDATE cost_sources SET backfill_date = '2025-10-01'")
			yield* setRequests(h, MONTHLY_REQUEST_BUDGET - REQUESTS_PER_PULL)
			yield* TestClock.adjust("1 day")
			yield* poll
			assert.strictEqual((yield* h.sourceState)?.reason, "budget")
			// December's first hour: the head is four hours old, so there is nothing to pull.
			yield* TestClock.adjust("4 hours")
			const before = h.pulls.length
			const summary = yield* poll
			assert.deepStrictEqual([summary.due, summary.skipped, h.pulls.length], [1, 1, before])
			const state = yield* h.sourceState
			assert.deepStrictEqual([state?.error, state?.reason, state?.next], [null, null, null])
			// Cleared once: it is not claimed again until its head is due.
			yield* TestClock.adjust("1 hour")
			assert.strictEqual((yield* poll).due, 0)
		}).pipe(Effect.provide(h.layer))
	})
})

describe("CostSyncService GCP sources", () => {
	const CONNECTOR = "018f2b3c-4d5e-4f70-8192-a3b4c5d6e7f8"

	/** A GCP connector of `org_a` with a billing export added as a cost source. */
	const addExport = (h: ReturnType<typeof harness>) =>
		Effect.gen(function* () {
			yield* h.sql(
				`INSERT INTO sources (id, org_id, name, platform, kind, created_at, updated_at)
				 VALUES ('src_gcp', 'org_a', 'Google Cloud acme-prod', 'gcp', 'integration', now(), now())`,
			)
			yield* h.sql(
				`INSERT INTO gcp_connectors
				   (id, org_id, scope_type, scope_id, project_id, secret_ciphertext, secret_iv, secret_tag,
				    secret_hash, metrics_enabled, created_by, created_at, updated_at, source_id)
				 VALUES ($1, 'org_a', 'project', 'acme-prod', 'acme-prod', 'c', 'i', 't', $1, true, 'user_1', now(), now(), 'src_gcp')`,
				[CONNECTOR],
			)
			yield* h.sql(
				`INSERT INTO gcp_cost_exports
				   (id, org_id, connector_id, table_ref, billing_account_id, created_by, created_at, updated_at)
				 VALUES ('export_1', 'org_a', $1, 'billing-proj.exports.gcp_billing_export_v1_01ABCD_234567_89ABCD',
				         '01ABCD-234567-89ABCD', 'user_1', now(), now())`,
				[CONNECTOR],
			)
			yield* h.sql(
				`INSERT INTO cost_sources (id, org_id, provider, connection_ref, account_id, created_at, updated_at)
				 VALUES ('0b8f2b3c-4d5e-4f70-8192-a3b4c5d6e7f8', 'org_a', 'gcp', 'export_1', '01ABCD-234567-89ABCD', now(), now())`,
			)
		})

	it.effect("pulls an added export from the previous month through today", () => {
		const h = harness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* addExport(h)
			const summary = yield* poll
			assert.deepStrictEqual([summary.due, summary.synced], [1, 1])
			assert.deepStrictEqual(h.windows()[0], ["2026-10-01", "2026-11-11"])
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("removes the source once its connector, and with it the export, is deleted", () => {
		const h = harness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(NOW)
			yield* addExport(h)
			yield* poll
			assert.deepStrictEqual(yield* h.sourceRefs, [["org_a", "export_1", "01ABCD-234567-89ABCD"]])

			yield* h.sql("DELETE FROM gcp_connectors")
			yield* TestClock.adjust("1 hour")
			yield* poll
			assert.deepStrictEqual(yield* h.sourceRefs, [])
		}).pipe(Effect.provide(h.layer))
	})
})
