import { McpInvalidInputError, McpQueryError, type McpToolRegistrar } from "./types"
import { formatNumber, truncate } from "../lib/format"
import { Number as Num, Effect, Schema, Array as Arr, String as Str, Option } from "effect"
import { ListErrorIssuesOutput } from "@maple/mcp-outputs"
import { CurrentMcpTenant } from "../tenant"
import { warehouseReadToMcpHandlers } from "../lib/map-warehouse-error"
import * as P from "../lib/params"
import { doc, type NextCall } from "../lib/tool-doc"
import { actorLabel } from "./error-issue-shared"
import { emptyResultHints } from "../lib/empty-result-hints"
import { resolveTimeRange } from "../lib/time"
import { ErrorIssueReadModelsService } from "@maple/backend-errors/ErrorIssueReadModelsService"
import { IssueKind, IssueListCursor, IssueSeverity, WorkflowState } from "@maple/domain/http"
import { formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-engine"
import { isUnlabelledError, labelExceptionlessFingerprints } from "@maple/query-engine/observability"
import { provideWarehouseExecutorFromTenant } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { orFallback } from "../lib/fallback"

type Output = typeof ListErrorIssuesOutput.Type
type AnyRow = Output["issues"][number]

/**
 * One-cell summary of whether this issue has been fixed before.
 *
 * `regression_count` alone reads as a number with no meaning; pairing it with
 * the date it was last resolved is what tells an agent to read the event log
 * before starting a fresh investigation.
 */
const describeFixHistory = (issue: {
	readonly regressionCount: number
	readonly lastResolvedAt: string | null
}): string => {
	if (issue.regressionCount === 0) return issue.lastResolvedAt === null ? "—" : "fixed once"
	const when = issue.lastResolvedAt === null ? "" : `, last fixed ${Str.slice(0, 10)(issue.lastResolvedAt)}`
	return `regressed ${issue.regressionCount}x${when}`
}

const stateCell = (issue: AnyRow): string =>
	issue.hasOpenIncident ? `${issue.workflowState} (incident)` : issue.workflowState

const exceptionCell = (issue: AnyRow): string =>
	truncate(
		issue.errorLabel ||
			("exceptionType" in issue ? `${issue.exceptionType}: ${issue.exceptionMessage}` : ""),
		50,
	)

const issueTable = (output: Output) => {
	const rows: ReadonlyArray<AnyRow> = output.issues
	if (output.compact) {
		return doc.table(
			["Issue ID", "State", "Severity", "Service", "Exception", "Events", "Last seen", "Fingerprint"],
			Arr.map(rows, (i) => [
				i.id,
				stateCell(i),
				i.severity ?? "—",
				i.serviceName,
				exceptionCell(i),
				formatNumber(i.occurrenceCount),
				Str.slice(0, 19)(i.lastSeenAt),
				i.fingerprintHash,
			]),
		)
	}
	return doc.table(
		[
			// Full id, not a prefix. The 8-char truncation this used to render was
			// pasted into error_detail as if it were a fingerprint, a different identity space.
			"Issue ID",
			"Kind",
			"State",
			"Severity",
			"Priority",
			"Service",
			"Exception",
			"Events",
			// An agent that cannot see an issue was fixed before will investigate it as if
			// it were new. This column is why the same bug used to get fixed more than once.
			"History",
			"Last seen",
			"Assigned",
			"Holder",
			// The warehouse identity, so an issue goes straight to error_detail.
			"Fingerprint",
		],
		Arr.map(rows, (i) => [
			i.id,
			i.kind,
			stateCell(i),
			i.severity ?? "—",
			"priority" in i ? String(i.priority) : "—",
			i.serviceName,
			exceptionCell(i),
			formatNumber(i.occurrenceCount),
			describeFixHistory(i),
			Str.slice(0, 19)(i.lastSeenAt),
			"assignedActor" in i && i.assignedActor !== null ? actorLabel(i.assignedActor) : "—",
			"leaseHolder" in i && i.leaseHolder !== null ? actorLabel(i.leaseHolder) : "—",
			i.fingerprintHash,
		]),
	)
}

const decodeCursor = Schema.decodeUnknownEffect(IssueListCursor)

const LABEL_LOOKBACK_MS = Num.multiply(Num.multiply(Num.multiply(Num.multiply(30, 24), 60), 60), 1000)

/**
 * Span-derived labels ("GET 404 /api/org") for error issues stored as "Unknown Error".
 * Cosmetic: a failed lookup keeps the stored label instead of failing the list.
 */
const spanLabelsFor = (
	tenant: typeof CurrentMcpTenant.Service,
	issues: ReadonlyArray<{
		readonly kind: string
		readonly errorLabel: string
		readonly fingerprintHash: string
		readonly lastSeenAt: string
	}>,
) => {
	const unlabelled = Arr.filter(issues, (i) => i.kind === "error" && isUnlabelledError(i.errorLabel))
	const seen = Arr.filter(
		Arr.map(unlabelled, (i) => parseWarehouseDateTime(i.lastSeenAt)),
		(ms) => !Number.isNaN(ms),
	)
	if (seen.length === 0) return Effect.succeed(new Map<string, string>())
	const endMs = Num.sum(Num.ReducerMax.combineAll(seen), 60_000)
	const startMs = Num.ReducerMax.combine(
		Num.subtract(Num.ReducerMin.combineAll(seen), Num.multiply(60, 60_000)),
		Num.subtract(endMs, LABEL_LOOKBACK_MS),
	)
	return labelExceptionlessFingerprints({
		fingerprintHashes: Arr.map(unlabelled, (i) => i.fingerprintHash),
		timeRange: { startTime: formatWarehouseDateTime(startMs), endTime: formatWarehouseDateTime(endMs) },
	}).pipe(
		provideWarehouseExecutorFromTenant(tenant),
		orFallback("exceptionless error labels", () => new Map<string, string>()),
	)
}

const MAX_LIMIT = 200

/** The call's filters as arguments, to repeat it with a bigger page. */
const filterArgs = (output: Output) => ({
	workflow_state: output.filters.workflowState,
	severity: output.filters.severity,
	kind: output.filters.kind,
	service: output.filters.service,
	exception_type: output.filters.exceptionType,
	search: output.filters.search,
	last_seen_after: output.filters.lastSeenAfter,
	compact: output.compact ? undefined : false,
	include_archived: output.filters.includeArchived ? true : undefined,
})

const nextCalls = (output: Output): ReadonlyArray<NextCall> => {
	const rows: ReadonlyArray<AnyRow> = output.issues
	const calls: Array<NextCall> = []
	for (const issue of Arr.filter(rows, (i) => i.workflowState === "regressed").slice(0, 3)) {
		calls.push(
			doc.next(
				"list_error_issue_events",
				{ issue_id: issue.id },
				`this issue was fixed ${
					issue.lastResolvedAt === null ? "before" : `on ${Str.slice(0, 10)(issue.lastResolvedAt)}`
				} and regressed; read what was already tried before investigating it as new`,
			),
		)
	}
	const topError = rows.find((i) => i.kind === "error")
	if (topError !== undefined) {
		calls.push(
			doc.next(
				"error_detail",
				// By issue: its events can sit under a fingerprint merged into it, which the hash misses.
				{ issue_id: topError.id },
				"sample traces for the most recent issue",
			),
		)
	}
	for (const issue of Arr.filter(rows, (i) => i.workflowState === "triage").slice(0, 3)) {
		calls.push(doc.next("claim_error_issue", { issue_id: issue.id }, "pick up this issue"))
		calls.push(
			doc.next("transition_error_issue", { issue_id: issue.id, to_state: "todo" }, "move to backlog"),
		)
	}
	return calls
}

export function registerListErrorIssuesTool(server: McpToolRegistrar) {
	server.define({
		name: "list_error_issues",
		title: "List Error Issues",
		description:
			"List tracked issues (one per error fingerprint, plus alert and integration issues) with workflow state, assignee, lease and regression history; state and notes persist across occurrences. For ad-hoc error counts in a window use find_errors. The `Issue ID` is what the issue tools take; the `Fingerprint` column is what error_detail takes. A `regressed` issue was fixed before and fired again: read its events before investigating it as new.",
		parameters: Schema.Struct({
			workflow_state: P.optionalOneOf(
				WorkflowState.literals,
				"Filter by workflow state (default: all non-archived)",
			),
			severity: P.optionalOneOf(
				[...IssueSeverity.literals, "unset"],
				"Filter by triage severity, or 'unset' for untriaged issues",
			),
			kind: P.optionalOneOf(
				IssueKind.literals,
				"Filter by issue kind: error (fingerprint groups), alert (alert-rule breaches; see list_alert_incidents) or integration (third-party webhooks)",
			),
			service: P.service(),
			last_seen_after: P.optionalWindowBound(
				'Only issues with an occurrence after this time, the way to ask "what fired recently" without paging the whole backlog',
			),
			exception_type: P.optionalText("Only issues with this exact exception type or error label"),
			search: P.optionalText(
				"Case-insensitive substring of the exception type, message, label or service name",
			),
			compact: P.optionalFlag(
				"Default true: narrow rows (id, state, severity, service, exception, events, last seen, fingerprint). Pass false for priority, assignment, lease and notes",
			),
			cursor: P.optionalText("The `nextCursor` from a previous page, to read the next one"),
			limit: P.limit({ default: 50, max: MAX_LIMIT, noun: "issues" }),
			include_archived: P.optionalFlag("Also return archived issues"),
		}),
		aliases: P.SERVICE_ALIASES,
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Listing error issues", "Checking open issues"],
		handler: Effect.fn("McpTool.listErrorIssues")(function* (params) {
			const tenant = yield* CurrentMcpTenant
			// Compact by default: a full page of 50 wide rows ran past 100k characters.
			const compact = params.compact !== false
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.ai.workflow_state": params.workflow_state ?? "all",
				"maple.ai.severity": params.severity ?? "all",
				"maple.ai.service": params.service ?? "all",
				"maple.ai.last_seen_after": params.last_seen_after ?? "none",
				"maple.ai.compact": compact,
				"maple.ai.limit": params.limit,
			})
			const readModels = yield* ErrorIssueReadModelsService
			const includeArchived = params.include_archived === true
			const cursor =
				params.cursor === undefined
					? undefined
					: yield* decodeCursor(params.cursor).pipe(
							Effect.mapError(
								() =>
									new McpInvalidInputError({
										message:
											"Invalid cursor: pass the `nextCursor` value from a previous list_error_issues page unchanged.",
										parameter: "cursor",
									}),
							),
						)
			const filterOpts = {
				workflowState: params.workflow_state,
				severity: params.severity,
				kind: params.kind,
				service: params.service,
				exceptionType: params.exception_type,
				search: params.search,
				startTime: params.last_seen_after,
				includeArchived,
			}

			const [result, totalMatching] = yield* Effect.all(
				[
					readModels.listIssues(tenant.orgId, {
						...filterOpts,
						limit: params.limit,
						...Option.match(Option.fromUndefinedOr(cursor), {
							onNone: () => undefined,
							onSome: (cursor) => ({ cursor }),
						}),
					}),
					readModels.countIssues(tenant.orgId, filterOpts),
				],
				{ concurrency: "unbounded" },
			).pipe(
				Effect.catchTags({
					"@maple/http/errors/ErrorPersistenceError": (error) =>
						Effect.fail(
							new McpQueryError({
								message: error.message,
								pipeName: "list_error_issues",
								cause: error,
							}),
						),
					...warehouseReadToMcpHandlers("list_error_issues"),
				}),
			)

			yield* Effect.annotateCurrentSpan("result.rowCount", result.issues.length)
			const issues = result.issues
			const labels = yield* spanLabelsFor(tenant, issues)
			// Alert and integration issues keep their title in exceptionType, not the label.
			const labelOf = (i: (typeof issues)[number]) =>
				labels.get(i.fingerprintHash) ?? (i.errorLabel || i.exceptionType)

			const filters: Output["filters"] = {
				...Option.match(Option.fromUndefinedOr(params.workflow_state), {
					onNone: () => undefined,
					onSome: (workflow_state) => ({ workflowState: workflow_state }),
				}),
				...Option.match(Option.fromUndefinedOr(params.severity), {
					onNone: () => undefined,
					onSome: (severity) => ({ severity }),
				}),
				...Option.match(Option.fromUndefinedOr(params.kind), {
					onNone: () => undefined,
					onSome: (kind) => ({ kind }),
				}),
				...Option.match(Option.fromUndefinedOr(params.service), {
					onNone: () => undefined,
					onSome: (service) => ({ service }),
				}),
				...Option.match(Option.fromUndefinedOr(params.exception_type), {
					onNone: () => undefined,
					onSome: (exception_type) => ({ exceptionType: exception_type }),
				}),
				...Option.match(Option.fromUndefinedOr(params.search), {
					onNone: () => undefined,
					onSome: (search) => ({ search }),
				}),
				...Option.match(Option.fromUndefinedOr(params.last_seen_after), {
					onNone: () => undefined,
					onSome: (last_seen_after) => ({ lastSeenAfter: last_seen_after }),
				}),
				includeArchived,
				limit: params.limit,
			}

			// Issues have no window; check the service name against the last 7 days of telemetry.
			const lastWeek = resolveTimeRange(undefined, undefined, Num.multiply(24, 7))
			const emptyHints =
				issues.length === 0 && params.service !== undefined
					? yield* emptyResultHints(
							{ service: params.service },
							{ startTime: lastWeek.st, endTime: lastWeek.et },
						)
					: []

			return {
				compact,
				filters,
				...(emptyHints.length > 0 ? { emptyHints } : undefined),
				total: issues.length,
				totalMatching,
				...Option.match(Option.fromUndefinedOr(result.nextCursor), {
					onNone: () => undefined,
					onSome: (nextCursor) => ({ nextCursor }),
				}),
				issues: compact
					? Arr.map(issues, (i) => ({
							id: i.id,
							kind: i.kind,
							fingerprintHash: i.fingerprintHash,
							workflowState: i.workflowState,
							severity: i.severity,
							serviceName: i.serviceName,
							errorLabel: labelOf(i),
							occurrenceCount: i.occurrenceCount,
							firstSeenAt: i.firstSeenAt,
							lastSeenAt: i.lastSeenAt,
							regressionCount: i.regressionCount,
							lastResolvedAt: i.lastResolvedAt,
							hasOpenIncident: i.hasOpenIncident,
						}))
					: Arr.map(issues, (i) => ({
							id: i.id,
							kind: i.kind,
							fingerprintHash: i.fingerprintHash,
							workflowState: i.workflowState,
							priority: i.priority,
							severity: i.severity,
							severitySource: i.severitySource,
							serviceName: i.serviceName,
							errorLabel: labelOf(i),
							exceptionType: i.exceptionType,
							exceptionMessage: i.exceptionMessage,
							topFrame: i.topFrame,
							occurrenceCount: i.occurrenceCount,
							firstSeenAt: i.firstSeenAt,
							lastSeenAt: i.lastSeenAt,
							assignedActor: i.assignedActor
								? {
										id: i.assignedActor.id,
										type: i.assignedActor.type,
										userId: i.assignedActor.userId,
										agentName: i.assignedActor.agentName,
										model: i.assignedActor.model,
										capabilities: i.assignedActor.capabilities,
									}
								: null,
							leaseHolder: i.leaseHolder
								? {
										id: i.leaseHolder.id,
										type: i.leaseHolder.type,
										userId: i.leaseHolder.userId,
										agentName: i.leaseHolder.agentName,
										model: i.leaseHolder.model,
										capabilities: i.leaseHolder.capabilities,
									}
								: null,
							leaseExpiresAt: i.leaseExpiresAt,
							notes: i.notes,
							hasOpenIncident: i.hasOpenIncident,
							regressionCount: i.regressionCount,
							lastResolvedAt: i.lastResolvedAt,
						})),
			}
		}),
		render: (output) => ({
			title: "Error Issues",
			scope: [
				["State", output.filters.workflowState],
				["Severity", output.filters.severity],
				["Kind", output.filters.kind],
				["Service", output.filters.service],
				["Last seen after", output.filters.lastSeenAfter],
				["Archived", output.filters.includeArchived ? "included" : undefined],
			],
			...(output.total === 0
				? {
						empty: {
							message: "No error issues found.",
							hints: [
								...(output.emptyHints ?? []),
								"Drop the workflow_state, severity, kind or service filters, or move last_seen_after earlier.",
								"Pass include_archived=true to include archived issues.",
							],
						},
					}
				: undefined),
			blocks:
				output.total === 0
					? []
					: [
							// Above the table: a long page can be cut before the line that counts it.
							doc.text(
								output.nextCursor === undefined || output.totalMatching === undefined
									? `Total: ${output.total}`
									: `Total: ${output.totalMatching}, ${output.total} on this page`,
							),
							issueTable(output),
						],
			// Keyset paging: the cursor continues from this page's last row.
			...(output.nextCursor === undefined
				? undefined
				: {
						truncation: {
							shown: output.total,
							...Option.match(Option.fromUndefinedOr(output.totalMatching), {
								onNone: () => undefined,
								onSome: (totalMatching) => ({ total: totalMatching }),
							}),
							noun: "issues",
							next: doc.next(
								"list_error_issues",
								{
									...filterArgs(output),
									limit: output.filters.limit,
									cursor: output.nextCursor,
								},
								"the next page",
							),
						},
					}),
			next: nextCalls(output),
		}),
	})
}
