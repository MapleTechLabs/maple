// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * GitHub's card state, messages and writes, as `page/integrations/github` and `update-github`: the
 * feature switches (optimistic until the status re-read lands), the refresh spinner, the removed
 * repositories' delete and the tracked branch picker with its confirmation.
 */
import { FlowSpec } from "../../sources/connect/flow"
import { Command, UiSchema } from "effect/ui"
import { GITHUB_AUDIT_CATEGORIES, GithubAuditCategoryId } from "@maple/domain/github-audit"
import {
	type GithubIntegrationStatus,
	type GithubRepoSummary,
	GithubSetAuditCategoriesRequest,
	GithubSetAuditLogRequest,
	GithubSetCiTracesRequest,
	GithubSetPrReviewManyRequest,
	GithubSetTrackedBranchRequest,
	VcsRepositoryId,
} from "@maple/domain/http"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Duration, Effect, Option, Order, Schema } from "effect"
import { trackProduct } from "../../../data/analytics"
import { MapleInternalApiClient } from "../../../platform/api-clients"
import { GithubStatus } from "../../../queries/integrations"

const Failure = Schema.NullOr(LoadFailure)
const BranchChoice = Schema.Struct({ repoId: VcsRepositoryId, branch: Schema.String })

export const GithubCardModel = Schema.Struct({
	/** The Refresh button's 700 ms spinner, versioned so a late timer is ignored. */
	isRefreshing: Schema.Boolean,
	refreshVersion: Schema.Number,
	/** The CI traces switch: the optimistic value (null = the server's) and the write in flight. */
	ciTraces: Schema.NullOr(Schema.Boolean),
	/** The server value the optimistic one was set against; a new server value wins. */
	ciTracesServer: Schema.NullOr(Schema.Boolean),
	isSavingCiTraces: Schema.Boolean,
	/** The audit log switch, the same way. */
	auditLog: Schema.NullOr(Schema.Boolean),
	auditLogServer: Schema.NullOr(Schema.Boolean),
	isSavingAuditLog: Schema.Boolean,
	/** The audit categories switched here until their save's re-read lands. */
	auditCategories: Schema.Array(
		Schema.Struct({ id: GithubAuditCategoryId, enabled: Schema.Boolean, isSaving: Schema.Boolean }),
	),
	/** Re-read every 3 s for 10 s after a branch change queues a backfill. */
	isForcePolling: Schema.Boolean,
	forcePollVersion: Schema.Number,
	/** The removed repository the delete confirmation names, and the one being deleted. */
	repoToDelete: Schema.NullOr(VcsRepositoryId),
	deletingRepo: Schema.NullOr(VcsRepositoryId),
	isDeleteOpen: Schema.Boolean,
	/** The repository whose branch popover is open (one at a time), and its search. */
	branchRepo: Schema.NullOr(VcsRepositoryId),
	branchQuery: Schema.String,
	/** The branch change awaiting its confirmation. */
	pendingBranch: Schema.NullOr(BranchChoice),
	isBranchDialogOpen: Schema.Boolean,
	/** The optimistic tracked branches whose saves are in flight, one per repository. */
	savingBranches: Schema.Array(BranchChoice),
	/** The repositories ticked for review in the connect flow; null keeps the suggested ones. */
	reviewPicks: Schema.NullOr(Schema.Array(VcsRepositoryId)),
	isSavingReview: Schema.Boolean,
})
export type GithubCardModel = typeof GithubCardModel.Type

export const initGithubCard = (): GithubCardModel => ({
	isRefreshing: false,
	refreshVersion: 0,
	ciTraces: null,
	ciTracesServer: null,
	isSavingCiTraces: false,
	auditLog: null,
	auditLogServer: null,
	isSavingAuditLog: false,
	auditCategories: [],
	isForcePolling: false,
	forcePollVersion: 0,
	repoToDelete: null,
	deletingRepo: null,
	isDeleteOpen: false,
	branchRepo: null,
	branchQuery: "",
	pendingBranch: null,
	isBranchDialogOpen: false,
	savingBranches: [],
	reviewPicks: null,
	isSavingReview: false,
})

export const GithubCardMessage = UiSchema.TaggedEnum({
	ClickedConnect: {},
	ClickedInstallApp: {},
	ClickedSelectInstallation: { installationId: Schema.String },
	ClickedDisconnect: {},
	ClosedDisconnect: {},
	ConfirmedDisconnect: {},
	ClickedRefresh: {},
	CompletedRefreshSpin: { version: Schema.Number },
	ToggledCiTraces: {},
	CompletedCiTraces: { enabled: Schema.Boolean, failure: Failure },
	ToggledAuditLog: {},
	CompletedAuditLog: { enabled: Schema.Boolean, failure: Failure },
	ToggledAuditCategory: { id: GithubAuditCategoryId },
	CompletedAuditCategory: { id: GithubAuditCategoryId, enabled: Schema.Boolean, failure: Failure },
	/** The 3 s status poll while the popup is out, a branch change settles or a repo syncs. */
	TickedPoll: {},
	EndedForcePoll: { version: Schema.Number },
	ClickedRepoDelete: { repoId: VcsRepositoryId },
	ClosedRepoDelete: {},
	ConfirmedRepoDelete: {},
	CompletedRepoDelete: { repoId: VcsRepositoryId, failure: Failure },
	/** A repository's branch popover asked to open or close (trigger, Escape, a press outside). */
	ChangedBranchOpen: { repoId: VcsRepositoryId, open: Schema.Boolean },
	ChangedBranchQuery: { value: Schema.String },
	ClickedBranch: { repoId: VcsRepositoryId, branch: Schema.String },
	ClosedBranchDialog: {},
	ConfirmedBranch: {},
	CompletedTrackedBranch: {
		repoId: VcsRepositoryId,
		branch: Schema.String,
		backfillQueued: Schema.Boolean,
		failure: Failure,
	},
	ToggledReviewRepo: { repoId: VcsRepositoryId },
	ClickedReviewRepos: {},
	CompletedReviewRepos: { count: Schema.Number, failure: Failure },
	/** `/sources/new`: where the flow stands, reported each time it changes. */
	ReportedFlow: { spec: FlowSpec },
})
export type GithubCardMessage = typeof GithubCardMessage.Type

type Status = GithubIntegrationStatus | null

/** The CI traces switch: the optimistic value until the server's own value moves. */
export const ciTracesOf = (card: GithubCardModel, status: Status): boolean => {
	const server = status?.ciTracesEnabled ?? true
	return card.ciTraces !== null && card.ciTracesServer === server ? card.ciTraces : server
}

export const auditLogOf = (card: GithubCardModel, status: Status): boolean => {
	const server = status?.auditLogEnabled ?? true
	return card.auditLog !== null && card.auditLogServer === server ? card.auditLog : server
}

/** An audit category's switch: its value switched here, else the server's, else its default. */
export const auditCategoryOf = (
	card: GithubCardModel,
	status: Status,
	id: GithubAuditCategoryId,
): boolean => {
	const local = Arr.findFirst(card.auditCategories, (entry) => entry.id === id)
	if (Option.isSome(local)) return local.value.enabled
	return (
		status?.auditCategories[id] ??
		Arr.some(GITHUB_AUDIT_CATEGORIES, (spec) => spec.id === id && spec.defaultEnabled)
	)
}

/** The tracked branch shown: the optimistic save, else the server's (falling back to the default). */
export const trackedBranchOf = (card: GithubCardModel, repo: GithubRepoSummary): string | null => {
	const saving = Arr.findFirst(card.savingBranches, (entry) => entry.repoId === repo.id)
	if (Option.isSome(saving)) return saving.value.branch
	return (
		repo.trackedBranch ??
		Option.getOrNull(
			Option.map(
				Arr.findFirst(repo.branches, (branch) => branch.isDefault),
				(branch) => branch.name,
			),
		)
	)
}

/** Active repositories without review, the busiest first: what the connect flow offers to review. */
export const reviewCandidatesOf = (status: Status): ReadonlyArray<GithubRepoSummary> =>
	Arr.sort(
		Arr.filter(status?.repositories ?? [], (repo) => repo.status === "active" && !repo.prReviewEnabled),
		Order.combine(
			Order.mapInput(Order.flip(Order.Number), (repo: GithubRepoSummary) => repo.pullRequestsOpened7d),
			Order.mapInput(Order.String, (repo: GithubRepoSummary) => repo.fullName),
		),
	)

/** A fresh install has no pull request counts yet, so a small one suggests every repository. */
const SUGGEST_ALL_UP_TO = 5

/** The ticked repositories: the ones picked here, else those that opened pull requests this week. */
export const reviewPicksOf = (card: GithubCardModel, status: Status): ReadonlyArray<VcsRepositoryId> => {
	if (card.reviewPicks !== null) return card.reviewPicks
	const candidates = reviewCandidatesOf(status)
	const busy = Arr.filter(candidates, (repo) => repo.pullRequestsOpened7d > 0)
	const suggested = busy.length > 0 || candidates.length > SUGGEST_ALL_UP_TO ? busy : candidates
	return Arr.map(suggested, (repo) => repo.id)
}

export const repoOf = (status: Status, repoId: string | null): GithubRepoSummary | undefined =>
	Option.getOrUndefined(Arr.findFirst(status?.repositories ?? [], (repo) => repo.id === repoId))

/**
 * The 3 s poll is on while the popup is out, a branch change's backfill settles, discovery is
 * pending, or a connected repository is still syncing.
 */
export const isPolling = (card: GithubCardModel, status: Status, isAttemptOut: boolean): boolean => {
	const syncing =
		status?.connected === true &&
		status.repositoryDiscovery?._tag !== "Failed" &&
		Arr.some(
			status.repositories,
			(repo) => repo.syncStatus === "pending" || repo.syncStatus === "backfilling",
		)
	return isAttemptOut || card.isForcePolling || status?.repositoryDiscovery?._tag === "Pending" || syncing
}

/** The Refresh button's spinner: 700 ms, then its version back. */
export const SpinGithubRefresh = Command.make(
	"integrations/SpinGithubRefresh",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.as(Effect.sleep(Duration.millis(700)), GithubCardMessage.CompletedRefreshSpin({ version })),
)

export class SetGithubCiTraces extends Command.Service<SetGithubCiTraces>()(
	"integrations/SetGithubCiTraces",
	{
		args: { enabled: Schema.Boolean },
		error: LoadFailure,
		invalidates: () => [GithubStatus],
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return ({ enabled }) =>
				client.integrations
					.githubSetCiTraces({ payload: new GithubSetCiTracesRequest({ enabled }) })
					.pipe(Effect.asVoid, Effect.mapError(toLoadFailure))
		}),
	)
}

export class SetGithubAuditLog extends Command.Service<SetGithubAuditLog>()(
	"integrations/SetGithubAuditLog",
	{
		args: { enabled: Schema.Boolean },
		error: LoadFailure,
		invalidates: () => [GithubStatus],
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return ({ enabled }) =>
				client.integrations
					.githubSetAuditLog({ payload: new GithubSetAuditLogRequest({ enabled }) })
					.pipe(Effect.asVoid, Effect.mapError(toLoadFailure))
		}),
	)
}

export class SetGithubAuditCategory extends Command.Service<SetGithubAuditCategory>()(
	"integrations/SetGithubAuditCategory",
	{
		args: { id: GithubAuditCategoryId, enabled: Schema.Boolean },
		error: LoadFailure,
		invalidates: () => [GithubStatus],
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return ({ id, enabled }) =>
				client.integrations
					.githubSetAuditCategories({
						payload: new GithubSetAuditCategoriesRequest({ categories: { [id]: enabled } }),
					})
					.pipe(Effect.asVoid, Effect.mapError(toLoadFailure))
		}),
	)
}

/** Answers whether the change queued a backfill of the new branch. */
export class SetGithubTrackedBranch extends Command.Service<SetGithubTrackedBranch>()(
	"integrations/SetGithubTrackedBranch",
	{ args: { repoId: VcsRepositoryId, branch: Schema.String }, success: Schema.Boolean, error: LoadFailure },
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return ({ repoId, branch }) =>
				client.integrations
					.githubSetTrackedBranch({
						params: { repositoryId: repoId },
						payload: new GithubSetTrackedBranchRequest({ trackedBranch: branch }),
					})
					.pipe(
						Effect.mapBoth({
							onSuccess: (response) => response.backfillQueued,
							onFailure: toLoadFailure,
						}),
					)
		}),
	)
}

export class DeleteGithubRepository extends Command.Service<DeleteGithubRepository>()(
	"integrations/DeleteGithubRepository",
	{ args: { repoId: VcsRepositoryId }, error: LoadFailure },
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return ({ repoId }) =>
				client.integrations
					.githubDeleteRepository({ params: { repositoryId: repoId } })
					.pipe(Effect.asVoid, Effect.mapError(toLoadFailure))
		}),
	)
}

/** Switches review on for the repositories; answers how many changed. */
export class SetGithubPrReviewMany extends Command.Service<SetGithubPrReviewMany>()(
	"integrations/SetGithubPrReviewMany",
	{
		args: { repositoryIds: Schema.NonEmptyArray(VcsRepositoryId) },
		success: Schema.Number,
		error: LoadFailure,
		invalidates: () => [GithubStatus],
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return ({ repositoryIds }) =>
				client.integrations
					.githubSetPrReviewMany({
						payload: new GithubSetPrReviewManyRequest({ repositoryIds, enabled: true }),
					})
					.pipe(
						Effect.mapBoth({
							onSuccess: (response) => response.repositoryIds.length,
							onFailure: toLoadFailure,
						}),
					)
		}),
	)
}

/** `code_review_repos_toggled` from the connect flow. */
export class TrackReviewReposToggled extends Command.Service<TrackReviewReposToggled>()(
	"integrations/TrackReviewReposToggled",
	{ args: { count: Schema.Number, outcome: Schema.Literals(["saved", "failed"]) } },
) {
	static readonly layer = this.toLayer(({ count, outcome }) =>
		trackProduct("code_review_repos_toggled", { enabled: true, count, source: "connect_flow", outcome }),
	)
}

/** Every layer the card's own writes need. */
export const githubCardLayers = [
	SetGithubCiTraces.layer,
	SetGithubAuditLog.layer,
	SetGithubAuditCategory.layer,
	SetGithubTrackedBranch.layer,
	DeleteGithubRepository.layer,
	SetGithubPrReviewMany.layer,
	TrackReviewReposToggled.layer,
] as const
