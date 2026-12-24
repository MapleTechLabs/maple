/**
 * Running one chat turn, inside the `ChatSession` Durable Object.
 *
 * This module is the heavy half of the DO: the Effect runtime, the app service graph and the agent
 * engine. `ChatSession.ts` reaches it through a dynamic import for the same reason
 * `worker.ts` dynamic-imports its route graph — the static graph builds hundreds of Schema ASTs at
 * module scope, which would blow Cloudflare's ~1s startup-CPU budget (error 10021) on a class that
 * is exported from the worker entry.
 *
 * Two things changed shape when the turn moved in here:
 *
 *   - **Appends are method calls.** The turn used to run in the request that submitted the message
 *     and write back over the DO stub, one RPC per token delta. It now holds the object itself.
 *   - **`submit_diagnosis` resolves itself.** It used to be threaded in as a callback from three
 *     call sites, because `InvestigationService` starting an investigation's own turn would have
 *     made the service require itself through the Effect requirements channel. Here the turn builds
 *     its *own* runtime, so it just resolves `InvestigationService` without a cycle.
 */
import {
	chatSessionKind,
	type ChatEventInput,
	type ChatTurnOrigin,
	type ChatTurnTenantEncoded,
} from "@maple/domain/chat-session"
import type { BillingCustomerId, PrReviewFailureReason, PrReviewId, TenantContext } from "@maple/domain/http"
import type { PrReviewServiceApi } from "@maple/backend-pr-review/PrReviewService"
import type { OrgId } from "@maple/primitives"
import { CodeLoader, MapleDbConnection } from "@maple/backend-platform/bindings"
import { forkRequestScoped } from "@maple/backend-platform/fork-request-scoped"
import { withPgConnectionScope } from "@maple/backend-platform/pg-connection-scope"
import {
	Number as Num,
	Clock,
	Effect,
	Layer,
	ManagedRuntime,
	Match,
	Option,
	Redacted,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import { FetchHttpClient, type HttpClient } from "effect/http"
import type { WorkersAiBinding } from "@maple/ai-platform/workers-ai-http-client"
import { ReturnedToolFailuresOkLive } from "@maple/ai-platform/genai-spans"
import type { ChatSession } from "./ChatSession"
import {
	chatPlatformLayer,
	type ChatRuntimeInput,
	ChatRuntimeStepError,
	chatTelemetry,
	releaseChatRuntime,
} from "./do-runtime"
import { INVESTIGATION_PROGRESS_HEARTBEAT, makeProgressFeed, parseToolInput, stepLabel } from "./progress"
import {
	checkpointedReviewState,
	decodeReviewCheckpoint,
	encodeReviewCheckpoint,
	fileAbandonedReview,
	type ReviewCheckpoint,
} from "./review/checkpoint"
import { withBugHunt } from "./review/bug-hunt"
import { reviewFailureError } from "./review/failure"
import { collectProbeEvidence, makeProbeCleanup, stopApprovedProbe, suggestProbe } from "./probe-follow-up"
import type { ProbeFollowUp } from "./apply-proposal"
import { diagnosisCompletion } from "./investigation"
import { replyCompletion } from "./reply"
import {
	fileSavedFindings,
	reviewCompletion,
	type ReviewTurnState,
	withPartialReason,
} from "./review/completion"
import { makeRunUsage, reportedCostMicrousd, type RunUsage } from "./usage"
import type { MakeCompletion } from "./completion"

import {
	annotateConversationExit,
	interruptOnAbort,
	makeTurnObservability,
	turnSpanAttributes,
} from "./turn-outcome"
import { makeAutonomousOutcome } from "./autonomous-outcome"
import { type PhaseTurn, runAutonomousPhases } from "./autonomous-phases"
import { makeUnfinishedSettler, runAutonomousTurn, settleAbandonedTurn, settleRow } from "./autonomous-settle"
import { AGENTS, type AgentDefinition, isAutonomousTurn, probeFollowUpAgent, sessionOf } from "./agents"
import { profileForTurn } from "./profiles"
import type { SessionRepositoryScope } from "./maple-toolkit"
import { runChatTurn } from "./run"
import { probeFollowUpExecute, probeFollowUpTenant, toTenantContext, turnTenant } from "./turn-actor"
import { dataSourcesPromptSection } from "../mcp/lib/data-sources"
import type { McpToolExecutorApi } from "../mcp/dispatcher"
import { mayQueryDataSources, queryCallerOf } from "@maple/backend-integrations/data-sources/query-caller"
import { creditRefusalError, creditRefusalNotice, turnCreditRefusal } from "./turn-credits"
import type { AiCreditsExhausted } from "@maple/backend-core/billing/AiCredits"
import { AfterTurnLive } from "./after-turn"
import { nonInterruptCause, summarizeCause } from "@maple/backend-platform/describe-cause"
import { trackAiCredits, trackTokenUsage } from "@maple/backend-core/billing/autumn-tracker"

export interface RunChatSessionTurnInput extends ChatRuntimeInput {
	/** Supplied only by the durable session after applying a specific approval. */
	readonly probe?: ProbeFollowUp
	/** The Durable Object itself. Appends are direct calls, not stub RPC. */
	readonly session: ChatSession
	readonly sessionId: string
	/** The Workers AI gateway binding, from the activation; none sends Workers AI calls over REST. */
	readonly workersAi?: Option.Option<WorkersAiBinding>
	readonly messageId: string
	readonly tenant: ChatTurnTenantEncoded
	/** Who is driving the turn, stated by whoever raised it. */
	readonly origin: ChatTurnOrigin
	/**
	 * Set when the session starts an evicted turn again. The kickoff is already in the log, under
	 * `userMessageId`, followed by the dead attempt; the run reads from the kickoff, not the tail.
	 */
	readonly resume?: { readonly userMessageId: string; readonly text: string; readonly attempt: number }
	/** The message the turn answers, and when it was recorded; a restart shares both. */
	readonly kickoff: { readonly userMessageId: string; readonly startedAt?: number }
	/**
	 * The turn was evicted too often to start again: settle it, and run nothing. `attempts` is how
	 * many ran; `fileFindings` files what they saved as a partial before failing the review.
	 */
	readonly abandoned?: { readonly attempts: number; readonly fileFindings: boolean }
	/** Aborted, with a `ChatAbortReason`, when the session aborts this turn: the run is interrupted. */
	readonly signal?: AbortSignal
}

/**
 * Metering is housekeeping, and it runs after the answer, on the way out of the turn.
 *
 * A turn that did not end itself is ended in the `finally` of `ChatSession.runTurn`, so whatever
 * the metering finalizer waits on can hold the session's turn slot, and the stale-claim reclaim is tens of minutes out
 * (`TURN_STALE_MS` in `ChatSession.ts`). Unbounded, a POST to Autumn that never answers is a way
 * for a third party's outage to wedge a conversation.
 *
 * On timeout the request is abandoned rather than aborted: it may still land, and if it does not,
 * one turn goes unbilled. That is the trade the tracker already makes for a failed request.
 */
const METERING_TIMEOUT = "5 seconds"

/** What the row records when the pass and its close-out both ended in prose or on an error. */
const NO_DIAGNOSIS_ERROR = "no_diagnosis: the agent ended its pass without submitting a diagnosis; retry"
const NO_REPLY_ERROR = "no_reply: the agent ended its pass without submitting an answer"
const PULL_REQUEST_UNREADABLE = "The pull request this session is about could not be read."

/**
 * Meter what this turn spent into the org's AI usage.
 *
 * **One meter per turn, and this is it.** Two things used to bill the same tokens from different
 * angles: `submit_diagnosis` billed the running total it reports to `InvestigationService`, keyed
 * on the bare investigation id, so an investigation was charged exactly once however much it went
 * on to cost: every follow-up turn was free, and so was any turn that errored or ran out of steps
 * before reaching the tool. Suppressing this one in its favour lost the charge entirely, because a
 * superseding diagnosis deduplicates against the first. So the investigation still records its
 * tokens on the row, and this bills them, once, per turn.
 *
 * **Source and key follow the session.** A session that names a row bills as its agent's
 * `completion.billingSource`, keyed `<rowId>:turn-<messageId>`; every other session (an `inv-`
 * suffix that is not a UUID included) keys on `<sessionId>:<messageId>` and bills under its
 * origin's profile surface. The `turn-` prefix is kept: the deleted fan-out billed
 * `<id>:<attempt>` under this same source, and rows under those keys are still in Autumn, so an
 * unprefixed turn id could still collide with an old attempt number and swallow a real charge.
 * Either way the key carries the turn, so a turn that somehow ran twice still meters once, and a
 * restarted investigation's new turn is real new spend that bills.
 *
 * `usage` is the turn's whole total: every model call the run made, including any the engine spent
 * compacting, and any a sub-agent made against the parent's accumulator.
 *
 * **Two meters while AI credits roll out.** `ai_credits` charges each model call in dollars,
 * priced by Autumn from the model's rates, so a cache read or a cheap model costs what it costs.
 * The raw `ai_input_tokens` / `ai_output_tokens` counts keep running beside it for comparison.
 *
 * **In a finalizer, not on the happy path.** A turn that failed, was stopped, or ran out of steps
 * is still billed for every step the provider actually served — the loop accounts a step's usage
 * before it checks whether the turn survived. Metering follows the spend, not the outcome. (A step
 * interrupted before the provider's terminal event reports no usage at all, so that much is
 * unbillable rather than unbilled.)
 *
 * **Nothing for a turn on the org's own key.** OpenRouter bills the org for those tokens directly,
 * so charging them here as well would bill the same spend twice.
 */
export const meterTurn = (
	input: Pick<RunChatSessionTurnInput, "sessionId" | "messageId">,
	/** The org that pays for the turn: `BillingCustomerResolver.customerFor` of the turn's org. */
	customerId: BillingCustomerId,
	origin: ChatTurnOrigin,
	usage: Pick<RunUsage, "input" | "output" | "charges">,
	options: { readonly ownKey?: boolean } = {},
): Effect.Effect<void, never, HttpClient.HttpClient> => {
	if (options.ownKey === true) return Effect.void
	if (usage.input <= 0 && usage.output <= 0) return Effect.void
	const { agent, row } = sessionOf(input.sessionId)
	const billing =
		row === undefined
			? {
					source: profileForTurn(agent, origin).surface,
					idempotencyKey: `${input.sessionId}:${input.messageId}`,
				}
			: {
					source: AGENTS[row.kind].completion.billingSource,
					idempotencyKey: `${row.id}:turn-${input.messageId}`,
				}
	// Bookkeeping must never fail a delivered answer: the tracker is infallible and bounded here too.
	return Effect.all(
		[
			trackAiCredits({
				customerId,
				spends: usage.charges,
				idempotencyKey: billing.idempotencyKey,
				source: billing.source,
			}),
			trackTokenUsage({
				customerId,
				inputTokens: usage.input,
				outputTokens: usage.output,
				idempotencyKey: billing.idempotencyKey,
				source: billing.source,
			}),
		],
		{ concurrency: "unbounded", discard: true },
	).pipe(Effect.timeout(METERING_TIMEOUT), Effect.ignore)
}

/**
 * Adds the turn's reported cost to its review's row, which the billing page breaks code review spend
 * down by. A turn on the org's own key adds 0: it ran, and Maple billed nothing for it.
 */
export const recordReviewCost = (
	reviews: Pick<PrReviewServiceApi, "addCost">,
	orgId: OrgId,
	reviewId: PrReviewId | undefined,
	usage: Pick<RunUsage, "charges">,
	ownKey: boolean,
): Effect.Effect<void> => {
	const costMicrousd = ownKey ? 0 : reportedCostMicrousd(usage)
	if (reviewId === undefined || costMicrousd === undefined) return Effect.void
	return reviews.addCost(orgId, reviewId, costMicrousd).pipe(
		Effect.timeout(METERING_TIMEOUT),
		Effect.catchCauseFilter(nonInterruptCause, (cause) =>
			Effect.logWarning("Could not record a review's cost").pipe(
				Effect.annotateLogs({ orgId, reviewId, cause: summarizeCause(cause) }),
			),
		),
	)
}

/**
 * The org's data sources, one line each, for the prompt. Never fails the turn: logged and left out.
 * Not read at all for a turn that is not offered their tools: the names are org data too.
 */
export const dataSourcesContext = (
	agent: AgentDefinition,
	origin: ChatTurnOrigin,
	executor: Pick<McpToolExecutorApi, "listDataSources">,
	tenant: TenantContext,
	turn: { readonly sessionId: string; readonly turnId: string },
): Effect.Effect<string | undefined> =>
	profileForTurn(agent, origin).namesDataSources
		? executor.listDataSources(tenant).pipe(
				Effect.map((sources) =>
					dataSourcesPromptSection(sources, mayQueryDataSources(queryCallerOf(tenant))),
				),
				Effect.catchCauseFilter(nonInterruptCause, (cause) =>
					Effect.logWarning("Could not list data sources for the prompt", cause).pipe(
						Effect.annotateLogs({ orgId: tenant.orgId, ...turn }),
						Effect.as(undefined),
					),
				),
			)
		: Effect.undefined

/**
 * Drive one turn to completion.
 *
 * Failures are recorded into the log as a terminal event rather than propagated: the log is the
 * only thing the client reads, so a turn that dies without one is indistinguishable from a turn
 * that hung. Only a module that will not load fails the Effect.
 */
export const runChatSessionTurn = (
	input: RunChatSessionTurnInput,
): Effect.Effect<void, ChatRuntimeStepError> =>
	Effect.gen(function* () {
		const origin = input.origin

		const [
			{ InvestigationServicesLive },
			platform,
			{
				layerDecisionModelFromConfig,
				FindingEmbedderFromConfigLive,
				layerLlmFromConfig,
				layerOpenRouterClient,
				loadLlmSettings,
				resolveReviewHuntModel,
				resolveReviewModel,
				resolveTriageModel,
				withOrgOpenRouterKey,
			},
			{ McpToolExecutor },
			{ withSandboxBreaker },
		] = yield* loadModules(() =>
			Promise.all([
				import("../runtime/mcp-service-graph"),
				chatPlatformLayer(
					input,
					ReturnedToolFailuresOkLive.pipe(Layer.provideMerge(chatTelemetry.layer)),
				),
				import("@maple/ai-platform/llm"),
				import("../mcp/dispatcher"),
				import("./sandbox-breaker"),
			]),
		)
		const [
			{ InvestigationService },
			{ PrReviewService },
			{ PrReviewConversationService },
			{ OrgOpenRouterKeyService },
			{ BillingCustomerResolver },
			{ OrganizationFeatureFlagsService },
		] = yield* loadModules(() =>
			Promise.all([
				import("@maple/backend-errors/InvestigationService"),
				import("@maple/backend-pr-review/PrReviewService"),
				import("@maple/backend-pr-review/PrReviewConversationService"),
				import("@maple/backend-core/org/OrgOpenRouterKeyService"),
				import("@maple/backend-core/billing/BillingCustomerResolver"),
				import("@maple/backend-core/org/OrganizationFeatureFlagsService"),
			]),
		)

		const runtime = ManagedRuntime.make(
			InvestigationServicesLive.pipe(
				Layer.provideMerge(layerDecisionModelFromConfig(input.workersAi)),
				// Read by `PrReviewService` as it is built: the review's feedback filter.
				Layer.provideMerge(FindingEmbedderFromConfigLive),
				Layer.provideMerge(layerLlmFromConfig(input.workersAi)),
				// Under the tool executor, which captures it as it is built: each tool call's audit
				// send then leaves the call's path, and the runtime drains them before it closes.
				Layer.provideMerge(AfterTurnLive),
				Layer.provideMerge(FetchHttpClient.layer),
				Layer.provideMerge(platform),
			),
		)

		const tenant = toTenantContext(input.tenant, origin)
		// One answer for the model's tags and the turn span, the same one the toolkit is built from.
		// `meterTurn` resolves its own because it runs as a finalizer and is separately exported.
		const { agent, row } = sessionOf(input.sessionId)
		const autonomous = isAutonomousTurn(row, origin)
		const surface = profileForTurn(agent, origin).surface
		const observability = makeTurnObservability()
		// Hoisted out of the program: `submit_diagnosis` reads it mid-run — the tool is invoked mid-run
		// so there is no later moment to hand it a total — and the metering finalizer reads it after the
		// turn has ended, including when it ended by failing.
		const usage = makeRunUsage()
		const annotateTurn = () => Effect.annotateCurrentSpan(turnSpanAttributes(observability, input.signal))

		const investigationId = row?.kind === "investigate" ? row.id : undefined
		const prReviewId = row?.kind === "pr-review" ? row.id : undefined
		const prReplyId = row?.kind === "pr-reply" ? row.id : undefined

		const kickoffId = input.kickoff.userMessageId
		/** Every checkpoint write is best effort: losing one costs only what a reset would lose. */
		const checkpointWrite = (message: string, write: () => void) =>
			Effect.try({
				try: write,
				catch: (cause) => new ChatRuntimeStepError({ message, cause }),
			}).pipe(
				Effect.catchCauseFilter(nonInterruptCause, (cause) =>
					Effect.logWarning(message, cause).pipe(
						Effect.annotateLogs({ sessionId: input.sessionId, messageId: input.messageId }),
					),
				),
			)
		const readCheckpoint = Effect.try({
			try: () => decodeReviewCheckpoint(input.session.reviewCheckpoint(kickoffId)),
			catch: (cause) =>
				new ChatRuntimeStepError({ message: "Failed to read the review checkpoint", cause }),
		}).pipe(
			Effect.catchCauseFilter(nonInterruptCause, (cause) =>
				Effect.logWarning("Failed to read the review checkpoint", cause).pipe(
					Effect.as(Option.none<ReviewCheckpoint>()),
				),
			),
		)
		// Called from tool handlers' synchronous callbacks, so it runs where it is called.
		const callerContext = yield* Effect.context()
		const saveCheckpoint = (checkpoint: ReviewCheckpoint) =>
			Effect.runSyncWith(callerContext)(
				checkpointWrite("Failed to save the review checkpoint", () =>
					input.session.saveReviewCheckpoint(kickoffId, encodeReviewCheckpoint(checkpoint)),
				),
			)
		/** Once the review is filed or given up, nothing reads it again. */
		const clearCheckpoint = checkpointWrite("Failed to clear the review checkpoint", () =>
			input.session.clearReviewCheckpoint(kickoffId),
		)
		/**
		 * Which attempt of the review this is (1 is the first) and how long since the first one started,
		 * so a review that keeps being reset shows how far each attempt got.
		 */
		const annotateReviewAttempt = (attempt: number) =>
			Effect.gen(function* () {
				if (prReviewId === undefined) return
				const now = yield* Clock.currentTimeMillis
				const startedAt = input.kickoff.startedAt
				yield* Effect.annotateCurrentSpan({
					"maple.pr_review.attempt": attempt,
					...(attempt > 1
						? { "maple.pr_review.resume_attempt": Num.decrement(attempt) }
						: undefined),
					...Option.match(Option.fromUndefinedOr(startedAt), {
						onNone: () => undefined,
						onSome: (startedAt) => ({
							"maple.pr_review.elapsed_ms": Num.subtract(now, startedAt),
						}),
					}),
				})
			})

		const probeCleanup = makeProbeCleanup(input.probe, (probe) =>
			Effect.gen(function* () {
				const executor = yield* McpToolExecutor
				return yield* withPgConnectionScope(stopApprovedProbe({ tenant, executor }, probe))
			}),
		)
		const turnBody = (orgKey: Option.Option<Redacted.Redacted>) =>
			Effect.gen(function* () {
				const dbConnection = yield* MapleDbConnection
				// Each discrete DB burst (preflight, a tool call, progress write, settlement) opens at most
				// one Postgres connection lazily and closes it before LLM streaming resumes.
				const withDbBurst = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
					withPgConnectionScope(effect).pipe(Effect.provideService(MapleDbConnection, dbConnection))
				const investigations = yield* InvestigationService
				const reviews = yield* PrReviewService
				const conversations = yield* PrReviewConversationService
				// Shared by the kickoff's clone, every pass of the turn and its review_files children.
				const mcpToolExecutor = yield* McpToolExecutor
				const rawToolExecutor = yield* withSandboxBreaker(mcpToolExecutor)
				const execute = input.probe
					? yield* probeFollowUpExecute(rawToolExecutor.execute, origin, input.probe)
					: rawToolExecutor.execute
				const toolExecutor: McpToolExecutorApi = {
					...rawToolExecutor,
					execute: (t, name, params, surf) => withDbBurst(execute(t, name, params, surf)),
					listDataSources: (t) => withDbBurst(rawToolExecutor.listDataSources(t)),
				}
				const tags = {
					surface,
					orgId: tenant.orgId,
					sessionId: input.sessionId,
					turnId: input.messageId,
				}
				const deploySettings = yield* loadLlmSettings
				// An org on its own OpenRouter key runs every model call of the turn on it.
				const settings = Option.match(orgKey, {
					onNone: () => deploySettings,
					onSome: (apiKey) => withOrgOpenRouterKey(deploySettings, apiKey),
				})
				// Every phase's ending, recorded as it settles: the PR's reason and the final turn-end
				// are read from all of them.
				const outcome = makeAutonomousOutcome()
				const { failUnfinished, aborted } = makeUnfinishedSettler({
					outcome,
					signal: input.signal,
					observability,
					rows: {
						...Option.match(Option.fromUndefinedOr(investigationId), {
							onNone: () => undefined,
							onSome: (investigationId) => ({
								failInvestigation: (error: string) =>
									investigations.failInvestigation(tenant.orgId, investigationId, error),
							}),
						}),
						...Option.match(Option.fromUndefinedOr(prReplyId), {
							onNone: () => undefined,
							onSome: (prReplyId) => ({
								failReply: conversations.failReply(tenant.orgId, prReplyId, NO_REPLY_ERROR),
							}),
						}),
						...Option.match(Option.fromUndefinedOr(prReviewId), {
							onNone: () => undefined,
							onSome: (prReviewId) => ({
								failReview: (reason: PrReviewFailureReason) =>
									reviews.failReview(tenant.orgId, prReviewId, reviewFailureError(reason)),
							}),
						}),
					},
				})

				// Preflight DB burst: tenant resolution, abandoned/resume checks, credit check, target
				// lookup, data-source list, and review model selection all share one connection scope that
				// closes before any LLM streaming begins.
				const preflight = yield* withDbBurst(
					Effect.gen(function* () {
						const runTenant = yield* (
							input.probe
								? probeFollowUpTenant(tenant, origin)
								: turnTenant(tenant, origin, investigationId !== undefined)
						).pipe(
							Effect.map((resolved): TenantContext => ({
								...resolved,
								chatMode: chatSessionKind(input.sessionId).mode,
							})),
							// The asker's linked Maple user may not read this org: nothing runs, and the message
							// is the only thing that tells them why.
							Effect.catchTag("@maple/ai/LinkedUserNotPermitted", (refusal) =>
								Effect.sync(() => {
									observability.outcome = "error"
									observability.failureReason = `LinkedUserNotPermitted:${refusal.reason}`
									input.session.endTurn(input.messageId, {
										reason: "error",
										error: refusal.message,
									})
									return undefined
								}),
							),
						)
						if (runTenant === undefined) {
							yield* annotateTurn()
							return undefined
						}
						if (input.abandoned !== undefined) {
							observability.outcome = "abandoned"
							const abandoned = input.abandoned
							yield* annotateReviewAttempt(abandoned.attempts)
							// Uninterruptible: a stop mid-filing would otherwise leave the row `running` for good.
							yield* Effect.uninterruptible(
								Effect.gen(function* () {
									// A review the last attempt filed before the reset needs only its checkpoint dropped.
									const active =
										prReviewId === undefined
											? false
											: yield* reviews.getReview(tenant.orgId, prReviewId).pipe(
													Effect.map(
														Option.match({
															onNone: () => false,
															onSome: (review) =>
																review.status === "queued" ||
																review.status === "running",
														}),
													),
													Effect.catchCauseFilter(nonInterruptCause, () =>
														Effect.succeed(true),
													),
												)
									// What the dead attempts found is filed as a partial; a review with nothing saved, or
									// whose filing was itself reset, is failed as interrupted.
									const filedPartial =
										prReviewId !== undefined && active && abandoned.fileFindings
											? yield* fileAbandonedReview({
													checkpoint: yield* readCheckpoint,
													submit: (request) =>
														reviews.submitReview(
															tenant.orgId,
															prReviewId,
															request,
														),
												})
											: false
									if (prReviewId !== undefined) {
										yield* Effect.annotateCurrentSpan(
											"maple.pr_review.filed_abandoned_partial",
											filedPartial,
										)
									}
									yield* clearCheckpoint
									yield* settleAbandonedTurn({
										orgId: tenant.orgId,
										prReviewId: filedPartial || !active ? undefined : prReviewId,
										prReplyId,
										reviewInterrupted: reviewFailureError("interrupted"),
										failReview: (orgId, id, error) =>
											reviews.failReview(orgId, id, error),
										failReply: (orgId, id, error) =>
											conversations.failReply(orgId, id, error),
									})
									// The settle run ends on what it posted, not on the session's generic failure.
									if (filedPartial)
										input.session.endTurn(input.messageId, { reason: "stop" })
								}),
							)
							yield* annotateTurn()
							return undefined
						}
						// The dead attempt may have filed its report, or a newer head superseded it, before the
						// object went down: then there is nothing left to run.
						if (prReviewId !== undefined && autonomous) {
							yield* annotateReviewAttempt(Num.increment(input.resume?.attempt ?? 0))
						}
						if (prReviewId !== undefined && input.resume !== undefined) {
							// An unreadable row reviews anyway: the row's own guards still refuse a second report.
							const current = yield* reviews
								.getReview(tenant.orgId, prReviewId)
								.pipe(
									Effect.catchCauseFilter(nonInterruptCause, (cause) =>
										Effect.logWarning(
											"Could not read the review being resumed; reviewing anyway",
											cause,
										).pipe(Effect.as(Option.none())),
									),
								)
							const settled = Option.match(current, {
								onNone: () => false,
								onSome: (review) => review.status !== "queued" && review.status !== "running",
							})
							if (settled) {
								observability.outcome = "resume_skipped"
								input.session.endTurn(input.messageId, { reason: "stop" })
								yield* annotateTurn()
								return undefined
							}
						}
						// Out of AI credits or at its cap, nothing runs: the surface's own failure path says why.
						// A resumed turn was admitted before it was evicted: it finishes rather than lose its work.
						const refusal =
							input.resume === undefined
								? yield* turnCreditRefusal(tenant.orgId, Option.isSome(orgKey))
								: Option.none<AiCreditsExhausted>()
						if (Option.isSome(refusal)) {
							observability.outcome = "error"
							if (prReplyId !== undefined)
								yield* settleRow(
									conversations.failReply(
										tenant.orgId,
										prReplyId,
										creditRefusalError(refusal.value),
										creditRefusalNotice(refusal.value),
									),
									"Could not record the refused reply",
								)
							// A reply's row is settled above, with the refusal's own notice.
							else if (autonomous)
								yield* failUnfinished(
									"ai_credits_exhausted",
									creditRefusalError(refusal.value),
								)
							observability.failureReason = `AiCreditsExhausted:${refusal.value.reason}`
							input.session.endTurn(input.messageId, {
								reason: "error",
								error: refusal.value.message,
							})
							yield* annotateTurn()
							return undefined
						}
						// Read before the run: the diff and repository tools are held to it.
						const target =
							prReviewId === undefined
								? Option.none()
								: yield* reviews.reviewTarget(tenant.orgId, prReviewId).pipe(
										Effect.catch((error) =>
											Effect.logInfo("Could not read the review's target").pipe(
												Effect.annotateLogs({
													sessionId: input.sessionId,
													error: error.message,
												}),
												Effect.as(Option.none()),
											),
										),
									)
						const replyTarget =
							prReplyId === undefined
								? Option.none()
								: yield* conversations.replyTarget(tenant.orgId, prReplyId).pipe(
										Effect.catch((error) =>
											Effect.logInfo("Could not read the reply's target").pipe(
												Effect.annotateLogs({
													sessionId: input.sessionId,
													error: error.message,
												}),
												Effect.as(Option.none()),
											),
										),
									)
						// A session about a pull request reads that repository, or none when it cannot be named.
						const pullRequest: SessionRepositoryScope | undefined =
							prReviewId === undefined && prReplyId === undefined
								? undefined
								: Option.match(
										Option.orElse(target, () => replyTarget),
										{
											onNone: (): SessionRepositoryScope => "unreadable",
											onSome: ({ repository, number }) => ({ repository, number }),
										},
									)
						// An unattended pass that cannot name its pull request has nothing it may read.
						if (pullRequest === "unreadable" && autonomous) {
							observability.outcome = "error"
							yield* failUnfinished("start_failed", PULL_REQUEST_UNREADABLE)
							observability.failureReason = "PullRequestUnreadable"
							input.session.endTurn(input.messageId, {
								reason: "error",
								error: PULL_REQUEST_UNREADABLE,
							})
							yield* annotateTurn()
							return undefined
						}
						const dataSourcesSection = input.probe
							? undefined
							: yield* dataSourcesContext(agent, origin, rawToolExecutor, runTenant, {
									sessionId: input.sessionId,
									turnId: input.messageId,
								})
						// A review whose pull request is known starts with a bug hunt, in that rollout.
						const huntModel =
							prReviewId !== undefined &&
							autonomous &&
							Option.isSome(target) &&
							(yield* (yield* OrganizationFeatureFlagsService).flags(tenant.orgId))
								.reviewBugHunt
								? resolveReviewHuntModel(settings, tags)
								: Option.none()
						const model = yield* Match.value(agent.model).pipe(
							Match.when("triage", () =>
								Effect.succeed(resolveTriageModel(settings, tags, autonomous)),
							),
							Match.when("review", () =>
								reviews
									.reviewModel(tenant.orgId)
									.pipe(
										Effect.map((chosen) =>
											resolveReviewModel(
												settings,
												tags,
												chosen,
												autonomous && agent.autonomousReasoning === true,
												Option.isSome(huntModel),
											),
										),
									),
							),
							Match.exhaustive,
						)
						// What the pass runs on when the hunt comes to nothing, as it would have without one.
						const unhuntedModel = Option.isNone(huntModel)
							? model
							: yield* reviews
									.reviewModel(tenant.orgId)
									.pipe(
										Effect.map((chosen) =>
											resolveReviewModel(
												settings,
												tags,
												chosen,
												agent.autonomousReasoning === true,
											),
										),
									)
						return {
							runTenant,
							target,
							pullRequest,
							dataSourcesSection,
							model,
							unhuntedModel,
							huntModel,
						}
					}),
				)
				if (preflight === undefined) return
				const {
					runTenant,
					target,
					pullRequest,
					dataSourcesSection,
					model,
					unhuntedModel,
					huntModel,
				} = preflight

				// Clone the commit while the model reads the diff, rather than when its first source tool
				// asks and waits on it. Forked OUTSIDE the preflight connection scope so the background
				// fiber gets its own scope via `toolExecutor` instead of inheriting a closed one.
				if (Option.isSome(target)) {
					yield* toolExecutor
						.prepareRepository(runTenant, {
							repository: target.value.repository,
							ref: target.value.headSha,
						})
						.pipe(
							Effect.catch((error) =>
								Effect.logInfo("Could not prepare the review's checkout").pipe(
									Effect.annotateLogs({ sessionId: input.sessionId, error: error.message }),
								),
							),
							forkRequestScoped,
						)
				}
				// An investigation picks its commit from telemetry mid-pass, so warm the repositories it
				// could read instead: the deployed commit then clones from a filled mirror in seconds.
				if (investigationId !== undefined && !input.probe) {
					yield* forkRequestScoped(toolExecutor.prepareConnectedRepositories(runTenant))
				}
				const history = input.session.history()
				// Rebuilt from the turn's settings so the org's key, when there is one, replaces the runtime's.
				const openRouterClient = layerOpenRouterClient(settings)

				// The session recorded the user's message before the run started, so the transcript's tail is
				// this run's input rather than part of its history.
				// Read once: it is a SQL scan plus a decode, and it is a read-only snapshot.
				const spoken = Arr.filter(history, (message) => Str.trim(message.text) !== "")
				const latest = spoken.at(-1)
				// Unbound (a stage without Dynamic Workers), the agents run without `run_code`. Imported only
				// when bound: the adapter needs `cloudflare:workers`, which nothing outside workerd resolves.
				// A failed import is logged and the turn runs without the tool, never fails over it.
				const codeLoader = yield* CodeLoader
				const codeExecutor =
					input.probe !== undefined || agent.codeMode !== true || Option.isNone(codeLoader)
						? undefined
						: yield* Effect.tryPromise({
								try: () => import("@yielded/agent-platform-cloudflare/cloudflare-code-mode"),
								catch: (cause) =>
									new ChatRuntimeStepError({
										message: "Failed to load the code executor",
										cause,
									}),
							}).pipe(
								Effect.map(({ dynamicWorkerCodeExecutorLayer }) =>
									dynamicWorkerCodeExecutorLayer({ loader: codeLoader.value }),
								),
								Effect.catch((error) =>
									Effect.logWarning(
										"run_code unavailable: the code executor failed to load",
									).pipe(
										Effect.annotateLogs({ cause: String(error.cause) }),
										Effect.as(undefined),
									),
								),
							)
				// A restarted turn reads from its kickoff: what came after it is the attempt that died.
				const resume = input.resume
				const text = resume?.text ?? (latest?.role === "user" ? latest.text : "")
				const prior =
					resume !== undefined
						? Option.match(
								Arr.findFirstIndex(
									spoken,
									(message) =>
										message.role === "user" && message.id === resume.userMessageId,
								),
								{ onNone: () => spoken, onSome: (kickoff) => spoken.slice(0, kickoff) },
							)
						: latest?.role === "user"
							? spoken.slice(0, -1)
							: spoken
				// One per review turn: the close-out sees what the pass read and keeps what it saved.
				// Seeded from, and saved to, the turn's checkpoint, so its findings outlive a reset.
				const review: ReviewTurnState | undefined =
					prReviewId !== undefined && autonomous
						? checkpointedReviewState({
								kickoff: text,
								model: model.name,
								prior: yield* readCheckpoint,
								save: saveCheckpoint,
							})
						: undefined
				// The autonomous pass's tool calls show on the investigation row until its report is on its way. A failed write is logged and dropped: it is only a feed.
				const investigationFeed =
					investigationId !== undefined && autonomous
						? yield* makeProgressFeed({
								label: stepLabel,
								heartbeat: INVESTIGATION_PROGRESS_HEARTBEAT,
								write: (record) =>
									withDbBurst(
										investigations.recordProgress(tenant.orgId, investigationId, record),
									).pipe(
										Effect.catch((error) =>
											Effect.logWarning("Could not record investigation progress").pipe(
												Effect.annotateLogs({
													investigationId,
													error: error.message,
												}),
											),
										),
									),
							})
						: undefined
				// The tail lands while the row is still active, and the report's own write lands last. A
				// report that does not land hands the row back to the feed, since the pass goes on.
				const beforeReport = <A, E>(submit: Effect.Effect<A, E>) =>
					investigationFeed === undefined
						? submit
						: investigationFeed.flush.pipe(
								Effect.andThen(investigationFeed.pause),
								Effect.andThen(submit),
								Effect.onError(() => investigationFeed.resume),
							)
				const closeFeeds =
					investigationFeed === undefined
						? Effect.void
						: investigationFeed.flush.pipe(Effect.andThen(investigationFeed.close))
				const probeContext = {
					tenant: runTenant,
					executor: toolExecutor,
					messageId: input.messageId,
					append: (event: ChatEventInput) => {
						if (input.session.holdsTurn(input.messageId)) input.session.append(event)
					},
				}
				// The tool the turn answers through, bound to the session's row.
				const completion: MakeCompletion | undefined =
					investigationId !== undefined && input.probe === undefined
						? diagnosisCompletion(
								origin,
								(request) =>
									beforeReport(
										withDbBurst(
											investigations.submitDiagnosis(
												tenant.orgId,
												investigationId,
												request,
											),
										),
									),
								(probe) => suggestProbe(probeContext, probe),
							)
						: prReviewId !== undefined && review !== undefined
							? reviewCompletion(origin, review, (request) =>
									beforeReport(
										withDbBurst(
											reviews.submitReview(
												tenant.orgId,
												prReviewId,
												withPartialReason(request, outcome.failure()),
											),
										),
									).pipe(Effect.tap(() => clearCheckpoint)),
								)
							: Option.getOrUndefined(
									Option.map(Option.fromUndefinedOr(prReplyId), (prReplyId) =>
										replyCompletion(origin, {
											submit: (body, settle) =>
												withDbBurst(
													conversations.submitReply(
														tenant.orgId,
														prReplyId,
														body,
														settle,
													),
												),
											stageEdit: (edit) =>
												withDbBurst(
													conversations.stageEdit(tenant.orgId, prReplyId, edit),
												),
										}),
									),
								)
				const holdsTurn = () => input.session.holdsTurn(input.messageId)
				// Set once a bug hunt has briefed the review's pass.
				let hunted = false
				// Whether a conversation turn's run wrote its own ending (non-autonomous only).
				let recordedTerminal = false
				const finishConversation = () =>
					annotateConversationExit(observability, input.signal, { recordedTerminal, holdsTurn })
				const run = (turn: PhaseTurn) =>
					runChatTurn({
						sessionId: input.sessionId,
						messageId: input.messageId,
						tenant: runTenant,
						origin,
						toolExecutor,
						model: hunted ? model : unhuntedModel,
						...Option.match(Option.fromUndefinedOr(dataSourcesSection), {
							onNone: () => undefined,
							onSome: (dataSourcesSection) => ({ orgContext: dataSourcesSection }),
						}),
						...Option.match(Option.fromUndefinedOr(completion), {
							onNone: () => undefined,
							onSome: (completion) => ({ completion }),
						}),
						...(turn.closeOut === true ? { closeOut: true } : undefined),
						...Option.match(Option.fromUndefinedOr(turn.agent), {
							onNone: () => undefined,
							onSome: (agent) => ({ agent }),
						}),
						...Option.match(Option.fromUndefinedOr(codeExecutor), {
							onNone: () => undefined,
							onSome: (codeExecutor) => ({ codeExecutor }),
						}),
						...Option.match(Option.fromUndefinedOr(pullRequest), {
							onNone: () => undefined,
							onSome: (pullRequest) => ({ pullRequest }),
						}),
						text: turn.text,
						history: turn.history,
						...(hunted ? { bugHunted: true } : undefined),
						usage,
						// An abort clears the claim; the run notices at the next event rather than streaming into
						// a conversation that has moved on.
						holdsTurn,
						append: (event) => {
							if (input.probe && event.type === "turn-start" && event.task === undefined) return
							// The report call is the run ending, not a step of it.
							if (
								event.type === "tool-call" &&
								event.proposed !== true &&
								event.name !== agent.completion?.tool
							) {
								investigationFeed?.step(event.name, parseToolInput(event.input))
							}
							if (event.type === "turn-end" && event.task === undefined) {
								observability.outcome = event.reason
								// An autonomous pass ends when the runner says so, not when a run does.
								if (autonomous && event.reason !== "aborted")
									return outcome.hold(event.reason)
								const { reason, error } = event
								recordedTerminal = input.session.endTurn(
									input.messageId,
									error === undefined ? { reason } : { reason, error },
								)
								return
							}
							input.session.append(event)
						},
						// oxlint-disable-next-line effecttsgo/strict-effect-provide -- the turn's OpenRouter client is built per turn from its settings
					}).pipe(Effect.provide(openRouterClient))

				// A probe posts an assessment to the conversation without replacing the filed diagnosis.
				if (input.probe && investigationId !== undefined && origin.kind === "app") {
					const evidence = yield* collectProbeEvidence(
						probeContext,
						input.probe,
						probeCleanup.onCleanup,
					)
					if (!holdsTurn()) return yield* finishConversation()
					if (
						evidence.failure_reason === "access_denied" ||
						evidence.failure_reason === "unavailable"
					) {
						observability.outcome = "error"
						observability.failureReason = "ProbeReadUnavailable"
						input.session.endTurn(input.messageId, {
							reason: "error",
							error: "Maple could not access the probe evidence.",
						})
						yield* annotateTurn()
						return
					}
					input.session.beginProbeAssessment(input.messageId)
					observability.compactions = (yield* run({
						history: spoken,
						text: yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
							investigation_id: investigationId,
							probe: input.probe,
							evidence,
						}).pipe(
							Effect.orElseSucceed(
								() =>
									"Probe details unavailable. Report that the observation could not be verified.",
							),
						),
						agent: probeFollowUpAgent(agent),
					})).compactions
					yield* finishConversation()
					return
				}
				const rowCompletion = Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(row), (row) => AGENTS[row.kind].completion),
				)
				if (!autonomous || rowCompletion === undefined) {
					observability.compactions = (yield* run({ text, history: prior })).compactions
					yield* finishConversation()
					return
				}

				const hunt =
					review === undefined || Option.isNone(target) || Option.isNone(huntModel)
						? Effect.succeed({ agent, text })
						: withBugHunt(agent, {
								model: huntModel.value,
								checker: model,
								executor: toolExecutor,
								tenant: runTenant,
								pullRequest: target.value,
								headSha: target.value.headSha,
								kickoff: text,
								review,
								usage,
								// oxlint-disable-next-line effecttsgo/strict-effect-provide -- the turn's OpenRouter client is built per turn from its settings
							}).pipe(Effect.provide(openRouterClient))
				// Inside the phases, so a turn stopped while it hunts still settles its review.
				const autonomousTurn = hunt.pipe(
					Effect.tap((start) => Effect.sync(() => (hunted = start.text !== text))),
					Effect.flatMap((start) =>
						runAutonomousPhases({
							agent: start.agent,
							completion: rowCompletion,
							text: start.text,
							prior,
							outcome,
							holdsTurn,
							transcript: () => input.session.history(),
							run,
							ownKey: Option.isSome(orgKey),
							onCompactions: (compactions) => {
								observability.compactions = Num.sum(
									observability.compactions ?? 0,
									compactions,
								)
							},
							logAnnotations: { sessionId: input.sessionId, messageId: input.messageId },
						}),
					),
					Effect.andThen(closeFeeds),
				)

				// A turn that still holds its slot after the phases settles here, once (`runAutonomousTurn`).
				const settleTurn = withDbBurst(
					Effect.gen(function* () {
						if (prReviewId !== undefined && review !== undefined) {
							yield* fileSavedFindings({
								outcome,
								review,
								modelName: (hunted ? model : unhuntedModel).name,
								usage,
								submit: (request) =>
									reviews
										.submitReview(tenant.orgId, prReviewId, request)
										.pipe(Effect.tap(() => clearCheckpoint)),
							})
						}
						yield* failUnfinished(outcome.failure() ?? "no_report", NO_DIAGNOSIS_ERROR)
						input.session.endTurn(input.messageId, outcome.ending(rowCompletion.noReportMessage))
					}),
				)

				yield* runAutonomousTurn({ phases: autonomousTurn, settle: settleTurn, aborted, holdsTurn })
				yield* annotateTurn()
			})

		const program = Effect.gen(function* () {
			const reviews = yield* PrReviewService
			const { orgKey, customerId } = yield* withPgConnectionScope(
				Effect.gen(function* () {
					const key = yield* (yield* OrgOpenRouterKeyService).resolveForRun(tenant.orgId)
					yield* Effect.annotateCurrentSpan("maple.llm.byok", Option.isSome(key))
					// Resolved before the turn so the finalizer has nothing left to look up. A failed lookup
					// meters nothing rather than a guess: the org's own customer may be the wrong card.
					const customer = yield* (yield* BillingCustomerResolver).customerFor(tenant.orgId).pipe(
						Effect.asSome,
						Effect.catchTag("@maple/http/errors/BillingAccountPersistenceError", (error) =>
							Effect.logError(
								"Billing org lookup failed; this turn's AI usage is not metered",
							).pipe(
								Effect.annotateLogs({
									orgId: tenant.orgId,
									sessionId: input.sessionId,
									messageId: input.messageId,
									error: error.message,
								}),
								Effect.as(Option.none<BillingCustomerId>()),
							),
						),
					)
					return { orgKey: key, customerId: customer }
				}),
			)
			return yield* turnBody(orgKey).pipe(
				interruptOnAbort(input.signal, observability),
				// `ensuring`, not a trailing statement: a turn that failed, was aborted, or ran out of steps
				// still burned the tokens it burned, and the pre-`ensuring` shape billed none of them.
				Effect.ensuring(
					Effect.suspend(() =>
						Effect.andThen(
							Option.match(customerId, {
								onNone: () => Effect.void,
								onSome: (payer) =>
									meterTurn(input, payer, origin, usage, { ownKey: Option.isSome(orgKey) }),
							}),
							withPgConnectionScope(
								recordReviewCost(
									reviews,
									tenant.orgId,
									prReviewId,
									usage,
									Option.isSome(orgKey),
								),
							),
						),
					),
				),
			)
		}).pipe(
			Effect.ensuring(probeCleanup.fallback),
			Effect.tapCause((cause) => {
				observability.outcome = "error"
				observability.failureReason ??= "UnhandledTurnFailure"
				return annotateTurn().pipe(
					Effect.andThen(
						Effect.logError("Unhandled chat turn failure").pipe(
							Effect.annotateLogs({
								sessionId: input.sessionId,
								messageId: input.messageId,
								cause: summarizeCause(cause),
							}),
						),
					),
				)
			}),
			Effect.withSpan("chat.turn", {
				attributes: {
					orgId: tenant.orgId,
					"maple.chat.session": input.sessionId,
					"maple.chat.message_id": input.messageId,
					// Two values, so it groups. Without it "how many bot turns ran, and how many failed"
					// is answerable only by substring-matching the session id.
					"maple.chat.surface": surface,
				},
			}),
		)

		// A turn that failed is ended by the session once this returns (`ChatSession.runTurn`), with
		// stable copy: the detailed cause stays in server logs and the failed span. Run on the turn's
		// own runtime, whose exit is dropped for that reason. Always release inside `ensuring` so
		// outer interruption still disposes the runtime and flushes telemetry.
		yield* Effect.promise(() => runtime.runPromiseExit(program)).pipe(
			Effect.ensuring(releaseChatRuntime(runtime, input.env)),
		)
	})

/** The turn's code, loaded on first use for the startup-CPU reason `ChatSession.ts` gives. */
const loadModules = <A>(load: () => Promise<A>) =>
	Effect.tryPromise({
		try: load,
		catch: (cause) => new ChatRuntimeStepError({ message: "Failed to load the turn's modules", cause }),
	})
