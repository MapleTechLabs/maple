import {
	type VcsInstallation,
	type VcsRepositoryRef,
	type WorkflowJobAnnotation,
	type WorkflowJobJob,
	type WorkflowRunJob,
} from "@maple/domain/http"
import { Number as N, Duration, Effect, Context, Option, String as Str } from "effect"
import type { VcsProviderClient } from "./VcsProviderClient"
import { WorkflowEventSink } from "./WorkflowEventSink"
import { nonInterruptCause, summarizeCause } from "@maple/backend-platform/describe-cause"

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

export class VcsWorkflowJobs extends Context.Service<VcsWorkflowJobs>()(
	"@maple/backend/services/vcs/VcsWorkflowJobs",
	{
		make: Effect.gen(function* () {
			const workflowSink = yield* Effect.serviceOption(WorkflowEventSink).pipe(
				Effect.map(Option.getOrUndefined),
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
					name: Str.slice(N.increment(slash))(job.repoFullName),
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
					Effect.catchCauseFilter(nonInterruptCause, (cause) =>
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

			return {
				handleWorkflowRun,
				handleWorkflowJob,
			}
		}),
	},
) {}
