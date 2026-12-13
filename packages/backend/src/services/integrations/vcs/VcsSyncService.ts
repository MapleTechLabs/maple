// BOUNDARY-FILE: This module owns unparsed external values and narrows them before domain use.
import {
	type AuditTrailPersistenceError,
	type UnknownVcsProviderError,
	type VcsProviderError,
	type VcsQueueError,
	type VcsRateLimitedError,
	type VcsRepoDecodeError,
	type VcsRepoPersistenceError,
	type VcsRepoUnavailableError,
	VcsSyncJob,
} from "@maple/domain/http"
import { Clock, Number as N, Effect, Context, Layer, Option, Schema, Match } from "effect"
import { VcsProviderRegistry } from "./VcsProviderRegistry"
import { VcsRepository } from "./VcsRepository"
import { VcsSyncQueue } from "./VcsSyncQueue"
import { VcsWebhookDedupeService } from "./VcsWebhookDedupeService"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { trackedBranchOf, resolveRepositoryForJob } from "./sync-targets"
import { VcsPullRequestJobs } from "./VcsPullRequestJobs"
import { VcsWorkflowJobs } from "./VcsWorkflowJobs"
import { VcsAuditJobs } from "./VcsAuditJobs"
import { VcsScanJobs } from "./VcsScanJobs"
import { makeInstallationSync } from "./installation-sync"
import { makeHistorySync } from "./history-sync"

export { BACKFILL_WINDOW_MS, MAX_BACKFILL_STALL_RETRIES } from "./history-sync"

// Vendor-agnostic sync orchestrator. Decodes a queue message, resolves the
// owning installation (→ orgId + provider auth), then dispatches by job kind:
// fetch via the provider port → persist via the repo. The provider port is the
// only provider-specific surface it touches.

const decodeJob = Schema.decodeUnknownEffect(VcsSyncJob)

/** An audit event for an installation not stored yet waits this many times, this long each. */
const AUDIT_INSTALLATION_WAITS = 5
const AUDIT_INSTALLATION_WAIT_SECONDS = 60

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

			const {
				handlePullRequestEvent,
				handlePullRequestComment,
				handlePullRequestChecklist,
				handlePullRequestCiApproved,
			} = yield* VcsPullRequestJobs.make
			const { handleWorkflowRun, handleWorkflowJob } = yield* VcsWorkflowJobs.make
			const scans = yield* VcsScanJobs.make
			const { handleDependencyScan, handleRepoScan } = scans
			const { handleAuditEvent, handleRuleSuiteScan } = yield* VcsAuditJobs.make
			const handleInstallationSync = makeInstallationSync(repo, queue, scans)
			const { handleSyncCommits, handleSyncBranches, handlePush, handleBranchEvent } = makeHistorySync(
				repo,
				queue,
				scans,
			)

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
							{ ...job, installationWaits: N.increment(job.installationWaits ?? 0) },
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
					const repositoryOpt = yield* resolveRepositoryForJob(repo, installationOpt.value, job)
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
