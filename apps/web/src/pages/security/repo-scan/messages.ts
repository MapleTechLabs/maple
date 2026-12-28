/** The repository scan pages' Model, messages and writes (Effect UI), as `page/security/repo-scan/model`. */
import { RepoScanFindingView, VcsRepositoryId } from "@maple/domain/http"
import { RepoScanFindingId, RepoScanFindingTriageStatus, RepoScanId } from "@maple/domain/repo-scan"
import { Command, UiSchema } from "effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import * as Field from "@maple/views/kit/Field"
import { Effect, Schema } from "effect"
import { MapleInternalApiClient } from "../../../platform/api-clients"
import { RepoScanFindingsTag, RepoScanRepositoriesTag } from "../../../queries/security-repo-scan"

export const StatusFilter = Schema.Literals(["open", "dismissed", "accepted_risk", "fixed", "all"])
export type StatusFilter = typeof StatusFilter.Type

/** A scan someone asked for: polled until the repository's latest scan is a newer, finished one. */
export const PendingScan = Schema.Struct({
	repositoryId: VcsRepositoryId,
	requestedAtMs: Schema.Finite,
	previousScanId: Schema.NullOr(RepoScanId),
})
export type PendingScan = typeof PendingScan.Type

export const RepoScanModel = Schema.Struct({
	/** The status select's value; filters run on the client. */
	status: Schema.String,
	/** "all", or a repository id. */
	repository: Schema.String,
	shownRows: Schema.Finite,
	requestingScans: Schema.Array(VcsRepositoryId),
	pendingScans: Schema.Array(PendingScan),
	/** The scans last seen running, as `runningKeyOf` joins them. */
	runningScans: Schema.String,
	selectedId: Schema.NullOr(RepoScanFindingId),
	isSheetOpen: Schema.Boolean,
	reason: Field.Model,
	isReasonSubmitted: Schema.Boolean,
	savingStatus: Schema.NullOr(RepoScanFindingTriageStatus),
})
export type RepoScanModel = typeof RepoScanModel.Type

export const RepoScanMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	ClickedScanNow: { repositoryId: VcsRepositoryId },
	SucceededScanRequest: { repositoryId: VcsRepositoryId },
	FailedScanRequest: { repositoryId: VcsRepositoryId, failure: LoadFailure },
	TickedScanPoll: { nowMs: Schema.Finite },
	/** The repositories answered again: a pending or running scan that finished settles. */
	SawScans: {},
	PickedStatus: { value: Schema.String },
	PickedRepository: { value: Schema.String },
	ClickedShowMoreRows: {},
	ClickedFinding: { findingId: RepoScanFindingId },
	ClosedSheet: {},
	ChangedReason: { value: Schema.String },
	BlurredReason: {},
	ClickedTriage: { status: RepoScanFindingTriageStatus },
	SucceededTriage: { finding: RepoScanFindingView },
	FailedTriage: { failure: LoadFailure },
	/** The rail's sheet below `lg` asked to close. */
	ClosedRailSheet: {},
})
export type RepoScanMessage = typeof RepoScanMessage.Type

/** Try again: both reads go again. */
export class RetryRepoScan extends Command.Service<RetryRepoScan>()("repoScan/Retry", {
	invalidates: () => [RepoScanRepositoriesTag, RepoScanFindingsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** A requested scan is pending: the repositories read again. */
export class PollRepoScans extends Command.Service<PollRepoScans>()("repoScan/Poll", {
	invalidates: () => [RepoScanRepositoriesTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** A requested scan finished: its findings changed. */
export class RefreshRepoScanFindings extends Command.Service<RefreshRepoScanFindings>()(
	"repoScan/RefreshFindings",
	{ invalidates: () => [RepoScanFindingsTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Queues a scan of one repository. */
export class RequestRepoScan extends Command.Service<RequestRepoScan>()("repoScan/RequestScan", {
	args: { repositoryId: VcsRepositoryId },
	success: Schema.Struct({ queued: Schema.Boolean }),
	error: LoadFailure,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(api) =>
				({ repositoryId }) =>
					api.repoScan
						.scanRepository({ params: { repositoryId } })
						.pipe(Effect.mapError(toLoadFailure)),
		),
	)
}

/** Sets a finding's triage; the findings and each repository's open count read again. */
export class UpdateRepoScanFinding extends Command.Service<UpdateRepoScanFinding>()("repoScan/Triage", {
	args: { findingId: RepoScanFindingId, status: RepoScanFindingTriageStatus, reason: Schema.String },
	success: RepoScanFindingView,
	error: LoadFailure,
	invalidates: () => [RepoScanRepositoriesTag, RepoScanFindingsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(api) =>
				({ findingId, status, reason }) =>
					api.repoScan
						.updateFinding({
							params: { findingId },
							payload: reason === "" ? { status } : { status, reason },
						})
						.pipe(Effect.mapError(toLoadFailure)),
		),
	)
}
