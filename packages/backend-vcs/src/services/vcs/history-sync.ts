import {
	type BranchEventJob,
	type PushJob,
	type SyncCommitsJob,
	type SyncBranchesJob,
	type VcsInstallation,
	type VcsRepo,
	type VcsRepositoryBlockedError,
	type VcsSyncJob,
	GitCommitSha,
} from "@maple/domain/http"
import { Clock, Number as N, Duration, Effect, type Context, Option, Schema, Array as Arr } from "effect"
import type { VcsProviderClient } from "./VcsProviderClient"
import { ANY_REPO_SYNC_STATUS, type VcsRepository } from "./VcsRepository"
import { type VcsSyncQueueApi } from "./VcsSyncQueue"
import { trackedBranchOf, ensureProcessable, resolveRepositoryForJob } from "./sync-targets"
import { type KnownHead, type VcsScanJobs } from "./VcsScanJobs"

const decodeCommitSha = Schema.decodeUnknownOption(GitCommitSha)

// The historical window every branch commit-sync walks — each tracked branch is
// backfilled over the same span. Exported because the dashboard's "track a branch"
// flow (GithubConnectService) enqueues the same jobs.
export const BACKFILL_WINDOW_MS = Duration.toMillis(Duration.days(90))
// How many consecutive continuations may fetch zero commits (rate-limited before
// any progress) before we give up. Bounds a permanently throttled installation:
// a transient limit clears long before this, but a wedged one stops requeuing.
export const MAX_BACKFILL_STALL_RETRIES = 10

export const makeHistorySync = (
	repo: Context.Service.Shape<typeof VcsRepository>,
	queue: VcsSyncQueueApi,
	scans: Context.Service.Shape<typeof VcsScanJobs>,
) => {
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
		const changed = yield* repo.changeTrackedBranch(repository.orgId, repository.id, newBranch, {
			trackedBranch: repository.trackedBranch,
		})
		// Someone picked another branch while the list was being read; their choice has its own backfill.
		if (!changed) {
			yield* Effect.annotateCurrentSpan({ "vcs.branches.retarget_outcome": "superseded" })
			return
		}
		const sinceMs = yield* Effect.map(Clock.currentTimeMillis, N.subtract(BACKFILL_WINDOW_MS))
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
			...Option.match(Option.fromUndefinedOr(error.status), {
				onNone: () => undefined,
				onSome: (status) => ({ "http.response.status_code": status }),
			}),
		}).pipe(
			Effect.andThen(repo.markRepoSyncError(repository.id, error.message, ANY_REPO_SYNC_STATUS)),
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
				yield* Effect.logInfo("[VCS] Dropping commit sync for a branch no longer tracked").pipe(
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
			const stored = yield* repo.upsertCommits(repository, commits, { trackedBranch: job.branch })
			yield* Effect.annotateCurrentSpan({ "vcs.commits.fetched": commits.length })
			// The write itself re-checks the branch under the row lock: the new branch owns the status now.
			if (commits.length > 0 && stored === 0) {
				yield* Effect.annotateCurrentSpan({
					"vcs.commits.outcome": "skipped",
					"vcs.commits.reason": "branch_changed_or_repository_purged",
				})
				return
			}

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
			const staleAttempts = commits.length > 0 ? 0 : N.increment(job.staleAttempts ?? 0)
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
				yield* Effect.logError("[VCS] VCS backfill stalled — rate-limited before any progress").pipe(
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
							repo.markRepoSyncError(repository.id, error.message, ANY_REPO_SYNC_STATUS),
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
		const branch = yield* repo.getOrCreateBranch(repository, job.branch)
		if (Option.isNone(branch)) {
			yield* Effect.annotateCurrentSpan({
				"vcs.push.outcome": "skipped",
				"vcs.push.reason": "repository_purged",
			})
			return
		}
		if (job.branch !== tracked) {
			// Push landed on an untracked branch — surfaced in the picker, no commit ingestion.
			yield* Effect.annotateCurrentSpan({
				"vcs.push.outcome": "skipped",
				"vcs.push.reason": "untracked_branch",
			})
			return
		}
		yield* scans.enqueueScans(installation, [repository.externalRepoId], "push")
		// The tracked branch was pushed. A normal push is best-effort enrichment:
		// upsert its commits onto the repo (the backfill remains authoritative).
		if (!job.forced) {
			// The enqueue above can outlast a branch switch, which wipes the old branch's commits.
			const stored = yield* repo.upsertCommits(repository, job.commits, { trackedBranch: job.branch })
			const superseded = job.commits.length > 0 && stored === 0
			yield* Effect.annotateCurrentSpan({
				"vcs.push.outcome": superseded ? "skipped" : "handled",
				"vcs.push.reason": superseded ? "branch_changed_or_repository_purged" : "stored",
				"vcs.push.commit_count": job.commits.length,
			})
			return
		}
		// A force-push rewrote history on the tracked branch. The push payload is
		// unreliable after a rewrite, so re-walk the branch instead — old SHAs stay
		// (kept for trace attribution), new commits are upserted.
		const now = yield* Clock.currentTimeMillis
		yield* queue.send(
			backfillJob(installation, repository, job.branch, N.subtract(now, BACKFILL_WINDOW_MS)),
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
	const syncBranches = (provider: VcsProviderClient, installation: VcsInstallation, repository: VcsRepo) =>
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
			// The tracked branch is missing from a complete list that has the default:
			// retarget to the default and resync. Read from the list, not from the rows
			// deleted here, since a delete webhook may have dropped the row already.
			const trackedDeleted =
				!truncated && !remoteNames.has(tracked) && remoteNames.has(repository.defaultBranch)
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
			const sinceMs = yield* Effect.map(Clock.currentTimeMillis, N.subtract(BACKFILL_WINDOW_MS))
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
							Effect.logWarning("[VCS] Repository unavailable — branch sync skipped").pipe(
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
			const branch = yield* repo.getOrCreateBranch(repository, job.branch)
			yield* Effect.annotateCurrentSpan({
				"vcs.branch_event.outcome": Option.isSome(branch) ? "handled" : "skipped",
				"vcs.branch_event.reason": Option.isSome(branch) ? "branch_upserted" : "repository_purged",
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

	const handleSyncCommits = Effect.fn("VcsSyncService.handleSyncCommits")(function* (
		provider: VcsProviderClient,
		installation: VcsInstallation,
		job: SyncCommitsJob,
	) {
		if (!(yield* ensureProcessable(installation, job.kind))) return
		const repositoryOpt = yield* resolveRepositoryForJob(repo, installation, job)
		if (Option.isNone(repositoryOpt)) return
		yield* syncCommits(provider, installation, repositoryOpt.value, job)
	})

	const handleSyncBranches = Effect.fn("VcsSyncService.handleSyncBranches")(function* (
		provider: VcsProviderClient,
		installation: VcsInstallation,
		job: SyncBranchesJob,
	) {
		if (!(yield* ensureProcessable(installation, job.kind))) return
		const repositoryOpt = yield* resolveRepositoryForJob(repo, installation, job)
		if (Option.isNone(repositoryOpt)) return
		if (job.scanDependencies !== true || !scans.dependencyScansEnabled) {
			yield* syncBranches(provider, installation, repositoryOpt.value)
			return
		}
		// The scheduled dependency scan runs after the listing, reusing its head. A listing
		// that fails still gets a scan, which then looks the head up itself. That fallback is
		// best-effort, so the listing's own error (e.g. installation gone) still reaches the caller.
		const head = yield* syncBranches(provider, installation, repositoryOpt.value).pipe(
			Effect.tapError(() =>
				scans.enqueueScheduledDependencyScan(installation, job.externalRepoId, Option.none()).pipe(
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
		yield* scans.enqueueScheduledDependencyScan(installation, job.externalRepoId, head)
	})

	const handlePush = Effect.fn("VcsSyncService.handlePush")(function* (
		installation: VcsInstallation,
		job: PushJob,
	) {
		if (!(yield* ensureProcessable(installation, job.kind))) return
		const repositoryOpt = yield* resolveRepositoryForJob(repo, installation, job)
		if (Option.isNone(repositoryOpt)) return
		yield* applyPush(installation, repositoryOpt.value, job)
	})

	const handleBranchEvent = Effect.fn("VcsSyncService.handleBranchEvent")(function* (
		installation: VcsInstallation,
		job: BranchEventJob,
	) {
		if (!(yield* ensureProcessable(installation, job.kind))) return
		const repositoryOpt = yield* resolveRepositoryForJob(repo, installation, job)
		if (Option.isNone(repositoryOpt)) return
		yield* applyBranchEvent(installation, repositoryOpt.value, job)
	})

	return {
		handleSyncCommits,
		handleSyncBranches,
		handlePush,
		handleBranchEvent,
	}
}
