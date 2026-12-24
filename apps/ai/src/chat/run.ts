/**
 * Running one agent turn into a chat session.
 *
 * The seam between the engine and the Durable Object: this module builds the run, the Durable
 * Object owns ordering and the turn slot, and `turn-runner.ts` owns tenancy, metering and the turn
 * span. Nothing here decides *when* a tool is called — that is the engine's job now.
 */
import { evaluatePermission } from "@maple/domain/permission"
import type { ChatMessage, ChatTurnOrigin } from "@maple/domain/chat-session"
import * as AgentRuntime from "@yielded/agent/agent-runtime"
import type { CodeExecutor } from "@yielded/agent/code-executor"
import type { RunBudgetHook } from "@yielded/agent/run-options"
import type * as RunEvent from "@yielded/agent/run-event"
import * as ThreadHistory from "@yielded/agent/thread-history"
import { ThreadId } from "@yielded/agent/identifiers"
import {
	Number as Num,
	Cause,
	Clock,
	Duration,
	Effect,
	Layer,
	Option,
	Schema,
	Stream,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { Prompt, Toolkit } from "effect/ai"
import type { McpToolExecutorApi } from "../mcp/dispatcher"
import { ApprovalRequired, type ToolUiPayload } from "../mcp/tools/llm-tools"
import { mcpToolPhrase } from "../mcp/tools/tool-lookup"
import { agentSessionSpanAttributes, type ResolvedModel } from "@maple/ai-platform/llm"
import { withRunSessionAttributes } from "@maple/ai-platform/genai-spans"
import { summarizeCause } from "@maple/backend-platform/describe-cause"
import { type AgentDefinition, agentForSession, chatAgent } from "./agents"
import { profileForTenant, profileForTurn } from "./profiles"
import { assessProposal } from "./probe-follow-up"
import { MUTATING_TOOL_NAMES } from "./permissions"
import {
	makeTextSanitizer,
	settledTurnEnd,
	toChatEvents,
	type ChatTurnEvent,
	type ProgramCall,
} from "./events"
import { buildReviewFanout } from "./review/fanout"
import { buildCodeMode, CODE_MODE_GUIDANCE, CODE_MODE_TOOLS } from "./code-mode"
import { buildChatToolkit, type SessionRepositoryScope } from "./maple-toolkit"
import { reportedCost } from "@maple/ai-platform/reported-cost"
import { accumulateUsage, type RunUsage } from "./usage"
import type { MakeCompletion } from "./completion"
import type { TenantContext } from "@maple/domain/http"

/**
 * The transcript the model starts from.
 *
 * Supplied as run options rather than retained by the engine: `ChatSession` is the authority on what
 * was said, and a second history owner would be a second answer to the same question.
 *
 * Bounded by count and characters, and that is the whole of it: the engine's compaction is
 * per-model-call and lives inside the run. Summarizing *across* turns is a separate design.
 */
export const promptFromHistory = (history: ReadonlyArray<ChatMessage>): ReadonlyArray<PromptMessage> => {
	const spoken = Arr.filter(history, (message) => Str.trim(message.text) !== "")

	// Bounded here as well as by the policy's context limit. Compaction acts once a request crosses
	// the limit; this keeps the *first* request of a long conversation from being the one that does.
	// Walk backwards so the newest turns are the ones kept — the tail is what the next turn needs.
	const kept: Array<Pick<ChatMessage, "role" | "text">> = []
	let chars = 0
	for (const message of Arr.reverse(spoken)) {
		if (kept.length >= MAX_REPLAYED_MESSAGES) break
		if (Num.sum(chars, message.text.length) > MAX_REPLAYED_CHARS && kept.length > 0) break
		const text = kept.length === 0 ? clipReplayedText(message.text) : message.text
		chars = Num.sum(chars, text.length)
		kept.push({ role: message.role, text })
	}
	kept.reverse()

	return Arr.map(kept, (message) => ({
		role: message.role === "user" ? ("user" as const) : ("assistant" as const),
		content: [{ type: "text" as const, text: message.text }],
	}))
}

/**
 * The newest message alone over the replay budget keeps its head and tail: a context preamble
 * leads and the ask trails, so the middle is what goes.
 */
const clipReplayedText = (text: string): string => {
	if (text.length <= MAX_REPLAYED_CHARS) return text
	const half = Math.floor(Num.divideUnsafe(Num.subtract(MAX_REPLAYED_CHARS, 64), 2))
	const omitted = Num.subtract(text.length, Num.multiply(half, 2))
	return `${Str.slice(0, half)(text)}\n\n[${omitted} characters omitted]\n\n${Str.slice(-half)(text)}`
}

/** The `n` of a program call's `<program call id>#<n>`: the order the program made its calls in. */
const programCallIndex = (callId: string): number => Number(Arr.lastNonEmpty(Str.split("#")(callId)))

/** One replayed turn, in the shape `Prompt.make` accepts. */
export interface PromptMessage {
	readonly role: "user" | "assistant"
	readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>
}

const MAX_REPLAYED_MESSAGES = 40
const MAX_REPLAYED_CHARS = 60_000

export interface ChatRunInput {
	readonly sessionId: string
	readonly messageId: string
	readonly tenant: TenantContext
	/** Who is driving this turn. Decides surface, ruleset, persona and labels — see `./profiles`. */
	readonly origin: ChatTurnOrigin
	readonly toolExecutor: McpToolExecutorApi
	/** Org-specific prompt text (its connected data sources), appended to the agent's persona. */
	readonly orgContext?: string
	readonly model: ResolvedModel
	/**
	 * The tool this run answers through, which the caller picks for the session's row and origin
	 * (`diagnosisCompletion`, `reviewCompletion`, `replyCompletion`). Absent or undefined (those return
	 * undefined for an origin that files nothing), the run answers in prose.
	 */
	readonly completion?: MakeCompletion | undefined
	/** This run is an autonomous pass's close-out: a report it files is a partial. */
	readonly closeOut?: boolean
	/**
	 * The pull request a review or reply session is about. Its diff and repository tools read
	 * this one whatever repository or number the model passes; `unreadable` withholds them.
	 */
	readonly pullRequest?: SessionRepositoryScope
	/** The agent to run as; defaults to the session's. The local review runner passes a variant. */
	readonly agent?: AgentDefinition
	/** Runs `run_code` programs for an agent that offers it; absent, the tool is not offered. */
	readonly codeExecutor?: Layer.Layer<CodeExecutor>
	/** A bug hunt already read this review's diff, so it is offered no child reviewers. */
	readonly bugHunted?: boolean
	/** Withhold the direct tools `run_code` can call, so reads go through programs. The eval's variant. */
	readonly codeOnly?: boolean
	/** The message the user just sent, which is this run's input. */
	readonly text: string
	readonly history: ReadonlyArray<ChatMessage>
	/** Accumulated across the run; `submit_diagnosis` reads it mid-run. */
	readonly usage: RunUsage
	/** False once the turn slot has been released, which stops the run writing into a moved-on session. */
	readonly holdsTurn: () => boolean
	readonly append: (event: ChatTurnEvent) => void
	/** Each `review_files` child as it ends, with the history it ran: the eval's record of it. */
	readonly onChildSettled?: (child: SettledChild) => void
}

/** A child reviewer's ending and the conversation it ran, when the history could be read. */
export interface SettledChild {
	readonly event: RunEvent.SubagentCompleted | RunEvent.SubagentFailed | RunEvent.SubagentInterrupted
	readonly history: Prompt.Prompt | undefined
}

export interface ChatRunOutcome {
	/** The run's completion tool (`submit_diagnosis`, `submit_review`) landed a report. */
	readonly submitted: boolean
	/**
	 * How many times the engine compacted this run's context.
	 *
	 * Reported because the limit that triggers it is set from measured prod traffic, and a limit set
	 * from traffic has to be watched against it. Compaction should be rare; routinely non-zero means
	 * either the bound is too tight or a run is carrying far more evidence than it is reading.
	 */
	readonly compactions: number
}

/**
 * Build and drain one run.
 *
 * The returned Effect settles when the run does. Every chat event it produces has already been
 * appended by the time it settles, and the terminal reason is whatever the engine reported — this
 * module never invents one.
 */
export const runChatTurn = (input: ChatRunInput) =>
	Clock.currentTimeMillis.pipe(Effect.flatMap((startedAt) => runChatTurnFrom(input, startedAt)))

const runChatTurnFrom = (input: ChatRunInput, startedAt: number) => {
	const agent = input.agent ?? agentForSession(input.sessionId)
	const profile = profileForTenant(profileForTurn(agent, input.origin), input.tenant)
	const sessionAttributes = agentSessionSpanAttributes(input.model.tags)
	const completion = input.completion?.({
		turnId: input.messageId,
		usage: input.usage,
		modelName: input.model.name,
		partial: input.closeOut === true,
		sessionAttributes,
		content: input.model.content,
	})
	// A review's turn state is fed by the Maple handlers the review_files children share, so a
	// group a child read counts as read, and `submit_review` checks the children's answers.
	const review = completion?.review
	// A call's UI payload, held until its result event is written. Never part of what the model reads.
	const uiByCall = new Map<string, ToolUiPayload>()
	// The same for a `run_code` program's calls (`<program call id>#<n>`), drawn when it settles.
	const programCalls = new Map<string, ProgramCall>()
	const maple = buildChatToolkit(
		input.toolExecutor,
		input.tenant,
		profile.ruleset,
		profile.toolSurface,
		input.model.content,
		sessionAttributes,
		review?.coverage.observe,
		(toolCallId, ui, call) =>
			Str.includes("#")(toolCallId)
				? programCalls.set(toolCallId, { ...call, callId: toolCallId, ui })
				: uiByCall.set(toolCallId, ui),
		input.pullRequest,
	)
	// Read-only tools only: a program cannot hold a proposal for approval, and a write it made before
	// failing could not be retried safely.
	const codeTools = Rec.fromEntries(
		Arr.filter(
			Rec.toEntries(maple.toolkit.tools),
			([name]) =>
				CODE_MODE_TOOLS.has(name) &&
				evaluatePermission(profile.ruleset, name) === "allow" &&
				!MUTATING_TOOL_NAMES.has(name),
		),
	)
	const codeMode =
		agent.codeMode === true && input.codeExecutor !== undefined
			? buildCodeMode(
					codeTools,
					maple.layer,
					input.codeExecutor,
					input.model.content,
					input.codeOnly === true,
				)
			: undefined
	// What the model is offered directly; the handlers still serve every Maple tool to programs.
	const direct =
		codeMode !== undefined && input.codeOnly === true
			? Toolkit.make(
					...Arr.filter(Rec.values(maple.toolkit.tools), (tool) => !(tool.name in codeTools)),
				)
			: maple.toolkit

	// A review's own pass may hand groups of a large pull request's files to child reviewers, who
	// read with the same tools, `run_code` included.
	const fanout = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(input.bugHunted === true ? undefined : review), (review) =>
			buildReviewFanout(
				Toolkit.merge(direct, ...(codeMode === undefined ? [] : [codeMode.toolkit])),
				input.model,
				input.usage,
				Num.sum(startedAt, Duration.toMillis(Duration.fromInputUnsafe(agent.budget.maxDuration))),
				codeMode === undefined ? undefined : CODE_MODE_GUIDANCE,
				Rec.keys(codeTools),
				review.childFindings,
			),
		),
	)

	const toolkit = Toolkit.merge(
		direct,
		...(completion === undefined ? [] : [completion.toolkit]),
		...(fanout === undefined ? [] : [fanout.toolkit]),
		...(codeMode === undefined ? [] : [codeMode.toolkit]),
	)
	const handlers = Layer.mergeAll(
		maple.layer,
		...(completion === undefined ? [] : [completion.layer]),
		...(codeMode === undefined ? [] : [codeMode.layer]),
		// The children run the parent's own tool handlers, so those are provided into the fan-out.
		...(fanout === undefined
			? []
			: [
					fanout.layer.pipe(
						Layer.provide(
							codeMode === undefined ? maple.layer : Layer.merge(maple.layer, codeMode.layer),
						),
					),
				]),
	)

	// Not declared to the engine, which would then require the tool on every call; see
	// `diagnosisCompletion`. A landed submission still settles the run, below.
	const prompt = Arr.join(
		[
			profile.prompt,
			...(input.orgContext === undefined ? [] : [input.orgContext]),
			...(codeMode === undefined ? [] : [CODE_MODE_GUIDANCE]),
		],
		"\n\n",
	)
	const run = chatAgent({ ...agent, prompt }, toolkit, input.model, {
		autonomous: input.origin.kind === "autonomous",
	})
	const usage = accumulateUsage(input.usage)
	const submitted = () => completion?.submitted() === true
	const budget: RunBudgetHook = {
		...usage,
		// A landed submission settles the run: the next model pull after its batch never starts. An
		// interrupt rather than a failure, so a settled run records no error.
		guard: (effect) => (submitted() ? Effect.interrupt : usage.guard(effect)),
	}

	// A gated tool is announced exactly like any other and refuses when dispatched, so only the
	// ruleset knows the call is a proposal.
	const isProposed = (name: string) => evaluatePermission(profile.ruleset, name) === "ask"

	let compactions = 0
	// One per turn: a hidden block straddles deltas, so the state that finds it has to as well.
	const sanitizer = makeTextSanitizer()
	const context = {
		messageId: input.messageId,
		isProposed,
		labelOf: mcpToolPhrase,
		uiOf: (toolCallId: string) => {
			const ui = uiByCall.get(toolCallId)
			uiByCall.delete(toolCallId)
			return ui
		},
		programCallsOf: (toolCallId: string) => {
			const calls = Arr.filter([...programCalls.values()], (call) =>
				Str.startsWith(`${toolCallId}#`)(call.callId),
			).sort((a, b) => Num.subtract(programCallIndex(a.callId), programCallIndex(b.callId)))
			Arr.forEach(calls, (call) => programCalls.delete(call.callId))
			return calls
		},
		sanitizer,
	}
	// The children's turns are saved to the run's own `ThreadHistory`, under their own thread ids.
	const childSettled = (event: RunEvent.RunEvent) =>
		input.onChildSettled === undefined ||
		(event._tag !== "SubagentCompleted" &&
			event._tag !== "SubagentFailed" &&
			event._tag !== "SubagentInterrupted")
			? Effect.void
			: ThreadHistory.ThreadHistory.pipe(
					Effect.flatMap((history) => history.load(event.childThreadId)),
					// A read that failed is not a child that saved nothing: say so, then go on without it.
					Effect.tapError((error) =>
						Effect.logWarning("Could not read a child reviewer's history").pipe(
							Effect.annotateLogs({ childThreadId: event.childThreadId, cause: String(error) }),
						),
					),
					Effect.option,
					Effect.map((history) =>
						input.onChildSettled?.({ event, history: Option.getOrUndefined(history) }),
					),
				)
	// Once the submission lands, the run's own ending (the guard's interrupt) is not the turn's.
	const settledTerminal = (event: RunEvent.RunEvent) =>
		submitted() &&
		(event._tag === "RunCompleted" || event._tag === "RunFailed" || event._tag === "RunInterrupted")

	return AgentRuntime.stream(run, input.text, {
		threadId: decodeThreadId(input.sessionId),
		history: Prompt.make(promptFromHistory(input.history)),
		// Not a budget: the ceilings live in the agent's policy. This is the only place the engine
		// reports token usage as it accrues — the event stream carries none — and `submit_diagnosis`
		// reads the running total mid-run, so a hook that merely observes is what fills it.
		budget,
		// Each call's cost as OpenRouter billed it, which is what the turn's AI credits charge.
		estimateCostMicrousd: reportedCost,
	}).pipe(
		// An abort clears the claim; the run notices at the next event rather than only after the
		// in-flight model call drains.
		Stream.takeWhile(() => input.holdsTurn()),
		Stream.runForEach((event) => {
			if (
				event._tag === "ToolCallDeclared" &&
				event.toolName === "investigate_probe" &&
				isProposed(event.toolName)
			) {
				return assessProposal(
					{ tenant: input.tenant, executor: input.toolExecutor },
					event.parameters,
				).pipe(
					Effect.map((decision) => {
						if (!input.holdsTurn()) return
						if (decision?.eligible) {
							for (const chat of toChatEvents(event, context)) input.append(chat)
						} else
							input.append({
								type: "text-delta",
								messageId: input.messageId,
								text: `\n\nNo probe was requested. ${decision?.reason ?? "Maple could not verify the proposed observation against recent traces."}`,
							})
					}),
				)
			}
			return Effect.andThen(
				childSettled(event),
				Effect.sync(() => {
					if (event._tag === "CompactionPerformed") compactions = Num.increment(compactions)
					if (
						(event._tag === "SubagentCompleted" ||
							event._tag === "SubagentFailed" ||
							event._tag === "SubagentInterrupted") &&
						event.usage !== undefined
					) {
						input.usage.delegated.modelCalls = Num.sum(
							input.usage.delegated.modelCalls,
							event.usage.modelCalls,
						)
						input.usage.delegated.input = Num.sum(
							input.usage.delegated.input,
							event.usage.inputTokens,
						)
						input.usage.delegated.output = Num.sum(
							input.usage.delegated.output,
							event.usage.outputTokens,
						)
						input.usage.delegated.costMicrousd = Num.sum(
							input.usage.delegated.costMicrousd,
							event.usage.costMicrousd,
						)
					}
					if (settledTerminal(event)) return
					for (const chat of toChatEvents(event, context)) input.append(chat)
				}),
			)
		}),
		// The gate's refusal is how a run stops on a proposal: the turn finished, it did not fail.
		Effect.catchIf(Schema.is(ApprovalRequired), () => Effect.void),
		// A landed submission makes any later failure moot, defects included; only an abort stays one.
		Effect.catchCause((cause) =>
			!submitted() || !input.holdsTurn()
				? Effect.failCause(cause)
				: Cause.hasInterruptsOnly(cause)
					? Effect.void
					: Effect.logWarning("Run failed after its submission landed").pipe(
							Effect.annotateLogs({ cause: summarizeCause(cause) }),
						),
		),
		Effect.tap(() =>
			Effect.sync(() => {
				if (submitted() && input.holdsTurn())
					for (const chat of settledTurnEnd(context)) input.append(chat)
			}),
		),
		// Once per turn, the tag alone: a model that wrote a tool call as prose answered with
		// nothing, and how often that happens is a question about the run's ending, not this turn.
		// `ensuring`, not `tap`, because a run that leaked and then failed is the interesting one.
		Effect.ensuring(
			Effect.suspend(() => {
				const leaked = sanitizer.leaked()
				return leaked === undefined
					? Effect.void
					: Effect.logWarning("Model wrote a tool call as text").pipe(
							Effect.annotateLogs({ leakedTag: leaked }),
						)
			}),
		),
		Effect.map((): ChatRunOutcome => ({
			submitted: completion?.submitted() ?? false,
			compactions,
		})),
		// One provide, so the run's services share a lifetime. `ChatSession` is the history owner,
		// which is why the engine's lives only for this provide. A run is an entry point: the Durable Object
		// invocation owns this scope and nothing outside it composes these layers. The model's own
		// client stays in the requirements channel, where the Durable Object's runtime answers it.
		Effect.provide([handlers, ThreadHistory.layer]),
		// The `review_files` children run on threads of their own; their spans still belong to this
		// session, so one review is one session.
		(run) =>
			Effect.flatMap(Effect.tracer, (tracer) =>
				Effect.withTracer(run, withRunSessionAttributes(tracer, sessionAttributes)),
			),
	)
}

const decodeThreadId = Schema.decodeSync(ThreadId)
