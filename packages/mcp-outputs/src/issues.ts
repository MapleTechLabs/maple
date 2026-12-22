import { Schema } from "effect"
import { ErrorIssueFingerprintGrouping, ErrorIssueSimilarIssue } from "@maple/domain/http/errors"

export const IssueActorSummary = Schema.Struct({
	id: Schema.String,
	type: Schema.Literals(["user", "agent"]),
	userId: Schema.NullOr(Schema.String),
	agentName: Schema.NullOr(Schema.String),
	model: Schema.NullOr(Schema.String),
	capabilities: Schema.Array(Schema.String),
})

export const ErrorIssueRow = Schema.Struct({
	id: Schema.String,
	kind: Schema.String,
	fingerprintHash: Schema.String,
	workflowState: Schema.String,
	priority: Schema.Number,
	severity: Schema.NullOr(Schema.String),
	severitySource: Schema.NullOr(Schema.String),
	serviceName: Schema.String,
	exceptionType: Schema.String,
	exceptionMessage: Schema.String,
	topFrame: Schema.String,
	occurrenceCount: Schema.Number,
	firstSeenAt: Schema.String,
	lastSeenAt: Schema.String,
	assignedActor: Schema.NullOr(IssueActorSummary),
	leaseHolder: Schema.NullOr(IssueActorSummary),
	leaseExpiresAt: Schema.NullOr(Schema.String),
	notes: Schema.NullOr(Schema.String),
	hasOpenIncident: Schema.Boolean,
	/** Fix history and the display label, which the text's History and Exception columns read. */
	errorLabel: Schema.String,
	regressionCount: Schema.Number,
	lastResolvedAt: Schema.NullOr(Schema.String),
})

/** The compact row (the default): identity, state and volume; no assignment, lease or notes. */
export const ErrorIssueCompactRow = Schema.Struct({
	id: Schema.String,
	kind: Schema.String,
	fingerprintHash: Schema.String,
	workflowState: Schema.String,
	severity: Schema.NullOr(Schema.String),
	serviceName: Schema.String,
	errorLabel: Schema.String,
	occurrenceCount: Schema.Number,
	firstSeenAt: Schema.String,
	lastSeenAt: Schema.String,
	regressionCount: Schema.Number,
	lastResolvedAt: Schema.NullOr(Schema.String),
	hasOpenIncident: Schema.Boolean,
})

export const ListErrorIssuesOutput = Schema.Struct({
	compact: Schema.Boolean,
	issues: Schema.Union([Schema.Array(ErrorIssueRow), Schema.Array(ErrorIssueCompactRow)]),
	/** Issues on this page. */
	total: Schema.Number,
	/** Issues matching the filters across every page. */
	totalMatching: Schema.optionalKey(Schema.Number),
	/** Pass back as `cursor` for the next page; absent on the last page. */
	nextCursor: Schema.optionalKey(Schema.String),
	filters: Schema.Struct({
		workflowState: Schema.optionalKey(Schema.String),
		severity: Schema.optionalKey(Schema.String),
		kind: Schema.optionalKey(Schema.String),
		service: Schema.optionalKey(Schema.String),
		exceptionType: Schema.optionalKey(Schema.String),
		search: Schema.optionalKey(Schema.String),
		lastSeenAfter: Schema.optionalKey(Schema.String),
		includeArchived: Schema.Boolean,
		limit: Schema.Number,
	}),
	/** On an empty result: filter values that do not exist in the window, with close matches. */
	emptyHints: Schema.optionalKey(Schema.Array(Schema.String)),
})

export const TransitionErrorIssueOutput = Schema.Struct({
	id: Schema.String,
	workflowState: Schema.String,
	/** The state before this call; equal to `toState` when the issue was already there. */
	fromState: Schema.String,
	toState: Schema.String,
	/** The state the move stepped through on the way, as `in_progress` (the claim) before `in_review`. */
	via: Schema.optionalKey(Schema.String),
	assignedActorId: Schema.NullOr(Schema.String),
	leaseHolderActorId: Schema.NullOr(Schema.String),
	snoozeUntil: Schema.NullOr(Schema.String),
	serviceName: Schema.String,
	exceptionType: Schema.String,
	note: Schema.optionalKey(Schema.String),
})

/** One issue's outcome in a multi-issue call: `ok` with the move made, or the refusal. */
export const IssueBatchResult = Schema.Struct({
	id: Schema.String,
	ok: Schema.Boolean,
	fromState: Schema.optionalKey(Schema.String),
	workflowState: Schema.optionalKey(Schema.String),
	error: Schema.optionalKey(Schema.String),
})

export const TransitionErrorIssuesOutput = Schema.Struct({
	toState: Schema.String,
	succeeded: Schema.Number,
	failed: Schema.Number,
	results: Schema.Array(IssueBatchResult),
	note: Schema.optionalKey(Schema.String),
})

export const SetIssueSeverityOutput = Schema.Struct({
	id: Schema.String,
	severity: Schema.NullOr(Schema.String),
	severitySource: Schema.NullOr(Schema.String),
	/** False when an AI write was blocked by a manual override. */
	applied: Schema.Boolean,
	workflowState: Schema.String,
	serviceName: Schema.String,
	note: Schema.optionalKey(Schema.String),
})

export const MergeErrorIssuesOutput = Schema.Struct({
	/** The issue that was kept. */
	id: Schema.String,
	mergedIssueIds: Schema.Array(Schema.String),
	/** Every fingerprint the kept issue now owns, its own first. */
	fingerprintHashes: Schema.Array(Schema.String),
	occurrenceCount: Schema.Number,
	workflowState: Schema.String,
	serviceName: Schema.String,
})

/** Why each fingerprint of an issue is on it: how it arrived and the rule that keyed it. */
export const ExplainErrorGroupingOutput = Schema.Struct({
	issueId: Schema.String,
	fingerprints: Schema.Array(ErrorIssueFingerprintGrouping),
	/** More fingerprints than were explained; the rest are left out. */
	truncated: Schema.Boolean,
})

export const ListSimilarErrorIssuesOutput = Schema.Struct({
	issueId: Schema.String,
	/** Suggested duplicates, most similar first. A suggestion, never a confirmed duplicate. */
	issues: Schema.Array(ErrorIssueSimilarIssue),
})

export const DetachErrorFingerprintOutput = Schema.Struct({
	id: Schema.String,
	/** Pinned off the issue: its next occurrence opens an issue of its own. */
	detachedFingerprintHash: Schema.String,
	/** The fingerprints the issue still owns, its own first. */
	fingerprintHashes: Schema.Array(Schema.String),
	occurrenceCount: Schema.Number,
	workflowState: Schema.String,
	serviceName: Schema.String,
})

export const ClaimErrorIssueOutput = Schema.Struct({
	id: Schema.String,
	workflowState: Schema.String,
	leaseHolderActorId: Schema.String,
	leaseExpiresAt: Schema.String,
	claimedAt: Schema.String,
	/** The lease holder's agent name or user id. */
	holder: Schema.String,
})

export const ReleaseErrorIssueOutput = Schema.Struct({
	id: Schema.String,
	workflowState: Schema.String,
	previousLeaseHolderActorId: Schema.NullOr(Schema.String),
})

export const CommentOnErrorIssueOutput = Schema.Struct({
	eventId: Schema.String,
	issueId: Schema.String,
	type: Schema.Literals(["comment", "agent_note"]),
	actorId: Schema.NullOr(Schema.String),
	/** The commenting actor's agent name or user id. */
	actor: Schema.String,
})

export const ProposeFixOutput = Schema.Struct({
	issueId: Schema.String,
	workflowState: Schema.String,
	prUrl: Schema.NullOr(Schema.String),
	/** Per-issue outcomes for `also_issue_ids`, the other issues the same fix covers. */
	also: Schema.optionalKey(Schema.Array(IssueBatchResult)),
})

export const LinkPullRequestOutput = Schema.Struct({
	pullRequestId: Schema.String,
	issueId: Schema.String,
	repoFullName: Schema.String,
	number: Schema.Number,
	url: Schema.String,
	state: Schema.Literals(["open", "merged", "closed"]),
})

export const ErrorIssueEventRow = Schema.Struct({
	id: Schema.String,
	type: Schema.String,
	fromState: Schema.NullOr(Schema.String),
	toState: Schema.NullOr(Schema.String),
	actorId: Schema.NullOr(Schema.String),
	createdAt: Schema.String,
	payload: Schema.Record(Schema.String, Schema.Json),
	/** `agent:<name>`, a user id, or `system`. */
	actor: Schema.String,
})

export const ListErrorIssueEventsOutput = Schema.Struct({
	issueId: Schema.String,
	events: Schema.Array(ErrorIssueEventRow),
	total: Schema.Number,
	/** The page size asked for; a full page may mean older events were left out. */
	limit: Schema.Number,
})

export const RegisterAgentOutput = Schema.Struct({
	id: Schema.String,
	agentName: Schema.NullOr(Schema.String),
	model: Schema.NullOr(Schema.String),
	capabilities: Schema.Array(Schema.String),
})

export const ErrorIncidentRow = Schema.Struct({
	id: Schema.String,
	issueId: Schema.String,
	status: Schema.String,
	reason: Schema.String,
	firstTriggeredAt: Schema.String,
	lastTriggeredAt: Schema.String,
	resolvedAt: Schema.NullOr(Schema.String),
	occurrenceCount: Schema.Number,
})

export const ListErrorIncidentsOutput = Schema.Struct({
	incidents: Schema.Array(ErrorIncidentRow),
	total: Schema.Number,
	openCount: Schema.Number,
	/** Set when the list was narrowed to one issue; absent means org-wide open incidents. */
	issueId: Schema.optionalKey(Schema.String),
	/** Set when the list was narrowed to several issues. */
	issueIds: Schema.optionalKey(Schema.Array(Schema.String)),
	/** Of `issueIds`, the ones with no incident at all; absent when the list was cut by `limit`. */
	issuesWithoutIncidents: Schema.optionalKey(Schema.Array(Schema.String)),
	limit: Schema.optionalKey(Schema.Number),
	/** More incidents matched than `limit` let through. */
	hasMore: Schema.optionalKey(Schema.Boolean),
})

/** A destination the policy delivers to; `name`/`type` are null when it no longer exists. */
export const ErrorNotificationPolicyDestination = Schema.Struct({
	id: Schema.String,
	/** The same destination's id in the REST API (`dest_…`). */
	publicId: Schema.String,
	name: Schema.NullOr(Schema.String),
	type: Schema.NullOr(Schema.String),
	enabled: Schema.Boolean,
})

export const ErrorNotificationPolicyEnvironmentRouteOutput = Schema.Struct({
	environments: Schema.Array(Schema.String),
	destinationIds: Schema.Array(Schema.String),
	destinations: Schema.Array(ErrorNotificationPolicyDestination),
})

export const ErrorNotificationPolicyOutput = Schema.Struct({
	enabled: Schema.Boolean,
	destinationIds: Schema.Array(Schema.String),
	/** Set when the destination names could not be read; ids are still exact. */
	destinationNamesUnavailable: Schema.optionalKey(Schema.Boolean),
	destinations: Schema.Array(ErrorNotificationPolicyDestination),
	environmentRoutes: Schema.Array(ErrorNotificationPolicyEnvironmentRouteOutput),
	environments: Schema.Array(Schema.String),
	excludeEnvironments: Schema.Array(Schema.String),
	serviceNames: Schema.Array(Schema.String),
	excludeServiceNames: Schema.Array(Schema.String),
	notifyOnFirstSeen: Schema.Boolean,
	notifyOnRegression: Schema.Boolean,
	notifyOnResolve: Schema.Boolean,
	minOccurrenceCount: Schema.Number,
	/** Occurrences a first-seen incident must open with to notify while the org has early promotions left; at least 3 past them. */
	firstNotificationThreshold: Schema.Number,
	severity: Schema.String,
	updatedAt: Schema.String,
	/** `system` while the org still runs on the defaults. */
	updatedBy: Schema.String,
})

/** @alias The get tool's output, named per tool. */
export const GetErrorNotificationPolicyOutput = ErrorNotificationPolicyOutput

/** @alias The update tool's output, named per tool. */
export const UpdateErrorNotificationPolicyOutput = ErrorNotificationPolicyOutput
