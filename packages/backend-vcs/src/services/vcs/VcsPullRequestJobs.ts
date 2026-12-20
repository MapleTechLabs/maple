import {
	type PullRequestChecklistJob,
	type PullRequestCiApprovedJob,
	type PullRequestCommentJob,
	type PullRequestEventJob,
	type VcsInstallation,
} from "@maple/domain/http"
import { Effect, Context, Option } from "effect"
import {
	PullRequestChecklistSink,
	PullRequestCiApprovalSink,
	PullRequestCommentSink,
	PullRequestEventSink,
} from "./PullRequestEventSink"

export class VcsPullRequestJobs extends Context.Service<VcsPullRequestJobs>()(
	"@maple/backend/services/vcs/VcsPullRequestJobs",
	{
		make: Effect.gen(function* () {
			const sink = yield* PullRequestEventSink
			const commentSink = yield* Effect.serviceOption(PullRequestCommentSink).pipe(
				Effect.map(Option.getOrUndefined),
			)
			const checklistSink = yield* Effect.serviceOption(PullRequestChecklistSink).pipe(
				Effect.map(Option.getOrUndefined),
			)
			const ciApprovalSink = yield* Effect.serviceOption(PullRequestCiApprovalSink).pipe(
				Effect.map(Option.getOrUndefined),
			)

			/**
			 * A pull request changed. Unlike every other handler this one persists
			 * nothing here — it resolves the owning org and forwards to the sink,
			 * which owns the issue link and the verification window.
			 *
			 * Deliberately NOT behind `ensureProcessable`: that gate asks whether a
			 * repository is synced, and a PR can name an issue in a repository this
			 * org never asked Maple to index. Requiring a synced repo would drop
			 * exactly the link a user most wants.
			 */
			const handlePullRequestEvent = Effect.fn("VcsSyncService.handlePullRequestEvent")(function* (
				installation: VcsInstallation,
				job: PullRequestEventJob,
			) {
				yield* Effect.annotateCurrentSpan({
					"vcs.repository.external_id": job.externalRepoId,
					"vcs.pull_request.number": job.number,
					"vcs.pull_request.action": job.action,
					"vcs.pull_request.merged": job.merged,
				})
				yield* sink.onPullRequestEvent(installation.orgId, job)
			})

			const handlePullRequestComment = Effect.fn("VcsSyncService.handlePullRequestComment")(function* (
				installation: VcsInstallation,
				job: PullRequestCommentJob,
			) {
				yield* Effect.annotateCurrentSpan({
					"vcs.repository.external_id": job.externalRepoId,
					"vcs.pull_request.number": job.number,
					"vcs.pull_request.comment_surface": job.surface,
					"vcs.pull_request.comment_forwarded": commentSink !== undefined,
				})
				if (commentSink !== undefined)
					yield* commentSink.onPullRequestComment(installation.orgId, job)
			})

			const handlePullRequestChecklist = Effect.fn("VcsSyncService.handlePullRequestChecklist")(
				function* (installation: VcsInstallation, job: PullRequestChecklistJob) {
					yield* Effect.annotateCurrentSpan({
						"vcs.repository.external_id": job.externalRepoId,
						"vcs.pull_request.number": job.number,
						"vcs.pull_request.checklist_forwarded": checklistSink !== undefined,
					})
					if (checklistSink !== undefined)
						yield* checklistSink.onMergeStepsTicked(installation.orgId, job)
				},
			)

			const handlePullRequestCiApproved = Effect.fn("VcsSyncService.handlePullRequestCiApproved")(
				function* (installation: VcsInstallation, job: PullRequestCiApprovedJob) {
					yield* Effect.annotateCurrentSpan({
						"vcs.repository.external_id": job.externalRepoId,
						"cicd.pipeline.run.id": job.runId,
						"vcs.pull_request.ci_approval_forwarded": ciApprovalSink !== undefined,
					})
					if (ciApprovalSink !== undefined)
						yield* ciApprovalSink.onCiApproved(installation.orgId, job)
				},
			)

			return {
				handlePullRequestEvent,
				handlePullRequestComment,
				handlePullRequestChecklist,
				handlePullRequestCiApproved,
			}
		}),
	},
) {}
