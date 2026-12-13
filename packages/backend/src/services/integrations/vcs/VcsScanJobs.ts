import {
	type VcsInstallation,
	type VcsSyncJob,
	type DependencyScanJob,
	type DependencyScanTrigger,
	type RepoScanJob,
} from "@maple/domain/http"
import { Effect, Context, Option, Array as Arr } from "effect"
import { DependencyScanSink, RepoScanSink } from "./PullRequestEventSink"
import { VcsRepository } from "./VcsRepository"
import { VcsSyncQueue } from "./VcsSyncQueue"
import { ensureProcessable, resolveRepositoryForJob } from "./sync-targets"

export type KnownHead = NonNullable<DependencyScanJob["knownHead"]>

export class VcsScanJobs extends Context.Service<VcsScanJobs>()("@maple/backend/services/vcs/VcsScanJobs", {
	make: Effect.gen(function* () {
		const repo = yield* VcsRepository
		const queue = yield* VcsSyncQueue
		const scanSink = yield* Effect.serviceOption(DependencyScanSink).pipe(
			Effect.map(Option.getOrUndefined),
		)
		const repoScanSink = yield* Effect.serviceOption(RepoScanSink).pipe(Effect.map(Option.getOrUndefined))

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
			const repositoryOpt = yield* resolveRepositoryForJob(repo, installation, job)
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
			const repositoryOpt = yield* resolveRepositoryForJob(repo, installation, job)
			if (Option.isNone(repositoryOpt)) return
			yield* repoScanSink.onScanRequested(installation, repositoryOpt.value, job)
		})

		return {
			dependencyScansEnabled: scanSink !== undefined,
			enqueueScans,
			enqueueScheduledDependencyScan,
			handleDependencyScan,
			handleRepoScan,
		}
	}),
}) {}
