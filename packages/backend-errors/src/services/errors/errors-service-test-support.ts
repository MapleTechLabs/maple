// Shared fixtures for the ErrorsService suites, split across files so CI can shard them.
// Each importing test file registers its own `afterEach` cleanup for `createdDbs`.
import { assert } from "@effect/vitest"
import { Number as Num, Clock, ConfigProvider, Effect, Layer, Schema, Array as Arr, Option } from "effect"
import {
	ErrorIssuePullRequestId,
	ErrorIssueVerificationId,
	OrgId,
	type PullRequestSummary,
	UserId,
} from "@maple/domain/http"
import {
	ActorId,
	AlertDestinationId,
	ErrorIncidentId,
	ErrorIssueEventId,
	ErrorIssueId,
	IssueEscalationId,
} from "@maple/primitives"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	ErrorIncidents,
	ErrorIssues,
	ErrorIssueEvents,
	ErrorTickStates,
	OrgIngestKeys,
} from "@maple/db/tables"
import {
	EdgeCacheService,
	makeEdgeCacheService,
	makeMemoryBackend,
	type EdgeCacheBackend,
} from "@maple/cache"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { createTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
import { AuditLogService } from "@maple/backend-core/audit/AuditLogService"
import type { WarehouseQueryServiceApi } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { OrgClickHouseRuntimeConfig } from "@maple/backend-core/org/OrgClickHouseRuntimeConfig"
import { ErrorActorsService } from "./ErrorActorsService"
import { ErrorIssueReadModelsService } from "./ErrorIssueReadModelsService"
import { ErrorIssueWorkflowService } from "./ErrorIssueWorkflowService"
import { ErrorPolicyService } from "./ErrorPolicyService"
import { ErrorsService } from "./ErrorsService"
import { IssueFixVerificationService } from "./IssueFixVerificationService"
import { PullRequestLookup } from "./PullRequestLookup"
import { EarlyPromotionsPerDay } from "./error-tick-persistence"
import { NotificationDispatcher } from "@maple/backend-notifications/NotificationDispatcher"
import { InvestigationService } from "@maple/backend-errors/InvestigationService"
import { formatWarehouseDateTime } from "@maple/query-engine"
import { compiledQueryOf } from "@maple/query-engine/execution"
import {
	fakeCompiledQuery,
	makeWarehouseServiceStub,
} from "@maple/backend-core/warehouse/warehouse-test-support"
import { InvestigationStarter } from "@maple/backend-errors/InvestigationStarter"
import { ErrorIssuePullRequestInvalidError } from "@maple/domain/http"
import { InvestigationAlertHooks } from "./investigation-alert-hooks"

/** Fix-verification as far as the errors tick reaches it: nothing is linked, nothing is verifying. */
const fixVerificationStub = Layer.mock(IssueFixVerificationService)({
	linkPullRequest: (_orgId, _actorId, _issueId, url) =>
		Effect.fail(
			new ErrorIssuePullRequestInvalidError({ message: "Not linked in this suite", rawUrl: url }),
		),
	refuteOnPostMergeOccurrence: () => Effect.succeed(false),
})

export const createdDbs: TestDb[] = []

const testConfig = (readProvider?: string, internalOrgId?: OrgId) =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			...(readProvider !== undefined && readProvider !== ""
				? {
						CLICKHOUSE_URL: "https://clickhouse.example.test",
						CLICKHOUSE_PROVIDER: readProvider,
						CLICKHOUSE_PASSWORD: "independent-test-password",
					}
				: undefined),
			...Option.match(Option.fromUndefinedOr(internalOrgId), {
				onNone: () => undefined,
				onSome: (internalOrgId) => ({ MAPLE_INTERNAL_ORG_ID: internalOrgId }),
			}),
			PORT: "3478",
			MCP_PORT: "3479",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			INTERNAL_SERVICE_TOKEN: "test-internal-token",
		}),
	)

/**
 * What the grouping-key reads return (`grouping-keys.ts`): a test that groups sets these
 * and the `afterEach` in that test file clears them.
 */
interface GroupingFixture {
	samples: ReadonlyArray<Record<string, unknown>>
	spans: ReadonlyArray<Record<string, unknown>>
}
export const grouping: GroupingFixture = { samples: [], spans: [] }

interface TickEnvironmentsFixture {
	rows: ReadonlyArray<Record<string, unknown>>
	onQuery?: (() => void) | undefined
}
export const tickEnvironments: TickEnvironmentsFixture = { rows: [], onQuery: undefined }

/**
 * Typed warehouse stub. The scheduled tick is the only consumer that reaches
 * the warehouse in these tests, so the stub feeds synthetic `errorIssuesScan`
 * rows (shaped like `ErrorIssuesOutput`) through the compiled query's own
 * `decodeRows`, and returns empty results for every other compiled query.
 */
const makeWarehouseStub = (
	scanRows: () => ReadonlyArray<Record<string, unknown>> = () => [],
	onScan?: () => void,
	fingerprintRows?: () => ReadonlyArray<Record<string, unknown>>,
	lineageRows?: () => ReadonlyArray<Record<string, unknown>>,
): WarehouseQueryServiceApi =>
	makeWarehouseServiceStub({
		query: () => Effect.die(new Error("unexpected warehouse query")),
		rawSqlQuery: () => Effect.succeed([]),
		// Active-org discovery is a declared cross-org read, so it arrives here
		// rather than on compiledQuery. Same modelling as before: surface the org
		// iff it currently has error rows.
		crossOrgQuery: (tenant, compiled) =>
			Effect.suspend(() => {
				const orgId = tenant.orgId
				return Effect.orDie(
					compiledQueryOf(compiled).decodeRows(scanRows().length > 0 ? [{ orgId }] : []),
				)
			}),
		compiledQuery: fakeCompiledQuery((tenant, compiled, options) =>
			Effect.suspend(() => {
				if (options?.context === "errorIssuesScan") {
					onScan?.()
					return Effect.orDie(compiledQueryOf(compiled).decodeRows(scanRows()))
				}
				// listIssues' deployment-environment filter (shaped like ErrorFingerprintsOutput).
				if (options?.context === "errorIssueEnvFingerprints") {
					return Effect.orDie(compiledQueryOf(compiled).decodeRows(fingerprintRows?.() ?? []))
				}
				if (options?.context === "errorGroupingSamples") {
					return Effect.orDie(compiledQueryOf(compiled).decodeRows(grouping.samples))
				}
				if (options?.context === "errorGroupingSpans") {
					return Effect.orDie(compiledQueryOf(compiled).decodeRows(grouping.spans))
				}
				// The previous-version hash of each scanned fingerprint a bump re-keyed.
				if (options?.context === "errorFingerprintLineage") {
					return Effect.orDie(compiledQueryOf(compiled).decodeRows(lineageRows?.() ?? []))
				}
				if (options?.context === "errorTickEnvironments") {
					tickEnvironments.onQuery?.()
					return Effect.orDie(compiledQueryOf(compiled).decodeRows(tickEnvironments.rows))
				}
				// Active-org discovery reads the same data the scan does, so model that
				// consistency: surface the org iff it currently has error rows.
				if (options?.context === "errorActiveOrgsDiscovery") {
					const orgId = tenant.orgId
					return Effect.orDie(
						compiledQueryOf(compiled).decodeRows(scanRows().length > 0 ? [{ orgId }] : []),
					)
				}
				return Effect.orDie(compiledQueryOf(compiled).decodeRows([]))
			}),
		),
		compiledQueryFirst: () => Effect.die(new Error("unexpected warehouse query")),
		ingest: () => Effect.void,
		asExecutor: () => {
			throw new Error("asExecutor is not supported by this test stub")
		},
	})

export const makeErrorsLayer = (
	scanRows?: () => ReadonlyArray<Record<string, unknown>>,
	onScan?: () => void,
	edgeBackend?: ReturnType<typeof makeMemoryBackend>,
	fingerprintRows?: () => ReadonlyArray<Record<string, unknown>>,
	dispatcher?: (typeof NotificationDispatcher)["Service"],
	lineageRows?: () => ReadonlyArray<Record<string, unknown>>,
	// What the provider reports for a linked PR. Present, it also wires fix verification in.
	pullRequest?: () => PullRequestSummary,
	internalOrgId?: OrgId,
) => {
	const testDb = createTestDb(createdDbs)
	const envLive = EnvTestLive.pipe(Layer.provideMerge(testConfig(undefined, internalOrgId)))
	const databaseLive = testDb.layer
	const errorActorsLive = ErrorActorsService.layer.pipe(Layer.provide(databaseLive))
	const errorIssueWorkflowLive = Layer.effect(
		ErrorIssueWorkflowService,
		ErrorIssueWorkflowService.make,
	).pipe(
		Layer.provide(AuditLogService.layerMemory),
		Layer.provide(databaseLive),
		Layer.provide(errorActorsLive),
	)
	const errorPolicyLive = ErrorPolicyService.layer.pipe(Layer.provide(databaseLive))
	const warehouseLive = Layer.succeed(
		WarehouseQueryService,
		makeWarehouseStub(scanRows, onScan, fingerprintRows, lineageRows),
	)
	const errorIssueReadModelsLive = Layer.effect(
		ErrorIssueReadModelsService,
		ErrorIssueReadModelsService.make,
	).pipe(Layer.provide(databaseLive), Layer.provide(warehouseLive), Layer.provide(errorIssueWorkflowLive))
	// Held only so the service can hand an autonomous investigation turn its `submit_diagnosis`
	// tool; no test here starts one. The real layer is cheap — it depends on nothing beyond Env
	// and the database already wired above.
	const investigationsLive = InvestigationService.layer.pipe(
		Layer.provide(envLive),
		Layer.provide(databaseLive),
	)
	const dispatcherStub = Layer.succeed(
		NotificationDispatcher,
		dispatcher ?? {
			dispatch: () => Effect.succeed({ delivered: 0, failed: 0, destinations: [] }),
		},
	)
	const fixVerificationLive =
		pullRequest === undefined
			? fixVerificationStub
			: Layer.effect(IssueFixVerificationService, IssueFixVerificationService.make).pipe(
					Layer.provide(
						Layer.mergeAll(
							databaseLive,
							envLive,
							errorActorsLive,
							errorIssueWorkflowLive,
							Layer.succeed(PullRequestLookup, {
								fetch: () => Effect.sync(() => Option.some(pullRequest())),
								listRepositories: () => Effect.succeed([]),
							}),
						),
					),
				)
	const errorsLive = Layer.effect(ErrorsService, ErrorsService.make).pipe(
		Layer.provide(InvestigationStarter.layer),
		Layer.provide(OrgClickHouseRuntimeConfig.layer),
		Layer.provide(envLive),
		Layer.provide(databaseLive),
		Layer.provide(warehouseLive),
		Layer.provide(
			Layer.succeed(EdgeCacheService, makeEdgeCacheService(edgeBackend ?? makeMemoryBackend())),
		),
		Layer.provide(dispatcherStub),
		Layer.provide(errorActorsLive),
		Layer.provide(errorIssueWorkflowLive),
		Layer.provide(errorPolicyLive),
		Layer.provide(investigationsLive),
		Layer.provide(InvestigationAlertHooks.noop),
		Layer.provide(fixVerificationLive),
	)
	return Layer.mergeAll(
		errorsLive,
		errorActorsLive,
		errorIssueReadModelsLive,
		errorIssueWorkflowLive,
		errorPolicyLive,
	).pipe(Layer.provideMerge(databaseLive))
}

/** The tick's service graph over one database, with the warehouse (and optionally the edge cache
 *  backend and the notification dispatcher) supplied by the test. */
export const makeTickLayerOver = (
	testDb: TestDb,
	warehouse:
		| WarehouseQueryServiceApi
		| Layer.Layer<WarehouseQueryService, never, OrgClickHouseRuntimeConfig>,
	extras: {
		readonly edgeBackend?: EdgeCacheBackend
		readonly dispatcher?: (typeof NotificationDispatcher)["Service"]
		readonly earlyPromotionsPerDay?: number
		readonly readProvider?: string
	} = {},
) => {
	const envLive = EnvTestLive.pipe(Layer.provideMerge(testConfig(extras.readProvider)))
	const databaseLive = testDb.layer
	const errorActorsLive = ErrorActorsService.layer.pipe(Layer.provide(databaseLive))
	const errorIssueWorkflowLive = Layer.effect(
		ErrorIssueWorkflowService,
		ErrorIssueWorkflowService.make,
	).pipe(
		Layer.provide(AuditLogService.layerMemory),
		Layer.provide(databaseLive),
		Layer.provide(errorActorsLive),
	)
	const errorPolicyLive = ErrorPolicyService.layer.pipe(Layer.provide(databaseLive))
	// Held only so the service can hand an autonomous investigation turn its `submit_diagnosis`
	// tool; no test here starts one. The real layer is cheap — it depends on nothing beyond Env
	// and the database already wired above.
	const investigationsLive = InvestigationService.layer.pipe(
		Layer.provide(Layer.mergeAll(envLive, databaseLive, InvestigationAlertHooks.noop)),
	)
	const dispatcherStub = Layer.succeed(
		NotificationDispatcher,
		extras.dispatcher ?? {
			dispatch: () => Effect.succeed({ delivered: 0, failed: 0, destinations: [] }),
		},
	)
	return Layer.effect(ErrorsService, ErrorsService.make).pipe(
		Layer.provide(InvestigationStarter.layer),
		Layer.provide(fixVerificationStub),
		Layer.provide(
			"compiledQuery" in warehouse ? Layer.succeed(WarehouseQueryService, warehouse) : warehouse,
		),
		Layer.provide(OrgClickHouseRuntimeConfig.layer),
		Layer.provide(envLive),
		Layer.provide(databaseLive),
		Layer.provide(
			Layer.succeed(EdgeCacheService, makeEdgeCacheService(extras.edgeBackend ?? makeMemoryBackend())),
		),
		Layer.provide(dispatcherStub),
		Layer.provide(errorActorsLive),
		Layer.provide(errorIssueWorkflowLive),
		Layer.provide(errorPolicyLive),
		Layer.provide(investigationsLive),
		Layer.provide(InvestigationAlertHooks.noop),
		Layer.provide(
			extras.earlyPromotionsPerDay === undefined
				? Layer.empty
				: Layer.succeed(EarlyPromotionsPerDay, extras.earlyPromotionsPerDay),
		),
		Layer.provideMerge(databaseLive),
	)
}

/**
 * Layer variant for active-org gating tests. Lets a test force discovery to
 * FAIL (to exercise the fail-CLOSED path) and/or capture the cost `profile`
 * each query context was issued with.
 */
export const makeGatingLayer = (opts: {
	readProvider?: string
	failDiscovery?: boolean
	scanRows?: () => ReadonlyArray<Record<string, unknown>>
	scanned?: Set<string>
	profiles?: Map<string, string | undefined>
	/** Answer for the idle-cursor recovery lookup: the first error minute, or none. */
	firstErrorMinute?: () => string | null
	failFirstErrorLookup?: boolean
	firstErrorSql?: Array<string>
}) => {
	const scanRows = opts.scanRows ?? (() => [])
	const warehouseStub: WarehouseQueryServiceApi = makeWarehouseServiceStub({
		query: () => Effect.die(new Error("unexpected warehouse query")),
		rawSqlQuery: () => Effect.succeed([]),
		crossOrgQuery: (tenant, compiled, options) =>
			Effect.suspend(() => {
				if (options.context) opts.profiles?.set(options.context, options.profile)
				if (opts.failDiscovery) return Effect.die(new Error("discovery down"))
				const orgId = tenant.orgId
				return Effect.orDie(
					compiledQueryOf(compiled).decodeRows(scanRows().length > 0 ? [{ orgId }] : []),
				)
			}),
		compiledQuery: fakeCompiledQuery((tenant, compiled, options) => {
			if (options?.context) opts.profiles?.set(options.context, options.profile)
			if (options?.context === "errorActiveOrgsDiscovery") {
				if (opts.failDiscovery) return Effect.die(new Error("discovery down"))
				const orgId = tenant.orgId
				return Effect.orDie(
					compiledQueryOf(compiled).decodeRows(scanRows().length > 0 ? [{ orgId }] : []),
				)
			}
			if (options?.context === "errorIssuesScan") {
				const orgId = tenant.orgId
				return Effect.suspend(() => {
					opts.scanned?.add(orgId)
					return Effect.orDie(compiledQueryOf(compiled).decodeRows(scanRows()))
				})
			}
			if (options?.context === "errorTickFirstErrorMinute") {
				if (opts.failFirstErrorLookup) return Effect.die(new Error("lookup down"))
				const query = compiledQueryOf(compiled)
				opts.firstErrorSql?.push(query.sql)
				const minute = opts.firstErrorMinute?.() ?? null
				return Effect.orDie(query.decodeRows(minute === null ? [] : [{ minute }]))
			}
			return Effect.orDie(compiledQueryOf(compiled).decodeRows([]))
		}),
		compiledQueryFirst: () => Effect.die(new Error("unexpected warehouse query")),
		ingest: () => Effect.void,
		asExecutor: () => {
			throw new Error("asExecutor is not supported by this test stub")
		},
	})
	return makeTickLayerOver(createTestDb(createdDbs), warehouseStub, {
		readProvider: opts.readProvider ?? "",
	})
}

export const asOrgId = Schema.decodeUnknownSync(OrgId)
const asUserId = Schema.decodeUnknownSync(UserId)
export const asActorId = Schema.decodeUnknownSync(ActorId)
export const asIssueId = Schema.decodeUnknownSync(ErrorIssueId)
export const asIncidentId = Schema.decodeUnknownSync(ErrorIncidentId)
export const asEventId = Schema.decodeUnknownSync(ErrorIssueEventId)
export const asDestinationId = Schema.decodeUnknownSync(AlertDestinationId)
export const asPullRequestId = Schema.decodeUnknownSync(ErrorIssuePullRequestId)
export const asVerificationId = Schema.decodeUnknownSync(ErrorIssueVerificationId)
export const asEscalationId = Schema.decodeUnknownSync(IssueEscalationId)
export const asJsonRecord = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))

export const ORG = asOrgId("org_errors_service_test")
export const USER = asUserId("user_errors_service_test")

export const seedIssue = (
	issueId: ErrorIssueId,
	overrides: Partial<PG.InsertRowOf<typeof ErrorIssues>> = {},
) =>
	Effect.gen(function* () {
		const database = yield* Database
		const now = yield* Clock.currentTimeMillis
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(ErrorIssues).values({
					id: issueId,
					orgId: ORG,
					fingerprintHash: `fp-${issueId}`,
					serviceName: "checkout-api",
					exceptionType: "TimeoutError",
					exceptionMessage: "upstream timed out",
					topFrame: "",
					firstSeenAt: now,
					lastSeenAt: now,
					createdAt: now,
					updatedAt: now,
					...overrides,
				}),
			),
		)
	})

/** Make an org "known" via an ingest key only — no issues, no incident state. */
export const seedIngestKeys = (orgIds: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		const database = yield* Database
		const now = yield* Clock.currentTimeMillis
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(OrgIngestKeys).values(
					Arr.map(orgIds, (orgId) => ({
						orgId: asOrgId(orgId),
						publicKey: `pk_${orgId}`,
						publicKeyHash: `pkh_${orgId}`,
						privateKeyCiphertext: "ct",
						privateKeyIv: "iv",
						privateKeyTag: "tag",
						privateKeyHash: `prh_${orgId}`,
						publicRotatedAt: now,
						privateRotatedAt: now,
						createdAt: now,
						updatedAt: now,
						createdBy: "test",
						updatedBy: "test",
					})),
				),
			),
		)
	})

export const seedIngestKey = (orgId: string) => seedIngestKeys([orgId])

export const DAY_MS = Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)

// Multiple of the one-minute cron phase * 60, so a tick at exactly this
// instant runs the retention phase.
export const RETENTION_TICK_MS = 1_750_003_200_000
// One tick later — the retention phase does not run.
export const TICK_MS = Num.sum(RETENTION_TICK_MS, 120_000)

/** Real error fingerprints are decimal UInt64 strings from ClickHouse. */
export const SCAN_FINGERPRINT = "12345678901234567890"

export const scanRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
	fingerprintHash: SCAN_FINGERPRINT,
	serviceName: "checkout-api",
	exceptionType: "TimeoutError",
	exceptionMessage: "upstream timed out",
	errorLabel: "TimeoutError: upstream timed out",
	topFrame: "checkout/handler.ts:42",
	count: 3,
	affectedServicesCount: 1,
	// The compiled query derives its row schema from the SELECT now, so a fixture
	// missing a column fails the same way a warehouse that stopped returning one
	// would. Empty by default: most of these tests are not about build sets, and
	// a version here would put them on the pre-fix-build path.
	serviceVersions: [],
	firstSeen: formatWarehouseDateTime(Num.subtract(TICK_MS, 120_000)),
	lastSeen: formatWarehouseDateTime(Num.subtract(Num.subtract(TICK_MS, 60_000), 1_000)),
	...overrides,
})

export const loadIssueById = (issueId: ErrorIssueId) =>
	Effect.gen(function* () {
		const database = yield* Database
		const rows = yield* database.execute((db) =>
			db.run(
				PG.from(ErrorIssues)
					.select()
					.where(($) => [$.id.eq(issueId)]),
			),
		)
		assert.lengthOf(rows, 1)
		const row = rows[0]
		assert.isDefined(row)
		return row
	})

export const loadIssuesByFingerprint = (fingerprintHash: string) =>
	Effect.gen(function* () {
		const database = yield* Database
		return yield* database.execute((db) =>
			db.run(
				PG.from(ErrorIssues)
					.select()
					.where(($) => [$.fingerprintHash.eq(fingerprintHash)]),
			),
		)
	})

/**
 * Push an issue's resolution into the past so the reopen grace window has
 * elapsed. The tick steps through 5-minute windows, so advancing TestClock far
 * enough to clear the one-hour grace would mean driving a dozen empty ticks;
 * backdating the resolution expresses the same situation directly.
 */
export const backdateResolution = (issueId: ErrorIssueId, resolvedAtMs: number) =>
	Effect.gen(function* () {
		const database = yield* Database
		return yield* database.execute((db) =>
			db.run(
				PG.update(ErrorIssues)
					.set({ resolvedAt: resolvedAtMs })
					.where(($) => [$.id.eq(issueId)]),
			),
		)
	})

/** Seed the build snapshot a resolution would have captured. */
export const setResolvedVersions = (issueId: ErrorIssueId, versions: ReadonlyArray<string>) =>
	Effect.gen(function* () {
		const database = yield* Database
		return yield* database.execute((db) =>
			db.run(
				PG.update(ErrorIssues)
					.set({ resolvedVersionsJson: versions })
					.where(($) => [$.id.eq(issueId)]),
			),
		)
	})

export const loadIncidentsForIssue = (issueId: ErrorIssueId) =>
	Effect.gen(function* () {
		const database = yield* Database
		return yield* database.execute((db) =>
			db.run(
				PG.from(ErrorIncidents)
					.select()
					.where(($) => [$.issueId.eq(issueId)]),
			),
		)
	})

export const loadEventsForIssue = (issueId: ErrorIssueId) =>
	Effect.gen(function* () {
		const database = yield* Database
		return yield* database.execute((db) =>
			db.run(
				PG.from(ErrorIssueEvents)
					.select()
					.where(($) => [$.issueId.eq(issueId)]),
			),
		)
	})

/**
 * Walk the cursor forward to the current cutoff the way the once-a-minute cron
 * does. The evaluator advances by at most `TICK_MAX_WINDOW_MS` of event time per
 * invocation, so a test that jumps the clock has to run the ticks that jump
 * skipped — a single `runTick` after a 31-minute leap only covers the first
 * five minutes of it.
 */
export const runTicksUntilCaughtUp = Effect.fn("test.runTicksUntilCaughtUp")(function* (maxTicks = 32) {
	const errors = yield* ErrorsService
	const database = yield* Database
	const totals = {
		issuesTouched: 0,
		incidentsOpened: 0,
		incidentsResolved: 0,
		ticks: 0,
	}
	let lastCursor: number | undefined
	for (let i = 0; i < maxTicks; i = Num.increment(i)) {
		const nowMs = yield* Clock.currentTimeMillis
		const cutoffMs = Num.subtract(
			Num.multiply(Math.floor(Num.divideUnsafe(nowMs, 60_000)), 60_000),
			60_000,
		)
		const cursor = yield* database.execute((db) => db.run(PG.from(ErrorTickStates).select()))
		const behind = cursor.length === 0 || Arr.some(cursor, (row) => row.processedThrough < cutoffMs)
		// Discovery may intentionally leave a short quiet window pending.
		if (!behind || (cursor.length === 1 && cursor[0]?.processedThrough === lastCursor)) break
		lastCursor = cursor[0]?.processedThrough
		const result = yield* errors.runTick
		totals.issuesTouched = Num.sum(totals.issuesTouched, result.issuesTouched)
		totals.incidentsOpened = Num.sum(totals.incidentsOpened, result.incidentsOpened)
		totals.incidentsResolved = Num.sum(totals.incidentsResolved, result.incidentsResolved)
		totals.ticks = Num.increment(totals.ticks)
	}
	return totals
})
