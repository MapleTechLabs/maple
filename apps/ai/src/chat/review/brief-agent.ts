/**
 * A brief agent: everything it needs in its first message, reads batched into a few turns, and one
 * `report` call that ends it. What the bug hunt's hunters and checkers are both made of.
 *
 * The opposite of a review pass, whose long conversation is sent again on every call. Its turns are
 * counted for it, because a model cannot see how many it has left.
 */
import * as Agent from "@yielded/agent/agent"
import { AgentPolicy } from "@yielded/agent/agent-policy"
import * as AgentRuntime from "@yielded/agent/agent-runtime"
import * as InMemory from "@yielded/agent/in-memory"
import * as Output from "@yielded/agent/output"
import { summarizeCause } from "@maple/backend-platform/describe-cause"
import { toolHandlersWithContent, withRunSessionAttributes } from "@maple/ai-platform/genai-spans"
import { agentSessionSpanAttributes, type ResolvedModel } from "@maple/ai-platform/llm"
import { reportedCost } from "@maple/ai-platform/reported-cost"
import type { TenantContext } from "@maple/domain/http"
import {
	Array as Arr,
	type Duration,
	Effect,
	Layer,
	Number as Num,
	Option,
	Schema,
	String as Str,
} from "effect"
import { LanguageModel, Prompt, Tool, Toolkit } from "effect/ai"
import type { McpToolExecutorApi } from "../../mcp/dispatcher"
import { MODEL_RETRIES } from "../budgets"
import type { SessionPullRequest } from "../maple-toolkit"
import { accumulateUsage, type RunUsage } from "../usage"

const MAX_READS = 16
const MAX_SEARCHES = 12
const MAX_READ_CHARS = 20_000
const MAX_SEARCH_CHARS = 6_000

/** The tool every brief agent answers through. */
export const REPORT = "report"

/** The pull request a brief agent reads, and who pays for it. */
export interface BriefAgentScope {
	readonly executor: McpToolExecutorApi
	readonly tenant: TenantContext
	readonly pullRequest: SessionPullRequest
	readonly headSha: string
	readonly usage: RunUsage
}

export const cut = (text: string, max: number) =>
	text.length > max ? `${Str.slice(0, max)(text)}\n… cut; ask for less` : text

/** One answer of a Maple tool, as text, and whether the call worked. */
export const askMaple = (scope: BriefAgentScope, tool: string, params: Readonly<Record<string, unknown>>) =>
	scope.executor
		.execute(scope.tenant, tool, { repository: scope.pullRequest.repository, ...params }, "chat")
		.pipe(
			Effect.map((result) => ({
				ok: result.isError !== true,
				text: Arr.join(
					Arr.flatMap(result.content, (part) => (part.type === "text" ? [part.text] : [])),
					"\n",
				),
			})),
			Effect.catch((error) => Effect.succeed({ ok: false, text: error.message })),
		)

const readCode = Tool.make("read_code", {
	description:
		"Read line ranges of files at the pull request's head. Pass every range you need in one call.",
	parameters: Schema.Struct({
		ranges: Schema.Array(
			Schema.Struct({
				path: Schema.String,
				start_line: Schema.optionalKey(Schema.NullOr(Schema.Number)),
				end_line: Schema.optionalKey(Schema.NullOr(Schema.Number)),
			}),
		),
	}),
	success: Schema.String,
})

const searchCode = Tool.make("search_code", {
	description:
		"Search the repository at the pull request's head with POSIX extended regexes. Pass every search in one call, each narrowed with `path` where you can.",
	parameters: Schema.Struct({
		searches: Schema.Array(
			Schema.Struct({
				pattern: Schema.String,
				path: Schema.optionalKey(Schema.NullOr(Schema.String)),
				context_lines: Schema.optionalKey(Schema.NullOr(Schema.Number)),
			}),
		),
	}),
	success: Schema.String,
})

/** The answers of several reads, asked for together and bounded together, saying what was left out. */
const many = <A>(items: ReadonlyArray<A>, max: number, each: (item: A) => Effect.Effect<string>) =>
	Effect.forEach(items.slice(0, max), each, { concurrency: 4 }).pipe(
		Effect.map((answers) =>
			Arr.join(
				[
					cut(Arr.join(answers, "\n\n"), MAX_READ_CHARS),
					...(items.length > max
						? [`Only the first ${max} of ${items.length} were answered; ask again for the rest.`]
						: []),
				],
				"\n\n",
			),
		),
	)

const turnsTaken = (prompt: Prompt.Prompt) =>
	Arr.filter(prompt.content, (message) => message.role === "assistant").length

/** The model, told on its last turn that it is the last. */
const reportingBy = <Provides, E, R>(
	model: Layer.Layer<Provides | LanguageModel.LanguageModel, E, R>,
	maxTurns: number,
): Layer.Layer<Provides | LanguageModel.LanguageModel, E, R> =>
	Layer.merge(
		model,
		Layer.effect(
			LanguageModel.LanguageModel,
			Effect.gen(function* () {
				const service = yield* LanguageModel.LanguageModel
				return {
					...service,
					streamText: ((options: Parameters<LanguageModel.LanguageModel["streamText"]>[0]) => {
						const prompt = Prompt.make(options.prompt)
						return service.streamText(
							turnsTaken(prompt) < Num.decrement(maxTurns)
								? options
								: {
										...options,
										prompt: Prompt.concat(
											prompt,
											`No more reads. Call ${REPORT} now with everything you have.`,
										),
									},
						)
					}) as LanguageModel.LanguageModel["streamText"],
				}
			}),
		).pipe(Layer.provide(model)),
	)

export interface BriefAgent<A> {
	readonly name: string
	readonly description: string
	readonly instructions: string
	readonly model: ResolvedModel
	/** Turns before it must report. Each sends everything it has read again. */
	readonly maxTurns: number
	readonly maxDuration: Duration.Input
	readonly report: { readonly description: string; readonly parameters: Schema.Codec<A> }
}

/** Run one, and return what it reported; none when it ended without a report. Never fails. */
export const runBriefAgent = <A>(
	scope: BriefAgentScope,
	spec: BriefAgent<A>,
	message: string,
): Effect.Effect<Option.Option<A>, never, Layer.Services<ResolvedModel["layer"]>> =>
	Effect.gen(function* () {
		const sessionAttributes = agentSessionSpanAttributes(spec.model.tags)
		let reported: Option.Option<A> = Option.none()
		const toolkit = Toolkit.make(
			readCode,
			searchCode,
			Tool.make(REPORT, {
				description: spec.report.description,
				parameters: Schema.Struct({ report: spec.report.parameters }),
				success: Schema.String,
			}),
		)
		const handlers = toolHandlersWithContent(
			toolkit,
			{
				read_code: ({ ranges }) =>
					many(ranges, MAX_READS, (range) =>
						askMaple(scope, "sandbox_read_file", {
							ref: scope.headSha,
							path: range.path,
							...(range.start_line == null ? undefined : { start_line: range.start_line }),
							...(range.end_line == null ? undefined : { end_line: range.end_line }),
						}).pipe(Effect.map(({ text }) => text)),
					),
				search_code: ({ searches }) =>
					many(searches, MAX_SEARCHES, (search) =>
						askMaple(scope, "sandbox_grep", {
							ref: scope.headSha,
							pattern: search.pattern,
							...(search.path == null ? undefined : { path: search.path }),
							...(search.context_lines == null
								? undefined
								: { context_lines: search.context_lines }),
						}).pipe(Effect.map(({ text }) => cut(text, MAX_SEARCH_CHARS))),
					),
				[REPORT]: ({ report }) =>
					Effect.sync(() => {
						reported = Option.some(report)
						return "Reported."
					}),
			},
			spec.model.content,
			sessionAttributes,
		)
		const agent = Agent.withModel(
			Agent.make(spec.name, {
				input: Schema.String,
				inputPrompt: (text: string) => text,
				output: Output.text(Schema.String),
				instructions: spec.instructions,
				description: spec.description,
				toolkit,
				policy: AgentPolicy.make({
					// The report is asked for at `maxTurns`; one more is room for a model that reads anyway.
					maxTurns: Num.increment(spec.maxTurns),
					maxToolCalls: Num.multiply(spec.maxTurns, 6),
					maxDuration: spec.maxDuration,
					tokenBudget: 1_500_000,
					completionReserveTokens: 16_000,
					toolConcurrency: 4,
					modelRetries: MODEL_RETRIES,
					onExhaustion: "fail",
				}),
			}),
			reportingBy(spec.model.layer, spec.maxTurns),
		)
		const usage = accumulateUsage(scope.usage)
		yield* AgentRuntime.run(agent, message, {
			estimateCostMicrousd: reportedCost,
			// A landed report ends the run: the next model call never starts.
			budget: {
				...usage,
				guard: (effect) => (Option.isNone(reported) ? usage.guard(effect) : Effect.interrupt),
			},
		}).pipe(
			// oxlint-disable-next-line effecttsgo/strict-effect-provide -- each brief agent is one run with its own tools and empty history
			Effect.provide(Layer.merge(handlers.layer, InMemory.layer)),
			(run) =>
				Effect.flatMap(Effect.tracer, (tracer) =>
					Effect.withTracer(run, withRunSessionAttributes(tracer, sessionAttributes)),
				),
			Effect.catchCause((cause) =>
				Option.isSome(reported)
					? Effect.void
					: Effect.logWarning("A brief agent failed").pipe(
							Effect.annotateLogs({ agent: spec.name, cause: summarizeCause(cause) }),
						),
			),
		)
		return reported
	})
