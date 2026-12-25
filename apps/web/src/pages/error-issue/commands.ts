/** The error issue page's Commands: its writes, copies, timers and the re-reads a write asks for. */
import {
	ErrorIssueClaimRequest,
	ErrorIssueCommentRequest,
	ErrorIssueId,
	IsoDateTimeString,
	ErrorIssueLinkPullRequestRequest,
	ErrorIssueMergeRequest,
	ErrorIssuePullRequestId,
	ErrorIssueReleaseRequest,
	ErrorIssueSetSeverityRequest,
	ErrorIssueTransitionRequest,
	EscalationPolicyEvaluationRequest,
	IssueSeverity,
} from "@maple/domain/http"
import { V2InvestigationCreateParams } from "@maple/domain/http/v2"
import { Command } from "effect/ui"
import { writeClipboard } from "@maple/ui/lib/clipboard"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { RELOAD_SPIN } from "@maple/views/data/timing.helpers"
import { afterCopyStatusHold } from "@maple/views/kit/copy-button.helpers"
import { DateTime, Effect, Schema } from "effect"
import { refusalFailure } from "../../kit/refusal"
import { MapleApiV2Client, MapleInternalApiClient } from "../../platform/api-clients"
import {
	ErrorIssueGroupingTag,
	ErrorIssueInvestigationsTag,
	ErrorIssueTag,
	GetIssueGrouping,
	ListIssueEvents,
	ListIssuePullRequests,
	ListSimilarIssues,
} from "../../queries/error-issue"
import { IssueMessage, IssueWrite } from "./messages"

/** How long Reload shows its spinner. */
export const CompleteIssueReloadSpin = Command.make(
	"errorIssue/CompleteReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) => Effect.as(Effect.sleep(RELOAD_SPIN), IssueMessage.CompletedReloadSpin({ version })),
)

/** A write that took (or a conflict that says this tab is stale): the issue's reads go again. */
export class RefreshErrorIssue extends Command.Service<RefreshErrorIssue>()("errorIssue/Refresh", {
	invalidates: () => [ErrorIssueTag, ErrorIssueInvestigationsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Reload, or a split or merge that took: the Grouping tab's reads go again. */
export class RefreshIssueGrouping extends Command.Service<RefreshIssueGrouping>()(
	"errorIssue/RefreshGrouping",
	{ invalidates: () => [ErrorIssueGroupingTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Try again on the timeline. */
export class RetryIssueEvents extends Command.Service<RetryIssueEvents>()("errorIssue/RetryEvents", {
	args: ListIssueEvents.args,
	invalidates: (args) => [ListIssueEvents.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Try again on the pull requests. */
export class RetryIssuePullRequests extends Command.Service<RetryIssuePullRequests>()(
	"errorIssue/RetryPullRequests",
	{
		args: ListIssuePullRequests.args,
		invalidates: (args) => [ListIssuePullRequests.entry(args)],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class RetryIssueGrouping extends Command.Service<RetryIssueGrouping>()("errorIssue/RetryGrouping", {
	args: GetIssueGrouping.args,
	invalidates: (args) => [GetIssueGrouping.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class RetrySimilarIssues extends Command.Service<RetrySimilarIssues>()("errorIssue/RetrySimilar", {
	args: ListSimilarIssues.args,
	invalidates: (args) => [ListSimilarIssues.entry(args)],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The written issue's severity, which the success toast names. */
const written = <E>(write: Effect.Effect<Readonly<{ severity: string | null }>, E>) =>
	Effect.mapBoth(write, {
		onSuccess: (issue): Readonly<{ severity: string | null }> => ({ severity: issue.severity }),
		onFailure: toLoadFailure,
	})

/** A snooze of `days` ends that long from now; without one the field stays out of the request. */
const snoozeFields = (days: number | undefined) =>
	days === undefined
		? Effect.undefined
		: Effect.map(DateTime.now, (now) => ({
				snoozeUntil: IsoDateTimeString.make(DateTime.formatIso(DateTime.add(now, { days }))),
			}))

const runWrite = (client: MapleInternalApiClient["Service"], issueId: ErrorIssueId, write: IssueWrite) => {
	const params = { issueId }
	switch (write._tag) {
		case "Transition":
			return written(
				Effect.flatMap(snoozeFields(write.snoozeDays), (snooze) =>
					client.errors.transitionIssue({
						params,
						payload: new ErrorIssueTransitionRequest({
							toState: write.toState,
							expectedState: write.fromState,
							...snooze,
						}),
					}),
				),
			)
		case "Claim":
			return written(client.errors.claimIssue({ params, payload: new ErrorIssueClaimRequest({}) }))
		case "Heartbeat":
			return written(client.errors.heartbeatIssue({ params }))
		case "Release":
			return written(client.errors.releaseIssue({ params, payload: new ErrorIssueReleaseRequest({}) }))
		case "SetSeverity":
			return written(
				client.errors.setIssueSeverity({
					params,
					payload: new ErrorIssueSetSeverityRequest({ severity: write.severity }),
				}),
			)
		case "Unmerge":
			return written(client.errors.unmergeIssue({ params }))
	}
}

/** One rail write; the page toasts its outcome and re-reads what it invalidates. */
export class RunIssueWrite extends Command.Service<RunIssueWrite>()("errorIssue/RunWrite", {
	args: { issueId: ErrorIssueId, write: IssueWrite },
	success: IssueMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ issueId, write }) =>
					Effect.match(runWrite(client, issueId, write), {
						onSuccess: (issue) =>
							IssueMessage.SucceededIssueWrite({ write, severity: issue.severity }),
						onFailure: (error) =>
							IssueMessage.FailedIssueWrite({ write, failure: toLoadFailure(error) }),
					}),
		),
	)
}

/** The escalation preview a manual severity raise asks for before it writes. */
export class EvaluateEscalation extends Command.Service<EvaluateEscalation>()(
	"errorIssue/EvaluateEscalation",
	{ args: { severity: IssueSeverity, pick: Schema.Number }, success: IssueMessage },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ severity, pick }) =>
					Effect.match(
						client.errors.evaluateEscalationPolicy({
							payload: new EscalationPolicyEvaluationRequest({ severity, source: "manual" }),
						}),
						{
							onSuccess: (preview) =>
								IssueMessage.EvaluatedEscalation({
									severity,
									pick,
									outcome: preview.outcome,
									destinationIds: preview.destinationIds,
								}),
							onFailure: () => IssueMessage.FailedEvaluateEscalation({ pick }),
						},
					),
		),
	)
}

/** Opens an investigation over the issue; the page then navigates to it. */
export class CreateIssueInvestigation extends Command.Service<CreateIssueInvestigation>()(
	"errorIssue/CreateInvestigation",
	{
		args: { payload: V2InvestigationCreateParams },
		success: IssueMessage,
		invalidates: () => [ErrorIssueInvestigationsTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ payload }) =>
					Effect.match(client.investigations.create({ payload }), {
						onSuccess: (investigation) =>
							IssueMessage.SucceededInvestigate({ id: String(investigation.id) }),
						onFailure: (error) =>
							IssueMessage.FailedInvestigate({ failure: toLoadFailure(error) }),
					}),
		),
	)
}

export class LinkPullRequest extends Command.Service<LinkPullRequest>()("errorIssue/LinkPullRequest", {
	args: { issueId: ErrorIssueId, url: Schema.String },
	success: IssueMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ issueId, url }) =>
					Effect.match(
						client.errors.linkIssuePullRequest({
							params: { issueId },
							payload: new ErrorIssueLinkPullRequestRequest({ url }),
						}),
						{
							onSuccess: () => IssueMessage.SucceededLinkPullRequest(),
							onFailure: (error) =>
								IssueMessage.FailedLinkPullRequest({ failure: toLoadFailure(error) }),
						},
					),
		),
	)
}

export class UnlinkPullRequest extends Command.Service<UnlinkPullRequest>()("errorIssue/UnlinkPullRequest", {
	args: { issueId: ErrorIssueId, pullRequestId: ErrorIssuePullRequestId },
	success: IssueMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ issueId, pullRequestId }) =>
					Effect.match(
						client.errors.unlinkIssuePullRequest({ params: { issueId, pullRequestId } }),
						{
							onSuccess: () => IssueMessage.SucceededUnlinkPullRequest(),
							onFailure: (error) =>
								IssueMessage.FailedUnlinkPullRequest({ failure: toLoadFailure(error) }),
						},
					),
		),
	)
}

export class CommentOnIssue extends Command.Service<CommentOnIssue>()("errorIssue/Comment", {
	args: { issueId: ErrorIssueId, body: Schema.String },
	success: IssueMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ issueId, body }) =>
					Effect.match(
						client.errors.commentOnIssue({
							params: { issueId },
							payload: new ErrorIssueCommentRequest({ body }),
						}),
						{
							onSuccess: () => IssueMessage.SucceededComment(),
							onFailure: (error) =>
								IssueMessage.FailedComment({ failure: toLoadFailure(error) }),
						},
					),
		),
	)
}

/** A refused split or merge says why in the server's words; anything else in the fixed sentence. */
const groupingFailure = (title: string) => (error: { readonly _tag: string; readonly message?: string }) =>
	error._tag === "@maple/http/errors/ErrorValidationError"
		? refusalFailure(title, error.message ?? "")
		: toLoadFailure(error)

/** Splits a grouped fingerprint out into an issue of its own; it is never grouped again. */
export class SplitOutFingerprint extends Command.Service<SplitOutFingerprint>()("errorIssue/SplitOut", {
	args: { issueId: ErrorIssueId, fingerprintHash: Schema.String },
	success: IssueMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ issueId, fingerprintHash }) =>
					Effect.match(
						client.errors.detachIssueFingerprint({ params: { issueId, fingerprintHash } }),
						{
							onSuccess: () =>
								IssueMessage.SucceededGroupingWrite({
									success: "Split out into its own issue",
								}),
							onFailure: (error) =>
								IssueMessage.FailedGroupingWrite({
									target: fingerprintHash,
									message: groupingFailure("Couldn't split out the fingerprint")(error)
										.message,
								}),
						},
					),
		),
	)
}

/** Folds a similar issue into this one. */
export class MergeSimilarIssue extends Command.Service<MergeSimilarIssue>()("errorIssue/MergeSimilar", {
	args: { issueId: ErrorIssueId, sourceIssueId: ErrorIssueId },
	success: IssueMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ issueId, sourceIssueId }) =>
					Effect.match(
						client.errors.mergeIssues({
							params: { issueId },
							payload: new ErrorIssueMergeRequest({ sourceIssueIds: [sourceIssueId] }),
						}),
						{
							onSuccess: () =>
								IssueMessage.SucceededGroupingWrite({ success: "Merged into this issue" }),
							onFailure: (error) =>
								IssueMessage.FailedGroupingWrite({
									target: sourceIssueId,
									message: groupingFailure("Couldn't merge the issue")(error).message,
								}),
						},
					),
		),
	)
}

/** `isPath` copies an absolute link on this origin. */
export const CopyIssueText = Command.make(
	"errorIssue/CopyText",
	{ args: { label: Schema.String, text: Schema.String, isPath: Schema.Boolean } },
	({ label, text, isPath }) =>
		// Suspended: the origin is read when the copy runs, not when the Command is made.
		Effect.suspend(() =>
			Effect.map(writeClipboard(isPath ? `${window.location.origin}${text}` : text), (isOk) =>
				IssueMessage.CompletedCopy({ label, isOk }),
			),
		),
)

/** The rail's issue ID copy; its indicator holds the outcome a moment. */
export const CopyIssueId = Command.make(
	"errorIssue/CopyIssueId",
	{ args: { text: Schema.String, generation: Schema.Number } },
	({ text, generation }) =>
		Effect.map(writeClipboard(text), (isOk) => IssueMessage.CompletedCopyIssueId({ generation, isOk })),
)

export const HoldIssueIdCopy = Command.make(
	"errorIssue/HoldIssueIdCopy",
	{ args: { generation: Schema.Number } },
	({ generation }) => afterCopyStatusHold(IssueMessage.ElapsedCopyHold({ generation })),
)
