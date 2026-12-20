import { type InstallationSyncJob, VcsInstallation, type VcsSyncJob } from "@maple/domain/http"
import { Effect, type Context, Option, Array as Arr } from "effect"
import type { VcsProviderClient } from "./VcsProviderClient"
import type { VcsRepository } from "./VcsRepository"
import { type VcsSyncQueueApi } from "./VcsSyncQueue"
import { ensureProcessable } from "./sync-targets"
import type { VcsScanJobs } from "./VcsScanJobs"

export const makeInstallationSync = (
	repo: Context.Service.Shape<typeof VcsRepository>,
	queue: VcsSyncQueueApi,
	scans: Context.Service.Shape<typeof VcsScanJobs>,
) => {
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
				const result = yield* repo.transitionInstallationStatus(installation.id, job.reason, eventAt)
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
				const result = yield* repo.transitionInstallationStatus(installation.id, job.reason, eventAt)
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
						message: "The GitHub installation is no longer available. Reconnect to retry.",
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
					yield* Effect.logInfo("[VCS] Purged superseded VCS installations after new install").pipe(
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
					scanDependencies: scans.dependencyScansEnabled,
				})),
			)
			// sync-branches enqueues the dependency scan with the head it lists.
			yield* scans.enqueueScans(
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

	return handleInstallationSync
}
