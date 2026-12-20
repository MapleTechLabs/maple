import { type VcsSyncJob } from "@maple/domain/http"
import { Number as N, Effect, Option, Schema, String as Str, Array as Arr } from "effect"
import { timestampMs } from "@maple/backend-platform/time"
import { GITHUB_PROVIDER as PROVIDER } from "./github-connection"
import { decodeGitShaOption } from "./github-provider-values"
import { parsePayload } from "./github-webhook-payload"

// `workflow_run` / `workflow_job`: CI runs and jobs, mapped only once `completed`. Timestamps
// stay strings here and are parsed by the mapper, which skips an event it cannot place in time.
const WorkflowRunPayload = Schema.Struct({
	action: Schema.String,
	workflow_run: Schema.Struct({
		id: Schema.Number,
		name: Schema.optionalKey(Schema.NullOr(Schema.String)),
		path: Schema.optionalKey(Schema.NullOr(Schema.String)),
		run_number: Schema.Number,
		run_attempt: Schema.optionalKey(Schema.Number),
		event: Schema.String,
		conclusion: Schema.optionalKey(Schema.NullOr(Schema.String)),
		head_branch: Schema.optionalKey(Schema.NullOr(Schema.String)),
		head_sha: Schema.optionalKey(Schema.NullOr(Schema.String)),
		html_url: Schema.String,
		created_at: Schema.String,
		run_started_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
		updated_at: Schema.String,
		actor: Schema.optionalKey(Schema.NullOr(Schema.Struct({ login: Schema.optionalKey(Schema.String) }))),
		triggering_actor: Schema.optionalKey(
			Schema.NullOr(
				Schema.Struct({
					login: Schema.optionalKey(Schema.String),
					type: Schema.optionalKey(Schema.String),
				}),
			),
		),
		head_repository: Schema.optionalKey(
			Schema.NullOr(Schema.Struct({ full_name: Schema.optionalKey(Schema.String) })),
		),
		pull_requests: Schema.optionalKey(Schema.Array(Schema.Struct({ number: Schema.Number }))),
	}),
	repository: Schema.Struct({ id: Schema.Number, full_name: Schema.String }),
	installation: Schema.Struct({ id: Schema.Number }),
})

const WorkflowJobStepPayload = Schema.Struct({
	number: Schema.Number,
	name: Schema.String,
	conclusion: Schema.optionalKey(Schema.NullOr(Schema.String)),
	started_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
	completed_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

const WorkflowJobPayload = Schema.Struct({
	action: Schema.String,
	workflow_job: Schema.Struct({
		id: Schema.Number,
		run_id: Schema.Number,
		run_attempt: Schema.optionalKey(Schema.Number),
		name: Schema.String,
		workflow_name: Schema.optionalKey(Schema.NullOr(Schema.String)),
		conclusion: Schema.optionalKey(Schema.NullOr(Schema.String)),
		head_branch: Schema.optionalKey(Schema.NullOr(Schema.String)),
		head_sha: Schema.optionalKey(Schema.NullOr(Schema.String)),
		html_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
		created_at: Schema.String,
		started_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
		completed_at: Schema.optionalKey(Schema.NullOr(Schema.String)),
		runner_name: Schema.optionalKey(Schema.NullOr(Schema.String)),
		labels: Schema.optionalKey(Schema.Array(Schema.String)),
		steps: Schema.optionalKey(Schema.Array(WorkflowJobStepPayload)),
	}),
	repository: Schema.Struct({ id: Schema.Number, full_name: Schema.String }),
	installation: Schema.Struct({ id: Schema.Number }),
})

// A job's steps ride in one queue message, so their count and names are bounded to stay under
// QUEUE_MESSAGE_LIMIT_BYTES whatever the workflow looks like.
const MAX_WORKFLOW_STEPS = 300
const MAX_WORKFLOW_NAME_LENGTH = 200
const boundName = (name: string) =>
	name.length > MAX_WORKFLOW_NAME_LENGTH ? `${Str.slice(0, MAX_WORKFLOW_NAME_LENGTH)(name)}...` : name

const decodeWorkflowRun = Schema.decodeUnknownEffect(WorkflowRunPayload)
// Run triggers that belong to a pull request, so an approval of one vouches for its author.
const CI_APPROVAL_EVENTS: ReadonlySet<string> = new Set(["pull_request", "pull_request_target"])
const decodeWorkflowJob = Schema.decodeUnknownEffect(WorkflowJobPayload)

/** A GitHub timestamp as epoch ms, or null when absent or unparseable. */
const optionalTimestampMs = (value: string | null | undefined): number | null => {
	if (value === null || value === undefined) return null
	const ms = timestampMs(value)
	return Number.isFinite(ms) ? ms : null
}

const workflowSkip = (reason: string) =>
	Effect.annotateCurrentSpan({
		"vcs.webhook.outcome": "skipped",
		"vcs.webhook.skip_reason": reason,
	}).pipe(Effect.as<ReadonlyArray<VcsSyncJob>>([]))

/**
 * A pull request's run that someone other than its author let go: approving a fork's
 * workflows re-attempts the held run with the approver as `triggering_actor`, and a re-run
 * does the same. A run held for approval completes as `action_required` and is no approval.
 */
const ciApproval = (payload: typeof WorkflowRunPayload.Type): ReadonlyArray<VcsSyncJob> => {
	const run = payload.workflow_run
	if (payload.action !== "in_progress" && payload.action !== "completed") return []
	if (!CI_APPROVAL_EVENTS.has(run.event) || run.conclusion === "action_required") return []
	const approver = run.triggering_actor
	const author = run.actor?.login
	const headSha = Option.getOrUndefined(decodeGitShaOption(run.head_sha))
	const headRepoFullName = run.head_repository?.full_name
	if (
		approver?.login === undefined ||
		approver.type === "Bot" ||
		author === undefined ||
		Str.toLowerCase(approver.login) === Str.toLowerCase(author) ||
		headSha === undefined ||
		!run.head_branch ||
		headRepoFullName === undefined
	)
		return []
	return [
		{
			kind: "pull-request-ci-approved",
			provider: PROVIDER,
			externalInstallationId: String(payload.installation.id),
			externalRepoId: String(payload.repository.id),
			repoFullName: payload.repository.full_name,
			runId: String(run.id),
			headSha,
			headBranch: run.head_branch,
			headRepoFullName,
			approverLogin: approver.login,
			authorLogin: author,
			pullRequestNumbers: Arr.map(run.pull_requests ?? [], (pr) => pr.number),
		},
	]
}

// A finished workflow run becomes the root span of its CI trace.
export const mapWorkflowRun = (raw: unknown) =>
	Effect.gen(function* () {
		const payload = yield* parsePayload("workflow_run", decodeWorkflowRun(raw))
		const run = payload.workflow_run
		yield* Effect.annotateCurrentSpan({
			"vcs.provider.installation_id": String(payload.installation.id),
			"vcs.repository.external_id": String(payload.repository.id),
			"vcs.webhook.action": payload.action,
		})
		const approval = ciApproval(payload)
		yield* Effect.annotateCurrentSpan({ "vcs.workflow.ci_approval": approval.length > 0 })
		if (payload.action !== "completed") {
			if (approval.length === 0) return yield* workflowSkip("workflow_not_completed")
			yield* Effect.annotateCurrentSpan({ "vcs.webhook.outcome": "handled" })
			return approval
		}
		const startedAtMs = optionalTimestampMs(run.run_started_at ?? run.created_at)
		const completedAtMs = optionalTimestampMs(run.updated_at)
		if (startedAtMs === null || completedAtMs === null)
			return yield* workflowSkip("workflow_unparseable_time")
		yield* Effect.annotateCurrentSpan({ "vcs.webhook.outcome": "handled" })
		const job: VcsSyncJob = {
			kind: "workflow-run",
			provider: PROVIDER,
			externalInstallationId: String(payload.installation.id),
			externalRepoId: String(payload.repository.id),
			repoFullName: payload.repository.full_name,
			runId: String(run.id),
			runAttempt: run.run_attempt ?? 1,
			runNumber: run.run_number,
			workflowName: run.name ?? run.path ?? "workflow",
			workflowPath: run.path ?? null,
			triggerEvent: run.event,
			conclusion: run.conclusion ?? null,
			headBranch: run.head_branch ?? null,
			headSha: run.head_sha ?? null,
			actorLogin: run.actor?.login ?? null,
			pullRequestNumbers: Arr.map(run.pull_requests ?? [], (pr) => pr.number),
			url: run.html_url,
			startedAtMs,
			completedAtMs: N.max(startedAtMs, completedAtMs),
		}
		return [job, ...approval]
	})

// A finished job becomes a child span of its run, with a span per step that ran.
export const mapWorkflowJob = (raw: unknown) =>
	Effect.gen(function* () {
		const payload = yield* parsePayload("workflow_job", decodeWorkflowJob(raw))
		const ciJob = payload.workflow_job
		yield* Effect.annotateCurrentSpan({
			"vcs.provider.installation_id": String(payload.installation.id),
			"vcs.repository.external_id": String(payload.repository.id),
			"vcs.webhook.action": payload.action,
		})
		if (payload.action !== "completed") return yield* workflowSkip("workflow_not_completed")
		const queuedAtMs = optionalTimestampMs(ciJob.created_at)
		const completedAtMs = optionalTimestampMs(ciJob.completed_at)
		if (queuedAtMs === null || completedAtMs === null)
			return yield* workflowSkip("workflow_unparseable_time")
		// A job skipped before it reached a runner has no start; it then spans nothing.
		const startedAtMs = optionalTimestampMs(ciJob.started_at) ?? completedAtMs
		// Steps that never ran carry no times and are left out.
		const steps = Arr.flatMap((ciJob.steps ?? []).slice(0, MAX_WORKFLOW_STEPS), (step) => {
			const stepStart = optionalTimestampMs(step.started_at)
			const stepEnd = optionalTimestampMs(step.completed_at)
			return stepStart === null || stepEnd === null
				? []
				: [
						{
							number: step.number,
							name: boundName(step.name),
							conclusion: step.conclusion ?? null,
							startedAtMs: stepStart,
							completedAtMs: N.max(stepStart, stepEnd),
						},
					]
		})
		yield* Effect.annotateCurrentSpan({ "vcs.webhook.outcome": "handled" })
		const job: VcsSyncJob = {
			kind: "workflow-job",
			provider: PROVIDER,
			externalInstallationId: String(payload.installation.id),
			externalRepoId: String(payload.repository.id),
			repoFullName: payload.repository.full_name,
			runId: String(ciJob.run_id),
			runAttempt: ciJob.run_attempt ?? 1,
			jobId: String(ciJob.id),
			name: boundName(ciJob.name),
			workflowName: ciJob.workflow_name ?? null,
			conclusion: ciJob.conclusion ?? null,
			headBranch: ciJob.head_branch ?? null,
			headSha: ciJob.head_sha ?? null,
			runnerName: ciJob.runner_name ?? null,
			labels: ciJob.labels ?? [],
			url: ciJob.html_url ?? "",
			queuedAtMs,
			startedAtMs: N.max(queuedAtMs, startedAtMs),
			completedAtMs: N.max(N.max(queuedAtMs, startedAtMs), completedAtMs),
			steps,
		}
		return [job]
	})
