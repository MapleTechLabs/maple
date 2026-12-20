import {
	type BranchEventJob,
	isInstallationProcessable,
	type PushJob,
	type SyncCommitsJob,
	type SyncBranchesJob,
	type VcsInstallation,
	type VcsRepo,
	type VcsSyncJob,
	type DependencyScanJob,
	type RepoScanJob,
} from "@maple/domain/http"
import { Effect, type Context, Option } from "effect"
import type { VcsRepository } from "./VcsRepository"

// The repo's single tracked branch, with the default-branch fallback for a
// row whose `trackedBranch` was never set (legacy) — the one place the
// fallback rule lives.
export const trackedBranchOf = (repository: VcsRepo): string =>
	repository.trackedBranch ?? repository.defaultBranch

// Single gate for "should the engine act on this installation?" — rule lives in
// isInstallationProcessable. Suspended/disconnected installations are skipped.
export const ensureProcessable = Effect.fn("VcsSyncService.ensureProcessable")(function* (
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
export const resolveRepositoryForJob = Effect.fn("VcsSyncService.resolveRepositoryForJob")(function* (
	repo: Context.Service.Shape<typeof VcsRepository>,
	installation: VcsInstallation,
	job: PushJob | SyncCommitsJob | SyncBranchesJob | BranchEventJob | DependencyScanJob | RepoScanJob,
) {
	const repositoryOpt = yield* repo.resolveRepository(installation.orgId, job.provider, job.externalRepoId)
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
