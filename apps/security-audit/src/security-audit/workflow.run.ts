/**
 * One security-audit run inside a Cloudflare Workflow. The engine is the skill's parent; here every
 * agent invocation is a durable step keyed by its agent id, so a deploy or an eviction replays the
 * finished agents from their recorded answers and only re-runs the one in flight. Store writes are
 * full replacements and events are idempotent, which is what makes the replayed parent safe.
 *
 * Clocks are read inside steps or the store only: the body replays.
 */
import { BillingCustomerResolver } from "@maple/backend-core/billing/BillingCustomerResolver"
import { aiCreditsUsd } from "@maple/domain/billing"
import { OrgId } from "@maple/domain/http"
import {
	type SandboxError,
	SandboxOutputLimitError,
	SandboxTimeoutError,
} from "@maple/backend-security/sandbox/contract"
import {
	ORG_BUDGET_UNAVAILABLE,
	ORG_NO_AI_CREDITS,
	ORG_SPEND_LIMIT_REACHED,
	securityAuditSpendWindow,
	type SecurityAuditWorkflowPayload,
} from "@maple/domain/security-audit"
import { durableStep, isInstanceLost } from "@maple/backend-platform/durable-step"
import { trackSecurityAuditCharge } from "@maple/backend-core/billing/autumn-tracker"
import { OrgOpenRouterKeyService } from "@maple/backend-core/org/OrgOpenRouterKeyService"
import { ExecutorService } from "@maple/backend-security/sandbox/ExecutorService"
import { RepoSandboxService } from "@maple/backend-security/sandbox/RepoSandboxService"
import { expectedAgentUsd } from "@maple/backend-security/security-audit/audit-budget"
import { securityAuditLimits } from "@maple/backend-security/security-audit/limits"
import { AiCredits, type AiCreditsUnavailable } from "@maple/backend-core/billing/AiCredits"
import {
	failedAttemptAgentId,
	type OrgReservation,
	SecurityAuditStore,
} from "@maple/backend-security/security-audit/SecurityAuditStore"
import {
	type AgentAnswer,
	type AgentInvocation,
	AuditAgents,
	AuditAgentError,
	type AuditAgentsApi,
	AuditBudgetExhaustedError,
	AuditFundsHeldError,
	AuditStore,
	type AuditStoreApi,
	type AuditStoreError,
	changedMatcher,
	type ExecutionPolicy,
	type ExecutionProfile,
	EVERYTHING_CHANGED,
	type PriorRun,
	runAudit,
	withOpenFindings,
} from "@maple/security-audit"
import * as Cloudflare from "@alchemy.run/cloudflare"
import {
	Number as Num,
	Cause,
	Clock,
	type Context,
	Duration,
	Effect,
	Layer,
	Option,
	Predicate,
	Ref,
	Schedule,
	Schema,
	Semaphore,
	Array as Arr,
	String as Str,
} from "effect"
import { HttpClient } from "effect/http"
import {
	layerLlm,
	type LlmSettings,
	loadLlmSettings,
	resolveSecurityAuditDiscoveryFallback,
	resolveSecurityAuditValidationFallback,
	resolveSecurityAuditModel,
	withOrgOpenRouterKey,
} from "@maple/ai-platform/llm"
import { makeAuditAgents } from "./agents"
import { changedPaths } from "./changed-paths"
import { inspectDependencies } from "./dependencies"
import {
	type AuditExecutionApi,
	AuditExecutionError,
	EXECUTION_TOOL_GUIDANCE,
	executableEcosystem,
	executionPolicy,
} from "./execution"
import {
	AuditRepositoryRefusedError,
	parseRepoSize,
	REPO_SIZE_COMMAND,
	refusalReason,
	repoLimitViolations,
	lfsSkippedNote,
} from "./repo-size"
import { formatRepoTree, REPO_TREE_COMMAND } from "./repo-tree"
import { sandboxSource } from "./sandbox-source"
import { AUDIT_TOOL_GUIDANCE, type SourceReaderApi } from "./source"

export class AuditCommitUnresolvedError extends Schema.TaggedError<AuditCommitUnresolvedError>()(
	"@maple/ai/security-audit/CommitUnresolvedError",
	{ message: Schema.String },
) {}

/**
 * A sandbox failure as a step may fail with it. The sandbox's own errors carry values (a Duration,
 * a defect) the step failure encoding rejects, which would make the step terminal and skip retries.
 */
export class AuditSandboxStepError extends Schema.TaggedError<AuditSandboxStepError>()(
	"@maple/ai/security-audit/SandboxStepError",
	{ message: Schema.String, step: Schema.String, sandboxTag: Schema.String },
) {}

const describeSandboxError = (error: SandboxError): string =>
	Schema.is(SandboxTimeoutError)(error)
		? `timed out after ${Duration.toMillis(error.maxWallTime)} ms`
		: Schema.is(SandboxOutputLimitError)(error)
			? `${error.stream} reached ${error.observed} bytes, over its ${error.limit} byte limit`
			: error.message

export const toSandboxStepError =
	(step: string) =>
	(error: SandboxError): AuditSandboxStepError =>
		new AuditSandboxStepError({
			message: Str.slice(0, 1_000)(`${step}: ${describeSandboxError(error)}`),
			step,
			sandboxTag: error._tag,
		})

/** Sandbox reads time out and fail transiently; the parent retries rather than losing a step. */
const STEP_RETRY = { retries: { limit: 3, delay: "10 seconds", backoff: "exponential" } } as const

/**
 * The spend check before each agent reads the billing provider, and a refusal stops the whole run.
 * A billing outage of a few minutes is waited out (about 16 minutes in all) rather than ending it.
 */
const ADMISSION_RETRY = { retries: { limit: 6, delay: "15 seconds", backoff: "exponential" } } as const

/** An agent may run 60 minutes; its step allows that plus a margin, and retries once. */
export const AGENT_STEP = {
	retries: { limit: 1, delay: "30 seconds", backoff: "constant" },
	timeout: "75 minutes",
} as const

/**
 * Each named agent attempt step sets Cloudflare's native retries to 0 so `runAgentStep`'s
 * explicit `agent-retry:*` step is the sole retry (2 attempts total, never 6 + 6 = 12).
 */
const AGENT_ATTEMPT_STEP = {
	retries: { limit: 0, delay: AGENT_STEP.retries.delay, backoff: "constant" },
	timeout: AGENT_STEP.timeout,
} as const

/** A prepare fetches the commit and installs its lockfiles; its wait is 22 minutes, retried once. */
const PREPARE_STEP = {
	retries: { limit: 1, delay: "30 seconds", backoff: "constant" },
	timeout: "30 minutes",
} as const

/** The profile once prepare failed: nothing ran, and why. */
const preparedNothing = (profile: ExecutionProfile, why: string): ExecutionProfile => ({
	...profile,
	mode: "source_only",
	reasons: [
		...profile.reasons,
		`the execution sandbox could not prepare the repository: ${Str.slice(0, 300)(why)}`,
	],
})

interface RepoSizeVerdict {
	readonly violations: ReadonlyArray<string>
	/** The run's note on LFS files it did not read; absent when there were none. */
	readonly lfsNote?: string
}

/** Counting a very large tree takes a while; the sandbox's own ceiling is 120 seconds. */
const REPO_SIZE_TIMEOUT_SECONDS = 120

/** Store writes retried on transient database errors; every write is a replacement or idempotent. */
const STORE_WRITE_RETRY = Schedule.max([Schedule.exponential("500 millis", 2.0), Schedule.recurs(3)])

const retried = (store: AuditStoreApi): AuditStoreApi => ({
	saveMetadata: (m) => Effect.retry(store.saveMetadata(m), STORE_WRITE_RETRY),
	saveArchitecture: (r, md) => Effect.retry(store.saveArchitecture(r, md), STORE_WRITE_RETRY),
	saveLedger: (r, l) => Effect.retry(store.saveLedger(r, l), STORE_WRITE_RETRY),
	saveFindings: (r, f, e) => Effect.retry(store.saveFindings(r, f, e), STORE_WRITE_RETRY),
	saveReports: (r, x) => Effect.retry(store.saveReports(r, x), STORE_WRITE_RETRY),
	recordEvent: (r, e) => Effect.retry(store.recordEvent(r, e), STORE_WRITE_RETRY),
})

const messageOf = (error: unknown): string =>
	Predicate.hasProperty(error, "message") && Predicate.isString(error.message)
		? error.message
		: String(error)

/** Open findings taken over from runs before the prior one; a step's result must stay small. */
const MAX_OPEN_FINDINGS = 50

/**
 * Whether an agent may launch: the store's reservation, or the org's AI credits ran out.
 * `spend_limit_reached` is only ever replayed, from a step an older deploy recorded.
 */
type Admission = OrgReservation | "no_credits" | "spend_limit_reached"

/** The claims a ledger unit answers for. */
const fingerprintsOf = (unit: {
	readonly result_fingerprints: ReadonlyArray<string>
	readonly carried_fingerprint?: string
}): ReadonlyArray<string> =>
	unit.carried_fingerprint === undefined
		? unit.result_fingerprints
		: [...unit.result_fingerprints, unit.carried_fingerprint]

/**
 * What the platform throws into a run whose instance it is moving or restarting. The instance
 * replays afterwards, so the run is not over and its row must stay open for the replay to settle.
 */
const PLATFORM_RESTART =
	/durable object (instance )?is no longer active|durable object reset|caused object to be reset|its code was updated/iu

/**
 * Whether a run's body stopped because the platform moved it, not because the run is over. Only a
 * defect counts: a typed failure with that wording is another Durable Object's (the sandbox's), and
 * nothing replays a run that ended on one.
 */
export const isPlatformRestart = (cause: Cause.Cause<unknown>): boolean =>
	Cause.hasInterruptsOnly(cause) ||
	Arr.some(
		cause.reasons,
		(reason) =>
			Cause.isDieReason(reason) &&
			(isInstanceLost(reason.defect) || PLATFORM_RESTART.test(messageOf(reason.defect))),
	)

/**
 * The store for a body that may be replaying. Its saves are not durable steps, so a replay would write
 * the ledger and findings of its first minutes over the finished ones. Until an agent answers that had
 * not before (`answered`), the latest of each waits; `catchUp` writes them, and ends the replay.
 */
const replaySafe = (store: AuditStoreApi, answered: ReadonlySet<string>) =>
	Effect.gen(function* () {
		const isReplaying = yield* Ref.make(answered.size > 0)
		const waiting = yield* Ref.make(new Map<string, Effect.Effect<void, AuditStoreError>>())
		const permit = yield* Semaphore.make(1)
		const save = (what: "ledger" | "findings", write: Effect.Effect<void, AuditStoreError>) =>
			permit.withPermits(1)(
				Effect.flatMap(Ref.get(isReplaying), (replaying) =>
					replaying ? Ref.update(waiting, (saves) => new Map(saves).set(what, write)) : write,
				),
			)
		const catchUp = permit.withPermits(1)(
			Effect.gen(function* () {
				if (!(yield* Ref.getAndSet(isReplaying, false))) return
				yield* Effect.forEach((yield* Ref.get(waiting)).values(), (write) => write, { discard: true })
			}),
		)
		const safe: AuditStoreApi = {
			...store,
			saveLedger: (runId, ledger) => save("ledger", store.saveLedger(runId, ledger)),
			saveFindings: (runId, findings, estimates) =>
				save("findings", store.saveFindings(runId, findings, estimates)),
			recordEvent: (runId, event) =>
				Effect.andThen(
					store.recordEvent(runId, event),
					event._tag === "Agent" && !answered.has(event.agentId) ? catchUp : Effect.void,
				),
		}
		return { store: safe, catchUp }
	})

/** Durable outcome persisted by an agent attempt step when the attempt fails. */
interface AgentAttemptFailed {
	readonly _tag: "AgentAttemptFailed"
	readonly message: string
	readonly spendUsd: number
}

type AgentAttemptOutcome = AgentAnswer | AgentAttemptFailed

const isAgentAttemptFailed = (outcome: AgentAttemptOutcome): outcome is AgentAttemptFailed =>
	"_tag" in outcome && outcome._tag === "AgentAttemptFailed"

interface FailedAttemptSpend {
	readonly clear: (agentId: string) => Effect.Effect<void>
	readonly take: (agentId: string) => Effect.Effect<number>
	readonly record: (attemptKey: string, costUsd: number) => Effect.Effect<void, AuditStoreError>
}

/**
 * Each invocation a durable step: a replay returns its recorded answer instead of running it again.
 * Before it, `admit` checks the org's monthly spend, reserves the invocation and bills its sandbox fee
 * in its own durable step, so a replay neither reserves nor bills it twice. After it, `charge` records
 * and bills what its models cost, which the next `admit` counts. The run's step context is captured once.
 */
const durableAgents = (
	agents: AuditAgentsApi,
	step: Context.Context<Cloudflare.WorkflowStep>,
	admit: (invocation: AgentInvocation) => Effect.Effect<Admission, AuditStoreError | AiCreditsUnavailable>,
	charge: (agentId: string, costUsd: number) => Effect.Effect<void, AuditStoreError>,
	failedSpend: FailedAttemptSpend,
): AuditAgentsApi => ({
	run: (invocation) => {
		const refused = (message: string, reason: string) =>
			new AuditBudgetExhaustedError({ message, agentId: invocation.agentId, reason })
		const admitted: Effect.Effect<Admission, AuditBudgetExhaustedError> = durableStep(
			`org-budget:${invocation.agentId}`,
			admit(invocation),
			ADMISSION_RETRY,
		).pipe(
			Effect.provide(step),
			// A budget that cannot be read is not a budget with room: the run stops rather than overspend.
			Effect.mapError((error) =>
				refused(
					`the organization's audit spend could not be read: ${messageOf(error)}`,
					ORG_BUDGET_UNAVAILABLE,
				),
			),
			// A step that dies (its timeout, an isolate past its CPU limit) refuses too, as an agent
			// step's death costs that agent: the run settles incomplete instead of staying open.
			Effect.catchDefect((defect) =>
				Effect.fail(
					refused(
						`the organization's audit spend step died: ${Str.slice(0, 600)(Cause.pretty(Cause.die(defect)))}`,
						ORG_BUDGET_UNAVAILABLE,
					),
				),
			),
		)
		const charged = (answer: AgentAnswer) => {
			const costUsd = answer.usage?.costUsd
			if (costUsd === undefined) return Effect.void
			return durableStep(
				`agent-cost:${invocation.agentId}`,
				charge(invocation.agentId, costUsd),
				STEP_RETRY,
			).pipe(
				Effect.provide(step),
				// An unrecorded cost undercounts the org's spend; it must not cost the answer.
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.interrupt
						: Effect.logWarning("Could not record a security audit agent's cost").pipe(
								Effect.annotateLogs({
									agentId: invocation.agentId,
									cause: Cause.pretty(cause),
								}),
							),
				),
			)
		}
		return Effect.flatMap(
			admitted,
			(
				reservation,
			): Effect.Effect<
				AgentAnswer,
				AuditAgentError | AuditBudgetExhaustedError | AuditFundsHeldError
			> => {
				switch (reservation) {
					case "granted":
						return runAgentStep(agents, step, invocation, failedSpend).pipe(Effect.tap(charged))
					case "held":
						return Effect.fail(
							new AuditFundsHeldError({
								message: "the money left is kept for work the run already owes",
								agentId: invocation.agentId,
							}),
						)
					case "spend_limit_reached":
						return Effect.fail(
							refused(
								"the organization's monthly spend limit is reached",
								ORG_SPEND_LIMIT_REACHED,
							),
						)
					case "no_credits":
						return Effect.fail(
							refused("the organization has no AI credits left", ORG_NO_AI_CREDITS),
						)
					case "run_finished":
						return Effect.fail(refused("the run has already finished", "run_finished"))
					default:
						// A step recorded by an older deploy replays a value this one does not know.
						return Effect.fail(
							refused(`unknown admission ${String(reservation)}`, ORG_BUDGET_UNAVAILABLE),
						)
				}
			},
		)
	},
})

const runSingleAttempt = (
	stepName: string,
	agents: AuditAgentsApi,
	step: Context.Context<Cloudflare.WorkflowStep>,
	invocation: AgentInvocation,
	failedSpend: FailedAttemptSpend,
): Effect.Effect<AgentAttemptOutcome> =>
	durableStep(
		stepName,
		Effect.gen(function* () {
			yield* failedSpend.clear(invocation.agentId)
			return yield* agents.run(invocation).pipe(
				Effect.tap(() => failedSpend.clear(invocation.agentId)),
				Effect.catch((error) =>
					failedSpend.take(invocation.agentId).pipe(
						Effect.map((spendUsd): AgentAttemptFailed => ({
							_tag: "AgentAttemptFailed",
							message: messageOf(error),
							spendUsd,
						})),
					),
				),
				Effect.catchDefect((defect) =>
					failedSpend.take(invocation.agentId).pipe(
						Effect.map((spendUsd): AgentAttemptFailed => ({
							_tag: "AgentAttemptFailed",
							message: `agent step died: ${Str.slice(0, 600)(Cause.pretty(Cause.die(defect)))}`,
							spendUsd,
						})),
					),
				),
			)
		}),
		AGENT_ATTEMPT_STEP,
	).pipe(
		Effect.provide(step),
		// A step that dies outside its callback (timeout, isolate CPU limit) costs that agent,
		// not the run; interrupts (Durable Object eviction) propagate untouched for replay.
		Effect.catchDefect((defect) =>
			failedSpend.take(invocation.agentId).pipe(
				Effect.map((spendUsd): AgentAttemptFailed => ({
					_tag: "AgentAttemptFailed",
					message: `agent step died: ${Str.slice(0, 600)(Cause.pretty(Cause.die(defect)))}`,
					spendUsd,
				})),
			),
		),
	)

const recordFailedAttempt = (
	step: Context.Context<Cloudflare.WorkflowStep>,
	agentId: string,
	attemptIndex: number,
	spendUsd: number,
	failedSpend: FailedAttemptSpend,
): Effect.Effect<void> => {
	if (!(spendUsd > 0)) return Effect.void
	const attemptKey = failedAttemptAgentId(agentId, String(attemptIndex))
	return durableStep(
		`agent-failed-cost:${agentId}:${attemptIndex}`,
		failedSpend.record(attemptKey, spendUsd),
		ADMISSION_RETRY,
	).pipe(
		Effect.provide(step),
		Effect.catchCause((cause) =>
			Cause.hasInterruptsOnly(cause)
				? Effect.interrupt
				: Effect.logWarning("Could not record failed security audit agent's cost").pipe(
						Effect.annotateLogs({
							agentId,
							attemptKey,
							costUsd: spendUsd,
							cause: Cause.pretty(cause),
						}),
					),
		),
	)
}

const runAgentStep = (
	agents: AuditAgentsApi,
	step: Context.Context<Cloudflare.WorkflowStep>,
	invocation: AgentInvocation,
	failedSpend: FailedAttemptSpend,
): Effect.Effect<AgentAnswer, AuditAgentError> =>
	Effect.gen(function* () {
		const first = yield* runSingleAttempt(
			`agent:${invocation.agentId}`,
			agents,
			step,
			invocation,
			failedSpend,
		)
		if (!isAgentAttemptFailed(first)) return first
		yield* recordFailedAttempt(step, invocation.agentId, 0, first.spendUsd, failedSpend)
		yield* Cloudflare.Workflows.sleep(
			`agent-retry-delay:${invocation.agentId}`,
			AGENT_STEP.retries.delay,
		).pipe(Effect.provide(step))
		const retry = yield* runSingleAttempt(
			`agent-retry:${invocation.agentId}`,
			agents,
			step,
			invocation,
			failedSpend,
		)
		if (!isAgentAttemptFailed(retry)) return retry
		yield* recordFailedAttempt(step, invocation.agentId, 1, retry.spendUsd, failedSpend)
		return yield* new AuditAgentError({
			message: retry.message,
			role: invocation.role,
			agentId: invocation.agentId,
		})
	})

/**
 * The Workflow body over an agent factory: the deployed run passes real models, tests pass scripted
 * agents. Everything else (pinning, prior run, durable steps, store) is the same code either way.
 * `ownKey`: the agents run on the org's OpenRouter key, which it pays directly, so Maple bills nothing.
 */
export const auditWithAgents = <E, R>(
	payload: SecurityAuditWorkflowPayload,
	agentsFor: (
		source: SourceReaderApi,
		execution?: AuditExecutionApi,
		onFailureSpend?: (agentId: string, costUsd: number) => Effect.Effect<void>,
	) => Effect.Effect<AuditAgentsApi, E, R>,
	options: { readonly ownKey?: boolean } = {},
) =>
	Effect.gen(function* () {
		const orgId = yield* Schema.decodeEffect(OrgId)(payload.orgId)
		yield* Effect.annotateCurrentSpan({
			"maple.security_audit.run_id": payload.runId,
			"maple.org_id": orgId,
		})
		const store = (yield* SecurityAuditStore).forOrg(orgId)
		// A run its starter already gave up on (a failed start that still created the instance) stays out.
		const self = yield* store.getRun(payload.runId)
		// Settled already (by its own settle step, or failed by its starter): a replay must not redo it.
		if (Option.isSome(self) && self.value.finishedAt !== null) {
			// An eviction between settle and destroy lands here; destroying again is a no-op.
			yield* (yield* ExecutorService).destroy(payload.runId)
			return {
				status: self.value.status === "complete" ? ("complete" as const) : ("incomplete" as const),
				invocations: self.value.invocationsSpent,
				records: 0,
			}
		}
		const sandbox = yield* RepoSandboxService
		const target = { repository: payload.repository, ref: payload.ref }

		const sha = yield* durableStep(
			"resolve-commit",
			sandbox.prepare(orgId, target).pipe(
				Effect.andThen(sandbox.exec(orgId, target, { command: "git", args: ["rev-parse", "HEAD"] })),
				Effect.mapError(toSandboxStepError("resolve-commit")),
				Effect.flatMap((result) =>
					result.exitCode === 0 && /^[0-9a-f]{40}$/.test(Str.trim(result.stdout))
						? Effect.succeed(Str.trim(result.stdout))
						: Effect.fail(
								new AuditCommitUnresolvedError({
									message: `cannot pin ${payload.ref}: ${Str.slice(0, 300)(Str.trim(result.stderr))}`,
								}),
							),
				),
			),
			STEP_RETRY,
		)
		const pinned = { repository: payload.repository, ref: sha }

		// Measured before any agent: a repository over a limit is refused whole, never partly audited.
		// The limits are read inside the step, so a deploy that changes them cannot flip a replay.
		const { violations, lfsNote }: RepoSizeVerdict = yield* durableStep(
			"repo-size",
			Effect.gen(function* () {
				const result = yield* sandbox
					.exec(orgId, pinned, {
						...REPO_SIZE_COMMAND,
						timeoutSeconds: REPO_SIZE_TIMEOUT_SECONDS,
					})
					.pipe(Effect.mapError(toSandboxStepError("repo-size")))
				const size =
					result.exitCode === 0 && !result.truncated ? parseRepoSize(result.stdout) : Option.none()
				if (Option.isNone(size)) {
					return {
						violations: [
							`its size could not be measured (exit ${result.exitCode}: ${Str.slice(0, 300)(Str.trim(result.stderr))})`,
						],
					}
				}
				const limits = yield* securityAuditLimits
				return {
					violations: repoLimitViolations(size.value, limits),
					...Option.match(lfsSkippedNote(size.value), {
						onNone: () => ({}),
						onSome: (note) => ({ lfsNote: note }),
					}),
				}
			}),
			STEP_RETRY,
		)
		if (violations.length > 0) {
			const reason = refusalReason(violations)
			// Its own retried step, so a transient write error cannot replace the refusal's reason.
			yield* durableStep(
				"refuse",
				Effect.gen(function* () {
					yield* store.recordEvent(payload.runId, { _tag: "Note", message: reason })
					yield* store.finishRun(payload.runId, { status: "failed", error: reason })
				}),
				STEP_RETRY,
			)
			return yield* new AuditRepositoryRefusedError({ message: reason, violations })
		}
		if (lfsNote !== undefined) {
			yield* durableStep(
				"lfs-note",
				store.recordEvent(payload.runId, { _tag: "Note", message: lfsNote }),
				STEP_RETRY,
			)
		}
		// Which ecosystems it builds with, and so whether the execution sandbox can run it.
		const executor = yield* ExecutorService
		const scanned = yield* durableStep(
			"execution-profile",
			inspectDependencies(sandbox, orgId, pinned, executor.available ? executableEcosystem : undefined),
			STEP_RETRY,
		)
		const executorTarget = { repository: payload.repository, sha }
		// Prepared once per run before any agent; a failure leaves the run source-only, with why.
		// A transient one fails the step, so the Workflow retries it before giving up on execution.
		const prepareAttempted = scanned.mode === "executable"
		const prepared = !prepareAttempted
			? undefined
			: yield* durableStep(
					"prepare-executor",
					executor.prepare(orgId, payload.runId, executorTarget).pipe(
						Effect.map((installs) => ({
							ok: true as const,
							installs: Arr.map(installs, ({ dir, manager, outcome, detail }) => ({
								dir,
								manager,
								outcome,
								detail,
							})),
						})),
						Effect.catchIf(
							(error) => error.reason !== "unavailable",
							(error) => Effect.succeed({ ok: false as const, error: error.message }),
						),
					),
					PREPARE_STEP,
				).pipe(
					// An interrupt is an eviction: the replay prepares again, so it must not read as a failure.
					Effect.catchCauseIf(
						(cause) => !Cause.hasInterruptsOnly(cause),
						(cause) =>
							Effect.succeed({
								ok: false as const,
								error: Str.slice(0, 300)(Cause.pretty(cause)),
							}),
					),
				)
		const executionProfile =
			prepared === undefined || prepared.ok ? scanned : preparedNothing(scanned, prepared.error)
		const execution: ExecutionPolicy =
			prepared?.ok === true
				? executionPolicy(prepared.installs)
				: {
						_tag: "Unavailable",
						blocker:
							Arr.join(executionProfile.reasons, "; ") ||
							"no execution sandbox for this repository",
					}
		const auditExecution: AuditExecutionApi | undefined =
			prepared?.ok === true
				? {
						run: (agentId, command) =>
							executor
								.run(orgId, payload.runId, executorTarget, { ...command, agentId })
								.pipe(
									Effect.mapError(
										(error) => new AuditExecutionError({ message: error.message }),
									),
								),
						release: (agentId) => executor.release(payload.runId, agentId),
					}
				: undefined
		yield* durableStep(
			"save-execution-profile",
			store.setExecutionProfile(payload.runId, executionProfile),
			STEP_RETRY,
		)
		// The repository's directories for hunter and critic prompts, once per run. Without it agents
		// only guess more, so a sandbox that cannot list them costs the run nothing else.
		const repoTree = yield* durableStep(
			"repo-tree",
			sandbox.exec(orgId, pinned, REPO_TREE_COMMAND).pipe(
				Effect.mapError(toSandboxStepError("repo-tree")),
				Effect.flatMap((result) =>
					result.exitCode === 0
						? Effect.succeed(formatRepoTree(result.stdout, result.truncated))
						: Effect.logWarning("Could not list the repository's directories").pipe(
								Effect.annotateLogs({
									runId: payload.runId,
									exitCode: result.exitCode,
									stderr: Str.slice(0, 500)(result.stderr),
								}),
								Effect.as(""),
							),
				),
			),
			STEP_RETRY,
		).pipe(
			Effect.catch((error) =>
				Effect.logWarning("Could not list the repository's directories").pipe(
					Effect.annotateLogs({ runId: payload.runId, error: messageOf(error) }),
					Effect.as(""),
				),
			),
		)

		// Prior records are read, not stepped: a finished run never changes, so a replay reads the same.
		// Only a finished run of the same repository counts; anything else would make replays disagree.
		const priorRow = Option.filter(
			payload.priorRunId === null ? Option.none() : yield* store.getRun(payload.priorRunId),
			(row) =>
				(row.status === "complete" || row.status === "incomplete") &&
				row.metadata !== null &&
				row.metadata.repo === payload.repository,
		)
		const priorRun: PriorRun | null = Option.isNone(priorRow)
			? null
			: {
					runId: priorRow.value.id,
					sourceRef: priorRow.value.sourceRef,
					ledger: yield* Effect.map(store.listUnits(priorRow.value.id), (rows) =>
						Arr.map(rows, (row) => row.unit),
					),
					findings: yield* store.listRunFindings(priorRow.value.id),
					estimates: yield* store.listRunFindingEstimates(priorRow.value.id),
				}
		// A step, unlike the finished run: this run changes the target's findings as it goes.
		const openFindings =
			priorRun === null || Option.isNone(self)
				? []
				: yield* durableStep(
						"open-findings",
						Effect.map(store.listFindings(self.value.targetId), (rows) =>
							Arr.map(
								Arr.take(
									Arr.filter(
										rows,
										(row) =>
											row.status === "open" &&
											row.verdict !== "rejected" &&
											!Arr.some(
												priorRun.findings,
												(f) => f.fingerprint === row.fingerprint,
											),
									),
									MAX_OPEN_FINDINGS,
								),
								(row) => ({ record: row.record, estimate: row.estimatedSeverity }),
							),
						),
						STEP_RETRY,
					)
		const prior = priorRun === null ? null : withOpenFindings(priorRun, openFindings)
		const changed =
			prior === null
				? []
				: yield* durableStep(
						"changed-since-prior",
						changedPaths(sandbox, orgId, pinned, prior.sourceRef).pipe(
							Effect.mapError(toSandboxStepError("changed-since-prior")),
						),
						STEP_RETRY,
					)
		const changedSincePrior = changedMatcher(changed)

		const credits = yield* AiCredits
		const httpClient = yield* HttpClient.HttpClient
		const ownKey = options.ownKey === true
		const billingCustomers = yield* BillingCustomerResolver
		const bill = (agentId: string, kind: "sandbox" | "model", usd: number) =>
			ownKey
				? Effect.void
				: billingCustomers.customerFor(orgId).pipe(
						Effect.flatMap((customerId) =>
							trackSecurityAuditCharge({
								customerId,
								runId: payload.runId,
								agentId,
								kind,
								usd,
							}),
						),
						// Fire-and-forget like the track itself; the reservation ledger stays the record.
						Effect.catchTag("@maple/http/errors/BillingAccountPersistenceError", (error) =>
							Effect.logWarning("Security audit charge not tracked").pipe(
								Effect.annotateLogs({ orgId, agentId, kind, usd, error: error.message }),
							),
						),
						Effect.provideService(HttpClient.HttpClient, httpClient),
					)
		// Accrued spend from the currently running attempt; captured into `AgentAttemptFailed.spendUsd`
		// and persisted by its own durable, idempotent `agent-failed-cost:<id>:<attempt>` step.
		const attemptFailureSpend = new Map<string, number>()
		const onFailureSpend = (agentId: string, costUsd: number): Effect.Effect<void> =>
			costUsd > 0
				? Effect.sync(() => {
						attemptFailureSpend.set(
							agentId,
							Num.sum(attemptFailureSpend.get(agentId) ?? 0, costUsd),
						)
					})
				: Effect.void
		const failedSpend: FailedAttemptSpend = {
			clear: (agentId) => Effect.sync(() => void attemptFailureSpend.delete(agentId)),
			take: (agentId) =>
				Effect.sync(() => {
					const spendUsd = attemptFailureSpend.get(agentId) ?? 0
					attemptFailureSpend.delete(agentId)
					return spendUsd
				}),
			record: (attemptKey, costUsd) =>
				store
					.recordFailedAttemptCost(payload.runId, attemptKey, costUsd)
					.pipe(Effect.andThen(bill(attemptKey, "model", aiCreditsUsd(costUsd)))),
		}
		const agents = yield* agentsFor(sandboxSource(sandbox, orgId, pinned), auditExecution, onFailureSpend)
		/**
		 * One invocation, while the org's money covers it and what the run keeps for later, its sandbox
		 * fee billed once it is granted. A limit or balance too small for both holds the agent back. Known
		 * gap: the Autumn track is fire-and-forget, so a charge is lost while Autumn is down; reconcile
		 * it later from `security_audit_org_reservations`, which stays the ledger of record.
		 */
		const expectedUsd = expectedAgentUsd(payload.models)
		const admit = ({ agentId, role, keep }: AgentInvocation) =>
			Effect.gen(function* () {
				const creditsLeft = ownKey
					? Option.none<number>()
					: yield* (
							credits
								// Read fresh: a balance from minutes ago still holds what this run spent since.
								.available(orgId, { fresh: true })
								.pipe(
									Effect.catchTag("@maple/backend/billing/AiCreditsExhausted", () =>
										Effect.succeed("no_credits" as const),
									),
								)
						)
				if (creditsLeft === "no_credits") return creditsLeft
				// Read live, so a limit an admin raises or lowers applies to the agents still to come.
				const limits = yield* securityAuditLimits
				const settings = yield* store.getSettings
				const limitUsd = Option.match(settings, {
					onNone: () => limits.defaultMonthlySpendLimitUsd,
					onSome: (row) => row.monthlySpendLimitUsd,
				})
				const now = yield* Clock.currentTimeMillis
				const { since } = securityAuditSpendWindow(now)
				const reservation = yield* store.reserveOrgInvocation(payload.runId, agentId, {
					since,
					limitUsd,
					creditsLeftUsd: Option.getOrNull(creditsLeft),
					// Waived on the org's own key, as Maple meters nothing for it.
					sandboxFeeUsd: ownKey ? 0 : limits.sandboxFeeUsd,
					role,
					expectedUsd,
					...Option.match(Option.fromUndefinedOr(keep), {
						onNone: () => undefined,
						onSome: (keep) => ({ keep }),
					}),
				})
				if (reservation === "granted") yield* bill(agentId, "sandbox", limits.sandboxFeeUsd)
				return reservation
			})

		/**
		 * What OpenRouter charged for the agent, billed with the AI credit markup, then recorded as is.
		 * Billed first: a lost write is later priced from the agent's event, which bills nothing.
		 * Kept independent of failed-attempt recovery so a failing recovery write never blocks billing.
		 */
		const charge = (agentId: string, costUsd: number) =>
			bill(agentId, "model", aiCreditsUsd(costUsd)).pipe(
				Effect.andThen(store.recordAgentCost(payload.runId, agentId, costUsd)),
			)

		const workflowStep = yield* Effect.context<Cloudflare.WorkflowStep>()
		const answeredBefore = yield* store.answeredAgents(payload.runId)
		const auditStore = yield* replaySafe(retried(store), answeredBefore)
		const result = yield* runAudit({
			runId: payload.runId,
			repo: payload.repository,
			target: `the repository ${payload.repository} at commit ${sha}, read through your tools${payload.scopePaths.length === 0 ? "" : `; this run is scoped to ${Arr.join(payload.scopePaths, ", ")}, so map those paths and only what they depend on or are reached from`}`,
			sourceRef: sha,
			profile: payload.profile,
			scopePaths: payload.scopePaths,
			budget: payload.budget,
			execution,
			executionProfile,
			toolGuidance:
				auditExecution === undefined
					? AUDIT_TOOL_GUIDANCE
					: `${AUDIT_TOOL_GUIDANCE} ${EXECUTION_TOOL_GUIDANCE}`,
			repoTree,
			prior,
			changedSincePrior,
		}).pipe(
			Effect.provide([
				Layer.succeed(AuditAgents, durableAgents(agents, workflowStep, admit, charge, failedSpend)),
				Layer.succeed(AuditStore, auditStore.store),
			]),
		)
		yield* auditStore.catchUp
		// One durable, retried step: a replay neither double-counts usage nor re-settles the run.
		const settle = Effect.gen(function* () {
			const failedCostUsd = yield* store.failedAttemptSpendUsd(payload.runId)
			const totalCostUsd =
				result.usage.costUsd === undefined && failedCostUsd === 0
					? undefined
					: Num.sum(result.usage.costUsd ?? 0, failedCostUsd)
			yield* store.setUsage(payload.runId, {
				invocations: result.invocations,
				inputTokens: result.usage.inputTokens,
				outputTokens: result.usage.outputTokens,
				...Option.match(Option.fromUndefinedOr(totalCostUsd), {
					onNone: () => undefined,
					onSome: (totalCostUsd) => ({ costUsd: totalCostUsd }),
				}),
			})
			// Only a full pass can say a finding is gone: no disclosed gaps, not quick, not scoped, and
			// the finding is not tied to a unit this run left unaudited (deferred, blocked, out of scope).
			const row = yield* store.getRun(payload.runId)
			const unauditedUnits = Arr.filter(
				result.ledger,
				(u) => u.status !== "covered" && u.status !== "candidate" && u.status !== "not_applicable",
			)
			// A unit nobody finished holds no results of its own, so what the prior run linked to it counts.
			const unauditedIds = new Set(Arr.map(unauditedUnits, (u) => u.coverage_id))
			const unaudited = new Set([
				...Arr.flatMap(unauditedUnits, fingerprintsOf),
				...Arr.flatMap(
					Arr.filter(prior?.ledger ?? [], (u) => unauditedIds.has(u.coverage_id)),
					fingerprintsOf,
				),
			])
			// Only what the prior run itself reported: the diff is against its commit, so for an older or
			// newer finding it says nothing about a fix.
			const known = new Set(Arr.map(priorRun?.findings ?? [], (f) => f.fingerprint))
			if (
				result.status === "complete" &&
				result.gaps.length === 0 &&
				payload.profile !== "quick" &&
				payload.scopePaths.length === 0 &&
				prior !== null &&
				// An unread or cut diff is evidence of nothing; claiming a fix needs the diff.
				!changed.includes(EVERYTHING_CHANGED) &&
				Option.isSome(row) &&
				// Cancelled (or otherwise finished) meanwhile: never mark fixed, and finishRun keeps its outcome.
				row.value.finishedAt === null
			) {
				const reported = new Set(Arr.map(result.findings, (f) => f.fingerprint))
				const findings = yield* store.listFindings(row.value.targetId)
				const missing = Arr.filter(
					findings,
					(f) =>
						f.status === "open" &&
						f.verdict !== "rejected" &&
						known.has(f.fingerprint) &&
						!reported.has(f.fingerprint) &&
						!unaudited.has(f.fingerprint) &&
						changedSincePrior([
							...Arr.map(f.record.trace, (t) => t.file),
							...Arr.map(f.record.evidence, (e) => e.file),
						]),
				)
				if (missing.length > 0)
					yield* store.markFixed(
						row.value.targetId,
						Arr.map(missing, (f) => f.fingerprint),
						payload.runId,
					)
			}
			yield* store.finishRun(
				payload.runId,
				result.status === "complete"
					? { status: "complete" }
					: { status: "incomplete", reason: Arr.join(result.incompleteReasons, "; ") },
			)
		})
		yield* durableStep("settle", settle, STEP_RETRY)
		if (auditExecution !== undefined)
			yield* durableStep("destroy-executor", executor.destroy(payload.runId), STEP_RETRY)
		return { status: result.status, invocations: result.invocations, records: result.findings.length }
	}).pipe(
		// A run that dies (no sandbox on this stage, a step past its retries) still leaves its row
		// settled, with what it audited kept. A run the platform moved is not over: its replay settles it.
		Effect.tapCause((cause) =>
			isPlatformRestart(cause)
				? Effect.logWarning("Security audit run moved by the platform; its replay continues it").pipe(
						Effect.annotateLogs({
							runId: payload.runId,
							cause: Str.slice(0, 500)(Cause.pretty(cause)),
						}),
					)
				: Effect.gen(function* () {
						const orgId = yield* Schema.decodeEffect(OrgId)(payload.orgId)
						const store = (yield* SecurityAuditStore).forOrg(orgId)
						yield* store.finishRun(payload.runId, {
							status: "interrupted",
							error: Str.slice(0, 2_000)(Cause.pretty(cause)),
						})
						// A run that died leaves no executor running until its inactivity timeout.
						yield* (yield* ExecutorService).destroy(payload.runId)
					}).pipe(Effect.ignore),
		),
	)

/**
 * The deployed run: discovery and validation on the models it started with, priced by OpenRouter,
 * on the org's own OpenRouter key when it has one.
 */
export const runSecurityAuditWorkflow = (payload: SecurityAuditWorkflowPayload) =>
	Effect.gen(function* () {
		const orgId = yield* Schema.decodeEffect(OrgId)(payload.orgId)
		const orgKey = yield* (yield* OrgOpenRouterKeyService).resolveForRun(orgId)
		yield* Effect.annotateCurrentSpan("maple.llm.byok", Option.isSome(orgKey))
		const deploySettings = yield* loadLlmSettings
		const settings = Option.match(orgKey, {
			onNone: () => deploySettings,
			onSome: (apiKey) => withOrgOpenRouterKey(deploySettings, apiKey),
		})
		return yield* auditWithAgents(
			payload,
			(source, execution, onFailureSpend) =>
				agentsOn(settings, payload, source, execution, onFailureSpend),
			{
				ownKey: Option.isSome(orgKey),
			},
		)
	})

const agentsOn = (
	settings: LlmSettings,
	payload: SecurityAuditWorkflowPayload,
	source: SourceReaderApi,
	execution: AuditExecutionApi | undefined,
	onFailureSpend?: (agentId: string, costUsd: number) => Effect.Effect<void>,
) =>
	Effect.gen(function* () {
		const tags = {
			surface: "chat" as const,
			orgId: payload.orgId,
			sessionId: `audit-${payload.runId}`,
		}
		const discoveryFallback = resolveSecurityAuditDiscoveryFallback(settings, payload.models, tags)
		const validationFallback = resolveSecurityAuditValidationFallback(settings, payload.models, tags)
		const models = {
			discovery: resolveSecurityAuditModel(settings, "discovery", tags, payload.models.discovery),
			validation: resolveSecurityAuditModel(settings, "validation", tags, payload.models.validation),
			...Option.match(Option.fromUndefinedOr(discoveryFallback), {
				onNone: () => undefined,
				onSome: (discoveryFallback) => ({ discoveryFallback }),
			}),
			...Option.match(Option.fromUndefinedOr(validationFallback), {
				onNone: () => undefined,
				onSome: (validationFallback) => ({ validationFallback }),
			}),
		}
		return yield* makeAuditAgents(models, source, execution, {
			...Option.match(Option.fromUndefinedOr(onFailureSpend), {
				onNone: () => undefined,
				onSome: (onFailureSpend) => ({ onFailureSpend }),
			}),
		}).pipe(
			// The Workflow run is the entry point that owns these clients.
			// oxlint-disable-next-line effecttsgo/strict-effect-provide
			Effect.provide(layerLlm(settings)),
		)
	})
