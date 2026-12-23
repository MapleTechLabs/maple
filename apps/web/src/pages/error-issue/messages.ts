/** The error issue page's Model and messages; its Commands are in `commands.ts`. */
import { ErrorIssueId, IssueSeverity, WorkflowState } from "@maple/domain/http"
import { UiSchema } from "effect/ui"
import * as Chart from "@maple/views/charts/chart"
import { LoadFailure } from "@maple/views/data/load-failure"
import { CopyStatus } from "@maple/views/kit/copy-button.helpers"
import { Schema } from "effect"
import { TimeSearchPatch } from "../../kit/TimeRangePicker"

/** The issue workflow writes the rail sends. */
export const IssueWrite = Schema.Union([
	/** `fromState` is the state the rail showed; the server refuses the move (409) once it moved on. */
	Schema.TaggedStruct("Transition", {
		fromState: WorkflowState,
		toState: WorkflowState,
		/** A snooze: "Won't fix" that wakes back into triage after this many days. */
		snoozeDays: Schema.optionalKey(Schema.Number),
	}),
	Schema.TaggedStruct("Claim", {}),
	Schema.TaggedStruct("Heartbeat", {}),
	Schema.TaggedStruct("Release", {}),
	Schema.TaggedStruct("SetSeverity", { severity: Schema.NullOr(IssueSeverity) }),
	/** Splits a merged issue back out of the one it was folded into. */
	Schema.TaggedStruct("Unmerge", {}),
])
export type IssueWrite = typeof IssueWrite.Type

export const Busy = Schema.Literals(["state", "severity", "claim", "heartbeat", "release", "unmerge"])
export type Busy = typeof Busy.Type

export const IssueModel = Schema.Struct({
	/** Reload's count: the window re-reads up to now on each. */
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
	/** The lease countdown's clock, ticking once a second while a lease is held; 0 before its first tick. */
	leaseNowMs: Schema.Number,
	/** The issue rail mounted (inline, or in the sheet below `lg`): its attach dialog reads GitHub. */
	isRightRailMounted: Schema.Boolean,
	/** Fingerprints whose skipped frames are shown. */
	openSkippedFrames: Schema.Array(Schema.String),
	/** The stack the toggles below were made on: another stack starts from its defaults. */
	stackIdentity: Schema.NullOr(Schema.String),
	/** The stack trace's rows flipped from their default (the top app frame open, the rest closed). */
	stackToggles: Schema.Array(Schema.String),
	/** The symbolicated stack is swapped for the raw text as the SDK sent it. */
	isShowingRawStack: Schema.Boolean,
	/** The fingerprint being split out, while its detach is in flight. */
	splittingHash: Schema.NullOr(Schema.String),
	/** The similar issue being merged into this one, while the merge is in flight. */
	mergingIssueId: Schema.NullOr(Schema.String),
	/** The last split or merge that failed: the fingerprint or issue it was for, and the server's message. */
	groupingError: Schema.NullOr(Schema.Struct({ target: Schema.String, message: Schema.String })),
	/** The rail writes in flight, one entry per write kind. */
	busy: Schema.Array(Busy),
	isStartingInvestigation: Schema.Boolean,
	isAttachOpen: Schema.Boolean,
	/** Counts openings of the attach dialog, so each one starts with a fresh picker. */
	attachOpening: Schema.Number,
	attachDraft: Schema.String,
	/** The repository picked in the attach dialog, over the suggestion. */
	attachRepository: Schema.NullOr(Schema.String),
	isAttaching: Schema.Boolean,
	isDetaching: Schema.Boolean,
	/** The timeline mounts its rows before the latest 50 once asked. */
	isShowingEarlier: Schema.Boolean,
	commentDraft: Schema.String,
	isCommenting: Schema.Boolean,
	/** Counts severity picks; an escalation preview for an older pick is dropped. */
	severityPick: Schema.Number,
	/** A raise that would notify, waiting on the confirmation dialog. */
	pendingSeverity: Schema.NullOr(
		Schema.Struct({ severity: IssueSeverity, destinationNames: Schema.Array(Schema.String) }),
	),
	/** The rail's issue ID copy and its latest copy's count. */
	issueIdCopy: CopyStatus,
	issueIdCopyGeneration: Schema.Number,
	chart: Chart.Model,
})
export type IssueModel = typeof IssueModel.Type

export const IssueMessage = UiSchema.TaggedEnum({
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedRetry: {},
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
	/** A click on the occurrences chart: zoom the page into the hovered bar's bucket. */
	ClickedOccurrenceBar: {},
	GotChartMessage: { message: Chart.Message },
	ClickedInvestigation: { id: Schema.String },
	MountedRightRail: {},
	TickedLeaseClock: { nowMs: Schema.Number },
	PickedState: { value: Schema.String },
	PickedSeverity: { value: Schema.String },
	ClickedClaim: {},
	ClickedUnmerge: {},
	ClickedExtendLease: {},
	ClickedReleaseLease: {},
	SucceededIssueWrite: { write: IssueWrite, severity: Schema.NullOr(Schema.String) },
	FailedIssueWrite: { write: IssueWrite, failure: LoadFailure },
	EvaluatedEscalation: {
		severity: IssueSeverity,
		pick: Schema.Number,
		outcome: Schema.String,
		destinationIds: Schema.Array(Schema.String),
	},
	FailedEvaluateEscalation: { pick: Schema.Number },
	ClosedSeverityConfirm: {},
	ClickedConfirmSeverity: {},
	ClickedInvestigate: {},
	SucceededInvestigate: { id: Schema.String },
	FailedInvestigate: { failure: LoadFailure },
	ClickedAttach: {},
	ClosedAttachDialog: {},
	ChangedAttachDraft: { value: Schema.String },
	PickedAttachPullRequest: { url: Schema.String },
	SubmittedAttach: {},
	PickedRepository: { value: Schema.String },
	SucceededLinkPullRequest: {},
	FailedLinkPullRequest: { failure: LoadFailure },
	ClickedDetachPullRequest: { id: Schema.String },
	SucceededUnlinkPullRequest: {},
	FailedUnlinkPullRequest: { failure: LoadFailure },
	ClickedShowEarlier: {},
	ChangedCommentDraft: { value: Schema.String },
	ClickedComment: {},
	SucceededComment: {},
	FailedComment: { failure: LoadFailure },
	ClickedRetryEvents: {},
	ClickedRetryPullRequests: {},
	ClickedRetryGrouping: {},
	ClickedRetrySimilar: {},
	ToggledSkippedFrames: { fingerprintHash: Schema.String },
	ToggledStackRow: { key: Schema.String },
	ToggledRawStack: {},
	ClickedSplitOut: { fingerprintHash: Schema.String },
	ClickedMergeSimilar: { sourceIssueId: ErrorIssueId },
	SucceededGroupingWrite: { success: Schema.String },
	FailedGroupingWrite: { target: Schema.String, message: Schema.String },
	PickedOverflowItem: { value: Schema.String },
	CompletedCopy: { label: Schema.String, isOk: Schema.Boolean },
	ClickedCopyIssueId: {},
	CompletedCopyIssueId: { generation: Schema.Number, isOk: Schema.Boolean },
	ElapsedCopyHold: { generation: Schema.Number },
	/** The issue rail's sheet below `lg` asked to close. */
	ClosedRailSheet: {},
	Ignored: {},
})
export type IssueMessage = typeof IssueMessage.Type
