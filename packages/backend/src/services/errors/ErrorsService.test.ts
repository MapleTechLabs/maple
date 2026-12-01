import { randomUUID } from "node:crypto"
import { afterEach, assert, describe, expect, it } from "@effect/vitest"
import {
	Cause,
	Clock,
	ConfigProvider,
	Effect,
	Exit,
	Latch,
	Layer,
	Ref,
	Schema,
	Array as Arr,
	String as Str,
	DateTime,
	Option,
} from "effect"
import { TestClock } from "effect/testing"
import {
	ErrorIssuePullRequestId,
	ErrorIssueVerificationId,
	ErrorPersistenceError,
	IssueEscalationPolicyRule,
	IssueEscalationPolicyUpsertRequest,
	IssueListCursor,
	IssueSeverityListCursor,
	OrgId,
	type PullRequestSummary,
	UserId,
	WarehouseAuthError,
	WarehouseQueryError,
} from "@maple/domain/http"
import {
	ActorId,
	AlertDestinationId,
	ErrorIncidentId,
	ErrorIssueEventId,
	ErrorIssueId,
	IssueEscalationId,
} from "@maple/primitives"
import { FINGERPRINT_VERSION } from "@maple/domain/tinybird/fingerprint"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertDestinations,
	ErrorFingerprintCandidates,
	ErrorGroupingConfigs,
	ErrorGroupingKeys,
	ErrorIssueFingerprints,
	ErrorIncidents,
	ErrorNotificationDeliveries,
	ErrorIssues,
	ErrorIssueEvents,
	ErrorIssuePullRequests,
	ErrorIssueStates,
	ErrorIssueVerifications,
	ErrorNotificationPolicies,
	ErrorTickStates,
	IssueEscalations,
	OrgClickHouseSettings,
	OrgIngestKeys,
} from "@maple/db/tables"
import type { CompiledQuery } from "@maple/query-engine/ch"
import {
	EdgeCacheService,
	makeEdgeCacheService,
	makeMemoryBackend,
	type EdgeCacheBackend,
} from "@maple/cache"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { Env } from "@maple/backend/platform/Env"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { AuditLogService } from "@maple/backend/services/audit/AuditLogService"
import type {
	SqlQueryOptions,
	WarehouseQueryServiceApi,
} from "@maple/backend/services/warehouse/WarehouseQueryService"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { OrgClickHouseSettingsService } from "@maple/backend/services/org/OrgClickHouseSettingsService"
import { configResolvingWarehouse, makeOrgConfigProbe } from "@maple/backend/testing/org-config-probe"
import { quarantineOrgWarehouse } from "@maple/backend/services/warehouse/warehouse-org-quarantine"
import { ErrorActorsService } from "./ErrorActorsService"
import { ErrorIssueReadModelsService } from "./ErrorIssueReadModelsService"
import { ErrorIssueWorkflowService } from "./ErrorIssueWorkflowService"
import { ErrorPolicyService } from "./ErrorPolicyService"
import { CANDIDATE_RETENTION_MS, ErrorsService, NOTIFICATION_DELIVERY_PRUNE_BATCH } from "./ErrorsService"
import { IssueFixVerificationService } from "./IssueFixVerificationService"
import { PullRequestLookup } from "./PullRequestLookup"
import { describeCause, makePersistenceError } from "./error-persistence"
import { EarlyPromotionsPerDay, isErrorTickClaimLost, persistErrorTickWindow } from "./error-tick-persistence"
import { pinGroupingKeys } from "./grouping-keys"
import { OrgGroupingRule } from "@maple/domain/tinybird/grouping-rules"
import { GROUPING_KEY_VERSION, groupingKey } from "@maple/domain/tinybird/grouping"
import { NotificationDispatcher } from "@maple/backend/services/alerts/NotificationDispatcher"
import { InvestigationService } from "@maple/backend/services/errors/InvestigationService"
import { formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-engine"
import { compiledQueryOf, resolveCompiledQuery } from "@maple/query-engine/execution"
import {
	fakeCompiledQuery,
	makeWarehouseServiceStub,
	type FakeCompiledQueryHandler,
} from "../../testing/warehouse-test-support"
import { InvestigationStarter } from "@maple/backend/services/errors/InvestigationStarter"
import { ErrorIssuePullRequestInvalidError } from "@maple/domain/http"
/** Fix-verification as far as the errors tick reaches it: nothing is linked, nothing is verifying. */
const fixVerificationStub = Layer.mock(IssueFixVerificationService)({
	linkPullRequest: (_orgId, _actorId, _issueId, url) =>
		Effect.fail(
			new ErrorIssuePullRequestInvalidError({ message: "Not linked in this suite", rawUrl: url }),
		),
	refuteOnPostMergeOccurrence: () => Effect.succeed(false),
})

describe("makePersistenceError", () => {
	it("omits the cause key when the source has no cause", () => {
		const err = makePersistenceError(new Error("boom"))
		expect("cause" in err).toBe(false)
		expect(err.message).toBe("boom")
	})

	it("includes cause when the source carries one", () => {
		const inner = new Error("inner")
		const outer = new Error("boom", { cause: inner })
		const err = makePersistenceError(outer)
		expect(typeof err.cause).toBe("string")
		expect(err.cause).toContain("inner")
	})

	it("survives a Schema round-trip when cause is absent", () => {
		const err = makePersistenceError(new Error("boom"))
		const encoded = Schema.encodeSync(ErrorPersistenceError)(err)
		const decoded = Schema.decodeSync(ErrorPersistenceError)(encoded)
		expect("cause" in decoded).toBe(false)
		expect(decoded.message).toBe("boom")
	})
})

describe("describeCause", () => {
	it("returns undefined for null/undefined", () => {
		expect(describeCause(null)).toBeUndefined()
		expect(describeCause(undefined)).toBeUndefined()
	})

	it("returns the message/stack for Error instances", () => {
		const e = new Error("x")
		expect(describeCause(e)).toContain("x")
	})

	it("returns the string itself for string causes", () => {
		expect(describeCause("oops")).toBe("oops")
	})
})

const createdDbs: TestDb[] = []

afterEach(() => cleanupTestDbs(createdDbs))

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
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
 * and the `afterEach` below clears them.
 */
interface GroupingFixture {
	samples: ReadonlyArray<Record<string, unknown>>
	spans: ReadonlyArray<Record<string, unknown>>
}
const grouping: GroupingFixture = { samples: [], spans: [] }
afterEach(() => {
	grouping.samples = []
	grouping.spans = []
})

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

const makeErrorsLayer = (
	scanRows?: () => ReadonlyArray<Record<string, unknown>>,
	onScan?: () => void,
	edgeBackend?: ReturnType<typeof makeMemoryBackend>,
	fingerprintRows?: () => ReadonlyArray<Record<string, unknown>>,
	dispatcher?: (typeof NotificationDispatcher)["Service"],
	lineageRows?: () => ReadonlyArray<Record<string, unknown>>,
	// What the provider reports for a linked PR. Present, it also wires fix verification in.
	pullRequest?: () => PullRequestSummary,
) => {
	const testDb = createTestDb(createdDbs)
	const envLive = Env.layer.pipe(Layer.provide(testConfig()))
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
		Layer.provide(OrgClickHouseSettingsService.layer),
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
const makeTickLayerOver = (
	testDb: TestDb,
	warehouse:
		| WarehouseQueryServiceApi
		| Layer.Layer<WarehouseQueryService, never, OrgClickHouseSettingsService>,
	extras: {
		readonly edgeBackend?: EdgeCacheBackend
		readonly dispatcher?: (typeof NotificationDispatcher)["Service"]
		readonly earlyPromotionsPerDay?: number
	} = {},
) => {
	const envLive = Env.layer.pipe(Layer.provide(testConfig()))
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
		Layer.provide(Layer.mergeAll(envLive, databaseLive)),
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
		Layer.provide(OrgClickHouseSettingsService.layer),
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
const makeGatingLayer = (opts: {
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
	return makeTickLayerOver(createTestDb(createdDbs), warehouseStub)
}

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asUserId = Schema.decodeUnknownSync(UserId)
const asActorId = Schema.decodeUnknownSync(ActorId)
const asIssueId = Schema.decodeUnknownSync(ErrorIssueId)
const asIncidentId = Schema.decodeUnknownSync(ErrorIncidentId)
const asEventId = Schema.decodeUnknownSync(ErrorIssueEventId)
const asDestinationId = Schema.decodeUnknownSync(AlertDestinationId)
const asPullRequestId = Schema.decodeUnknownSync(ErrorIssuePullRequestId)
const asVerificationId = Schema.decodeUnknownSync(ErrorIssueVerificationId)
const asEscalationId = Schema.decodeUnknownSync(IssueEscalationId)
const asJsonRecord = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))

const ORG = asOrgId("org_errors_service_test")
const USER = asUserId("user_errors_service_test")

const seedIssue = (issueId: ErrorIssueId, overrides: Partial<PG.InsertRowOf<typeof ErrorIssues>> = {}) =>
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
const seedIngestKeys = (orgIds: ReadonlyArray<string>) =>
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

const seedIngestKey = (orgId: string) => seedIngestKeys([orgId])

describe("ErrorIssueReadModelsService.countOpenIssuesByService", () => {
	it.effect("groups actionable error issues by service, excluding done/alert/archived", () =>
		Effect.gen(function* () {
			const readModels = yield* ErrorIssueReadModelsService
			const now = yield* Clock.currentTimeMillis
			yield* seedIssue(asIssueId(randomUUID()), {
				serviceName: "checkout-api",
			})
			yield* seedIssue(asIssueId(randomUUID()), {
				serviceName: "checkout-api",
				workflowState: "in_progress",
			})
			yield* seedIssue(asIssueId(randomUUID()), {
				serviceName: "ingest",
				workflowState: "todo",
			})
			// Non-actionable, alert-kind, archived, and empty-service rows are all excluded.
			yield* seedIssue(asIssueId(randomUUID()), {
				serviceName: "checkout-api",
				workflowState: "done",
			})
			yield* seedIssue(asIssueId(randomUUID()), {
				serviceName: "alerting",
				kind: "alert",
			})
			yield* seedIssue(asIssueId(randomUUID()), {
				serviceName: "ingest",
				archivedAt: now,
			})
			yield* seedIssue(asIssueId(randomUUID()), { serviceName: "" })

			const counts = yield* readModels.countOpenIssuesByService(ORG)
			const byService = new Map(Arr.map(counts, (row) => [row.serviceName, row.openCount]))
			assert.strictEqual(byService.get("checkout-api"), 2)
			assert.strictEqual(byService.get("ingest"), 1)
			assert.isFalse(byService.has("alerting"))
			assert.isFalse(byService.has(""))
		}).pipe(Effect.provide(makeErrorsLayer())),
	)
})

describe("Error issue severity, policies, and read models", () => {
	it.effect("sets a manual severity, records the event, and queues an escalation", () =>
		Effect.gen(function* () {
			const actorService = yield* ErrorActorsService
			const workflow = yield* ErrorIssueWorkflowService
			const database = yield* Database
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId)
			const actor = yield* actorService.ensureUserActor(ORG, USER)

			const updated = yield* workflow.setSeverity(ORG, actor.id, issueId, "critical", {
				note: "paging-worthy",
			})
			assert.strictEqual(updated.severity, "critical")
			assert.strictEqual(updated.severitySource, "manual")

			const events = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueEvents)
						.select()
						.where(($) => [$.issueId.eq(issueId)]),
				),
			)
			const severityEvents = Arr.filter(events, (e) => e.type === "severity_change")
			assert.lengthOf(severityEvents, 1)
			assert.deepInclude(asJsonRecord(severityEvents[0]?.payloadJson), {
				to: "critical",
				source: "manual",
				note: "paging-worthy",
			})

			const escalations = yield* database.execute((db) =>
				db.run(
					PG.from(IssueEscalations)
						.select()
						.where(($) => [$.issueId.eq(issueId)]),
				),
			)
			assert.lengthOf(escalations, 1)
			assert.strictEqual(escalations[0]?.source, "manual")
			assert.strictEqual(escalations[0]?.reason, "severity_set")
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("an AI write never clobbers a manual severity", () =>
		Effect.gen(function* () {
			const actorService = yield* ErrorActorsService
			const workflow = yield* ErrorIssueWorkflowService
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId)
			const actor = yield* actorService.ensureUserActor(ORG, USER)

			yield* workflow.setSeverity(ORG, actor.id, issueId, "low")
			const afterAi = yield* workflow.setSeverity(ORG, actor.id, issueId, "critical", {
				source: "ai",
			})
			assert.strictEqual(afterAi.severity, "low")
			assert.strictEqual(afterAi.severitySource, "manual")
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("clearing severity nulls both fields and skips escalation", () =>
		Effect.gen(function* () {
			const actorService = yield* ErrorActorsService
			const workflow = yield* ErrorIssueWorkflowService
			const database = yield* Database
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId)
			const actor = yield* actorService.ensureUserActor(ORG, USER)

			yield* workflow.setSeverity(ORG, actor.id, issueId, "medium")
			const cleared = yield* workflow.setSeverity(ORG, actor.id, issueId, null)
			assert.isNull(cleared.severity)
			assert.isNull(cleared.severitySource)

			const escalations = yield* database.execute((db) =>
				db.run(
					PG.from(IssueEscalations)
						.select()
						.where(($) => [$.issueId.eq(issueId)]),
				),
			)
			// Only the initial "medium" set escalates; clearing routes nothing.
			assert.lengthOf(escalations, 1)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("upsertEscalationPolicy rejects destination IDs the org does not own", () =>
		Effect.gen(function* () {
			const policies = yield* ErrorPolicyService
			const database = yield* Database
			const now = yield* Clock.currentTimeMillis
			const ownedId = asDestinationId(randomUUID())
			const foreignId = asDestinationId(randomUUID())
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(AlertDestinations).values({
						id: ownedId,
						orgId: ORG,
						name: "Primary webhook",
						type: "webhook",
						enabled: true,
						configJson: {},
						secretCiphertext: "x",
						secretIv: "x",
						secretTag: "x",
						createdAt: now,
						updatedAt: now,
						createdBy: USER,
						updatedBy: USER,
					}),
				),
			)

			const rejected = yield* policies
				.upsertEscalationPolicy(
					ORG,
					USER,
					new IssueEscalationPolicyUpsertRequest({
						enabled: true,
						rules: [
							new IssueEscalationPolicyRule({
								severity: "critical",
								destinationIds: [ownedId, foreignId],
							}),
						],
					}),
				)
				.pipe(Effect.flip)
			assert.strictEqual(rejected._tag, "@maple/http/errors/ErrorValidationError")
			if (rejected._tag === "@maple/http/errors/ErrorValidationError") {
				assert.include(rejected.details, foreignId)
				assert.notInclude(rejected.details, ownedId)
			}

			const accepted = yield* policies.upsertEscalationPolicy(
				ORG,
				USER,
				new IssueEscalationPolicyUpsertRequest({
					enabled: true,
					rules: [
						new IssueEscalationPolicyRule({
							severity: "critical",
							destinationIds: [ownedId],
						}),
					],
				}),
			)
			assert.strictEqual(accepted.rules[0]?.destinationIds[0], ownedId)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("listIssues filters by severity and kind", () =>
		Effect.gen(function* () {
			const actorService = yield* ErrorActorsService
			const workflow = yield* ErrorIssueWorkflowService
			const readModels = yield* ErrorIssueReadModelsService
			const database = yield* Database
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId)
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			yield* workflow.setSeverity(ORG, actor.id, issueId, "high")

			const alertIssueId = asIssueId(randomUUID())
			const now = yield* Clock.currentTimeMillis
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorIssues).values({
						id: alertIssueId,
						orgId: ORG,
						kind: "alert",
						fingerprintHash: "alert:rule-1:checkout",
						serviceName: "checkout",
						exceptionType: "High latency",
						exceptionMessage: "p95_latency gte 800",
						topFrame: "",
						firstSeenAt: now,
						lastSeenAt: now,
						createdAt: now,
						updatedAt: now,
					}),
				),
			)

			const high = yield* readModels.listIssues(ORG, { severity: "high" })
			assert.deepStrictEqual(
				Arr.map(high.issues, (i) => i.id),
				[issueId],
			)

			const unset = yield* readModels.listIssues(ORG, { severity: "unset" })
			assert.deepStrictEqual(
				Arr.map(unset.issues, (i) => i.id),
				[alertIssueId],
			)

			const alerts = yield* readModels.listIssues(ORG, { kind: "alert" })
			assert.deepStrictEqual(
				Arr.map(alerts.issues, (i) => i.id),
				[alertIssueId],
			)
			assert.strictEqual(alerts.issues[0]?.kind, "alert")
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("listIssues deploymentEnv filter keeps only warehouse-observed fingerprints", () =>
		Effect.gen(function* () {
			const readModels = yield* ErrorIssueReadModelsService
			const prodIssueId = asIssueId(randomUUID())
			const otherIssueId = asIssueId(randomUUID())
			yield* seedIssue(prodIssueId, { fingerprintHash: "111" })
			yield* seedIssue(otherIssueId, { fingerprintHash: "222" })

			const filtered = yield* readModels.listIssues(ORG, {
				deploymentEnv: "production",
			})
			assert.deepStrictEqual(
				Arr.map(filtered.issues, (i) => i.id),
				[prodIssueId],
			)

			// The unfiltered list still returns both.
			const all = yield* readModels.listIssues(ORG, {})
			assert.strictEqual(all.issues.length, 2)
		}).pipe(
			// The warehouse saw only fingerprint 111 in the selected environment.
			Effect.provide(
				makeErrorsLayer(undefined, undefined, undefined, () => [
					{ fingerprintHash: "111", lastSeen: "2026-11-05 10:00:00" },
				]),
			),
		),
	)

	it.effect("listIssues deploymentEnv filter keeps the 1000 most recently seen fingerprints", () =>
		Effect.gen(function* () {
			const readModels = yield* ErrorIssueReadModelsService
			const recentIssueId = asIssueId(randomUUID())
			yield* seedIssue(recentIssueId, { fingerprintHash: "1" })
			yield* seedIssue(asIssueId(randomUUID()), { fingerprintHash: "1001" })

			const filtered = yield* readModels.listIssues(ORG, { deploymentEnv: "production" })
			assert.deepStrictEqual(
				Arr.map(filtered.issues, (i) => i.id),
				[recentIssueId],
			)
		}).pipe(
			// 1001 fingerprints, most recent first: the last one is past the cap.
			Effect.provide(
				makeErrorsLayer(undefined, undefined, undefined, () =>
					Arr.makeBy(1001, (i) => ({
						fingerprintHash: String(i + 1),
						// Distinct and falling, as the query's lastSeen DESC order returns them.
						lastSeen: `2026-11-05 ${Str.padStart(2, "0")(String(23 - Math.floor(i / 60)))}:${Str.padStart(2, "0")(String(59 - (i % 60)))}:00`,
					})),
				),
			),
		),
	)

	it.effect("listIssues deploymentEnv filter short-circuits when no fingerprints match", () =>
		Effect.gen(function* () {
			const readModels = yield* ErrorIssueReadModelsService
			yield* seedIssue(asIssueId(randomUUID()))

			const filtered = yield* readModels.listIssues(ORG, {
				deploymentEnv: "staging",
			})
			assert.deepStrictEqual(filtered.issues, [])
			assert.strictEqual(filtered.nextCursor, undefined)
		}).pipe(
			// Default stub: the fingerprint lookup returns no rows for this env.
			Effect.provide(makeErrorsLayer()),
		),
	)

	it.effect("listIssues paginates with a keyset cursor", () =>
		Effect.gen(function* () {
			const readModels = yield* ErrorIssueReadModelsService
			const now = yield* Clock.currentTimeMillis
			// 5 issues with strictly decreasing lastSeenAt so page order is stable.
			const ids: Array<ErrorIssueId> = []
			for (let i = 0; i < 5; i++) {
				const id = asIssueId(randomUUID())
				ids.push(id)
				yield* seedIssue(id, { lastSeenAt: now - i * 60_000 })
			}

			const page1 = yield* readModels.listIssues(ORG, { limit: 2 })
			assert.deepStrictEqual(
				Arr.map(page1.issues, (i) => i.id),
				[ids[0], ids[1]],
			)
			assert.isString(page1.nextCursor)

			const cursor1 = Schema.decodeUnknownSync(IssueListCursor)(page1.nextCursor)
			const page2 = yield* readModels.listIssues(ORG, {
				limit: 2,
				cursor: cursor1,
			})
			assert.deepStrictEqual(
				Arr.map(page2.issues, (i) => i.id),
				[ids[2], ids[3]],
			)
			assert.isString(page2.nextCursor)

			const cursor2 = Schema.decodeUnknownSync(IssueListCursor)(page2.nextCursor)
			const page3 = yield* readModels.listIssues(ORG, {
				limit: 2,
				cursor: cursor2,
			})
			assert.deepStrictEqual(
				Arr.map(page3.issues, (i) => i.id),
				[ids[4]],
			)
			assert.isUndefined(page3.nextCursor)

			// The wire cursor is opaque base64url and round-trips through the codec.
			assert.notInclude(page1.nextCursor, "{")
			assert.strictEqual(Schema.encodeSync(IssueListCursor)(cursor1), page1.nextCursor)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("listIssues pages tie-broken by id when lastSeenAt collides", () =>
		Effect.gen(function* () {
			const readModels = yield* ErrorIssueReadModelsService
			const now = yield* Clock.currentTimeMillis
			const sameInstant = now
			const ids = Arr.map(["cccc", "bbbb", "aaaa"], (prefix) =>
				asIssueId(`${prefix}${Str.slice(4)(randomUUID())}`),
			)
			for (const id of ids) {
				yield* seedIssue(id, { lastSeenAt: sameInstant })
			}

			const page1 = yield* readModels.listIssues(ORG, { limit: 2 })
			const page2 = yield* readModels.listIssues(ORG, {
				limit: 2,
				cursor: Schema.decodeUnknownSync(IssueListCursor)(page1.nextCursor),
			})
			const seen = Arr.map([...page1.issues, ...page2.issues], (i) => i.id)
			// Every issue appears exactly once across pages — no skips, no repeats.
			assert.deepStrictEqual([...seen].sort(), [...ids].sort())
			assert.strictEqual(new Set(seen).size, ids.length)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("listIssues returns bounded actionable issues in severity order", () =>
		Effect.gen(function* () {
			const readModels = yield* ErrorIssueReadModelsService
			const now = yield* Clock.currentTimeMillis
			const critical = asIssueId("00000000-0000-4000-8000-000000000001")
			const high = asIssueId("00000000-0000-4000-8000-000000000002")
			const medium = asIssueId("00000000-0000-4000-8000-000000000003")
			const done = asIssueId("00000000-0000-4000-8000-000000000004")
			const otherService = asIssueId("00000000-0000-4000-8000-000000000005")
			const otherOrg = asIssueId("00000000-0000-4000-8000-000000000006")

			yield* seedIssue(critical, {
				severity: "critical",
				workflowState: "triage",
				lastSeenAt: now - 60_000,
			})
			yield* seedIssue(high, {
				severity: "high",
				workflowState: "in_progress",
			})
			yield* seedIssue(medium, { severity: "medium", workflowState: "todo" })
			yield* seedIssue(done, { severity: "critical", workflowState: "done" })
			yield* seedIssue(otherService, {
				severity: "critical",
				serviceName: "catalog-api",
			})
			yield* seedIssue(otherOrg, {
				orgId: asOrgId("org_errors_service_foreign"),
				severity: "critical",
			})

			const first = yield* readModels.listIssues(ORG, {
				service: "checkout-api",
				actionable: true,
				sort: "severity",
				limit: 2,
			})
			assert.deepStrictEqual(
				Arr.map(first.issues, (issue) => issue.id),
				[critical, high],
			)
			assert.match(first.nextCursor ?? "", /^sev_/)

			const cursor = Schema.decodeUnknownSync(IssueSeverityListCursor)(
				typeof first.nextCursor === "string" ? Str.slice(4)(first.nextCursor) : undefined,
			)
			const second = yield* readModels.listIssues(ORG, {
				service: "checkout-api",
				actionable: true,
				sort: "severity",
				limit: 2,
				cursor,
			})
			assert.deepStrictEqual(
				Arr.map(second.issues, (issue) => issue.id),
				[medium],
			)
			assert.isUndefined(second.nextCursor)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)
})

const DAY_MS = 24 * 60 * 60 * 1000

// Multiple of the one-minute cron phase * 60, so a tick at exactly this
// instant runs the retention phase.
const RETENTION_TICK_MS = 1_750_003_200_000
// One tick later — the retention phase does not run.
const TICK_MS = RETENTION_TICK_MS + 120_000

/** Real error fingerprints are decimal UInt64 strings from ClickHouse. */
const SCAN_FINGERPRINT = "12345678901234567890"

const scanRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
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
	firstSeen: formatWarehouseDateTime(TICK_MS - 120_000),
	lastSeen: formatWarehouseDateTime(TICK_MS - 60_000 - 1_000),
	...overrides,
})

const loadIssueById = (issueId: ErrorIssueId) =>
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

const loadIssuesByFingerprint = (fingerprintHash: string) =>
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
const backdateResolution = (issueId: ErrorIssueId, resolvedAtMs: number) =>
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
const setResolvedVersions = (issueId: ErrorIssueId, versions: ReadonlyArray<string>) =>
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

const loadIncidentsForIssue = (issueId: ErrorIssueId) =>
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

const loadEventsForIssue = (issueId: ErrorIssueId) =>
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
const runTicksUntilCaughtUp = Effect.fn("test.runTicksUntilCaughtUp")(function* (maxTicks = 32) {
	const errors = yield* ErrorsService
	const database = yield* Database
	const totals = {
		issuesTouched: 0,
		incidentsOpened: 0,
		incidentsResolved: 0,
		ticks: 0,
	}
	for (let i = 0; i < maxTicks; i++) {
		const nowMs = yield* Clock.currentTimeMillis
		const cutoffMs = Math.floor(nowMs / 60_000) * 60_000 - 60_000
		const cursor = yield* database.execute((db) => db.run(PG.from(ErrorTickStates).select()))
		const behind = cursor.length === 0 || Arr.some(cursor, (row) => row.processedThrough < cutoffMs)
		if (!behind) break
		const result = yield* errors.runTick
		totals.issuesTouched += result.issuesTouched
		totals.incidentsOpened += result.incidentsOpened
		totals.incidentsResolved += result.incidentsResolved
		totals.ticks += 1
	}
	return totals
})

describe("ErrorsService.runTick", () => {
	it.effect("with no known orgs the tick scans nothing and writes nothing", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			const result = yield* errors.runTick
			assert.deepStrictEqual(result, {
				orgsProcessed: 0,
				issuesTouched: 0,
				incidentsOpened: 0,
				incidentsResolved: 0,
				issuesReopened: 0,
				issuesArchived: 0,
				issuesDeleted: 0,
				leasesExpired: 0,
				retentionRan: false,
				investigationsAbandoned: 0,
			})
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("an ingest-only org with no recent errors and no issue state is not scanned", () => {
		let scanCalls = 0
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			// Known via an ingest key, but no errors and no issue state — and
			// discovery (empty scan rows) reports it inactive.
			yield* seedIngestKey(ORG)

			const result = yield* errors.runTick
			// Not visited at all: an org with no issue/incident state has nothing to
			// expire, wake or auto-resolve, so the per-org Postgres round-trips are
			// pure waste. `orgsProcessed` counts orgs actually scanned, not known.
			assert.strictEqual(result.orgsProcessed, 0)
			assert.strictEqual(scanCalls, 0)
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => [],
					() => {
						scanCalls += 1
					},
				),
			),
		)
	})

	it.effect("discovery failure fails CLOSED — stateful orgs scanned, idle orgs skipped", () => {
		const scanned = new Set<string>()
		const IDLE = asOrgId("org_idle_ingest_only")
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			// ORG becomes known + stateful via an issue; IDLE is known via an ingest
			// key only (no issue, no incident state).
			yield* seedIssue(asIssueId(randomUUID()))
			yield* seedIngestKey(IDLE)

			yield* errors.runTick

			// The stateful org is still scanned so resolution/aging keeps running…
			assert.isTrue(scanned.has(ORG))
			// …but the idle org is NOT scanned: no fan-out to every known org (the old
			// fail-OPEN behaviour would have scanned it via activeOrgs="all").
			assert.isFalse(scanned.has(IDLE))
		}).pipe(Effect.provide(makeGatingLayer({ failDiscovery: true, scanned })))
	})

	const DAY = 24 * 60 * 60_000
	const MINUTE = 60_000

	const seedCursor = (
		processedThroughMs: number,
		claim?: { readonly token: string; readonly expiresAtMs: number },
	) =>
		Effect.gen(function* () {
			const database = yield* Database
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorTickStates).values({
						orgId: ORG,
						processedThrough: processedThroughMs,
						bootstrapCompleted: true,
						claimToken: claim?.token ?? null,
						claimExpiresAt: claim === undefined ? null : claim.expiresAtMs,
						updatedAt: processedThroughMs,
					}),
				),
			)
		})

	const cursor = Effect.gen(function* () {
		const database = yield* Database
		const rows = yield* database.execute((db) =>
			db.run(
				PG.from(ErrorTickStates)
					.select()
					.where(($) => [$.orgId.eq(ORG)]),
			),
		)
		return rows[0]
	})

	// The cutoff trails the clock by a minute; an idle cursor is parked five short of it.
	const PARKED_MS = TICK_MS - 6 * MINUTE

	it.effect("a skipped org's cursor is parked behind the cutoff without a scan", () => {
		const scanned = new Set<string>()
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* seedCursor(TICK_MS - 12 * MINUTE)

			yield* errors.runTick

			assert.isFalse(scanned.has(ORG))
			assert.strictEqual((yield* cursor)?.processedThrough, PARKED_MS)
		}).pipe(Effect.provide(makeGatingLayer({ scanned })))
	})

	it.effect("a parked cursor is not rewritten until it trails by a full window", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* seedCursor(TICK_MS - 10 * MINUTE)

			yield* errors.runTick

			assert.strictEqual((yield* cursor)?.processedThrough, TICK_MS - 10 * MINUTE)
		}).pipe(Effect.provide(makeGatingLayer({}))),
	)

	it.effect("an unobserved idle cursor with no errors behind it is parked unscanned", () => {
		const scanned = new Set<string>()
		const firstErrorSql: Array<string> = []
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* seedCursor(TICK_MS - 30 * DAY)

			yield* errors.runTick

			assert.isFalse(scanned.has(ORG))
			assert.strictEqual((yield* cursor)?.processedThrough, PARKED_MS)
			// A cursor older than the horizon is only checked from the horizon on.
			assert.lengthOf(firstErrorSql, 1)
			assert.include(
				firstErrorSql[0],
				`Minute >= '${formatWarehouseDateTime(TICK_MS - MINUTE - 6 * 60 * MINUTE)}'`,
			)
		}).pipe(Effect.provide(makeGatingLayer({ scanned, firstErrorSql })))
	})

	it.effect("an unobserved idle cursor resumes at the org's first error and is scanned", () => {
		const scanned = new Set<string>()
		const firstErrorMs = TICK_MS - 2 * 60 * MINUTE
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* seedCursor(TICK_MS - 3 * 60 * MINUTE)

			yield* errors.runTick

			// The hour before the first error is skipped; one window from it is applied.
			assert.isTrue(scanned.has(ORG))
			assert.strictEqual((yield* cursor)?.processedThrough, firstErrorMs + 5 * MINUTE)
		}).pipe(
			Effect.provide(
				makeGatingLayer({
					scanned,
					firstErrorMinute: () => formatWarehouseDateTime(firstErrorMs),
				}),
			),
		)
	})

	it.effect("a failed recovery lookup leaves the cursor for the next tick", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* seedCursor(TICK_MS - 3 * 60 * MINUTE)

			yield* errors.runTick

			assert.strictEqual((yield* cursor)?.processedThrough, TICK_MS - 3 * 60 * MINUTE)
		}).pipe(Effect.provide(makeGatingLayer({ failFirstErrorLookup: true }))),
	)

	it.effect("an org with recent errors replays from a stale cursor instead of jumping", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* seedCursor(TICK_MS - 60 * MINUTE)

			yield* errors.runTick

			assert.strictEqual((yield* cursor)?.processedThrough, TICK_MS - 55 * MINUTE)
		}).pipe(Effect.provide(makeGatingLayer({ scanRows: () => [scanRow()] }))),
	)

	it.effect("a live claim keeps an idle cursor where it is; a lapsed one is cleared and moved", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* seedCursor(TICK_MS - 12 * MINUTE, { token: "held", expiresAtMs: TICK_MS + MINUTE })

			yield* errors.runTick
			assert.strictEqual((yield* cursor)?.processedThrough, TICK_MS - 12 * MINUTE)

			// Two minutes on the lease has lapsed without the tick that took it committing.
			yield* TestClock.setTime(TICK_MS + 2 * MINUTE)
			yield* errors.runTick
			const row = yield* cursor
			assert.strictEqual(row?.processedThrough, PARKED_MS + 2 * MINUTE)
			assert.isNull(row?.claimToken)
		}).pipe(Effect.provide(makeGatingLayer({}))),
	)

	it.effect("a failed discovery leaves a skipped org's cursor alone", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* seedCursor(TICK_MS - 12 * MINUTE)

			yield* errors.runTick

			assert.strictEqual((yield* cursor)?.processedThrough, TICK_MS - 12 * MINUTE)
		}).pipe(Effect.provide(makeGatingLayer({ failDiscovery: true }))),
	)

	it.effect("discovery uses the 5s profile; the minutely tick scan uses aggregation", () => {
		const profiles = new Map<string, string | undefined>()
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIssue(asIssueId(randomUUID()))

			yield* errors.runTick

			assert.strictEqual(profiles.get("errorActiveOrgsDiscovery"), "discovery")
			assert.strictEqual(profiles.get("errorIssuesScan"), "aggregation")
		}).pipe(Effect.provide(makeGatingLayer({ scanRows: () => [scanRow()], profiles })))
	})

	it.effect(
		"a fresh scan row creates a triage issue, opens a first_seen incident, and records the created event",
		() => {
			const rows = [scanRow()]
			return Effect.gen(function* () {
				const errors = yield* ErrorsService
				const database = yield* Database
				yield* TestClock.setTime(TICK_MS)
				// Org discovery: the tick only scans orgs already present in the DB,
				// so seed an unrelated issue to make the org known.
				yield* seedIssue(asIssueId(randomUUID()))

				const result = yield* errors.runTick
				assert.deepStrictEqual(result, {
					orgsProcessed: 1,
					issuesTouched: 1,
					incidentsOpened: 1,
					incidentsResolved: 0,
					issuesReopened: 0,
					issuesArchived: 0,
					issuesDeleted: 0,
					leasesExpired: 0,
					retentionRan: false,
					investigationsAbandoned: 0,
				})

				const issues = yield* loadIssuesByFingerprint(SCAN_FINGERPRINT)
				assert.lengthOf(issues, 1)
				const issue = issues[0]
				assert.isDefined(issue)
				assert.strictEqual(issue.orgId, ORG)
				assert.strictEqual(issue.kind, "error")
				assert.strictEqual(issue.workflowState, "triage")
				// Tick-created issues start untriaged — no severity until AI/human sets one.
				assert.isNull(issue.severity)
				assert.isNull(issue.severitySource)
				assert.strictEqual(issue.serviceName, "checkout-api")
				assert.strictEqual(issue.exceptionType, "TimeoutError")
				assert.strictEqual(issue.errorLabel, "TimeoutError: upstream timed out")
				assert.strictEqual(issue.topFrame, "checkout/handler.ts:42")
				assert.strictEqual(issue.occurrenceCount, 3)
				assert.strictEqual(issue.firstSeenAt, TICK_MS - 120_000)
				assert.strictEqual(issue.lastSeenAt, TICK_MS - 60_000 - 1_000)
				assert.strictEqual(issue.createdAt, TICK_MS - 60_000)

				const events = yield* loadEventsForIssue(issue.id)
				assert.deepStrictEqual(
					Arr.map(events, (e) => e.type),
					["created"],
				)
				assert.strictEqual(events[0]?.toState, "triage")

				const incidents = yield* loadIncidentsForIssue(issue.id)
				assert.lengthOf(incidents, 1)
				assert.strictEqual(incidents[0]?.status, "open")
				assert.strictEqual(incidents[0]?.reason, "first_seen")
				assert.strictEqual(incidents[0]?.occurrenceCount, 3)

				const states = yield* database.execute((db) =>
					db.run(
						PG.from(ErrorIssueStates)
							.select()
							.where(($) => [$.issueId.eq(issue.id)]),
					),
				)
				assert.lengthOf(states, 1)
				assert.strictEqual(states[0]?.openIncidentId, incidents[0]?.id)
			}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
		},
	)

	it.effect("a scan row carrying NUL bytes is stored stripped instead of failing the tick", () => {
		// ClickHouse String is bytes; a CLI crash once shipped raw chDB metadata in
		// its message and Postgres refused the row with 22021. The tick then
		// re-reported its own DatabaseError — params and NULs included — and failed
		// on that, once a minute, until the row was sanitized at this boundary.
		const rows = [
			scanRow({
				exceptionMessage: "failed at position 1 (\u0000\u0000): \u0000garbage",
				topFrame: "cli/store.ts:1\u0000",
			}),
		]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIssue(asIssueId(randomUUID()))

			const result = yield* errors.runTick
			assert.strictEqual(result.issuesTouched, 1)

			const issues = yield* loadIssuesByFingerprint(SCAN_FINGERPRINT)
			assert.lengthOf(issues, 1)
			const [issue] = issues
			assert.isDefined(issue)
			assert.strictEqual(issue.exceptionMessage, "failed at position 1 (): garbage")
			assert.strictEqual(issue.topFrame, "cli/store.ts:1")
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("re-running the same completed window is a no-op", () => {
		const rows = [scanRow()]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIssue(asIssueId(randomUUID()))

			const first = yield* errors.runTick
			assert.strictEqual(first.incidentsOpened, 1)

			// Same aligned minute boundary: the persisted cursor has already committed
			// this half-open window, so the second invocation cannot count it again.
			const second = yield* errors.runTick
			assert.strictEqual(second.issuesTouched, 0)
			assert.strictEqual(second.incidentsOpened, 0)

			const issues = yield* loadIssuesByFingerprint(SCAN_FINGERPRINT)
			assert.lengthOf(issues, 1)
			const [issue] = issues
			assert.isDefined(issue)
			assert.strictEqual(issue.occurrenceCount, 3)

			const incidents = yield* loadIncidentsForIssue(issue.id)
			assert.lengthOf(incidents, 1)
			assert.strictEqual(incidents[0]?.status, "open")
			assert.strictEqual(incidents[0]?.occurrenceCount, 3)

			const database = yield* Database
			const cursors = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorTickStates)
						.select()
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			assert.strictEqual(cursors[0]?.processedThrough, TICK_MS - 60_000)
			assert.isTrue(cursors[0]?.bootstrapCompleted)

			const events = yield* loadEventsForIssue(issue.id)
			assert.lengthOf(
				Arr.filter(events, (e) => e.type === "created"),
				1,
			)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("failed incident notifications stay queued and succeed on a later tick", () => {
		let rows: ReadonlyArray<Record<string, unknown>> = [scanRow()]
		let attempts = 0
		const destinationId = "7d31c9e1-0000-4000-8000-000000000001" as AlertDestinationId
		const retryingDispatcher: (typeof NotificationDispatcher)["Service"] = {
			dispatch: (_orgId, _destinationIds, _context) =>
				Effect.sync(() => {
					attempts += 1
					return attempts === 1
						? {
								delivered: 0,
								failed: 1,
								destinations: [
									{
										destinationId,
										destinationName: "test",
										status: "failed" as const,
										error: "temporary failure",
									},
								],
							}
						: {
								delivered: 1,
								failed: 0,
								destinations: [
									{
										destinationId,
										destinationName: "test",
										status: "delivered" as const,
										error: null,
									},
								],
							}
				}),
		}

		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			yield* seedIssue(asIssueId(randomUUID()))
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorNotificationPolicies).values({
						orgId: ORG,
						enabled: true,
						destinationIdsJson: [destinationId],
						updatedAt: TICK_MS,
						updatedBy: "test",
					}),
				),
			)

			yield* errors.runTick
			let deliveries = yield* database.execute((db) =>
				db.run(PG.from(ErrorNotificationDeliveries).select()),
			)
			assert.lengthOf(deliveries, 1)
			assert.strictEqual(deliveries[0]?.status, "queued")
			assert.strictEqual(deliveries[0]?.attemptCount, 1)

			rows = []
			yield* TestClock.setTime(TICK_MS + 60_000)
			yield* errors.runTick
			deliveries = yield* database.execute((db) =>
				db.run(PG.from(ErrorNotificationDeliveries).select()),
			)
			assert.strictEqual(deliveries[0]?.status, "success")
			assert.strictEqual(deliveries[0]?.attemptCount, 2)
			assert.strictEqual(attempts, 2)
		}).pipe(
			Effect.provide(makeErrorsLayer(() => rows, undefined, undefined, undefined, retryingDispatcher)),
		)
	})

	it.effect(
		"leases each outbox row from its own claim, so a slow drain never holds an expired lease",
		() => {
			// Set once the test has the database; the dispatcher reads each row's lease
			// while that row is being delivered.
			let inspect: (deliveryKey: string) => Effect.Effect<void> = () => Effect.void
			const dispatcher: (typeof NotificationDispatcher)["Service"] = {
				dispatch: (_orgId, _destinationIds, context) =>
					inspect(context.deliveryKey).pipe(
						Effect.as({ delivered: 1, failed: 0, destinations: [] }),
					),
			}
			return Effect.gen(function* () {
				const errors = yield* ErrorsService
				const database = yield* Database
				yield* TestClock.setTime(TICK_MS)
				// One more row than the drain's concurrency, so the last is claimed late.
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(ErrorNotificationDeliveries).values(
							Array.from({ length: 6 }, (_, index) => ({
								id: randomUUID(),
								orgId: ORG,
								destinationId: asDestinationId("7d31c9e1-0000-4000-8000-000000000001"),
								deliveryKey: `lease-${index}`,
								payloadJson: {
									kind: "open",
									issueId: randomUUID(),
									incidentId: randomUUID(),
									serviceName: "checkout",
									exceptionType: "TypeError",
									severity: "warning",
									threshold: 1,
									count: 1,
								},
								status: "queued" as const,
								attemptCount: 0,
								scheduledAt: TICK_MS - 1_000,
								claimedAt: null,
								claimExpiresAt: null,
								claimedBy: null,
								attemptedAt: null,
								errorMessage: null,
								createdAt: TICK_MS - 1_000,
								updatedAt: TICK_MS - 1_000,
							})),
						),
					),
				)

				// The first five deliveries hold their slots until all five are in
				// flight, then take longer than the lease TTL; the sixth row is claimed
				// only after that.
				const allInFlight = yield* Latch.make(false)
				const arrivals = yield* Ref.make(0)
				const leaseHeadroomMs: Array<number> = []
				inspect = (deliveryKey) =>
					Effect.gen(function* () {
						const [row] = yield* database.execute((db) =>
							db.run(
								PG.from(ErrorNotificationDeliveries)
									.select("claimExpiresAt")
									.where(($) => [$.deliveryKey.eq(deliveryKey)]),
							),
						)
						const now = yield* Clock.currentTimeMillis
						leaseHeadroomMs.push((row?.claimExpiresAt ?? 0) - now)
						if ((yield* Ref.updateAndGet(arrivals, (n) => n + 1)) === 5) {
							yield* TestClock.adjust("31 seconds")
							yield* allInFlight.open
						}
						yield* allInFlight.await
					}).pipe(Effect.orDie)

				yield* errors.runTick

				assert.lengthOf(leaseHeadroomMs, 6)
				assert.isTrue(
					Arr.every(leaseHeadroomMs, (headroom) => headroom > 0),
					`a row was delivered under an expired lease: ${Arr.join(
						Arr.map(leaseHeadroomMs, (headroom) => `${headroom}`),
						", ",
					)}`,
				)
			}).pipe(Effect.provide(makeErrorsLayer(() => [], undefined, undefined, undefined, dispatcher)))
		},
	)

	it.effect("a delivery that outlived its lease does not finish the claim that replaced it", () => {
		let reclaim: Effect.Effect<void> = Effect.void
		const dispatcher: (typeof NotificationDispatcher)["Service"] = {
			dispatch: () => reclaim.pipe(Effect.as({ delivered: 0, failed: 1, destinations: [] })),
		}
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			const deliveryId = randomUUID()
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorNotificationDeliveries).values({
						id: deliveryId,
						orgId: ORG,
						destinationId: asDestinationId("7d31c9e1-0000-4000-8000-000000000001"),
						deliveryKey: "fenced",
						payloadJson: {
							kind: "open",
							issueId: randomUUID(),
							incidentId: randomUUID(),
							serviceName: "checkout",
							exceptionType: "TypeError",
							severity: "warning",
							threshold: 1,
							count: 1,
						},
						status: "queued" as const,
						attemptCount: 0,
						scheduledAt: TICK_MS - 1_000,
						claimedAt: null,
						claimExpiresAt: null,
						claimedBy: null,
						attemptedAt: null,
						errorMessage: null,
						createdAt: TICK_MS - 1_000,
						updatedAt: TICK_MS - 1_000,
					}),
				),
			)
			// While the first send is in flight its lease lapses and another drain in
			// the same instance (same `claimedBy`) claims the row again.
			reclaim = database
				.execute((db) =>
					db.run(
						PG.update(ErrorNotificationDeliveries)
							.set(($) => ({ attemptCount: $.attemptCount.add(1) }))
							.where(($) => [$.id.eq(deliveryId)]),
					),
				)
				.pipe(Effect.asVoid, Effect.orDie)

			yield* errors.runTick

			const [row] = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorNotificationDeliveries)
						.select()
						.where(($) => [$.id.eq(deliveryId)]),
				),
			)
			// Still the second claim's: the first send's failure did not requeue it.
			assert.strictEqual(row?.status, "processing")
			assert.strictEqual(row?.attemptCount, 2)
			assert.isNotNull(row?.claimedBy)
		}).pipe(Effect.provide(makeErrorsLayer(() => [], undefined, undefined, undefined, dispatcher)))
	})

	it.effect("overlapping ticks dispatch each incident notification exactly once", () => {
		let rows: ReadonlyArray<Record<string, unknown>> = [scanRow()]
		const dispatched: string[] = []
		const countingDispatcher: (typeof NotificationDispatcher)["Service"] = {
			dispatch: (_orgId, _destinationIds, context) =>
				Effect.sync(() => {
					dispatched.push(context.deliveryKey)
					return { delivered: 1, failed: 0, destinations: [] }
				}),
		}
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			yield* seedIssue(asIssueId(randomUUID()))
			// Enabled policy with a destination so incident open/resolve actually
			// dispatches (the dispatcher itself is stubbed — no destination row needed).
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorNotificationPolicies).values({
						orgId: ORG,
						enabled: true,
						destinationIdsJson: ["7d31c9e1-0000-4000-8000-000000000001"],
						notifyOnResolve: true,
						updatedAt: TICK_MS,
						updatedBy: "test",
					}),
				),
			)

			yield* errors.runTick
			assert.lengthOf(
				Arr.filter(dispatched, (key) => Str.endsWith(":open")(key)),
				1,
			)

			// Stale window elapsed, no fresh errors. Two OVERLAPPING ticks race the
			// open→resolved flip: the cursor row lock plus the state CAS let exactly
			// one of them do it. The cursor has to walk the quiet period first.
			rows = []
			yield* TestClock.setTime(TICK_MS + 31 * 60_000)
			const caughtUp = yield* runTicksUntilCaughtUp()
			const resolveResults = yield* Effect.all([errors.runTick, errors.runTick], {
				concurrency: 2,
			})
			assert.strictEqual(
				caughtUp.incidentsResolved + Arr.reduce(resolveResults, 0, (s, r) => s + r.incidentsResolved),
				1,
			)
			assert.lengthOf(
				Arr.filter(dispatched, (key) => Str.endsWith(":resolve")(key)),
				1,
			)

			// Errors return: two OVERLAPPING ticks race the reopen. The state-row
			// CAS lets exactly one insert the incident and dispatch its open.
			const reopenMs = TICK_MS + 32 * 60_000
			rows = [
				scanRow({
					firstSeen: formatWarehouseDateTime(reopenMs - 120_000),
					lastSeen: formatWarehouseDateTime(reopenMs - 60_000 - 1_000),
				}),
			]
			yield* TestClock.setTime(reopenMs)
			const reopenResults = yield* Effect.all([errors.runTick, errors.runTick], {
				concurrency: 2,
			})
			assert.strictEqual(
				Arr.reduce(reopenResults, 0, (s, r) => s + r.incidentsOpened),
				1,
			)
			assert.lengthOf(
				Arr.filter(dispatched, (key) => Str.endsWith(":open")(key)),
				2,
			)

			const issue = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
			assert.isDefined(issue)
			const incidents = yield* loadIncidentsForIssue(issue.id)
			assert.lengthOf(incidents, 2)
			const states = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueStates)
						.select()
						.where(($) => [$.issueId.eq(issue.id)]),
				),
			)
			assert.strictEqual(
				states[0]?.openIncidentId,
				Option.getOrUndefined(Arr.findFirst(incidents, (incident) => incident.status === "open"))?.id,
			)
		}).pipe(
			Effect.provide(makeErrorsLayer(() => rows, undefined, undefined, undefined, countingDispatcher)),
		)
	})

	it.effect(
		"a re-fired fingerprint on a done issue reopens it to triage with a regression incident",
		() => {
			const rows = [scanRow()]
			return Effect.gen(function* () {
				const errors = yield* ErrorsService
				const actorService = yield* ErrorActorsService
				yield* TestClock.setTime(TICK_MS)
				yield* seedIssue(asIssueId(randomUUID()))
				yield* errors.runTick
				const issue = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
				assert.isDefined(issue)

				// Walk the long way round on purpose: the direct triage -> done path is
				// covered separately, and this keeps the multi-step route exercised.
				const actor = yield* actorService.ensureUserActor(ORG, USER)
				yield* errors.transitionIssue(ORG, actor.id, issue.id, "in_progress")
				yield* errors.transitionIssue(ORG, actor.id, issue.id, "in_review")
				yield* errors.transitionIssue(ORG, actor.id, issue.id, "done")

				const resolved = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
				assert.isDefined(resolved)
				assert.strictEqual(resolved.workflowState, "done")
				assert.isNotNull(resolved.resolvedAt)
				yield* backdateResolution(issue.id, TICK_MS - 3 * 60 * 60 * 1000)

				yield* TestClock.setTime(TICK_MS + 120_000)
				const second = yield* errors.runTick
				assert.strictEqual(second.issuesTouched, 1)
				assert.strictEqual(second.incidentsOpened, 1)

				// Reopening lands in `regressed`, not `triage`: an issue that was fixed
				// and came back is not the same as one nobody has looked at, and
				// flattening the two is what let the same bug be fixed twice.
				const reopened = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
				assert.isDefined(reopened)
				assert.strictEqual(reopened.workflowState, "regressed")
				assert.isNull(reopened.resolvedAt)
				assert.strictEqual(reopened.regressionCount, 1)
				assert.isNotNull(reopened.lastRegressedAt)
				// The fix itself stays on record so the next reader knows it happened.
				assert.isNotNull(reopened.lastResolvedAt)

				const events = yield* loadEventsForIssue(issue.id)
				assert.lengthOf(
					Arr.filter(events, (e) => e.type === "regression"),
					1,
				)

				const incidents = yield* loadIncidentsForIssue(issue.id)
				const open = Arr.filter(incidents, (i) => i.status === "open")
				assert.lengthOf(open, 1)
				assert.strictEqual(open[0]?.reason, "regression")
			}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
		},
		15_000,
	)

	it.effect(
		"triage resolves straight to done, stamping the resolver and closing the open incident",
		() => {
			const rows = [scanRow()]
			return Effect.gen(function* () {
				const errors = yield* ErrorsService
				const actorService = yield* ErrorActorsService
				yield* TestClock.setTime(TICK_MS)
				yield* seedIssue(asIssueId(randomUUID()))
				yield* errors.runTick
				const issue = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
				assert.isDefined(issue)
				assert.strictEqual(issue.workflowState, "triage")

				// The path auto-resolve uses. It was previously illegal, which is why
				// nothing could ever retire a quiet alert- or integration-kind issue:
				// those are created in triage and never advance through review.
				const actor = yield* actorService.ensureUserActor(ORG, USER)
				yield* errors.transitionIssue(ORG, actor.id, issue.id, "done")

				const resolved = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
				assert.isDefined(resolved)
				assert.strictEqual(resolved.workflowState, "done")
				assert.isNotNull(resolved.resolvedAt)
				assert.strictEqual(resolved.resolvedByActorId, actor.id)

				// Reaching done must force-resolve the flare-up underneath it,
				// regardless of which state it came from.
				const incidents = yield* loadIncidentsForIssue(issue.id)
				assert.lengthOf(
					Arr.filter(incidents, (i) => i.status === "open"),
					0,
				)
			}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
		},
		15_000,
	)

	it.effect("a wontfix issue with an indefinite snooze is skipped entirely by the scan", () => {
		const rows = [scanRow()]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			yield* seedIssue(asIssueId(randomUUID()))
			yield* errors.runTick
			const issue = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
			assert.isDefined(issue)

			yield* database.execute((db) =>
				db.run(
					PG.update(ErrorIssues)
						.set({ workflowState: "wontfix", snoozeUntil: null })
						.where(($) => [$.id.eq(issue.id)]),
				),
			)

			yield* TestClock.setTime(TICK_MS + 120_000)
			const second = yield* errors.runTick
			assert.strictEqual(second.issuesTouched, 0)
			assert.strictEqual(second.incidentsOpened, 0)
			assert.strictEqual(second.issuesReopened, 0)

			const after = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
			assert.isDefined(after)
			assert.strictEqual(after.workflowState, "wontfix")
			// Skipped means skipped: not even the occurrence count moves.
			assert.strictEqual(after.occurrenceCount, 3)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("an elapsed snooze wakes a wontfix issue back to triage", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId, {
				workflowState: "wontfix",
				snoozeUntil: TICK_MS - 1_000,
			})

			const result = yield* errors.runTick
			assert.strictEqual(result.issuesReopened, 1)

			const database = yield* Database
			const rows = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select()
						.where(($) => [$.id.eq(issueId)]),
				),
			)
			assert.strictEqual(rows[0]?.workflowState, "triage")
			assert.isNull(rows[0]?.snoozeUntil)

			const events = yield* loadEventsForIssue(issueId)
			const wakeups = Arr.filter(
				events,
				(e) => e.type === "state_change" && asJsonRecord(e.payloadJson).viaSnoozeWakeup === true,
			)
			assert.lengthOf(wakeups, 1)
			assert.strictEqual(wakeups[0]?.fromState, "wontfix")
			assert.strictEqual(wakeups[0]?.toState, "triage")
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("an empty scan window leaves the issue table untouched", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId)
			const before = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select()
						.where(($) => [$.id.eq(issueId)]),
				),
			)

			const result = yield* errors.runTick
			assert.deepStrictEqual(result, {
				orgsProcessed: 1,
				issuesTouched: 0,
				incidentsOpened: 0,
				incidentsResolved: 0,
				issuesReopened: 0,
				issuesArchived: 0,
				issuesDeleted: 0,
				leasesExpired: 0,
				retentionRan: false,
				investigationsAbandoned: 0,
			})

			const after = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select()
						.where(($) => [$.id.eq(issueId)]),
				),
			)
			assert.deepStrictEqual(after, before)

			const incidents = yield* loadIncidentsForIssue(issueId)
			assert.lengthOf(incidents, 0)
			const events = yield* loadEventsForIssue(issueId)
			assert.lengthOf(events, 0)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("an open incident auto-resolves after 30 quiet minutes without touching the issue", () => {
		const rows = [scanRow()]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			yield* seedIssue(asIssueId(randomUUID()))
			yield* errors.runTick
			const issue = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
			assert.isDefined(issue)

			// The fingerprint goes quiet.
			rows.length = 0
			const resolveTickMs = TICK_MS + 31 * 60_000
			yield* TestClock.setTime(resolveTickMs)
			const caughtUp = yield* runTicksUntilCaughtUp()
			assert.strictEqual(caughtUp.issuesTouched, 0)
			assert.strictEqual(caughtUp.incidentsResolved, 1)

			const incidents = yield* loadIncidentsForIssue(issue.id)
			assert.lengthOf(incidents, 1)
			assert.strictEqual(incidents[0]?.status, "resolved")
			// Staleness is measured in event time against the window being applied,
			// so the flip lands in the first window that closes more than 30 minutes
			// after the last occurrence — within one window width of that boundary.
			const [incident] = incidents
			assert.isDefined(incident)
			const lastTriggeredMs = incident.lastTriggeredAt
			const resolvedAtMs = incident.resolvedAt
			assert.isNotNull(resolvedAtMs)
			assert.isAbove(resolvedAtMs, lastTriggeredMs + 30 * 60_000)
			assert.isAtMost(resolvedAtMs, lastTriggeredMs + 35 * 60_000)

			const states = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueStates)
						.select()
						.where(($) => [$.issueId.eq(issue.id)]),
				),
			)
			assert.isNull(states[0]?.openIncidentId)

			// Auto-resolve closes the incident only; the issue's workflow state is
			// not advanced.
			const after = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
			assert.isDefined(after)
			assert.strictEqual(after.workflowState, "triage")
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("a window over the fingerprint cap is halved and rescanned before it is applied", () => {
		// One fingerprint per row: a cardinality explosion, which is exactly the
		// shape a time-based window cap cannot bound.
		const oversized = Array.from({ length: 20_001 }, (_, i) => scanRow({ fingerprintHash: `9${i}` }))
		let issueScans = 0
		// Oversized only on the first scan of the second tick; the rescan of the
		// halved window comes back empty, so nothing is applied and the assertion
		// is about the cursor, not about 20k inserted rows.
		const rowsFor = () => (issueScans === 2 ? oversized : [])
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			yield* seedIssue(asIssueId(randomUUID()))
			yield* errors.runTick
			assert.strictEqual(issueScans, 1)

			// Cursor sits at TICK_MS - 60s; a 6-minute jump offers a 5-minute window.
			yield* TestClock.setTime(TICK_MS + 6 * 60_000)
			const result = yield* errors.runTick

			// Two scans in one tick: the oversized one and the halved rescan.
			assert.strictEqual(issueScans, 3)
			assert.strictEqual(result.issuesTouched, 0)

			// 5 minutes halved is 3, so the cursor advances 3 of the 5 available
			// minutes and the next cron picks up the remainder.
			const cursor = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorTickStates)
						.select()
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			assert.strictEqual(cursor[0]?.processedThrough, TICK_MS + 120_000)
		}).pipe(
			Effect.provide(
				makeErrorsLayer(rowsFor, () => {
					issueScans += 1
				}),
			),
		)
	})

	it.effect("a window with more fingerprints than one statement can bind still commits", () => {
		// Postgres caps a statement at 32,767 bind parameters. 3,100 new
		// fingerprints is 37,200 on the candidate upsert alone, and a window that
		// cannot commit never advances the cursor.
		const burst = Array.from({ length: 3_100 }, (_, i) => scanRow({ fingerprintHash: `7${i}` }))
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			yield* seedIssue(asIssueId(randomUUID()))

			const result = yield* errors.runTick
			assert.strictEqual(result.issuesTouched, 3_100)
			assert.strictEqual(result.incidentsOpened, 3_100)

			const cursor = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorTickStates)
						.select()
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			assert.strictEqual(cursor[0]?.processedThrough, TICK_MS - 60_000)
			// Every chunk landed, not just the ones a counter reports: one `created`
			// event per issue, and no promoted candidate left behind.
			const created = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueEvents)
						.select()
						.where(($) => [$.type.eq("created")]),
				),
			)
			assert.lengthOf(created, 3_100)
			assert.lengthOf(
				yield* database.execute((db) => db.run(PG.from(ErrorFingerprintCandidates).select())),
				0,
			)

			// The same burst a minute later lands on the incidents it just opened.
			yield* TestClock.setTime(TICK_MS + 60_000)
			const ongoing = yield* errors.runTick
			assert.strictEqual(ongoing.issuesTouched, 3_100)
			assert.strictEqual(ongoing.incidentsOpened, 0)

			// Thirty quiet minutes later every one of those incidents goes stale in
			// the same window.
			burst.length = 0
			yield* TestClock.setTime(TICK_MS + 33 * 60_000)
			const quiet = yield* runTicksUntilCaughtUp()
			assert.strictEqual(quiet.incidentsResolved, 3_100)
		}).pipe(Effect.provide(makeErrorsLayer(() => burst)))
	})

	it.effect("a window applied without the cursor claim commits nothing", () => {
		const rows = [scanRow()]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			yield* seedIssue(asIssueId(randomUUID()))
			yield* errors.runTick

			const before = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorTickStates)
						.select()
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			const issuesBefore = yield* loadIssuesByFingerprint("77777777777777777777")

			// Stand in for a worker that stalled past the crash-recovery TTL and had
			// its claim taken over: the window must roll back whole, not half-apply.
			const outcome = yield* database
				.execute((db) =>
					persistErrorTickWindow(db, {
						orgId: ORG,
						actorId: asActorId("00000000-0000-4000-8000-0000000000aa"),
						rows: [
							{
								fingerprintHash: "77777777777777777777",
								serviceName: "checkout-api",
								exceptionType: "TimeoutError",
								exceptionMessage: "upstream timed out",
								errorLabel: "TimeoutError: upstream timed out",
								topFrame: "",
								count: 5,
								firstSeenMs: TICK_MS - 120_000,
								lastSeenMs: TICK_MS - 61_000,
								serviceVersions: [],
							},
						],
						policy: {
							orgId: ORG,
							enabled: false,
							destinationIdsJson: [],
							notifyOnFirstSeen: true,
							notifyOnRegression: true,
							notifyOnResolve: false,
							notifyOnTransitionInReview: false,
							notifyOnTransitionDone: false,
							notifyOnClaim: false,
							minOccurrenceCount: 1,
							severity: "warning",
							updatedAt: TICK_MS,
							updatedBy: "test",
						},
						destinationIds: [],
						windowEndMs: TICK_MS + 60_000,
						autoResolveMinutes: 30,
						claimToken: "a-token-this-worker-no-longer-holds",
						earlyPromotionsPerDay: 10,
						groupingDigest: "",
						makeIssueId: () => asIssueId(randomUUID()),
						makeIncidentId: () => asIncidentId(randomUUID()),
						makeEventId: () => asEventId(randomUUID()),
					}),
				)
				.pipe(Effect.flip)

			assert.isTrue(isErrorTickClaimLost(outcome))

			// Neither the issue nor the cursor moved.
			const issuesAfter = yield* loadIssuesByFingerprint("77777777777777777777")
			assert.deepStrictEqual(issuesAfter, issuesBefore)
			const after = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorTickStates)
						.select()
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			assert.strictEqual(after[0]?.processedThrough, before[0]?.processedThrough)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("a quiet org's first occurrence of an error is an issue with an open incident", () => {
		const rows = [scanRow({ count: 1 })]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKeys([ORG])

			yield* errors.runTick

			const issue = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
			assert.isDefined(issue)
			assert.strictEqual(issue?.occurrenceCount, 1)
			const incidents = yield* loadIncidentsForIssue(issue.id)
			assert.deepStrictEqual(
				Arr.map(incidents, (incident) => incident.reason),
				["first_seen"],
			)
			const candidates = yield* database.execute((db) =>
				db.run(PG.from(ErrorFingerprintCandidates).select()),
			)
			assert.lengthOf(candidates, 0)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("a storm spends the day's early promotions and the rest wait for the threshold", () => {
		// The storm the threshold exists for: one unapplied migration minted 2,531
		// issues in three days. Here 15 one-off fingerprints and one that already
		// cleared the threshold land in one window.
		const minute = (n: number) => formatWarehouseDateTime(TICK_MS - 120_000 + n * 1_000)
		const oneOff = (n: number) =>
			scanRow({ fingerprintHash: `90000000000000000${10 + n}`, count: 1, firstSeen: minute(n) })
		let rows = [scanRow({ count: 3 }), ...Arr.makeBy(15, oneOff)]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			const issueFingerprints = () =>
				database.execute((db) =>
					db.run(
						PG.from(ErrorIssues)
							.select("fingerprintHash")
							.where(($) => [$.orgId.eq(ORG)]),
					),
				)
			const waiting = () =>
				database.execute((db) =>
					db.run(
						PG.from(ErrorFingerprintCandidates)
							.select("fingerprintHash")
							.where(($) => [$.orgId.eq(ORG)]),
					),
				)
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKeys([ORG])

			yield* errors.runTick

			// The one that earned it, plus the nine oldest one-offs the budget covers.
			assert.sameMembers(
				Arr.map(yield* issueFingerprints(), (row) => row.fingerprintHash),
				[SCAN_FINGERPRINT, ...Arr.makeBy(9, (n) => `90000000000000000${10 + n}`)],
			)
			assert.sameMembers(
				Arr.map(yield* waiting(), (row) => row.fingerprintHash),
				Arr.makeBy(6, (n) => `90000000000000000${19 + n}`),
			)

			// The budget is spent for the day: the next new one-off waits too.
			rows = [scanRow({ fingerprintHash: "8000000000000000001", count: 1 })]
			yield* TestClock.setTime(TICK_MS + 120_000)
			yield* errors.runTick
			assert.lengthOf(yield* issueFingerprints(), 10)
			assert.include(
				Arr.map(yield* waiting(), (row) => row.fingerprintHash),
				"8000000000000000001",
			)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("alert issues do not spend the early-promotion budget", () => {
		const rows = [scanRow({ count: 1 })]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* Effect.forEach(
				Arr.range(1, 10),
				() => seedIssue(asIssueId(randomUUID()), { kind: "alert" }),
				{ discard: true },
			)

			yield* errors.runTick

			assert.strictEqual((yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]?.occurrenceCount, 1)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect(
		"past the early-promotion budget a rare fingerprint is held and promoted with its earned totals",
		() => {
			const rows = [scanRow({ count: 1, serviceVersions: ["1.0.0"] })]
			return Effect.gen(function* () {
				const errors = yield* ErrorsService
				const database = yield* Database
				const candidates = () =>
					database.execute((db) =>
						db.run(
							PG.from(ErrorFingerprintCandidates)
								.select()
								.where(($) => [$.fingerprintHash.eq(SCAN_FINGERPRINT)]),
						),
					)

				yield* TestClock.setTime(TICK_MS)
				// The day's early promotions are already spent on other issues.
				yield* Effect.forEach(Arr.range(1, 10), () => seedIssue(asIssueId(randomUUID())), {
					discard: true,
				})
				yield* errors.runTick
				assert.lengthOf(yield* loadIssuesByFingerprint(SCAN_FINGERPRINT), 0)
				assert.lengthOf(yield* candidates(), 1)

				// Second tick, second build. The ON CONFLICT path has to accumulate the
				// count AND union the build set rather than overwrite either.
				rows[0] = scanRow({ count: 1, serviceVersions: ["1.1.0"] })
				yield* TestClock.setTime(TICK_MS + 120_000)
				yield* errors.runTick
				assert.lengthOf(yield* loadIssuesByFingerprint(SCAN_FINGERPRINT), 0)
				const pending = (yield* candidates())[0]
				assert.isDefined(pending)
				assert.strictEqual(pending.occurrenceCount, 2)
				assert.sameMembers([...pending.serviceVersionsJson], ["1.0.0", "1.1.0"])

				// Third occurrence clears the threshold.
				rows[0] = scanRow({ count: 1, serviceVersions: ["1.1.0"] })
				yield* TestClock.setTime(TICK_MS + 240_000)
				yield* errors.runTick

				const promoted = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
				assert.isDefined(promoted)
				// The issue opens with the occurrences it earned across all three ticks,
				// not just the one in the promoting window.
				assert.strictEqual(promoted.occurrenceCount, 3)
				assert.sameMembers([...promoted.seenVersionsJson], ["1.0.0", "1.1.0"])
				// The candidate row is handed over, not left behind to double-count.
				assert.lengthOf(yield* candidates(), 0)
			}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
		},
	)

	it.effect("lands a merged-in fingerprint on the issue that owns it", () => {
		const OWNER_FINGERPRINT = "2222222222222222222"
		const rows = [
			scanRow({ count: 3, serviceName: "billing-worker", exceptionType: "OtherError" }),
			scanRow({ fingerprintHash: OWNER_FINGERPRINT, count: 2 }),
		]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			const owner = asIssueId(randomUUID())
			const mergedAway = asIssueId(randomUUID())
			yield* seedIssue(owner, { fingerprintHash: OWNER_FINGERPRINT })
			// The issue that was merged out keeps its own hash as its primary, archived.
			yield* seedIssue(mergedAway, { fingerprintHash: SCAN_FINGERPRINT, archivedAt: TICK_MS })
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorIssueFingerprints).values({
						orgId: ORG,
						fingerprintHash: SCAN_FINGERPRINT,
						issueId: owner,
						source: "merge",
						createdAt: TICK_MS,
					}),
				),
			)

			yield* errors.runTick

			const updated = yield* loadIssueById(owner)
			assert.isDefined(updated)
			// Both hashes in one window are one upsert row, and the owner keeps its title.
			assert.strictEqual(updated.occurrenceCount, 5)
			assert.strictEqual(updated.serviceName, "checkout-api")
			assert.strictEqual(updated.exceptionType, "TimeoutError")
			assert.strictEqual((yield* loadIssueById(mergedAway)).occurrenceCount, 0)
			const candidates = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorFingerprintCandidates)
						.select()
						.where(($) => [$.fingerprintHash.eq(SCAN_FINGERPRINT)]),
				),
			)
			assert.lengthOf(candidates, 0)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("a fingerprint version bump re-keys an issue instead of opening a new one", () => {
		const BUMPED = "3333333333333333333"
		const rows = [scanRow({ fingerprintHash: BUMPED, count: 4 })]
		const lineage = [{ fingerprintHash: BUMPED, previousFingerprintHash: SCAN_FINGERPRINT }]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId, {
				fingerprintHash: SCAN_FINGERPRINT,
				fingerprintVersion: FINGERPRINT_VERSION - 1,
				workflowState: "in_progress",
				occurrenceCount: 10,
			})

			yield* errors.runTick

			const issue = yield* loadIssueById(issueId)
			assert.isDefined(issue)
			assert.strictEqual(issue.occurrenceCount, 14)
			assert.strictEqual(issue.workflowState, "in_progress")
			// Restamped, so the version sweep leaves it alone.
			assert.strictEqual(issue.fingerprintVersion, FINGERPRINT_VERSION)
			assert.lengthOf(yield* loadIssuesByFingerprint(BUMPED), 0)
			const aliases = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueFingerprints)
						.select("fingerprintHash", "issueId", "source")
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			assert.deepStrictEqual(aliases, [{ fingerprintHash: BUMPED, issueId, source: "rekey" }])
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => rows,
					undefined,
					undefined,
					undefined,
					undefined,
					() => lineage,
				),
			),
		)
	})

	it.effect("a bump that folds two old issues into one hash keeps the one being worked", () => {
		const BUMPED = "3333333333333333333"
		const OTHER_V3 = "4444444444444444444"
		const rows = [scanRow({ fingerprintHash: BUMPED, count: 2 })]
		const lineage = [
			{ fingerprintHash: BUMPED, previousFingerprintHash: SCAN_FINGERPRINT },
			{ fingerprintHash: BUMPED, previousFingerprintHash: OTHER_V3 },
		]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			const worked = asIssueId(randomUUID())
			const busier = asIssueId(randomUUID())
			yield* seedIssue(worked, {
				fingerprintHash: SCAN_FINGERPRINT,
				fingerprintVersion: FINGERPRINT_VERSION - 1,
				workflowState: "in_progress",
				occurrenceCount: 5,
			})
			yield* seedIssue(busier, {
				fingerprintHash: OTHER_V3,
				fingerprintVersion: FINGERPRINT_VERSION - 1,
				occurrenceCount: 9,
			})

			yield* errors.runTick

			const kept = yield* loadIssueById(worked)
			assert.isDefined(kept)
			assert.strictEqual(kept.occurrenceCount, 16)
			assert.isNull(kept.archivedAt)
			const folded = yield* loadIssueById(busier)
			assert.isDefined(folded)
			assert.strictEqual(folded.mergedIntoIssueId, worked)
			// Folded in this tick's window, not left for the version sweep.
			assert.isAbove(folded.archivedAt ?? 0, TICK_MS - 10 * 60_000)
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => rows,
					undefined,
					undefined,
					undefined,
					undefined,
					() => lineage,
				),
			),
		)
	})

	it.effect("a hash re-keyed onto an issue the same pass folds away follows it to the survivor", () => {
		const BUMPED_A = "3333333333333333333"
		const BUMPED_B = "5555555555555555555"
		const OTHER_V3 = "4444444444444444444"
		// A's only old issue is X; B's are Y (being worked) and X, so B folds X into Y.
		const rows = [
			scanRow({ fingerprintHash: BUMPED_A, count: 2 }),
			scanRow({ fingerprintHash: BUMPED_B, count: 3 }),
		]
		const lineage = [
			{ fingerprintHash: BUMPED_A, previousFingerprintHash: SCAN_FINGERPRINT },
			{ fingerprintHash: BUMPED_B, previousFingerprintHash: OTHER_V3 },
			{ fingerprintHash: BUMPED_B, previousFingerprintHash: SCAN_FINGERPRINT },
		]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			const x = asIssueId(randomUUID())
			const y = asIssueId(randomUUID())
			yield* seedIssue(x, {
				fingerprintHash: SCAN_FINGERPRINT,
				fingerprintVersion: FINGERPRINT_VERSION - 1,
				occurrenceCount: 5,
			})
			yield* seedIssue(y, {
				fingerprintHash: OTHER_V3,
				fingerprintVersion: FINGERPRINT_VERSION - 1,
				workflowState: "in_progress",
				occurrenceCount: 7,
			})

			yield* errors.runTick

			assert.strictEqual((yield* loadIssueById(x)).mergedIntoIssueId, y)
			// Both hashes' occurrences and X's history land on Y, none on the archived X.
			assert.strictEqual((yield* loadIssueById(y)).occurrenceCount, 17)
			assert.strictEqual((yield* loadIssueById(x)).occurrenceCount, 5)
			const aliases = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueFingerprints)
						.select("fingerprintHash", "issueId")
						.where(($) => [$.orgId.eq(ORG), $.source.eq("rekey")])
						.orderBy(["fingerprintHash", "asc"]),
				),
			)
			assert.deepStrictEqual(aliases, [
				{ fingerprintHash: BUMPED_A, issueId: y },
				{ fingerprintHash: BUMPED_B, issueId: y },
			])
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => rows,
					undefined,
					undefined,
					undefined,
					undefined,
					() => lineage,
				),
			),
		)
	})

	it.effect("a bump whose old issues surface in different ticks still folds them into one", () => {
		const BUMPED = "3333333333333333333"
		const OTHER_V3 = "4444444444444444444"
		const rows = [scanRow({ fingerprintHash: BUMPED, count: 2 })]
		// The first tick only sees one of the two old hashes behind the new one.
		let lineage: ReadonlyArray<Record<string, unknown>> = [
			{ fingerprintHash: BUMPED, previousFingerprintHash: SCAN_FINGERPRINT },
		]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			const first = asIssueId(randomUUID())
			const worked = asIssueId(randomUUID())
			yield* seedIssue(first, {
				fingerprintHash: SCAN_FINGERPRINT,
				fingerprintVersion: FINGERPRINT_VERSION - 1,
				occurrenceCount: 9,
			})
			yield* seedIssue(worked, {
				fingerprintHash: OTHER_V3,
				fingerprintVersion: FINGERPRINT_VERSION - 1,
				workflowState: "in_progress",
				occurrenceCount: 5,
			})

			yield* errors.runTick
			assert.strictEqual((yield* loadIssueById(first)).occurrenceCount, 11)
			assert.deepStrictEqual(
				Arr.map(yield* loadIncidentsForIssue(first), (incident) => incident.status),
				["open"],
			)

			lineage = [...lineage, { fingerprintHash: BUMPED, previousFingerprintHash: OTHER_V3 }]
			yield* TestClock.setTime(TICK_MS + 120_000)
			yield* errors.runTick

			const kept = yield* loadIssueById(worked)
			assert.isDefined(kept)
			// Its own 5, the folded issue's 11 and this tick's 2.
			assert.strictEqual(kept.occurrenceCount, 18)
			assert.strictEqual(kept.workflowState, "in_progress")
			assert.isNull(kept.archivedAt)
			assert.isNull(kept.mergedIntoIssueId)
			const folded = yield* loadIssueById(first)
			assert.isDefined(folded)
			assert.strictEqual(folded.mergedIntoIssueId, worked)
			assert.strictEqual(folded.occurrenceCount, 11)
			assert.isNotNull(folded.archivedAt)
			// The new hash, which the first tick gave to the folded issue, follows it.
			const aliases = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueFingerprints)
						.select("fingerprintHash", "issueId", "source")
						.where(($) => [$.orgId.eq(ORG)])
						.orderBy(["fingerprintHash", "asc"]),
				),
			)
			assert.deepStrictEqual(aliases, [
				{ fingerprintHash: SCAN_FINGERPRINT, issueId: worked, source: "merge" },
				{ fingerprintHash: BUMPED, issueId: worked, source: "rekey" },
			])
			assert.lengthOf(yield* loadIssuesByFingerprint(BUMPED), 0)
			// Closed by the fold itself, so it cannot resolve on its own later and notify.
			const closed = yield* loadIncidentsForIssue(first)
			assert.deepStrictEqual(
				Arr.map(closed, (incident) => [incident.status, incident.resolvedAt]),
				[["resolved", folded.archivedAt]],
			)
			const states = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueStates)
						.select("issueId", "openIncidentId")
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			const survivorIncidents = yield* loadIncidentsForIssue(worked)
			assert.deepStrictEqual(
				Arr.map(survivorIncidents, (incident) => incident.status),
				["open"],
			)
			assert.sameDeepMembers([...states], [
				{ issueId: first, openIncidentId: null },
				{ issueId: worked, openIncidentId: survivorIncidents[0]?.id ?? null },
			])
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => rows,
					undefined,
					undefined,
					undefined,
					undefined,
					() => lineage,
				),
			),
		)
	})

	it.effect(
		"a hash that opened its own issue in a tick without lineage is folded once lineage is back",
		() => {
			const BUMPED = "3333333333333333333"
			const rows = [scanRow({ fingerprintHash: BUMPED, count: 4 })]
			// A failed lineage read reaches the tick as no lineage at all.
			let lineage: ReadonlyArray<Record<string, unknown>> = []
			return Effect.gen(function* () {
				const errors = yield* ErrorsService
				const database = yield* Database
				yield* TestClock.setTime(TICK_MS)
				const worked = asIssueId(randomUUID())
				yield* seedIssue(worked, {
					fingerprintHash: SCAN_FINGERPRINT,
					fingerprintVersion: FINGERPRINT_VERSION - 1,
					workflowState: "in_progress",
					occurrenceCount: 10,
				})

				yield* errors.runTick
				const opened = yield* loadIssuesByFingerprint(BUMPED)
				assert.deepStrictEqual(
					Arr.map(opened, (issue) => [issue.workflowState, issue.occurrenceCount]),
					[["triage", 4]],
				)
				const strayId = opened[0]?.id ?? worked
				assert.strictEqual((yield* loadIssueById(worked)).occurrenceCount, 10)

				lineage = [{ fingerprintHash: BUMPED, previousFingerprintHash: SCAN_FINGERPRINT }]
				yield* TestClock.setTime(TICK_MS + 120_000)
				yield* errors.runTick

				const kept = yield* loadIssueById(worked)
				assert.isDefined(kept)
				// Its own 10, the stray issue's 4 and this tick's 4.
				assert.strictEqual(kept.occurrenceCount, 18)
				assert.strictEqual(kept.workflowState, "in_progress")
				assert.isNull(kept.archivedAt)
				const stray = yield* loadIssueById(strayId)
				assert.isDefined(stray)
				assert.strictEqual(stray.mergedIntoIssueId, worked)
				assert.strictEqual(stray.occurrenceCount, 4)
				assert.isNotNull(stray.archivedAt)
				// The stray issue's primary hash is now the worked issue's alias.
				const aliases = yield* database.execute((db) =>
					db.run(
						PG.from(ErrorIssueFingerprints)
							.select("fingerprintHash", "issueId", "source", "originIssueId")
							.where(($) => [$.orgId.eq(ORG)]),
					),
				)
				assert.deepStrictEqual(aliases, [
					{ fingerprintHash: BUMPED, issueId: worked, source: "merge", originIssueId: strayId },
				])
				assert.deepStrictEqual(
					Arr.map(yield* loadIncidentsForIssue(strayId), (incident) => incident.status),
					["resolved"],
				)
			}).pipe(
				Effect.provide(
					makeErrorsLayer(
						() => rows,
						undefined,
						undefined,
						undefined,
						undefined,
						() => lineage,
					),
				),
			)
		},
	)

	it.effect("an ignored issue stays ignored when the new hash opened an issue of its own first", () => {
		const BUMPED = "4444444444444444444"
		const rows = [scanRow({ fingerprintHash: BUMPED, count: 4 })]
		let lineage: ReadonlyArray<Record<string, unknown>> = []
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			const ignored = asIssueId(randomUUID())
			yield* seedIssue(ignored, {
				fingerprintHash: SCAN_FINGERPRINT,
				fingerprintVersion: FINGERPRINT_VERSION - 1,
				workflowState: "wontfix",
				occurrenceCount: 10,
			})

			yield* errors.runTick
			const strayId = (yield* loadIssuesByFingerprint(BUMPED))[0]?.id ?? ignored
			assert.notStrictEqual(strayId, ignored)

			lineage = [{ fingerprintHash: BUMPED, previousFingerprintHash: SCAN_FINGERPRINT }]
			yield* TestClock.setTime(TICK_MS + 120_000)
			yield* errors.runTick

			// A triage issue outranks an ignored one in a bump's fold, but not when it is the stray.
			const kept = yield* loadIssueById(ignored)
			assert.isDefined(kept)
			assert.strictEqual(kept.workflowState, "wontfix")
			assert.isNull(kept.mergedIntoIssueId)
			assert.strictEqual((yield* loadIssueById(strayId)).mergedIntoIssueId, ignored)
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => rows,
					undefined,
					undefined,
					undefined,
					undefined,
					() => lineage,
				),
			),
		)
	})

	it.effect("a tick after a cross-tick fold has settled only counts the new occurrences", () => {
		const BUMPED = "3333333333333333333"
		const OTHER_V3 = "4444444444444444444"
		const rows = [scanRow({ fingerprintHash: BUMPED, count: 2 })]
		let lineage: ReadonlyArray<Record<string, unknown>> = [
			{ fingerprintHash: BUMPED, previousFingerprintHash: SCAN_FINGERPRINT },
		]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			const first = asIssueId(randomUUID())
			const worked = asIssueId(randomUUID())
			yield* seedIssue(first, {
				fingerprintHash: SCAN_FINGERPRINT,
				fingerprintVersion: FINGERPRINT_VERSION - 1,
				occurrenceCount: 9,
			})
			yield* seedIssue(worked, {
				fingerprintHash: OTHER_V3,
				fingerprintVersion: FINGERPRINT_VERSION - 1,
				workflowState: "in_progress",
				occurrenceCount: 5,
			})
			const snapshot = Effect.gen(function* () {
				const aliases = yield* database.execute((db) =>
					db.run(
						PG.from(ErrorIssueFingerprints)
							.select()
							.where(($) => [$.orgId.eq(ORG)])
							.orderBy(["fingerprintHash", "asc"]),
					),
				)
				const merges = yield* database.execute((db) =>
					db.run(
						PG.from(ErrorIssueEvents)
							.select("id")
							.where(($) => [$.orgId.eq(ORG), $.type.eq("merge")])
							.orderBy(["id", "asc"]),
					),
				)
				return { aliases, merges, folded: yield* loadIssueById(first) }
			})

			yield* errors.runTick
			lineage = [...lineage, { fingerprintHash: BUMPED, previousFingerprintHash: OTHER_V3 }]
			yield* TestClock.setTime(TICK_MS + 120_000)
			yield* errors.runTick
			const settled = yield* snapshot
			assert.lengthOf(settled.aliases, 2)
			assert.lengthOf(settled.merges, 2)
			assert.strictEqual((yield* loadIssueById(worked)).occurrenceCount, 18)

			// The same lineage again: nothing left to fold, alias or record.
			yield* TestClock.setTime(TICK_MS + 240_000)
			yield* errors.runTick

			assert.deepStrictEqual(yield* snapshot, settled)
			const kept = yield* loadIssueById(worked)
			assert.isDefined(kept)
			assert.strictEqual(kept.occurrenceCount, 20)
			assert.isNull(kept.archivedAt)
			assert.lengthOf(yield* loadIssuesByFingerprint(BUMPED), 0)
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => rows,
					undefined,
					undefined,
					undefined,
					undefined,
					() => lineage,
				),
			),
		)
	})

	it.effect("a re-key onto an issue retention retired brings it back", () => {
		const BUMPED = "3333333333333333333"
		const rows = [scanRow({ fingerprintHash: BUMPED, count: 4 })]
		const lineage = [{ fingerprintHash: BUMPED, previousFingerprintHash: SCAN_FINGERPRINT }]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId, {
				fingerprintHash: SCAN_FINGERPRINT,
				fingerprintVersion: FINGERPRINT_VERSION - 1,
				workflowState: "todo",
				archivedAt: TICK_MS - 8 * DAY_MS,
			})

			yield* errors.runTick

			const issue = yield* loadIssueById(issueId)
			assert.isDefined(issue)
			assert.isNull(issue.archivedAt)
			assert.strictEqual(issue.workflowState, "todo")
			assert.strictEqual(issue.occurrenceCount, 4)
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => rows,
					undefined,
					undefined,
					undefined,
					undefined,
					() => lineage,
				),
			),
		)
	})

	it.effect("a bumped hash follows its old hash into the issue it was merged into", () => {
		const BUMPED = "3333333333333333333"
		const OWNER_FINGERPRINT = "2222222222222222222"
		const rows = [scanRow({ fingerprintHash: BUMPED, count: 2 })]
		const lineage = [{ fingerprintHash: BUMPED, previousFingerprintHash: SCAN_FINGERPRINT }]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			const owner = asIssueId(randomUUID())
			const mergedAway = asIssueId(randomUUID())
			yield* seedIssue(owner, { fingerprintHash: OWNER_FINGERPRINT })
			yield* seedIssue(mergedAway, {
				fingerprintHash: SCAN_FINGERPRINT,
				archivedAt: TICK_MS,
				mergedIntoIssueId: owner,
			})
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorIssueFingerprints).values({
						orgId: ORG,
						fingerprintHash: SCAN_FINGERPRINT,
						issueId: owner,
						source: "merge",
						originIssueId: mergedAway,
						createdAt: TICK_MS,
					}),
				),
			)

			yield* errors.runTick

			assert.strictEqual((yield* loadIssueById(owner)).occurrenceCount, 2)
			assert.strictEqual((yield* loadIssueById(mergedAway)).occurrenceCount, 0)
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => rows,
					undefined,
					undefined,
					undefined,
					undefined,
					() => lineage,
				),
			),
		)
	})

	it.effect("an issue's own occurrence keeps its fresh title when a merged-in hash comes after it", () => {
		const OWNER_FINGERPRINT = "2222222222222222222"
		// The owner's own row first, the merged-in hash after it: scan order is not guaranteed.
		const rows = [
			scanRow({
				fingerprintHash: OWNER_FINGERPRINT,
				count: 2,
				exceptionMessage: "upstream timed out after 30s",
			}),
			scanRow({ count: 3, serviceName: "billing-worker", exceptionType: "OtherError" }),
		]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(TICK_MS)
			const owner = asIssueId(randomUUID())
			yield* seedIssue(owner, { fingerprintHash: OWNER_FINGERPRINT, exceptionMessage: "stale message" })
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorIssueFingerprints).values({
						orgId: ORG,
						fingerprintHash: SCAN_FINGERPRINT,
						issueId: owner,
						source: "merge",
						createdAt: TICK_MS,
					}),
				),
			)

			yield* errors.runTick

			const updated = yield* loadIssueById(owner)
			assert.isDefined(updated)
			assert.strictEqual(updated.occurrenceCount, 5)
			assert.strictEqual(updated.exceptionMessage, "upstream timed out after 30s")
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect(
		"an occurrence from a pre-fix build leaves a done issue alone and opens no incident",
		() => {
			const rows = [scanRow()]
			return Effect.gen(function* () {
				const errors = yield* ErrorsService
				const actorService = yield* ErrorActorsService
				yield* TestClock.setTime(TICK_MS)
				yield* seedIssue(asIssueId(randomUUID()))
				yield* errors.runTick
				const issue = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
				assert.isDefined(issue)

				const actor = yield* actorService.ensureUserActor(ORG, USER)
				yield* errors.transitionIssue(ORG, actor.id, issue.id, "done")
				// Record the build the issue was fixed on, then backdate the fix so the
				// rollout grace window is not what keeps the issue closed.
				yield* setResolvedVersions(issue.id, ["1.2.3"])
				yield* backdateResolution(issue.id, TICK_MS - 3 * 60 * 60 * 1000)
				const incidentsBefore = yield* loadIncidentsForIssue(issue.id)
				const openBefore = Arr.filter(incidentsBefore, (i) => i.status === "open").length

				rows[0] = scanRow({ serviceVersions: ["1.2.3"] })
				yield* TestClock.setTime(TICK_MS + 120_000)
				const second = yield* errors.runTick

				// An old client still running the pre-fix build is not new work: the
				// issue stays fixed, and — the part that matters — no fresh incident,
				// notification, or investigation is raised off the back of it.
				const after = (yield* loadIssuesByFingerprint(SCAN_FINGERPRINT))[0]
				assert.isDefined(after)
				assert.strictEqual(after.workflowState, "done")
				assert.strictEqual(after.regressionCount, 0)
				assert.strictEqual(second.incidentsOpened, 0)
				assert.strictEqual(second.issuesTouched, 0)

				const incidentsAfter = yield* loadIncidentsForIssue(issue.id)
				assert.lengthOf(incidentsAfter, incidentsBefore.length)
				assert.strictEqual(Arr.filter(incidentsAfter, (i) => i.status === "open").length, openBefore)

				// The occurrence still happened, so the counters stay truthful.
				assert.isAbove(after.occurrenceCount, issue.occurrenceCount)
			}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
		},
		15_000,
	)

	it.effect("one batched window applies new, ongoing, regressed and snoozed fingerprints", () => {
		const ONGOING = "11111111111111111111"
		const REGRESSED = "2222222222222222222"
		const SNOOZED = "3333333333333333333"
		const FRESH = "4444444444444444444"
		let rows: ReadonlyArray<Record<string, unknown>> = [scanRow({ fingerprintHash: ONGOING, count: 3 })]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			// Makes the org discoverable; unrelated to the fingerprints under test.
			yield* seedIssue(asIssueId(randomUUID()), {
				fingerprintHash: "fp-anchor",
			})

			// ONGOING gets a real issue + open incident from a first tick.
			yield* errors.runTick
			const ongoing = (yield* loadIssuesByFingerprint(ONGOING))[0]
			assert.isDefined(ongoing)
			const openIncident = (yield* loadIncidentsForIssue(ongoing.id))[0]
			assert.isDefined(openIncident)
			assert.strictEqual(openIncident.status, "open")

			const regressedId = asIssueId(randomUUID())
			yield* seedIssue(regressedId, {
				fingerprintHash: REGRESSED,
				workflowState: "done",
				// Resolved well before this window, so the rollout grace has elapsed.
				resolvedAt: TICK_MS - 3 * 60 * 60 * 1000,
				occurrenceCount: 10,
				firstSeenAt: TICK_MS - 600_000,
				lastSeenAt: TICK_MS - 600_000,
			})
			const snoozedId = asIssueId(randomUUID())
			yield* seedIssue(snoozedId, {
				fingerprintHash: SNOOZED,
				workflowState: "wontfix",
				snoozeUntil: null,
				occurrenceCount: 7,
			})
			const snoozedBefore = (yield* loadIssuesByFingerprint(SNOOZED))[0]

			const secondMs = TICK_MS + 60_000
			const firstSeen = formatWarehouseDateTime(secondMs - 120_000)
			const lastSeen = formatWarehouseDateTime(secondMs - 61_000)
			rows = [
				scanRow({ fingerprintHash: ONGOING, count: 4, firstSeen, lastSeen }),
				scanRow({
					fingerprintHash: REGRESSED,
					count: 2,
					firstSeen,
					lastSeen,
				}),
				scanRow({ fingerprintHash: SNOOZED, count: 9, firstSeen, lastSeen }),
				scanRow({ fingerprintHash: FRESH, count: 6, firstSeen, lastSeen }),
			]
			yield* TestClock.setTime(secondMs)
			const result = yield* errors.runTick

			// The snoozed fingerprint is skipped, the other three are applied.
			assert.strictEqual(result.issuesTouched, 3)

			// Ongoing: counters accumulate, bounds widen, no second incident.
			const ongoingAfter = (yield* loadIssuesByFingerprint(ONGOING))[0]
			assert.isDefined(ongoingAfter)
			assert.strictEqual(ongoingAfter.occurrenceCount, 3 + 4)
			assert.strictEqual(ongoingAfter.firstSeenAt, ongoing.firstSeenAt)
			assert.isAbove(ongoingAfter.lastSeenAt, ongoing.lastSeenAt)
			const ongoingIncidents = yield* loadIncidentsForIssue(ongoing.id)
			assert.lengthOf(ongoingIncidents, 1)
			assert.strictEqual(ongoingIncidents[0]?.occurrenceCount, 3 + 4)
			assert.strictEqual(ongoingIncidents[0]?.status, "open")

			// Regressed: reopened, resolution cleared, both audit events written.
			const regressedAfter = (yield* loadIssuesByFingerprint(REGRESSED))[0]
			assert.isDefined(regressedAfter)
			assert.strictEqual(regressedAfter.workflowState, "regressed")
			assert.isNull(regressedAfter.resolvedAt)
			assert.strictEqual(regressedAfter.occurrenceCount, 12)
			const regressedEvents = yield* loadEventsForIssue(regressedId)
			assert.lengthOf(
				Arr.filter(regressedEvents, (e) => e.type === "regression"),
				1,
			)
			assert.lengthOf(
				Arr.filter(regressedEvents, (e) => e.type === "state_change" && e.fromState === "done"),
				1,
			)
			const regressedIncidents = yield* loadIncidentsForIssue(regressedId)
			assert.lengthOf(regressedIncidents, 1)
			assert.strictEqual(regressedIncidents[0]?.reason, "regression")

			// Snoozed: byte-identical to before the window ran.
			const snoozedAfter = (yield* loadIssuesByFingerprint(SNOOZED))[0]
			assert.deepStrictEqual(snoozedAfter, snoozedBefore)
			assert.lengthOf(yield* loadIncidentsForIssue(snoozedId), 0)

			// Fresh: created with a first_seen incident.
			const freshAfter = (yield* loadIssuesByFingerprint(FRESH))[0]
			assert.isDefined(freshAfter)
			assert.strictEqual(freshAfter.occurrenceCount, 6)
			assert.strictEqual(freshAfter.workflowState, "triage")
			const freshEvents = yield* loadEventsForIssue(freshAfter.id)
			assert.lengthOf(
				Arr.filter(freshEvents, (e) => e.type === "created"),
				1,
			)
			const freshIncidents = yield* loadIncidentsForIssue(freshAfter.id)
			assert.lengthOf(freshIncidents, 1)
			assert.strictEqual(freshIncidents[0]?.reason, "first_seen")

			assert.strictEqual(result.incidentsOpened, 2)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("expired leases are released and in_progress issues fall back to todo", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			yield* TestClock.setTime(TICK_MS)
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId)
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			// Default lease is 30 minutes; claiming moves triage -> in_progress.
			yield* errors.claimIssue(ORG, actor.id, issueId)

			yield* TestClock.setTime(TICK_MS + 35 * 60_000)
			const result = yield* errors.runTick
			assert.strictEqual(result.leasesExpired, 1)

			const database = yield* Database
			const rows = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select()
						.where(($) => [$.id.eq(issueId)]),
				),
			)
			assert.isNull(rows[0]?.leaseHolderActorId)
			assert.isNull(rows[0]?.leaseExpiresAt)
			assert.isNull(rows[0]?.claimedAt)
			assert.strictEqual(rows[0]?.workflowState, "todo")

			const events = yield* loadEventsForIssue(issueId)
			assert.lengthOf(
				Arr.filter(events, (e) => e.type === "lease_expired"),
				1,
			)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("the retention phase fires once an hour, not on the following minute", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService

			yield* TestClock.setTime(RETENTION_TICK_MS)
			assert.isTrue((yield* errors.runTick).retentionRan)

			// The alerting cron fires every minute while the scan window is two
			// minutes wide. Bucketing the phase on the window put this tick in the
			// same bucket as the one above, so retention ran twice an hour for every
			// org — the archived-issue purge was 35% of all database time.
			yield* TestClock.setTime(RETENTION_TICK_MS + 60_000)
			assert.isFalse((yield* errors.runTick).retentionRan)

			yield* TestClock.setTime(RETENTION_TICK_MS + 120_000)
			assert.isFalse((yield* errors.runTick).retentionRan)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("purging an issue hands the issues merged into it their fingerprints back", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(RETENTION_TICK_MS)
			const longAgo = RETENTION_TICK_MS - 120 * DAY_MS
			const kept = asIssueId(randomUUID())
			const merged = asIssueId(randomUUID())
			// The kept issue is past archived retention; the one merged into it is not yet.
			yield* seedIssue(kept, {
				fingerprintHash: "1111111111111111111",
				archivedAt: RETENTION_TICK_MS - 91 * DAY_MS,
				lastSeenAt: longAgo,
			})
			yield* seedIssue(merged, {
				fingerprintHash: "2222222222222222222",
				archivedAt: RETENTION_TICK_MS - DAY_MS,
				mergedIntoIssueId: kept,
			})
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorIssueFingerprints).values([
						{
							orgId: ORG,
							fingerprintHash: "2222222222222222222",
							issueId: kept,
							source: "merge",
							originIssueId: merged,
							createdAt: longAgo,
						},
						// A hash the merged issue had owned before it was merged.
						{
							orgId: ORG,
							fingerprintHash: "3333333333333333333",
							issueId: kept,
							source: "rekey",
							originIssueId: merged,
							createdAt: longAgo,
						},
					]),
				),
			)

			yield* errors.runTick

			assert.strictEqual((yield* loadIssueById(merged)).mergedIntoIssueId, null)
			const aliases = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueFingerprints)
						.select("fingerprintHash", "issueId", "originIssueId")
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			assert.deepStrictEqual(aliases, [
				{ fingerprintHash: "3333333333333333333", issueId: merged, originIssueId: null },
			])
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("the retention phase archives stale done issues and purges long-archived ones", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(RETENTION_TICK_MS)

			// Done + resolved 15 days ago (> 14-day resolved retention): archived.
			const archiveCandidate = asIssueId(randomUUID())
			yield* seedIssue(archiveCandidate, {
				workflowState: "done",
				resolvedAt: RETENTION_TICK_MS - 15 * DAY_MS,
			})

			// Archived 91 days ago (> 90-day archived retention): purged together
			// with its incidents, evaluator state, and audit events.
			const purgeCandidate = asIssueId(randomUUID())
			yield* seedIssue(purgeCandidate, {
				workflowState: "done",
				resolvedAt: RETENTION_TICK_MS - 120 * DAY_MS,
				archivedAt: RETENTION_TICK_MS - 91 * DAY_MS,
				lastSeenAt: RETENTION_TICK_MS - 120 * DAY_MS,
			})
			const seededAt = RETENTION_TICK_MS - 120 * DAY_MS
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorIssueEvents).values({
						id: asEventId(randomUUID()),
						orgId: ORG,
						issueId: purgeCandidate,
						actorId: null,
						type: "created",
						payloadJson: {},
						createdAt: seededAt,
					}),
				),
			)
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorIncidents).values({
						id: asIncidentId(randomUUID()),
						orgId: ORG,
						issueId: purgeCandidate,
						status: "resolved",
						reason: "first_seen",
						firstTriggeredAt: seededAt,
						lastTriggeredAt: seededAt,
						resolvedAt: seededAt,
						occurrenceCount: 1,
						createdAt: seededAt,
						updatedAt: seededAt,
					}),
				),
			)
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorIssueStates).values({
						orgId: ORG,
						issueId: purgeCandidate,
						lastObservedOccurrenceAt: seededAt,
						lastEvaluatedAt: seededAt,
						openIncidentId: null,
						updatedAt: seededAt,
					}),
				),
			)

			const result = yield* errors.runTick
			assert.isTrue(result.retentionRan)
			assert.strictEqual(result.issuesArchived, 1)
			assert.strictEqual(result.issuesDeleted, 1)

			const archivedRows = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select()
						.where(($) => [$.id.eq(archiveCandidate)]),
				),
			)
			assert.lengthOf(archivedRows, 1)
			assert.strictEqual(archivedRows[0]?.archivedAt, RETENTION_TICK_MS)

			const purgedIssues = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select()
						.where(($) => [$.id.eq(purgeCandidate)]),
				),
			)
			assert.lengthOf(purgedIssues, 0)
			assert.lengthOf(yield* loadIncidentsForIssue(purgeCandidate), 0)
			assert.lengthOf(yield* loadEventsForIssue(purgeCandidate), 0)
			const purgedStates = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueStates)
						.select()
						.where(($) => [$.issueId.eq(purgeCandidate)]),
				),
			)
			assert.lengthOf(purgedStates, 0)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	// No FK cascades: whatever retention does not delete by issue id stays forever.
	it.effect("purging an issue takes its pull requests, verifications and escalations with it", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(RETENTION_TICK_MS)
			const seededAt = RETENTION_TICK_MS - 120 * DAY_MS

			const purged = asIssueId(randomUUID())
			yield* seedIssue(purged, {
				workflowState: "done",
				resolvedAt: seededAt,
				archivedAt: RETENTION_TICK_MS - 91 * DAY_MS,
				lastSeenAt: seededAt,
			})
			// Still live, so its own link must survive the purge of the other issue.
			const kept = asIssueId(randomUUID())
			yield* seedIssue(kept, { workflowState: "in_review" })

			const linkOf = (issueId: ErrorIssueId, number: number) => ({
				id: asPullRequestId(randomUUID()),
				orgId: ORG,
				issueId,
				provider: "github" as const,
				repoFullName: "MapleTechLabs/maple",
				number,
				url: `https://github.com/MapleTechLabs/maple/pull/${number}`,
				linkSource: "agent" as const,
				createdAt: seededAt,
				updatedAt: seededAt,
			})
			const purgedLink = linkOf(purged, 612)
			yield* database.execute((db) =>
				db.run(PG.insertInto(ErrorIssuePullRequests).values([purgedLink, linkOf(kept, 613)])),
			)
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorIssueVerifications).values({
						id: asVerificationId(randomUUID()),
						orgId: ORG,
						issueId: purged,
						pullRequestId: purgedLink.id,
						status: "verified",
						mergedAt: seededAt,
						verifyAfter: seededAt + DAY_MS,
						createdAt: seededAt,
						updatedAt: seededAt,
					}),
				),
			)
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(IssueEscalations).values({
						id: asEscalationId(randomUUID()),
						orgId: ORG,
						issueId: purged,
						severity: "high",
						source: "ai",
						reason: "severity_set",
						status: "sent",
						dedupeKey: `esc:${ORG}:${purged}:high`,
						createdAt: seededAt,
					}),
				),
			)

			assert.strictEqual((yield* errors.runTick).issuesDeleted, 1)

			const links = yield* database.execute((db) =>
				db.run(PG.from(ErrorIssuePullRequests).select("issueId")),
			)
			assert.deepStrictEqual(
				Arr.map(links, (row) => row.issueId),
				[kept],
			)
			assert.lengthOf(
				yield* database.execute((db) => db.run(PG.from(ErrorIssueVerifications).select("id"))),
				0,
			)
			assert.lengthOf(
				yield* database.execute((db) => db.run(PG.from(IssueEscalations).select("id"))),
				0,
			)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("the retention phase prunes notification deliveries that settled over 30 days ago", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(RETENTION_TICK_MS)
			// Retention runs per org with issue state, so the org needs an issue.
			yield* seedIssue(asIssueId(randomUUID()), { workflowState: "in_review" })

			const delivery = (key: string, status: "success" | "failed" | "queued", settledAt: number) => ({
				id: randomUUID(),
				orgId: ORG,
				destinationId: asDestinationId("7d31c9e1-0000-4000-8000-000000000001"),
				deliveryKey: key,
				payloadJson: {},
				status,
				attemptCount: 1,
				// Never due, so the outbox drain in the same tick leaves the row alone.
				scheduledAt: RETENTION_TICK_MS + DAY_MS,
				claimedAt: null,
				claimExpiresAt: null,
				claimedBy: null,
				attemptedAt: settledAt,
				errorMessage: null,
				createdAt: settledAt,
				updatedAt: settledAt,
			})
			const old = RETENTION_TICK_MS - 31 * DAY_MS
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorNotificationDeliveries).values([
						delivery("old-success", "success", old),
						delivery("old-failed", "failed", old),
						// Not terminal: still owed a delivery, however old.
						delivery("old-queued", "queued", old),
						delivery("recent-success", "success", RETENTION_TICK_MS - 29 * DAY_MS),
					]),
				),
			)

			assert.isTrue((yield* errors.runTick).retentionRan)

			const remaining = yield* database.execute((db) =>
				db.run(PG.from(ErrorNotificationDeliveries).select("deliveryKey")),
			)
			expect(new Set(Arr.map(remaining, (row) => row.deliveryKey))).toEqual(
				new Set(["old-queued", "recent-success"]),
			)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("one retention run prunes a bounded batch of deliveries and leaves the rest for the next", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(RETENTION_TICK_MS)
			yield* seedIssue(asIssueId(randomUUID()), { workflowState: "in_review" })

			const old = RETENTION_TICK_MS - 31 * DAY_MS
			const backlog = NOTIFICATION_DELIVERY_PRUNE_BATCH + 5
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorNotificationDeliveries).values(
						Arr.makeBy(backlog, (index) => ({
							id: randomUUID(),
							orgId: ORG,
							destinationId: asDestinationId("7d31c9e1-0000-4000-8000-000000000001"),
							deliveryKey: `backlog-${index}`,
							payloadJson: {},
							status: "success" as const,
							attemptCount: 1,
							scheduledAt: RETENTION_TICK_MS + DAY_MS,
							claimedAt: null,
							claimExpiresAt: null,
							claimedBy: null,
							attemptedAt: old,
							errorMessage: null,
							createdAt: old,
							updatedAt: old,
						})),
					),
				),
			)

			assert.isTrue((yield* errors.runTick).retentionRan)

			const remaining = yield* database.execute((db) =>
				db.run(PG.from(ErrorNotificationDeliveries).select("id")),
			)
			expect(remaining).toHaveLength(5)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("an archived fixed issue that old clients still hit is kept, not re-minted as new", () => {
		let rows: Array<Record<string, unknown>> = []
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(RETENTION_TICK_MS)
			// Fixed long ago and archived past the purge age, but a pre-fix build in the
			// wild still reports it: deleting it forgets the fix and the next old-client
			// occurrence would open a brand-new triage issue for a bug already fixed.
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId, {
				fingerprintHash: SCAN_FINGERPRINT,
				workflowState: "done",
				resolvedAt: RETENTION_TICK_MS - 120 * DAY_MS,
				resolvedVersionsJson: ["1.4.0"],
				archivedAt: RETENTION_TICK_MS - 91 * DAY_MS,
				lastSeenAt: RETENTION_TICK_MS - DAY_MS,
				occurrenceCount: 40,
			})

			const retention = yield* errors.runTick
			assert.isTrue(retention.retentionRan)
			assert.strictEqual(retention.issuesDeleted, 0)

			rows = [scanRow({ serviceVersions: ["1.4.0"] })]
			yield* TestClock.setTime(TICK_MS)
			yield* errors.runTick

			const issues = yield* loadIssuesByFingerprint(SCAN_FINGERPRINT)
			assert.lengthOf(issues, 1)
			assert.strictEqual(issues[0]?.id, issueId)
			assert.strictEqual(issues[0]?.workflowState, "done")
			assert.strictEqual(issues[0]?.occurrenceCount, 43)
			const candidates = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorFingerprintCandidates)
						.select()
						.where(($) => [$.fingerprintHash.eq(SCAN_FINGERPRINT)]),
				),
			)
			assert.lengthOf(candidates, 0)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("the retention phase forgets a candidate quiet for a week and keeps a recent one", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const database = yield* Database
			yield* TestClock.setTime(RETENTION_TICK_MS)
			yield* seedIssue(asIssueId(randomUUID()))
			const candidate = (fingerprintHash: string, lastSeenAt: number) => ({
				orgId: ORG,
				fingerprintHash,
				serviceName: "checkout-api",
				exceptionType: "TimeoutError",
				exceptionMessage: "upstream timed out",
				errorLabel: "TimeoutError",
				topFrame: "",
				serviceVersionsJson: [],
				occurrenceCount: 2,
				firstSeenAt: lastSeenAt,
				lastSeenAt,
				updatedAt: lastSeenAt,
			})
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorFingerprintCandidates).values([
						candidate(
							"11111111111111111111",
							RETENTION_TICK_MS - CANDIDATE_RETENTION_MS - 60_000,
						),
						candidate("2222222222222222222", RETENTION_TICK_MS - CANDIDATE_RETENTION_MS + 60_000),
					]),
				),
			)

			assert.isTrue((yield* errors.runTick).retentionRan)

			const left = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorFingerprintCandidates)
						.select("fingerprintHash")
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			assert.deepStrictEqual(
				Arr.map(left, (row) => row.fingerprintHash),
				["2222222222222222222"],
			)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("a duplicated scan row keeps every build it carried for the regression check", () => {
		// Duplicates are merged before the batched write; the merge must union the
		// build sets, or a new build in one copy is hidden behind an old one.
		const rows = [
			scanRow({ count: 1, serviceVersions: ["2.0.0"] }),
			scanRow({ count: 1, serviceVersions: ["1.4.0"] }),
		]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId, {
				fingerprintHash: SCAN_FINGERPRINT,
				workflowState: "done",
				resolvedAt: TICK_MS - 20 * DAY_MS,
				resolvedVersionsJson: ["1.4.0"],
			})

			yield* errors.runTick

			const issue = yield* loadIssueById(issueId)
			assert.isDefined(issue)
			assert.strictEqual(issue.workflowState, "regressed")
			assert.sameMembers([...issue.seenVersionsJson], ["2.0.0", "1.4.0"])
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("the retention phase retires a quiet issue left on an older fingerprint version", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(RETENTION_TICK_MS)
			const quiet = asIssueId(randomUUID())
			const live = asIssueId(randomUUID())
			const current = asIssueId(randomUUID())
			yield* seedIssue(quiet, {
				fingerprintVersion: FINGERPRINT_VERSION - 1,
				lastSeenAt: RETENTION_TICK_MS - 8 * DAY_MS,
			})
			// Seen within the grace window: the tick re-keys it onto its new hash.
			yield* seedIssue(live, {
				fingerprintVersion: FINGERPRINT_VERSION - 1,
				lastSeenAt: RETENTION_TICK_MS - DAY_MS,
			})
			yield* seedIssue(current, { fingerprintVersion: FINGERPRINT_VERSION })

			const result = yield* errors.runTick

			assert.strictEqual(result.issuesArchived, 1)
			assert.strictEqual((yield* loadIssueById(quiet)).archivedAt, RETENTION_TICK_MS)
			assert.isNull((yield* loadIssueById(live)).archivedAt)
			assert.isNull((yield* loadIssueById(current)).archivedAt)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("an archived open issue that occurs again comes back with its state intact", () => {
		const rows = [scanRow()]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			// Archived by a fingerprint bump while its old hash was still live: a
			// self-hosted warehouse that has not applied the new view, or a deploy gap.
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId, {
				fingerprintHash: SCAN_FINGERPRINT,
				fingerprintVersion: FINGERPRINT_VERSION - 1,
				workflowState: "in_progress",
				priority: 1,
				archivedAt: TICK_MS - DAY_MS,
			})

			yield* errors.runTick

			const issue = yield* loadIssueById(issueId)
			assert.isDefined(issue)
			assert.isNull(issue.archivedAt)
			assert.strictEqual(issue.workflowState, "in_progress")
			assert.strictEqual(issue.priority, 1)
			// Restamped, so the version sweep does not archive it again.
			assert.strictEqual(issue.fingerprintVersion, FINGERPRINT_VERSION)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("an occurrence never brings a merged-away issue back", () => {
		// The hash is still the merged issue's primary with no alias yet: a tick that read
		// the aliases before a merge committed. It must not reappear in the list.
		const rows = [scanRow()]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			const owner = asIssueId(randomUUID())
			const mergedAway = asIssueId(randomUUID())
			yield* seedIssue(owner, { fingerprintHash: "2222222222222222222" })
			yield* seedIssue(mergedAway, {
				fingerprintHash: SCAN_FINGERPRINT,
				archivedAt: TICK_MS - 1_000,
				mergedIntoIssueId: owner,
			})

			yield* errors.runTick

			assert.strictEqual((yield* loadIssueById(mergedAway)).archivedAt, TICK_MS - 1_000)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("a regression on an archived resolved issue reopens it where it can be seen", () => {
		const rows = [scanRow()]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId, {
				fingerprintHash: SCAN_FINGERPRINT,
				fingerprintVersion: FINGERPRINT_VERSION,
				workflowState: "done",
				resolvedAt: TICK_MS - 20 * DAY_MS,
				archivedAt: TICK_MS - 6 * DAY_MS,
			})

			yield* errors.runTick

			const issue = yield* loadIssueById(issueId)
			assert.isDefined(issue)
			assert.strictEqual(issue.workflowState, "regressed")
			assert.isNull(issue.archivedAt)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("an archived resolved issue stays archived for an occurrence from a pre-fix build", () => {
		const rows = [scanRow({ serviceVersions: ["1.4.0"] })]
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId, {
				fingerprintHash: SCAN_FINGERPRINT,
				fingerprintVersion: FINGERPRINT_VERSION,
				workflowState: "done",
				resolvedAt: TICK_MS - 20 * DAY_MS,
				resolvedVersionsJson: ["1.4.0"],
				archivedAt: TICK_MS - 6 * DAY_MS,
			})

			yield* errors.runTick

			const issue = yield* loadIssueById(issueId)
			assert.isDefined(issue)
			assert.strictEqual(issue.workflowState, "done")
			assert.strictEqual(issue.archivedAt, TICK_MS - 6 * DAY_MS)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})
})

// The stubs above answer discovery from the rows the scan returns and give the
// recovery lookup one fixed answer. Here the warehouse holds error events and
// answers discovery, the scan and the lookup from them by each query's own
// bounds. Discovery can also be pinned to disagree with them, and any warehouse
// call or Postgres statement can be made to fail.

interface StoredError {
	readonly orgId: string
	/** Event time: the scan and the lookup see its minute, discovery the instant. */
	readonly atMs: number
	readonly fingerprint?: string
	readonly count?: number
}

interface WarehouseCall {
	readonly context: string
	readonly orgId: string
	readonly profile: string | undefined
	/** The query's `>=` and `<` time bounds; a side it does not bound is infinite. */
	readonly startMs: number
	readonly endMs: number
	readonly sql: string
}

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const minuteOf = (ms: number) => Math.floor(ms / MINUTE_MS) * MINUTE_MS
/** The tick's cutoff and an idle cursor's parking point, for a tick run at `nowMs`. */
const cutoffAt = (nowMs: number) => minuteOf(nowMs) - MINUTE_MS
const parkedAt = (nowMs: number) => cutoffAt(nowMs) - 5 * MINUTE_MS
const horizonAt = (nowMs: number) => cutoffAt(nowMs) - 6 * HOUR_MS

const timeBound = (sql: string, operator: ">=" | "<", unbounded: number) => {
	const match = new RegExp(`${operator} (toStartOfMinute\\(toDateTime\\()?'([\\d-]+ [\\d:]+)'`).exec(sql)
	const literal = match?.[2]
	if (literal === undefined) return unbounded
	const ms = parseWarehouseDateTime(literal)
	return match?.[1] === undefined ? ms : Math.floor(ms / 60_000) * 60_000
}

const LOOKUP = "errorTickFirstErrorMinute"
const SCAN = "errorIssuesScan"
const DISCOVERY = "errorActiveOrgsDiscovery"

const makeIdleTickHarness = (
	opts: {
		/** What the warehouse holds. A test adds to it between ticks. */
		readonly errors?: Array<StoredError>
		/** Discovery's answer, when it must differ from what the stored errors imply. */
		readonly activeOrgs?: () => ReadonlyArray<string>
		/** Runs before a warehouse call is answered; its failure is the call's failure. */
		readonly onWarehouseCall?: (
			call: WarehouseCall,
		) => Effect.Effect<void, WarehouseQueryError | WarehouseAuthError>
		/** Postgres statements to reject, by their text. */
		readonly rejectSql?: (sql: string) => boolean
		readonly dispatcher?: (typeof NotificationDispatcher)["Service"]
		readonly startParams?: ReadonlyArray<string>
	} = {},
) => {
	const db = createTestDb(createdDbs, opts.startParams)
	const runStatement = db.pglite.query.bind(db.pglite)
	db.pglite.query = function (...args: Parameters<typeof runStatement>) {
		return opts.rejectSql?.(args[0])
			? Promise.reject(new Error("statement rejected"))
			: runStatement(...args)
	} as typeof db.pglite.query

	const errors = opts.errors ?? []
	const calls: Array<WarehouseCall> = []
	const cache = makeMemoryBackend()
	const cachedUnder = new Map<string, Set<string>>()
	const edgeBackend: ReturnType<typeof makeMemoryBackend> = {
		...cache,
		put: (bucket, key, value, ttlSeconds, nowMs) => {
			cachedUnder.set(key, (cachedUnder.get(key) ?? new Set()).add(bucket))
			return cache.put(bucket, key, value, ttlSeconds, nowMs)
		},
	}

	const rowsFor = (call: WarehouseCall) => {
		if (call.context === DISCOVERY) {
			const active =
				opts.activeOrgs?.() ??
				Arr.map(
					Arr.filter(errors, (error) => error.atMs >= call.startMs),
					(error) => error.orgId,
				)
			return Arr.map([...new Set(active)], (orgId) => ({ orgId }))
		}
		const stored = Arr.filter(
			errors,
			(error) =>
				error.orgId === call.orgId &&
				minuteOf(error.atMs) >= call.startMs &&
				minuteOf(error.atMs) < call.endMs,
		)
		if (call.context === LOOKUP) {
			return stored.length === 0
				? []
				: [
						{
							minute: formatWarehouseDateTime(
								Math.min(...Arr.map(stored, (error) => minuteOf(error.atMs))),
							),
						},
					]
		}
		if (call.context !== SCAN) return []
		const byFingerprint = new Map<string, Array<StoredError>>()
		for (const error of stored) {
			const fingerprint = error.fingerprint ?? SCAN_FINGERPRINT
			byFingerprint.set(fingerprint, [...(byFingerprint.get(fingerprint) ?? []), error])
		}
		return Arr.map([...byFingerprint], ([fingerprintHash, group]) =>
			scanRow({
				fingerprintHash,
				count: Arr.reduce(group, 0, (total, error) => total + (error.count ?? 1)),
				firstSeen: formatWarehouseDateTime(Math.min(...Arr.map(group, (error) => error.atMs))),
				lastSeen: formatWarehouseDateTime(Math.max(...Arr.map(group, (error) => error.atMs))),
			}),
		)
	}

	const answer: FakeCompiledQueryHandler<WarehouseQueryError | WarehouseAuthError> = (
		tenant,
		compiled,
		options,
	) =>
		Effect.suspend(() => {
			const query = compiledQueryOf(compiled)
			const call: WarehouseCall = {
				context: options?.context ?? "",
				orgId: tenant.orgId,
				profile: options?.profile,
				startMs: timeBound(query.sql, ">=", Number.NEGATIVE_INFINITY),
				endMs: timeBound(query.sql, "<", Number.POSITIVE_INFINITY),
				sql: query.sql,
			}
			calls.push(call)
			return (opts.onWarehouseCall?.(call) ?? Effect.void).pipe(
				// Answered after the hook, which may have changed what the warehouse holds.
				Effect.andThen(Effect.suspend(() => Effect.orDie(query.decodeRows(rowsFor(call))))),
			)
		})

	const warehouse: WarehouseQueryServiceApi = makeWarehouseServiceStub({
		query: () => Effect.die(new Error("unexpected warehouse query")),
		rawSqlQuery: () => Effect.succeed([]),
		crossOrgQuery: (tenant, compiled, options) =>
			Effect.flatMap(resolveCompiledQuery(compiled), (query) => answer(tenant, query, options)),
		compiledQuery: fakeCompiledQuery(answer),
		compiledQueryFirst: () => Effect.die(new Error("unexpected warehouse query")),
		ingest: () => Effect.void,
		asExecutor: () => {
			throw new Error("asExecutor is not supported by this test stub")
		},
	})

	return {
		// No early promotion here: these tests are about the cursor, and an issue
		// would make the org active and scanned every tick.
		layer: makeTickLayerOver(db, warehouse, {
			edgeBackend,
			...(opts.dispatcher === undefined ? {} : { dispatcher: opts.dispatcher }),
			earlyPromotionsPerDay: 0,
		}),
		db,
		errors,
		edgeBackend,
		/** Park the org the way an alerting tick does when its warehouse rejects queries. */
		quarantine: (orgId: OrgId) =>
			Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
				quarantineOrgWarehouse(makeEdgeCacheService(edgeBackend), orgId, nowMs),
			),
		/** Drop whatever the service cached under a key, e.g. an org's quarantine. */
		forgetCached: (key: string) =>
			Effect.forEach([...(cachedUnder.get(key) ?? [])], (bucket) => cache.delete(bucket, key), {
				discard: true,
			}),
		callsTo: (context: string, orgId?: string) =>
			Arr.filter(
				calls,
				(call) => call.context === context && (orgId === undefined || call.orgId === orgId),
			),
	}
}

type TickStateSeed = Partial<PG.InsertRowOf<typeof ErrorTickStates>> & {
	readonly orgId: OrgId
	readonly cursorMs: number
}

/** Orgs known through an ingest key only, each with a cursor row. */
const seedIdleOrgs = (seeds: ReadonlyArray<TickStateSeed>) =>
	Effect.gen(function* () {
		const database = yield* Database
		yield* seedIngestKeys(Arr.map(seeds, (seed) => seed.orgId))
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(ErrorTickStates).values(
					Arr.map(seeds, ({ cursorMs, ...row }) => ({
						processedThrough: cursorMs,
						bootstrapCompleted: true,
						updatedAt: cursorMs,
						...row,
					})),
				),
			),
		)
	})

const tickStates = Effect.gen(function* () {
	const database = yield* Database
	const rows = yield* database.execute((db) => db.run(PG.from(ErrorTickStates).select()))
	return new Map(Arr.map(rows, (row) => [row.orgId, row]))
})

const cursorOf = (orgId: OrgId) => Effect.map(tickStates, (states) => states.get(orgId)?.processedThrough)

const tickAt = (nowMs: number) =>
	Effect.gen(function* () {
		const errors = yield* ErrorsService
		yield* TestClock.setTime(nowMs)
		return yield* errors.runTick
	})

const issuesOf = (orgId: OrgId) =>
	Effect.gen(function* () {
		const database = yield* Database
		return yield* database.execute((db) =>
			db.run(
				PG.from(ErrorIssues)
					.select()
					.where(($) => [$.orgId.eq(orgId)]),
			),
		)
	})

const candidatesOf = (orgId: OrgId) =>
	Effect.gen(function* () {
		const database = yield* Database
		return yield* database.execute((db) =>
			db.run(
				PG.from(ErrorFingerprintCandidates)
					.select()
					.where(($) => [$.orgId.eq(orgId)]),
			),
		)
	})

describe("ErrorsService.runTick idle cursors", () => {
	const T = TICK_MS
	const IDLE = asOrgId("org_idle")
	const OTHER = asOrgId("org_idle_other")
	/** Distinct fingerprints, in the decimal UInt64 form the warehouse returns. */
	const fingerprint = (n: number) => `100000000000000000${n}`

	const isTrailingCursorRead = (sql: string) =>
		Str.startsWith("SELECT")(sql) &&
		Str.includes('"processed_through" AS "processedThrough"')(sql) &&
		Str.includes('"processed_through" <=')(sql)
	const isIdleCursorMove = (sql: string) =>
		Str.startsWith('UPDATE "error_tick_states" SET "processed_through"')(sql) &&
		Str.includes("SKIP LOCKED")(sql)

	it.effect("parks a cursor only once it trails the parking point by a full window, with no lookup", () => {
		const h = makeIdleTickHarness()
		const AT_CUTOFF = asOrgId("org_at_cutoff")
		const AT_PARK = asOrgId("org_at_park")
		const SHORT = asOrgId("org_short_of_a_window")
		const FULL_WINDOW = asOrgId("org_a_full_window_behind")
		const WINDOW_START = asOrgId("org_at_discovery_window_start")
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([
				{ orgId: AT_CUTOFF, cursorMs: cutoffAt(T) },
				{ orgId: AT_PARK, cursorMs: parkedAt(T) },
				{ orgId: SHORT, cursorMs: parkedAt(T) - 4 * MINUTE_MS },
				{ orgId: FULL_WINDOW, cursorMs: parkedAt(T) - 5 * MINUTE_MS },
				{ orgId: WINDOW_START, cursorMs: T - 15 * MINUTE_MS },
			])

			const result = yield* tickAt(T)

			assert.strictEqual(yield* cursorOf(AT_CUTOFF), cutoffAt(T))
			assert.strictEqual(yield* cursorOf(AT_PARK), parkedAt(T))
			assert.strictEqual(yield* cursorOf(SHORT), parkedAt(T) - 4 * MINUTE_MS)
			assert.strictEqual(yield* cursorOf(FULL_WINDOW), parkedAt(T))
			assert.strictEqual(yield* cursorOf(WINDOW_START), parkedAt(T))
			assert.lengthOf(h.callsTo(LOOKUP), 0)
			assert.lengthOf(h.callsTo(SCAN), 0)
			assert.strictEqual(result.orgsProcessed, 0)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("looks up a cursor older than the discovery window, from the cursor to the cutoff", () => {
		const h = makeIdleTickHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: T - 16 * MINUTE_MS }])

			yield* tickAt(T)

			const lookups = h.callsTo(LOOKUP)
			assert.lengthOf(lookups, 1)
			assert.strictEqual(lookups[0]?.orgId, IDLE)
			assert.strictEqual(lookups[0]?.startMs, T - 16 * MINUTE_MS)
			assert.strictEqual(lookups[0]?.endMs, cutoffAt(T))
			assert.strictEqual(lookups[0]?.profile, "discovery")
			assert.strictEqual(yield* cursorOf(IDLE), parkedAt(T))
			assert.lengthOf(h.callsTo(SCAN), 0)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect(
		"off the minute, an error in the discovery window's first minute is scanned, not parked over",
		() => {
			// Discovery floors its start to the minute: at T+30s it opens at T-15:00, not
			// T-14:30, so an error at T-14:50 is found even though it is more than 15
			// minutes before the clock, and its minute is scanned from the cursor.
			const now = T + 30_000
			const h = makeIdleTickHarness({
				errors: [{ orgId: IDLE, atMs: T - 15 * MINUTE_MS + 10_000 }],
			})
			return Effect.gen(function* () {
				yield* TestClock.setTime(now)
				yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: T - 15 * MINUTE_MS }])

				yield* tickAt(now)

				assert.strictEqual(h.callsTo(DISCOVERY)[0]?.startMs, T - 15 * MINUTE_MS)
				assert.deepStrictEqual(
					Arr.map(h.callsTo(SCAN, IDLE), (call) => [call.startMs, call.endMs]),
					[[T - 15 * MINUTE_MS, T - 10 * MINUTE_MS]],
				)
				assert.lengthOf(yield* candidatesOf(IDLE), 1)
				assert.strictEqual(yield* cursorOf(IDLE), T - 10 * MINUTE_MS)
			}).pipe(Effect.provide(h.layer))
		},
	)

	it.effect("recovers errors back to the six-hour horizon and none before it", () => {
		const horizon = horizonAt(T)
		const AT_HORIZON = asOrgId("org_cursor_at_horizon")
		const OLDER_QUIET = asOrgId("org_older_error_before_horizon")
		const OLDER_ERRORING = asOrgId("org_older_error_inside_horizon")
		const h = makeIdleTickHarness({
			errors: [
				{ orgId: AT_HORIZON, atMs: horizon + 20_000 },
				{ orgId: OLDER_QUIET, atMs: horizon - MINUTE_MS },
				{ orgId: OLDER_ERRORING, atMs: horizon - MINUTE_MS },
				{ orgId: OLDER_ERRORING, atMs: horizon + 10 * MINUTE_MS },
			],
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([
				{ orgId: AT_HORIZON, cursorMs: horizon },
				{ orgId: OLDER_QUIET, cursorMs: horizon - DAY_MS },
				{ orgId: OLDER_ERRORING, cursorMs: horizon - DAY_MS },
			])

			yield* tickAt(T)

			assert.strictEqual(h.callsTo(LOOKUP, AT_HORIZON)[0]?.startMs, horizon)
			assert.strictEqual(yield* cursorOf(AT_HORIZON), horizon + 5 * MINUTE_MS)
			assert.lengthOf(yield* candidatesOf(AT_HORIZON), 1)

			// Older than the horizon: read from the horizon on, so the error a minute
			// before it is the accepted loss and the cursor is parked unscanned.
			assert.strictEqual(h.callsTo(LOOKUP, OLDER_QUIET)[0]?.startMs, horizon)
			assert.lengthOf(h.callsTo(SCAN, OLDER_QUIET), 0)
			assert.strictEqual(yield* cursorOf(OLDER_QUIET), parkedAt(T))

			assert.deepStrictEqual(
				Arr.map(h.callsTo(SCAN, OLDER_ERRORING), (call) => call.startMs),
				[horizon + 10 * MINUTE_MS],
			)
			assert.lengthOf(yield* candidatesOf(OLDER_ERRORING), 1)
			assert.strictEqual(yield* cursorOf(OLDER_ERRORING), horizon + 15 * MINUTE_MS)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("an error in the cursor's own minute is scanned from the cursor", () => {
		const cursorMs = T - 3 * HOUR_MS
		const h = makeIdleTickHarness({ errors: [{ orgId: IDLE, atMs: cursorMs + 20_000 }] })
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([{ orgId: IDLE, cursorMs }])

			const result = yield* tickAt(T)

			assert.strictEqual(result.orgsProcessed, 1)
			assert.deepStrictEqual(
				Arr.map(h.callsTo(SCAN, IDLE), (call) => [call.startMs, call.endMs]),
				[[cursorMs, cursorMs + 5 * MINUTE_MS]],
			)
			assert.lengthOf(yield* candidatesOf(IDLE), 1)
			assert.strictEqual(yield* cursorOf(IDLE), cursorMs + 5 * MINUTE_MS)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect(
		"an error minute found inside the discovery window is scanned up to the cutoff, not past it",
		() => {
			// Discovery is pinned to "nobody": the lookup sees a minute discovery missed.
			const h = makeIdleTickHarness({
				errors: [{ orgId: IDLE, atMs: T - 3 * MINUTE_MS }],
				activeOrgs: () => [],
			})
			return Effect.gen(function* () {
				yield* TestClock.setTime(T)
				yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: T - 3 * HOUR_MS }])

				yield* tickAt(T)

				assert.deepStrictEqual(
					Arr.map(h.callsTo(SCAN, IDLE), (call) => [call.startMs, call.endMs]),
					[[T - 3 * MINUTE_MS, cutoffAt(T)]],
				)
				assert.lengthOf(yield* candidatesOf(IDLE), 1)
				assert.strictEqual(yield* cursorOf(IDLE), cutoffAt(T))
			}).pipe(Effect.provide(h.layer))
		},
	)

	it.effect("an idle org hops from error to error, each one scanned, then parks", () => {
		const first = T - 3 * HOUR_MS
		const second = T - 2 * HOUR_MS
		const h = makeIdleTickHarness({
			errors: [
				{ orgId: IDLE, atMs: first },
				{ orgId: IDLE, atMs: second },
			],
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: T - 4 * HOUR_MS }])

			yield* tickAt(T)
			assert.strictEqual(yield* cursorOf(IDLE), first + 5 * MINUTE_MS)
			assert.strictEqual((yield* candidatesOf(IDLE))[0]?.occurrenceCount, 1)

			yield* tickAt(T + MINUTE_MS)
			assert.strictEqual(yield* cursorOf(IDLE), second + 5 * MINUTE_MS)
			assert.strictEqual((yield* candidatesOf(IDLE))[0]?.occurrenceCount, 2)

			yield* tickAt(T + 2 * MINUTE_MS)
			assert.strictEqual(yield* cursorOf(IDLE), parkedAt(T + 2 * MINUTE_MS))

			yield* tickAt(T + 3 * MINUTE_MS)
			assert.strictEqual(yield* cursorOf(IDLE), parkedAt(T + 2 * MINUTE_MS))

			assert.deepStrictEqual(
				Arr.map(h.callsTo(LOOKUP), (call) => call.startMs),
				[T - 4 * HOUR_MS, first + 5 * MINUTE_MS, second + 5 * MINUTE_MS],
			)
			assert.deepStrictEqual(
				Arr.map(h.callsTo(SCAN), (call) => call.startMs),
				[first, second],
			)
			assert.lengthOf(yield* issuesOf(IDLE), 0)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect(
		"a recovered window that promotes an issue leaves the org replaying the rest of its gap",
		() => {
			const first = T - 3 * HOUR_MS
			const h = makeIdleTickHarness({
				errors: [
					{ orgId: IDLE, atMs: first, count: 3, fingerprint: fingerprint(1) },
					{ orgId: IDLE, atMs: first + 12 * MINUTE_MS, count: 3, fingerprint: fingerprint(2) },
				],
			})
			return Effect.gen(function* () {
				yield* TestClock.setTime(T)
				yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: T - 4 * HOUR_MS }])

				const recovered = yield* tickAt(T)
				assert.strictEqual(recovered.issuesTouched, 1)
				assert.strictEqual(recovered.incidentsOpened, 1)
				assert.deepStrictEqual(
					Arr.map(yield* issuesOf(IDLE), (issue) => [issue.fingerprintHash, issue.occurrenceCount]),
					[[fingerprint(1), 3]],
				)

				// The org holds issue state now: scanned every tick, five minutes at a time.
				yield* tickAt(T + MINUTE_MS)
				assert.strictEqual(yield* cursorOf(IDLE), first + 10 * MINUTE_MS)
				yield* tickAt(T + 2 * MINUTE_MS)
				assert.strictEqual(yield* cursorOf(IDLE), first + 15 * MINUTE_MS)

				assert.lengthOf(h.callsTo(LOOKUP), 1)
				assert.sameMembers(
					Arr.map(yield* issuesOf(IDLE), (issue) => issue.fingerprintHash),
					[fingerprint(1), fingerprint(2)],
				)
			}).pipe(Effect.provide(h.layer))
		},
	)

	it.effect("an org that turns active mid-recovery replays from its cursor, then resumes hopping", () => {
		const first = T - 3 * HOUR_MS
		const last = T - HOUR_MS
		let active = false
		const h = makeIdleTickHarness({
			errors: [
				{ orgId: IDLE, atMs: first, fingerprint: fingerprint(1) },
				{ orgId: IDLE, atMs: first + 7 * MINUTE_MS, fingerprint: fingerprint(2) },
				{ orgId: IDLE, atMs: last, fingerprint: fingerprint(3) },
			],
			activeOrgs: () => (active ? [IDLE] : []),
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: T - 4 * HOUR_MS }])

			yield* tickAt(T)
			active = true
			yield* tickAt(T + MINUTE_MS)
			assert.strictEqual(yield* cursorOf(IDLE), first + 10 * MINUTE_MS)
			active = false
			yield* tickAt(T + 2 * MINUTE_MS)
			yield* tickAt(T + 3 * MINUTE_MS)

			assert.deepStrictEqual(
				Arr.map(h.callsTo(SCAN), (call) => call.startMs),
				[first, first + 5 * MINUTE_MS, last],
			)
			assert.deepStrictEqual(
				Arr.map(h.callsTo(LOOKUP), (call) => call.startMs),
				[T - 4 * HOUR_MS, first + 10 * MINUTE_MS, last + 5 * MINUTE_MS],
			)
			assert.sameMembers(
				Arr.map(yield* candidatesOf(IDLE), (candidate) => candidate.fingerprintHash),
				[fingerprint(1), fingerprint(2), fingerprint(3)],
			)
			assert.strictEqual(yield* cursorOf(IDLE), parkedAt(T + 3 * MINUTE_MS))
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("a recovered window whose scan fails is scanned again on the next tick", () => {
		const first = T - 3 * HOUR_MS
		let scanFails = true
		const h = makeIdleTickHarness({
			errors: [{ orgId: IDLE, atMs: first, count: 3 }],
			onWarehouseCall: (call) =>
				call.context === SCAN && scanFails
					? Effect.fail(new WarehouseQueryError({ message: "scan failed", pipeName: SCAN }))
					: Effect.void,
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: T - 4 * HOUR_MS }])

			const failed = yield* tickAt(T)
			assert.strictEqual(failed.issuesTouched, 0)
			const state = (yield* tickStates).get(IDLE)
			assert.strictEqual(state?.processedThrough, first)
			assert.isNull(state?.claimToken)

			scanFails = false
			yield* tickAt(T + MINUTE_MS)
			assert.deepStrictEqual(
				Arr.map(yield* issuesOf(IDLE), (issue) => issue.occurrenceCount),
				[3],
			)
			assert.strictEqual(yield* cursorOf(IDLE), first + 5 * MINUTE_MS)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("a recovering org that is quarantined waits at its cursor and resumes when released", () => {
		const first = T - 3 * HOUR_MS
		const second = T - 2 * HOUR_MS
		const h = makeIdleTickHarness({
			errors: [
				{ orgId: IDLE, atMs: first, fingerprint: fingerprint(1) },
				{ orgId: IDLE, atMs: second, fingerprint: fingerprint(2) },
			],
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: T - 4 * HOUR_MS }])

			yield* tickAt(T)
			yield* h.quarantine(IDLE)
			yield* tickAt(T + MINUTE_MS)
			assert.lengthOf(h.callsTo(LOOKUP), 1)
			assert.lengthOf(h.callsTo(SCAN), 1)
			assert.strictEqual(yield* cursorOf(IDLE), first + 5 * MINUTE_MS)

			yield* h.forgetCached(IDLE)
			yield* tickAt(T + 2 * MINUTE_MS)
			assert.sameMembers(
				Arr.map(yield* candidatesOf(IDLE), (candidate) => candidate.fingerprintHash),
				[fingerprint(1), fingerprint(2)],
			)
			assert.strictEqual(yield* cursorOf(IDLE), second + 5 * MINUTE_MS)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect(
		"a parked org costs no warehouse read tick after tick, and an outage's error is recovered",
		() => {
			const h = makeIdleTickHarness()
			return Effect.gen(function* () {
				yield* TestClock.setTime(T)
				yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: parkedAt(T) }])

				for (let minute = 0; minute < 12; minute++) {
					const now = T + minute * MINUTE_MS
					yield* tickAt(now)
					const cursorMs = (yield* cursorOf(IDLE)) ?? 0
					assert.isAtMost(cursorMs, parkedAt(now))
					assert.isAtLeast(cursorMs, parkedAt(now) - 4 * MINUTE_MS)
				}
				assert.lengthOf(h.callsTo(LOOKUP), 0)
				assert.lengthOf(h.callsTo(SCAN), 0)

				// No tick for 90 minutes; the org errors an hour in and is quiet again.
				const parkedBefore = yield* cursorOf(IDLE)
				const errorAtMs = T + 71 * MINUTE_MS + 5_000
				h.errors.push({ orgId: IDLE, atMs: errorAtMs, count: 3 })
				yield* tickAt(T + 101 * MINUTE_MS)

				assert.deepStrictEqual(
					Arr.map(h.callsTo(LOOKUP), (call) => call.startMs),
					[parkedBefore],
				)
				assert.lengthOf(yield* issuesOf(IDLE), 1)
				assert.strictEqual(yield* cursorOf(IDLE), minuteOf(errorAtMs) + 5 * MINUTE_MS)
			}).pipe(Effect.provide(h.layer))
		},
	)

	// A gap that leaves the cursor exactly at the start of the discovery window is
	// covered by discovery (the org turns active); a minute longer and it is the
	// lookup that finds the same error.
	for (const gap of [
		{ minutes: 9, lookups: 0 },
		{ minutes: 10, lookups: 1 },
	]) {
		it.effect(
			`an error right after the parked cursor is scanned when the tick resumes ${gap.minutes} minutes later`,
			() => {
				const h = makeIdleTickHarness()
				return Effect.gen(function* () {
					yield* TestClock.setTime(T)
					yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: parkedAt(T) }])
					yield* tickAt(T)

					h.errors.push({ orgId: IDLE, atMs: parkedAt(T) + 20_000 })
					yield* tickAt(T + gap.minutes * MINUTE_MS)

					assert.lengthOf(yield* candidatesOf(IDLE), 1)
					assert.lengthOf(h.callsTo(LOOKUP), gap.lookups)
					assert.strictEqual(yield* cursorOf(IDLE), parkedAt(T) + 5 * MINUTE_MS)
				}).pipe(Effect.provide(h.layer))
			},
		)
	}

	it.effect("an event that arrives late but inside the trail is scanned when the org returns", () => {
		const h = makeIdleTickHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: T - 12 * MINUTE_MS }])
			yield* tickAt(T)
			assert.strictEqual(yield* cursorOf(IDLE), parkedAt(T))

			// Two minutes on, an event stamped in the parked minute lands.
			h.errors.push({ orgId: IDLE, atMs: parkedAt(T) + 30_000 })
			yield* tickAt(T + 2 * MINUTE_MS)

			assert.lengthOf(yield* candidatesOf(IDLE), 1)
			assert.lengthOf(h.callsTo(LOOKUP), 0)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("an org holding issue state is replayed from a stale cursor, never parked or looked up", () => {
		const h = makeIdleTickHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIssue(asIssueId(randomUUID()))
			yield* seedIdleOrgs([{ orgId: ORG, cursorMs: T - 3 * HOUR_MS }])

			yield* tickAt(T)

			assert.strictEqual(yield* cursorOf(ORG), T - 3 * HOUR_MS + 5 * MINUTE_MS)
			assert.lengthOf(h.callsTo(LOOKUP), 0)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("a BYO-ClickHouse org is replayed from a stale cursor, never parked or looked up", () => {
		const h = makeIdleTickHarness({ activeOrgs: () => [] })
		return Effect.gen(function* () {
			const database = yield* Database
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: T - 3 * HOUR_MS }])
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(OrgClickHouseSettings).values({
						orgId: IDLE,
						chUrl: "https://clickhouse.example.test",
						chUser: "default",
						chDatabase: "default",
						syncStatus: "connected",
						createdAt: T,
						updatedAt: T,
						createdBy: "test",
						updatedBy: "test",
					}),
				),
			)

			yield* tickAt(T)

			assert.strictEqual(yield* cursorOf(IDLE), T - 3 * HOUR_MS + 5 * MINUTE_MS)
			assert.lengthOf(h.callsTo(LOOKUP), 0)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("nothing is moved or looked up when the BYO-ClickHouse org list cannot be read", () => {
		const h = makeIdleTickHarness({
			errors: [{ orgId: OTHER, atMs: T - 2 * HOUR_MS }],
			rejectSql: (sql) => Str.includes('FROM "org_clickhouse_settings"')(sql),
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([
				{ orgId: IDLE, cursorMs: T - 12 * MINUTE_MS },
				{ orgId: OTHER, cursorMs: T - 3 * HOUR_MS },
			])

			yield* tickAt(T)

			assert.strictEqual(yield* cursorOf(IDLE), T - 12 * MINUTE_MS)
			assert.strictEqual(yield* cursorOf(OTHER), T - 3 * HOUR_MS)
			assert.lengthOf(h.callsTo(LOOKUP), 0)
			assert.lengthOf(h.callsTo(SCAN), 0)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("a failed discovery moves nothing and looks nothing up, however stale the cursor", () => {
		const h = makeIdleTickHarness({
			errors: [{ orgId: IDLE, atMs: T - 2 * HOUR_MS }],
			onWarehouseCall: (call) =>
				call.context === DISCOVERY
					? Effect.fail(
							new WarehouseQueryError({ message: "discovery failed", pipeName: DISCOVERY }),
						)
					: Effect.void,
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: T - 3 * HOUR_MS }])

			yield* tickAt(T)

			assert.strictEqual(yield* cursorOf(IDLE), T - 3 * HOUR_MS)
			assert.lengthOf(h.callsTo(LOOKUP), 0)
			assert.lengthOf(h.callsTo(SCAN), 0)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("an idle org that was never scanned gets no cursor row and no lookup", () => {
		const h = makeIdleTickHarness()
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIngestKeys([IDLE])

			yield* tickAt(T)

			assert.strictEqual((yield* tickStates).size, 0)
			assert.lengthOf(h.callsTo(LOOKUP), 0)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("a cursor whose bootstrap never completed is recovered and bootstraps on its scan", () => {
		const first = T - 3 * HOUR_MS
		const h = makeIdleTickHarness({ errors: [{ orgId: IDLE, atMs: first, count: 3 }] })
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([
				{ orgId: IDLE, cursorMs: T - 4 * HOUR_MS, bootstrapCompleted: false },
				{ orgId: OTHER, cursorMs: T - 12 * MINUTE_MS, bootstrapCompleted: false },
			])

			yield* tickAt(T)

			const states = yield* tickStates
			assert.strictEqual(states.get(IDLE)?.processedThrough, first + 5 * MINUTE_MS)
			assert.isTrue(states.get(IDLE)?.bootstrapCompleted)
			assert.include(h.callsTo(SCAN, IDLE)[0]?.sql, "FROM error_events_by_time")
			assert.lengthOf(yield* issuesOf(IDLE), 1)
			// Parked without a scan, so its bootstrap is still to come.
			assert.strictEqual(states.get(OTHER)?.processedThrough, parkedAt(T))
			assert.isFalse(states.get(OTHER)?.bootstrapCompleted)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect(
		"a stale cursor under a live claim is left alone; once the claim lapses it is recovered",
		() => {
			const first = T - 3 * HOUR_MS
			const h = makeIdleTickHarness({ errors: [{ orgId: IDLE, atMs: first, count: 3 }] })
			return Effect.gen(function* () {
				yield* TestClock.setTime(T)
				yield* seedIdleOrgs([
					{
						orgId: IDLE,
						cursorMs: T - 4 * HOUR_MS,
						claimToken: "held",
						claimExpiresAt: T + MINUTE_MS,
					},
				])

				yield* tickAt(T)
				const held = (yield* tickStates).get(IDLE)
				assert.strictEqual(held?.processedThrough, T - 4 * HOUR_MS)
				assert.strictEqual(held?.claimToken, "held")
				assert.lengthOf(h.callsTo(LOOKUP), 0)
				assert.lengthOf(h.callsTo(SCAN), 0)

				yield* tickAt(T + 2 * MINUTE_MS)
				const released = (yield* tickStates).get(IDLE)
				assert.strictEqual(released?.processedThrough, first + 5 * MINUTE_MS)
				assert.isNull(released?.claimToken)
				assert.lengthOf(yield* issuesOf(IDLE), 1)
			}).pipe(Effect.provide(h.layer))
		},
	)

	it.effect(
		"an org another tick claims between the lookup and the move keeps its cursor and that claim",
		() => {
			const h = makeIdleTickHarness({
				errors: [{ orgId: IDLE, atMs: T - 3 * HOUR_MS, count: 3 }],
				onWarehouseCall: (call) =>
					call.context === LOOKUP
						? Effect.promise(() =>
								h.db.pglite.query(
									"update error_tick_states set claim_token = 'other-tick', claim_expires_at = $1 where org_id = $2",
									[DateTime.formatIso(DateTime.makeUnsafe(T + 5 * MINUTE_MS)), IDLE],
								),
							).pipe(Effect.asVoid)
						: Effect.void,
			})
			return Effect.gen(function* () {
				yield* TestClock.setTime(T)
				yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: T - 4 * HOUR_MS }])

				yield* tickAt(T)

				const state = (yield* tickStates).get(IDLE)
				assert.strictEqual(state?.processedThrough, T - 4 * HOUR_MS)
				assert.strictEqual(state?.claimToken, "other-tick")
				assert.lengthOf(h.callsTo(SCAN), 0)
			}).pipe(Effect.provide(h.layer))
		},
	)

	it.effect("a cursor another tick advanced between the lookup and the move is not pulled back", () => {
		const h = makeIdleTickHarness({
			errors: [{ orgId: IDLE, atMs: T - 3 * HOUR_MS, count: 3 }],
			onWarehouseCall: (call) =>
				call.context === LOOKUP
					? Effect.promise(() =>
							h.db.pglite.query("update error_tick_states set processed_through = $1", [
								DateTime.formatIso(DateTime.makeUnsafe(cutoffAt(T))),
							]),
						).pipe(Effect.asVoid)
					: Effect.void,
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([
				// One lookup finds an error, the other finds none and would park.
				{ orgId: IDLE, cursorMs: T - 4 * HOUR_MS },
				{ orgId: OTHER, cursorMs: T - 4 * HOUR_MS },
			])

			yield* tickAt(T)

			assert.strictEqual(yield* cursorOf(IDLE), cutoffAt(T))
			assert.strictEqual(yield* cursorOf(OTHER), cutoffAt(T))
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("two overlapping ticks recover an org's error once", () => {
		const first = T - 3 * HOUR_MS
		const h = makeIdleTickHarness({ errors: [{ orgId: IDLE, atMs: first, count: 3 }] })
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: T - 4 * HOUR_MS }])

			const results = yield* Effect.all([errors.runTick, errors.runTick], { concurrency: 2 })

			assert.strictEqual(
				Arr.reduce(results, 0, (total, result) => total + result.issuesTouched),
				1,
			)
			assert.deepStrictEqual(
				Arr.map(yield* issuesOf(IDLE), (issue) => issue.occurrenceCount),
				[3],
			)
			assert.isAtLeast((yield* cursorOf(IDLE)) ?? 0, first + 5 * MINUTE_MS)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect(
		"a cursor row locked by an open transaction is skipped without waiting, and moves once it is free",
		() => {
			// PGlite is a single backend, so the lock is held by a prepared transaction:
			// the stand-in for a slow apply that still has the row. A statement that
			// waited on it would never return here, and this test would hang.
			const first = T - 3 * HOUR_MS
			const LOCKED = asOrgId("org_locked_parkable")
			const LOCKED_STALE = asOrgId("org_locked_stale")
			const h = makeIdleTickHarness({
				errors: [{ orgId: LOCKED_STALE, atMs: first, count: 3 }],
				startParams: ["-c", "max_prepared_transactions=1"],
			})
			return Effect.gen(function* () {
				yield* TestClock.setTime(T)
				yield* seedIdleOrgs([
					{
						orgId: LOCKED,
						cursorMs: T - 12 * MINUTE_MS,
						claimToken: "lapsed",
						claimExpiresAt: T - MINUTE_MS,
					},
					{ orgId: LOCKED_STALE, cursorMs: T - 4 * HOUR_MS },
					{ orgId: IDLE, cursorMs: T - 12 * MINUTE_MS },
				])
				yield* Effect.promise(() =>
					h.db.pglite.exec(
						`begin; select 1 from error_tick_states where org_id in ('${LOCKED}', '${LOCKED_STALE}') for update; prepare transaction 'open_apply'`,
					),
				)

				yield* tickAt(T)

				const locked = yield* tickStates
				assert.strictEqual(locked.get(IDLE)?.processedThrough, parkedAt(T))
				assert.strictEqual(locked.get(LOCKED)?.processedThrough, T - 12 * MINUTE_MS)
				assert.strictEqual(locked.get(LOCKED)?.claimToken, "lapsed")
				assert.strictEqual(locked.get(LOCKED_STALE)?.processedThrough, T - 4 * HOUR_MS)
				assert.lengthOf(h.callsTo(SCAN), 0)

				yield* Effect.promise(() => h.db.pglite.exec("rollback prepared 'open_apply'"))
				yield* tickAt(T + MINUTE_MS)

				const freed = yield* tickStates
				assert.strictEqual(freed.get(LOCKED)?.processedThrough, parkedAt(T + MINUTE_MS))
				assert.isNull(freed.get(LOCKED)?.claimToken)
				assert.strictEqual(freed.get(LOCKED_STALE)?.processedThrough, first + 5 * MINUTE_MS)
				assert.lengthOf(yield* issuesOf(LOCKED_STALE), 1)
			}).pipe(Effect.provide(h.layer))
		},
	)

	it.effect(
		"looks up at most 40 stale cursors a tick, four at a time, most recent first, the rest on the next",
		() => {
			let inFlight = 0
			let peak = 0
			const h = makeIdleTickHarness({
				onWarehouseCall: (call) =>
					call.context === LOOKUP
						? Effect.sync(() => {
								inFlight += 1
								peak = Math.max(peak, inFlight)
							}).pipe(
								Effect.andThen(Effect.yieldNow),
								Effect.andThen(
									Effect.sync(() => {
										inFlight -= 1
									}),
								),
							)
						: Effect.void,
			})
			const orgs = Array.from({ length: 45 }, (_, index) => ({
				orgId: asOrgId(`org_stale_${Str.padStart(2, "0")(String(index))}`),
				cursorMs: T - (20 + index) * MINUTE_MS,
			}))
			return Effect.gen(function* () {
				yield* TestClock.setTime(T)
				// Seeded oldest first, so the pick cannot follow insertion order.
				yield* seedIdleOrgs(Arr.reverse(orgs))

				yield* tickAt(T)

				assert.sameMembers(
					Arr.map(h.callsTo(LOOKUP), (call) => call.orgId),
					Arr.map(orgs.slice(0, 40), (org) => org.orgId),
				)
				assert.strictEqual(peak, 4)
				const afterFirst = yield* tickStates
				for (const org of orgs.slice(0, 40)) {
					assert.strictEqual(afterFirst.get(org.orgId)?.processedThrough, parkedAt(T))
				}
				for (const org of orgs.slice(40)) {
					assert.strictEqual(afterFirst.get(org.orgId)?.processedThrough, org.cursorMs)
				}

				yield* tickAt(T + MINUTE_MS)

				assert.sameMembers(
					Arr.map(h.callsTo(LOOKUP), (call) => call.orgId),
					Arr.map(orgs, (org) => org.orgId),
				)
				const afterSecond = yield* tickStates
				for (const org of orgs.slice(40)) {
					assert.strictEqual(afterSecond.get(org.orgId)?.processedThrough, parkedAt(T + MINUTE_MS))
				}
			}).pipe(Effect.provide(h.layer))
		},
	)

	it.effect("quarantined orgs do not use up the tick's lookups", () => {
		const first = T - 2 * HOUR_MS
		const h = makeIdleTickHarness({ errors: [{ orgId: IDLE, atMs: first, count: 3 }] })
		// More quarantined orgs than the tick has lookups, all with a more recent cursor.
		const quarantined = Array.from({ length: 41 }, (_, index) => ({
			orgId: asOrgId(`org_quarantined_${index}`),
			cursorMs: T - (20 + index) * MINUTE_MS,
		}))
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([...quarantined, { orgId: IDLE, cursorMs: T - 3 * HOUR_MS }])
			yield* Effect.forEach(quarantined, (org) => h.quarantine(org.orgId), { discard: true })

			yield* tickAt(T)

			assert.deepStrictEqual(
				Arr.map(h.callsTo(LOOKUP), (call) => call.orgId),
				[IDLE],
			)
			assert.lengthOf(yield* issuesOf(IDLE), 1)
			assert.strictEqual(yield* cursorOf(IDLE), first + 5 * MINUTE_MS)
		}).pipe(Effect.provide(h.layer))
	})

	it.effect("parks more idle cursors than fit one statement", () => {
		const h = makeIdleTickHarness()
		const orgs = Array.from({ length: 520 }, (_, index) => asOrgId(`org_parkable_${index}`))
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs(Arr.map(orgs, (orgId) => ({ orgId, cursorMs: T - 12 * MINUTE_MS })))

			yield* tickAt(T)

			const states = yield* tickStates
			assert.lengthOf(
				Arr.filter(orgs, (orgId) => states.get(orgId)?.processedThrough === parkedAt(T)),
				520,
			)
			assert.lengthOf(h.callsTo(LOOKUP), 0)
		}).pipe(Effect.provide(h.layer))
	})

	for (const failure of [
		{
			name: "a typed failure",
			effect: Effect.fail(new WarehouseQueryError({ message: "lookup failed", pipeName: LOOKUP })),
		},
		{ name: "a defect", effect: Effect.die(new Error("lookup died")) },
	]) {
		it.effect(
			`a lookup ending in ${failure.name} costs neither the tick nor another org's recovery`,
			() => {
				let failing = true
				const h = makeIdleTickHarness({
					errors: [
						{ orgId: IDLE, atMs: T - 90 * MINUTE_MS, count: 3 },
						{ orgId: OTHER, atMs: T - 3 * HOUR_MS, count: 3 },
					],
					onWarehouseCall: (call) =>
						call.context === LOOKUP && call.orgId === IDLE && failing
							? failure.effect
							: Effect.void,
				})
				return Effect.gen(function* () {
					yield* TestClock.setTime(T)
					yield* seedIdleOrgs([
						{ orgId: IDLE, cursorMs: T - 2 * HOUR_MS },
						{ orgId: OTHER, cursorMs: T - 4 * HOUR_MS },
					])

					yield* tickAt(T)
					assert.strictEqual(yield* cursorOf(IDLE), T - 2 * HOUR_MS)
					assert.lengthOf(h.callsTo(SCAN, IDLE), 0)
					assert.lengthOf(yield* issuesOf(OTHER), 1)

					failing = false
					yield* tickAt(T + MINUTE_MS)
					assert.lengthOf(yield* issuesOf(IDLE), 1)
				}).pipe(Effect.provide(h.layer))
			},
		)
	}

	it.effect("an interrupted lookup interrupts the tick instead of being logged as a failure", () => {
		const h = makeIdleTickHarness({
			onWarehouseCall: (call) => (call.context === LOOKUP ? Effect.interrupt : Effect.void),
		})
		return Effect.gen(function* () {
			yield* TestClock.setTime(T)
			yield* seedIdleOrgs([{ orgId: IDLE, cursorMs: T - 3 * HOUR_MS }])

			const exit = yield* Effect.exit(tickAt(T))

			assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
			assert.strictEqual(yield* cursorOf(IDLE), T - 3 * HOUR_MS)
		}).pipe(Effect.provide(h.layer))
	})

	for (const scenario of [
		{ name: "reading the trailing cursors", rejects: isTrailingCursorRead, nth: 1, parked: false },
		{ name: "parking a cursor", rejects: isIdleCursorMove, nth: 1, parked: false },
		{ name: "moving a cursor to its first error", rejects: isIdleCursorMove, nth: 2, parked: true },
	]) {
		it.effect(
			`a Postgres failure ${scenario.name} still scans active orgs, drains the outbox and loses nothing`,
			() => {
				const ACTIVE = asOrgId("org_active")
				const destinationId = "7d31c9e1-0000-4000-8000-000000000001" as AlertDestinationId
				const dispatched: Array<string> = []
				let matched = 0
				let failing = true
				const h = makeIdleTickHarness({
					errors: [
						{ orgId: ACTIVE, atMs: T - 2 * MINUTE_MS, count: 3, fingerprint: fingerprint(1) },
						{ orgId: OTHER, atMs: T - 3 * HOUR_MS, count: 3, fingerprint: fingerprint(2) },
					],
					rejectSql: (sql) => failing && scenario.rejects(sql) && ++matched === scenario.nth,
					dispatcher: {
						dispatch: (_orgId, _destinationIds, context) =>
							Effect.sync(() => {
								dispatched.push(context.deliveryKey)
								return { delivered: 1, failed: 0, destinations: [] }
							}),
					},
				})
				return Effect.gen(function* () {
					const database = yield* Database
					yield* TestClock.setTime(T)
					yield* seedIngestKeys([ACTIVE])
					yield* seedIdleOrgs([
						{ orgId: IDLE, cursorMs: T - 12 * MINUTE_MS },
						{ orgId: OTHER, cursorMs: T - 4 * HOUR_MS },
					])
					yield* database.execute((db) =>
						db.run(
							PG.insertInto(ErrorNotificationPolicies).values({
								orgId: ACTIVE,
								enabled: true,
								destinationIdsJson: [destinationId],
								updatedAt: T,
								updatedBy: "test",
							}),
						),
					)

					const result = yield* tickAt(T)

					assert.strictEqual(matched, scenario.nth)
					assert.strictEqual(result.issuesTouched, 1)
					assert.lengthOf(yield* issuesOf(ACTIVE), 1)
					assert.lengthOf(dispatched, 1)
					assert.strictEqual(
						yield* cursorOf(IDLE),
						scenario.parked ? parkedAt(T) : T - 12 * MINUTE_MS,
					)
					assert.strictEqual(yield* cursorOf(OTHER), T - 4 * HOUR_MS)
					assert.lengthOf(h.callsTo(SCAN, OTHER), 0)

					failing = false
					yield* tickAt(T + MINUTE_MS)
					assert.lengthOf(yield* issuesOf(OTHER), 1)
					assert.isAtLeast((yield* cursorOf(IDLE)) ?? 0, parkedAt(T))
				}).pipe(Effect.provide(h.layer))
			},
		)
	}
})

describe("ErrorsService.claimIssue audit events", () => {
	for (const scenario of [
		{ name: "picks up an unowned issue", holder: null, renewed: false },
		{ name: "renews its own lease", holder: "self", renewed: true },
		{ name: "takes over another actor's expired lease", holder: "other", renewed: false },
	] as const) {
		it.effect(`records one claim when it ${scenario.name}`, () =>
			Effect.gen(function* () {
				const errors = yield* ErrorsService
				const actorService = yield* ErrorActorsService
				yield* TestClock.setTime(TICK_MS)
				const actor = yield* actorService.ensureUserActor(ORG, USER)
				const issueId = asIssueId(randomUUID())
				const leaseDurationMs = 60_000
				yield* seedIssue(issueId, {
					workflowState: "in_progress",
					leaseHolderActorId:
						scenario.holder === "self"
							? actor.id
							: scenario.holder === "other"
								? asActorId(randomUUID())
								: null,
					leaseExpiresAt:
						scenario.holder === null
							? null
							: TICK_MS + (scenario.holder === "self" ? 30_000 : -1),
				})

				yield* errors.claimIssue(ORG, actor.id, issueId, leaseDurationMs)

				const events = yield* loadEventsForIssue(issueId)
				expect(
					Arr.map(
						Arr.filter(events, (event) => event.type === "claim"),
						(event) => event.payloadJson,
					),
				).toEqual([
					{
						leaseExpiresAt: TICK_MS + leaseDurationMs,
						leaseDurationMs,
						renewed: scenario.renewed,
					},
				])
			}).pipe(Effect.provide(makeErrorsLayer())),
		)
	}
})

describe("ErrorsService.proposeFix claims the issue", () => {
	// The production bug, pinned. `propose_fix` on a `triage` issue failed with
	// "Illegal transition from 'triage' to 'in_review'" — 18 occurrences in two
	// days in the internal org — and failed only AFTER writing the fix_proposed
	// event. Agents land on issues in `triage`; this is the state that matters.
	it.effect("takes a triage issue all the way to in_review", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			const database = yield* Database
			const issueId = asIssueId(randomUUID())
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			yield* seedIssue(issueId, { workflowState: "triage" })

			const issue = yield* errors.proposeFix(ORG, actor.id, issueId, {
				patchSummary: "Guard the self-PID case",
			})

			assert.strictEqual(issue.workflowState, "in_review")

			// The lease is the whole point: an agent that only ever calls
			// `propose_fix` must still end up holding it.
			const [row] = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select("leaseHolderActorId", "leaseExpiresAt")
						.where(($) => [$.id.eq(issueId)]),
				),
			)
			assert.strictEqual(row?.leaseHolderActorId, actor.id)
			assert.isNotNull(row?.leaseExpiresAt)

			const events = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueEvents)
						.select("type", "toState")
						.where(($) => [$.issueId.eq(issueId)]),
				),
			)
			const types = Arr.map(events, (event) => event.type)
			expect(types).toContain("claim")
			expect(types).toContain("fix_proposed")
			// It walked triage → in_progress → in_review, not a single illegal hop.
			expect(
				Arr.map(
					Arr.filter(events, (e) => e.type === "state_change"),
					(e) => e.toState,
				),
			).toEqual(["in_progress", "in_review"])
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	// Attaching a PR that already merged opens the verification window and moves
	// the issue to `verifying`. The walk to `in_review` then started from the row
	// read before the link, matched nothing, and the caller got a transition
	// error for a proposal whose event, link and window were all committed.
	it.effect("reports success, in verifying, when the proposed PR had already merged", () => {
		const mergedAtMs = 1_750_000_000_000
		const prUrl = "https://github.com/MapleTechLabs/maple/pull/612"
		return Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			const issueId = asIssueId(randomUUID())
			yield* seedIssue(issueId, { workflowState: "in_progress" })

			const issue = yield* errors.proposeFix(ORG, actor.id, issueId, {
				patchSummary: "Guard the null customer id",
				prUrl,
			})

			assert.strictEqual(issue.workflowState, "verifying")
			assert.strictEqual((yield* loadIssueById(issueId))?.workflowState, "verifying")
		}).pipe(
			Effect.provide(
				makeErrorsLayer(undefined, undefined, undefined, undefined, undefined, undefined, () => ({
					number: 612,
					title: "Guard the null customer id",
					url: prUrl,
					authorLogin: "octocat",
					state: "merged",
					headRef: "fix/null-customer",
					baseRef: "main",
					isDraft: false,
					updatedAtMs: mergedAtMs,
					mergedAtMs,
					mergeCommitSha: Str.repeat(40)("a"),
				})),
			),
		)
	})

	it.effect("works from every state an issue can be worked from", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			for (const from of ["triage", "regressed", "todo", "in_progress", "in_review"] as const) {
				const issueId = asIssueId(randomUUID())
				yield* seedIssue(issueId, { workflowState: from })
				const issue = yield* errors.proposeFix(ORG, actor.id, issueId, {
					patchSummary: `fix from ${from}`,
				})
				assert.strictEqual(issue.workflowState, "in_review", from)
			}
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("refuses a closed issue before writing anything", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			const database = yield* Database
			const issueId = asIssueId(randomUUID())
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			yield* seedIssue(issueId, { workflowState: "cancelled" })

			const exit = yield* errors
				.proposeFix(ORG, actor.id, issueId, { patchSummary: "too late" })
				.pipe(Effect.exit)
			assert.isTrue(exit._tag === "Failure")

			// The regression that made the old ordering dangerous: no half-written
			// proposal left behind by a rejected call.
			const events = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueEvents)
						.select("type")
						.where(($) => [$.issueId.eq(issueId)]),
				),
			)
			expect(Arr.map(events, (event) => event.type)).not.toContain("fix_proposed")
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("refuses a pr_url that is not a pull request, instead of silently dropping it", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			const database = yield* Database
			const issueId = asIssueId(randomUUID())
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			yield* seedIssue(issueId, { workflowState: "triage" })

			const exit = yield* errors
				.proposeFix(ORG, actor.id, issueId, {
					patchSummary: "fixed it",
					prUrl: "https://example.com/not-a-pr",
				})
				.pipe(Effect.exit)

			// It used to succeed, swallow the link failure, and report back
			// "- PR: https://example.com/not-a-pr" — so the agent believed the fix
			// was attached and would be verified after merge. Nothing was linked and
			// no verification would ever run.
			assert.isTrue(exit._tag === "Failure")
			const events = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueEvents)
						.select("type")
						.where(($) => [$.issueId.eq(issueId)]),
				),
			)
			expect(Arr.map(events, (event) => event.type)).not.toContain("fix_proposed")
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("fails when another actor holds the lease", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			const issueId = asIssueId(randomUUID())
			const mine = yield* actorService.ensureUserActor(ORG, USER)
			const now = yield* Clock.currentTimeMillis
			yield* seedIssue(issueId, {
				workflowState: "in_progress",
				leaseHolderActorId: asActorId(randomUUID()),
				claimedAt: now,
				leaseExpiresAt: now + 600_000,
			})

			const exit = yield* errors
				.proposeFix(ORG, mine.id, issueId, { patchSummary: "racing" })
				.pipe(Effect.exit)

			// The duplicate-work collision the lease exists to catch, finally caught
			// on the path agents actually take.
			assert.isTrue(exit._tag === "Failure")
		}).pipe(Effect.provide(makeErrorsLayer())),
	)
})

describe("ErrorsService.transitionIssue claims on in_progress", () => {
	// The path the internal org's agent actually took: transition to in_progress
	// by hand, then to in_review. It left every one of 50 live issues unclaimed.
	it.effect("takes the lease when an actor moves an issue to in_progress", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			const database = yield* Database
			const issueId = asIssueId(randomUUID())
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			yield* seedIssue(issueId, { workflowState: "triage" })

			yield* errors.transitionIssue(ORG, actor.id, issueId, "in_progress")

			const [row] = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select("leaseHolderActorId")
						.where(($) => [$.id.eq(issueId)]),
				),
			)
			assert.strictEqual(row?.leaseHolderActorId, actor.id)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("leaves another actor's lease alone rather than refusing the move", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			const database = yield* Database
			const issueId = asIssueId(randomUUID())
			const holder = asActorId(randomUUID())
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			const now = yield* Clock.currentTimeMillis
			yield* seedIssue(issueId, {
				workflowState: "triage",
				leaseHolderActorId: holder,
				claimedAt: now,
				leaseExpiresAt: now + 600_000,
			})

			const issue = yield* errors.transitionIssue(ORG, actor.id, issueId, "in_progress")

			assert.strictEqual(issue.workflowState, "in_progress")
			const [row] = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select("leaseHolderActorId")
						.where(($) => [$.id.eq(issueId)]),
				),
			)
			assert.strictEqual(row?.leaseHolderActorId, holder)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)
})

describe("ErrorsService.transitionIssue lease renewal", () => {
	// Covers the non-terminal branch of `applyTransition`: an agent moving its own
	// claimed issue along is working on it, so the lease should follow rather than
	// lapse underneath it. `heartbeat_error_issue` used to be the only renewal and
	// was called zero times in production.
	it.effect("extends the holder's lease on a non-terminal transition", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			const database = yield* Database
			const issueId = asIssueId(randomUUID())
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			const now = yield* Clock.currentTimeMillis
			yield* seedIssue(issueId, {
				workflowState: "in_progress",
				leaseHolderActorId: actor.id,
				claimedAt: now,
				leaseExpiresAt: now + 60_000,
			})

			yield* errors.transitionIssue(ORG, actor.id, issueId, "in_review")

			const [row] = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select("leaseExpiresAt")
						.where(($) => [$.id.eq(issueId)]),
				),
			)
			assert.isDefined(row)
			assert.isNotNull(row.leaseExpiresAt)
			expect(row.leaseExpiresAt).toBeGreaterThan(now + 60_000)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("clears the lease when the transition is terminal", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			const issueId = asIssueId(randomUUID())
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			const now = yield* Clock.currentTimeMillis
			yield* seedIssue(issueId, {
				workflowState: "in_progress",
				leaseHolderActorId: actor.id,
				claimedAt: now,
				leaseExpiresAt: now + 60_000,
			})

			const done = yield* errors.transitionIssue(ORG, actor.id, issueId, "done")

			assert.strictEqual(done.workflowState, "done")
			assert.isNull(done.leaseExpiresAt)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)
})

describe("ErrorsService.runTick org config priming", () => {
	// Fresh org ids per run: the runtime-config memo is module-scoped.
	const runId = Str.slice(2, 10)(Math.random().toString(36))
	it.effect("resolves every scanned org's warehouse config in one batched read", () =>
		Effect.gen(function* () {
			yield* TestClock.setTime(TICK_MS)
			// More orgs than the tick's per-org concurrency (4).
			const orgs = Array.from({ length: 6 }, (_, i) => asOrgId(`org_errors_prime_${runId}_${i}`))
			const probe = yield* makeOrgConfigProbe
			const warehouse = configResolvingWarehouse((resolveConfig) =>
				makeWarehouseServiceStub({
					query: () => Effect.die(new Error("unexpected warehouse query")),
					rawSqlQuery: () => Effect.succeed([]),
					// Discovery reports every org active, so the tick scans all of them.
					crossOrgQuery: (tenant, compiled) =>
						Effect.andThen(
							resolveConfig(tenant.orgId),
							Effect.orDie(
								compiledQueryOf(compiled).decodeRows(Arr.map(orgs, (orgId) => ({ orgId }))),
							),
						),
					compiledQuery: fakeCompiledQuery((tenant, compiled) =>
						Effect.andThen(resolveConfig(tenant.orgId), Effect.orDie(compiled.decodeRows([]))),
					),
					compiledQueryFirst: () => Effect.die(new Error("unexpected warehouse query")),
					ingest: () => Effect.void,
					asExecutor: () => {
						throw new Error("asExecutor is not supported by this test stub")
					},
				}),
			)
			const result = yield* Effect.gen(function* () {
				yield* seedIngestKeys(orgs)
				const errors = yield* ErrorsService
				return yield* errors.runTick
			}).pipe(
				Effect.provide(
					makeTickLayerOver(createTestDb(createdDbs), warehouse, { edgeBackend: probe.backend }),
				),
			)

			assert.strictEqual(result.orgsProcessed, orgs.length)
			// Only the active-org discovery route resolves cold, before the org set is
			// known. Without the prime, every scanned org does its own cold read.
			assert.strictEqual(yield* probe.coldReads, 1)
		}),
	)
})

describe("ErrorsService.transitionIssue expectedState", () => {
	// A stale tab saw `triage`; another tab already moved the issue to `in_review`.
	// `in_progress` is reachable from both, so only the expected state can catch it.
	it.effect("refuses a move from a state the issue has left, and writes nothing", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			const database = yield* Database
			const issueId = asIssueId(randomUUID())
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			yield* seedIssue(issueId, { workflowState: "in_review" })

			const failure = yield* Effect.flip(
				errors.transitionIssue(ORG, actor.id, issueId, "in_progress", { expectedState: "triage" }),
			)

			assert.strictEqual(failure._tag, "@maple/http/errors/ErrorIssueTransitionError")
			expect(failure.message).toContain("in_review")
			const [row] = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select("workflowState", "leaseHolderActorId")
						.where(($) => [$.id.eq(issueId)]),
				),
			)
			assert.strictEqual(row?.workflowState, "in_review")
			assert.isNull(row?.leaseHolderActorId)
			const events = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssueEvents)
						.select("type")
						.where(($) => [$.issueId.eq(issueId)]),
				),
			)
			assert.lengthOf(events, 0)
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("applies the move when the issue is still in the expected state", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			const issueId = asIssueId(randomUUID())
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			yield* seedIssue(issueId, { workflowState: "in_review" })

			const moved = yield* errors.transitionIssue(ORG, actor.id, issueId, "in_progress", {
				expectedState: "in_review",
			})

			assert.strictEqual(moved.workflowState, "in_progress")
		}).pipe(Effect.provide(makeErrorsLayer())),
	)

	it.effect("a stale move to the state the issue already has stays a no-op", () =>
		Effect.gen(function* () {
			const errors = yield* ErrorsService
			const actorService = yield* ErrorActorsService
			const issueId = asIssueId(randomUUID())
			const actor = yield* actorService.ensureUserActor(ORG, USER)
			yield* seedIssue(issueId, { workflowState: "done" })

			const same = yield* errors.transitionIssue(ORG, actor.id, issueId, "done", {
				expectedState: "triage",
			})

			assert.strictEqual(same.workflowState, "done")
		}).pipe(Effect.provide(makeErrorsLayer())),
	)
})

describe("ErrorsService.runTick grouping keys", () => {
	const H1 = "5000000000000000001"
	const H2 = "5000000000000000002"
	const H3 = "5000000000000000003"
	const MESSAGE = "Site is unavailable under current access"
	/** One tagged error, thrown from a different bundle chunk per hash. */
	const sample = (fingerprintHash: string, chunk: string) => ({
		fingerprintHash,
		serviceName: "checkout-api",
		serviceVersion: "",
		timestamp: formatWarehouseDateTime(TICK_MS - 90_000),
		traceId: `trace-${fingerprintHash}`,
		spanId: `span-${fingerprintHash}`,
		exceptionType: "SiteUnavailable",
		statusMessage: MESSAGE,
		exceptionStacktrace: `SiteUnavailable: ${MESSAGE}\n    at Hr (dist/assets/${chunk}.js:12:40)`,
	})
	const span = (fingerprintHash: string, fingerprint = "") => ({
		traceId: `trace-${fingerprintHash}`,
		spanId: `span-${fingerprintHash}`,
		spanName: "SiteHosting.resolve",
		spanKind: "Internal",
		spanFingerprint: fingerprint,
		eventsName: '["exception"]',
		eventsAttributes: "[{}]",
	})
	const row = (fingerprintHash: string, count: number) =>
		scanRow({ fingerprintHash, exceptionType: "SiteUnavailable", exceptionMessage: MESSAGE, count })
	const aliasesOf = Effect.gen(function* () {
		const database = yield* Database
		return yield* database.execute((db) =>
			db.run(
				PG.from(ErrorIssueFingerprints)
					.select("fingerprintHash", "issueId", "source")
					.where(($) => [$.orgId.eq(ORG)])
					.orderBy(["fingerprintHash", "asc"]),
			),
		)
	})

	it.effect("two new hashes of one tagged error in a window open one issue", () => {
		const rows = [row(H1, 2), row(H2, 3)]
		return Effect.gen(function* () {
			grouping.samples = [sample(H1, "design-access-BaWgZTwa"), sample(H2, "portal-native-VejMLjva")]
			grouping.spans = [span(H1), span(H2)]
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* errors.runTick

			const issues = yield* loadIssuesByFingerprint(H1)
			assert.lengthOf(issues, 1)
			const [issue] = issues
			assert.isDefined(issue)
			assert.strictEqual(issue.occurrenceCount, 5)
			assert.lengthOf(yield* loadIssuesByFingerprint(H2), 0)
			assert.deepStrictEqual(yield* aliasesOf, [
				{ fingerprintHash: H2, issueId: issue.id, source: "group" },
			])
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("a later hash sharing the key joins the issue somebody is working", () => {
		let rows = [row(H1, 2)]
		return Effect.gen(function* () {
			grouping.samples = [sample(H1, "design-access-BaWgZTwa"), sample(H3, "billing-C9EyLIyc")]
			grouping.spans = [span(H1), span(H3)]
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* errors.runTick
			const [issue] = yield* loadIssuesByFingerprint(H1)
			assert.isDefined(issue)

			rows = [row(H3, 4)]
			yield* TestClock.setTime(TICK_MS + 60_000)
			yield* errors.runTick

			assert.lengthOf(yield* loadIssuesByFingerprint(H3), 0)
			assert.strictEqual((yield* loadIssueById(issue.id)).occurrenceCount, 6)
			assert.deepStrictEqual(yield* aliasesOf, [
				{ fingerprintHash: H3, issueId: issue.id, source: "group" },
			])
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("issues a key unites fold into the one being worked", () => {
		const rows = [row(H1, 1), row(H2, 1)]
		return Effect.gen(function* () {
			grouping.samples = [sample(H1, "design-access-BaWgZTwa"), sample(H2, "portal-native-VejMLjva")]
			grouping.spans = [span(H1), span(H2)]
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			const triaged = asIssueId(randomUUID())
			const worked = asIssueId(randomUUID())
			yield* seedIssue(triaged, {
				fingerprintHash: H1,
				exceptionType: "SiteUnavailable",
				occurrenceCount: 10,
			})
			yield* seedIssue(worked, {
				fingerprintHash: H2,
				exceptionType: "SiteUnavailable",
				workflowState: "in_progress",
				occurrenceCount: 2,
			})
			yield* errors.runTick

			assert.strictEqual((yield* loadIssueById(triaged)).mergedIntoIssueId, worked)
			assert.strictEqual((yield* loadIssueById(worked)).workflowState, "in_progress")
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("a maple.fingerprint key keeps a hash out of the type-and-message group", () => {
		const rows = [row(H1, 2), row(H2, 3)]
		return Effect.gen(function* () {
			grouping.samples = [sample(H1, "design-access-BaWgZTwa"), sample(H2, "portal-native-VejMLjva")]
			grouping.spans = [span(H1), span(H2, "tenant-acme")]
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* errors.runTick

			assert.lengthOf(yield* loadIssuesByFingerprint(H1), 1)
			assert.lengthOf(yield* loadIssuesByFingerprint(H2), 1)
			assert.deepStrictEqual(yield* aliasesOf, [])
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("a hash whose span cannot be read is not grouped", () => {
		const rows = [row(H1, 2), row(H2, 3)]
		return Effect.gen(function* () {
			grouping.samples = [sample(H1, "design-access-BaWgZTwa"), sample(H2, "portal-native-VejMLjva")]
			grouping.spans = [span(H1)]
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* errors.runTick

			assert.lengthOf(yield* loadIssuesByFingerprint(H2), 1)
			assert.deepStrictEqual(yield* aliasesOf, [])
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("an org merge rule joins errors the default key keeps apart", () => {
		const rows = [row(H1, 2), row(H2, 3)]
		return Effect.gen(function* () {
			grouping.samples = [
				sample(H1, "design-access-BaWgZTwa"),
				{
					...sample(H2, "portal-native-VejMLjva"),
					exceptionType: "PortalUnavailable",
					statusMessage: "Portal unavailable",
				},
			]
			grouping.spans = [span(H1), span(H2)]
			const database = yield* Database
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorGroupingConfigs).values({
						orgId: ORG,
						rulesJson: [
							new OrgGroupingRule({
								id: "unavailable",
								kind: "merge",
								message: "*unavailable*",
							}),
						],
						updatedAt: TICK_MS,
						updatedBy: null,
					}),
				),
			)
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* errors.runTick

			assert.lengthOf(yield* loadIssuesByFingerprint(H1), 1)
			assert.lengthOf(yield* loadIssuesByFingerprint(H2), 0)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("a grouping key never folds an ignored issue into a live one", () => {
		const rows = [row(H1, 1), row(H2, 1)]
		return Effect.gen(function* () {
			grouping.samples = [sample(H1, "design-access-BaWgZTwa"), sample(H2, "portal-native-VejMLjva")]
			grouping.spans = [span(H1), span(H2)]
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			const ignored = asIssueId(randomUUID())
			const live = asIssueId(randomUUID())
			yield* seedIssue(ignored, {
				fingerprintHash: H1,
				exceptionType: "SiteUnavailable",
				workflowState: "wontfix",
			})
			yield* seedIssue(live, { fingerprintHash: H2, exceptionType: "SiteUnavailable" })
			yield* errors.runTick

			assert.isNull((yield* loadIssueById(ignored)).mergedIntoIssueId)
			assert.strictEqual((yield* loadIssueById(ignored)).workflowState, "wontfix")
			assert.isNull((yield* loadIssueById(live)).mergedIntoIssueId)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("live issues sharing a key still fold when a settled one shares it too", () => {
		const rows = [row(H1, 1), row(H2, 1), row(H3, 1)]
		return Effect.gen(function* () {
			grouping.samples = [
				sample(H1, "design-access-BaWgZTwa"),
				sample(H2, "portal-native-VejMLjva"),
				sample(H3, "billing-C9EyLIyc"),
			]
			grouping.spans = [span(H1), span(H2), span(H3)]
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			const a = asIssueId(randomUUID())
			const b = asIssueId(randomUUID())
			const fixed = asIssueId(randomUUID())
			yield* seedIssue(a, { fingerprintHash: H1, exceptionType: "SiteUnavailable", occurrenceCount: 5 })
			yield* seedIssue(b, { fingerprintHash: H2, exceptionType: "SiteUnavailable", occurrenceCount: 1 })
			yield* seedIssue(fixed, {
				fingerprintHash: H3,
				exceptionType: "SiteUnavailable",
				workflowState: "done",
			})
			yield* errors.runTick

			assert.strictEqual((yield* loadIssueById(b)).mergedIntoIssueId, a)
			assert.isNull((yield* loadIssueById(fixed)).mergedIntoIssueId)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("a bumped hash never folds a settled issue it reached only through the key", () => {
		const OLD = "5000000000000000009"
		const rows = [row(H2, 1), row(H3, 1)]
		const lineage = [{ fingerprintHash: H2, previousFingerprintHash: OLD }]
		return Effect.gen(function* () {
			grouping.samples = [sample(H2, "portal-native-VejMLjva"), sample(H3, "billing-C9EyLIyc")]
			grouping.spans = [span(H2), span(H3)]
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			const carried = asIssueId(randomUUID())
			const ignored = asIssueId(randomUUID())
			yield* seedIssue(carried, { fingerprintHash: OLD, exceptionType: "SiteUnavailable" })
			yield* seedIssue(ignored, {
				fingerprintHash: H3,
				exceptionType: "SiteUnavailable",
				workflowState: "wontfix",
			})
			yield* errors.runTick

			assert.isNull((yield* loadIssueById(ignored)).mergedIntoIssueId)
			assert.strictEqual((yield* loadIssueById(ignored)).workflowState, "wontfix")
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => rows,
					undefined,
					undefined,
					undefined,
					undefined,
					() => lineage,
				),
			),
		)
	})

	it.effect("an ignored issue carried across a bump is not folded into a live sibling", () => {
		const OLD = "5000000000000000009"
		const rows = [row(H2, 1), row(H3, 1)]
		const lineage = [{ fingerprintHash: H2, previousFingerprintHash: OLD }]
		return Effect.gen(function* () {
			grouping.samples = [sample(H2, "portal-native-VejMLjva"), sample(H3, "billing-C9EyLIyc")]
			grouping.spans = [span(H2), span(H3)]
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			const ignored = asIssueId(randomUUID())
			const live = asIssueId(randomUUID())
			yield* seedIssue(ignored, {
				fingerprintHash: OLD,
				exceptionType: "SiteUnavailable",
				workflowState: "wontfix",
			})
			yield* seedIssue(live, { fingerprintHash: H3, exceptionType: "SiteUnavailable" })
			yield* errors.runTick

			assert.isNull((yield* loadIssueById(ignored)).mergedIntoIssueId)
			assert.strictEqual((yield* loadIssueById(ignored)).workflowState, "wontfix")
			assert.isNull((yield* loadIssueById(live)).mergedIntoIssueId)
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => rows,
					undefined,
					undefined,
					undefined,
					undefined,
					() => lineage,
				),
			),
		)
	})

	it.effect("hashes that each own an issue are never folded as new peers", () => {
		const rows = [row(H1, 1), row(H2, 1)]
		return Effect.gen(function* () {
			grouping.samples = [sample(H1, "design-access-BaWgZTwa"), sample(H2, "portal-native-VejMLjva")]
			grouping.spans = [span(H1), span(H2)]
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			const live = asIssueId(randomUUID())
			const ignored = asIssueId(randomUUID())
			yield* seedIssue(live, {
				fingerprintHash: H2,
				exceptionType: "SiteUnavailable",
				occurrenceCount: 5,
			})
			yield* seedIssue(ignored, {
				fingerprintHash: H1,
				exceptionType: "SiteUnavailable",
				workflowState: "wontfix",
				occurrenceCount: 5,
			})
			yield* errors.runTick

			// The live issue keeps its occurrence; the ignored one stays suppressed, as before.
			assert.strictEqual((yield* loadIssueById(live)).occurrenceCount, 6)
			assert.strictEqual((yield* loadIssueById(ignored)).occurrenceCount, 5)
			assert.deepStrictEqual(yield* aliasesOf, [])
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("a follower's buffered occurrences move to the issue its group opens", () => {
		const rows = [row(H1, 1), row(H2, 1)]
		return Effect.gen(function* () {
			grouping.samples = [sample(H1, "design-access-BaWgZTwa"), sample(H2, "portal-native-VejMLjva")]
			grouping.spans = [span(H1), span(H2)]
			const database = yield* Database
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorFingerprintCandidates).values({
						orgId: ORG,
						fingerprintHash: H2,
						serviceName: "checkout-api",
						exceptionType: "SiteUnavailable",
						exceptionMessage: MESSAGE,
						topFrame: "",
						occurrenceCount: 2,
						firstSeenAt: TICK_MS - 600_000,
						lastSeenAt: TICK_MS - 300_000,
						updatedAt: TICK_MS - 300_000,
					}),
				),
			)
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* errors.runTick

			const [issue] = yield* loadIssuesByFingerprint(H1)
			assert.strictEqual(issue?.occurrenceCount, 4)
			const left = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorFingerprintCandidates)
						.select("fingerprintHash")
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			assert.deepStrictEqual(left, [])
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("an ignored issue on a bump's lineage keeps its fold, whatever key peers are worked", () => {
		const OLD = "5000000000000000009"
		const rows = [row(H2, 1), row(H3, 1)]
		const lineage = [{ fingerprintHash: H2, previousFingerprintHash: OLD }]
		return Effect.gen(function* () {
			grouping.samples = [sample(H2, "portal-native-VejMLjva"), sample(H3, "billing-C9EyLIyc")]
			grouping.spans = [span(H2), span(H3)]
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			const ignored = asIssueId(randomUUID())
			const fresh = asIssueId(randomUUID())
			const worked = asIssueId(randomUUID())
			yield* seedIssue(ignored, {
				fingerprintHash: OLD,
				exceptionType: "SiteUnavailable",
				workflowState: "wontfix",
			})
			yield* seedIssue(fresh, { fingerprintHash: H2, exceptionType: "SiteUnavailable" })
			yield* seedIssue(worked, {
				fingerprintHash: H3,
				exceptionType: "SiteUnavailable",
				workflowState: "in_progress",
			})
			yield* errors.runTick

			assert.isNull((yield* loadIssueById(ignored)).mergedIntoIssueId)
			assert.isNull((yield* loadIssueById(worked)).mergedIntoIssueId)
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => rows,
					undefined,
					undefined,
					undefined,
					undefined,
					() => lineage,
				),
			),
		)
	})

	it.effect("a sibling still buffered from an earlier window leads the group its next peer joins", () => {
		const rows = [row(H2, 1)]
		return Effect.gen(function* () {
			grouping.samples = [sample(H2, "portal-native-VejMLjva")]
			grouping.spans = [span(H2)]
			const database = yield* Database
			const earlier = sample(H1, "design-access-BaWgZTwa")
			yield* database.execute((db) =>
				Effect.all([
					db.run(
						PG.insertInto(ErrorFingerprintCandidates).values({
							orgId: ORG,
							fingerprintHash: H1,
							serviceName: "checkout-api",
							exceptionType: "SiteUnavailable",
							exceptionMessage: MESSAGE,
							topFrame: "",
							occurrenceCount: 1,
							firstSeenAt: TICK_MS - 600_000,
							lastSeenAt: TICK_MS - 600_000,
							updatedAt: TICK_MS - 600_000,
						}),
					),
					db.run(
						PG.insertInto(ErrorGroupingKeys).values({
							orgId: ORG,
							fingerprintHash: H1,
							groupingKey: groupingKey({
								serviceName: earlier.serviceName,
								exceptionType: earlier.exceptionType,
								statusMessage: earlier.statusMessage,
								exceptionStacktrace: earlier.exceptionStacktrace,
								span: { kind: "Internal", name: "SiteHosting.resolve" },
							}),
							keyVersion: GROUPING_KEY_VERSION,
							rule: "type-message",
							createdAt: TICK_MS - 600_000,
							updatedAt: TICK_MS - 600_000,
						}),
					),
				]),
			)
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* errors.runTick

			const [issue] = yield* loadIssuesByFingerprint(H1)
			assert.isDefined(issue)
			assert.strictEqual(issue.occurrenceCount, 2)
			assert.lengthOf(yield* loadIssuesByFingerprint(H2), 0)
			assert.deepStrictEqual(yield* aliasesOf, [
				{ fingerprintHash: H2, issueId: issue.id, source: "group" },
			])
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("a buffered sibling that follows a later leader brings its count and alias along", () => {
		const rows = [row(H1, 1)]
		return Effect.gen(function* () {
			grouping.samples = [sample(H1, "portal-native-VejMLjva")]
			grouping.spans = [span(H1)]
			const database = yield* Database
			const earlier = sample(H2, "design-access-BaWgZTwa")
			yield* database.execute((db) =>
				Effect.all([
					db.run(
						PG.insertInto(ErrorFingerprintCandidates).values({
							orgId: ORG,
							fingerprintHash: H2,
							serviceName: "checkout-api",
							exceptionType: "SiteUnavailable",
							exceptionMessage: MESSAGE,
							topFrame: "",
							occurrenceCount: 1,
							firstSeenAt: TICK_MS - 600_000,
							lastSeenAt: TICK_MS - 600_000,
							updatedAt: TICK_MS - 600_000,
						}),
					),
					db.run(
						PG.insertInto(ErrorGroupingKeys).values({
							orgId: ORG,
							fingerprintHash: H2,
							groupingKey: groupingKey({
								serviceName: earlier.serviceName,
								exceptionType: earlier.exceptionType,
								statusMessage: earlier.statusMessage,
								exceptionStacktrace: earlier.exceptionStacktrace,
								span: { kind: "Internal", name: "SiteHosting.resolve" },
							}),
							keyVersion: GROUPING_KEY_VERSION,
							rule: "type-message",
							createdAt: TICK_MS - 600_000,
							updatedAt: TICK_MS - 600_000,
						}),
					),
				]),
			)
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* errors.runTick

			const [issue] = yield* loadIssuesByFingerprint(H1)
			assert.isDefined(issue)
			assert.strictEqual(issue.occurrenceCount, 2)
			assert.lengthOf(yield* loadIssuesByFingerprint(H2), 0)
			assert.deepStrictEqual(yield* aliasesOf, [
				{ fingerprintHash: H2, issueId: issue.id, source: "group" },
			])
			const left = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorFingerprintCandidates)
						.select("fingerprintHash")
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			assert.deepStrictEqual(left, [])
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})

	it.effect("a hash whose previous version was pinned stays out of groups after a bump", () => {
		const OLD = "5000000000000000009"
		const rows = [row(H1, 2), row(H2, 3)]
		const lineage = [{ fingerprintHash: H2, previousFingerprintHash: OLD }]
		return Effect.gen(function* () {
			grouping.samples = [sample(H1, "design-access-BaWgZTwa"), sample(H2, "portal-native-VejMLjva")]
			grouping.spans = [span(H1), span(H2)]
			const database = yield* Database
			yield* database.execute((db) => pinGroupingKeys(db, ORG, [OLD], TICK_MS))
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* errors.runTick

			assert.lengthOf(yield* loadIssuesByFingerprint(H1), 1)
			assert.lengthOf(yield* loadIssuesByFingerprint(H2), 1)
		}).pipe(
			Effect.provide(
				makeErrorsLayer(
					() => rows,
					undefined,
					undefined,
					undefined,
					undefined,
					() => lineage,
				),
			),
		)
	})

	it.effect("a pinned hash is never grouped again", () => {
		const rows = [row(H1, 2), row(H2, 3)]
		return Effect.gen(function* () {
			grouping.samples = [sample(H1, "design-access-BaWgZTwa"), sample(H2, "portal-native-VejMLjva")]
			grouping.spans = [span(H1), span(H2)]
			const database = yield* Database
			yield* database.execute((db) => pinGroupingKeys(db, ORG, [H2], TICK_MS))
			const errors = yield* ErrorsService
			yield* TestClock.setTime(TICK_MS)
			yield* seedIngestKey(ORG)
			yield* errors.runTick

			assert.lengthOf(yield* loadIssuesByFingerprint(H1), 1)
			assert.lengthOf(yield* loadIssuesByFingerprint(H2), 1)
		}).pipe(Effect.provide(makeErrorsLayer(() => rows)))
	})
})
