import {
	type ActorId,
	ErrorIncidentDocument,
	ErrorIssueAffectedUsersResponse,
	ErrorIncidentsListResponse,
	ErrorIssueDetailResponse,
	ErrorIssueDocument,
	type ErrorIssueId,
	ErrorIssueNotFoundError,
	ErrorIssueSampleTrace,
	ErrorIssuesListResponse,
	ErrorIssueTimeseriesPoint,
	ErrorIssueEnvironment,
	ErrorPersistenceError,
	IssueListCursor,
	type IssueListCursorFields,
	IssueSeverityListCursor,
	type IssueSeverityListCursorFields,
	type IssueKind,
	type IssueSeverity,
	type OrgId,
	type TenantContext,
	UserId as UserIdSchema,
	type WorkflowState,
	type WarehouseReadError,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { ErrorIncidentId } from "@maple/primitives"
import { ErrorIncidents, type ErrorIncidentRow, ErrorIssueFingerprints, ErrorIssues } from "@maple/db/tables"
import { CH, formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-engine"
import {
	Number as Num,
	Clock,
	Context,
	DateTime,
	Effect,
	Layer,
	Option,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { isMissingErrorEventsUserId } from "@maple/backend-core/warehouse/missing-table"
import { ErrorIssueWorkflowService } from "./ErrorIssueWorkflowService"
import { makeErrorDatabaseExecute } from "./error-persistence"
import { issueFingerprintHashes } from "./issue-fingerprints"
import { severityRank } from "./issue-severity"
import { systemTenant } from "@maple/backend-core/auth/system-tenant"
import { StackSymbolicator } from "@maple/backend-errors/sourcemaps/StackSymbolicator"
import { DEBUG_IDS_ATTRIBUTE, decodeDebugIds, parseJsStack } from "@maple/domain/errors/js-stack"
import { exceptionEventAttribute } from "./exception-event"

const decodeErrorIssueIdSync = Schema.decodeUnknownSync(ErrorIssueDocument.fields.id)
const encodeIssueListCursor = Schema.encodeSync(IssueListCursor)
const encodeIssueSeverityListCursorRaw = Schema.encodeSync(IssueSeverityListCursor)
const encodeIssueSeverityListCursor = (fields: IssueSeverityListCursorFields): string =>
	`sev_${encodeIssueSeverityListCursorRaw(fields)}`
const decodeIsoDateTimeStringSync = Schema.decodeUnknownSync(ErrorIssueDocument.fields.firstSeenAt)
const decodeUserIdSync = Schema.decodeUnknownSync(UserIdSchema)
const SYSTEM_USER_ID = decodeUserIdSync("system-errors")

const DEFAULT_DETAIL_WINDOW_MS = Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)
/** error_events keeps whole seconds; the span behind an occurrence starts within its second. */
const LATEST_SPAN_WINDOW_MS = 60_000
/** Fallback fingerprint-scan window for the issue list's env filter when the
 * caller provides no time range (30d ≈ the issue-list retention horizon). */
const ENV_FINGERPRINT_DEFAULT_WINDOW_MS = Num.multiply(
	Num.multiply(Num.multiply(Num.multiply(30, 24), 60), 60),
	1000,
)
/** Most-recent fingerprints the env filter keeps; past it, older issues drop out of the filtered list. */
const ENV_FINGERPRINT_LIMIT = 1000
export const ACTIONABLE_WORKFLOW_STATES: ReadonlyArray<WorkflowState> = [
	"triage",
	// A fix that did not hold is the most actionable state there is; omitting it
	// would hide exactly the issues that most need attention from the open-issue
	// lists and the per-service open counts.
	"regressed",
	"todo",
	"in_progress",
	"in_review",
]
/** The list's "Closed" set: nobody has to act. `verifying` is here because the
 *  fix has merged and the verification tick, not a person, owns what happens next. */
const CLOSED_LIST_WORKFLOW_STATES: ReadonlyArray<WorkflowState> = [
	"verifying",
	"done",
	"cancelled",
	"wontfix",
]

type IssueColumns = PG.ColumnAccessor<typeof ErrorIssues.columns>
type IssueConditions = ($: IssueColumns) => Array<PG.Condition | undefined>

/** The issue's own hash or one merged into it is in `hashes`. Empty matches nothing. */
const ownsAnyHash = ($: IssueColumns, orgId: OrgId, hashes: ReadonlyArray<string>) =>
	hashes.length === 0
		? $.fingerprintHash.in_()
		: PG.or(
				$.fingerprintHash.in_(...hashes),
				PG.inSubquery(
					$.id,
					PG.from(ErrorIssueFingerprints)
						.select("issueId")
						.where(($alias) => [$alias.orgId.eq(orgId), $alias.fingerprintHash.in_(...hashes)]),
				),
			)

/** The UI's critical-first issue order: 0 for critical through 3 for low, 4 for unset. */
const severitySortRank = (severity: IssueSeverity | null): number => Num.subtract(4, severityRank(severity))

const SEVERITIES_BY_RANK: ReadonlyArray<IssueSeverity> = ["critical", "high", "medium", "low"]

/** `severitySortRank` as SQL, for the cursor and the ORDER BY. */
const issueSeverityOrder = ($: IssueColumns) =>
	PG.caseWhen(
		Arr.map(
			SEVERITIES_BY_RANK,
			(severity) => [$.severity.eq(severity), PG.lit(severitySortRank(severity))] as const,
		),
		PG.lit(severitySortRank(null)),
	)

/** Callers forward request fields, so an undefined filter is no filter. */
export interface IssueListFilters {
	readonly workflowState?: WorkflowState | undefined
	readonly severity?: IssueSeverity | "unset" | undefined
	readonly kind?: IssueKind | undefined
	readonly service?: string | undefined
	/** Exact exception type or display label. */
	readonly exceptionType?: string | undefined
	/** Case-insensitive substring of the type, message, label or service. */
	readonly search?: string | undefined
	/** Restrict to these fingerprint hashes (volume-ranked lists ask for an
	 *  explicit set). An empty array matches nothing, as it should. */
	readonly fingerprintHashes?: ReadonlyArray<string> | undefined
	/** Only issues whose fingerprint the warehouse observed in this
	 * deployment environment (within startTime/endTime, defaulting to the
	 * trailing 30d). Costs one warehouse round-trip; excludes alert-kind
	 * issues (synthetic fingerprints carry no environment). */
	readonly deploymentEnv?: string | undefined
	readonly assignedActorId?: ActorId | undefined
	readonly includeArchived?: boolean | undefined
	readonly startTime?: string | undefined
	readonly endTime?: string | undefined
	/** First seen or last regressed at or after this instant. */
	readonly introducedAfter?: string | undefined
	readonly actionable?: boolean | undefined
	/** `open` = the actionable states; `closed` = verifying and the closed exits. */
	readonly stateGroup?: "open" | "closed" | undefined
}

export interface ErrorIssueReadModelsPublicApi {
	readonly listIssues: (
		orgId: OrgId,
		opts: IssueListFilters & {
			readonly limit?: number
			readonly cursor?: IssueListCursorFields | IssueSeverityListCursorFields
			readonly sort?: "last_seen" | "severity"
		},
	) => Effect.Effect<ErrorIssuesListResponse, ErrorPersistenceError | WarehouseReadError>
	/** How many issues match the list filters, across every page. */
	readonly countIssues: (
		orgId: OrgId,
		opts: IssueListFilters,
	) => Effect.Effect<number, ErrorPersistenceError | WarehouseReadError>
	/** Fleet-level open (actionable-state) error-issue counts grouped by service. */
	readonly countOpenIssuesByService: (
		orgId: OrgId,
	) => Effect.Effect<
		ReadonlyArray<{ readonly serviceName: string; readonly openCount: number }>,
		ErrorPersistenceError
	>
	readonly getIssue: (
		orgId: OrgId,
		issueId: ErrorIssueId,
		opts: {
			readonly startTime?: string
			readonly endTime?: string
			readonly bucketSeconds?: number
			readonly sampleLimit?: number
		},
	) => Effect.Effect<
		ErrorIssueDetailResponse,
		ErrorPersistenceError | ErrorIssueNotFoundError | WarehouseReadError
	>
	/** The end users an issue hit in the window; unattributed on a cluster without `UserId`. */
	readonly listIssueAffectedUsers: (
		orgId: OrgId,
		issueId: ErrorIssueId,
		opts: { readonly startTime: string; readonly endTime: string; readonly limit?: number },
	) => Effect.Effect<
		ErrorIssueAffectedUsersResponse,
		ErrorPersistenceError | ErrorIssueNotFoundError | WarehouseReadError
	>
	/** Newest first, at most `limit` (default 200). */
	readonly listIssueIncidents: (
		orgId: OrgId,
		issueId: ErrorIssueId,
		opts?: { readonly limit?: number },
	) => Effect.Effect<ErrorIncidentsListResponse, ErrorPersistenceError | ErrorIssueNotFoundError>
	/** Newest first, at most `limit` (default 500). */
	readonly listOpenIncidents: (
		orgId: OrgId,
		opts?: { readonly limit?: number },
	) => Effect.Effect<ErrorIncidentsListResponse, ErrorPersistenceError>
	/** One error incident by id, so a caller holding an id of the wrong kind can be redirected. */
	readonly findIncident: (
		orgId: OrgId,
		incidentId: ErrorIncidentId,
	) => Effect.Effect<Option.Option<ErrorIncidentDocument>, ErrorPersistenceError>
	/** Incidents of several issues in one read, newest first; an unknown issue id has none. */
	readonly listIncidentsOfIssues: (
		orgId: OrgId,
		issueIds: Arr.NonEmptyReadonlyArray<ErrorIssueId>,
		opts: { readonly limit: number },
	) => Effect.Effect<ErrorIncidentsListResponse, ErrorPersistenceError>
}

export type ErrorIssueReadModelsServiceApi = ErrorIssueReadModelsPublicApi

const UNATTRIBUTED_USERS = new ErrorIssueAffectedUsersResponse({
	affectedUsers: 0,
	hitsWithUser: 0,
	hits: 0,
	users: [],
	attributed: false,
})

/** The two affected-user reads as one answer; either missing `UserId` makes it unattributed. */
export const affectedUsersResponse = (
	count: Option.Option<CH.IssueAffectedUserCountOutput | undefined>,
	users: Option.Option<ReadonlyArray<CH.IssueAffectedUserOutput>>,
): ErrorIssueAffectedUsersResponse => {
	if (Option.isNone(count) || Option.isNone(users)) return UNATTRIBUTED_USERS
	const totals = count.value
	return new ErrorIssueAffectedUsersResponse({
		affectedUsers: totals?.affectedUsers ?? 0,
		hitsWithUser: totals?.hitsWithUser ?? 0,
		hits: totals?.hits ?? 0,
		users: Arr.map(users.value, (row) => ({
			userId: row.userId,
			hits: row.hits,
			lastSeenMs: Num.ReducerMax.combine(0, DateTime.toEpochMillis(row.lastSeen)),
		})),
		attributed: true,
	})
}

/** A read naming `error_events.UserId`, `None` on a cluster that has not applied migration 0057. */
const userIdRead = <A, E, R>(read: Effect.Effect<A, E, R>): Effect.Effect<Option.Option<A>, E, R> =>
	read.pipe(
		Effect.asSome,
		Effect.catchIf(isMissingErrorEventsUserId, () => Effect.succeed(Option.none<A>())),
	)

const make: Effect.Effect<
	ErrorIssueReadModelsServiceApi,
	never,
	Database | WarehouseQueryService | ErrorIssueWorkflowService
> = Effect.gen(function* () {
	const database = yield* Database
	const warehouse = yield* WarehouseQueryService
	const workflow = yield* ErrorIssueWorkflowService
	// Hosts without the source map bucket (the MCP runtime) leave `latestStack` null.
	const symbolicator = yield* Effect.serviceOption(StackSymbolicator)
	const dbExecute = makeErrorDatabaseExecute(database, "ErrorIssueReadModelsService")

	/** The debug ids the SDK put on the occurrence's exception event; empty when its span cannot be read. */
	const occurrenceDebugIds = (
		tenant: TenantContext,
		orgId: OrgId,
		occurrence: {
			readonly serviceName: string
			readonly traceId: string
			readonly spanId: string
			readonly timestamp: DateTime.Utc
		},
	) => {
		// An occurrence recorded without a trace or span has no exception event to read.
		if (occurrence.traceId === "" || occurrence.spanId === "") {
			return Effect.succeed(new Map<string, string>())
		}
		const atMs = DateTime.toEpochMillis(occurrence.timestamp)
		return warehouse
			.compiledQuery(
				tenant,
				CH.compile(
					CH.errorGroupingSpansQuery({
						serviceNames: [occurrence.serviceName],
						traceIds: [occurrence.traceId],
						spanIds: [occurrence.spanId],
					}),
					{
						orgId,
						startTime: DateTime.makeUnsafe(Num.subtract(atMs, LATEST_SPAN_WINDOW_MS)),
						endTime: DateTime.makeUnsafe(Num.sum(atMs, LATEST_SPAN_WINDOW_MS)),
					},
				),
				{ profile: "list", context: "errorIssueLatestStackSpan" },
			)
			.pipe(
				Effect.map((spans) =>
					decodeDebugIds(
						Option.getOrUndefined(
							Option.flatMapNullishOr(Arr.head(spans), (span) =>
								exceptionEventAttribute(span, DEBUG_IDS_ATTRIBUTE),
							),
						),
					),
				),
				Effect.catch((error) =>
					Effect.logWarning("Latest occurrence span could not be read for debug ids").pipe(
						Effect.annotateLogs({ orgId, message: error.message }),
						Effect.as(new Map<string, string>()),
					),
				),
			)
	}

	/** Whether the org has any source map; false on a host with no symbolicator. */
	const orgHasSourceMaps = (orgId: OrgId) =>
		Option.match(symbolicator, {
			onNone: () => Effect.succeed(false),
			onSome: (stacks) => stacks.hasSourceMaps(orgId),
		})

	/**
	 * The occurrence's stack mapped through the org's source maps; null on a host with no
	 * symbolicator. An org without maps skips the span read: there is nothing to look its ids up in.
	 */
	const latestStackOf = (
		tenant: TenantContext,
		orgId: OrgId,
		occurrence: Parameters<typeof occurrenceDebugIds>[2] & {
			readonly stacktrace: string
			readonly serviceVersion: string
		},
		hasMaps: boolean,
	) =>
		Option.match(symbolicator, {
			onNone: () => Effect.succeed(null),
			onSome: (stacks) => {
				const hasFileFrames =
					hasMaps &&
					Arr.some(parseJsStack(occurrence.stacktrace).frames, (frame) => frame.url !== null)
				return (
					hasFileFrames
						? occurrenceDebugIds(tenant, orgId, occurrence)
						: Effect.succeed(new Map<string, string>())
				).pipe(
					Effect.flatMap((debugIds) =>
						stacks.symbolicate({
							orgId,
							stacktrace: occurrence.stacktrace,
							serviceName: occurrence.serviceName === "" ? null : occurrence.serviceName,
							serviceVersion:
								occurrence.serviceVersion === "" ? null : occurrence.serviceVersion,
							debugIds,
						}),
					),
				)
			},
		})

	const rowToIncident = (row: ErrorIncidentRow) =>
		new ErrorIncidentDocument({
			id: row.id,
			issueId: row.issueId,
			status: row.status,
			reason: row.reason,
			firstTriggeredAt: decodeIsoDateTimeStringSync(
				DateTime.formatIso(DateTime.makeUnsafe(row.firstTriggeredAt)),
			),
			lastTriggeredAt: decodeIsoDateTimeStringSync(
				DateTime.formatIso(DateTime.makeUnsafe(row.lastTriggeredAt)),
			),
			resolvedAt:
				row.resolvedAt == null
					? null
					: decodeIsoDateTimeStringSync(DateTime.formatIso(DateTime.makeUnsafe(row.resolvedAt))),
			occurrenceCount: row.occurrenceCount,
		})

	/** Fingerprints the warehouse saw in one deployment env, over the list's window (30d by default). */
	const envFingerprintHashes = (orgId: OrgId, deploymentEnv: string, opts: IssueListFilters) =>
		Effect.gen(function* () {
			const nowMs = yield* Clock.currentTimeMillis
			const endMs = opts.endTime ? parseWarehouseDateTime(opts.endTime) : Number.NaN
			const startMs = opts.startTime ? parseWarehouseDateTime(opts.startTime) : Number.NaN
			const scanEndMs = Number.isFinite(endMs) ? endMs : nowMs
			const scanStartMs = Number.isFinite(startMs)
				? startMs
				: Num.subtract(scanEndMs, ENV_FINGERPRINT_DEFAULT_WINDOW_MS)
			const compiled = CH.compile(
				CH.errorFingerprintsQuery({
					...(opts.service ? { services: [opts.service] } : undefined),
					deploymentEnvs: [deploymentEnv],
					// One extra row tells a full set from a truncated one.
					limit: Num.increment(ENV_FINGERPRINT_LIMIT),
				}),
				{
					orgId,
					startTime: formatWarehouseDateTime(scanStartMs),
					endTime: formatWarehouseDateTime(scanEndMs),
				},
			)
			const fingerprintRows = yield* warehouse.compiledQuery(
				systemTenant(orgId, SYSTEM_USER_ID),
				compiled,
				{
					profile: "aggregation",
					context: "errorIssueEnvFingerprints",
				},
			)
			const truncated = fingerprintRows.length > ENV_FINGERPRINT_LIMIT
			yield* Effect.annotateCurrentSpan({
				"maple.errors.env_fingerprint_count": Num.ReducerMin.combine(
					fingerprintRows.length,
					ENV_FINGERPRINT_LIMIT,
				),
				"maple.errors.env_fingerprints_truncated": truncated,
			})
			if (truncated) {
				yield* Effect.logWarning(
					"Deployment-env issue filter truncated to the most recently seen fingerprints",
				).pipe(Effect.annotateLogs({ orgId, deploymentEnv, limit: ENV_FINGERPRINT_LIMIT }))
			}
			return Arr.filter(
				Arr.map(Arr.take(fingerprintRows, ENV_FINGERPRINT_LIMIT), (row) => row.fingerprintHash),
				(hash) => hash.length > 0,
			)
		})

	/** The filter half of the issue list, shared by the page and its count. `undefined` = matches nothing. */
	const issueListConditions = Effect.fn("ErrorIssueReadModelsService.issueListConditions")(function* (
		orgId: OrgId,
		opts: IssueListFilters,
	) {
		// `""` is a real filter (raw spans without a deployment env), so check
		// for undefined rather than truthiness.
		const envHashes =
			opts.deploymentEnv === undefined
				? undefined
				: yield* envFingerprintHashes(orgId, opts.deploymentEnv, opts)
		if (envHashes !== undefined && envHashes.length === 0) return undefined

		const finiteMs = (value: string | undefined) => {
			const ms = value ? parseWarehouseDateTime(value) : Number.NaN
			return Number.isFinite(ms) ? ms : undefined
		}
		const endMs = finiteMs(opts.endTime)
		const startMs = finiteMs(opts.startTime)
		const sinceMs = finiteMs(opts.introducedAfter)
		const pattern = opts.search ? `%${Str.replace(/[\\%_]/g, "\\$&")(opts.search)}%` : undefined
		const conditions: IssueConditions = ($) => [
			$.orgId.eq(orgId),
			opts.workflowState ? $.workflowState.eq(opts.workflowState) : undefined,
			opts.actionable || opts.stateGroup === "open"
				? $.workflowState.in_(...ACTIONABLE_WORKFLOW_STATES)
				: undefined,
			opts.stateGroup === "closed" ? $.workflowState.in_(...CLOSED_LIST_WORKFLOW_STATES) : undefined,
			opts.severity === "unset"
				? $.severity.isNull()
				: opts.severity
					? $.severity.eq(opts.severity)
					: undefined,
			opts.kind ? $.kind.eq(opts.kind) : undefined,
			opts.service ? $.serviceName.eq(opts.service) : undefined,
			opts.exceptionType
				? PG.or($.exceptionType.eq(opts.exceptionType), $.errorLabel.eq(opts.exceptionType))
				: undefined,
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(pattern), (pattern) =>
					PG.or(
						$.exceptionType.ilike(pattern),
						$.exceptionMessage.ilike(pattern),
						$.errorLabel.ilike(pattern),
						$.serviceName.ilike(pattern),
					),
				),
			),
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(opts.fingerprintHashes), (fingerprintHashes) =>
					ownsAnyHash($, orgId, fingerprintHashes),
				),
			),
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(envHashes), (envHashes) =>
					ownsAnyHash($, orgId, envHashes),
				),
			),
			opts.assignedActorId ? $.assignedActorId.eq(opts.assignedActorId) : undefined,
			opts.includeArchived ? undefined : $.archivedAt.isNull(),
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(endMs), (endMs) => $.firstSeenAt.lt(endMs)),
			),
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(startMs), (startMs) => $.lastSeenAt.gt(startMs)),
			),
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(sinceMs), (sinceMs) =>
					PG.or($.firstSeenAt.gte(sinceMs), $.lastRegressedAt.gte(sinceMs)),
				),
			),
		]
		return conditions
	})

	const listIssues: ErrorIssueReadModelsServiceApi["listIssues"] = Effect.fn(
		"ErrorIssueReadModelsService.listIssues",
	)(function* (orgId, opts) {
		const sort = opts.sort ?? "last_seen"
		yield* Effect.annotateCurrentSpan({
			orgId,
			"maple.errors.workflow_state": opts.workflowState ?? "all",
			"maple.errors.limit": opts.limit ?? 100,
			"maple.errors.sort": sort,
			...(opts.deploymentEnv ? { "maple.errors.deployment_env": opts.deploymentEnv } : undefined),
		})
		const base = yield* issueListConditions(orgId, opts)
		if (base === undefined) {
			yield* Effect.annotateCurrentSpan({ "result.issueCount": 0, "result.hasMore": false })
			return new ErrorIssuesListResponse({ issues: [] })
		}
		const cursor = opts.cursor
		const keyset = Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(cursor), (cursor) => ($: IssueColumns) => {
				const seenBefore = PG.or(
					$.lastSeenAt.lt(cursor.lastSeenAt),
					PG.and($.lastSeenAt.eq(cursor.lastSeenAt), $.id.lt(cursor.id)),
				)
				return sort === "severity" && "severityRank" in cursor
					? PG.or(
							issueSeverityOrder($).gt(cursor.severityRank),
							PG.and(issueSeverityOrder($).eq(cursor.severityRank), seenBefore),
						)
					: seenBefore
			}),
		)

		const limit = Num.ReducerMin.combine(Num.ReducerMax.combine(opts.limit ?? 100, 1), 500)
		const fetched = yield* dbExecute((db) => {
			const query = PG.from(ErrorIssues)
				.select()
				.where(($) => [...base($), keyset?.($)])
			return db.run(
				(sort === "severity"
					? query.orderBy(($) => [
							[issueSeverityOrder($), "asc"],
							[$.lastSeenAt, "desc"],
							[$.id, "desc"],
						])
					: query.orderBy(($) => [
							[$.lastSeenAt, "desc"],
							[$.id, "desc"],
						])
				).limit(Num.increment(limit)),
			)
		})
		const hasMore = fetched.length > limit
		const rows = hasMore ? fetched.slice(0, limit) : fetched
		const issues = yield* workflow.hydrateIssueRows(orgId, rows)

		yield* Effect.annotateCurrentSpan({ "result.issueCount": issues.length, "result.hasMore": hasMore })
		const lastRow = rows.at(-1)
		const nextCursor =
			hasMore && lastRow
				? sort === "severity"
					? encodeIssueSeverityListCursor({
							severityRank: severitySortRank(lastRow.severity),
							lastSeenAt: lastRow.lastSeenAt,
							id: decodeErrorIssueIdSync(lastRow.id),
						})
					: encodeIssueListCursor({
							lastSeenAt: lastRow.lastSeenAt,
							id: decodeErrorIssueIdSync(lastRow.id),
						})
				: undefined
		return new ErrorIssuesListResponse(nextCursor === undefined ? { issues } : { issues, nextCursor })
	})

	const countIssues: ErrorIssueReadModelsServiceApi["countIssues"] = Effect.fn(
		"ErrorIssueReadModelsService.countIssues",
	)(function* (orgId, opts) {
		const conditions = yield* issueListConditions(orgId, opts)
		if (conditions === undefined) return 0
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(ErrorIssues)
					.select(() => ({ total: PG.count() }))
					.where(conditions),
			),
		)
		const total = rows[0]?.total ?? 0
		yield* Effect.annotateCurrentSpan({ orgId, "result.issueTotal": total })
		return total
	})

	const countOpenIssuesByService: ErrorIssueReadModelsServiceApi["countOpenIssuesByService"] = Effect.fn(
		"ErrorIssueReadModelsService.countOpenIssuesByService",
	)(function* (orgId) {
		yield* Effect.annotateCurrentSpan({ orgId })
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(ErrorIssues)
					.select(($) => ({ serviceName: $.serviceName, openCount: PG.count() }))
					.where(($) => [
						$.orgId.eq(orgId),
						$.workflowState.in_(...ACTIONABLE_WORKFLOW_STATES),
						$.kind.eq("error"),
						$.archivedAt.isNull(),
					])
					.groupBy("serviceName"),
			),
		)
		const counts = Arr.filter(rows, (row) => row.serviceName !== "")
		yield* Effect.annotateCurrentSpan({ "result.serviceCount": counts.length })
		return counts
	})

	const getIssue: ErrorIssueReadModelsServiceApi["getIssue"] = Effect.fn(
		"ErrorIssueReadModelsService.getIssue",
	)(function* (orgId, issueId, opts) {
		yield* Effect.annotateCurrentSpan({ orgId, "maple.issue.id": issueId })
		const issueRow = yield* workflow.requireIssue(orgId, issueId)
		const endMs = opts.endTime ? parseWarehouseDateTime(opts.endTime) : yield* Clock.currentTimeMillis
		const startMs = opts.startTime
			? parseWarehouseDateTime(opts.startTime)
			: Num.subtract(endMs, DEFAULT_DETAIL_WINDOW_MS)
		const bucketSeconds = opts.bucketSeconds ?? 3600
		const sampleLimit = opts.sampleLimit ?? 25
		const tenant = systemTenant(orgId, SYSTEM_USER_ID)
		const isErrorKind = issueRow.kind === "error"
		const fingerprintHashes = (yield* dbExecute((db) =>
			issueFingerprintHashes(db, orgId, [issueRow]),
		)).get(issueRow.id) ?? [issueRow.fingerprintHash]

		const timeseriesCompiled = CH.compile(CH.errorIssueTimeseriesQuery({ fingerprintHashes }), {
			orgId,
			startTime: formatWarehouseDateTime(startMs),
			endTime: formatWarehouseDateTime(endMs),
			bucketSeconds,
		})
		const timeseriesEffect = isErrorKind
			? warehouse.compiledQuery(tenant, timeseriesCompiled, {
					profile: "aggregation",
					context: "errorIssueTimeseries",
				})
			: Effect.succeed([])

		const samplesRead = (withUserId: boolean) =>
			warehouse.compiledQuery(
				tenant,
				CH.compile(
					CH.errorIssueSampleTracesQuery({ fingerprintHashes, limit: sampleLimit, withUserId }),
					{
						orgId,
						startTime: formatWarehouseDateTime(startMs),
						endTime: formatWarehouseDateTime(endMs),
					},
				),
				{ profile: "list", context: "errorIssueSampleTraces" },
			)
		// A cluster without migration 0057 still gets its samples, with no user on them.
		const samplesEffect = isErrorKind
			? samplesRead(true).pipe(Effect.catchIf(isMissingErrorEventsUserId, () => samplesRead(false)))
			: Effect.succeed([])

		const environmentsCompiled = CH.compile(CH.errorIssueEnvironmentsQuery({ fingerprintHashes }), {
			orgId,
			startTime: formatWarehouseDateTime(startMs),
			endTime: formatWarehouseDateTime(endMs),
		})
		const environmentsEffect = isErrorKind
			? warehouse.compiledQuery(tenant, environmentsCompiled, {
					profile: "aggregation",
					context: "errorIssueEnvironments",
				})
			: Effect.succeed([])

		const stacktraceCompiled = CH.compile(CH.errorIssueLatestStacktraceQuery({ fingerprintHashes }), {
			orgId,
			startTime: formatWarehouseDateTime(startMs),
			endTime: formatWarehouseDateTime(endMs),
		})
		const stacktraceEffect = isErrorKind
			? warehouse.compiledQuery(tenant, stacktraceCompiled, {
					profile: "list",
					context: "errorIssueLatestStacktrace",
				})
			: Effect.succeed([])

		const incidentsEffect = dbExecute((db) =>
			db.run(
				PG.from(ErrorIncidents)
					.select()
					.where(($) => [$.orgId.eq(orgId), $.issueId.eq(issueId)])
					.orderBy(["lastTriggeredAt", "desc"])
					.limit(50),
			),
		)

		const [timeseriesRows, sampleRows, environmentRows, stacktraceRows, incidentRows, hasMaps] =
			yield* Effect.all(
				[
					timeseriesEffect,
					samplesEffect,
					environmentsEffect,
					stacktraceEffect,
					incidentsEffect,
					isErrorKind ? orgHasSourceMaps(orgId) : Effect.succeed(false),
				],
				{ concurrency: 6 },
			)
		const latestOccurrence = stacktraceRows[0]
		const latestStacktrace = latestOccurrence?.stacktrace ?? null
		// The span read needs the latest occurrence, so it runs beside the issue hydration instead.
		const [latestStack, issue] = yield* Effect.all(
			[
				latestOccurrence === undefined
					? Effect.succeed(null)
					: latestStackOf(tenant, orgId, latestOccurrence, hasMaps),
				workflow.hydrateIssue(orgId, issueRow),
			],
			{ concurrency: 2 },
		)
		const timeseries = Arr.map(
			timeseriesRows,
			(row) =>
				new ErrorIssueTimeseriesPoint({
					bucket: decodeIsoDateTimeStringSync(DateTime.formatIso(row.bucket)),
					count: row.count,
				}),
		)
		const sampleTraces = Arr.map(
			sampleRows,
			(row) =>
				new ErrorIssueSampleTrace({
					traceId: row.traceId,
					spanId: row.spanId,
					serviceName: row.serviceName,
					timestamp: decodeIsoDateTimeStringSync(DateTime.formatIso(row.timestamp)),
					exceptionMessage: row.exceptionMessage,
					durationMicros: row.durationMicros,
					deploymentEnv: row.deploymentEnv,
					serviceVersion: row.serviceVersion,
					userId: row.userId,
				}),
		)

		const environments = Arr.map(
			environmentRows,
			(row) => new ErrorIssueEnvironment({ name: row.name, count: row.count }),
		)

		return new ErrorIssueDetailResponse({
			issue,
			timeseries,
			sampleTraces,
			incidents: Arr.map(incidentRows, rowToIncident),
			environments,
			latestStacktrace,
			latestStack,
		})
	})

	const listIssueAffectedUsers: ErrorIssueReadModelsServiceApi["listIssueAffectedUsers"] = Effect.fn(
		"ErrorIssueReadModelsService.listIssueAffectedUsers",
	)(function* (orgId, issueId, opts) {
		yield* Effect.annotateCurrentSpan({ orgId, "maple.issue.id": issueId })
		const issueRow = yield* workflow.requireIssue(orgId, issueId)
		// Alert and anomaly issues key on synthetic fingerprints that never reach `error_events`.
		if (issueRow.kind !== "error") return UNATTRIBUTED_USERS
		const fingerprintHashes = (yield* dbExecute((db) =>
			issueFingerprintHashes(db, orgId, [issueRow]),
		)).get(issueRow.id) ?? [issueRow.fingerprintHash]
		const tenant = systemTenant(orgId, SYSTEM_USER_ID)
		const params = { orgId, startTime: opts.startTime, endTime: opts.endTime }
		const [count, users] = yield* Effect.all(
			[
				userIdRead(
					warehouse.compiledQuery(
						tenant,
						CH.compile(CH.issueAffectedUserCountQuery({ fingerprintHashes }), params),
						{ profile: "aggregation", context: "issueAffectedUserCount" },
					),
				),
				userIdRead(
					warehouse.compiledQuery(
						tenant,
						CH.compile(
							CH.issueAffectedUsersQuery({ fingerprintHashes, limit: opts.limit ?? 10 }),
							params,
						),
						{ profile: "list", context: "issueAffectedUsers" },
					),
				),
			],
			{ concurrency: 2 },
		)
		const response = affectedUsersResponse(
			Option.map(count, (rows) => rows[0]),
			users,
		)
		yield* Effect.annotateCurrentSpan({
			"maple.issue.fingerprints": fingerprintHashes.length,
			"maple.issue.affected_users": response.affectedUsers,
			"maple.issue.user_attributed": response.attributed,
		})
		return response
	})

	const listIssueIncidents: ErrorIssueReadModelsServiceApi["listIssueIncidents"] = Effect.fn(
		"ErrorIssueReadModelsService.listIssueIncidents",
	)(function* (orgId, issueId, opts) {
		yield* Effect.annotateCurrentSpan({ orgId, "maple.issue.id": issueId })
		yield* workflow.requireIssue(orgId, issueId)
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(ErrorIncidents)
					.select()
					.where(($) => [$.orgId.eq(orgId), $.issueId.eq(issueId)])
					.orderBy(["lastTriggeredAt", "desc"])
					.limit(opts?.limit ?? 200),
			),
		)
		yield* Effect.annotateCurrentSpan("result.incidentCount", rows.length)
		return new ErrorIncidentsListResponse({
			incidents: Arr.map(rows, rowToIncident),
		})
	})

	const listOpenIncidents: ErrorIssueReadModelsServiceApi["listOpenIncidents"] = Effect.fn(
		"ErrorIssueReadModelsService.listOpenIncidents",
	)(function* (orgId, opts) {
		yield* Effect.annotateCurrentSpan({ orgId })
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(ErrorIncidents)
					.select()
					.where(($) => [$.orgId.eq(orgId), $.status.eq("open")])
					.orderBy(["lastTriggeredAt", "desc"])
					.limit(opts?.limit ?? 500),
			),
		)
		yield* Effect.annotateCurrentSpan("result.incidentCount", rows.length)
		return new ErrorIncidentsListResponse({
			incidents: Arr.map(rows, rowToIncident),
		})
	})

	const findIncident: ErrorIssueReadModelsServiceApi["findIncident"] = Effect.fn(
		"ErrorIssueReadModelsService.findIncident",
	)(function* (orgId, incidentId) {
		yield* Effect.annotateCurrentSpan({ orgId, "maple.incident.id": incidentId })
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(ErrorIncidents)
					.select()
					.where(($) => [$.orgId.eq(orgId), $.id.eq(incidentId)])
					.limit(1),
			),
		)
		return Option.map(Arr.head(rows), rowToIncident)
	})

	const listIncidentsOfIssues: ErrorIssueReadModelsServiceApi["listIncidentsOfIssues"] = Effect.fn(
		"ErrorIssueReadModelsService.listIncidentsOfIssues",
	)(function* (orgId, issueIds, opts) {
		yield* Effect.annotateCurrentSpan({ orgId, "maple.issue.count": issueIds.length })
		const [first, ...rest] = issueIds
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(ErrorIncidents)
					.select()
					.where(($) => [$.orgId.eq(orgId), $.issueId.in_(first, ...rest)])
					.orderBy(["lastTriggeredAt", "desc"])
					.limit(opts.limit),
			),
		)
		yield* Effect.annotateCurrentSpan("result.incidentCount", rows.length)
		return new ErrorIncidentsListResponse({
			incidents: Arr.map(rows, rowToIncident),
		})
	})

	return ErrorIssueReadModelsService.of({
		listIssues,
		countIssues,
		countOpenIssuesByService,
		getIssue,
		listIssueAffectedUsers,
		listIssueIncidents,
		listOpenIncidents,
		findIncident,
		listIncidentsOfIssues,
	})
})

export class ErrorIssueReadModelsService extends Context.Service<
	ErrorIssueReadModelsService,
	ErrorIssueReadModelsServiceApi
>()("@maple/backend/services/errors/ErrorIssueReadModelsService", { make }) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(Layer.mergeAll(WarehouseQueryService.layer, ErrorIssueWorkflowService.layer)),
	)
}
