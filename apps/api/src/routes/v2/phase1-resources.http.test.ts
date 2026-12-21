import * as Policy from "@maple/domain/policy"
import { describe, expect, it } from "@effect/vitest"
import {
	ConfigProvider,
	Context,
	Effect,
	Layer,
	ManagedRuntime,
	Option,
	Ref,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import {
	ActorDocument,
	ActorId,
	AiTriageEvidence,
	AiTriageResult,
	AnomalyDetectorSettingsDocument,
	AnomalyIncidentDocument,
	AnomalyIncidentNotFoundError,
	AnomalyIncidentsListResponse,
	AnomalyIncidentId,
	AnomalyIncidentTimeseriesResponse,
	AnomalyTimeseriesBucket,
	ErrorIncidentDocument,
	ErrorIssueDetailResponse,
	ErrorIssueDocument,
	ErrorIssueId,
	ErrorIssueNotFoundError,
	ErrorIssueTransitionError,
	ErrorPersistenceError,
	ErrorIssueSampleTrace,
	ErrorIssueEnvironment,
	ErrorIssuesListResponse,
	ErrorIssueTimeseriesPoint,
	InvestigationDocument,
	InvestigationIncidentSubject,
	InvestigationNotFoundError,
	InvestigationSnapshotFact,
	InvestigationSnapshotReference,
	InvestigationSubjectSnapshot,
	InvestigationAgentUnavailableError,
	InvestigationsListResponse,
	InvestigationId,
	IsoDateTimeString,
	OrgId,
	SpanId,
	TraceId,
	UserId,
	OrgClickHouseSettingsEncryptionError,
	OrgClickHouseSettingsPersistenceError,
	WarehouseUpstreamError,
} from "@maple/domain/http"
import { INVESTIGATION_READ_FAMILIES, MapleApiV2, encodePublicId } from "@maple/domain/http/v2"
import type { ManualStarter } from "@maple/backend-errors/InvestigationService"
import { WarehouseResponseLimitError, compiledQueryOf } from "@maple/query-engine/execution"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import { Database } from "@maple/backend-platform/DatabaseLive"
import * as PG from "@maple-dev/effect-orm/postgres"
import { ErrorIssues } from "@maple/db/tables"
import type { WarehouseQueryServiceApi } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { Env } from "@maple/backend-platform/Env"
import { AnomalyDetectionService } from "@maple/backend-alerting/AnomalyDetectionService"
import { ApiAuthorizationV2Live } from "@maple/backend-core/auth/ApiAuthorizationV2Live"
import { AuditLogService } from "@maple/backend-core/audit/AuditLogService"
import { ApiKeysService } from "@maple/backend-core/org/ApiKeysService"
import { AuthService } from "@maple/backend-core/auth/AuthService"
import { DashboardPersistenceService } from "@maple/backend-observability/dashboards/DashboardPersistenceService"
import { SharedDashboardService } from "@maple/backend-observability/dashboards/SharedDashboardService"
import { ErrorsService } from "@maple/backend-errors/ErrorsService"
import { ErrorActorsService } from "@maple/backend-errors/ErrorActorsService"
import {
	ErrorIssueReadModelsService,
	type ErrorIssueReadModelsServiceApi,
} from "@maple/backend-errors/ErrorIssueReadModelsService"
import { ErrorIssueWorkflowService } from "@maple/backend-errors/ErrorIssueWorkflowService"
import {
	InvestigationService,
	type InvestigationServiceApi,
} from "@maple/backend-errors/InvestigationService"
import { OrganizationService } from "@maple/backend-core/org/OrganizationService"
import { V2TransportErrorBoundaryLive } from "./error-envelope"
import {
	ApiV2RateLimiterAllowAllLayer,
	makeWarehouseServiceStub,
	Phase1ResourceStubsLayer,
	WarehouseServiceStubLayer,
} from "./v2-test-support"
import type {
	CompiledQueryStub,
	WarehouseServiceStubOverrides,
} from "@maple/backend-core/warehouse/warehouse-test-support"
import { SessionReplayReadService } from "@maple/backend-observability/session-replays/SessionReplayReadService"
import { ReplayBlobStore } from "@maple/backend-observability/session-replays/ReplayBlobStore"
import { UsersReadService } from "@maple/backend-observability/users/UsersReadService"
import { HttpV2InvestigationsLive } from "./investigations.http"
import { HttpV2AnomaliesLive } from "./anomalies.http"
import { HttpV2OrganizationLive } from "./organization.http"
import { HttpV2ErrorIssuesLive } from "./error-issues.http"
import { HttpV2SessionReplaysLive } from "./session-replays.http"
import { HttpV2UsersLive } from "./users.http"

/**
 * End-to-end HTTP tests for the Phase-1 remainder v2 groups (investigations,
 * anomalies, organization, session_replays). The backing services are stubbed
 * with fixtures so the tests assert the wire shape (snake_case, public IDs, list
 * envelope) and error mapping the handlers produce.
 */

const freshDb = useFreshTestDb()

const decodeInvId = Schema.decodeSync(InvestigationId)
const decodeAnomId = Schema.decodeSync(AnomalyIncidentId)
const decodeActorId = Schema.decodeSync(ActorId)
const decodeIssueId = Schema.decodeSync(ErrorIssueId)
const decodeIso = Schema.decodeSync(IsoDateTimeString)
const decodeTraceId = Schema.decodeSync(TraceId)
const decodeSpanId = Schema.decodeSync(SpanId)

const INV_UUID = "11111111-1111-4111-8111-111111111111"
const MISSING_INV_UUID = "33333333-3333-4333-8333-333333333333"
const ANOM_UUID = "22222222-2222-4222-8222-222222222222"
const MISSING_ANOM_UUID = "44444444-4444-4444-8444-444444444444"
const ISS_UUID = "55555555-5555-4555-8555-555555555555"
const ACTOR_UUID = "66666666-6666-4666-8666-666666666666"
const ERROR_INCIDENT_UUID = "77777777-7777-4777-8777-777777777777"
const INV_UUID_2 = "88888888-8888-4888-8888-888888888888"
const INV_UUID_3 = "99999999-9999-4999-8999-999999999999"
const CORRUPT_INV_UUID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
const ANOM_UUID_2 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
const ANOM_UUID_3 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"

const INV_ID = encodePublicId("inv", INV_UUID)
const MISSING_INV_ID = encodePublicId("inv", MISSING_INV_UUID)
const ANOM_ID = encodePublicId("anom", ANOM_UUID)
const MISSING_ANOM_ID = encodePublicId("anom", MISSING_ANOM_UUID)
const ISS_ID = encodePublicId("iss", ISS_UUID)
const ACTOR_ID = encodePublicId("actor", ACTOR_UUID)
const ERROR_INCIDENT_ID = encodePublicId("einc", ERROR_INCIDENT_UUID)
const CORRUPT_INV_ID = encodePublicId("inv", CORRUPT_INV_UUID)

const investigationFixture = new InvestigationDocument({
	id: decodeInvId(INV_UUID),
	status: "diagnosed",
	subject: new InvestigationIncidentSubject({
		type: "incident",
		incidentKind: "error",
		incidentId: ERROR_INCIDENT_UUID,
	}),
	snapshot: new InvestigationSubjectSnapshot({
		title: "Checkout failures",
		scope: "payments",
		status: "open",
		severity: "high",
		facts: [new InvestigationSnapshotFact({ label: "Service", value: "payments" })],
		references: [
			new InvestigationSnapshotReference({
				label: "Issue",
				url: `/errors/issues/${ISS_UUID}`,
			}),
		],
		incidentStartedAt: decodeIso("2026-07-15T09:10:00.000Z"),
		incidentEndedAt: null,
	}),
	report: new AiTriageResult({
		headline: "A database connection pool regression",
		summary: "Checkout failures increased after a deploy.",
		suspectedCause: "A database connection pool regression.",
		severityAssessment: "high",
		affectedScope: "payments checkout",
		evidence: [
			new AiTriageEvidence({
				traceIds: ["0123456789abcdef0123456789abcdef"],
				logPatterns: ["connection pool exhausted"],
				relatedServices: ["payments", "postgres"],
				note: "Failures begin at the deployment boundary.",
			}),
		],
		suggestedActions: ["Roll back the pool change."],
		confidence: "high",
	}),
	progress: null,
	model: "claude-opus-4-8",
	severity: "high",
	confidence: "high",
	seededBy: "system",
	createdBy: null,
	inputTokens: 120,
	outputTokens: 40,
	error: null,
	createdAt: decodeIso("2026-07-15T09:12:00.000Z"),
	startedAt: decodeIso("2026-07-15T09:12:05.000Z"),
	diagnosedAt: decodeIso("2026-07-15T09:12:42.000Z"),
	updatedAt: decodeIso("2026-07-15T09:12:42.000Z"),
})

const corruptInvestigationFixture = new InvestigationDocument({
	...investigationFixture,
	id: decodeInvId(CORRUPT_INV_UUID),
	subject: new InvestigationIncidentSubject({
		type: "incident",
		incidentKind: "error",
		incidentId: "legacy-invalid-incident-id",
	}),
})

const anomalyFixture = new AnomalyIncidentDocument({
	id: decodeAnomId(ANOM_UUID),
	detectorKey: "error_rate:payments:production",
	signalType: "error_rate",
	serviceName: "payments",
	deploymentEnv: "production",
	fingerprintHash: null,
	errorIssueId: null,
	status: "open",
	severity: "critical",
	openedValue: 0.12,
	baselineMedian: 0.01,
	baselineSigma: 0.004,
	thresholdValue: 0.05,
	lastObservedValue: 0.14,
	lastSampleCount: 4200,
	firstTriggeredAt: decodeIso("2026-07-15T09:12:00.000Z"),
	lastTriggeredAt: decodeIso("2026-07-15T09:18:00.000Z"),
	resolvedAt: null,
	resolveReason: null,
	triageStatus: "completed",
	fingerprints: [],
	reopenCount: 0,
	lastReopenedAt: null,
})

const investigationFixtures = [
	investigationFixture,
	new InvestigationDocument({
		...investigationFixture,
		id: decodeInvId(INV_UUID_2),
	}),
	new InvestigationDocument({
		...investigationFixture,
		id: decodeInvId(INV_UUID_3),
	}),
]

const anomalyFixtures = [
	anomalyFixture,
	new AnomalyIncidentDocument({
		...anomalyFixture,
		id: decodeAnomId(ANOM_UUID_2),
	}),
	new AnomalyIncidentDocument({
		...anomalyFixture,
		id: decodeAnomId(ANOM_UUID_3),
	}),
]

const settingsFixture = new AnomalyDetectorSettingsDocument({
	enabled: true,
	sensitivity: "normal",
	mutedSignals: [],
	includedEnvironments: [],
	updatedAt: decodeIso("2026-07-15T09:12:00.000Z"),
	updatedBy: null,
})

const timeseriesFixture = new AnomalyIncidentTimeseriesResponse({
	signalType: "error_rate",
	unit: "ratio",
	bucketSeconds: 300,
	buckets: [
		new AnomalyTimeseriesBucket({
			bucket: decodeIso("2026-07-15T09:10:00.000Z"),
			value: 0.12,
			sampleCount: 4200,
		}),
	],
	baselineMedian: 0.01,
	thresholdValue: 0.05,
})

const actorFixture = new ActorDocument({
	id: decodeActorId(ACTOR_UUID),
	type: "user",
	userId: null,
	agentName: null,
	model: null,
	capabilities: [],
	lastActiveAt: null,
})

const errorIncidentFixture = new ErrorIncidentDocument({
	id: Schema.decodeSync(ErrorIncidentDocument.fields.id)(ERROR_INCIDENT_UUID),
	issueId: decodeIssueId(ISS_UUID),
	status: "open",
	reason: "first_seen",
	firstTriggeredAt: decodeIso("2026-07-15T09:12:00.000Z"),
	lastTriggeredAt: decodeIso("2026-07-15T09:18:00.000Z"),
	resolvedAt: null,
	occurrenceCount: 12,
})

const REOPENED_INCIDENT_UUID = "00000000-0000-4000-8000-000000000022"
const reopenedIncidentFixture = new ErrorIncidentDocument({
	id: Schema.decodeSync(ErrorIncidentDocument.fields.id)(REOPENED_INCIDENT_UUID),
	issueId: decodeIssueId(ISS_UUID),
	status: "open",
	reason: "reopened",
	firstTriggeredAt: decodeIso("2026-07-15T10:12:00.000Z"),
	lastTriggeredAt: decodeIso("2026-07-15T10:18:00.000Z"),
	resolvedAt: null,
	occurrenceCount: 3,
})

const errorIssueFixture = new ErrorIssueDocument({
	id: decodeIssueId(ISS_UUID),
	kind: "error",
	fingerprintHash: "1234",
	fingerprintHashes: ["1234"],
	mergedIntoIssueId: null,
	serviceName: "checkout-api",
	exceptionType: "TimeoutError",
	exceptionMessage: "upstream timed out",
	errorLabel: "TimeoutError: upstream timed out",
	topFrame: "handler.ts:42",
	workflowState: "triage",
	priority: 0,
	severity: "critical",
	severitySource: "detector",
	sourceRef: null,
	assignedActor: actorFixture,
	leaseHolder: null,
	leaseExpiresAt: null,
	claimedAt: null,
	notes: null,
	firstSeenAt: decodeIso("2026-07-15T09:00:00.000Z"),
	lastSeenAt: decodeIso("2026-07-15T09:18:00.000Z"),
	occurrenceCount: 12,
	resolvedAt: null,
	lastResolvedAt: null,
	lastRegressedAt: null,
	regressionCount: 0,
	resolvedVersions: [],
	snoozeUntil: null,
	archivedAt: null,
	hasOpenIncident: true,
	commentCount: 0,
	openPullRequestCount: 0,
	mergedPullRequestCount: 0,
})

const errorIssueDetailFixture = new ErrorIssueDetailResponse({
	issue: errorIssueFixture,
	timeseries: [
		new ErrorIssueTimeseriesPoint({
			bucket: decodeIso("2026-07-15T09:00:00.000Z"),
			count: 12,
		}),
	],
	sampleTraces: [
		new ErrorIssueSampleTrace({
			traceId: Option.some(decodeTraceId("0123456789abcdef0123456789abcdef")),
			spanId: Option.some(decodeSpanId("0123456789abcdef")),
			serviceName: "checkout-api",
			timestamp: decodeIso("2026-07-15T09:18:00.000Z"),
			exceptionMessage: "upstream timed out",
			durationMicros: 1200,
			deploymentEnv: "production",
			serviceVersion: "",
			userId: "",
		}),
		// An occurrence with no span: an exception recorded on a log without trace context.
		new ErrorIssueSampleTrace({
			traceId: Option.none(),
			spanId: Option.none(),
			serviceName: "checkout-api",
			timestamp: decodeIso("2026-07-15T09:17:00.000Z"),
			exceptionMessage: "upstream timed out",
			durationMicros: 0,
			deploymentEnv: "production",
			serviceVersion: "",
			userId: "",
		}),
	],
	incidents: [errorIncidentFixture, reopenedIncidentFixture],
	environments: [new ErrorIssueEnvironment({ name: "production", count: 12 })],
	latestStacktrace: null,
	latestStack: null,
})

const die = () => Effect.die(new Error("not exercised in this test harness"))
const dieSync = (): never => {
	throw new Error("not exercised in this test harness")
}

/** Empty warehouse — enough to exercise the session_replays envelope + 404 paths. */
const noRows: CompiledQueryStub = (_tenant, compiled) =>
	compiledQueryOf(compiled).decodeRows([]).pipe(Effect.orDie)

/** The empty warehouse, with some methods replaced by a test that fills them. */
const warehouseStubWith = (overrides: WarehouseServiceStubOverrides = {}) =>
	makeWarehouseServiceStub({
		rawSqlQuery: () => Effect.succeed([]),
		compiledQuery: noRows,
		// Replay payload reads go through the bounded variant (they carry an explicit
		// response-byte ceiling), so the stub has to answer it too.
		compiledQueryBounded: (_tenant, compiled) =>
			compiledQueryOf(compiled).decodeRows([]).pipe(Effect.orDie),
		compiledQueryFirst: () => Effect.succeedNone,
		// Handlers warm the org route before fanning out; the real one resolves
		// route + capabilities, which this stub has nothing to resolve.
		warmRoute: () => Effect.void,
		ingest: () => Effect.void,
		...overrides,
	})

const warehouseStub = warehouseStubWith()

const decodeUserIds = Schema.decodeUnknownSync(
	Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) }),
)

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3486",
			MCP_PORT: "3487",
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

const ORG = Schema.decodeSync(OrgId)("org_phase1_e2e")
const USER = Schema.decodeSync(UserId)("user_phase1_e2e")

type InvestigationStartMode = "success" | "unavailable" | "restart_not_found"
type IssueReadFailure =
	| "none"
	| "persistence"
	| "warehouse_settings_unavailable"
	| "warehouse_config_decryption"

const makeHarness = (
	warehouseService: WarehouseQueryServiceApi = warehouseStub,
	issueReadFailure: IssueReadFailure = "none",
	investigationStartMode: InvestigationStartMode = "success",
	organization: { readonly smartAlertsShadow?: boolean } = {},
) => {
	const testDb = freshDb()
	const envLive = Env.layer.pipe(Layer.provideMerge(testConfig()))

	// Functional stubs for the groups under test — provided first so they win
	// over the inert stubs in Phase1ResourceStubsLayer.
	let lastIssueListCall: {
		readonly orgId: string
		readonly options: Parameters<ErrorIssueReadModelsServiceApi["listIssues"]>[1]
	} | null = null
	let lastIssueDetailCall: {
		readonly orgId: string
		readonly options: Parameters<ErrorIssueReadModelsServiceApi["getIssue"]>[2]
	} | null = null
	const issueReadFailureEffect = () => {
		switch (issueReadFailure) {
			// What WarehouseQueryService reports when the org's saved settings can't be read.
			case "warehouse_settings_unavailable":
				return Effect.fail(
					new WarehouseUpstreamError({
						message: "SECRET_CONFIG_LOOKUP_FAILURE",
						pipeName: "errorIssues",
						cause: new OrgClickHouseSettingsPersistenceError({
							message: "SECRET_CONFIG_LOOKUP_FAILURE",
						}),
					}),
				)
			case "warehouse_config_decryption":
				return Effect.fail(
					new OrgClickHouseSettingsEncryptionError({
						message: "SECRET_DECRYPTION_FAILURE",
					}),
				)
			default:
				return Effect.fail(new ErrorPersistenceError({ message: "database unavailable" }))
		}
	}
	// One issue whose workflow actions mutate it, so a test can read the change back.
	const storedIssue = Ref.makeUnsafe(errorIssueFixture)
	const issueActions: Array<Record<string, unknown>> = []
	/** Who each manual start and restart was stamped with, in order. */
	const manualStarters: Array<ManualStarter> = []
	const ensuredUsers: Array<string> = []
	const requireStoredIssue = (
		issueId: ErrorIssueId,
	): Effect.Effect<ErrorIssueDocument, ErrorIssueNotFoundError> =>
		issueId === errorIssueFixture.id
			? Ref.get(storedIssue)
			: Effect.fail(ErrorIssueNotFoundError.forIssue(issueId))
	const updateStoredIssue = (patch: Partial<ErrorIssueDocument>) =>
		Ref.updateAndGet(storedIssue, (current) => new ErrorIssueDocument({ ...current, ...patch }))
	const startInvestigation = () => {
		switch (investigationStartMode) {
			case "unavailable":
				return Effect.fail(
					new InvestigationAgentUnavailableError({
						message: "Agent unavailable",
					}),
				)
			default:
				return Effect.succeed(investigationFixture)
		}
	}
	const restartInvestigation = (): ReturnType<InvestigationServiceApi["restartInvestigation"]> =>
		investigationStartMode === "restart_not_found"
			? Effect.fail(
					new InvestigationNotFoundError({
						message: "No such investigation",
					}),
				)
			: startInvestigation()
	const functionalStubs = Layer.mergeAll(
		Layer.succeed(InvestigationService, {
			listInvestigations: (_org, options) => {
				const offset = options?.offset ?? 0
				return Effect.succeed(
					new InvestigationsListResponse({
						investigations: investigationFixtures.slice(offset, offset + (options?.limit ?? 100)),
					}),
				)
			},
			getInvestigation: (_org, id) =>
				id === investigationFixture.id
					? Effect.succeed(investigationFixture)
					: id === corruptInvestigationFixture.id
						? Effect.succeed(corruptInvestigationFixture)
						: Effect.fail(
								new InvestigationNotFoundError({
									message: `No such investigation: '${id}'`,
								}),
							),
			createInvestigation: () => Effect.succeed(investigationFixture),
			createAndStartInvestigation: (_org, by) => {
				manualStarters.push(by)
				return startInvestigation()
			},
			restartInvestigation: (_org, _id, by) =>
				Effect.sync(() => manualStarters.push(by)).pipe(Effect.andThen(restartInvestigation())),
			updateStatus: () => Effect.succeed(investigationFixture),
			recordProgress: die,
			failInvestigation: die,
			submitDiagnosis: die,
		}),
		Layer.succeed(AnomalyDetectionService, {
			runTick: die(),
			listIncidents: (_org, options) => {
				const offset = options?.offset ?? 0
				return Effect.succeed(
					new AnomalyIncidentsListResponse({
						incidents: anomalyFixtures.slice(offset, offset + (options?.limit ?? 100)),
					}),
				)
			},
			getIncident: (_org, id) =>
				id === anomalyFixture.id
					? Effect.succeed(anomalyFixture)
					: Effect.fail(
							new AnomalyIncidentNotFoundError({
								message: `No such incident: '${id}'`,
								incidentId: id,
							}),
						),
			resolveIncidentManually: (_org, id) =>
				id === anomalyFixture.id
					? Effect.succeed(anomalyFixture)
					: Effect.fail(
							new AnomalyIncidentNotFoundError({
								message: `No such incident: '${id}'`,
								incidentId: id,
							}),
						),
			countIncidentsByService: () =>
				Effect.succeed([
					{
						serviceName: anomalyFixture.serviceName,
						deploymentEnv: anomalyFixture.deploymentEnv,
						signalType: anomalyFixture.signalType,
						severity: anomalyFixture.severity,
						incidentCount: anomalyFixtures.length,
						lastTriggeredAt: anomalyFixture.lastTriggeredAt,
					},
				]),
			setIncidentIssue: () => Effect.succeed({ incident: anomalyFixture, previousIssueId: null }),
			getIncidentTimeseries: () => Effect.succeed(timeseriesFixture),
			getSettings: () => Effect.succeed(settingsFixture),
			updateSettings: () => Effect.succeed(settingsFixture),
		}),
		Layer.succeed(ErrorIssueReadModelsService, {
			listIssues: (orgId, options) => {
				lastIssueListCall = { orgId, options }
				if (issueReadFailure !== "none") {
					return issueReadFailureEffect()
				}
				return Effect.succeed(new ErrorIssuesListResponse({ issues: [errorIssueFixture] }))
			},
			getIssue: (orgId, issueId, options) => {
				lastIssueDetailCall = { orgId, options }
				return issueReadFailure !== "none"
					? issueReadFailureEffect()
					: issueId === errorIssueFixture.id
						? Effect.succeed(errorIssueDetailFixture)
						: Effect.fail(ErrorIssueNotFoundError.forIssue(issueId))
			},
			countOpenIssuesByService: () => Effect.succeed([]),
			countIssues: () => Effect.succeed(0),
			listIssueAffectedUsers: die,
			listIssueIncidents: die,
			listOpenIncidents: die,
			findIncident: die,
			listIncidentsOfIssues: die,
		}),
		// The anomalies group still exercises the issue-link audit mutation.
		Layer.succeed(ErrorsService, {
			transitionIssue: (_org, actorId, issueId, toState, opts) =>
				Effect.gen(function* () {
					const current = yield* requireStoredIssue(issueId)
					// `wontfix` stands in for a move the workflow refuses.
					if (toState === "wontfix") {
						return yield* new ErrorIssueTransitionError({
							message: `Cannot move from ${current.workflowState} to ${toState}`,
							issueId,
							fromState: current.workflowState,
							toState,
						})
					}
					issueActions.push({ action: "transition", actorId, opts })
					return yield* updateStoredIssue({ workflowState: toState, notes: opts?.note ?? null })
				}),
			claimIssue: (_org, actorId, issueId, leaseDurationMs) =>
				requireStoredIssue(issueId).pipe(
					Effect.tap(() =>
						Effect.sync(() => issueActions.push({ action: "claim", actorId, leaseDurationMs })),
					),
					Effect.andThen(
						updateStoredIssue({
							workflowState: "in_progress",
							leaseHolder: actorFixture,
							claimedAt: decodeIso("2026-07-15T10:00:00.000Z"),
						}),
					),
				),
			proposeFix: die,
			recordAnomalyLinkEvent: () => Effect.void,
			runTick: die(),
		}),
		Layer.succeed(ErrorIssueWorkflowService, {
			rowToIssue: dieSync,
			fingerprintHashesOf: die,
			recordEventAudit: () => Effect.void,
			requireIssue: die,
			issuesWithOpenIncidents: die,
			hydrateIssueRows: die,
			hydrateIssue: die,
			recordEvent: die,
			buildEvent: dieSync,
			applyTransitionInTx: die,
			applyTransition: die,
			heartbeatIssue: die,
			releaseIssue: (_org, actorId, issueId, opts) =>
				Effect.gen(function* () {
					const current = yield* requireStoredIssue(issueId)
					issueActions.push({ action: "release", actorId, opts })
					return yield* updateStoredIssue({
						workflowState: opts?.transitionTo ?? current.workflowState,
						leaseHolder: null,
						claimedAt: null,
					})
				}),
			setSeverity: (_org, actorId, issueId, severity, opts) =>
				requireStoredIssue(issueId).pipe(
					Effect.tap(() =>
						Effect.sync(() => issueActions.push({ action: "severity", actorId, opts })),
					),
					Effect.andThen(
						updateStoredIssue({ severity, severitySource: severity === null ? null : "manual" }),
					),
				),
			commentOnIssue: die,
			listIssueEvents: die,
		}),
		Layer.succeed(ErrorActorsService, {
			registerAgent: die,
			listAgents: die,
			lookupActor: die,
			ensureUserActor: (_org, userId) =>
				Effect.sync(() => ensuredUsers.push(userId)).pipe(Effect.as(actorFixture)),
			ensureSystemActor: die,
			ensureAgentActor: die,
			touchActor: die,
			collectActorDocs: die,
			findOwnedAgentActor: die,
		}),
		Layer.mock(OrganizationService)({
			retrieve: (orgId) =>
				Effect.succeed({
					...organization,
					id: orgId,
					name: "Acme Inc",
					slug: "acme",
					createdAtMs: Date.parse("2026-01-15T12:00:00.000Z"),
					imageUrl: null,
				}),
		}),
		Layer.succeed(WarehouseQueryService, warehouseService),
	)

	const servicesLive = Layer.mergeAll(
		ApiKeysService.layer,
		AuthService.layer,
		DashboardPersistenceService.layer,
		SharedDashboardService.layer,
	).pipe(Layer.provideMerge(Layer.mergeAll(envLive, testDb.layer)))

	const routes = HttpApiBuilder.layer(
		HttpApi.make("MapleApiV2").add(
			MapleApiV2.groups.anomalies,
			MapleApiV2.groups.errorIssues,
			MapleApiV2.groups.investigations,
			MapleApiV2.groups.organization,
			MapleApiV2.groups.sessionReplays,
			MapleApiV2.groups.users,
		),
	).pipe(
		Layer.provide(
			Layer.mergeAll(
				HttpV2InvestigationsLive,
				HttpV2AnomaliesLive,
				HttpV2OrganizationLive,
				HttpV2ErrorIssuesLive,
				HttpV2SessionReplaysLive.pipe(
					Layer.provide(
						Layer.effect(SessionReplayReadService, SessionReplayReadService.make).pipe(
							Layer.provide(ReplayBlobStore.layer),
						),
					),
				),
				HttpV2UsersLive.pipe(Layer.provide(Layer.effect(UsersReadService, UsersReadService.make))),
			),
		),
		Layer.provide(functionalStubs),
		Layer.provide(V2TransportErrorBoundaryLive),
		Layer.provide(Layer.merge(Phase1ResourceStubsLayer, WarehouseServiceStubLayer)),
		Layer.provideMerge(ApiAuthorizationV2Live),
		Layer.provideMerge(AuditLogService.layerMemory),
		Layer.provideMerge(ApiV2RateLimiterAllowAllLayer),
		Layer.provideMerge(servicesLive),
	)

	const { handler, dispose: disposeHandler } = HttpRouter.toWebHandler(
		routes.pipe(Layer.provide(HttpServer.layerServices)),
		{
			disableLogger: true,
		},
	)
	const runtime = ManagedRuntime.make(servicesLive)

	const request = async (
		method: string,
		path: string,
		options: { token?: string; body?: unknown } = {},
	) => {
		const response = await handler(
			new Request(`http://maple.test${path}`, {
				method,
				headers: {
					...(options.token !== undefined
						? { authorization: `Bearer ${options.token}` }
						: undefined),
					...(options.body !== undefined ? { "content-type": "application/json" } : undefined),
				},
				...(options.body === undefined ? undefined : { body: JSON.stringify(options.body) }),
			}),
			Context.empty(),
		)
		const text = await response.text()
		return {
			status: response.status,
			headers: response.headers,
			body: text.length > 0 ? JSON.parse(text) : null,
		}
	}

	const bootstrapKey = (
		scopes?: ReadonlyArray<string>,
		roles?: ReadonlyArray<string>,
		permissionCodes?: ReadonlyArray<number>,
	) =>
		runtime.runPromise(
			Effect.gen(function* () {
				const service = yield* ApiKeysService
				return yield* service.create(ORG, USER, {
					name: "phase1-test",
					...(scopes === undefined ? undefined : { scopes }),
					...(roles === undefined
						? undefined
						: {
								metadataJson: {
									source: "maple_cli",
									roles,
									deviceName: "laptop",
									...(permissionCodes === undefined
										? undefined
										: { permissions: permissionCodes }),
								},
							}),
				})
			}),
		)

	// A self-hosted root session: a dashboard user, which carries no scopes.
	const bootstrapSession = () =>
		runtime.runPromise(
			Effect.gen(function* () {
				const auth = yield* AuthService
				return (yield* auth.loginSelfHosted("test-root-password")).token
			}),
		)

	/** Runs a write against the harness's own database, to seed rows a read joins to. */
	const seedDb = <A, E>(effect: Effect.Effect<A, E, Database>) => runtime.runPromise(effect)

	return {
		request,
		bootstrapKey,
		bootstrapSession,
		seedDb,
		lastIssueListCall: () => lastIssueListCall,
		lastIssueDetailCall: () => lastIssueDetailCall,
		issueActions: () => issueActions,
		manualStarters: () => manualStarters,
		ensuredUsers: () => ensuredUsers,
		dispose: async () => {
			await disposeHandler()
			await runtime.dispose()
		},
	}
}

describe("v2 error_issues over HTTP", () => {
	it("lists bounded actionable service issues and retrieves rich detail", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["error_issues:read"])
		const list = await harness.request(
			"GET",
			"/v2/error_issues?service_name=checkout-api&actionable=true&sort=severity&limit=5",
			{ token: key.secret },
		)
		expect(list.status).toBe(200)
		expect(list.body).toMatchObject({
			object: "list",
			has_more: false,
			next_cursor: null,
		})
		expect(list.body.data[0]).toMatchObject({
			id: ISS_ID,
			object: "error_issue",
			service_name: "checkout-api",
			severity: "critical",
			has_open_incident: true,
			assigned_actor: { id: ACTOR_ID },
		})
		expect(harness.lastIssueListCall()).toMatchObject({
			orgId: ORG,
			options: {
				service: "checkout-api",
				actionable: true,
				sort: "severity",
				limit: 5,
			},
		})

		const detail = await harness.request(
			"GET",
			`/v2/error_issues/${ISS_ID}?start_time=2026-07-15T00%3A00%3A00.000Z&end_time=2026-07-16T00%3A00%3A00.000Z&bucket_seconds=300&sample_limit=10`,
			{ token: key.secret },
		)
		expect(detail.status).toBe(200)
		expect(detail.body.id).toBe(ISS_ID)
		expect(detail.body.timeseries[0].count).toBe(12)
		expect(detail.body.sample_traces[0].trace_id).toBe("0123456789abcdef0123456789abcdef")
		expect(detail.body.sample_traces[0].span_id).toBe("0123456789abcdef")
		// A sample with no span answers with null ids beside the one that has them.
		expect(detail.body.sample_traces[1]).toMatchObject({ trace_id: null, span_id: null })
		expect(detail.body.incidents[0].id).toBe(ERROR_INCIDENT_ID)
		expect(detail.body.incidents[0]).toMatchObject({ reason: "first_seen", open_reason: "first_seen" })
		// Reopened incidents keep `reason` within the pre-change closed enum for shipped iOS builds
		// while exposing the exact reason via the additive `open_reason` field.
		expect(detail.body.incidents[1]).toMatchObject({ reason: "first_seen", open_reason: "reopened" })
		expect(harness.lastIssueDetailCall()).toMatchObject({
			orgId: ORG,
			options: {
				startTime: "2026-07-15T00:00:00.000Z",
				endTime: "2026-07-16T00:00:00.000Z",
				bucketSeconds: 300,
				sampleLimit: 10,
			},
		})
		await harness.dispose()
	})

	it("enforces scope, validates cursor sort, and maps missing issues to 404", async () => {
		const harness = makeHarness()
		const wrongScope = await harness.bootstrapKey(["dashboards:read"])
		const forbidden = await harness.request("GET", "/v2/error_issues", {
			token: wrongScope.secret,
		})
		expect(forbidden.status).toBe(403)

		const key = await harness.bootstrapKey(["error_issues:read"])
		const mismatch = await harness.request(
			"GET",
			`/v2/error_issues?sort=severity&cursor=${encodeURIComponent("not-a-severity-cursor")}`,
			{ token: key.secret },
		)
		expect(mismatch.status).toBe(400)
		expect(mismatch.body.error.code).toBe("cursor_sort_mismatch")

		const invalidActionable = await harness.request("GET", "/v2/error_issues?actionable=false", {
			token: key.secret,
		})
		expect(invalidActionable.status).toBe(400)
		const overLimit = await harness.request("GET", "/v2/error_issues?limit=101", {
			token: key.secret,
		})
		expect(overLimit.status).toBe(400)

		const missingId = encodePublicId("iss", "99999999-9999-4999-8999-999999999991")
		const missing = await harness.request("GET", `/v2/error_issues/${missingId}`, { token: key.secret })
		expect(missing.status).toBe(404)
		expect(missing.body.error.code).toBe("error_issue_not_found")
		await harness.dispose()
	})

	it("triages an issue as the caller: transition, claim, severity, release", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["error_issues:write"])
		const call = (method: string, action: string, body: unknown) =>
			harness.request(method, `/v2/error_issues/${ISS_ID}/${action}`, { token: key.secret, body })

		const transitioned = await call("POST", "transitions", {
			to_state: "todo",
			note: "looking",
			expected_state: "triage",
		})
		expect(transitioned.status).toBe(200)
		expect(transitioned.body).toMatchObject({
			id: ISS_ID,
			object: "error_issue",
			workflow_state: "todo",
			notes: "looking",
		})

		const claimed = await call("POST", "claim", { lease_duration_seconds: 600 })
		expect(claimed.status).toBe(200)
		expect(claimed.body).toMatchObject({ workflow_state: "in_progress", lease_holder: { id: ACTOR_ID } })

		const severity = await call("PUT", "severity", { severity: "low" })
		expect(severity.status).toBe(200)
		expect(severity.body).toMatchObject({ severity: "low", severity_source: "manual" })

		const released = await call("POST", "release", { transition_to: "in_review" })
		expect(released.status).toBe(200)
		expect(released.body).toMatchObject({ workflow_state: "in_review", lease_holder: null })

		// Every action ran as the caller's user actor, with the wire fields translated.
		expect(harness.issueActions()).toEqual([
			{
				action: "transition",
				actorId: actorFixture.id,
				opts: { note: "looking", expectedState: "triage" },
			},
			{ action: "claim", actorId: actorFixture.id, leaseDurationMs: 600_000 },
			{ action: "severity", actorId: actorFixture.id, opts: { source: "manual" } },
			{ action: "release", actorId: actorFixture.id, opts: { transitionTo: "in_review" } },
		])
		expect(harness.ensuredUsers()).toHaveLength(4)
		await harness.dispose()
	})

	it("lets an analyst read an issue and refuses to let them triage it", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(undefined, ["org:analyst"])

		const read = await harness.request("GET", `/v2/error_issues/${ISS_ID}`, { token: key.secret })
		expect(read.status).toBe(200)

		const refused = await harness.request("POST", `/v2/error_issues/${ISS_ID}/transitions`, {
			token: key.secret,
			body: { to_state: "todo", expected_state: "triage" },
		})
		expect(refused.status).toBe(403)
		expect(refused.body.error.code).toBe("insufficient_permissions")
		expect(refused.body.error.message).toContain("You need Triage error issues")
		expect(harness.issueActions()).toEqual([])
		await harness.dispose()
	})

	it("refuses triage to a custom role that holds only telemetry:read", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(
			undefined,
			["org:custom"],
			Policy.encodePermissions(["telemetry:read"]),
		)

		const read = await harness.request("GET", `/v2/error_issues/${ISS_ID}`, { token: key.secret })
		expect(read.status).toBe(200)

		const refused = await harness.request("POST", `/v2/error_issues/${ISS_ID}/claim`, {
			token: key.secret,
			body: {},
		})
		expect(refused.status).toBe(403)
		expect(refused.body.error.message).toContain("You need Triage error issues")
		expect(harness.issueActions()).toEqual([])
		await harness.dispose()
	})

	it("maps refused transitions to 409, missing issues to 404, and needs write scope", async () => {
		const harness = makeHarness()
		const reader = await harness.bootstrapKey(["error_issues:read"])
		const readOnly = await harness.request("POST", `/v2/error_issues/${ISS_ID}/claim`, {
			token: reader.secret,
			body: {},
		})
		expect(readOnly.status).toBe(403)

		const key = await harness.bootstrapKey(["error_issues:write"])
		const refused = await harness.request("POST", `/v2/error_issues/${ISS_ID}/transitions`, {
			token: key.secret,
			body: { to_state: "wontfix" },
		})
		expect(refused.status).toBe(409)
		expect(refused.body.error.code).toBe("error_issue_transition_invalid")

		const missingId = encodePublicId("iss", "99999999-9999-4999-8999-999999999991")
		const missing = await harness.request("PUT", `/v2/error_issues/${missingId}/severity`, {
			token: key.secret,
			body: { severity: null },
		})
		expect(missing.status).toBe(404)
		expect(missing.body.error.code).toBe("error_issue_not_found")
		expect(harness.issueActions()).toEqual([])
		await harness.dispose()
	})

	it("maps list and rich-retrieve dependency failures to v2 503 errors", async () => {
		const harness = makeHarness(warehouseStub, "persistence")
		const key = await harness.bootstrapKey(["error_issues:read"])
		const list = await harness.request("GET", "/v2/error_issues", {
			token: key.secret,
		})
		expect(list.status).toBe(503)
		expect(list.body.error.type).toBe("api_error")

		const detail = await harness.request("GET", `/v2/error_issues/${ISS_ID}`, {
			token: key.secret,
		})
		expect(detail.status).toBe(503)
		expect(detail.body.error.type).toBe("api_error")
		await harness.dispose()
	})

	it("answers an unreadable warehouse settings row as a retryable warehouse outage", async () => {
		const harness = makeHarness(warehouseStub, "warehouse_settings_unavailable")
		const key = await harness.bootstrapKey(["error_issues:read"])
		const response = await harness.request("GET", "/v2/error_issues", { token: key.secret })

		expect(response.status).toBe(503)
		expect(response.body.error).toMatchObject({
			_tag: "@maple/http/errors/WarehouseUpstreamError",
			code: "warehouse_unavailable",
			retryable: true,
			recovery: "retry",
		})
		expect(JSON.stringify(response.body)).not.toContain("SECRET_CONFIG_LOOKUP_FAILURE")
		await harness.dispose()
	})

	it("preserves and redacts a non-retryable warehouse configuration failure", async () => {
		const harness = makeHarness(warehouseStub, "warehouse_config_decryption")
		const key = await harness.bootstrapKey(["error_issues:read"])
		const response = await harness.request("GET", "/v2/error_issues", { token: key.secret })

		expect(response.status).toBe(500)
		expect(response.body.error).toMatchObject({
			_tag: "@maple/http/errors/OrgClickHouseSettingsEncryptionError",
			code: "clickhouse_settings_encryption_failed",
			retryable: false,
			recovery: "contact_support",
		})
		expect(JSON.stringify(response.body)).not.toContain("SECRET_DECRYPTION_FAILURE")
		await harness.dispose()
	})
})

describe("v2 investigations over HTTP", () => {
	it("lists and retrieves with wire shapes", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()

		const list = await harness.request("GET", "/v2/investigations", {
			token: key.secret,
		})
		expect(list.status).toBe(200)
		expect(list.body.object).toBe("list")
		expect(list.body.data).toHaveLength(3)
		expect(list.body.data[0].id).toBe(INV_ID)
		expect(list.body.data[0].object).toBe("investigation")
		expect(list.body.data[0].seeded_by).toBe("system")
		expect(list.body.data[0].subject).toEqual({
			type: "incident",
			incident_kind: "error",
			incident_id: ERROR_INCIDENT_ID,
			issue_id: null,
		})
		expect(list.body.data[0].snapshot).toEqual({
			title: "Checkout failures",
			scope: "payments",
			status: "open",
			severity: "high",
			facts: [{ label: "Service", value: "payments" }],
			references: [{ label: "Issue", url: `/errors/issues/${ISS_UUID}` }],
			incident_started_at: "2026-07-15T09:10:00.000Z",
			incident_ended_at: null,
		})
		expect(list.body.data[0].report).toEqual({
			headline: "A database connection pool regression",
			summary: "Checkout failures increased after a deploy.",
			suspected_cause: "A database connection pool regression.",
			severity_assessment: "high",
			affected_scope: "payments checkout",
			evidence: [
				{
					trace_ids: ["0123456789abcdef0123456789abcdef"],
					log_patterns: ["connection pool exhausted"],
					related_services: ["payments", "postgres"],
					note: "Failures begin at the deployment boundary.",
				},
			],
			suggested_actions: ["Roll back the pool change."],
			confidence: "high",
		})
		expect(list.body.data[0].created_at).toBe("2026-07-15T09:12:00.000Z")

		const got = await harness.request("GET", `/v2/investigations/${INV_ID}`, {
			token: key.secret,
		})
		expect(got.status).toBe(200)
		expect(got.body.id).toBe(INV_ID)
		await harness.dispose()
	})

	it("sanitizes a corrupt legacy investigation subject", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()
		const response = await harness.request("GET", `/v2/investigations/${CORRUPT_INV_ID}`, {
			token: key.secret,
		})
		expect(response.status).toBe(500)
		expect(response.body.error).toMatchObject({
			_tag: "@maple/http/investigations/InvestigationDataCorruptionError",
			type: "api_error",
			code: "investigation_data_corrupt",
		})
		expect(JSON.stringify(response.body)).not.toContain("legacy-invalid-incident-id")
		await harness.dispose()
	})

	it("maps a missing investigation to not_found_error", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()

		const missing = await harness.request("GET", `/v2/investigations/${MISSING_INV_ID}`, {
			token: key.secret,
		})
		expect(missing.status).toBe(404)
		expect(missing.body.error.type).toBe("not_found_error")
		expect(missing.body.error.code).toBe("investigation_not_found")
		await harness.dispose()
	})

	it("stamps a start and a restart with whether the credential could read data sources", async () => {
		const harness = makeHarness()
		const freeform = {
			subject: {
				type: "freeform",
				title: "payments",
				prompt: "list the payments table",
				context_refs: [],
			},
		}
		// What a run always reads, and nothing beyond it: data sources are not among them.
		const runScopes = [
			...Arr.map(INVESTIGATION_READ_FAMILIES, (family) => `${family}:read`),
			"investigations:write",
		]
		const withoutDataSources = await harness.bootstrapKey(runScopes)
		const withDataSources = await harness.bootstrapKey([...runScopes, "data_sources:read"])
		const session = await harness.bootstrapSession()
		// One after the other, so the starters are recorded in the order they are asserted.
		const created = await harness.request("POST", "/v2/investigations", {
			token: withoutDataSources.secret,
			body: freeform,
		})
		const restarted = await harness.request("POST", `/v2/investigations/${INV_ID}/restart`, {
			token: withoutDataSources.secret,
		})
		const scoped = await harness.request("POST", "/v2/investigations", {
			token: withDataSources.secret,
			body: freeform,
		})
		const signedIn = await harness.request("POST", "/v2/investigations", {
			token: session,
			body: freeform,
		})
		expect([created.status, restarted.status, scoped.status, signedIn.status]).toEqual([
			200, 200, 200, 200,
		])
		expect(Arr.map(harness.manualStarters(), (starter) => starter.mayReadDataSources)).toEqual([
			false,
			false,
			true,
			true,
		])
	})

	it("creates from incident and freeform subjects and updates status", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()

		// Incident subject: exercises the wire→internal subject mapper (with iss_ id).
		const createdIncident = await harness.request("POST", "/v2/investigations", {
			token: key.secret,
			body: {
				subject: {
					type: "incident",
					incident_kind: "error",
					incident_id: ERROR_INCIDENT_ID,
					issue_id: ISS_ID,
				},
			},
		})
		expect(createdIncident.status).toBe(200)
		expect(createdIncident.body.object).toBe("investigation")

		// Freeform subject: exercises the other union branch (context_refs passthrough).
		const createdFreeform = await harness.request("POST", "/v2/investigations", {
			token: key.secret,
			body: {
				subject: {
					type: "freeform",
					title: "why slow",
					prompt: "investigate p99",
					context_refs: [{ kind: "service", name: "payments" }],
				},
			},
		})
		expect(createdFreeform.status).toBe(200)

		const updated = await harness.request("POST", `/v2/investigations/${INV_ID}/status`, {
			token: key.secret,
			body: { status: "resolved" },
		})
		expect(updated.status).toBe(200)
		expect(updated.body.object).toBe("investigation")
		await harness.dispose()
	})

	it("restarts an investigation and maps a missing restart target", async () => {
		const successHarness = makeHarness()
		const successKey = await successHarness.bootstrapKey()
		const restarted = await successHarness.request("POST", `/v2/investigations/${INV_ID}/restart`, {
			token: successKey.secret,
		})
		expect(restarted.status).toBe(200)
		expect(restarted.body.id).toBe(INV_ID)
		await successHarness.dispose()

		const missingHarness = makeHarness(warehouseStub, "none", "restart_not_found")
		const missingKey = await missingHarness.bootstrapKey()
		const missing = await missingHarness.request("POST", `/v2/investigations/${MISSING_INV_ID}/restart`, {
			token: missingKey.secret,
		})
		expect(missing.status).toBe(404)
		expect(missing.body.error.code).toBe("investigation_not_found")
		await missingHarness.dispose()
	})

	it("preserves the exact unavailable-start failure", async () => {
		const createBody = {
			subject: {
				type: "freeform",
				title: "quota test",
				prompt: "investigate",
				context_refs: [],
			},
		}

		const unavailableHarness = makeHarness(warehouseStub, "none", "unavailable")
		const unavailableKey = await unavailableHarness.bootstrapKey()
		const unavailable = await unavailableHarness.request("POST", "/v2/investigations", {
			token: unavailableKey.secret,
			body: createBody,
		})
		expect(unavailable.status).toBe(503)
		expect(unavailable.body.error.code).toBe("investigation_agent_unavailable")
		expect(unavailable.body.error._tag).toBe(
			"@maple/http/investigations/InvestigationAgentUnavailableError",
		)
		expect(unavailable.body.error.retryable).toBe(true)
		await unavailableHarness.dispose()
	})

	it("starts a run only for callers that can read everything the agent reads", async () => {
		const harness = makeHarness()
		const start = (token: string) =>
			Promise.all([
				harness.request("POST", "/v2/investigations", {
					token,
					body: { subject: { type: "freeform", title: "t", prompt: "p", context_refs: [] } },
				}),
				harness.request("POST", `/v2/investigations/${INV_ID}/restart`, { token }),
			]).then((responses) => Arr.map(responses, (response) => response.status))

		const narrow = await harness.bootstrapKey(["investigations:write"])
		expect(await start(narrow.secret)).toEqual([403, 403])
		const telemetryOnly = await harness.bootstrapKey([
			"investigations:write",
			"traces:read",
			"logs:read",
			"metrics:read",
		])
		expect(await start(telemetryOnly.secret)).toEqual([403, 403])

		const reads = Arr.map(
			[
				"traces",
				"logs",
				"metrics",
				"services",
				"service_map",
				"error_issues",
				"session_replays",
				"alerts",
				"anomalies",
				"dashboards",
				"sources",
				"instrumentation",
				"integrations",
			],
			(family) => `${family}:read`,
		)
		const covered = await harness.bootstrapKey(["investigations:write", ...reads])
		const unscoped = await harness.bootstrapKey()
		const session = await harness.bootstrapSession()
		for (const token of [covered.secret, unscoped.secret, session]) {
			expect(await start(token)).toEqual([200, 200])
		}
		await harness.dispose()
	})
})

describe("v2 anomalies over HTTP", () => {
	it("lists incidents and reads settings with wire shapes", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()

		const list = await harness.request("GET", "/v2/anomalies/incidents", {
			token: key.secret,
		})
		expect(list.status).toBe(200)
		expect(list.body.object).toBe("list")
		expect(list.body.data[0].id).toBe(ANOM_ID)
		expect(list.body.data[0].object).toBe("anomaly_incident")
		expect(list.body.data[0].signal_type).toBe("error_rate")
		expect(list.body.data[0].error_issue_id).toBeNull()
		expect(list.body.data[0].baseline_median).toBe(0.01)

		const settings = await harness.request("GET", "/v2/anomalies/settings", {
			token: key.secret,
		})
		expect(settings.status).toBe(200)
		expect(settings.body.object).toBe("anomaly_settings")
		expect(settings.body.enabled).toBe(true)
		expect(settings.body.muted_signals).toEqual([])
		expect(settings.body.included_environments).toEqual([])
		await harness.dispose()
	})

	// The static aggregate path shares a prefix with `/incidents/:id`, so this
	// also pins that it is not swallowed by the param route as a public ID.
	it("aggregates incidents by service without paging the list", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()

		const counts = await harness.request("GET", "/v2/anomalies/incidents/service_counts", {
			token: key.secret,
		})
		expect(counts.status).toBe(200)
		expect(counts.body.object).toBe("list")
		expect(counts.body.has_more).toBe(false)
		expect(counts.body.next_cursor).toBeNull()
		expect(counts.body.data[0]).toEqual({
			object: "anomaly_service_count",
			service_name: "payments",
			deployment_env: "production",
			signal_type: "error_rate",
			severity: "critical",
			incident_count: 3,
			last_triggered_at: "2026-07-15T09:18:00.000Z",
		})
		await harness.dispose()
	})

	it("retrieves a single incident, its timeseries, and 404s a missing one", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()

		const got = await harness.request("GET", `/v2/anomalies/incidents/${ANOM_ID}`, { token: key.secret })
		expect(got.status).toBe(200)
		expect(got.body.id).toBe(ANOM_ID)
		expect(got.body.fingerprints).toEqual([])
		expect(got.body.first_triggered_at).toBe("2026-07-15T09:12:00.000Z")

		const ts = await harness.request("GET", `/v2/anomalies/incidents/${ANOM_ID}/timeseries`, {
			token: key.secret,
		})
		expect(ts.status).toBe(200)
		expect(ts.body.object).toBe("anomaly_incident.timeseries")
		expect(ts.body.bucket_seconds).toBe(300)
		expect(ts.body.buckets[0].sample_count).toBe(4200)

		const missing = await harness.request("GET", `/v2/anomalies/incidents/${MISSING_ANOM_ID}`, {
			token: key.secret,
		})
		expect(missing.status).toBe(404)
		expect(missing.body.error.type).toBe("not_found_error")
		await harness.dispose()
	})

	it("resolves an incident, links an issue (audit path), and updates settings (admin gate)", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()

		const resolved = await harness.request("POST", `/v2/anomalies/incidents/${ANOM_ID}/resolve`, {
			token: key.secret,
		})
		expect(resolved.status).toBe(200)
		expect(resolved.body.object).toBe("anomaly_incident")

		// Exercises the ensureUserActor + recordAnomalyLinkEvent enrichment.
		const linked = await harness.request("PUT", `/v2/anomalies/incidents/${ANOM_ID}/issue`, {
			token: key.secret,
			body: { issue_id: ISS_ID },
		})
		expect(linked.status).toBe(200)
		expect(linked.body.id).toBe(ANOM_ID)

		// API-key tenants are `root` → the admin gate passes.
		const updated = await harness.request("PATCH", "/v2/anomalies/settings", {
			token: key.secret,
			body: { sensitivity: "high" },
		})
		expect(updated.status).toBe(200)
		expect(updated.body.object).toBe("anomaly_settings")
		await harness.dispose()
	})
})

describe("v2 database-backed list pagination", () => {
	it("continues investigations and anomalies from the requested cursor", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()

		for (const path of ["/v2/investigations", "/v2/anomalies/incidents"]) {
			const first = await harness.request("GET", `${path}?limit=1`, {
				token: key.secret,
			})
			expect(first.status).toBe(200)
			expect(first.body.data).toHaveLength(1)
			expect(first.body.has_more).toBe(true)
			expect(first.body.next_cursor).toMatch(/^off_/)

			const second = await harness.request("GET", `${path}?limit=1&cursor=${first.body.next_cursor}`, {
				token: key.secret,
			})
			expect(second.status).toBe(200)
			expect(second.body.data).toHaveLength(1)
			expect(second.body.data[0].id).not.toBe(first.body.data[0].id)
		}

		await harness.dispose()
	})
})

describe("v2 organization over HTTP", () => {
	it("retrieves the org identity with wire shape", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()

		const org = await harness.request("GET", "/v2/organization", {
			token: key.secret,
		})
		expect(org.status).toBe(200)
		expect(org.body.object).toBe("organization")
		expect(org.body.id).toBe(ORG)
		expect(org.body.name).toBe("Acme Inc")
		expect(org.body.slug).toBe("acme")
		expect(org.body.created_at).toBe("2026-01-15T12:00:00.000Z")
		expect(org.body).not.toHaveProperty("smart_alerts_shadow")
		await harness.dispose()
	})

	it.each([true, false])(
		"only emits smart_alerts_shadow for opt-in (flag %s)",
		async (smartAlertsShadow) => {
			const harness = makeHarness(warehouseStub, "none", "success", { smartAlertsShadow })
			const key = await harness.bootstrapKey()
			const org = await harness.request("GET", "/v2/organization", { token: key.secret })
			expect(org.status).toBe(200)
			if (smartAlertsShadow) {
				expect(org.body).toHaveProperty("smart_alerts_shadow", true)
			} else {
				expect(org.body).not.toHaveProperty("smart_alerts_shadow")
			}
			await harness.dispose()
		},
	)
})

describe("v2 session_replays over HTTP", () => {
	it("returns an empty search envelope and 404s a missing session", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()

		const search = await harness.request("POST", "/v2/session_replays/search", {
			token: key.secret,
			body: {
				start_time: "2026-07-15T00:00:00.000Z",
				end_time: "2026-07-16T00:00:00.000Z",
			},
		})
		expect(search.status).toBe(200)
		expect(search.body.object).toBe("list")
		expect(search.body.data).toEqual([])
		expect(search.body.has_more).toBe(false)
		expect(search.body.next_cursor).toBeNull()

		const missing = await harness.request(
			"GET",
			`/v2/session_replays/${encodePublicId("srep", "sess_missing")}`,
			{
				token: key.secret,
			},
		)
		expect(missing.status).toBe(404)
		expect(missing.body.error.type).toBe("not_found_error")
		await harness.dispose()
	})

	it("rejects a malformed timestamp with invalid_request_error", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()

		const bad = await harness.request("POST", "/v2/session_replays/search", {
			token: key.secret,
			body: { start_time: "not-a-date", end_time: "2026-07-16T00:00:00.000Z" },
		})
		expect(bad.status).toBe(400)
		expect(bad.body.error.type).toBe("invalid_request_error")
		await harness.dispose()
	})

	it("allows read-scoped keys on search and for_trace, and rejects malformed cursors", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["session_replays:read"])
		const window = {
			start_time: "2026-07-15T00:00:00.000Z",
			end_time: "2026-07-16T00:00:00.000Z",
		}

		const search = await harness.request("POST", "/v2/session_replays/search", {
			token: key.secret,
			body: window,
		})
		expect(search.status).toBe(200)

		const forTrace = await harness.request("POST", "/v2/session_replays/for_trace", {
			token: key.secret,
			body: { ...window, trace_id: "0123456789abcdef0123456789abcdef" },
		})
		expect(forTrace.status).toBe(200)
		expect(forTrace.body).toMatchObject({
			object: "list",
			data: [],
			has_more: false,
		})

		const invalidCursor = await harness.request("POST", "/v2/session_replays/for_trace", {
			token: key.secret,
			body: {
				...window,
				trace_id: "0123456789abcdef0123456789abcdef",
				cursor: "garbage",
			},
		})
		expect(invalidCursor.status).toBe(400)
		expect(invalidCursor.body.error.code).toBe("parameter_invalid")
		await harness.dispose()
	})

	it("paginates transcripts beyond the query engine's old 100-row default", async () => {
		const transcriptRows = Array.from({ length: 105 }, (_, seq) => ({
			timestamp: `2026-07-15T09:12:${Str.padStart(2, "0")(String(seq % 60))}.000Z`,
			seq,
			type: seq % 2 === 0 ? "navigation" : "network",
			url: "https://example.com",
			traceId: "",
			level: "",
			message: "",
			targetSelector: "",
			targetText: "",
			netMethod: seq % 2 === 0 ? "" : "GET",
			netUrl: seq % 2 === 0 ? "" : "https://example.com/api",
			netStatus: seq % 2 === 0 ? 0 : 200,
			netDurationMs: seq % 2 === 0 ? 0 : 12,
			errorStack: "",
			// The transcript query also selects the custom-event props. Rows decode
			// against the compiled query's derived schema, so the fixture carries
			// every column the SELECT names.
			attributes: "{}",
		}))
		const transcriptWarehouse = warehouseStubWith({
			compiledQuery: (_tenant, compiled, options) => {
				if (options?.context !== "v2SessionTranscript") {
					return compiledQueryOf(compiled).decodeRows([]).pipe(Effect.orDie)
				}
				const match = /LIMIT\s+(\d+)\s+OFFSET\s+(\d+)/i.exec(compiledQueryOf(compiled).sql)
				const limit = Number(match?.[1] ?? 100)
				const offset = Number(match?.[2] ?? 0)
				return compiledQueryOf(compiled)
					.decodeRows(transcriptRows.slice(offset, offset + limit))
					.pipe(Effect.orDie)
			},
		})
		const harness = makeHarness(transcriptWarehouse)
		const key = await harness.bootstrapKey()
		const sessionId = encodePublicId("srep", "sess_105_events")

		const first = await harness.request("GET", `/v2/session_replays/${sessionId}/transcript?limit=100`, {
			token: key.secret,
		})
		expect(first.status).toBe(200)
		expect(first.body.data).toHaveLength(100)
		expect(first.body.has_more).toBe(true)
		expect(first.body.data[0].level).toBeNull()
		expect(first.body.data[0].net_status).toBeNull()

		const second = await harness.request(
			"GET",
			`/v2/session_replays/${sessionId}/transcript?limit=100&cursor=${encodeURIComponent(first.body.next_cursor)}`,
			{ token: key.secret },
		)
		expect(second.status).toBe(200)
		expect(second.body.data).toHaveLength(5)
		expect(second.body.data[0].seq).toBe(100)
		expect(second.body.has_more).toBe(false)
		expect(second.body.next_cursor).toBeNull()

		// A transcript page goes past the shared list cap, so the dashboard reads it in one trip.
		const whole = await harness.request("GET", `/v2/session_replays/${sessionId}/transcript?limit=1000`, {
			token: key.secret,
		})
		expect(whole.status).toBe(200)
		expect(whole.body.data).toHaveLength(105)
		expect(whole.body.has_more).toBe(false)

		const tooWide = await harness.request(
			"GET",
			`/v2/session_replays/${sessionId}/transcript?limit=1001`,
			{
				token: key.secret,
			},
		)
		expect(tooWide.status).toBe(400)
		await harness.dispose()
	})

	it("404s events and transcript when the parent session does not exist", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()
		const missingId = encodePublicId("srep", "sess_missing")

		for (const child of ["events", "transcript"]) {
			const response = await harness.request("GET", `/v2/session_replays/${missingId}/${child}`, {
				token: key.secret,
			})
			expect(response.status).toBe(404)
			expect(response.body.error.type).toBe("not_found_error")
		}
		await harness.dispose()
	})

	// A session's rrweb payload is unbounded by construction — ingest accepts up
	// to 1 GiB and the p99 is ~594 MB. Reading it all at once buffered the whole
	// payload into a 128 MB Worker; the abort was classified as a transient
	// warehouse fault, retried twice more, and returned "service unavailable".
	// These pin the shape that replaced it.
	describe("bounded replay reads", () => {
		const chunkRows = Array.from({ length: 40 }, (_, seq) => ({
			chunkSeq: seq,
			timestamp: "2026-05-26 08:29:26.243",
			durationMs: 5_000,
			eventCount: 10,
			byteSize: 100_000,
			events: "[]",
			isCheckpoint: seq % 20 === 0 ? 1 : 0,
			retentionDays: 30,
		}))

		/** Serves rows honouring the ChunkSeq predicates + LIMIT/OFFSET in the SQL. */
		const chunkWarehouse = (): WarehouseQueryServiceApi => {
			const serve = (sql: string) => {
				const from = Number(/ChunkSeq >= (\d+)/.exec(sql)?.[1] ?? 0)
				const to = Number(/ChunkSeq <= (\d+)/.exec(sql)?.[1] ?? Number.MAX_SAFE_INTEGER)
				const limit = Number(/LIMIT\s+(\d+)/i.exec(sql)?.[1] ?? chunkRows.length)
				const offset = Number(/OFFSET\s+(\d+)/i.exec(sql)?.[1] ?? 0)
				return Arr.filter(chunkRows, (row) => row.chunkSeq >= from && row.chunkSeq <= to).slice(
					offset,
					offset + limit,
				)
			}
			return warehouseStubWith({
				compiledQuery: (_tenant, compiled) =>
					compiledQueryOf(compiled)
						.decodeRows(serve(compiledQueryOf(compiled).sql))
						.pipe(Effect.orDie),
				compiledQueryBounded: (_tenant, compiled) =>
					compiledQueryOf(compiled)
						.decodeRows(serve(compiledQueryOf(compiled).sql))
						.pipe(Effect.orDie),
			})
		}

		it("serves a manifest with no payloads, and the caps a client must size against", async () => {
			const harness = makeHarness(chunkWarehouse())
			const key = await harness.bootstrapKey()
			const sessionId = encodePublicId("srep", "sess_manifest")

			const response = await harness.request("GET", `/v2/session_replays/${sessionId}/manifest`, {
				token: key.secret,
			})
			expect(response.status).toBe(200)
			expect(response.body.object).toBe("session_replay.manifest")
			expect(response.body.chunk_count).toBe(40)
			expect(response.body.total_byte_size).toBe(4_000_000)
			expect(response.body.truncated).toBe(false)
			// The whole point: the timeline arrives without the payload.
			expect(response.body.chunks[0]).not.toHaveProperty("events")
			// Playback anchors on the recording's own clock, not the receipt time.
			expect(response.body.chunks[0].is_checkpoint).toBe(true)
			// Echoed so a client never hardcodes a cap that can drift from ours.
			expect(response.body.max_chunks_per_request).toBe(40)
			await harness.dispose()
		})

		it("returns only the requested chunk range", async () => {
			const harness = makeHarness(chunkWarehouse())
			const key = await harness.bootstrapKey()
			const sessionId = encodePublicId("srep", "sess_ranged")

			const response = await harness.request(
				"GET",
				`/v2/session_replays/${sessionId}/events?from_chunk_seq=16&to_chunk_seq=31&limit=16`,
				{ token: key.secret },
			)
			expect(response.status).toBe(200)
			expect(response.body.data).toHaveLength(16)
			expect(response.body.data[0].chunk_seq).toBe(16)
			expect(response.body.data[15].chunk_seq).toBe(31)
			await harness.dispose()
		})

		it("clamps a range wider than the per-request cap instead of rejecting it", async () => {
			// One chunk over the cap should still return data — only an oversized
			// *payload* is refused, and that is the warehouse's call, not arithmetic.
			const harness = makeHarness(chunkWarehouse())
			const key = await harness.bootstrapKey()
			const sessionId = encodePublicId("srep", "sess_clamped")

			const response = await harness.request(
				"GET",
				`/v2/session_replays/${sessionId}/events?from_chunk_seq=0&to_chunk_seq=9999&limit=100`,
				{ token: key.secret },
			)
			expect(response.status).toBe(200)
			expect(response.body.data.length).toBeLessThanOrEqual(40)
			expect(response.body.data[0].chunk_seq).toBe(0)
			await harness.dispose()
		})

		it("serves a session that never produced a checkpoint", async () => {
			// The SDK's over-cap buffer guard drops the batch holding the opening
			// snapshot, so some existing recordings have no checkpoint anywhere.
			// The manifest must still describe them — the client anchors on chunk 0.
			const legacyRows = Arr.map(chunkRows, (row) => ({ ...row, isCheckpoint: 0 }))
			const harness = makeHarness(
				warehouseStubWith({
					compiledQuery: (_tenant, compiled) =>
						compiledQueryOf(compiled).decodeRows(legacyRows).pipe(Effect.orDie),
					compiledQueryBounded: (_tenant, compiled) =>
						compiledQueryOf(compiled).decodeRows(legacyRows).pipe(Effect.orDie),
				}),
			)
			const key = await harness.bootstrapKey()
			const sessionId = encodePublicId("srep", "sess_legacy")

			const response = await harness.request("GET", `/v2/session_replays/${sessionId}/manifest`, {
				token: key.secret,
			})
			expect(response.status).toBe(200)
			expect(response.body.chunk_count).toBe(40)
			expect(response.body.chunks.every((c: { is_checkpoint: boolean }) => !c.is_checkpoint)).toBe(true)
			await harness.dispose()
		})

		it("coerces JSON-quoted 64-bit ints from the ClickHouse wire format", async () => {
			// Backends that refuse `output_format_json_quote_64bit_integers=0` return
			// UInt64s as strings. Schema.Number rejects those, which would surface as
			// a bodyless 500 — hence the Number() coercion in both handlers.
			const quotedRows = Arr.map(chunkRows.slice(0, 2), (row) => ({
				...row,
				byteSize: String(row.byteSize),
				eventCount: String(row.eventCount),
			}))
			const harness = makeHarness(
				warehouseStubWith({
					compiledQuery: (_tenant, compiled) =>
						compiledQueryOf(compiled).decodeRows(quotedRows).pipe(Effect.orDie),
					compiledQueryBounded: (_tenant, compiled) =>
						compiledQueryOf(compiled).decodeRows(quotedRows).pipe(Effect.orDie),
				}),
			)
			const key = await harness.bootstrapKey()
			const sessionId = encodePublicId("srep", "sess_quoted")

			const manifest = await harness.request("GET", `/v2/session_replays/${sessionId}/manifest`, {
				token: key.secret,
			})
			expect(manifest.status).toBe(200)
			expect(manifest.body.total_byte_size).toBe(200_000)

			const events = await harness.request(
				"GET",
				`/v2/session_replays/${sessionId}/events?from_chunk_seq=0&to_chunk_seq=1`,
				{ token: key.secret },
			)
			expect(events.status).toBe(200)
			expect(events.body.data[0].byte_size).toBe(100_000)
			await harness.dispose()
		})

		it("keeps pagination honest when the caller asks for more than the cap", async () => {
			// `limit=100` is inside the public 1–100 range but above the per-request
			// chunk cap. Unclamped, the lookahead asks for 101 rows, gets the SQL
			// cap of 41, and concludes 41 <= 100 means "no more pages" — a short
			// page reported as complete, silently dropping the rest of the session.
			// 60 chunks: more than one capped page, so a page that claims to be the
			// last one is provably wrong.
			const manyRows = Array.from({ length: 60 }, (_, seq) => ({
				...chunkRows[0],
				chunkSeq: seq,
			}))
			const harness = makeHarness(
				warehouseStubWith({
					compiledQueryBounded: (_tenant, compiled) => {
						const limit = Number(
							/LIMIT\s+(\d+)/i.exec(compiledQueryOf(compiled).sql)?.[1] ?? manyRows.length,
						)
						const offset = Number(/OFFSET\s+(\d+)/i.exec(compiledQueryOf(compiled).sql)?.[1] ?? 0)
						return compiledQueryOf(compiled)
							.decodeRows(manyRows.slice(offset, offset + limit))
							.pipe(Effect.orDie)
					},
				}),
			)
			const key = await harness.bootstrapKey()
			const sessionId = encodePublicId("srep", "sess_bigpage")

			const response = await harness.request(
				"GET",
				`/v2/session_replays/${sessionId}/events?limit=100`,
				{ token: key.secret },
			)
			expect(response.status).toBe(200)
			expect(response.body.data.length).toBeLessThanOrEqual(40)
			// 60 chunks exist and the page is capped at 40, so there is a next page.
			expect(response.body.has_more).toBe(true)
			expect(response.body.next_cursor).not.toBeNull()
			await harness.dispose()
		})

		it("refuses an over-budget range of blob-backed chunks before hydrating", async () => {
			// The seam between this change and the R2 move. Once payloads live in
			// the blob store the warehouse response is only an index — `events` is
			// "" — so the `responseLimits` ceiling on that read measures almost
			// nothing and would wave this through. `byteSize` is the uncompressed
			// payload size and is right there in the index, so the range is refused
			// without fetching a single object.
			const hugeBlobRows = Arr.map(chunkRows.slice(0, 4), (row) => ({
				...row,
				events: "",
				byteSize: 5_000_000,
			}))
			const harness = makeHarness(
				warehouseStubWith({
					compiledQueryBounded: (_tenant, compiled) =>
						compiledQueryOf(compiled).decodeRows(hugeBlobRows).pipe(Effect.orDie),
				}),
			)
			const key = await harness.bootstrapKey()
			const sessionId = encodePublicId("srep", "sess_blobs_toobig")

			const response = await harness.request(
				"GET",
				`/v2/session_replays/${sessionId}/events?from_chunk_seq=0&to_chunk_seq=3`,
				{ token: key.secret },
			)
			expect(response.status).toBe(413)
			expect(response.body.error.code).toBe("range_too_large")
			await harness.dispose()
		})

		it("serves a blob-backed range that fits the budget", async () => {
			const blobRows = Arr.map(chunkRows.slice(0, 4), (row) => ({
				...row,
				events: "",
				byteSize: 100_000,
			}))
			const harness = makeHarness(
				warehouseStubWith({
					compiledQueryBounded: (_tenant, compiled) =>
						compiledQueryOf(compiled).decodeRows(blobRows).pipe(Effect.orDie),
				}),
			)
			const key = await harness.bootstrapKey()
			const sessionId = encodePublicId("srep", "sess_blobs_ok")

			const response = await harness.request(
				"GET",
				`/v2/session_replays/${sessionId}/events?from_chunk_seq=0&to_chunk_seq=3`,
				{ token: key.secret },
			)
			expect(response.status).toBe(200)
			expect(response.body.data).toHaveLength(4)
			// No R2 binding in tests, so hydration is a no-op passthrough — the
			// point here is that the budget guard let the range through.
			expect(response.body.data[0].byte_size).toBe(100_000)
			await harness.dispose()
		})

		it("refuses an over-budget range with 413 range_too_large, not a 503", async () => {
			// The regression that motivated all of this: the old failure claimed the
			// database was unavailable and invited a retry that could only fail the
			// same way. This one names the cause and says what to change.
			const harness = makeHarness(
				warehouseStubWith({
					compiledQueryBounded: () =>
						Effect.fail(
							new WarehouseResponseLimitError({
								kind: "bytes",
								message: "response too large",
							}),
						),
				}),
			)
			const key = await harness.bootstrapKey()
			const sessionId = encodePublicId("srep", "sess_toobig")

			const response = await harness.request(
				"GET",
				`/v2/session_replays/${sessionId}/events?from_chunk_seq=0&to_chunk_seq=39`,
				{ token: key.secret },
			)
			expect(response.status).toBe(413)
			expect(response.body.error.code).toBe("range_too_large")
			expect(response.body.error.param).toBe("to_chunk_seq")
			// The message survives the public boundary verbatim — it carries no
			// database diagnostics, and it is the only actionable thing here.
			expect(response.body.error.message).toContain("narrower chunk range")
			await harness.dispose()
		})
	})
})

describe("v2 users over HTTP", () => {
	const WINDOW = "start_time=2026-11-01T00:00:00.000Z&end_time=2026-11-02T00:00:00.000Z"

	it("serves empty envelopes for a quiet window and 404s a user nothing carries", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["users:read"])

		const list = await harness.request(
			"GET",
			`/v2/users?${WINDOW}&namespace=storefront,billing&limit=5`,
			{
				token: key.secret,
			},
		)
		expect(list.status).toBe(200)
		expect(list.body).toEqual({ object: "list", data: [], has_more: false, next_cursor: null })

		const missing = await harness.request("GET", `/v2/users/${encodeURIComponent("user 42")}?${WINDOW}`, {
			token: key.secret,
		})
		expect(missing.status).toBe(404)
		expect(missing.body.error.code).toBe("user_not_found")

		const activity = await harness.request("GET", `/v2/users/user_42/activity?${WINDOW}`, {
			token: key.secret,
		})
		expect(activity.status).toBe(200)
		expect(activity.body).toEqual({
			object: "user.activity",
			user_id: "user_42",
			sessions: [],
			events: [],
			mcp_sessions: [],
			timeline: [],
		})

		const issues = await harness.request("GET", `/v2/users/user_42/issues?${WINDOW}`, {
			token: key.secret,
		})
		expect(issues.status).toBe(200)
		expect(issues.body).toMatchObject({ object: "list", data: [], has_more: false, next_cursor: null })
		expect(typeof issues.body.attributed).toBe("boolean")
		await harness.dispose()
	})

	it("pages populated users by keyset, continuing after a lastSeen tie without repeats", async () => {
		// Two users share the boundary lastSeen to the nanosecond; only userId orders them.
		const tie = "2026-11-01 10:00:00.123456789"
		const fixture = [
			{ userId: "u_a", lastSeenKey: "2026-11-01 11:00:00.000000001" },
			{ userId: "u_b", lastSeenKey: tie },
			{ userId: "u_c", lastSeenKey: tie },
		]
		const row = (user: (typeof fixture)[number]) => ({
			...user,
			name: "",
			email: "",
			groupId: "",
			groupIds: [],
			namespaces: [],
			firstSeen: "2026-11-01 01:00:00.000000000",
			lastSeen: user.lastSeenKey,
			sessions: 1,
			errors: 0,
			requests: 0,
			mcpSpans: 0,
			events: 0,
			spans: 0,
			logLines: 0,
			classifiedRequests: 0,
			mcpRequests: 0,
			webRequests: 0,
			mobileRequests: 0,
		})
		// Answers the list like the warehouse would: the keyset HAVING, then the LIMIT.
		const usersWarehouse = warehouseStubWith({
			compiledQuery: (_tenant, compiled, options) => {
				const query = compiledQueryOf(compiled)
				if (options?.context !== "usersList") return query.decodeRows([]).pipe(Effect.orDie)
				const after = /signals\.lastSeen\) < '([^']+)'.*signals\.userId > '([^']+)'/s.exec(query.sql)
				const limit = Number(/LIMIT\s+(\d+)/i.exec(query.sql)?.[1] ?? 200)
				const kept = Arr.filter(
					fixture,
					(user) =>
						after === null ||
						user.lastSeenKey < (after[1] ?? "") ||
						(user.lastSeenKey === after[1] && user.userId > (after[2] ?? "")),
				)
				return query.decodeRows(Arr.map(kept.slice(0, limit), row)).pipe(Effect.orDie)
			},
		})
		const harness = makeHarness(usersWarehouse)
		const key = await harness.bootstrapKey(["users:read"])

		const first = await harness.request("GET", `/v2/users?${WINDOW}&limit=2`, { token: key.secret })
		expect(first.status).toBe(200)
		expect(Arr.map(decodeUserIds(first.body).data, (user) => user.id)).toEqual(["u_a", "u_b"])
		expect(first.body.has_more).toBe(true)
		expect(typeof first.body.next_cursor).toBe("string")

		const second = await harness.request(
			"GET",
			`/v2/users?${WINDOW}&limit=2&cursor=${encodeURIComponent(first.body.next_cursor)}`,
			{ token: key.secret },
		)
		expect(second.status).toBe(200)
		expect(Arr.map(decodeUserIds(second.body).data, (user) => user.id)).toEqual(["u_c"])
		expect(second.body.has_more).toBe(false)
		expect(second.body.next_cursor).toBeNull()

		const forged = await harness.request("GET", `/v2/users?${WINDOW}&cursor=usr_bm90LWpzb24`, {
			token: key.secret,
		})
		expect(forged.status).toBe(400)
		expect(forged.body.error.code).toBe("cursor_invalid")
		await harness.dispose()
	})

	it("needs users:read", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["traces:read"])
		const denied = await harness.request("GET", `/v2/users?${WINDOW}`, { token: key.secret })
		expect(denied.status).toBe(403)
		expect(denied.body.error.code).toBe("insufficient_scope")
		await harness.dispose()
	})

	it("refuses an inverted or over-wide window and an offset cursor", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()

		const inverted = await harness.request(
			"GET",
			"/v2/users?start_time=2026-11-02T00:00:00.000Z&end_time=2026-11-01T00:00:00.000Z",
			{ token: key.secret },
		)
		expect(inverted.status).toBe(400)
		expect(inverted.body.error.code).toBe("invalid_time_range")

		const wide = await harness.request(
			"GET",
			"/v2/users/user_42?start_time=2026-08-01T00:00:00.000Z&end_time=2026-11-01T00:00:00.000Z",
			{ token: key.secret },
		)
		expect(wide.status).toBe(400)
		expect(wide.body.error.code).toBe("time_range_too_large")

		const deep = await harness.request("GET", `/v2/users?${WINDOW}&cursor=off_zzzzz`, {
			token: key.secret,
		})
		expect(deep.status).toBe(400)
		expect(deep.body.error.type).toBe("invalid_request_error")
		await harness.dispose()
	})
})

describe("v2 users wire mapping over HTTP", () => {
	const WINDOW = "start_time=2026-11-01T00:00:00.000Z&end_time=2026-11-02T00:00:00.000Z"
	const ISSUE_ID = Schema.decodeSync(ErrorIssueId)("00000000-0000-4000-8000-0000000000a1")
	const HASH = "11640295108927840024"

	// One row per query, every field a value no other field shares, so a swapped mapping shows.
	const rows = {
		usersServiceNamespaces: [{ service: "web", namespace: "storefront", spans: 1 }],
		mcpServices: [{ service: "maple-mcp", serverSpans: 1 }],
		usersList: [
			{
				userId: "u_ada",
				name: "Ada Lovelace",
				email: "ada@acme.test",
				groupId: "grp_acme",
				groupIds: ["grp_acme"],
				namespaces: ["storefront"],
				firstSeen: "2026-11-01 01:00:00",
				lastSeen: "2026-11-01 09:00:00",
				lastSeenKey: "2026-11-01 09:00:00.000000000",
				sessions: 3,
				errors: 5,
				requests: 7,
				mcpSpans: 11,
				events: 13,
				spans: 17,
				logLines: 19,
				classifiedRequests: 7,
				mcpRequests: 1,
				webRequests: 4,
				mobileRequests: 0,
			},
		],
		userActivityTotals: [
			{
				userId: "u_ada",
				topRoute: "GET /checkout",
				requestHours: [Date.UTC(2026, 10, 1, 8) / 1000, Date.UTC(2026, 10, 1, 20) / 1000],
				requestHourCounts: [23, 29],
				requestCount: 23,
				failedRequestCount: 2,
				errorSpanCount: 1,
				errorLogCount: 1,
				logCount: 4,
				firstSeen: "2026-11-01 08:00:00",
				lastSeen: "2026-11-01 08:30:00",
			},
		],
		usersGroupNames: [{ groupId: "grp_acme", groupName: "Acme Inc." }],
		userReplayProfile: [
			{
				name: "Ada Replay",
				email: "ada.replay@acme.test",
				nameAt: 1_762_000_000,
				emailAt: 1_762_000_000,
				groupId: "grp_replay",
				groupName: "Replay Group",
				sessions: 29,
				recordedMs: 31_000,
				errors: 37,
				country: "GB",
				traitKeys: ["plan"],
				traitValues: ["pro"],
				traitsAt: "2026-11-01 02:00:00",
				firstSeen: "2026-11-01 02:00:00",
				lastSeen: "2026-11-01 10:00:00",
			},
		],
		userDevices: [{ browser: "Firefox", os: "Linux", sessions: 41 }],
		userEventsSummary: [
			{
				events: 43,
				distinctEvents: 47,
				firstSeen: "2026-11-01 03:00:00",
				lastSeen: "2026-11-01 11:00:00",
			},
		],
		userMcpSummary: [
			{
				requests: 53,
				calls: 59,
				name: "",
				email: "",
				nameAt: 0,
				emailAt: 0,
				firstSeen: "2026-11-01 04:00:00",
				lastSeen: "2026-11-01 12:00:00",
			},
		],
		userServices: [{ service: "web", namespace: "storefront", signals: 61 }],
		userVisitorIds: [{ visitorId: "v_visitor", firstSeen: "2026-11-01 02:00:00" }],
		userActivitySummary: [
			{
				requestCount: 80,
				failedRequestCount: 20,
				p50DurationMs: 120,
				p95DurationMs: 830,
				traceCount: 71,
				spanCount: 79,
				logCount: 73,
				errorSpanCount: 3,
				errorLogCount: 2,
				warnLogCount: 1,
				sessionCount: 2,
				topRoutes: ["GET /checkout"],
				topRouteCounts: [23],
				requestHours: [Date.UTC(2026, 10, 1, 8) / 1000, Date.UTC(2026, 10, 1, 20) / 1000],
				requestHourCounts: [23, 29],
				firstSeen: "2026-11-01 05:00:00",
				lastSeen: "2026-11-01 13:00:00",
			},
		],
		userIssues: [
			{
				fingerprintHash: HASH,
				serviceName: "warehouse-svc",
				exceptionType: "WarehouseError",
				exceptionMessage: "warehouse message",
				errorLabel: "",
				hits: 89,
				firstSeen: "2026-11-01 06:00:00",
				lastSeen: "2026-11-01 14:00:00",
			},
		],
		// Uncapped totals, distinct from the listed issue's hits so the profile shows which it read.
		userIssueTotals: [{ hits: 97, errorGroups: 1 }],
		userSessions: [
			{
				sessionId: "sess_ada",
				serviceName: "web",
				startTime: "2026-11-01 07:00:00",
				endTime: "2026-11-01 07:05:00",
				lastActivityAt: "2026-11-01 07:05:00",
				durationMs: 97_000,
				pageViews: 101,
				errorCount: 103,
				entryPath: "/pricing",
				browserName: "Safari",
				osName: "iOS",
				status: "ended",
				userId: "u_ada",
				userName: "",
				userEmail: "",
				groupId: "",
				groupName: "",
				visitorId: "v_visitor",
				utmSource: "",
				urlInitial: "",
				deviceType: "mobile",
				country: "GB",
				clickCount: 0,
				traceCount: 0,
				recorded: "true",
				quality: "normal",
				visitorIsNew: 0,
			},
		],
		userEvents: [
			{
				timestamp: "2026-11-01 07:30:00",
				name: "plan_upgraded",
				source: "server",
				service: "billing",
				pagePath: "/upgrade",
				propertyKeys: [],
				propertyValues: [],
			},
		],
		userActivitySlices: [
			{
				serviceName: "orders-api",
				serviceNamespace: "storefront",
				spanCount: 1,
				requestCount: 1,
				logCount: 0,
				firstRequestHour: "2026-11-01 15:00:00",
				lastRequestHour: "2026-11-01 15:00:00",
				firstLogHour: "1970-01-01 00:00:00",
				lastLogHour: "1970-01-01 00:00:00",
			},
		],
		userNotableTraces: [
			{
				traceId: "7f3a4b5c6d7e8f901234567890abcdef",
				spanId: "a1b2c3d4e5f60718",
				timestamp: "2026-11-01 15:10:00.000000000",
				serviceName: "orders-api",
				spanName: "POST /orders",
				spanKind: "Server",
				durationMs: 912,
				statusCode: "Error",
				isRoot: 1,
			},
		],
		userMcpSessionList: [
			{
				sessionId: "mcp_sess_ada",
				service: "maple-mcp",
				client: "claude-code",
				kind: "agent",
				user: "u_ada",
				userName: "",
				requests: 107,
				calls: 109,
				errors: 113,
				tools: 127,
				firstSeen: "2026-11-01 08:10:00",
				lastSeen: "2026-11-01 08:20:00",
			},
		],
	} satisfies Record<string, ReadonlyArray<unknown>>
	const rowsByContext = new Map<string, ReadonlyArray<Record<string, unknown>>>(Rec.toEntries(rows))

	const usersWarehouse = warehouseStubWith({
		compiledQuery: (_tenant, compiled, options) =>
			compiledQueryOf(compiled)
				.decodeRows(rowsByContext.get(options?.context ?? "") ?? [])
				.pipe(Effect.orDie),
	})

	const seedIssue = Effect.gen(function* () {
		const database = yield* Database
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(ErrorIssues).values({
					id: ISSUE_ID,
					orgId: ORG,
					fingerprintHash: HASH,
					serviceName: "checkout-api",
					exceptionType: "CheckoutError",
					exceptionMessage: "cart is undefined",
					topFrame: "cart.ts:1",
					workflowState: "in_progress",
					firstSeenAt: 0,
					lastSeenAt: 0,
					createdAt: 0,
					updatedAt: 0,
				}),
			),
		)
	})

	it("maps each read's fields onto their own wire fields", async () => {
		const harness = makeHarness(usersWarehouse)
		await harness.seedDb(seedIssue)
		const key = await harness.bootstrapKey(["users:read"])
		const get = (path: string) => harness.request("GET", `${path}?${WINDOW}`, { token: key.secret })

		const list = await get("/v2/users")
		expect(list.status).toBe(200)
		expect(list.body).toEqual({
			object: "list",
			data: [
				{
					id: "u_ada",
					object: "user",
					name: "Ada Lovelace",
					email: "ada@acme.test",
					group_id: "grp_acme",
					group_name: "Acme Inc.",
					first_seen_at: "2026-11-01T01:00:00.000Z",
					last_seen_at: "2026-11-01T09:00:00.000Z",
					session_count: 3,
					top_route: "GET /checkout",
					activity: [0, 0, 23, 0, 0, 29, 0],
					signals: ["replay", "events", "mcp", "traces", "logs"],
					namespaces: ["storefront"],
					error_count: 5,
					request_count: 7,
					channels: [
						{ channel: "web", request_count: 4 },
						{ channel: "api", request_count: 2 },
						{ channel: "mcp", request_count: 1 },
					],
				},
			],
			has_more: false,
			next_cursor: null,
		})

		const profile = await get("/v2/users/u_ada")
		expect(profile.status).toBe(200)
		expect(profile.body).toEqual({
			id: "u_ada",
			object: "user",
			name: "Ada Replay",
			email: "ada.replay@acme.test",
			group_id: "grp_replay",
			group_name: "Replay Group",
			// The earliest and latest any source saw the user: the replay and the issue.
			first_seen_at: "2026-11-01T02:00:00.000Z",
			last_seen_at: "2026-11-01T14:00:00.000Z",
			session_count: 29,
			top_route: "GET /checkout",
			activity: [0, 0, 23, 0, 0, 29, 0],
			signals: ["replay", "events", "mcp", "traces", "logs"],
			traits: { plan: "pro" },
			visitor_ids: ["v_visitor"],
			recorded_ms: 31_000,
			replay_error_count: 37,
			event_count: 43,
			distinct_event_count: 47,
			mcp_request_count: 53,
			mcp_call_count: 59,
			devices: [{ browser: "Firefox", os: "Linux", session_count: 41 }],
			country: "GB",
			services: [{ service_name: "web", namespace: "storefront", signal_count: 61 }],
			request_count: 80,
			failed_request_rate: 0.25,
			p95_duration_ms: 830,
			trace_count: 71,
			log_count: 73,
			issue_count: 1,
			issue_hit_count: 97,
		})

		const activity = await get("/v2/users/u_ada/activity")
		const replayId = encodePublicId("srep", "sess_ada")
		const issueId = encodePublicId("iss", ISSUE_ID)
		const entry = { session_replay_id: null, mcp_session_id: null, trace_id: null, issue_id: null }
		expect(activity.status).toBe(200)
		expect(activity.body).toEqual({
			object: "user.activity",
			user_id: "u_ada",
			sessions: [
				{
					id: replayId,
					service_name: "web",
					start_time: "2026-11-01T07:00:00.000Z",
					duration_ms: 97_000,
					page_views: 101,
					error_count: 103,
					entry_path: "/pricing",
					device: "Safari · iOS",
				},
			],
			events: [
				{
					timestamp: "2026-11-01T07:30:00.000Z",
					name: "plan_upgraded",
					source: "server",
					service_name: "billing",
					detail: "/upgrade",
				},
			],
			mcp_sessions: [
				{
					service_name: "maple-mcp",
					session_id: "mcp_sess_ada",
					source: "issued",
					client: "claude-code",
					client_kind: "agent",
					request_count: 107,
					call_count: 109,
					error_count: 113,
					tool_count: 127,
					first_seen_at: "2026-11-01T08:10:00.000Z",
					last_seen_at: "2026-11-01T08:20:00.000Z",
				},
			],
			timeline: [
				{
					...entry,
					kind: "request",
					timestamp: "2026-11-01T15:10:00.000Z",
					service_name: "orders-api",
					title: "POST /orders",
					detail: "Failed · 912 ms · orders-api",
					tone: "crit",
					trace_id: "7f3a4b5c6d7e8f901234567890abcdef",
				},
				{
					...entry,
					kind: "error",
					timestamp: "2026-11-01T14:00:00.000Z",
					service_name: "checkout-api",
					title: "CheckoutError",
					detail: "89 hits · checkout-api · cart is undefined",
					tone: "crit",
					issue_id: issueId,
				},
				{
					...entry,
					kind: "mcp",
					timestamp: "2026-11-01T08:10:00.000Z",
					service_name: "maple-mcp",
					title: "109 tool calls from claude-code",
					detail: "maple-mcp · 127 distinct tools · 113 failed",
					tone: "crit",
					mcp_session_id: "mcp_sess_ada",
				},
				{
					...entry,
					kind: "event",
					timestamp: "2026-11-01T07:30:00.000Z",
					service_name: "billing",
					title: "plan_upgraded",
					detail: "server · /upgrade",
					tone: "neutral",
				},
				{
					...entry,
					kind: "session",
					timestamp: "2026-11-01T07:00:00.000Z",
					service_name: "web",
					title: "Session on /pricing",
					detail: "101 pages · 103 errors · Safari · iOS",
					tone: "crit",
					session_replay_id: replayId,
				},
			],
		})

		// The issue's own fields win over the warehouse's latest occurrence; hits and bounds stay its.
		const issues = await get("/v2/users/u_ada/issues")
		expect(issues.status).toBe(200)
		expect(issues.body).toEqual({
			object: "list",
			data: [
				{
					object: "user.issue",
					issue_id: issueId,
					fingerprint_hash: HASH,
					type: "CheckoutError",
					message: "cart is undefined",
					service_name: "checkout-api",
					hit_count: 89,
					first_seen_at: "2026-11-01T06:00:00.000Z",
					last_seen_at: "2026-11-01T14:00:00.000Z",
					workflow_state: "in_progress",
				},
			],
			has_more: false,
			next_cursor: null,
			attributed: true,
		})
		await harness.dispose()
	})
})
