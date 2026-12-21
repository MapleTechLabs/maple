/**
 * The organization's telemetry, read for one pull request: what it emits, which alerts and
 * dashboards read it, which errors are open, and how production behaved after the merge shipped.
 *
 * The review's reads are best effort and bounded: a review that cannot reach the warehouse reviews
 * the diff as before, without these facts. The post-merge reads fail instead, typed, because an
 * empty answer there would read as a clean deploy.
 */
import {
	GitCommitSha,
	type OrgId,
	type PrReviewTelemetry,
	type PullRequestFile,
	type VcsRepositoryId,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertRules, Dashboards, ErrorIssues, VcsCommits } from "@maple/db/tables"
import { CH } from "@maple/query-engine"
import {
	Number as Num,
	Context,
	DateTime,
	Duration,
	Effect,
	Layer,
	Option,
	Schema,
	String as Str,
	Array as Arr,
} from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { nonInterruptCause, summarizeCause } from "@maple/backend-platform/describe-cause"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend-core/auth/system-tenant"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import {
	analyzeTelemetry,
	type CatalogIssue,
	type CatalogOperation,
	DEFAULT_BYTES_PER_LOG_RECORD,
	type TelemetryCatalog,
} from "./analyze"
import type { Deployment, WindowStats } from "./post-merge"
import { type ReferenceSource, textsOf } from "./references"

/** The week a change is weighed against: long enough to include a weekly job, short enough to be today. */
export const TELEMETRY_WINDOW_DAYS = 7
/** How recently an issue must have occurred to count as open for the review. */
const OPEN_ISSUE_WINDOW = Duration.days(14)

/** Issues no longer anyone's problem. */
const CLOSED_STATES = ["done", "cancelled", "wontfix"] as const
const CATALOG_ISSUE_COLUMNS = [
	"id",
	"fingerprintHash",
	"serviceName",
	"exceptionType",
	"errorLabel",
	"exceptionMessage",
	"topFrame",
	"occurrenceCount",
	"lastSeenAt",
] as const
const ISSUE_SCAN_LIMIT = 500
const SOURCE_SCAN_LIMIT = 500

export class PrReviewTelemetryReadError extends Schema.TaggedError<PrReviewTelemetryReadError>()(
	"@maple/backend/services/pr-review/PrReviewTelemetryReadError",
	{
		message: Schema.String,
		cause: Schema.optionalKey(Schema.Defect()),
	},
) {}

export interface PrReviewTelemetryServiceApi {
	/** The pull request's diff read against the last week of production. */
	readonly analyze: (
		orgId: OrgId,
		files: ReadonlyArray<PullRequestFile>,
	) => Effect.Effect<PrReviewTelemetry | undefined>
	/**
	 * Versions of these services that first reported since `since`, oldest first; with no services,
	 * every service of the organization.
	 */
	readonly deploymentsSince: (
		orgId: OrgId,
		services: ReadonlyArray<string>,
		since: DateTime.Utc,
		now: DateTime.Utc,
	) => Effect.Effect<ReadonlyArray<Deployment>, PrReviewTelemetryReadError>
	/** When each known commit of a repository was made, for telling an older deploy from a newer one. */
	readonly commitTimes: (
		orgId: OrgId,
		repositoryId: VcsRepositoryId,
		shas: ReadonlyArray<string>,
	) => Effect.Effect<ReadonlyMap<string, DateTime.Utc>, PrReviewTelemetryReadError>
	/** Per-operation traffic in one window, minute-exact. */
	readonly operationsIn: (
		orgId: OrgId,
		services: ReadonlyArray<string>,
		spanNames: ReadonlyArray<string>,
		start: DateTime.Utc,
		end: DateTime.Utc,
	) => Effect.Effect<ReadonlyArray<WindowStats>, PrReviewTelemetryReadError>
	/** Occurrences per fingerprint in one window. */
	readonly issueCountsIn: (
		orgId: OrgId,
		fingerprintHashes: ReadonlyArray<string>,
		start: DateTime.Utc,
		end: DateTime.Utc,
	) => Effect.Effect<ReadonlyMap<string, number>, PrReviewTelemetryReadError>
	readonly issuesFirstSeenSince: (
		orgId: OrgId,
		services: ReadonlyArray<string>,
		since: DateTime.Utc,
	) => Effect.Effect<ReadonlyArray<CatalogIssue>, PrReviewTelemetryReadError>
	/** Attribute keys set at least once in a window. */
	readonly attributeKeysIn: (
		orgId: OrgId,
		start: DateTime.Utc,
		end: DateTime.Utc,
	) => Effect.Effect<ReadonlySet<string>, PrReviewTelemetryReadError>
}

/** A failed read is logged and read as empty: the review goes on without that fact. */
const orEmpty =
	<Empty>(empty: Empty, what: string, orgId: OrgId) =>
	<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A | Empty, never, R> =>
		effect.pipe(
			Effect.timeout("8 seconds"),
			Effect.catchCauseFilter(nonInterruptCause, (cause) =>
				Effect.logWarning(`[PrReviewTelemetry] could not read ${what}`).pipe(
					Effect.annotateLogs({ orgId, cause: summarizeCause(cause) }),
					Effect.as(empty),
				),
			),
		)

/** A deployed version's commit as the commits table stores it; a placeholder or a tag is skipped. */
const decodeSha = Schema.decodeUnknownOption(GitCommitSha)

/** A post-merge read that failed, as a typed failure the tick retries rather than an empty answer. */
const orFail =
	(what: string) =>
	<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, PrReviewTelemetryReadError, R> =>
		effect.pipe(
			Effect.timeout("15 seconds"),
			Effect.mapError(
				(cause) => new PrReviewTelemetryReadError({ message: `could not read ${what}`, cause }),
			),
		)

export class PrReviewTelemetryService extends Context.Service<
	PrReviewTelemetryService,
	PrReviewTelemetryServiceApi
>()("@maple/backend/services/pr-review/telemetry/PrReviewTelemetryService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const warehouse = yield* WarehouseQueryService

		// effect-orm formats `DateTime.Utc` bounds itself, floored for second-precision columns.
		const window = (start: DateTime.Utc, end: DateTime.Utc) => ({
			startTime: start,
			endTime: end,
		})

		const catalogFor = Effect.fn("PrReviewTelemetryService.catalog")(function* (
			orgId: OrgId,
			now: DateTime.Utc,
		) {
			const tenant = systemTenant(orgId, ALERTING_SYSTEM_USER_ID)
			const params = {
				orgId,
				...window(DateTime.subtractDuration(now, Duration.days(TELEMETRY_WINDOW_DAYS)), now),
			}
			const [operations, spanKeys, resourceKeys, metrics, usage] = yield* Effect.all(
				[
					warehouse
						.compiledQuery(tenant, CH.compile(CH.operationTrafficHourlyQuery({}), params), {
							profile: "aggregation",
							context: "prReviewOperationCatalog",
						})
						.pipe(orEmpty([], "operations", orgId)),
					warehouse
						.compiledQuery(
							tenant,
							CH.compile(CH.attributeKeysQuery({ scope: "span", limit: 2_000 }), params),
							{ profile: "aggregation", context: "prReviewSpanAttributeKeys" },
						)
						.pipe(orEmpty([], "span attribute keys", orgId)),
					warehouse
						.compiledQuery(
							tenant,
							CH.compile(CH.attributeKeysQuery({ scope: "resource", limit: 500 }), params),
							{ profile: "aggregation", context: "prReviewResourceAttributeKeys" },
						)
						.pipe(orEmpty([], "resource attribute keys", orgId)),
					warehouse
						.compiledQuery(tenant, CH.compile(CH.listMetricsQuery({ limit: 2_000 }), params), {
							profile: "aggregation",
							context: "prReviewMetricCatalog",
						})
						.pipe(orEmpty([], "metrics", orgId)),
					warehouse
						.compiledQuery(
							tenant,
							CH.compile(CH.serviceUsageQuery({}), params, {
								rowSchema: CH.serviceUsageRowSchema,
							}),
							{ profile: "aggregation", context: "prReviewServiceUsage" },
						)
						.pipe(orEmpty([], "ingest usage", orgId)),
				],
				{ concurrency: "unbounded" },
			)
			const logCount = Arr.reduce(usage, 0, (sum, row) => Num.sum(sum, row.totalLogCount))
			const logBytes = Arr.reduce(usage, 0, (sum, row) => Num.sum(sum, row.totalLogSizeBytes))
			const attributeKeys = Arr.reduce(
				[...spanKeys, ...resourceKeys],
				new Map<string, number>(),
				(keys, row) =>
					keys.set(row.attributeKey, Num.sum(keys.get(row.attributeKey) ?? 0, row.usageCount)),
			)
			const catalog: TelemetryCatalog = {
				windowDays: TELEMETRY_WINDOW_DAYS,
				operations: Arr.map(operations, (row): CatalogOperation => ({
					service: row.serviceName,
					spanName: row.spanName,
					count: row.spanCount,
					errorCount: row.errorCount,
					p95Ms: row.p95DurationMs,
				})),
				attributeKeys,
				metricNames: new Map(
					Arr.map(metrics, (row) => [row.metricName, row.dataPointCount] as const),
				),
				bytesPerLogRecord:
					logCount > 0 ? Num.divideUnsafe(logBytes, logCount) : DEFAULT_BYTES_PER_LOG_RECORD,
			}
			return catalog
		})

		const referenceSources = Effect.fn("PrReviewTelemetryService.referenceSources")(function* (
			orgId: OrgId,
		) {
			const [rules, boards] = yield* Effect.all(
				[
					database.execute((db) =>
						db.run(
							PG.from(AlertRules)
								.select(
									"id",
									"name",
									"querySpecJson",
									"queryBuilderDraftJson",
									"rawQuerySql",
									"groupBy",
								)
								.where(($) => [$.orgId.eq(orgId), $.enabled.eq(true)])
								.limit(SOURCE_SCAN_LIMIT),
						),
					),
					database.execute((db) =>
						db.run(
							PG.from(Dashboards)
								.select("id", "name", "payloadJson")
								.where(($) => [$.orgId.eq(orgId)])
								.orderBy(($) => [[$.updatedAt, "desc"]])
								.limit(SOURCE_SCAN_LIMIT),
						),
					),
				],
				{ concurrency: "unbounded" },
			)
			return [
				...Arr.map(rules, (rule): ReferenceSource => ({
					kind: "alert",
					id: rule.id,
					name: rule.name,
					texts: textsOf([
						rule.querySpecJson,
						rule.queryBuilderDraftJson,
						rule.rawQuerySql,
						rule.groupBy,
					]),
				})),
				...Arr.map(boards, (board): ReferenceSource => ({
					kind: "dashboard",
					id: board.id,
					name: board.name,
					texts: textsOf(board.payloadJson),
				})),
			]
		})

		const openIssues = Effect.fn("PrReviewTelemetryService.openIssues")(function* (
			orgId: OrgId,
			now: DateTime.Utc,
		) {
			const rows = yield* database.execute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select(...CATALOG_ISSUE_COLUMNS)
						.where(($) => [
							$.orgId.eq(orgId),
							$.kind.eq("error"),
							$.archivedAt.isNull(),
							$.workflowState.notIn(...CLOSED_STATES),
							$.lastSeenAt.gte(
								DateTime.toEpochMillis(DateTime.subtractDuration(now, OPEN_ISSUE_WINDOW)),
							),
						])
						.orderBy(["lastSeenAt", "desc"])
						.limit(ISSUE_SCAN_LIMIT),
				),
			)
			return Arr.map(rows, toCatalogIssue)
		})

		const analyze: PrReviewTelemetryServiceApi["analyze"] = (orgId, files) =>
			Effect.gen(function* () {
				const now = yield* DateTime.now
				const [catalog, sources, issues] = yield* Effect.all(
					[
						catalogFor(orgId, now),
						referenceSources(orgId).pipe(orEmpty([], "alerts and dashboards", orgId)),
						openIssues(orgId, now).pipe(orEmpty([], "open issues", orgId)),
					],
					{ concurrency: "unbounded" },
				)
				const telemetry = analyzeTelemetry({ files, catalog, sources, issues })
				yield* Effect.annotateCurrentSpan({
					orgId,
					"maple.pr_review.telemetry.operations": catalog.operations.length,
					"maple.pr_review.telemetry.sources": sources.length,
					"maple.pr_review.telemetry.contract_breaks": telemetry.contractBreaks.length,
					"maple.pr_review.telemetry.hot_files": telemetry.hotFiles.length,
					"maple.pr_review.telemetry.linked_issues": telemetry.linkedIssues.length,
					"maple.pr_review.telemetry.cost_notes": telemetry.costNotes.length,
				})
				// Nothing to say: the kickoff and the comment stay as they were.
				return catalog.operations.length === 0 && sources.length === 0 && issues.length === 0
					? undefined
					: telemetry
			}).pipe(
				Effect.withSpan("PrReviewTelemetryService.analyze"),
				Effect.catchCauseFilter(nonInterruptCause, (cause) =>
					Effect.logWarning("[PrReviewTelemetry] analysis failed; reviewing without it").pipe(
						Effect.annotateLogs({ orgId, cause: summarizeCause(cause) }),
						Effect.as(undefined),
					),
				),
			)

		const deploymentsSince: PrReviewTelemetryServiceApi["deploymentsSince"] = (
			orgId,
			services,
			since,
			now,
		) =>
			Effect.forEach(
				services.length === 0 ? [undefined] : services,
				(serviceName) =>
					warehouse.compiledQuery(
						systemTenant(orgId, ALERTING_SYSTEM_USER_ID),
						CH.compile(
							CH.serviceDeploymentsQuery({
								...Option.match(Option.fromUndefinedOr(serviceName), {
									onNone: () => undefined,
									onSome: (serviceName) => ({ serviceName }),
								}),
								minutePrecision: true,
								limit: 50,
							}),
							{ orgId, ...window(DateTime.subtractDuration(since, Duration.hours(1)), now) },
							{ rowSchema: CH.serviceDeploymentsRowSchema },
						),
						{ profile: "aggregation", context: "prReviewDeployments" },
					),
				{ concurrency: 4 },
			).pipe(
				// `firstSeen` is decoded by the row schema: a malformed one fails the read, which the
				// tick retries, rather than dropping the deploy.
				Effect.map((perService) =>
					Arr.map(perService.flat(), (row): Deployment => ({
						service: row.serviceName,
						environment: row.environment,
						commitSha: row.commitSha,
						firstSeen: row.firstSeen,
					})),
				),
				Effect.map((versions) =>
					Arr.filter(versions, (version) =>
						DateTime.isGreaterThanOrEqualTo(version.firstSeen, since),
					).sort((a, b) => DateTime.Order(a.firstSeen, b.firstSeen)),
				),
				orFail("deployments"),
				Effect.withSpan("PrReviewTelemetryService.deploymentsSince"),
			)

		const operationsIn: PrReviewTelemetryServiceApi["operationsIn"] = (
			orgId,
			services,
			spanNames,
			start,
			end,
		) =>
			warehouse
				.compiledQuery(
					systemTenant(orgId, ALERTING_SYSTEM_USER_ID),
					CH.compile(
						CH.operationTrafficMinutelyQuery({ serviceNames: services, spanNames, limit: 200 }),
						{ orgId, ...window(start, end) },
					),
					{ profile: "aggregation", context: "prReviewOperationWindow" },
				)
				.pipe(
					Effect.map((rows) =>
						Arr.map(rows, (row) => ({
							service: row.serviceName,
							spanName: row.spanName,
							count: row.spanCount,
							errorCount: row.errorCount,
							p95Ms: row.p95DurationMs,
						})),
					),
					orFail("operation window"),
				)

		const issueCountsIn: PrReviewTelemetryServiceApi["issueCountsIn"] = (
			orgId,
			fingerprintHashes,
			start,
			end,
		) =>
			fingerprintHashes.length === 0
				? Effect.succeed(new Map())
				: warehouse
						.compiledQuery(
							systemTenant(orgId, ALERTING_SYSTEM_USER_ID),
							CH.compile(
								CH.errorIssuesQuery({ fingerprintHashes, limit: fingerprintHashes.length }),
								{ orgId, ...window(start, end) },
							),
							{ profile: "aggregation", context: "prReviewIssueCounts" },
						)
						.pipe(
							Effect.map(
								(rows) =>
									new Map(
										Arr.map(rows, (row) => [row.fingerprintHash, row.count] as const),
									),
							),
							orFail("issue counts"),
						)

		const issuesFirstSeenSince: PrReviewTelemetryServiceApi["issuesFirstSeenSince"] = (
			orgId,
			services,
			since,
		) =>
			services.length === 0
				? Effect.succeed([])
				: database
						.execute((db) =>
							db.run(
								PG.from(ErrorIssues)
									.select(...CATALOG_ISSUE_COLUMNS)
									.where(($) => [
										$.orgId.eq(orgId),
										$.kind.eq("error"),
										$.serviceName.in_(...services),
										$.firstSeenAt.gte(DateTime.toEpochMillis(since)),
									])
									.orderBy(["occurrenceCount", "desc"])
									.limit(20),
							),
						)
						.pipe(
							Effect.map((rows) => Arr.map(rows, toCatalogIssue)),
							orFail("new issues"),
						)

		const attributeKeysIn: PrReviewTelemetryServiceApi["attributeKeysIn"] = (orgId, start, end) =>
			Effect.all(
				Arr.map(["span", "resource"] as const, (scope) =>
					warehouse.compiledQuery(
						systemTenant(orgId, ALERTING_SYSTEM_USER_ID),
						CH.compile(CH.attributeKeysQuery({ scope, limit: 2_000 }), {
							orgId,
							...window(start, end),
						}),
						{ profile: "aggregation", context: "prReviewAttributeKeysWindow" },
					),
				),
				{ concurrency: "unbounded" },
			).pipe(
				Effect.map((scopes) => new Set(Arr.map(scopes.flat(), (row) => row.attributeKey))),
				orFail("attribute keys"),
			)

		const commitTimes: PrReviewTelemetryServiceApi["commitTimes"] = (orgId, repositoryId, shas) =>
			shas.length === 0
				? Effect.succeed(new Map())
				: database
						.execute((db) =>
							db.run(
								PG.from(VcsCommits)
									.select("sha", "committedAt")
									.where(($) => [
										$.orgId.eq(orgId),
										$.repositoryId.eq(repositoryId),
										$.sha.in_(
											...Arr.flatMap(shas, (sha) =>
												Option.toArray(decodeSha(Str.toLowerCase(sha))),
											),
										),
									]),
							),
						)
						.pipe(
							Effect.map(
								(rows) =>
									new Map(
										Arr.map(
											rows,
											(row) =>
												[
													Str.toLowerCase(row.sha),
													DateTime.makeUnsafe(row.committedAt),
												] as const,
										),
									),
							),
							orFail("commit times"),
						)

		return {
			analyze,
			commitTimes,
			deploymentsSince,
			operationsIn,
			issueCountsIn,
			issuesFirstSeenSince,
			attributeKeysIn,
		} satisfies PrReviewTelemetryServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(WarehouseQueryService.layer))
}

const toCatalogIssue = (row: {
	readonly id: string
	readonly fingerprintHash: string
	readonly serviceName: string
	readonly exceptionType: string
	readonly errorLabel: string
	readonly exceptionMessage: string
	readonly topFrame: string
	readonly occurrenceCount: number
	readonly lastSeenAt: number
}): CatalogIssue => ({
	id: row.id,
	fingerprintHash: row.fingerprintHash,
	title: Str.slice(0, 200)(row.errorLabel || `${row.exceptionType}: ${row.exceptionMessage}`),
	service: row.serviceName,
	topFrame: row.topFrame,
	occurrences: row.occurrenceCount,
	lastSeenAt: row.lastSeenAt,
})
