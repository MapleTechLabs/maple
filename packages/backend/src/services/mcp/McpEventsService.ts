import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertIncidents, Deployments, ErrorIssueEvents, ErrorIssues } from "@maple/db/tables"
import type { AlertIncidentLabels } from "@maple/domain/alerts"
import type { DeploymentOutcome } from "@maple/domain/deployments"
import type { IssueKind, IssueSeverity, WorkflowState } from "@maple/domain/error-issues"
import type { AlertRuleId, OrgId } from "@maple/primitives"
import { Number as Num, Array as Arr, Context, Effect, Layer, Schema } from "effect"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend/platform/db-execute"

export class McpEventsStorageError extends Schema.TaggedError<McpEventsStorageError>()(
	"@maple/backend/services/mcp/McpEventsStorageError",
	{
		message: Schema.String,
		cause: Schema.optionalKey(Schema.String),
	},
) {}

const toStorageError = makePersistenceErrorMapper(McpEventsStorageError, "MCP events query failed")

/** Lower bound for one cursor-paged poll query, ordered by `(timestampMs ASC, rowId ASC)`. */
export interface McpEventPollPosition {
	readonly afterMs: number
	readonly afterId: string
	/** True when `afterId` is empty and rows right at `afterMs` belong in the page (e.g. a `maxAgeMs` floor). */
	readonly inclusive: boolean
}

export interface McpEventPage<A> {
	readonly items: ReadonlyArray<A>
	readonly hasMore: boolean
}

export interface AlertIncidentPollFilter {
	readonly severity?: string | undefined
	readonly ruleId?: AlertRuleId | undefined
	readonly service?: string | undefined
}

export interface AlertTriggeredEventItem {
	readonly eventId: string
	readonly rowId: string
	readonly timestampMs: number
	readonly incidentId: string
	readonly ruleId: string
	readonly ruleName: string
	readonly severity: string
	readonly signalType: string
	readonly status: string
	readonly comparator: string
	readonly threshold: number
	readonly observedValue: number | null
	readonly groupKey: string | null
	readonly groupLabel: string | null
	readonly labels: AlertIncidentLabels | null
	readonly firstTriggeredAtMs: number
	readonly errorIssueId: string | null
}

export interface AlertResolvedEventItem {
	readonly eventId: string
	readonly rowId: string
	readonly timestampMs: number
	readonly incidentId: string
	readonly ruleId: string
	readonly ruleName: string
	readonly severity: string
	readonly signalType: string
	readonly groupKey: string | null
	readonly groupLabel: string | null
	readonly labels: AlertIncidentLabels | null
	readonly firstTriggeredAtMs: number
	readonly resolvedAtMs: number
	readonly errorIssueId: string | null
}

export interface ErrorIssuePollFilter {
	readonly service?: string | undefined
	readonly severity?: IssueSeverity | undefined
	readonly kind?: IssueKind | undefined
}

export interface ErrorIssueEventItem {
	readonly eventId: string
	readonly rowId: string
	readonly timestampMs: number
	readonly issueId: string
	readonly kind: IssueKind
	readonly serviceName: string
	readonly exceptionType: string
	readonly exceptionMessage: string
	readonly topFrame: string
	readonly severity: IssueSeverity | null
	readonly workflowState: WorkflowState
	readonly priority: number
	readonly fromState: WorkflowState | null
	readonly toState: WorkflowState | null
	readonly occurrenceCount: number
	readonly firstSeenAtMs: number
	readonly lastSeenAtMs: number
}

export interface DeploymentPollFilter {
	readonly stack?: string | undefined
	readonly stage?: string | undefined
	readonly environment?: string | undefined
	readonly service?: string | undefined
	readonly outcome?: DeploymentOutcome | undefined
}

export interface DeploymentRecordedEventItem {
	readonly eventId: string
	readonly rowId: string
	readonly timestampMs: number
	readonly deploymentId: string
	readonly stack: string
	readonly stage: string
	readonly environment: string | null
	readonly release: string | null
	readonly services: ReadonlyArray<string>
	readonly outcome: DeploymentOutcome
	readonly actor: string | null
	readonly ciUrl: string | null
	readonly resourceCount: number
	readonly edgeCount: number
	readonly startedAtMs: number | null
	readonly finishedAtMs: number
}

export interface McpEventsServiceApi {
	readonly pollAlertTriggered: (
		orgId: OrgId,
		position: McpEventPollPosition,
		limit: number,
		filter: AlertIncidentPollFilter,
	) => Effect.Effect<McpEventPage<AlertTriggeredEventItem>, McpEventsStorageError>
	readonly pollAlertResolved: (
		orgId: OrgId,
		position: McpEventPollPosition,
		limit: number,
		filter: AlertIncidentPollFilter,
	) => Effect.Effect<McpEventPage<AlertResolvedEventItem>, McpEventsStorageError>
	readonly pollErrorIssueEvents: (
		orgId: OrgId,
		eventType: "created" | "regression",
		position: McpEventPollPosition,
		limit: number,
		filter: ErrorIssuePollFilter,
	) => Effect.Effect<McpEventPage<ErrorIssueEventItem>, McpEventsStorageError>
	readonly pollDeployments: (
		orgId: OrgId,
		position: McpEventPollPosition,
		limit: number,
		filter: DeploymentPollFilter,
	) => Effect.Effect<McpEventPage<DeploymentRecordedEventItem>, McpEventsStorageError>
}

interface ComparableTimestampColumn {
	readonly gt: (value: number) => PG.Condition
	readonly gte: (value: number) => PG.Condition
	readonly eq: (value: number) => PG.Condition
}

interface ComparableIdColumn {
	readonly gt: (value: never) => PG.Condition
}

/** Cursor lower-bound predicate for `(timestamp ASC, id ASC)` pagination. */
const afterPosition = (
	timestampCol: ComparableTimestampColumn,
	idCol: ComparableIdColumn,
	position: McpEventPollPosition,
): PG.Condition => {
	if (position.afterId.length === 0) {
		return position.inclusive ? timestampCol.gte(position.afterMs) : timestampCol.gt(position.afterMs)
	}
	return PG.or(
		timestampCol.gt(position.afterMs),
		PG.and(timestampCol.eq(position.afterMs), idCol.gt(position.afterId as never)),
	)
}

const paginate = <A>(rows: ReadonlyArray<A>, limit: number): McpEventPage<A> => ({
	items: Arr.take(rows, limit),
	hasMore: rows.length > limit,
})

/**
 * Stateless Postgres poll reads backing the MCP Events extension (`io.modelcontextprotocol/events`).
 * Kept on `Database` alone so `/mcp` isolates never pull in the warehouse or alert-evaluation graphs.
 */
export class McpEventsService extends Context.Service<McpEventsService, McpEventsServiceApi>()(
	"@maple/backend/services/mcp/McpEventsService",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const dbExecute = makeDbExecute(database, "McpEventsService", toStorageError)

			const pollAlertTriggered: McpEventsServiceApi["pollAlertTriggered"] = Effect.fn(
				"McpEventsService.pollAlertTriggered",
			)(function* (orgId, position, limit, filter) {
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(AlertIncidents)
							.select(($) => ({
								id: $.id,
								ruleId: $.ruleId,
								ruleName: $.ruleName,
								severity: $.severity,
								signalType: $.signalType,
								status: $.status,
								comparator: $.comparator,
								threshold: $.threshold,
								lastObservedValue: $.lastObservedValue,
								groupKey: $.groupKey,
								groupLabel: $.groupLabel,
								labelsJson: $.labelsJson,
								firstTriggeredAt: $.firstTriggeredAt,
								errorIssueId: $.errorIssueId,
							}))
							.where(($) => [
								$.orgId.eq(orgId),
								afterPosition($.firstTriggeredAt, $.id, position),
								...(filter.severity === undefined ? [] : [$.severity.eq(filter.severity)]),
								...(filter.ruleId === undefined ? [] : [$.ruleId.eq(filter.ruleId)]),
								...(filter.service === undefined
									? []
									: [
											PG.or(
												PG.jsonContains($.labelsJson, { service: filter.service }),
												$.groupKey.eq(filter.service),
											),
										]),
							])
							.orderBy(["firstTriggeredAt", "asc"], ["id", "asc"])
							.limit(Num.increment(limit)),
					),
				)
				const page = paginate(rows, limit)
				return {
					hasMore: page.hasMore,
					items: Arr.map(page.items, (row): AlertTriggeredEventItem => ({
						eventId: `alert.triggered:${row.id}`,
						rowId: row.id,
						timestampMs: row.firstTriggeredAt,
						incidentId: row.id,
						ruleId: row.ruleId,
						ruleName: row.ruleName,
						severity: row.severity,
						signalType: row.signalType,
						status: row.status,
						comparator: row.comparator,
						threshold: row.threshold,
						observedValue: row.lastObservedValue,
						groupKey: row.groupKey,
						groupLabel: row.groupLabel,
						labels: row.labelsJson,
						firstTriggeredAtMs: row.firstTriggeredAt,
						errorIssueId: row.errorIssueId,
					})),
				}
			})

			const pollAlertResolved: McpEventsServiceApi["pollAlertResolved"] = Effect.fn(
				"McpEventsService.pollAlertResolved",
			)(function* (orgId, position, limit, filter) {
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(AlertIncidents)
							.select(($) => ({
								id: $.id,
								ruleId: $.ruleId,
								ruleName: $.ruleName,
								severity: $.severity,
								signalType: $.signalType,
								groupKey: $.groupKey,
								groupLabel: $.groupLabel,
								labelsJson: $.labelsJson,
								firstTriggeredAt: $.firstTriggeredAt,
								resolvedAt: $.resolvedAt,
								errorIssueId: $.errorIssueId,
							}))
							.where(($) => [
								$.orgId.eq(orgId),
								$.resolvedAt.isNotNull(),
								afterPosition($.resolvedAt, $.id, position),
								...(filter.severity === undefined ? [] : [$.severity.eq(filter.severity)]),
								...(filter.ruleId === undefined ? [] : [$.ruleId.eq(filter.ruleId)]),
								...(filter.service === undefined
									? []
									: [
											PG.or(
												PG.jsonContains($.labelsJson, { service: filter.service }),
												$.groupKey.eq(filter.service),
											),
										]),
							])
							.orderBy(["resolvedAt", "asc"], ["id", "asc"])
							.limit(Num.increment(limit)),
					),
				)
				const page = paginate(rows, limit)
				return {
					hasMore: page.hasMore,
					items: Arr.flatMap(page.items, (row): ReadonlyArray<AlertResolvedEventItem> =>
						row.resolvedAt === null
							? []
							: [
									{
										eventId: `alert.resolved:${row.id}`,
										rowId: row.id,
										timestampMs: row.resolvedAt,
										incidentId: row.id,
										ruleId: row.ruleId,
										ruleName: row.ruleName,
										severity: row.severity,
										signalType: row.signalType,
										groupKey: row.groupKey,
										groupLabel: row.groupLabel,
										labels: row.labelsJson,
										firstTriggeredAtMs: row.firstTriggeredAt,
										resolvedAtMs: row.resolvedAt,
										errorIssueId: row.errorIssueId,
									},
								],
					),
				}
			})

			const pollErrorIssueEvents: McpEventsServiceApi["pollErrorIssueEvents"] = Effect.fn(
				"McpEventsService.pollErrorIssueEvents",
			)(function* (orgId, eventType, position, limit, filter) {
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(ErrorIssueEvents, "e")
							.innerJoin(ErrorIssues, "i", (event, issue) =>
								event.issueId.eq(issue.id).and(event.orgId.eq(issue.orgId)),
							)
							.select(($) => ({
								eventId: $.id,
								eventCreatedAt: $.createdAt,
								fromState: $.fromState,
								toState: $.toState,
								issueId: $.i.id,
								kind: $.i.kind,
								serviceName: $.i.serviceName,
								exceptionType: $.i.exceptionType,
								exceptionMessage: $.i.exceptionMessage,
								topFrame: $.i.topFrame,
								severity: $.i.severity,
								workflowState: $.i.workflowState,
								priority: $.i.priority,
								occurrenceCount: $.i.occurrenceCount,
								firstSeenAt: $.i.firstSeenAt,
								lastSeenAt: $.i.lastSeenAt,
							}))
							.where(($) => [
								$.orgId.eq(orgId),
								$.type.eq(eventType),
								afterPosition($.createdAt, $.id, position),
								...(filter.service === undefined ? [] : [$.i.serviceName.eq(filter.service)]),
								...(filter.severity === undefined ? [] : [$.i.severity.eq(filter.severity)]),
								...(filter.kind === undefined ? [] : [$.i.kind.eq(filter.kind)]),
							])
							.orderBy(["eventCreatedAt", "asc"], ["eventId", "asc"])
							.limit(Num.increment(limit)),
					),
				)
				const page = paginate(rows, limit)
				return {
					hasMore: page.hasMore,
					items: Arr.map(page.items, (row): ErrorIssueEventItem => ({
						eventId: row.eventId,
						rowId: row.eventId,
						timestampMs: row.eventCreatedAt,
						issueId: row.issueId,
						kind: row.kind,
						serviceName: row.serviceName,
						exceptionType: row.exceptionType,
						exceptionMessage: row.exceptionMessage,
						topFrame: row.topFrame,
						severity: row.severity,
						workflowState: row.workflowState,
						priority: row.priority,
						fromState: row.fromState,
						toState: row.toState,
						occurrenceCount: row.occurrenceCount,
						firstSeenAtMs: row.firstSeenAt,
						lastSeenAtMs: row.lastSeenAt,
					})),
				}
			})

			const pollDeployments: McpEventsServiceApi["pollDeployments"] = Effect.fn(
				"McpEventsService.pollDeployments",
			)(function* (orgId, position, limit, filter) {
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(Deployments)
							.where(($) => [
								$.orgId.eq(orgId),
								afterPosition($.createdAt, $.id, position),
								...(filter.stack === undefined ? [] : [$.stack.eq(filter.stack)]),
								...(filter.stage === undefined ? [] : [$.stage.eq(filter.stage)]),
								...(filter.environment === undefined
									? []
									: [$.environment.eq(filter.environment)]),
								...(filter.outcome === undefined ? [] : [$.outcome.eq(filter.outcome)]),
								...(filter.service === undefined
									? []
									: [PG.jsonContains($.services, [filter.service])]),
							])
							.select(($) => ({
								id: $.id,
								stack: $.stack,
								stage: $.stage,
								environment: $.environment,
								release: $.release,
								services: $.services,
								outcome: $.outcome,
								actor: $.actor,
								ciUrl: $.ciUrl,
								resourceCount: $.resourceCount,
								edgeCount: $.edgeCount,
								startedAt: $.startedAt,
								finishedAt: $.finishedAt,
								createdAt: $.createdAt,
							}))
							.orderBy(["createdAt", "asc"], ["id", "asc"])
							.limit(Num.increment(limit)),
					),
				)
				const page = paginate(rows, limit)
				return {
					hasMore: page.hasMore,
					items: Arr.map(page.items, (row): DeploymentRecordedEventItem => ({
						eventId: `deployment.recorded:${row.id}`,
						rowId: row.id,
						timestampMs: row.createdAt,
						deploymentId: row.id,
						stack: row.stack,
						stage: row.stage,
						environment: row.environment,
						release: row.release,
						services: row.services,
						outcome: row.outcome,
						actor: row.actor,
						ciUrl: row.ciUrl,
						resourceCount: row.resourceCount,
						edgeCount: row.edgeCount,
						startedAtMs: row.startedAt,
						finishedAtMs: row.finishedAt,
					})),
				}
			})

			return {
				pollAlertTriggered,
				pollAlertResolved,
				pollErrorIssueEvents,
				pollDeployments,
			} satisfies McpEventsServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
