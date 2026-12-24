import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { Schema } from "effect"
import {
	ActorType,
	ErrorIncidentStatus,
	ErrorIssueNotFoundError,
	ErrorPersistenceError,
	IssueKind,
	IssueSeverity,
	IssueSeveritySource,
	WorkflowState,
	MAX_ISSUE_MERGE_SOURCES,
} from "../errors"
import { SpanId, TraceId, UserId } from "@maple/primitives"
import { AuditedRead } from "../audit-log"
import { SymbolicatedStack } from "../../errors/js-stack"
import { AuthorizationV2 } from "./auth"
import { ListOf, ListQuery, Timestamp } from "./envelopes"
import { defineV2Error, V2CursorInvalid, V2CursorSortMismatch, V2ParameterInvalid } from "./errors"
import { publicErrors } from "./public-error"
import { V2WarehouseReadErrors } from "./query-errors"
import { ActorPublicId, ErrorIncidentPublicId, ErrorIssuePublicId } from "./resource-ids"
import { EndpointAccess, requires } from "../endpoint-access"

export const V2ErrorIssueActor = Schema.Struct({
	id: ActorPublicId,
	type: ActorType,
	user_id: Schema.NullOr(UserId),
	agent_name: Schema.NullOr(Schema.String),
	model: Schema.NullOr(Schema.String),
	capabilities: Schema.Array(Schema.String),
	last_active_at: Schema.NullOr(Timestamp),
}).annotate({
	identifier: "ErrorIssueActor",
	title: "Error issue actor",
	description: "A user or agent assigned to, or currently holding the lease for, an error issue.",
})
export type V2ErrorIssueActor = typeof V2ErrorIssueActor.Type

export const V2ErrorIssue = Schema.Struct({
	id: ErrorIssuePublicId,
	object: Schema.Literal("error_issue"),
	kind: IssueKind,
	fingerprint_hash: Schema.String,
	fingerprint_hashes: Schema.optionalKey(
		Schema.Array(Schema.String).annotate({
			description: "Every fingerprint the issue owns, its own first: merged-in issues add theirs.",
		}),
	),
	service_name: Schema.String,
	exception_type: Schema.String,
	exception_message: Schema.String,
	error_label: Schema.String,
	top_frame: Schema.String,
	workflow_state: WorkflowState,
	priority: Schema.Number,
	severity: Schema.NullOr(IssueSeverity),
	severity_source: Schema.NullOr(IssueSeveritySource),
	source_ref: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
	assigned_actor: Schema.NullOr(V2ErrorIssueActor),
	lease_holder: Schema.NullOr(V2ErrorIssueActor),
	lease_expires_at: Schema.NullOr(Timestamp),
	claimed_at: Schema.NullOr(Timestamp),
	notes: Schema.NullOr(Schema.String),
	first_seen_at: Timestamp,
	last_seen_at: Timestamp,
	occurrence_count: Schema.Number,
	resolved_at: Schema.NullOr(Timestamp),
	// Fix history, so a consumer can tell "never triaged" from "fixed before and
	// came back" without replaying the event log.
	last_resolved_at: Schema.NullOr(Timestamp),
	last_regressed_at: Schema.NullOr(Timestamp),
	regression_count: Schema.Number,
	resolved_versions: Schema.Array(Schema.String),
	snooze_until: Schema.NullOr(Timestamp),
	archived_at: Schema.NullOr(Timestamp),
	merged_into_issue_id: Schema.optionalKey(
		Schema.NullOr(ErrorIssuePublicId).annotate({
			description: "The issue this one was merged into. A merged issue is archived.",
		}),
	),
	has_open_incident: Schema.Boolean,
	// Activity rollups: comments include agent notes; closed-unmerged PRs are
	// counted by neither PR field.
	comment_count: Schema.Number,
	open_pull_request_count: Schema.Number,
	merged_pull_request_count: Schema.Number,
}).annotate({
	identifier: "ErrorIssue",
	title: "Error issue",
	description: "A deduplicated error, alert, or integration issue tracked through Maple's workflow.",
})
export type V2ErrorIssue = typeof V2ErrorIssue.Type

export const V2ErrorIssueTimeseriesPoint = Schema.Struct({
	bucket: Timestamp,
	count: Schema.Number,
}).annotate({ identifier: "ErrorIssueTimeseriesPoint" })
export type V2ErrorIssueTimeseriesPoint = typeof V2ErrorIssueTimeseriesPoint.Type

export const V2ErrorIssueSampleTrace = Schema.Struct({
	/** The occurrence's trace; null when it carried no trace context. */
	trace_id: Schema.NullOr(TraceId),
	/** The span it was recorded on; null when it was not recorded on a span. */
	span_id: Schema.NullOr(SpanId),
	service_name: Schema.String,
	timestamp: Timestamp,
	exception_message: Schema.String,
	duration_micros: Schema.Number,
	/** The span's deployment environment; null when it carried none. */
	deployment_environment: Schema.optionalKey(Schema.NullOr(Schema.String)),
	/** The emitting build's `service.version`; null when it carried none. */
	service_version: Schema.optionalKey(Schema.NullOr(Schema.String)),
	/** The end user the span named; null when it named none. */
	user_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
}).annotate({ identifier: "ErrorIssueSampleTrace" })
export type V2ErrorIssueSampleTrace = typeof V2ErrorIssueSampleTrace.Type

export const V2ErrorIssueEnvironment = Schema.Struct({
	name: Schema.String,
	count: Schema.Number,
}).annotate({
	identifier: "ErrorIssueEnvironment",
	description:
		"A deployment environment the issue was observed in over the requested window, with its occurrence count.",
})
export type V2ErrorIssueEnvironment = typeof V2ErrorIssueEnvironment.Type

/**
 * Pre-change closed enum on `V2ErrorIncident.reason` kept stable for already-shipped
 * iOS builds whose generated Swift decoder rejects unknown enum cases. `reopened`
 * incidents emit `reason: "first_seen"` alongside `open_reason: "reopened"`.
 */
export const V2ErrorIncidentLegacyReason = Schema.Literals(["first_seen", "regression", "manual"])

export const V2ErrorIncident = Schema.Struct({
	id: ErrorIncidentPublicId,
	object: Schema.Literal("error_incident"),
	issue_id: ErrorIssuePublicId,
	status: Schema.Literals(ErrorIncidentStatus.literals),
	reason: V2ErrorIncidentLegacyReason,
	/** Exact incident open reason (e.g. `first_seen`, `regression`, `reopened`, `manual`); open string so future values stay additive. */
	open_reason: Schema.optionalKey(Schema.String),
	first_triggered_at: Timestamp,
	last_triggered_at: Timestamp,
	resolved_at: Schema.NullOr(Timestamp),
	occurrence_count: Schema.Number,
}).annotate({ identifier: "ErrorIncident", title: "Error incident" })
export type V2ErrorIncident = typeof V2ErrorIncident.Type

export const V2SymbolicatedStack = SymbolicatedStack.annotate({
	identifier: "SymbolicatedStack",
	title: "Symbolicated stack",
	description:
		"A JavaScript stack trace mapped through uploaded source maps, top of stack first. `status` is `resolved` when every frame with a file mapped, `partial` when some did, `missing_map` when none did (`missing` lists the files with no map) and `not_applicable` when the trace has no JavaScript frames.",
})

export const V2ErrorIssueDetail = Schema.Struct({
	...V2ErrorIssue.fields,
	timeseries: Schema.Array(V2ErrorIssueTimeseriesPoint),
	sample_traces: Schema.Array(V2ErrorIssueSampleTrace),
	incidents: Schema.Array(V2ErrorIncident),
	environments: Schema.Array(V2ErrorIssueEnvironment),
	/** The newest stack trace in the window; null when no occurrence there carried one. */
	latest_stacktrace: Schema.optionalKey(Schema.NullOr(Schema.String)),
	/** `latest_stacktrace` mapped through the uploaded source maps; null when there is no stack. */
	latest_stack: Schema.optionalKey(Schema.NullOr(V2SymbolicatedStack)),
}).annotate({
	identifier: "ErrorIssueDetail",
	title: "Error issue detail",
	description:
		"The issue resource with its requested timeseries window, sample traces, incidents, the environments it was seen in, and its newest stack trace.",
})
export type V2ErrorIssueDetail = typeof V2ErrorIssueDetail.Type

/** Longest `search` term the list accepts; clients clamp to it rather than fail. */
export const ERROR_ISSUE_SEARCH_MAX_LENGTH = 200

export const V2ErrorIssueListQuery = Schema.Struct({
	...ListQuery.fields,
	workflow_state: Schema.optional(WorkflowState),
	severity: Schema.optional(Schema.Union([IssueSeverity, Schema.Literal("unset")])),
	kind: Schema.optional(IssueKind),
	service_name: Schema.optional(Schema.String),
	// Comma-separated fingerprint hashes. The unified errors list ranks
	// fingerprints by warehouse volume first, then asks for exactly those
	// issues — the reverse of the usual "list issues, then look up volume".
	// A repeated param would be the other idiom; a delimited string keeps the
	// v2 query surface to plain scalars, and these hashes are decimal digits so
	// the delimiter is never ambiguous.
	fingerprint_hash: Schema.optional(Schema.String),
	// Only issues observed in this deployment environment (resolved against the
	// warehouse's error events, scoped by start_time/end_time when provided).
	// Alert-kind issues carry no environment and are excluded when this is set.
	deployment_environment: Schema.optional(Schema.String),
	// Activity window: last_seen_at > start_time and first_seen_at < end_time.
	// Also bounds the deployment_environment lookup.
	start_time: Schema.optional(Timestamp),
	end_time: Schema.optional(Timestamp),
	// Only issues first seen or last regressed at or after this instant: what a
	// deploy introduced, rather than everything still occurring.
	introduced_after: Schema.optional(Timestamp),
	actionable: Schema.optional(Schema.Literal("true")),
	// `open`: someone still has to act (same set as `actionable`). `closed`: the
	// work is over or handed to verification (verifying, done, cancelled, wontfix).
	state: Schema.optional(Schema.Literals(["open", "closed"])),
	// Case-insensitive substring of the exception type, message, label or service.
	search: Schema.optional(Schema.String.check(Schema.isMaxLength(ERROR_ISSUE_SEARCH_MAX_LENGTH))),
	// Done issues are archived 14 days after they close; include them.
	include_archived: Schema.optional(Schema.Literal("true")),
	sort: Schema.optional(Schema.Literals(["last_seen", "severity"])),
}).annotate({
	identifier: "ErrorIssueListQuery",
	title: "Error issue list query",
})

export const V2ErrorIssueDetailQuery = Schema.Struct({
	start_time: Schema.optional(Timestamp),
	end_time: Schema.optional(Timestamp),
	bucket_seconds: Schema.optional(
		Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 60, maximum: 86_400 })),
	),
	sample_limit: Schema.optional(
		Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 100 })),
	),
})

const ErrorIssueList = ListOf(V2ErrorIssue).annotate({
	identifier: "ErrorIssueList",
	title: "Error issue list",
})

export const V2ErrorIssueServiceCount = Schema.Struct({
	service_name: Schema.String,
	open_count: Schema.Number,
}).annotate({
	identifier: "ErrorIssueServiceCount",
	title: "Error issue service count",
	description: "Number of open (actionable-state) error issues for one service.",
})
export type V2ErrorIssueServiceCount = typeof V2ErrorIssueServiceCount.Type

const ErrorIssueServiceCountList = ListOf(V2ErrorIssueServiceCount).annotate({
	identifier: "ErrorIssueServiceCountList",
	title: "Error issue service count list",
})

export const V2ErrorIssueTransitionParams = Schema.Struct({
	to_state: WorkflowState,
	// Recorded on the issue's event log with the transition.
	note: Schema.optionalKey(Schema.String),
	snooze_until: Schema.optionalKey(
		Schema.NullOr(Timestamp).annotate({
			description:
				'Only read with `to_state: "wontfix"`: new events after this time reopen the issue as `triage`. `null` suppresses them with no end date. Send it again with `wontfix` to change it; move the issue to another state to stop suppressing it.',
		}),
	),
	// The state the caller last read; when the issue has since moved, the request is a 409.
	expected_state: Schema.optionalKey(WorkflowState),
}).annotate({ identifier: "ErrorIssueTransitionParams", title: "Error issue transition parameters" })

export const V2ErrorIssueClaimParams = Schema.Struct({
	// How long the caller holds the lease; the server default applies when omitted.
	lease_duration_seconds: Schema.optionalKey(
		Schema.Int.check(Schema.isBetween({ minimum: 60, maximum: 7200 })),
	),
}).annotate({ identifier: "ErrorIssueClaimParams", title: "Error issue claim parameters" })

export const V2ErrorIssueReleaseParams = Schema.Struct({
	// Move the issue to this state as the lease is released.
	transition_to: Schema.optionalKey(WorkflowState),
	note: Schema.optionalKey(Schema.String),
}).annotate({ identifier: "ErrorIssueReleaseParams", title: "Error issue release parameters" })

export const V2ErrorIssueSeverityParams = Schema.Struct({
	// `null` or an omitted key clears the severity (generated clients omit nil).
	severity: Schema.optionalKey(Schema.NullOr(IssueSeverity)),
	note: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2_000))),
}).annotate({ identifier: "ErrorIssueSeverityParams", title: "Error issue severity parameters" })

export const V2ErrorIssueMergeParams = Schema.Struct({
	// Archived into the issue in the path; their fingerprints land on it from now on.
	source_issue_ids: Schema.Array(ErrorIssuePublicId).check(
		Schema.isMinLength(1),
		Schema.isMaxLength(MAX_ISSUE_MERGE_SOURCES),
	),
}).annotate({ identifier: "ErrorIssueMergeParams", title: "Error issue merge parameters" })

export const V2ErrorIssueTransitionConflict = defineV2Error({
	tag: "@maple/http/v2/ErrorIssueTransitionConflictError",
	status: 409,
	code: "error_issue_transition_invalid",
	title: "Error issue transition not allowed",
	message: "The issue cannot move to that state from its current state.",
	retry: "never",
	recovery: "refresh",
	identifier: "ErrorIssueTransitionConflictError",
})

export const V2ErrorIssueLeaseConflict = defineV2Error({
	tag: "@maple/http/v2/ErrorIssueLeaseConflictError",
	status: 409,
	code: "error_issue_lease_held",
	title: "Error issue is claimed by someone else",
	message: "Another actor holds the lease on this issue.",
	retry: "never",
	recovery: "refresh",
	identifier: "ErrorIssueLeaseHeldError",
})

const [errorIssueNotFound, errorPersistence] = publicErrors(ErrorIssueNotFoundError, ErrorPersistenceError)
const actionConflicts = [V2ErrorIssueTransitionConflict.schema, V2ErrorIssueLeaseConflict.schema] as const

export class V2ErrorIssuesApiGroup extends HttpApiGroup.make("errorIssues")
	.add(
		HttpApiEndpoint.get("list", "/", {
			query: V2ErrorIssueListQuery,
			success: ErrorIssueList,
			error: [
				V2CursorInvalid.schema,
				V2CursorSortMismatch.schema,
				errorPersistence,
				...V2WarehouseReadErrors,
			],
		})
			.annotate(AuditedRead, "telemetry.read")
			.annotateMerge(
				OpenApi.annotations({
					identifier: "listErrorIssues",
					summary: "List error issues",
					description:
						"Returns a bounded, cursor-paginated page of your organization's issues. Requires `error_issues:read`.",
				}),
			),
	)
	.add(
		// Static path — must be registered before the `/:id` param route.
		HttpApiEndpoint.get("serviceCounts", "/service_counts", {
			success: ErrorIssueServiceCountList,
			error: errorPersistence,
		})
			.annotate(AuditedRead, "telemetry.read")
			.annotateMerge(
				OpenApi.annotations({
					identifier: "listErrorIssueServiceCounts",
					summary: "List open issue counts by service",
					description:
						"Returns the number of open (actionable-state) error issues per service, in one call. Alert-kind issues are excluded. Requires `error_issues:read`.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.get("retrieve", "/:id", {
			params: { id: ErrorIssuePublicId },
			query: V2ErrorIssueDetailQuery,
			success: V2ErrorIssueDetail,
			error: [errorIssueNotFound, errorPersistence, ...V2WarehouseReadErrors],
		})
			.annotate(AuditedRead, "telemetry.read")
			.annotateMerge(
				OpenApi.annotations({
					identifier: "getErrorIssue",
					summary: "Retrieve an error issue",
					description:
						"Returns an issue with its timeseries, representative traces, and incident history. Requires `error_issues:read`.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.post("transition", "/:id/transitions", {
			params: { id: ErrorIssuePublicId },
			payload: V2ErrorIssueTransitionParams,
			success: V2ErrorIssue,
			error: [errorIssueNotFound, errorPersistence, ...actionConflicts, V2ParameterInvalid.schema],
		})
			.annotate(EndpointAccess, requires("error_issues:triage"))
			.annotateMerge(
				OpenApi.annotations({
					identifier: "transitionErrorIssue",
					summary: "Transition an error issue",
					description:
						"Moves the issue to another workflow state as the calling user, and returns the updated issue. Requires `error_issues:write`.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.post("claim", "/:id/claim", {
			params: { id: ErrorIssuePublicId },
			payload: V2ErrorIssueClaimParams,
			success: V2ErrorIssue,
			error: [errorIssueNotFound, errorPersistence, ...actionConflicts],
		})
			.annotate(EndpointAccess, requires("error_issues:triage"))
			.annotateMerge(
				OpenApi.annotations({
					identifier: "claimErrorIssue",
					summary: "Claim an error issue",
					description:
						"Takes the issue's lease as the calling user, so others see it is being worked on. Requires `error_issues:write`.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.post("release", "/:id/release", {
			params: { id: ErrorIssuePublicId },
			payload: V2ErrorIssueReleaseParams,
			success: V2ErrorIssue,
			error: [errorIssueNotFound, errorPersistence, ...actionConflicts],
		})
			.annotate(EndpointAccess, requires("error_issues:triage"))
			.annotateMerge(
				OpenApi.annotations({
					identifier: "releaseErrorIssue",
					summary: "Release an error issue",
					description:
						"Gives up the calling user's lease, optionally moving the issue to another state. Requires `error_issues:write`.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.post("merge", "/:id/merge", {
			params: { id: ErrorIssuePublicId },
			payload: V2ErrorIssueMergeParams,
			success: V2ErrorIssue,
			error: [errorIssueNotFound, errorPersistence, V2ParameterInvalid.schema],
		})
			.annotate(EndpointAccess, requires("error_issues:triage"))
			.annotateMerge(
				OpenApi.annotations({
					identifier: "mergeErrorIssues",
					summary: "Merge error issues",
					description:
						"Folds the source issues into this one: their occurrences and fingerprints land here from now on, and each source is archived pointing at it. Returns the merged issue. Requires `error_issues:write`.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.post("unmerge", "/:id/unmerge", {
			params: { id: ErrorIssuePublicId },
			success: V2ErrorIssue,
			error: [errorIssueNotFound, errorPersistence, V2ParameterInvalid.schema],
		})
			.annotate(EndpointAccess, requires("error_issues:triage"))
			.annotateMerge(
				OpenApi.annotations({
					identifier: "unmergeErrorIssue",
					summary: "Unmerge an error issue",
					description:
						"Splits a merged issue back out: it leaves the archive and its fingerprints land on it again. Returns the restored issue. Requires `error_issues:write`.",
				}),
			),
	)
	.add(
		HttpApiEndpoint.put("setSeverity", "/:id/severity", {
			params: { id: ErrorIssuePublicId },
			payload: V2ErrorIssueSeverityParams,
			success: V2ErrorIssue,
			error: [errorIssueNotFound, errorPersistence],
		})
			.annotate(EndpointAccess, requires("error_issues:triage"))
			.annotateMerge(
				OpenApi.annotations({
					identifier: "setErrorIssueSeverity",
					summary: "Set an error issue's severity",
					description:
						"Sets or clears the issue's manual severity as the calling user. Requires `error_issues:write`.",
				}),
			),
	)
	.prefix("/v2/error_issues")
	.middleware(AuthorizationV2)
	.annotateMerge(
		OpenApi.annotations({
			title: "Error Issues",
			description:
				"Deduplicated errors and alert-backed issues tracked through Maple's triage workflow.",
		}),
	)
	.annotate(EndpointAccess, requires("telemetry:read")) {}
