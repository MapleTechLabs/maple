import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { Schema, SchemaGetter, Array as Arr, Record as Rec } from "effect"
import {
	ActorId,
	AlertDestinationId,
	ErrorIncidentId,
	ErrorIssueEventId,
	ErrorIssueId,
	ErrorIssuePullRequestId,
	ErrorIssueVerificationId,
	InvestigationId,
	IsoDateTimeString,
	IssueEscalationId,
	PostgresTransactionId,
	SpanId,
	TraceId,
	UserId,
} from "@maple/primitives"
import { AuditedRead } from "./audit-log"
import { SessionAuthorization } from "./current-tenant"
import { AlertSeverity } from "./alerts"
import {
	PullRequestLinkSource,
	PullRequestLinkState,
	VerificationStatus,
	VerificationVerdict,
} from "./fix-verification"
import { VcsProviderId } from "./vcs"
import { HttpTaggedError } from "./error-policy"
import { TinybirdDateTime } from "../query-engine"
import { warehouseReadHttpErrors } from "./warehouse"

import {
	ActorType,
	ErrorIncidentReason,
	ErrorIncidentStatus,
	ErrorIssueEventType,
	ErrorNotificationEnvironmentRoute,
	ErrorNotificationScopeList,
	IssueEscalationReason,
	IssueEscalationSource,
	IssueEscalationStatus,
	IssueKind,
	IssueSeverity,
	IssueSeveritySource,
	MAX_ERROR_NOTIFICATION_ENV_ROUTES,
	WorkflowState,
} from "../error-issues"
import { EndpointAccess, handlerChecks, requires } from "./endpoint-access"
import { SymbolicatedStack } from "../errors/js-stack"
import { GroupingRule } from "../tinybird/grouping"
import { GroupingConfig, OrgGroupingRule } from "../tinybird/grouping-rules"
export {
	ActorType,
	ErrorIncidentReason,
	ErrorIncidentStatus,
	ErrorIssueEventType,
	ErrorNotificationEnvironmentRoute,
	ErrorNotificationScopeList,
	ErrorNotificationScopePattern,
	IssueFingerprintSource,
	IssueKind,
	IssueSeverity,
	IssueSeveritySource,
	MAX_ERROR_NOTIFICATION_ENV_NAME_CHARS,
	MAX_ERROR_NOTIFICATION_ENV_ROUTES,
	MAX_ERROR_NOTIFICATION_ENVS_PER_ROUTE,
	MAX_ERROR_NOTIFICATION_SCOPE_ITEMS,
	MAX_ERROR_NOTIFICATION_SCOPE_PATTERN_CHARS,
	WorkflowState,
} from "../error-issues"

/**
 * The legal workflow-state moves. Rows are the "from" state, values the allowed
 * "to" states.
 *
 * Single source of truth on purpose — this used to be copied into
 * `ErrorsService`, the `transition_error_issue` tool description, and the web's
 * `StateSelect`, where the three drifted independently and the tool description
 * was the copy nobody remembered to update.
 *
 * `done` is reachable from every actionable state, not just `in_review`. The
 * narrower rule made sense for code-review-shaped work but not for the issue
 * hub at large: alert- and integration-kind issues are created in `triage` and
 * nothing ever advances them through review, so requiring `in_review` first
 * left them with no way to be retired at all — by a human or by auto-resolve.
 *
 * `cancelled` stays terminal. `done → regressed` is the errors tick's reopen
 * path; `done → triage` stays legal for a human who wants to re-triage a fixed
 * issue by hand.
 */
export const WORKFLOW_TRANSITIONS: Record<WorkflowState, ReadonlyArray<WorkflowState>> = {
	triage: ["todo", "in_progress", "done", "cancelled", "wontfix"],
	regressed: ["triage", "todo", "in_progress", "done", "cancelled", "wontfix"],
	todo: ["triage", "in_progress", "done", "cancelled", "wontfix"],
	in_progress: ["triage", "todo", "in_review", "verifying", "done", "cancelled", "wontfix"],
	in_review: ["triage", "in_progress", "verifying", "done", "cancelled", "wontfix"],
	verifying: ["triage", "todo", "in_progress", "in_review", "done", "cancelled", "wontfix"],
	// `done → verifying` is the merge path for an issue somebody already closed by
	// hand: the merge is still worth confirming, and a verdict of "not fixed" is
	// how it gets reopened without waiting for the next occurrence.
	done: ["triage", "regressed", "in_progress", "verifying", "cancelled", "wontfix"],
	cancelled: [],
	wontfix: ["triage", "cancelled"],
} satisfies Record<WorkflowState, ReadonlyArray<WorkflowState>>

/**
 * Every workflow state in canonical display order. The order the issue hub
 * shows states in — groups, selects, and status menus — so a list of states
 * reads the same everywhere.
 */
export const WORKFLOW_STATE_ORDER: ReadonlyArray<WorkflowState> = WorkflowState.literals

/**
 * States only the errors tick may move an issue into.
 *
 * `regressed` records something observed — a fixed issue started firing from a
 * build that was not running when it was resolved. A human picking it from a
 * menu would be asserting that observation rather than making it, and the
 * evaluator would overwrite the claim on its next tick anyway. `verifying` is
 * the same shape: it says a linked pull request merged and a verification window
 * is running, which is a fact about the world rather than a decision, and the
 * verification tick owns the exit. Both edges stay legal in
 * {@link WORKFLOW_TRANSITIONS} because the ticks do travel them; it is the
 * human-facing surfaces that filter them out.
 */
export const MACHINE_OWNED_WORKFLOW_STATES: ReadonlySet<WorkflowState> = new Set<WorkflowState>([
	"regressed",
	"verifying",
])

/**
 * The states that *every* one of `from` can legally move to — the intersection
 * of their rows in {@link WORKFLOW_TRANSITIONS}, in canonical order.
 *
 * This is what a menu should offer: for one issue it is that issue's row, and
 * for a multi-issue selection it is the moves the server would accept for all
 * of them, so a bulk action can never half-apply. A state with no outgoing
 * moves (`cancelled`) contributes an empty row and therefore collapses the
 * result to nothing, and an empty input yields nothing (nothing selected, no
 * legal move). Machine-owned targets are excluded — see
 * {@link MACHINE_OWNED_WORKFLOW_STATES}.
 */
export const allowedTransitionsForAll = (from: Iterable<WorkflowState>): ReadonlyArray<WorkflowState> => {
	const rows = Array.from(from, (state) => WORKFLOW_TRANSITIONS[state])
	if (rows.length === 0) return []
	return Arr.filter(
		WORKFLOW_STATE_ORDER,
		(target) =>
			!MACHINE_OWNED_WORKFLOW_STATES.has(target) && Arr.every(rows, (row) => row.includes(target)),
	)
}

/**
 * States in which the work is over: the lease is dropped on arrival and the
 * issue cannot be claimed.
 *
 * Not "no further transition is possible": `done` reopens to `regressed`, `verifying`
 * and `triage`. `cancelled` is the only state with no outgoing moves.
 */
export const CLOSED_WORKFLOW_STATES: ReadonlySet<WorkflowState> = new Set<WorkflowState>([
	"done",
	"cancelled",
])

/**
 * The states to walk through to get an issue to `in_review`, from wherever it is.
 *
 * `triage → in_review` is deliberately NOT a legal edge — an issue nobody has
 * picked up cannot be under review — and for months that meant `propose_fix` on
 * an untriaged issue failed outright with "Illegal transition from 'triage' to
 * 'in_review'". Agents do not read the state machine before acting; they land on
 * an issue in `triage`, propose the fix they just wrote, and get an error. It
 * fired 18 times in production in two days.
 *
 * So the route is computed instead of assumed: one hop where the matrix allows
 * it, otherwise via `in_progress`, which is the same state a claim moves an
 * issue into. Empty means `in_review` is unreachable and the caller should say
 * so *before* writing anything.
 */
export const fixProposalRoute = (from: WorkflowState): ReadonlyArray<WorkflowState> => {
	if (from === "in_review") return []
	if (WORKFLOW_TRANSITIONS[from].includes("in_review")) return ["in_review"]
	if (WORKFLOW_TRANSITIONS[from].includes("in_progress")) return ["in_progress", "in_review"]
	return []
}

/** Whether {@link fixProposalRoute} can get `from` to `in_review` at all. */
export const canReachInReview = (from: WorkflowState): boolean =>
	from === "in_review" || fixProposalRoute(from).length > 0

/**
 * Renders the matrix as the prose an LLM tool description needs, so the
 * description can never drift from the rules the server actually enforces.
 *
 * Machine-owned targets are omitted, because the only caller is agent-facing and
 * every surface that lets a caller *pick* a state filters them out — see
 * {@link MACHINE_OWNED_WORKFLOW_STATES}. Listing `in_review→verifying` in the
 * `transition_error_issue` description while the tool rejected `verifying` was
 * an instruction to make a call that could only fail.
 */
export const describeWorkflowTransitions = (): string =>
	Arr.join(
		Arr.map(
			Arr.filter(
				Arr.map(
					Rec.toEntries(WORKFLOW_TRANSITIONS),
					([from, targets]) =>
						[
							from,
							Arr.filter(targets, (target) => !MACHINE_OWNED_WORKFLOW_STATES.has(target)),
						] as const,
				),
				([, targets]) => targets.length > 0,
			),
			([from, targets]) => `${from}→(${Arr.join(targets, "|")})`,
		),
		"; ",
	)

/**
 * Silence, in minutes, after which the error tick auto-resolves an open
 * incident. Shared so the dashboard can explain the `resolved` status with the
 * same number the evaluator applies.
 */
export const ERROR_INCIDENT_AUTO_RESOLVE_MINUTES = 30

export class ActorDocument extends Schema.Class<ActorDocument>("ActorDocument")({
	id: ActorId,
	type: ActorType,
	userId: Schema.NullOr(UserId),
	agentName: Schema.NullOr(Schema.String),
	model: Schema.NullOr(Schema.String),
	capabilities: Schema.Array(Schema.String),
	lastActiveAt: Schema.NullOr(IsoDateTimeString),
}) {}

export class ActorsListResponse extends Schema.Class<ActorsListResponse>("ActorsListResponse")({
	actors: Schema.Array(ActorDocument),
}) {}

export class ErrorIssueDocument extends Schema.Class<ErrorIssueDocument>("ErrorIssueDocument")({
	id: ErrorIssueId,
	kind: IssueKind,
	fingerprintHash: Schema.String,
	/** Every fingerprint the issue owns, its own first. Warehouse reads for the issue filter on all of them. */
	fingerprintHashes: Schema.Array(Schema.String),
	serviceName: Schema.String,
	exceptionType: Schema.String,
	exceptionMessage: Schema.String,
	errorLabel: Schema.String,
	topFrame: Schema.String,
	workflowState: WorkflowState,
	priority: Schema.Number,
	severity: Schema.NullOr(IssueSeverity),
	severitySource: Schema.NullOr(IssueSeveritySource),
	sourceRef: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
	assignedActor: Schema.NullOr(ActorDocument),
	leaseHolder: Schema.NullOr(ActorDocument),
	leaseExpiresAt: Schema.NullOr(IsoDateTimeString),
	claimedAt: Schema.NullOr(IsoDateTimeString),
	notes: Schema.NullOr(Schema.String),
	firstSeenAt: IsoDateTimeString,
	lastSeenAt: IsoDateTimeString,
	occurrenceCount: Schema.Number,
	resolvedAt: Schema.NullOr(IsoDateTimeString),
	// Fix history. Carried on the document rather than left in the event log
	// because the event log is not what a triaging human or agent reads first:
	// with only `workflowState`, an issue that was fixed last week and came back
	// looked exactly like one nobody had ever touched, so the same bug got
	// investigated and fixed from scratch more than once.
	lastResolvedAt: Schema.NullOr(IsoDateTimeString),
	lastRegressedAt: Schema.NullOr(IsoDateTimeString),
	regressionCount: Schema.Number,
	/** Builds this issue was known to affect when it was last marked done. */
	resolvedVersions: Schema.Array(Schema.String),
	snoozeUntil: Schema.NullOr(IsoDateTimeString),
	archivedAt: Schema.NullOr(IsoDateTimeString),
	/** Set when this issue was merged into another; it is archived and its hashes land there. */
	mergedIntoIssueId: Schema.NullOr(ErrorIssueId),
	hasOpenIncident: Schema.Boolean,
	// Activity rollups for list surfaces: is anyone talking about this issue,
	// and where do its linked PRs stand — without a per-issue events fetch.
	// Comment count includes agent notes; abandoned (closed-unmerged) PRs are
	// deliberately not counted anywhere.
	commentCount: Schema.Number,
	openPullRequestCount: Schema.Number,
	mergedPullRequestCount: Schema.Number,
	// Postgres txid of the write, present only on mutation responses so the web's
	// ElectricSQL error_issues collection can resolve optimistic state on the exact
	// synced transaction. Absent on list/read responses.
	txid: Schema.optionalKey(PostgresTransactionId),
}) {}

export class ErrorIssuesListResponse extends Schema.Class<ErrorIssuesListResponse>("ErrorIssuesListResponse")(
	{
		issues: Schema.Array(ErrorIssueDocument),
		// Opaque cursor for the next page (pass back as `?cursor=`); absent on
		// the last page.
		nextCursor: Schema.optionalKey(Schema.String),
	},
) {}

export class ErrorIssueTimeseriesPoint extends Schema.Class<ErrorIssueTimeseriesPoint>(
	"ErrorIssueTimeseriesPoint",
)({
	bucket: IsoDateTimeString,
	count: Schema.Number,
}) {}

export class ErrorIssueSampleTrace extends Schema.Class<ErrorIssueSampleTrace>("ErrorIssueSampleTrace")({
	// `None` when the occurrence has no trace, or was not recorded on a span (an exception on a log).
	traceId: Schema.OptionFromNullOr(TraceId),
	spanId: Schema.OptionFromNullOr(SpanId),
	serviceName: Schema.String,
	timestamp: IsoDateTimeString,
	exceptionMessage: Schema.String,
	durationMicros: Schema.Number,
	// Empty when the span carried none.
	deploymentEnv: Schema.String,
	serviceVersion: Schema.String,
	userId: Schema.String,
}) {}

/** One deployment environment a fingerprint was observed in over the detail window. */
export class ErrorIssueEnvironment extends Schema.Class<ErrorIssueEnvironment>("ErrorIssueEnvironment")({
	name: Schema.String,
	count: Schema.Number,
}) {}

export class ErrorIncidentDocument extends Schema.Class<ErrorIncidentDocument>("ErrorIncidentDocument")({
	id: ErrorIncidentId,
	issueId: ErrorIssueId,
	status: ErrorIncidentStatus,
	reason: ErrorIncidentReason,
	firstTriggeredAt: IsoDateTimeString,
	lastTriggeredAt: IsoDateTimeString,
	resolvedAt: Schema.NullOr(IsoDateTimeString),
	occurrenceCount: Schema.Number,
}) {}

export class ErrorIssueDetailResponse extends Schema.Class<ErrorIssueDetailResponse>(
	"ErrorIssueDetailResponse",
)({
	issue: ErrorIssueDocument,
	timeseries: Schema.Array(ErrorIssueTimeseriesPoint),
	sampleTraces: Schema.Array(ErrorIssueSampleTrace),
	incidents: Schema.Array(ErrorIncidentDocument),
	// Environments the fingerprint was seen in over the requested window. The
	// issue row itself has none: one fingerprint spans environments.
	environments: Schema.Array(ErrorIssueEnvironment),
	// The newest stack trace in the window; null when no occurrence there carried one.
	latestStacktrace: Schema.NullOr(Schema.String),
	// That stack mapped through the org's source maps; null when there is no stack.
	latestStack: Schema.NullOr(SymbolicatedStack),
}) {}

export class ErrorIncidentsListResponse extends Schema.Class<ErrorIncidentsListResponse>(
	"ErrorIncidentsListResponse",
)({
	incidents: Schema.Array(ErrorIncidentDocument),
}) {}

export class ErrorIssueEventDocument extends Schema.Class<ErrorIssueEventDocument>("ErrorIssueEventDocument")(
	{
		id: ErrorIssueEventId,
		issueId: ErrorIssueId,
		actor: Schema.NullOr(ActorDocument),
		type: ErrorIssueEventType,
		fromState: Schema.NullOr(WorkflowState),
		toState: Schema.NullOr(WorkflowState),
		payload: Schema.Record(Schema.String, Schema.Unknown),
		createdAt: IsoDateTimeString,
	},
) {}

export class ErrorIssueEventsResponse extends Schema.Class<ErrorIssueEventsResponse>(
	"ErrorIssueEventsResponse",
)({
	events: Schema.Array(ErrorIssueEventDocument),
}) {}

export class ErrorIssueTransitionRequest extends Schema.Class<ErrorIssueTransitionRequest>(
	"ErrorIssueTransitionRequest",
)({
	toState: WorkflowState,
	note: Schema.optionalKey(Schema.String),
	snoozeUntil: Schema.optionalKey(Schema.NullOr(IsoDateTimeString)),
	// The state the client last saw; when it no longer matches, the move is refused with a 409.
	expectedState: Schema.optionalKey(WorkflowState),
}) {}

export class ErrorIssueClaimRequest extends Schema.Class<ErrorIssueClaimRequest>("ErrorIssueClaimRequest")({
	leaseDurationSeconds: Schema.optionalKey(
		Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 60, maximum: 7200 })),
	),
}) {}

export class ErrorIssueReleaseRequest extends Schema.Class<ErrorIssueReleaseRequest>(
	"ErrorIssueReleaseRequest",
)({
	transitionTo: Schema.optionalKey(WorkflowState),
	note: Schema.optionalKey(Schema.String),
}) {}

export class ErrorIssueCommentRequest extends Schema.Class<ErrorIssueCommentRequest>(
	"ErrorIssueCommentRequest",
)({
	body: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(10_000)),
	visibility: Schema.optionalKey(Schema.Literals(["internal", "public"])),
	kind: Schema.optionalKey(Schema.Literals(["comment", "agent_note"])),
}) {}

export class ErrorIssueSetSeverityRequest extends Schema.Class<ErrorIssueSetSeverityRequest>(
	"ErrorIssueSetSeverityRequest",
)({
	severity: Schema.NullOr(IssueSeverity),
	note: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2_000))),
}) {}

/**
 * One fingerprint an issue owns, and why: the grouping key's rule and the inputs it read
 * from the hash's latest sample. `rule` is null when the hash has not been keyed (no
 * sample in range, or its span could not be read), so it groups with nothing.
 */
export class ErrorIssueFingerprintGrouping extends Schema.Class<ErrorIssueFingerprintGrouping>(
	"ErrorIssueFingerprintGrouping",
)({
	fingerprintHash: Schema.String,
	/** How the issue came to own it: its own hash, a merge, a version bump or the grouping key. */
	source: Schema.Literals(["primary", "merge", "rekey", "group"]),
	rule: Schema.NullOr(GroupingRule),
	/** The org rule that grouped it, by title or id, when `rule` is `org-rule`. */
	orgRule: Schema.NullOr(Schema.String),
	/** Unmerged or detached by hand: never grouped again. */
	pinned: Schema.Boolean,
	exceptionType: Schema.String,
	/** The message as the key read it, values redacted. */
	messageSignature: Schema.String,
	/** The frames the key read, top first. Empty when the rule does not read frames. */
	frames: Schema.Array(Schema.String),
	/** The frames skipped as a dependency's or a runtime's. */
	skippedFrames: Schema.Array(Schema.String),
	/** The `maple.fingerprint` value, when the error carried one. */
	customKey: Schema.NullOr(Schema.String),
	sampledAt: Schema.NullOr(IsoDateTimeString),
}) {}

export class ErrorIssueGroupingResponse extends Schema.Class<ErrorIssueGroupingResponse>(
	"ErrorIssueGroupingResponse",
)({
	fingerprints: Schema.Array(ErrorIssueFingerprintGrouping),
	/** More fingerprints than the response explains; the rest are left out. */
	truncated: Schema.Boolean,
}) {}

/** An open issue that may be the same bug: same service and type, a similar message. */
export class ErrorIssueSimilarIssue extends Schema.Class<ErrorIssueSimilarIssue>("ErrorIssueSimilarIssue")({
	id: ErrorIssueId,
	serviceName: Schema.String,
	exceptionType: Schema.String,
	exceptionMessage: Schema.String,
	errorLabel: Schema.String,
	workflowState: WorkflowState,
	occurrenceCount: Schema.Number,
	lastSeenAt: IsoDateTimeString,
	/** Share of message words the two have in common, 0 to 1. */
	similarity: Schema.Number,
}) {}

export class ErrorIssueSimilarResponse extends Schema.Class<ErrorIssueSimilarResponse>(
	"ErrorIssueSimilarResponse",
)({
	issues: Schema.Array(ErrorIssueSimilarIssue),
}) {}

/** The whole rule list, replacing the stored one if it is still the one the editor loaded. */
export class GroupingRulesUpdateRequest extends Schema.Class<GroupingRulesUpdateRequest>(
	"GroupingRulesUpdateRequest",
)({
	rules: GroupingConfig.fields.rules,
	/** `updatedAt` of the rules the edit started from; null when there were none. */
	expectedUpdatedAt: Schema.NullOr(IsoDateTimeString),
}) {}

export class GroupingConfigDocument extends Schema.Class<GroupingConfigDocument>("GroupingConfigDocument")({
	rules: Schema.Array(OrgGroupingRule),
	updatedAt: Schema.NullOr(IsoDateTimeString),
}) {}

/** How many issues one merge folds into the kept one. */
export const MAX_ISSUE_MERGE_SOURCES = 50

/** Fold these issues into the one in the path; each is archived pointing at it. */
export class ErrorIssueMergeRequest extends Schema.Class<ErrorIssueMergeRequest>("ErrorIssueMergeRequest")({
	sourceIssueIds: Schema.Array(ErrorIssueId).check(
		Schema.isMinLength(1),
		Schema.isMaxLength(MAX_ISSUE_MERGE_SOURCES),
	),
}) {}

export class ErrorIssuePullRequestDocument extends Schema.Class<ErrorIssuePullRequestDocument>(
	"ErrorIssuePullRequestDocument",
)({
	id: ErrorIssuePullRequestId,
	issueId: ErrorIssueId,
	provider: VcsProviderId,
	/** `owner/name`. */
	repoFullName: Schema.String,
	number: Schema.Number,
	url: Schema.String,
	title: Schema.NullOr(Schema.String),
	authorLogin: Schema.NullOr(Schema.String),
	state: PullRequestLinkState,
	mergedAt: Schema.NullOr(IsoDateTimeString),
	mergeCommitSha: Schema.NullOr(Schema.String),
	linkSource: PullRequestLinkSource,
	linkedByActor: Schema.NullOr(ActorDocument),
	createdAt: IsoDateTimeString,
}) {}

export class ErrorIssuePullRequestsResponse extends Schema.Class<ErrorIssuePullRequestsResponse>(
	"ErrorIssuePullRequestsResponse",
)({
	pullRequests: Schema.Array(ErrorIssuePullRequestDocument),
	/**
	 * The repository (`owner/name`) the attach-a-PR picker should open on, or null
	 * when nothing in the org's connected repos points at this issue clearly enough
	 * to guess. A default, never a fact: the user can always pick another, and an
	 * ambiguous signal deliberately yields null rather than a plausible wrong repo.
	 */
	suggestedRepository: Schema.NullOr(Schema.String),
}) {}

export class ErrorIssueLinkPullRequestRequest extends Schema.Class<ErrorIssueLinkPullRequestRequest>(
	"ErrorIssueLinkPullRequestRequest",
)({
	/** A full pull request URL. Parsed server-side — see `parsePullRequestUrl`. */
	url: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_000)),
}) {}

/**
 * A post-merge verification run, as the issue page renders it.
 *
 * `verifyAfter` and `baselineRatePerHour` travel together on purpose: the UI
 * explains the wait ("~6h, because this fired ~3x/hour before the merge") and
 * needs both halves to do it. A window with no explanation reads as arbitrary.
 */
export class ErrorIssueVerificationDocument extends Schema.Class<ErrorIssueVerificationDocument>(
	"ErrorIssueVerificationDocument",
)({
	id: ErrorIssueVerificationId,
	issueId: ErrorIssueId,
	pullRequestId: ErrorIssuePullRequestId,
	status: VerificationStatus,
	mergedAt: IsoDateTimeString,
	verifyAfter: IsoDateTimeString,
	baselineVersions: Schema.Array(Schema.String),
	baselineOccurrenceCount: Schema.Number,
	baselineRatePerHour: Schema.Number,
	postMergeOccurrenceCount: Schema.Number,
	investigationId: Schema.NullOr(InvestigationId),
	verdict: Schema.NullOr(VerificationVerdict),
	verdictNote: Schema.NullOr(Schema.String),
	attempt: Schema.Number,
	createdAt: IsoDateTimeString,
	updatedAt: IsoDateTimeString,
}) {}

export class ErrorIssueVerificationsResponse extends Schema.Class<ErrorIssueVerificationsResponse>(
	"ErrorIssueVerificationsResponse",
)({
	verifications: Schema.Array(ErrorIssueVerificationDocument),
}) {}

export class ErrorNotificationPolicyDocument extends Schema.Class<ErrorNotificationPolicyDocument>(
	"ErrorNotificationPolicyDocument",
)({
	enabled: Schema.Boolean,
	destinationIds: Schema.Array(AlertDestinationId),
	environmentRoutes: Schema.Array(ErrorNotificationEnvironmentRoute),
	environments: Schema.Array(Schema.String),
	excludeEnvironments: Schema.Array(Schema.String),
	serviceNames: Schema.Array(Schema.String),
	excludeServiceNames: Schema.Array(Schema.String),
	notifyOnFirstSeen: Schema.Boolean,
	notifyOnRegression: Schema.Boolean,
	notifyOnResolve: Schema.Boolean,
	notifyOnTransitionInReview: Schema.Boolean,
	notifyOnTransitionDone: Schema.Boolean,
	notifyOnClaim: Schema.Boolean,
	minOccurrenceCount: Schema.Number,
	severity: AlertSeverity,
	updatedAt: IsoDateTimeString,
	updatedBy: UserId,
}) {}

export class ErrorNotificationPolicyUpsertRequest extends Schema.Class<ErrorNotificationPolicyUpsertRequest>(
	"ErrorNotificationPolicyUpsertRequest",
)({
	enabled: Schema.optionalKey(Schema.Boolean),
	destinationIds: Schema.optionalKey(Schema.Array(AlertDestinationId)),
	environmentRoutes: Schema.optionalKey(
		Schema.Array(ErrorNotificationEnvironmentRoute).check(
			Schema.isMaxLength(MAX_ERROR_NOTIFICATION_ENV_ROUTES),
		),
	),
	environments: Schema.optionalKey(ErrorNotificationScopeList),
	excludeEnvironments: Schema.optionalKey(ErrorNotificationScopeList),
	serviceNames: Schema.optionalKey(ErrorNotificationScopeList),
	excludeServiceNames: Schema.optionalKey(ErrorNotificationScopeList),
	notifyOnFirstSeen: Schema.optionalKey(Schema.Boolean),
	notifyOnRegression: Schema.optionalKey(Schema.Boolean),
	notifyOnResolve: Schema.optionalKey(Schema.Boolean),
	notifyOnTransitionInReview: Schema.optionalKey(Schema.Boolean),
	notifyOnTransitionDone: Schema.optionalKey(Schema.Boolean),
	notifyOnClaim: Schema.optionalKey(Schema.Boolean),
	minOccurrenceCount: Schema.optionalKey(
		Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 100_000 })),
	),
	severity: Schema.optionalKey(AlertSeverity),
}) {}

export const EscalationConfidence = Schema.Literals(["low", "medium", "high"]).annotate({
	identifier: "@maple/EscalationConfidence",
	title: "Escalation Confidence",
})
export type EscalationConfidence = typeof EscalationConfidence.Type

export class IssueEscalationPolicyRule extends Schema.Class<IssueEscalationPolicyRule>(
	"IssueEscalationPolicyRule",
)({
	severity: IssueSeverity,
	destinationIds: Schema.Array(AlertDestinationId),
	/** Gates AI escalations only; manual severity changes always route. */
	minConfidence: Schema.optionalKey(EscalationConfidence),
}) {}

export class IssueEscalationPolicyDocument extends Schema.Class<IssueEscalationPolicyDocument>(
	"IssueEscalationPolicyDocument",
)({
	enabled: Schema.Boolean,
	rules: Schema.Array(IssueEscalationPolicyRule),
	updatedAt: Schema.NullOr(IsoDateTimeString),
	updatedBy: Schema.NullOr(UserId),
}) {}

export class IssueEscalationPolicyUpsertRequest extends Schema.Class<IssueEscalationPolicyUpsertRequest>(
	"IssueEscalationPolicyUpsertRequest",
)({
	enabled: Schema.optionalKey(Schema.Boolean),
	rules: Schema.optionalKey(Schema.Array(IssueEscalationPolicyRule)),
}) {}

/**
 * Keyset cursor for `listIssues`: the sort key of the last row of the previous
 * page (lastSeenAt epoch-ms, id as tiebreaker). The wire form is opaque
 * base64url JSON, and the whole codec is declarative Schema — a tampered or
 * malformed cursor fails decode at the HTTP boundary instead of reaching the
 * query.
 */
export const IssueListCursorFields = Schema.Struct({
	lastSeenAt: Schema.Number,
	id: ErrorIssueId,
}).annotate({ identifier: "@maple/IssueListCursorFields" })
export type IssueListCursorFields = typeof IssueListCursorFields.Type

export const IssueListCursor = Schema.String.pipe(
	Schema.decodeTo(Schema.String, {
		decode: SchemaGetter.decodeBase64UrlString(),
		encode: SchemaGetter.encodeBase64Url(),
	}),
	Schema.decodeTo(Schema.fromJsonString(IssueListCursorFields)),
).annotate({ identifier: "@maple/IssueListCursor", title: "Issue List Cursor" })

/** Alternate keyset used by the v2 urgency-sorted issue list. */
export const IssueSeverityListCursorFields = Schema.Struct({
	severityRank: Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 0, maximum: 4 })),
	lastSeenAt: Schema.Number,
	id: ErrorIssueId,
}).annotate({ identifier: "@maple/IssueSeverityListCursorFields" })
export type IssueSeverityListCursorFields = typeof IssueSeverityListCursorFields.Type

export const IssueSeverityListCursor = Schema.String.pipe(
	Schema.decodeTo(Schema.String, {
		decode: SchemaGetter.decodeBase64UrlString(),
		encode: SchemaGetter.encodeBase64Url(),
	}),
	Schema.decodeTo(Schema.fromJsonString(IssueSeverityListCursorFields)),
).annotate({ identifier: "@maple/IssueSeverityListCursor", title: "Issue Severity List Cursor" })

const IssueAffectedUsersQuery = Schema.Struct({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
})

export const IssueAffectedUser = Schema.Struct({
	userId: Schema.String,
	hits: Schema.Number,
	lastSeenMs: Schema.Number,
})
export type IssueAffectedUser = typeof IssueAffectedUser.Type

/**
 * The end users an issue hit in a window, over its own fingerprint and its aliases. `hitsWithUser`
 * over `hits` is the coverage: occurrences from spans without a user id count only in `hits`.
 */
export class ErrorIssueAffectedUsersResponse extends Schema.Class<ErrorIssueAffectedUsersResponse>(
	"ErrorIssueAffectedUsersResponse",
)({
	affectedUsers: Schema.Number,
	hitsWithUser: Schema.Number,
	hits: Schema.Number,
	/** Most hits first, capped. */
	users: Schema.Array(IssueAffectedUser),
	/** `false` on a cluster whose `error_events` predates `UserId`, and for non-error issues. */
	attributed: Schema.Boolean,
}) {}

const IssueEventsQuery = Schema.Struct({
	limit: Schema.optional(
		Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 500 })),
	),
})

export class ErrorPersistenceError extends HttpTaggedError<ErrorPersistenceError>()(
	"@maple/http/errors/ErrorPersistenceError",
	{
		message: Schema.String,
		cause: Schema.optionalKey(Schema.String),
	},
	{
		status: 503,
		code: "error_issues_unavailable",
		title: "Error issues are temporarily unavailable",
		message: "Error issues are temporarily unavailable. Retry in a few seconds.",
		retry: "backoff",
		recovery: "retry",
		exposure: "redacted",
	},
) {}

export const EscalationSkipReason = Schema.Literals([
	"policy_disabled",
	"no_destinations_for_severity",
	"below_min_confidence",
	"no_enabled_destinations",
	"issue_missing",
]).annotate({
	identifier: "@maple/EscalationSkipReason",
	title: "Escalation Skip Reason",
})
export type EscalationSkipReason = typeof EscalationSkipReason.Type

export class EscalationPolicyEvaluationRequest extends Schema.Class<EscalationPolicyEvaluationRequest>(
	"EscalationPolicyEvaluationRequest",
)({
	severity: IssueSeverity,
	source: Schema.Literals(["ai", "manual"]),
	confidence: Schema.optionalKey(EscalationConfidence),
}) {}

export class EscalationPolicyEvaluationDocument extends Schema.Class<EscalationPolicyEvaluationDocument>(
	"EscalationPolicyEvaluationDocument",
)({
	outcome: Schema.Literals(["route", "skip"]),
	destinationIds: Schema.Array(AlertDestinationId),
	skipReason: Schema.NullOr(EscalationSkipReason),
}) {}

export class EscalationDestinationOutcome extends Schema.Class<EscalationDestinationOutcome>(
	"EscalationDestinationOutcome",
)({
	destinationId: AlertDestinationId,
	destinationName: Schema.NullOr(Schema.String),
	status: Schema.Literals(["delivered", "failed", "disabled", "missing"]),
	error: Schema.NullOr(Schema.String),
}) {}

export class IssueEscalationAttemptDocument extends Schema.Class<IssueEscalationAttemptDocument>(
	"IssueEscalationAttemptDocument",
)({
	id: IssueEscalationId,
	issueId: ErrorIssueId,
	investigationId: Schema.NullOr(InvestigationId),
	severity: IssueSeverity,
	source: IssueEscalationSource,
	reason: IssueEscalationReason,
	status: IssueEscalationStatus,
	attempts: Schema.Number,
	skipReason: Schema.NullOr(EscalationSkipReason),
	deliveries: Schema.Array(EscalationDestinationOutcome),
	createdAt: IsoDateTimeString,
	processedAt: Schema.NullOr(IsoDateTimeString),
}) {}

export class IssueEscalationAttemptsResponse extends Schema.Class<IssueEscalationAttemptsResponse>(
	"IssueEscalationAttemptsResponse",
)({
	attempts: Schema.Array(IssueEscalationAttemptDocument),
}) {}

export class ErrorValidationError extends Schema.TaggedError<ErrorValidationError>()(
	"@maple/http/errors/ErrorValidationError",
	{
		message: Schema.String,
		details: Schema.Array(Schema.String),
	},
	{ httpApiStatus: 400 },
) {}

/** The notification policy names destinations this org does not have. */
export class ErrorNotificationUnknownDestinationError extends Schema.TaggedError<ErrorNotificationUnknownDestinationError>()(
	"@maple/http/errors/ErrorNotificationUnknownDestinationError",
	{
		message: Schema.String,
		destinationIds: Schema.Array(AlertDestinationId),
	},
	{ httpApiStatus: 400 },
) {}

export class ErrorIssuePullRequestInvalidError extends Schema.TaggedError<ErrorIssuePullRequestInvalidError>()(
	"@maple/http/errors/ErrorIssuePullRequestInvalidError",
	{
		message: Schema.String,
		/** Echoed back unparsed and explicitly named `raw` — it never became a link. */
		rawUrl: Schema.String,
	},
	{ httpApiStatus: 400 },
) {}

export class ErrorIssuePullRequestNotFoundError extends Schema.TaggedError<ErrorIssuePullRequestNotFoundError>()(
	"@maple/http/errors/ErrorIssuePullRequestNotFoundError",
	{
		message: Schema.String,
		pullRequestId: ErrorIssuePullRequestId,
	},
	{ httpApiStatus: 404 },
) {}

export class ErrorForbiddenError extends Schema.TaggedError<ErrorForbiddenError>()(
	"@maple/http/errors/ErrorForbiddenError",
	{
		message: Schema.String,
	},
	{ httpApiStatus: 403 },
) {}

export class ErrorIssueNotFoundError extends HttpTaggedError<ErrorIssueNotFoundError>()(
	"@maple/http/errors/ErrorIssueNotFoundError",
	{
		message: Schema.String,
		issueId: ErrorIssueId,
	},
	{
		status: 404,
		code: "error_issue_not_found",
		title: "Error issue not found",
		message: "No such error issue.",
		param: "id",
		retry: "never",
		recovery: "none",
		exposure: "redacted",
	},
) {
	static forIssue(id: ErrorIssueId) {
		return new ErrorIssueNotFoundError({
			message: `No such error issue: '${id}'`,
			issueId: id,
		})
	}
}

// Self-describing so clients read its message: the dashboard toasts it on a refused or stale move.
export class ErrorIssueTransitionError extends HttpTaggedError<ErrorIssueTransitionError>()(
	"@maple/http/errors/ErrorIssueTransitionError",
	{
		message: Schema.String,
		issueId: ErrorIssueId,
		fromState: WorkflowState,
		toState: WorkflowState,
	},
	{
		status: 409,
		code: "error_issue_transition_conflict",
		title: "Issue state changed",
		retry: "never",
		recovery: "refresh",
		exposure: "public_message",
	},
) {}

export class ErrorIssueLeaseConflictError extends Schema.TaggedError<ErrorIssueLeaseConflictError>()(
	"@maple/http/errors/ErrorIssueLeaseConflictError",
	{
		message: Schema.String,
		issueId: ErrorIssueId,
		currentHolderActorId: Schema.NullOr(ActorId),
		leaseExpiresAt: Schema.NullOr(IsoDateTimeString),
	},
	{ httpApiStatus: 409 },
) {}

export class ActorNotFoundError extends Schema.TaggedError<ActorNotFoundError>()(
	"@maple/http/errors/ActorNotFoundError",
	{
		message: Schema.String,
		actorId: ActorId,
	},
	{ httpApiStatus: 404 },
) {}

/**
 * Dashboard issue workflow: transitions, comments, severity, lease coordination,
 * PR links, and escalation policy. Internal transport; agents reach the same
 * operations through the MCP tools, and `/v2/error_issues` is the public read surface.
 */
export class ErrorsApiGroup extends HttpApiGroup.make("errors")
	.add(
		HttpApiEndpoint.post("transitionIssue", "/issues/:issueId/transitions", {
			params: { issueId: ErrorIssueId },
			payload: ErrorIssueTransitionRequest,
			success: ErrorIssueDocument,
			error: [
				ErrorPersistenceError,
				ErrorIssueNotFoundError,
				ErrorIssueTransitionError,
				ErrorValidationError,
			],
		}).annotate(EndpointAccess, requires("error_issues:triage")),
	)
	.add(
		HttpApiEndpoint.post("claimIssue", "/issues/:issueId/claim", {
			params: { issueId: ErrorIssueId },
			payload: ErrorIssueClaimRequest,
			success: ErrorIssueDocument,
			error: [
				ErrorPersistenceError,
				ErrorIssueNotFoundError,
				ErrorIssueLeaseConflictError,
				ErrorIssueTransitionError,
			],
		}).annotate(EndpointAccess, requires("error_issues:triage")),
	)
	.add(
		HttpApiEndpoint.post("heartbeatIssue", "/issues/:issueId/heartbeat", {
			params: { issueId: ErrorIssueId },
			success: ErrorIssueDocument,
			error: [ErrorPersistenceError, ErrorIssueNotFoundError, ErrorIssueLeaseConflictError],
		}).annotate(EndpointAccess, requires("error_issues:triage")),
	)
	.add(
		HttpApiEndpoint.post("releaseIssue", "/issues/:issueId/release", {
			params: { issueId: ErrorIssueId },
			payload: ErrorIssueReleaseRequest,
			success: ErrorIssueDocument,
			error: [
				ErrorPersistenceError,
				ErrorIssueNotFoundError,
				ErrorIssueLeaseConflictError,
				ErrorIssueTransitionError,
			],
		}).annotate(EndpointAccess, requires("error_issues:triage")),
	)
	.add(
		HttpApiEndpoint.post("commentOnIssue", "/issues/:issueId/comments", {
			params: { issueId: ErrorIssueId },
			payload: ErrorIssueCommentRequest,
			success: ErrorIssueEventDocument,
			error: [ErrorPersistenceError, ErrorIssueNotFoundError],
		}).annotate(EndpointAccess, requires("error_issues:triage")),
	)
	.add(
		HttpApiEndpoint.put("setIssueSeverity", "/issues/:issueId/severity", {
			params: { issueId: ErrorIssueId },
			payload: ErrorIssueSetSeverityRequest,
			success: ErrorIssueDocument,
			error: [ErrorPersistenceError, ErrorIssueNotFoundError],
		}).annotate(EndpointAccess, requires("error_issues:triage")),
	)
	.add(
		HttpApiEndpoint.post("mergeIssues", "/issues/:issueId/merge", {
			params: { issueId: ErrorIssueId },
			payload: ErrorIssueMergeRequest,
			success: ErrorIssueDocument,
			error: [ErrorPersistenceError, ErrorIssueNotFoundError, ErrorValidationError],
		}).annotate(EndpointAccess, requires("error_issues:triage")),
	)
	.add(
		HttpApiEndpoint.post("unmergeIssue", "/issues/:issueId/unmerge", {
			params: { issueId: ErrorIssueId },
			success: ErrorIssueDocument,
			error: [ErrorPersistenceError, ErrorIssueNotFoundError, ErrorValidationError],
		}).annotate(EndpointAccess, requires("error_issues:triage")),
	)
	.add(
		HttpApiEndpoint.get("getIssueGrouping", "/issues/:issueId/grouping", {
			params: { issueId: ErrorIssueId },
			success: ErrorIssueGroupingResponse,
			error: [ErrorPersistenceError, ErrorIssueNotFoundError, ...warehouseReadHttpErrors],
		}).annotate(AuditedRead, "telemetry.read"),
	)
	.add(
		HttpApiEndpoint.get("listSimilarIssues", "/issues/:issueId/similar", {
			params: { issueId: ErrorIssueId },
			success: ErrorIssueSimilarResponse,
			error: [ErrorPersistenceError, ErrorIssueNotFoundError],
		}),
	)
	.add(
		HttpApiEndpoint.post(
			"detachIssueFingerprint",
			"/issues/:issueId/fingerprints/:fingerprintHash/detach",
			{
				params: { issueId: ErrorIssueId, fingerprintHash: Schema.String },
				success: ErrorIssueDocument,
				error: [ErrorPersistenceError, ErrorIssueNotFoundError, ErrorValidationError],
			},
		),
	)
	.add(
		HttpApiEndpoint.get("getGroupingRules", "/grouping-rules", {
			success: GroupingConfigDocument,
			error: ErrorPersistenceError,
		}),
	)
	.add(
		HttpApiEndpoint.put("updateGroupingRules", "/grouping-rules", {
			payload: GroupingRulesUpdateRequest,
			success: GroupingConfigDocument,
			error: [ErrorForbiddenError, ErrorPersistenceError, ErrorValidationError],
		}).annotate(EndpointAccess, requires("error_policy:manage")),
	)
	.add(
		HttpApiEndpoint.get("listIssueEvents", "/issues/:issueId/events", {
			params: { issueId: ErrorIssueId },
			query: IssueEventsQuery,
			success: ErrorIssueEventsResponse,
			error: [ErrorPersistenceError, ErrorIssueNotFoundError],
		}).annotate(AuditedRead, "telemetry.read"),
	)
	.add(
		HttpApiEndpoint.get("listIssueAffectedUsers", "/issues/:issueId/affected-users", {
			params: { issueId: ErrorIssueId },
			query: IssueAffectedUsersQuery,
			success: ErrorIssueAffectedUsersResponse,
			error: [ErrorPersistenceError, ErrorIssueNotFoundError, ...warehouseReadHttpErrors],
		}).annotate(AuditedRead, "telemetry.read"),
	)
	.add(
		HttpApiEndpoint.get("getNotificationPolicy", "/notification-policy", {
			success: ErrorNotificationPolicyDocument,
			error: ErrorPersistenceError,
		}),
	)
	.add(
		HttpApiEndpoint.put("upsertNotificationPolicy", "/notification-policy", {
			payload: ErrorNotificationPolicyUpsertRequest,
			success: ErrorNotificationPolicyDocument,
			error: [ErrorForbiddenError, ErrorPersistenceError, ErrorNotificationUnknownDestinationError],
		}).annotate(EndpointAccess, handlerChecks("error_policy:manage")),
	)
	.add(
		HttpApiEndpoint.get("getEscalationPolicy", "/escalation-policy", {
			success: IssueEscalationPolicyDocument,
			error: ErrorPersistenceError,
		}),
	)
	.add(
		HttpApiEndpoint.put("upsertEscalationPolicy", "/escalation-policy", {
			payload: IssueEscalationPolicyUpsertRequest,
			success: IssueEscalationPolicyDocument,
			error: [ErrorForbiddenError, ErrorPersistenceError, ErrorValidationError],
		}).annotate(EndpointAccess, handlerChecks("error_policy:manage")),
	)
	.add(
		HttpApiEndpoint.post("evaluateEscalationPolicy", "/escalation-policy/evaluate", {
			payload: EscalationPolicyEvaluationRequest,
			success: EscalationPolicyEvaluationDocument,
			error: ErrorPersistenceError,
		}).annotate(EndpointAccess, requires("telemetry:read")),
	)
	.add(
		HttpApiEndpoint.get("listIssueEscalations", "/issues/:issueId/escalations", {
			params: { issueId: ErrorIssueId },
			success: IssueEscalationAttemptsResponse,
			error: ErrorPersistenceError,
		}),
	)
	.add(
		HttpApiEndpoint.get("listRecentEscalations", "/escalations/recent", {
			query: {
				limit: Schema.optional(
					Schema.NumberFromString.check(
						Schema.isInt(),
						Schema.isBetween({ minimum: 1, maximum: 100 }),
					),
				),
			},
			success: IssueEscalationAttemptsResponse,
			error: ErrorPersistenceError,
		}),
	)
	.add(
		HttpApiEndpoint.get("listIssuePullRequests", "/issues/:issueId/pull-requests", {
			params: { issueId: ErrorIssueId },
			success: ErrorIssuePullRequestsResponse,
			error: [ErrorPersistenceError, ErrorIssueNotFoundError],
		}),
	)
	.add(
		HttpApiEndpoint.post("linkIssuePullRequest", "/issues/:issueId/pull-requests", {
			params: { issueId: ErrorIssueId },
			payload: ErrorIssueLinkPullRequestRequest,
			success: ErrorIssuePullRequestDocument,
			error: [ErrorPersistenceError, ErrorIssueNotFoundError, ErrorIssuePullRequestInvalidError],
		}).annotate(EndpointAccess, requires("error_issues:triage")),
	)
	.add(
		HttpApiEndpoint.delete("unlinkIssuePullRequest", "/issues/:issueId/pull-requests/:pullRequestId", {
			params: { issueId: ErrorIssueId, pullRequestId: ErrorIssuePullRequestId },
			success: ErrorIssuePullRequestsResponse,
			error: [ErrorPersistenceError, ErrorIssueNotFoundError, ErrorIssuePullRequestNotFoundError],
		}).annotate(EndpointAccess, requires("error_issues:triage")),
	)
	.add(
		HttpApiEndpoint.get("listIssueVerifications", "/issues/:issueId/verifications", {
			params: { issueId: ErrorIssueId },
			success: ErrorIssueVerificationsResponse,
			error: [ErrorPersistenceError, ErrorIssueNotFoundError],
		}),
	)
	.prefix("/internal/errors")
	.middleware(SessionAuthorization)
	.annotate(EndpointAccess, requires("telemetry:read")) {}
