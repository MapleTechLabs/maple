// BOUNDARY-FILE: This module owns unparsed external values and narrows them before domain use.
import {
	type AuditEventJob,
	type RuleSuiteScanJob,
	type VcsRepositoryId,
	type AuditTrailPersistenceError,
	type BranchEventJob,
	type InstallationSyncJob,
	isInstallationProcessable,
	type PullRequestChecklistJob,
	type PullRequestCiApprovedJob,
	type PullRequestCommentJob,
	type PullRequestEventJob,
	type PushJob,
	type SyncCommitsJob,
	type SyncBranchesJob,
	type UnknownVcsProviderError,
	VcsInstallation,
	type VcsProviderError,
	type VcsQueueError,
	type VcsRateLimitedError,
	type VcsRepo,
	type VcsRepoDecodeError,
	type VcsRepoPersistenceError,
	type VcsRepositoryBlockedError,
	type VcsRepositoryRef,
	type VcsRepoUnavailableError,
	VcsSyncJob,
	type WorkflowJobAnnotation,
	type WorkflowJobJob,
	type WorkflowRunJob,
	type DependencyScanJob,
	type DependencyScanTrigger,
	GitCommitSha,
	type RepoScanJob,
} from "@maple/domain/http"
import {
	Number as Num,
	Clock,
	Duration,
	Effect,
	Context,
	Layer,
	Option,
	Schema,
	Match,
	Ref,
	Array as Arr,
	String as Str,
} from "effect"
import type { VcsProviderClient } from "./VcsProviderClient"
import {
	DependencyScanSink,
	RepoScanSink,
	PullRequestChecklistSink,
	PullRequestCiApprovalSink,
	PullRequestCommentSink,
	PullRequestEventSink,
} from "./PullRequestEventSink"
import { VcsProviderRegistry } from "./VcsProviderRegistry"
import { ANY_REPO_SYNC_STATUS, VcsRepository } from "./VcsRepository"
import { VcsSyncQueue } from "./VcsSyncQueue"
import { VcsWebhookDedupeService } from "./VcsWebhookDedupeService"

type KnownHead = NonNullable<DependencyScanJob["knownHead"]>
const decodeCommitSha = Schema.decodeUnknownOption(GitCommitSha)
import { WorkflowEventSink } from "./WorkflowEventSink"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { AuditEventSink } from "./AuditEventSink"
import { githubAuditCategoryEnabled, githubAuditCategoryOfAction } from "@maple/domain/github-audit"

// Vendor-agnostic sync orchestrator. Decodes a queue message, resolves the
// owning installation (→ orgId + provider auth), then dispatches by job kind:
// fetch via the provider port → persist via the repo. The provider port is the
// only provider-specific surface it touches.

// The historical window every branch commit-sync walks — each tracked branch is
// backfilled over the same span. Exported because the dashboard's "track a branch"
// flow (GithubConnectService) enqueues the same jobs.
export const BACKFILL_WINDOW_MS = Num.multiply(90, 86_400_000)
// How many consecutive continuations may fetch zero commits (rate-limited before
// any progress) before we give up. Bounds a permanently throttled installation:
// a transient limit clears long before this, but a wedged one stops requeuing.
export const MAX_BACKFILL_STALL_RETRIES = 10

const decodeJob = Schema.decodeUnknownEffect(VcsSyncJob)

/** Repositories one refused-push scan reads before it hands the rest to a follow-up job. */
const RULE_SUITE_SCAN_BATCH = 50
/** How far back a repository's first refused-push read looks. */
const RULE_SUITE_FIRST_READ_MS = Num.multiply(Num.multiply(60, 60), 1000)
/** How long a force push waits on GitHub for its branch's pull requests before it is kept unattributed. */
const FORCE_PUSH_LOOKUP_BUDGET = Duration.seconds(20)

/** A repository a refused-push scan reads, and how far it was read. */
interface RuleSuiteScanTarget {
	readonly id: VcsRepositoryId
	readonly externalRepoId: string
	readonly owner: string
	readonly name: string
	readonly ruleSuitesReadUntil: number | null
}

interface RuleSuiteScanOutcome {
	readonly status: "read" | "unavailable" | "failed" | "rate_limited"
	readonly refused: number
	readonly retryAfterSeconds?: number
}

/** An audit event for an installation not stored yet waits this many times, this long each. */
const AUDIT_INSTALLATION_WAITS = 5
const AUDIT_INSTALLATION_WAIT_SECONDS = 60

/** CI job conclusions worth asking the provider why about. */
const WORKFLOW_FAILED_CONCLUSIONS: ReadonlySet<string> = new Set(["failure", "timed_out", "startup_failure"])
/** How long a CI job waits on its annotations before going out without them. */
const WORKFLOW_ANNOTATIONS_BUDGET = Duration.seconds(10)
/**
 * How long a CI job's log may hold the consumer, which runs a batch's messages one after another:
 * the permission check, about 14s waiting for GitHub to publish the log, up to 7s riding out a busy
 * log store, then the download and ingest. Past it, the batches already sent stay and the rest of
 * the log is dropped.
 */
const WORKFLOW_LOG_BUDGET = Duration.seconds(30)

// VcsInstallationGoneError is handled internally (→ disconnect) and never
// surfaces here. VcsProviderError / VcsRepoUnavailableError that aren't caught
// propagate so the queue retries. VcsRateLimitedError propagates from a
// rate-limited fetchRepositories so the consumer redelivers after the delay
// (backfill handles its own rate limits via the resume cursor, not this error).
type SyncError =
	| VcsRepoPersistenceError
	| VcsRepoDecodeError
	| VcsProviderError
	| VcsRepoUnavailableError
	| VcsRateLimitedError
	| VcsQueueError
	| UnknownVcsProviderError
	| AuditTrailPersistenceError

export interface VcsSyncServiceApi {
	readonly processMessage: (raw: unknown) => Effect.Effect<void, SyncError>
	// Last-resort terminal write for a message that has exhausted its queue retries.
	// Total (never fails) so the consumer can call it as a final step without risk.
	readonly recordExhaustedFailure: (raw: unknown) => Effect.Effect<void>
}

export class VcsSyncService extends Context.Service<VcsSyncService, VcsSyncServiceApi>()(
	"@maple/backend/services/vcs/VcsSyncService",
	{
		make: Effect.gen(function* () {
			const repo = yield* VcsRepository
			const registry = yield* VcsProviderRegistry
			const queue = yield* VcsSyncQueue
			const webhookDedupe = yield* VcsWebhookDedupeService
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
			const workflowSink = yield* Effect.serviceOption(WorkflowEventSink).pipe(
				Effect.map(Option.getOrUndefined),
			)
			const scanSink = yield* Effect.serviceOption(DependencyScanSink).pipe(
				Effect.map(Option.getOrUndefined),
			)
			const repoScanSink = yield* Effect.serviceOption(RepoScanSink).pipe(
				Effect.map(Option.getOrUndefined),
			)
			// Where provider audit events land; a root without it drops them.
			const auditSink = yield* Effect.serviceOption(AuditEventSink).pipe(
				Effect.map(Option.getOrUndefined),
			)

			/**
			 * A dependency scan and a secret/misconfiguration scan of each repository's tracked branch
			 * head; neither in a root without its scanner.
			 */
			const enqueueScans = (
				installation: VcsInstallation,
				externalRepoIds: ReadonlyArray<string>,
				trigger: Exclude<DependencyScanTrigger, "production">,
				options: { readonly dependencyScan: boolean } = { dependencyScan: true },
			) =>
				externalRepoIds.length === 0
					? Effect.void
					: queue.sendBatch(
							Arr.flatMap(externalRepoIds, (externalRepoId): ReadonlyArray<VcsSyncJob> => {
								const target = {
									provider: installation.provider,
									externalInstallationId: installation.externalInstallationId,
									externalRepoId,
									trigger,
								}
								return [
									...(scanSink === undefined || !options.dependencyScan
										? []
										: [{ kind: "dependency-scan" as const, ...target }]),
									...(repoScanSink === undefined
										? []
										: [{ kind: "repo-scan" as const, ...target }]),
								]
							}),
						)

			/** A scheduled dependency scan; with a listed head the scanner skips its own head lookup. */
			const enqueueScheduledDependencyScan = (
				installation: VcsInstallation,
				externalRepoId: string,
				knownHead: Option.Option<KnownHead>,
			) => {
				const job: DependencyScanJob = {
					kind: "dependency-scan",
					provider: installation.provider,
					externalInstallationId: installation.externalInstallationId,
					externalRepoId,
					trigger: "schedule",
				}
				return queue.send(
					Option.match(knownHead, {
						onNone: () => job,
						onSome: (head) => ({ ...job, knownHead: head }),
					}),
				)
			}

			// The repo's single tracked branch, with the default-branch fallback for a
			// row whose `trackedBranch` was never set (legacy) — the one place the
			// fallback rule lives.
			const trackedBranchOf = (repository: VcsRepo): string =>
				repository.trackedBranch ?? repository.defaultBranch

			const backfillJob = (
				installation: VcsInstallation,
				repository: VcsRepo,
				branch: string,
				sinceMs: number,
			): VcsSyncJob => ({
				kind: "sync-commits",
				provider: installation.provider,
				externalInstallationId: installation.externalInstallationId,
				externalRepoId: repository.externalRepoId,
				owner: repository.owner,
				name: repository.name,
				branch,
				sinceMs,
			})

			// Point the repo at a new tracked branch: wipe its (old-branch) commits and
			// enqueue a fresh backfill of the new branch. Used by the engine's automatic
			// fallback to the default when the tracked branch is deleted upstream.
			const retargetTrackedBranch = Effect.fn("VcsSyncService.retargetTrackedBranch")(function* (
				installation: VcsInstallation,
				repository: VcsRepo,
				newBranch: string,
			) {
				yield* repo.changeTrackedBranch(repository.orgId, repository.id, newBranch)
				const currentTimeMs = yield* Clock.currentTimeMillis
				const sinceMs = Num.subtract(currentTimeMs, BACKFILL_WINDOW_MS)
				yield* queue.send(backfillJob(installation, repository, newBranch, sinceMs))
				yield* Effect.logInfo("[VCS] Tracked branch retargeted to default after deletion").pipe(
					Effect.annotateLogs({
						provider: installation.provider,
						externalRepoId: repository.externalRepoId,
						newBranch,
					}),
				)
			})

			/**
			 * A repository the provider permanently refuses (DMCA/legal block). TERMINAL:
			 * the job drains here so the queue never redelivers it — a single blocked repo
			 * was costing ~12 retries per scheduled run, every 12h, indefinitely. The block
			 * is recorded on the repo row (`sync_status = "error"` + `last_sync_error`), the
			 * span stays Ok with `error.type`, and the operator sees a Warn log.
			 */
			const drainBlockedRepository = (
				installation: VcsInstallation,
				repository: VcsRepo,
				error: VcsRepositoryBlockedError,
				scope: "commits" | "branches",
			) =>
				Effect.annotateCurrentSpan({
					[`vcs.${scope}.outcome`]: "skipped",
					[`vcs.${scope}.reason`]: "repository_blocked",
					"error.type": "vcs_repository_blocked",
					...(error.status !== undefined
						? { "http.response.status_code": error.status }
						: undefined),
				}).pipe(
					Effect.andThen(
						repo.markRepoSyncError(repository.id, error.message, ANY_REPO_SYNC_STATUS),
					),
					Effect.andThen(
						Effect.logWarning("[VCS] Repository blocked by provider — sync disabled").pipe(
							Effect.annotateLogs({
								provider: installation.provider,
								externalRepoId: repository.externalRepoId,
								status: error.status,
								"error.message": error.message,
							}),
						),
					),
				)

			const syncCommits = (
				provider: VcsProviderClient,
				installation: VcsInstallation,
				repository: VcsRepo,
				job: SyncCommitsJob,
			) =>
				Effect.gen(function* () {
					// A tracked-branch change wipes the repo's commits and enqueues a fresh
					// backfill, but old-branch jobs survive in the queue (a rate-limited
					// continuation can sit delayed for hours). Drop them — and re-check
					// after the provider fetch below — so a stale job can never repopulate
					// the wiped set, mark it ready, or overwrite the new backfill's status.
					if (job.branch !== trackedBranchOf(repository)) {
						yield* Effect.annotateCurrentSpan({
							"vcs.commits.outcome": "skipped",
							"vcs.commits.reason": "stale_tracked_branch",
						})
						yield* Effect.logInfo(
							"[VCS] Dropping commit sync for a branch no longer tracked",
						).pipe(
							Effect.annotateLogs({
								provider: installation.provider,
								externalRepoId: job.externalRepoId,
								branch: job.branch,
								trackedBranch: trackedBranchOf(repository),
							}),
						)
						return
					}
					// Mark the backfill in progress before the first provider call — the
					// execution path owns every sync_status transition, so this is what the
					// dashboard sees the moment a (re)sync actually starts (e.g. after a
					// tracked-branch change), rather than the enqueue side pre-writing it.
					// Clears any prior error; leaves last_synced_at (last *successful* sync).
					// A continuation never regresses a repo another sync settled; it keeps
					// walking and leaves the status alone.
					yield* repo.updateRepoSyncStatus(repository.id, {
						status: "backfilling",
						from: job.untilMs === undefined ? ANY_REPO_SYNC_STATUS : ["pending", "backfilling"],
						error: null,
					})
					yield* Effect.annotateCurrentSpan({
						"vcs.provider": installation.provider,
						"vcs.repository.id": repository.id,
						"vcs.repository.external_id": job.externalRepoId,
						"vcs.commits.branch": job.branch,
					})
					const now = yield* Clock.currentTimeMillis
					const { commits, next } = yield* provider.fetchCommits(
						installation,
						{
							externalRepoId: job.externalRepoId,
							owner: job.owner,
							name: job.name,
						},
						{
							sinceMs: job.sinceMs,
							branch: job.branch,
							...(!(job.untilMs === undefined) ? { untilMs: job.untilMs } : undefined),
						},
					)

					// Re-read the tracked branch after the provider round-trip: a retarget
					// that committed (wipe + fresh backfill) while we were fetching must
					// invalidate this walk before it writes, or old-branch commits reappear
					// in the freshly reset repo. `None` covers a concurrent purge.
					const current = yield* repo.getRepositoryById(repository.orgId, repository.id)
					if (Option.isNone(current) || trackedBranchOf(current.value) !== job.branch) {
						yield* Effect.annotateCurrentSpan({
							"vcs.commits.outcome": "skipped",
							"vcs.commits.reason": "tracked_branch_changed_mid_fetch",
						})
						return
					}

					// Commits belong to the repo (no branch link), and the repo's commit set
					// is reset up front whenever the tracked branch changes — so a walk just
					// upserts. A force-push re-walk also only upserts: old (rebased-away) SHAs
					// stay for trace attribution.
					yield* repo.upsertCommits(repository, commits)
					yield* Effect.annotateCurrentSpan({ "vcs.commits.fetched": commits.length })

					if (!next) {
						yield* repo.updateRepoSyncStatus(repository.id, {
							status: "ready",
							from: ["backfilling"],
							error: null,
							syncedAt: now,
						})
						yield* Effect.annotateCurrentSpan({
							"vcs.commits.outcome": "handled",
							"vcs.commits.reason": "backfill_complete",
						})
						return
					}

					// No-progress guard: a resume run that fetched commits but didn't move
					// the watermark below the boundary (e.g. >100 commits sharing the exact
					// committer-second) would requeue itself forever. Stop and flag instead.
					if (job.untilMs !== undefined && commits.length > 0 && next.untilMs >= job.untilMs) {
						yield* repo.markRepoSyncError(
							repository.id,
							"backfill stalled: commit-date watermark did not advance",
							["backfilling"],
						)
						yield* Effect.annotateCurrentSpan({
							"vcs.commits.outcome": "stalled",
							"vcs.commits.reason": "watermark_did_not_advance",
						})
						yield* Effect.logError("[VCS] VCS backfill stalled — watermark did not advance").pipe(
							Effect.annotateLogs({
								provider: installation.provider,
								externalRepoId: job.externalRepoId,
								untilMs: job.untilMs,
							}),
						)
						return
					}

					// Stall guard: a run that fetched no commits made no progress (rate-limited
					// before page 1 / at the token mint). Count consecutive such runs and stop
					// once they exceed the cap, so a permanently throttled installation can't
					// requeue forever. Any productive run resets the counter.
					const staleAttempts = commits.length > 0 ? 0 : Num.increment(job.staleAttempts ?? 0)
					if (staleAttempts > MAX_BACKFILL_STALL_RETRIES) {
						yield* repo.markRepoSyncError(
							repository.id,
							"backfill stalled: rate-limited before making progress",
							["backfilling"],
						)
						yield* Effect.annotateCurrentSpan({
							"vcs.commits.outcome": "stalled",
							"vcs.commits.reason": "rate_limited_before_progress",
							"vcs.commits.stale_attempts": staleAttempts,
						})
						yield* Effect.logError(
							"[VCS] VCS backfill stalled — rate-limited before any progress",
						).pipe(
							Effect.annotateLogs({
								provider: installation.provider,
								externalRepoId: job.externalRepoId,
								staleAttempts,
							}),
						)
						return
					}

					// Cut short mid-walk → checkpoint status + requeue a continuation that
					// resumes from the watermark. Either the provider throttled us (wait
					// out `retryAfterSeconds`) or we hit the per-invocation page budget
					// (delay 0 → continue now); both bound each invocation's wall-clock
					// under the Queues 15-min limit. A fresh job (not a queue retry) keeps
					// the retry budget for genuine failures.
					yield* repo.updateRepoSyncStatus(repository.id, {
						status: "backfilling",
						from: ["backfilling"],
						error: null,
					})
					yield* queue.send(
						{
							...job,
							untilMs: next.untilMs,
							staleAttempts,
						},
						{ delaySeconds: next.retryAfterSeconds },
					)
					yield* Effect.annotateCurrentSpan({
						"vcs.commits.outcome": "handled",
						"vcs.commits.reason":
							next.reason === "page-budget"
								? "continuation_requeued_page_budget"
								: "continuation_requeued_rate_limited",
						"vcs.commits.stale_attempts": staleAttempts,
					})
					yield* Effect.logInfo(
						next.reason === "page-budget"
							? "[VCS] VCS backfill page budget reached — requeued continuation"
							: "[VCS] VCS backfill rate-limited — requeued continuation",
					).pipe(
						Effect.annotateLogs({
							provider: installation.provider,
							externalRepoId: job.externalRepoId,
							untilMs: next.untilMs,
							reason: next.reason,
							delaySeconds: next.retryAfterSeconds,
							staleAttempts,
						}),
					)
				}).pipe(
					// The provider classifies failures; the orchestrator dispatches on the
					// semantic outcome, never on HTTP status:
					//  - VcsRepoUnavailableError (repo gone) → record on the repo and drain.
					//  - VcsInstallationGoneError → propagates to processMessage (disconnect).
					//  - VcsProviderError (transient) → propagates so the queue retries.
					//  - VcsRepositoryBlockedError (legal block) → terminal, drain (never retried).
					Effect.catchTags({
						"@maple/http/errors/VcsRepositoryBlockedError": (error) =>
							drainBlockedRepository(installation, repository, error, "commits"),
						"@maple/http/errors/VcsRepoUnavailableError": (error) =>
							Effect.annotateCurrentSpan({
								"vcs.commits.outcome": "skipped",
								"vcs.commits.reason": "repository_unavailable",
							}).pipe(
								Effect.andThen(
									repo.markRepoSyncError(
										repository.id,
										error.message,
										ANY_REPO_SYNC_STATUS,
									),
								),
								Effect.flatMap(() =>
									Effect.logWarning("[VCS] Repository unavailable — backfill skipped").pipe(
										Effect.annotateLogs({
											provider: installation.provider,
											externalRepoId: job.externalRepoId,
										}),
									),
								),
							),
					}),
					Effect.withSpan("VcsSyncService.syncCommits"),
				)

			const applyPush = Effect.fn("VcsSyncService.applyPush")(function* (
				installation: VcsInstallation,
				repository: VcsRepo,
				job: PushJob,
			) {
				const tracked = trackedBranchOf(repository)
				yield* Effect.annotateCurrentSpan({
					"vcs.provider": installation.provider,
					"vcs.repository.id": repository.id,
					"vcs.repository.external_id": repository.externalRepoId,
					"vcs.repository.tracked_branch": tracked,
					"vcs.push.branch": job.branch,
					"vcs.push.forced": job.forced,
				})
				// Surface the pushed branch in the picker even if it's not the tracked one
				// (so a user can switch to a freshly-pushed branch without waiting for the
				// next installation-sync). Commit ingestion is gated on the tracked branch.
				yield* repo.getOrCreateBranch(repository, job.branch)
				if (job.branch !== tracked) {
					// Push landed on an untracked branch — surfaced in the picker, no commit ingestion.
					yield* Effect.annotateCurrentSpan({
						"vcs.push.outcome": "skipped",
						"vcs.push.reason": "untracked_branch",
					})
					return
				}
				yield* enqueueScans(installation, [repository.externalRepoId], "push")
				// The tracked branch was pushed. A normal push is best-effort enrichment:
				// upsert its commits onto the repo (the backfill remains authoritative).
				if (!job.forced) {
					yield* repo.upsertCommits(repository, job.commits)
					yield* Effect.annotateCurrentSpan({
						"vcs.push.outcome": "handled",
						"vcs.push.reason": "stored",
						"vcs.push.commit_count": job.commits.length,
					})
					return
				}
				// A force-push rewrote history on the tracked branch. The push payload is
				// unreliable after a rewrite, so re-walk the branch instead — old SHAs stay
				// (kept for trace attribution), new commits are upserted.
				const now = yield* Clock.currentTimeMillis
				yield* queue.send(
					backfillJob(installation, repository, job.branch, Num.subtract(now, BACKFILL_WINDOW_MS)),
				)
				yield* Effect.annotateCurrentSpan({
					"vcs.push.outcome": "handled",
					"vcs.push.reason": "force_push_rewalk_enqueued",
				})
			})

			// Re-list a repo's branches (the picker's list), reconcile deletions, then
			// enqueue a commit backfill for the repo's single tracked branch — refreshed
			// on every installation-sync. If the tracked branch itself vanished upstream,
			// fall back to the default (wipe + resync) instead. This handler deals in
			// branch *names* only; sync-commits walks the commits. Returns the tracked
			// branch's listed head, none when the listing did not show it.
			const syncBranches = (
				provider: VcsProviderClient,
				installation: VcsInstallation,
				repository: VcsRepo,
			) =>
				Effect.gen(function* () {
					const { branches, truncated } = yield* provider.fetchBranches(installation, {
						externalRepoId: repository.externalRepoId,
						owner: repository.owner,
						name: repository.name,
					})
					yield* repo.upsertBranches(repository, branches)
					const remoteNames = new Set(Arr.map(branches, (b) => b.name))
					const deletedNames = yield* repo.reconcileBranchDeletions(repository.id, remoteNames, {
						truncated,
					})
					const tracked = trackedBranchOf(repository)
					// The tracked branch vanished (confirmed by a non-truncated re-list that
					// deleted it): retarget to the default and resync. Never when the tracked
					// branch IS the default — there's nothing better to fall back to.
					const trackedDeleted =
						deletedNames.includes(tracked) && tracked !== repository.defaultBranch
					yield* Effect.annotateCurrentSpan({
						"vcs.provider": installation.provider,
						"vcs.repository.external_id": repository.externalRepoId,
						"vcs.branches.listed": branches.length,
						"vcs.branches.truncated": truncated,
						"vcs.branches.tracked": tracked,
						"vcs.branches.tracked_deleted": trackedDeleted,
					})
					if (trackedDeleted) {
						yield* Effect.annotateCurrentSpan({
							"vcs.branches.outcome": "handled",
							"vcs.branches.reason": "tracked_branch_retargeted_to_default",
						})
						yield* retargetTrackedBranch(installation, repository, repository.defaultBranch)
						return Option.none<KnownHead>()
					}
					const currentTimeMs = yield* Clock.currentTimeMillis
					const sinceMs = Num.subtract(currentTimeMs, BACKFILL_WINDOW_MS)
					yield* queue.send(backfillJob(installation, repository, tracked, sinceMs))
					yield* Effect.annotateCurrentSpan({
						"vcs.repository.id": repository.id,
						"vcs.branches.deleted": deletedNames.length,
						"vcs.branches.outcome": "handled",
						"vcs.branches.reason": "tracked_branch_sync_enqueued",
					})
					return Arr.findFirst(branches, (b) => b.name === tracked).pipe(
						Option.flatMap((b) => decodeCommitSha(b.headSha)),
						Option.map((sha): KnownHead => ({ ref: tracked, sha })),
					)
				}).pipe(
					// A repo-scoped fetch failure drains here (branch sync owns no sync_status —
					// that belongs to the commit backfill). Installation-gone propagates to the
					// disconnect handler in processMessage.
					Effect.catchTags({
						"@maple/http/errors/VcsRepositoryBlockedError": (error) =>
							drainBlockedRepository(installation, repository, error, "branches").pipe(
								Effect.as(Option.none<KnownHead>()),
							),
						"@maple/http/errors/VcsRepoUnavailableError": () =>
							Effect.annotateCurrentSpan({
								"vcs.branches.outcome": "skipped",
								"vcs.branches.reason": "repository_unavailable",
							}).pipe(
								Effect.andThen(
									Effect.logWarning(
										"[VCS] Repository unavailable — branch sync skipped",
									).pipe(
										Effect.annotateLogs({
											provider: installation.provider,
											externalRepoId: repository.externalRepoId,
										}),
									),
								),
								Effect.as(Option.none<KnownHead>()),
							),
					}),
					Effect.withSpan("VcsSyncService.syncBranches"),
				)

			// A branch create/delete webhook: mutate the branch table directly (no provider
			// call). Creating a branch just surfaces it in the picker. Deleting one drops
			// its picker row; if it was the repo's tracked branch, fall back to the default
			// (wipe + resync) — unless the tracked branch IS the default, which GitHub
			// renames rather than deletes (the next installation-sync reconciles that).
			const applyBranchEvent = Effect.fn("VcsSyncService.applyBranchEvent")(function* (
				installation: VcsInstallation,
				repository: VcsRepo,
				job: BranchEventJob,
			) {
				yield* Effect.annotateCurrentSpan({
					"vcs.provider": installation.provider,
					"vcs.repository.id": repository.id,
					"vcs.repository.external_id": repository.externalRepoId,
					"vcs.branch_event.action": job.action,
					"vcs.branch_event.branch": job.branch,
				})
				if (job.action === "created") {
					yield* repo.getOrCreateBranch(repository, job.branch)
					yield* Effect.annotateCurrentSpan({
						"vcs.branch_event.outcome": "handled",
						"vcs.branch_event.reason": "branch_upserted",
					})
					return
				}
				const deleted = yield* repo.deleteBranch(repository.id, job.branch)
				if (
					deleted &&
					job.branch === trackedBranchOf(repository) &&
					job.branch !== repository.defaultBranch
				) {
					yield* Effect.annotateCurrentSpan({
						"vcs.branch_event.outcome": "handled",
						"vcs.branch_event.reason": "tracked_branch_retargeted_to_default_after_deletion",
					})
					yield* retargetTrackedBranch(installation, repository, repository.defaultBranch)
					return
				}
				yield* Effect.annotateCurrentSpan({
					"vcs.branch_event.outcome": "handled",
					"vcs.branch_event.reason": deleted ? "branch_deleted" : "branch_absent",
				})
			})

			// Single gate for "should the engine act on this installation?" — rule lives in
			// isInstallationProcessable. Suspended/disconnected installations are skipped.
			const ensureProcessable = Effect.fn("VcsSyncService.ensureProcessable")(function* (
				installation: VcsInstallation,
				kind: VcsSyncJob["kind"],
			) {
				const processable = isInstallationProcessable(installation)
				yield* Effect.annotateCurrentSpan({
					"vcs.installation.status": installation.status,
					"vcs.installation.processable": processable,
				})
				if (!processable) {
					yield* Effect.annotateCurrentSpan({
						"vcs.process.outcome": "skipped",
						"vcs.process.reason": "installation_not_processable",
					})
					yield* Effect.logInfo("[VCS] Skipping VCS job: installation not processable").pipe(
						Effect.annotateLogs({
							provider: installation.provider,
							externalInstallationId: installation.externalInstallationId,
							status: installation.status,
							kind,
						}),
					)
				}
				return processable
			})

			// Resolve the repo a data job targets (external repo id → entity), applying the
			// two drop rules every data job shares — logging + annotating each so the drop is
			// traceable. A `None` result means "drop this job":
			//  - unknown repo (no local row): nothing to attach to.
			//  - soft-removed repo: paused until access is re-granted (which flips it active).
			const resolveRepositoryForJob = Effect.fn("VcsSyncService.resolveRepositoryForJob")(function* (
				installation: VcsInstallation,
				job:
					| PushJob
					| SyncCommitsJob
					| SyncBranchesJob
					| BranchEventJob
					| DependencyScanJob
					| RepoScanJob,
			) {
				const repositoryOpt = yield* repo.resolveRepository(
					installation.orgId,
					job.provider,
					job.externalRepoId,
				)
				if (Option.isNone(repositoryOpt)) {
					yield* Effect.annotateCurrentSpan({
						"vcs.repository.outcome": "dropped",
						"vcs.repository.reason": "unknown_repository",
					})
					yield* Effect.logInfo("[VCS] Dropping VCS job for unknown repository").pipe(
						Effect.annotateLogs({
							provider: job.provider,
							externalRepoId: job.externalRepoId,
							kind: job.kind,
						}),
					)
					return Option.none<VcsRepo>()
				}
				if (repositoryOpt.value.status === "removed") {
					yield* Effect.annotateCurrentSpan({
						"vcs.repository.id": repositoryOpt.value.id,
						"vcs.repository.skipped": true,
						"vcs.repository.outcome": "skipped",
						"vcs.repository.reason": "repository_removed",
					})
					yield* Effect.logInfo("[VCS] Skipping VCS job: repository removed").pipe(
						Effect.annotateLogs({
							provider: job.provider,
							externalRepoId: job.externalRepoId,
							kind: job.kind,
						}),
					)
					return Option.none<VcsRepo>()
				}
				yield* Effect.annotateCurrentSpan({ "vcs.repository.id": repositoryOpt.value.id })
				return repositoryOpt
			})

			// Each owns its own decision-making (the gate, repo resolution, and any
			// reason-specific branching); processMessage only resolves the installation
			// and dispatches by kind.

			const handleInstallationSync = Effect.fn("VcsSyncService.handleInstallationSync")(
				function* (
					provider: VcsProviderClient,
					installation: VcsInstallation,
					job: InstallationSyncJob,
					startedAt: number,
				) {
					yield* Effect.annotateCurrentSpan({
						"vcs.installation.sync_reason": job.reason,
						"vcs.installation.id": installation.id,
						"vcs.installation.external_id": installation.externalInstallationId,
						"vcs.provider": installation.provider,
					})
					// Status-transition reasons change the gate's answer for subsequent jobs
					// rather than processing data themselves.
					// A job enqueued before events carried a time counts as starting now, the same
					// time its own `gone` verdict would carry.
					const eventAt = job.eventAt ?? startedAt
					if (job.reason === "suspend" || job.reason === "deleted") {
						const result = yield* repo.transitionInstallationStatus(
							installation.id,
							job.reason,
							eventAt,
						)
						yield* Effect.annotateCurrentSpan({
							"vcs.installation.transition": Option.match(result, {
								onNone: () => "missing",
								onSome: (r) => (r.applied ? r.status : "stale_ignored"),
							}),
							"vcs.installation_sync.outcome": "handled",
							"vcs.installation_sync.reason": job.reason,
						})
						return
					}
					let active = installation
					// Reasons that represent a (re)connection or provider re-enable restore the
					// installation to active before the gate, so the sync proceeds. This is what
					// makes the dashboard's reconnect flow actually revive a previously
					// disconnected/suspended row: completeConnect re-enqueues "created"/"updated"
					// for the same external id, and upsertInstallation leaves status untouched on
					// conflict (status is owned here) — so without this it would stay disconnected
					// and the gate below would drop the sync. Idempotent for a fresh install
					// (already active). A bare data refresh (scheduled / repositories_*) must NOT
					// reactivate: a stray webhook can't silently revive an integration the user
					// removed on GitHub.
					const reactivates =
						job.reason === "unsuspend" || job.reason === "created" || job.reason === "updated"
					if (reactivates) {
						// Always recorded, even when already active, so an older suspend/deleted stays stale.
						const result = yield* repo.transitionInstallationStatus(
							installation.id,
							job.reason,
							eventAt,
						)
						if (Option.isSome(result)) {
							const { status, suspendedAt, applied } = result.value
							active = new VcsInstallation({ ...installation, status, suspendedAt })
							yield* Effect.annotateCurrentSpan({
								"vcs.installation.transition": applied ? status : "stale_ignored",
							})
						}
					}

					if (!(yield* ensureProcessable(active, job.kind))) {
						// A newer suspend/delete superseded this connect: settle its discovery so the
						// dashboard offers a reconnect instead of waiting forever.
						if (job.requestId !== undefined) {
							yield* repo.finishRepositoryDiscovery(installation.id, {
								_tag: "Failed",
								requestId: job.requestId,
								message:
									"The GitHub installation is no longer available. Reconnect to retry.",
							})
						}
						yield* Effect.annotateCurrentSpan({
							"vcs.installation_sync.outcome": "skipped",
							"vcs.installation_sync.reason": "installation_not_processable",
						})
						return
					}

					// A newly-created installation gives the org a clean single-installation
					// slate: hard-delete every *other* installation (and its repos/commits) for
					// the same org + provider. A user can remove the old GitHub installation on
					// GitHub's side without Maple ever receiving the `installation.deleted` webhook
					// (delivery isn't guaranteed), stranding a stale "active" row — which would
					// otherwise leave the org with several active installations, a state the
					// dashboard (one active installation per org) does not support. Purge (not just
					// suspend) so nothing lingers. Idempotent: a duplicate "created" — the GitHub
					// webhook and the dashboard callback each enqueue one — finds no siblings left.
					// "updated" (a reconnect) runs the same purge; it just finds nothing to remove.
					if (job.reason === "created" || job.reason === "updated") {
						// Strictly-older siblings only: "supersedes" must be a strict order,
						// or two concurrent created/updated jobs for different installations
						// could each observe the other and mutually purge both. The newest
						// installation wins; the older job finds nothing to remove, and its
						// later writes no-op against the purged row (the repo layer gates
						// child upserts on a live parent).
						const siblings = yield* repo.listInstallationsByOrg(active.orgId)
						const superseded = Arr.filter(
							siblings,
							(other) =>
								other.provider === active.provider &&
								other.id !== active.id &&
								(other.createdAt < active.createdAt ||
									(other.createdAt === active.createdAt && other.id < active.id)),
						)
						if (superseded.length > 0) {
							yield* Effect.forEach(
								superseded,
								(other) => repo.purgeInstallation(active.orgId, other.id),
								{
									discard: true,
								},
							)
							yield* Effect.annotateCurrentSpan({
								"vcs.installation.superseded": superseded.length,
							})
							yield* Effect.logInfo(
								"[VCS] Purged superseded VCS installations after new install",
							).pipe(
								Effect.annotateLogs({
									provider: active.provider,
									externalInstallationId: active.externalInstallationId,
									orgId: active.orgId,
									superseded: superseded.length,
								}),
							)
						}
					}

					const repos = yield* provider.fetchRepositories(active)
					yield* repo.upsertRepositories(installation, repos)
					yield* Effect.annotateCurrentSpan({ "vcs.repositories.reconciled": repos.length })

					// Reconcile removals: soft-delete local repos no longer visible
					// upstream. The row and its synced commits are kept (a re-grant
					// reactivates via upsertRepositories); the "removed" status pauses
					// any further event processing for them. A user must explicitly
					// purge to drop the data. The periodic "scheduled" reconcile runs
					// this too, so it catches a `repositories_removed` webhook we missed.
					if (job.reason === "repositories_removed" || job.reason === "scheduled") {
						const remoteIds = new Set(Arr.map(repos, (r) => r.externalRepoId))
						const local = yield* repo.listRepositoriesByInstallation(installation.id, "active")
						yield* Effect.forEach(
							Arr.filter(local, (r) => !remoteIds.has(r.externalRepoId)),
							(r) => repo.markRepositoryRemoved(r.id),
							{ discard: true },
						)
					}

					// Per repo: sync its branch list (names only); sync-branches then enqueues
					// the commit backfill, keeping all commit-sync enqueuing in one place.
					yield* queue.sendBatch(
						Arr.map(repos, (r): VcsSyncJob => ({
							kind: "sync-branches",
							provider: installation.provider,
							externalInstallationId: installation.externalInstallationId,
							externalRepoId: r.externalRepoId,
							owner: r.owner,
							name: r.name,
							scanDependencies: scanSink !== undefined,
						})),
					)
					// sync-branches enqueues the dependency scan with the head it lists.
					yield* enqueueScans(
						installation,
						Arr.map(repos, (r) => r.externalRepoId),
						"schedule",
						{ dependencyScan: false },
					)
					if (job.requestId !== undefined) {
						yield* repo.finishRepositoryDiscovery(installation.id, {
							_tag: "Complete",
							requestId: job.requestId,
						})
					}
					yield* Effect.annotateCurrentSpan({
						"vcs.installation_sync.outcome": "handled",
						"vcs.installation_sync.reason": job.reason,
					})
				},
				// The repository *listing* is installation-scoped, so a legal block there is
				// not attributable to one repo row — there is nothing to mark. It is still
				// terminal: drain rather than let the queue retry it forever.
				(effect, _provider, installation, job) =>
					Effect.catchTag(effect, "@maple/http/errors/VcsRepositoryBlockedError", (error) =>
						Effect.gen(function* () {
							if (job.requestId !== undefined) {
								yield* repo.finishRepositoryDiscovery(installation.id, {
									_tag: "Failed",
									requestId: job.requestId,
									message: error.message,
								})
							}
							yield* Effect.annotateCurrentSpan({
								"vcs.installation_sync.outcome": "skipped",
								"vcs.installation_sync.reason": "repository_blocked",
								"error.type": "vcs_repository_blocked",
							}).pipe(
								Effect.andThen(
									Effect.logWarning(
										"[VCS] Provider blocked the repository listing — installation sync skipped",
									).pipe(Effect.annotateLogs({ "error.message": error.message })),
								),
							)
						}),
					),
			)

			const handleSyncCommits = Effect.fn("VcsSyncService.handleSyncCommits")(function* (
				provider: VcsProviderClient,
				installation: VcsInstallation,
				job: SyncCommitsJob,
			) {
				if (!(yield* ensureProcessable(installation, job.kind))) return
				const repositoryOpt = yield* resolveRepositoryForJob(installation, job)
				if (Option.isNone(repositoryOpt)) return
				yield* syncCommits(provider, installation, repositoryOpt.value, job)
			})

			const handleSyncBranches = Effect.fn("VcsSyncService.handleSyncBranches")(function* (
				provider: VcsProviderClient,
				installation: VcsInstallation,
				job: SyncBranchesJob,
			) {
				if (!(yield* ensureProcessable(installation, job.kind))) return
				const repositoryOpt = yield* resolveRepositoryForJob(installation, job)
				if (Option.isNone(repositoryOpt)) return
				if (job.scanDependencies !== true || scanSink === undefined) {
					yield* syncBranches(provider, installation, repositoryOpt.value)
					return
				}
				// The scheduled dependency scan runs after the listing, reusing its head. A listing
				// that fails still gets a scan, which then looks the head up itself. That fallback is
				// best-effort, so the listing's own error (e.g. installation gone) still reaches the caller.
				const head = yield* syncBranches(provider, installation, repositoryOpt.value).pipe(
					Effect.tapError(() =>
						enqueueScheduledDependencyScan(installation, job.externalRepoId, Option.none()).pipe(
							Effect.catch((error) =>
								Effect.logWarning("[VCS] Fallback dependency scan enqueue failed").pipe(
									Effect.annotateLogs({
										"vcs.repository.external_id": job.externalRepoId,
										error: error.message,
									}),
								),
							),
						),
					),
				)
				yield* enqueueScheduledDependencyScan(installation, job.externalRepoId, head)
			})

			const handlePush = Effect.fn("VcsSyncService.handlePush")(function* (
				installation: VcsInstallation,
				job: PushJob,
			) {
				if (!(yield* ensureProcessable(installation, job.kind))) return
				const repositoryOpt = yield* resolveRepositoryForJob(installation, job)
				if (Option.isNone(repositoryOpt)) return
				yield* applyPush(installation, repositoryOpt.value, job)
			})

			const handleDependencyScan = Effect.fn("VcsSyncService.handleDependencyScan")(function* (
				installation: VcsInstallation,
				job: DependencyScanJob,
			) {
				yield* Effect.annotateCurrentSpan({
					"vcs.repository.external_id": job.externalRepoId,
					"maple.depscan.trigger": job.trigger,
					"maple.depscan.forwarded": scanSink !== undefined,
				})
				if (scanSink === undefined || !(yield* ensureProcessable(installation, job.kind))) return
				const repositoryOpt = yield* resolveRepositoryForJob(installation, job)
				if (Option.isNone(repositoryOpt)) return
				yield* scanSink.onScanRequested(installation, repositoryOpt.value, job)
			})

			const handleRepoScan = Effect.fn("VcsSyncService.handleRepoScan")(function* (
				installation: VcsInstallation,
				job: RepoScanJob,
			) {
				yield* Effect.annotateCurrentSpan({
					"vcs.repository.external_id": job.externalRepoId,
					"maple.repo_scan.trigger": job.trigger,
					"maple.repo_scan.forwarded": repoScanSink !== undefined,
				})
				if (repoScanSink === undefined || !(yield* ensureProcessable(installation, job.kind))) return
				const repositoryOpt = yield* resolveRepositoryForJob(installation, job)
				if (Option.isNone(repositoryOpt)) return
				yield* repoScanSink.onScanRequested(installation, repositoryOpt.value, job)
			})

			const handleBranchEvent = Effect.fn("VcsSyncService.handleBranchEvent")(function* (
				installation: VcsInstallation,
				job: BranchEventJob,
			) {
				if (!(yield* ensureProcessable(installation, job.kind))) return
				const repositoryOpt = yield* resolveRepositoryForJob(installation, job)
				if (Option.isNone(repositoryOpt)) return
				yield* applyBranchEvent(installation, repositoryOpt.value, job)
			})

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

			// CI runs and jobs touch no VCS table: they resolve the org and go to the sink, which turns
			// them into spans. Not behind `ensureProcessable`, since CI traces need no synced commits.
			// An org that turned CI traces off drops them here, before any span is built.
			const forwardsWorkflows = (installation: VcsInstallation) =>
				workflowSink !== undefined && installation.ciTracesEnabled
			const handleWorkflowRun = Effect.fn("VcsSyncService.handleWorkflowRun")(function* (
				installation: VcsInstallation,
				job: WorkflowRunJob,
			) {
				yield* Effect.annotateCurrentSpan({
					"vcs.repository.external_id": job.externalRepoId,
					"cicd.pipeline.run.id": job.runId,
					"vcs.workflow.forwarded": forwardsWorkflows(installation),
				})
				if (workflowSink !== undefined && installation.ciTracesEnabled)
					yield* workflowSink.onWorkflowRun(installation.orgId, job)
			})

			const workflowRepoRef = (job: WorkflowJobJob): VcsRepositoryRef | undefined => {
				const found = Str.indexOf("/")(job.repoFullName)
				if (Option.isNone(found)) return undefined
				const slash = found.value
				return {
					externalRepoId: job.externalRepoId,
					owner: Str.slice(0, slash)(job.repoFullName),
					name: Str.slice(Num.increment(slash))(job.repoFullName),
				}
			}

			// A failed job's annotations say why it failed. Best effort: a job whose annotations
			// cannot be read still becomes spans, just without the reason.
			const workflowJobAnnotations = (
				provider: VcsProviderClient,
				installation: VcsInstallation,
				job: WorkflowJobJob,
			) => {
				const ref = workflowRepoRef(job)
				if (!WORKFLOW_FAILED_CONCLUSIONS.has(job.conclusion ?? "") || ref === undefined)
					return Effect.succeed<ReadonlyArray<WorkflowJobAnnotation>>([])
				return provider.fetchWorkflowJobAnnotations(installation, ref, job.jobId).pipe(
					// Rate-limit backoff can wait inline; the reason is not worth holding the job's spans.
					Effect.timeoutOrElse({
						duration: WORKFLOW_ANNOTATIONS_BUDGET,
						orElse: () =>
							Effect.annotateCurrentSpan({
								"vcs.workflow.annotations_error": "timed out",
							}).pipe(Effect.as<ReadonlyArray<WorkflowJobAnnotation>>([])),
					}),
					Effect.tap((annotations) =>
						Effect.annotateCurrentSpan({
							"vcs.workflow.annotation_count": annotations.length,
						}),
					),
					Effect.catchCause((cause) =>
						Effect.annotateCurrentSpan({
							"vcs.workflow.annotations_error": summarizeCause(cause),
						}).pipe(Effect.as<ReadonlyArray<WorkflowJobAnnotation>>([])),
					),
				)
			}

			const handleWorkflowJob = Effect.fn("VcsSyncService.handleWorkflowJob")(function* (
				provider: VcsProviderClient,
				installation: VcsInstallation,
				job: WorkflowJobJob,
			) {
				yield* Effect.annotateCurrentSpan({
					"vcs.repository.external_id": job.externalRepoId,
					"cicd.pipeline.run.id": job.runId,
					"cicd.pipeline.task.run.id": job.jobId,
					"vcs.workflow.forwarded": forwardsWorkflows(installation),
				})
				if (workflowSink === undefined || !installation.ciTracesEnabled) return
				const annotations = yield* workflowJobAnnotations(provider, installation, job)
				yield* workflowSink.onWorkflowJob(installation.orgId, job, annotations)
				// Logs ride on the spans just written. A job with no step that ran has nothing worth
				// reading, and GitHub may have no log for it at all.
				const ref = workflowRepoRef(job)
				yield* Effect.annotateCurrentSpan({ "vcs.workflow.log_forwarded": false })
				if (job.steps.length === 0 || ref === undefined) return
				// One budget for the permission check and the log: a throttled token mint waits inline,
				// and must not hold the rest of the batch any longer than a slow log would.
				yield* Effect.gen(function* () {
					// An installation without access to logs would 403 on every download, so skip it.
					const canRead = yield* provider
						.canReadWorkflowLogs(installation)
						.pipe(Effect.orElseSucceed(() => true))
					if (!canRead)
						return yield* Effect.annotateCurrentSpan({
							"vcs.workflow.log_error": "installation has not granted actions: read",
						})
					yield* Effect.annotateCurrentSpan({ "vcs.workflow.log_forwarded": true })
					yield* workflowSink.onWorkflowJobLog(
						installation.orgId,
						job,
						provider.streamWorkflowJobLog(installation, ref, job.jobId),
					)
				}).pipe(
					Effect.timeoutOrElse({
						duration: WORKFLOW_LOG_BUDGET,
						orElse: () => Effect.annotateCurrentSpan({ "vcs.workflow.log_error": "timed out" }),
					}),
				)
			})

			// A force push to a branch whose pull request someone else opened becomes
			// `push.forced.non_author`, naming it. A pull request merged or closed since the push still
			// counts. A failed or slow lookup keeps `push.forced`, which every force push detection matches.
			const attributeForcePush = Effect.fn("VcsSyncService.attributeForcePush")(function* (
				provider: VcsProviderClient,
				installation: VcsInstallation,
				job: AuditEventJob,
			) {
				const pusher =
					job.event.actor.name === undefined ? undefined : Str.toLowerCase(job.event.actor.name)
				if (job.forcedBranch === undefined || pusher === undefined) return job.event
				const { repository, branch } = job.forcedBranch
				const pulls = yield* provider
					.fetchPullRequests(installation, repository, {
						limit: 10,
						head: `${repository.owner}:${branch}`,
						state: "all",
					})
					.pipe(
						Effect.timeout(FORCE_PUSH_LOOKUP_BUDGET),
						Effect.tapError((error) =>
							Effect.logWarning(
								"[VCS] Force push left unattributed: pull request lookup failed",
							).pipe(Effect.annotateLogs({ "vcs.error": error._tag })),
						),
						Effect.option,
					)
				const foreign = Option.flatMap(pulls, (found) =>
					Arr.findFirst(
						found,
						(pr) =>
							pr.authorLogin !== null &&
							Str.toLowerCase(pr.authorLogin) !== pusher &&
							// Open at the push: still open, or merged since. A closed one has no reliable close time.
							(pr.state === "open" ||
								(pr.mergedAtMs !== null && pr.mergedAtMs >= job.event.occurredAtMs)),
					),
				)
				yield* Effect.annotateCurrentSpan({
					"vcs.audit.pull_lookup": Option.isSome(pulls) ? "ok" : "failed",
					"vcs.audit.non_author": Option.isSome(foreign),
				})
				return Option.match(foreign, {
					onNone: () => job.event,
					onSome: (pr) => ({
						...job.event,
						action: "push.forced.non_author",
						target: {
							type: "pull_request",
							id: String(pr.number),
							name: `${repository.owner}/${repository.name}#${pr.number}`,
						},
					}),
				})
			})

			// Not behind `ensureProcessable`: an installation that was just suspended or removed is
			// itself the event, and audit events need no synced data. A failed write fails the job,
			// so the queue retries it; a retry writes the same event id.
			const handleAuditEvent = Effect.fn("VcsSyncService.handleAuditEvent")(function* (
				provider: VcsProviderClient,
				installation: VcsInstallation,
				job: AuditEventJob,
			) {
				// An org that turned the audit log, or this event's category, off for GitHub drops it here.
				const category =
					job.provider === "github" ? githubAuditCategoryOfAction(job.event.action) : Option.none()
				const collected =
					installation.auditLogEnabled &&
					Option.match(category, {
						onNone: () => true,
						onSome: (id) => githubAuditCategoryEnabled(installation.auditCategories, id),
					})
				yield* Effect.annotateCurrentSpan({
					"maple.audit.action": job.event.action,
					"maple.audit.category": Option.getOrElse(category, () => "none"),
					"maple.audit.forwarded": auditSink !== undefined && collected,
				})
				if (auditSink !== undefined && collected) {
					const event = yield* attributeForcePush(provider, installation, job)
					yield* auditSink.onAuditEvent(installation.orgId, event)
				}
			})

			// One repository's refusals since its cursor, written oldest first; the cursor moves past
			// what was written, so a failed write leaves the rest for the next scan.
			const scanRefusedPushes = Effect.fn("VcsSyncService.scanRefusedPushes")(function* (
				provider: VcsProviderClient,
				installation: VcsInstallation,
				target: RuleSuiteScanTarget,
				now: number,
			) {
				if (auditSink === undefined)
					return { status: "read", refused: 0 } satisfies RuleSuiteScanOutcome
				const read = yield* provider
					.fetchRefusedPushes(
						installation,
						{
							externalRepoId: target.externalRepoId,
							owner: target.owner,
							name: target.name,
							fullName: `${target.owner}/${target.name}`,
						},
						{
							sinceMs:
								target.ruleSuitesReadUntil ?? Num.subtract(now, RULE_SUITE_FIRST_READ_MS),
							nowMs: now,
						},
					)
					.pipe(
						Effect.map((found) => ({ _tag: "Read" as const, ...found })),
						Effect.catchTags({
							"@maple/http/errors/VcsRateLimitedError": (error) =>
								Effect.succeed({
									_tag: "RateLimited" as const,
									retryAfterSeconds: error.retryAfterSeconds,
								}),
							"@maple/http/errors/VcsRepoUnavailableError": () =>
								Effect.succeed({ _tag: "Unavailable" as const }),
							"@maple/http/errors/VcsRepositoryBlockedError": () =>
								Effect.succeed({ _tag: "Unavailable" as const }),
							// A 403 is a repository the token cannot see rulesets on; anything else is a failure.
							"@maple/http/errors/VcsProviderError": (error) =>
								error.status === 403
									? Effect.succeed({ _tag: "Unavailable" as const })
									: Effect.logWarning("[VCS] Refused pushes could not be read").pipe(
											Effect.annotateLogs({
												"vcs.repository.id": target.id,
												"vcs.error": error.message,
											}),
											Effect.as({ _tag: "Failed" as const }),
										),
						}),
					)
				if (read._tag === "RateLimited")
					return {
						status: "rate_limited",
						refused: 0,
						retryAfterSeconds: read.retryAfterSeconds,
					} satisfies RuleSuiteScanOutcome
				if (read._tag === "Unavailable")
					return { status: "unavailable", refused: 0 } satisfies RuleSuiteScanOutcome
				if (read._tag === "Failed")
					return { status: "failed", refused: 0 } satisfies RuleSuiteScanOutcome
				if (read.truncated)
					yield* Effect.logWarning(
						"[VCS] More refused pushes than one read takes; the oldest were skipped",
					).pipe(Effect.annotateLogs({ "vcs.repository.id": target.id }))
				// Events go out oldest first, so after a failed write the cursor stops before the first one left.
				const written = yield* Ref.make<{ readonly at: number | undefined; readonly count: number }>({
					at: undefined,
					count: 0,
				})
				const failed = yield* Effect.forEach(
					read.events,
					(event) =>
						auditSink.onAuditEvent(installation.orgId, event).pipe(
							Effect.andThen(
								Ref.update(written, (sofar) => ({
									at: event.occurredAtMs,
									count: Num.increment(sofar.count),
								})),
							),
						),
					{ discard: true },
				).pipe(
					Effect.as(false),
					Effect.catchTag("@maple/http/errors/AuditTrailPersistenceError", () =>
						Effect.succeed(true),
					),
				)
				const done = yield* Ref.get(written)
				// Just before the first refusal not written: one in the same second as the last written
				// one is read again rather than skipped, and the written one collapses on its id.
				const readUntil = failed
					? Option.match(Arr.get(read.events, done.count), {
							onNone: () => done.at,
							onSome: (unwritten) => Num.decrement(unwritten.occurredAtMs),
						})
					: read.newestMs
				if (readUntil !== undefined) yield* repo.advanceRuleSuitesReadUntil(target.id, readUntil)
				if (failed)
					yield* Effect.logError("[VCS] Refused pushes could not be written to the audit log").pipe(
						Effect.annotateLogs({ "vcs.repository.id": target.id }),
					)
				return {
					status: failed ? "failed" : "read",
					refused: done.count,
				} satisfies RuleSuiteScanOutcome
			})

			// The pushes each installation's rulesets refused, a batch of repositories at a time. An
			// installation that never granted Administration: read is skipped whole; a rate limit
			// retries the same batch once GitHub allows it, and the cursors keep what was read.
			const handleRuleSuiteScan = Effect.fn("VcsSyncService.handleRuleSuiteScan")(function* (
				provider: VcsProviderClient,
				installation: VcsInstallation,
				job: RuleSuiteScanJob,
			) {
				if (!(yield* ensureProcessable(installation, job.kind))) return
				const collected =
					auditSink !== undefined &&
					installation.auditLogEnabled &&
					githubAuditCategoryEnabled(installation.auditCategories, "refusedPushes")
				yield* Effect.annotateCurrentSpan({ "vcs.rule_suites.collected": collected })
				if (!collected) return
				const permitted = yield* provider.canReadRuleSuites(installation).pipe(
					Effect.catchTags({
						"@maple/http/errors/VcsRepositoryBlockedError": () => Effect.succeed(false),
						"@maple/http/errors/VcsRepoUnavailableError": () => Effect.succeed(false),
					}),
				)
				yield* Effect.annotateCurrentSpan({ "vcs.rule_suites.permitted": permitted })
				if (!permitted) return
				const targets = yield* repo.listRuleSuiteScanTargets(
					installation.id,
					job.afterRepositoryId,
					RULE_SUITE_SCAN_BATCH,
				)
				const now = yield* Clock.currentTimeMillis
				const outcomes = yield* Effect.forEach(
					targets,
					(target) => scanRefusedPushes(provider, installation, target, now),
					{ concurrency: 4 },
				)
				const count = (status: RuleSuiteScanOutcome["status"]) =>
					Arr.filter(outcomes, (outcome) => outcome.status === status).length
				const retryAfter = Arr.reduce(outcomes, 0, (max, outcome) =>
					Num.ReducerMax.combine(max, outcome.retryAfterSeconds ?? 0),
				)
				const rateLimited = count("rate_limited") > 0
				const last = Arr.last(targets)
				const more = targets.length === RULE_SUITE_SCAN_BATCH && Option.isSome(last)
				yield* Effect.annotateCurrentSpan({
					"vcs.rule_suites.repositories": targets.length,
					"vcs.rule_suites.unavailable": count("unavailable"),
					"vcs.rule_suites.failed": count("failed"),
					"vcs.rule_suites.rate_limited": rateLimited,
					"vcs.rule_suites.refused": Arr.reduce(outcomes, 0, (sum, outcome) =>
						Num.sum(sum, outcome.refused),
					),
					"vcs.rule_suites.continued": more || rateLimited,
				})
				if (rateLimited)
					yield* queue.send(job, { delaySeconds: Num.ReducerMax.combine(retryAfter, 60) })
				else if (more)
					yield* queue.send({
						kind: "rule-suite-scan",
						provider: job.provider,
						externalInstallationId: job.externalInstallationId,
						afterRepositoryId: last.value.id,
					})
			})

			const processMessage = Effect.fn("VcsSyncService.processMessage")(function* (raw: unknown) {
				// A provider "gone" verdict is as old as the calls that produced it, not as the handler.
				const startedAt = yield* Clock.currentTimeMillis
				const jobOpt = yield* decodeJob(raw).pipe(
					Effect.asSome,
					Effect.catch((cause) =>
						Effect.annotateCurrentSpan({
							"vcs.process.outcome": "dropped",
							"vcs.process.reason": "job_undecodable",
						}).pipe(
							Effect.andThen(
								Effect.logWarning("[VCS] Dropping undecodable VCS sync job").pipe(
									Effect.annotateLogs({ error: String(cause) }),
								),
							),
							Effect.as(Option.none<VcsSyncJob>()),
						),
					),
				)
				if (Option.isNone(jobOpt)) return
				const job = jobOpt.value
				yield* Effect.annotateCurrentSpan({
					"vcs.provider": job.provider,
					"vcs.job.kind": job.kind,
					"vcs.installation.external_id": job.externalInstallationId,
				})
				// Correlate back to the originating webhook: webhook-origin jobs carry the
				// provider delivery id, which the webhook receive span also recorded as
				// `vcs.webhook.delivery_id`. Absent on cron/internally-enqueued jobs.
				if ("deliveryId" in job && job.deliveryId !== undefined) {
					yield* Effect.annotateCurrentSpan({ "vcs.webhook.delivery_id": job.deliveryId })
				}

				const installationOpt = yield* repo.resolveInstallation(
					job.provider,
					job.externalInstallationId,
				)
				if (Option.isNone(installationOpt)) {
					// GitHub sends `installation.created` while the connect is still finishing, before
					// the row exists. The audit event waits for it rather than being lost.
					if (
						job.kind === "audit-event" &&
						(job.installationWaits ?? 0) < AUDIT_INSTALLATION_WAITS
					) {
						yield* queue.send(
							{ ...job, installationWaits: Num.increment(job.installationWaits ?? 0) },
							{ delaySeconds: AUDIT_INSTALLATION_WAIT_SECONDS },
						)
						yield* Effect.annotateCurrentSpan({
							"vcs.process.outcome": "requeued",
							"vcs.process.reason": "installation_unknown",
						})
						return
					}
					yield* Effect.annotateCurrentSpan({
						"vcs.process.outcome": "dropped",
						"vcs.process.reason": "installation_unknown",
					})
					// A lost audit event is a gap in the record: an error naming the delivery, so it can be
					// redelivered from the app's Recent Deliveries.
					yield* (job.kind === "audit-event" ? Effect.logError : Effect.logInfo)(
						"[VCS] Dropping VCS job for unknown installation",
					).pipe(
						Effect.annotateLogs({
							provider: job.provider,
							externalInstallationId: job.externalInstallationId,
							kind: job.kind,
							...(job.kind === "audit-event"
								? { deliveryId: job.event.providerEventId }
								: undefined),
						}),
					)
					return
				}
				const installation = installationOpt.value
				yield* Effect.annotateCurrentSpan({ "vcs.installation.id": installation.id })

				const provider = yield* registry.resolve(job.provider)

				yield* Effect.annotateCurrentSpan({
					"vcs.process.outcome": "dispatched",
					"vcs.process.reason": job.kind,
				})

				// Dispatch by kind — each handler owns the gate, repo resolution, and all
				// decision-making for its job. No kind-specific branching lives here.
				const run = Match.value(job).pipe(
					Match.discriminator("kind")("installation-sync", (job) =>
						handleInstallationSync(provider, installation, job, startedAt),
					),
					Match.discriminator("kind")("sync-commits", (job) =>
						handleSyncCommits(provider, installation, job),
					),
					Match.discriminator("kind")("sync-branches", (job) =>
						handleSyncBranches(provider, installation, job),
					),
					Match.discriminator("kind")("push", (job) => handlePush(installation, job)),
					Match.discriminator("kind")("dependency-scan", (job) =>
						handleDependencyScan(installation, job),
					),
					Match.discriminator("kind")("repo-scan", (job) => handleRepoScan(installation, job)),
					Match.discriminator("kind")("branch-event", (job) =>
						handleBranchEvent(installation, job),
					),
					Match.discriminator("kind")("pull-request-event", (job) =>
						handlePullRequestEvent(installation, job),
					),
					Match.discriminator("kind")("pull-request-comment", (job) =>
						handlePullRequestComment(installation, job),
					),
					Match.discriminator("kind")("pull-request-checklist", (job) =>
						handlePullRequestChecklist(installation, job),
					),
					Match.discriminator("kind")("pull-request-ci-approved", (job) =>
						handlePullRequestCiApproved(installation, job),
					),
					Match.discriminator("kind")("workflow-run", (job) =>
						handleWorkflowRun(installation, job),
					),
					Match.discriminator("kind")("workflow-job", (job) =>
						handleWorkflowJob(provider, installation, job),
					),
					Match.discriminator("kind")("rule-suite-scan", (job) =>
						handleRuleSuiteScan(provider, installation, job),
					),
					Match.discriminator("kind")("audit-event", (job) =>
						handleAuditEvent(provider, installation, job),
					),
					Match.exhaustive,
				)

				// The ONE place an installation is disconnected, and only on the provider's
				// authoritative gone signal — never on a raw HTTP status.
				return yield* run.pipe(
					Effect.catchTag("@maple/http/errors/VcsInstallationGoneError", () =>
						Effect.gen(function* () {
							if (job.kind === "installation-sync" && job.requestId !== undefined) {
								yield* repo.finishRepositoryDiscovery(installation.id, {
									_tag: "Failed",
									requestId: job.requestId,
									message:
										"The GitHub installation is no longer available. Reconnect to retry.",
								})
							}
							const result = yield* repo.transitionInstallationStatus(
								installation.id,
								"gone",
								startedAt,
							)
							const transition = Option.match(result, {
								onNone: () => "missing",
								onSome: (r) => (r.applied ? r.status : "stale_ignored"),
							})
							yield* Effect.annotateCurrentSpan({
								"vcs.process.outcome": "handled",
								"vcs.process.reason": "installation_gone",
								"vcs.installation.transition": transition,
							})
							yield* Effect.logWarning(
								transition === "missing"
									? "[VCS] VCS installation reported gone by provider, row no longer exists"
									: transition === "stale_ignored"
										? "[VCS] VCS installation reported gone by provider, ignored as older than its status"
										: "[VCS] VCS installation reported gone by provider, marked disconnected",
							).pipe(
								Effect.annotateLogs({
									provider: installation.provider,
									externalInstallationId: installation.externalInstallationId,
								}),
							)
						}),
					),
				)
			})

			// Called by the queue consumer when a message has run out of retries (about
			// to be dropped — there is no dead-letter queue). For a commit-sync job this
			// records a terminal `error` status so a repo can never get stuck showing
			// "backfilling" after the engine has given up; the periodic installation-sync
			// will later attempt a fresh backfill. Connect jobs instead settle their own
			// repository-discovery request as Failed. Other kinds are a no-op.
			// Total + best-effort: every internal failure is swallowed
			// and logged, since this runs as the consumer's very last step.
			const recordExhaustedFailure = (raw: unknown) =>
				Effect.gen(function* () {
					const jobOpt = yield* decodeJob(raw).pipe(
						Effect.asSome,
						Effect.orElseSucceed(() => Option.none<VcsSyncJob>()),
					)
					// A GitHub delivery stays redeliverable from the app's Recent Deliveries for a few days:
					// the log names it, so a lost audit event can be sent again.
					if (Option.isSome(jobOpt) && jobOpt.value.kind === "audit-event") {
						yield* Effect.annotateCurrentSpan({
							"vcs.exhausted.outcome": "handled",
							"vcs.exhausted.reason": "audit_event_dropped",
						})
						yield* Effect.logError(
							"[VCS] Audit event exhausted retries and was not written",
						).pipe(
							Effect.annotateLogs({
								provider: jobOpt.value.provider,
								externalInstallationId: jobOpt.value.externalInstallationId,
								action: jobOpt.value.event.action,
								deliveryId: jobOpt.value.event.providerEventId,
							}),
						)
						// Without this the replay guard would answer a redelivery with `duplicate`.
						const replayKeys = jobOpt.value.replayKeys
						if (replayKeys !== undefined) {
							yield* webhookDedupe.release(jobOpt.value.provider, replayKeys)
						}
						return
					}
					if (
						Option.isNone(jobOpt) ||
						(jobOpt.value.kind !== "sync-commits" && jobOpt.value.kind !== "installation-sync")
					) {
						yield* Effect.annotateCurrentSpan({
							"vcs.exhausted.outcome": "noop",
							"vcs.exhausted.reason": "not_sync_commits_job",
						})
						return
					}
					const job = jobOpt.value
					yield* Effect.annotateCurrentSpan({
						"vcs.provider": job.provider,
						"vcs.job.kind": job.kind,
					})
					if (job.kind === "sync-commits")
						yield* Effect.annotateCurrentSpan("vcs.repository.external_id", job.externalRepoId)
					const installationOpt = yield* repo.resolveInstallation(
						job.provider,
						job.externalInstallationId,
					)
					if (Option.isNone(installationOpt)) {
						yield* Effect.annotateCurrentSpan({
							"vcs.exhausted.outcome": "noop",
							"vcs.exhausted.reason": "installation_unknown",
						})
						return
					}
					if (job.kind === "installation-sync") {
						if (job.requestId !== undefined) {
							yield* repo.finishRepositoryDiscovery(installationOpt.value.id, {
								_tag: "Failed",
								requestId: job.requestId,
								message: "Repository discovery exhausted its retries. Reconnect to retry.",
							})
						}
						return
					}
					const repositoryOpt = yield* resolveRepositoryForJob(installationOpt.value, job)
					if (Option.isNone(repositoryOpt)) {
						yield* Effect.annotateCurrentSpan({
							"vcs.exhausted.outcome": "noop",
							"vcs.exhausted.reason": "repository_unresolved",
						})
						return
					}
					// An exhausted job for a branch no longer tracked must not flag the NEW
					// branch's backfill as errored — the stale walk it represents is moot.
					if (job.branch !== trackedBranchOf(repositoryOpt.value)) {
						yield* Effect.annotateCurrentSpan({
							"vcs.exhausted.outcome": "noop",
							"vcs.exhausted.reason": "stale_tracked_branch",
						})
						return
					}
					yield* repo.markRepoSyncError(
						repositoryOpt.value.id,
						"backfill failed: exhausted queue retries",
						["pending", "backfilling"],
					)
					yield* Effect.annotateCurrentSpan({
						"vcs.repository.id": repositoryOpt.value.id,
						"vcs.exhausted.outcome": "handled",
						"vcs.exhausted.reason": "repo_marked_errored",
					})
					yield* Effect.logError(
						"[VCS] VCS commit sync exhausted retries — marked repo errored",
					).pipe(
						Effect.annotateLogs({
							provider: job.provider,
							externalRepoId: job.externalRepoId,
						}),
					)
				}).pipe(
					// Annotate + log inside the span, then let the cause through `withSpan` so
					// the span exits Error and this failure reaches error analytics. Swallowing
					// it before the span (the obvious shape) leaves a terminal write failure
					// visible only as a log line. The catch sits OUTSIDE the span so the effect
					// stays total for the consumer, which calls this as its very last step.
					Effect.tapCause((cause) =>
						Effect.annotateCurrentSpan({
							"vcs.exhausted.outcome": "failed",
							"vcs.exhausted.reason": "record_failed",
						}).pipe(
							Effect.andThen(
								Effect.logError("[VCS] Failed to record exhausted VCS sync failure").pipe(
									Effect.annotateLogs({ error: summarizeCause(cause) }),
								),
							),
						),
					),
					Effect.withSpan("VcsSyncService.recordExhaustedFailure"),
					Effect.ignoreCause,
				)

			return { processMessage, recordExhaustedFailure } satisfies VcsSyncServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				VcsSyncQueue.layer,
				VcsProviderRegistry.layer,
				VcsRepository.layer,
				VcsWebhookDedupeService.layer,
			),
		),
	)
}
