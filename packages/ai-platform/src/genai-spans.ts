/**
 * Gen-AI semconv content for Maple's own agents: the model call, the tool call and the agent pass.
 *
 * Effect AI's providers annotate the model-call span with the requested and served model, the
 * response id, the finish reasons, the output type and two token totals. Everything else the convention defines —
 * the provider name, the messages, the system instructions, the tool definitions, the cache and
 * reasoning buckets, the cost the provider billed, time to first chunk — is added here. Agent
 * Sessions reads all of it off the spans, and without it an investigation renders as a list of
 * models with no conversation in between.
 *
 * Only a run for Maple's own org records that content (see {@link GenAiContent}): every other run
 * keeps the counts, sizes, usage and timings, and marks the span `maple.genai.content_redacted`.
 *
 * Message and tool payloads are capped, and a capped value keeps its *shape*: the read side's
 * `json` decoder admits objects and arrays only, so degrading an over-budget value to a string would
 * make the attribute vanish rather than render truncated. Message lists drop whole oldest messages
 * first (counted in `maple_ai.input_messages_dropped`), then truncate oversized part payloads in
 * place; tool values are wrapped and truncated as objects.
 */
import {
	MAPLE_GENAI_CONTENT_REDACTED_ATTR,
	MAPLE_GENAI_INPUT_MESSAGES_DROPPED_ATTR,
	MAPLE_GENAI_MODEL_DURATION_MS_ATTR,
} from "@maple/domain/gen-ai"
import {
	Number as Num,
	Context,
	Duration,
	Effect,
	Exit,
	Fiber,
	Layer,
	Option,
	Predicate,
	Schema,
	Stream,
	Tracer,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import * as AiError from "effect/ai/AiError"
import type * as LanguageModel from "effect/ai/LanguageModel"
import type * as Prompt from "effect/ai/Prompt"
import * as Telemetry from "effect/ai/Telemetry"
import type * as Tool from "effect/ai/Tool"
import type * as Toolkit from "effect/ai/Toolkit"
import { coalesceDeltas } from "./coalesce-deltas"

/**
 * Per-attribute size budgets, in JSON characters.
 *
 * Input messages replay the whole transcript on every step, so that is the one that meets real
 * pressure. The tool budget is the primary limiter for tool results, not a backstop: upstream bounds
 * them at `MAX_TOOL_OUTPUT_BYTES` (50k, `mcp/tools/tool-output.ts`), six times this cap.
 */
/**
 * Whether a run's spans carry the conversation. Maple's traces land in its own org, readable by
 * every seat there, so only a run for that org records content; every other run is `"redact"`.
 */
export type GenAiContent = "record" | "redact"

/** `"record"` only when the run's org is Maple's internal org, and that org is configured. */
export const genAiContentFor = (orgId: string | undefined, internalOrgId: string | undefined): GenAiContent =>
	orgId !== undefined && internalOrgId !== undefined && orgId === internalOrgId ? "record" : "redact"

const INPUT_MESSAGES_BUDGET = 20_000
const OUTPUT_MESSAGES_BUDGET = 8_000
const TOOL_JSON_BUDGET = 8_000
const SYSTEM_INSTRUCTIONS_BUDGET = 8_000

type SerializedPart =
	| { readonly type: "text"; readonly content: string }
	| { readonly type: "tool_call"; readonly id: string; readonly name: string; readonly arguments: unknown }
	| { readonly type: "tool_call_response"; readonly id: string; readonly response: unknown }

interface SerializedMessage {
	readonly role: string
	readonly parts: ReadonlyArray<SerializedPart>
	readonly finish_reason?: string
}

const TRUNCATION_MARKER = "…[truncated]"

const truncated = (text: string, cap: number): string =>
	text.length > cap ? `${Str.slice(0, cap)(text)}${TRUNCATION_MARKER}` : text

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const encodeJsonOption = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown))

/** JSON that reports an unserializable value (a cycle, a bigint) as nothing. */
const stringify = (value: unknown): string | undefined => Option.getOrUndefined(encodeJsonOption(value))

/**
 * The convention's message part for one prompt part. Media is size and reasoning is
 * provider-hidden thought — neither is the conversation, so both are dropped.
 */
const promptPart = (
	part: Prompt.UserMessagePart | Prompt.AssistantMessagePart | Prompt.ToolMessagePart,
): ReadonlyArray<SerializedPart> => {
	switch (part.type) {
		case "text":
			return part.text === "" ? [] : [{ type: "text", content: part.text }]
		case "tool-call":
			return [{ type: "tool_call", id: part.id, name: part.name, arguments: part.params }]
		case "tool-result":
			return [{ type: "tool_call_response", id: part.id, response: part.result }]
		default:
			return []
	}
}

/** The prompt as `gen_ai.input.messages` documents it. System messages go to their own attribute. */
const inputMessages = (prompt: Prompt.Prompt): Array<SerializedMessage> => {
	const messages: Array<SerializedMessage> = []
	for (const message of prompt.content) {
		if (message.role === "system") continue
		const parts: Array<SerializedPart> = []
		for (const part of message.content) parts.push(...promptPart(part))
		messages.push({ role: message.role, parts })
	}
	return messages
}

/** `gen_ai.system_instructions`: an array of `{type, content}` parts, bounded like the messages. */
const systemInstructionsJson = (prompt: Prompt.Prompt): string | undefined => {
	const parts = Arr.flatMap(prompt.content, (message) =>
		message.role === "system" && message.content !== ""
			? [{ type: "text", content: message.content }]
			: [],
	)
	if (parts.length === 0) return undefined
	const json = encodeJson(parts)
	if (json.length <= SYSTEM_INSTRUCTIONS_BUDGET) return json
	const cap = Num.ReducerMax.combine(
		256,
		Math.floor(Num.divideUnsafe(SYSTEM_INSTRUCTIONS_BUDGET, parts.length)),
	)
	return encodeJson(Arr.map(parts, (part) => ({ ...part, content: truncated(part.content, cap) })))
}

/**
 * The finish reason in the convention's form. Effect AI hyphenates and pluralises tool calls; the
 * convention's enum is `tool_call`, and the read side matches `content_filter` as a refusal.
 */
export const semconvFinishReason = (reason: string): string =>
	reason === "tool-calls" ? "tool_call" : reason === "content-filter" ? "content_filter" : reason

/**
 * The parts the transformer is handed, typed as the decoded stream. From the chunk the response
 * schema rejected onwards they are the provider's own, undecoded (see the `deferDecodeFailure`
 * hunk in `patches/effect@…`): structurally the same, without the part brand or the `Usage` class
 * prototype, and minus what decoding defaults in. Of the fields read here that is `metadata` on a
 * finish part, which the OpenAI-compatible provider leaves off; both providers always build the
 * whole `usage` object, its leaves merely unchecked on that path.
 */
type ResponseParts = Parameters<Telemetry.SpanTransformer>[0]["response"]

type DecodedFinishPart = Extract<ResponseParts[number], { readonly type: "finish" }>

/** A finish part as either path hands it over: `metadata` is only there once decoded. */
type FinishPart = Omit<DecodedFinishPart, "metadata"> & {
	readonly metadata?: DecodedFinishPart["metadata"] | undefined
}

/**
 * What the model streamed back, folded into one assistant message.
 *
 * The finish part is returned alongside — absent when the stream ended early, which is exactly when
 * the partial message is worth keeping.
 */
const summarizeResponse = (response: ResponseParts) => {
	const parts: Array<SerializedPart> = []
	const open = new Map<string, { readonly type: "text"; content: string }>()
	let finish: FinishPart | undefined
	let errored = false
	for (const part of response) {
		switch (part.type) {
			case "text-delta": {
				const text = open.get(part.id)
				if (text === undefined) {
					const created = { type: "text" as const, content: part.delta }
					open.set(part.id, created)
					parts.push(created)
				} else {
					text.content = `${text.content}${part.delta}`
				}
				break
			}
			case "tool-call":
				parts.push({ type: "tool_call", id: part.id, name: part.name, arguments: part.params })
				break
			case "finish":
				finish = part
				break
			case "error":
				errored = true
				break
			default:
				break
		}
	}
	const message: SerializedMessage = {
		role: "assistant",
		parts: Arr.filter(parts, (part) => part.type !== "text" || part.content !== ""),
		...(finish === undefined ? undefined : { finish_reason: semconvFinishReason(finish.reason) }),
	}
	return { message, finish, failed: errored || finish?.reason === "error" }
}

/**
 * The payload's JSON prefix when it outweighs `cap`, or nothing when it fits unchanged. A payload
 * JSON cannot encode is always replaced — left in place, it would throw in `encodeMessage`.
 */
const oversizedPayloadPrefix = (value: unknown, cap: number): string | undefined => {
	const json = stringify(value)
	if (json === undefined) return truncated(String(value), cap)
	return json.length > cap ? `${Str.slice(0, cap)(json)}${TRUNCATION_MARKER}` : undefined
}

const boundPart = (part: SerializedPart, cap: number): SerializedPart => {
	switch (part.type) {
		case "text":
			return part.content.length > cap ? { ...part, content: truncated(part.content, cap) } : part
		case "tool_call": {
			const prefix = oversizedPayloadPrefix(part.arguments, cap)
			return prefix === undefined ? part : { ...part, arguments: prefix }
		}
		case "tool_call_response": {
			const prefix = oversizedPayloadPrefix(part.response, cap)
			return prefix === undefined ? part : { ...part, response: prefix }
		}
	}
}

/** First message the encoded list can start at and still fit — the newest is never dropped. */
const fitFrom = (encoded: ReadonlyArray<string>, budget: number): number => {
	let total = Arr.reduce(encoded, 1, (sum, json) => Num.increment(Num.sum(sum, json.length)))
	let start = 0
	while (total > budget && start < Num.decrement(encoded.length)) {
		total = Num.subtract(total, Num.increment(encoded[start]?.length ?? 0))
		start = Num.increment(start)
	}
	return start
}

const encodeMessage = (message: SerializedMessage): string =>
	stringify(message) ??
	encodeJson({ ...message, parts: Arr.map(message.parts, (part) => boundPart(part, 256)) })

/** Exported for tests. */
export const messagesJson = (
	messages: ReadonlyArray<SerializedMessage>,
	budget: number,
): { readonly json: string; readonly dropped: number } => {
	let rendered = messages
	// One serialization per message, so trimming to budget is a prefix-sum walk rather than a
	// re-stringify of the whole array per dropped message.
	let encoded = Arr.map(rendered, encodeMessage)
	let start = fitFrom(encoded, budget)
	// A single message can outweigh the whole budget — routinely, since a tool result may run to 50k
	// against the 20k input cap. Bound each surviving message's payloads, splitting its allowance
	// across its parts so a batch of parallel tool results shares one, and re-fit. A soft budget: JSON
	// escaping and the per-part floor can overshoot it, bounded, which beats losing the attribute.
	if (
		Arr.reduce(encoded.slice(start), 1, (sum, json) => Num.increment(Num.sum(sum, json.length))) > budget
	) {
		const perMessage = Math.floor(Num.divideUnsafe(budget, 8))
		rendered = Arr.map(rendered, (message, index) => {
			if (index < start) return message
			const cap = Num.ReducerMax.combine(
				256,
				Math.floor(Num.divideUnsafe(perMessage, Num.ReducerMax.combine(1, message.parts.length))),
			)
			return { ...message, parts: Arr.map(message.parts, (part) => boundPart(part, cap)) }
		})
		encoded = Arr.map(rendered, encodeMessage)
		start = fitFrom(encoded, budget)
	}
	return { json: `[${Arr.join(encoded.slice(start), ",")}]`, dropped: start }
}

/**
 * The dollar cost OpenRouter reported for the call, or nothing.
 *
 * OpenRouter is the only provider that prices a call in-band: with usage accounting on (see
 * `withPerCallFields` in `./Llm.ts`) the final usage object carries `cost`, and the provider passes
 * the raw usage through on the finish part. Maple never prices tokens itself.
 */
const reportedCost = (finish: FinishPart): number | undefined => reportedCostOf(finish.metadata)

/** The same, from a finish part's metadata, for hosts that price runs through the engine. */
export const reportedCostOf = (metadata: FinishPart["metadata"] | undefined): number | undefined => {
	const usage = metadata?.openrouter?.usage
	const cost = usage?.cost
	if (!(Predicate.isNumber(cost) && Number.isFinite(cost) && cost >= 0)) return undefined
	// On a BYOK key `cost` is only OpenRouter's fee; the provider bills the model price separately.
	const upstream = usage?.is_byok === true ? usage.cost_details?.upstream_inference_cost : undefined
	return Predicate.isNumber(upstream) && Number.isFinite(upstream) && upstream > 0
		? Num.sum(cost, upstream)
		: cost
}

export interface ModelCallTelemetry {
	/** `gen_ai.provider.name`. */
	readonly providerName: string
	/** `gen_ai.request.reasoning.level`, when the call asks for one. */
	readonly reasoningLevel?: string
	/** The agent-session identity every model-call span carries — see `agentSessionSpanAttributes`. */
	readonly sessionAttributes: Readonly<Record<string, string>>
	/** Whether the messages and system instructions go on the span; see {@link GenAiContent}. */
	readonly content: GenAiContent
}

/** One call's clock, read by the transformer when the stream ends. */
interface CallTiming {
	readonly startedMs: number
	firstChunkMs: number | undefined
	finishedMs: number | undefined
	/** 1 for the first attempt; a retry past the cap is 2 (see {@link ModelCallAttempts}). */
	readonly attempt: number
	/** The clock the two stamps above are read from, for a finish part that never passed the tap. */
	readonly now: () => number
}

/** The conversation itself, for a run that records content. */
const contentAttributes = (prompt: Prompt.Prompt, message: SerializedMessage) => {
	const input = messagesJson(inputMessages(prompt), INPUT_MESSAGES_BUDGET)
	const system = systemInstructionsJson(prompt)
	return {
		"gen_ai.input.messages": input.json,
		...(input.dropped > 0 ? { [MAPLE_GENAI_INPUT_MESSAGES_DROPPED_ATTR]: input.dropped } : undefined),
		...Option.match(Option.fromUndefinedOr(system), {
			onNone: () => undefined,
			onSome: (system) => ({ "gen_ai.system_instructions": system }),
		}),
		...(message.parts.length === 0
			? undefined
			: { "gen_ai.output.messages": messagesJson([message], OUTPUT_MESSAGES_BUDGET).json }),
	}
}

/** Counts and sizes in place of the conversation, for a run that redacts it. */
const redactedContentAttributes = (prompt: Prompt.Prompt, message: SerializedMessage) => ({
	[MAPLE_GENAI_CONTENT_REDACTED_ATTR]: true,
	"maple.genai.input_messages.count": Arr.filter(prompt.content, (entry) => entry.role !== "system").length,
	"maple.genai.system_instructions.chars": Arr.reduce(prompt.content, 0, (sum, entry) =>
		entry.role === "system" ? Num.sum(sum, entry.content.length) : sum,
	),
	"maple.genai.output_parts.count": message.parts.length,
})

const modelCallTransformer =
	(telemetry: ModelCallTelemetry, timing: CallTiming): Telemetry.SpanTransformer =>
	({ span, prompt, response }) => {
		// Read before the serialization below, which is this side's work and not the model's.
		const endedMs = timing.now()
		const { message, finish, failed } = summarizeResponse(response)
		const cost = Option.getOrUndefined(Option.map(Option.fromUndefinedOr(finish), reportedCost))
		// A finish part that reached the transformer without passing the tap was withheld: the run
		// rejected the response before it, and the transformer runs as the drained stream ends, which
		// is the moment the tap would have stamped.
		const rejected = finish !== undefined && timing.finishedMs === undefined
		const finishedMs = timing.finishedMs ?? (rejected ? endedMs : undefined)
		const attributes = {
			"gen_ai.provider.name": telemetry.providerName,
			"gen_ai.request.stream": true,
			...(timing.attempt === 1 ? undefined : { [MODEL_CALL_ATTEMPT_ATTR]: timing.attempt }),
			...Option.match(Option.fromUndefinedOr(telemetry.reasoningLevel), {
				onNone: () => undefined,
				onSome: (reasoningLevel) => ({ "gen_ai.request.reasoning.level": reasoningLevel }),
			}),
			...(telemetry.content === "record"
				? contentAttributes(prompt, message)
				: redactedContentAttributes(prompt, message)),
			...Option.match(Option.fromUndefinedOr(finish), {
				onNone: () => undefined,
				onSome: (finish) => ({
					// The provider already wrote these in Effect AI's hyphenated form; this runs after it.
					"gen_ai.response.finish_reasons": [semconvFinishReason(finish.reason)],
					"gen_ai.usage.input_tokens": finish.usage.inputTokens.total,
					"gen_ai.usage.output_tokens": finish.usage.outputTokens.total,
					"gen_ai.usage.cache_read.input_tokens": finish.usage.inputTokens.cacheRead,
					"gen_ai.usage.cache_creation.input_tokens": finish.usage.inputTokens.cacheWrite,
					"gen_ai.usage.reasoning.output_tokens": finish.usage.outputTokens.reasoning,
					...Option.match(Option.fromUndefinedOr(cost), {
						onNone: () => undefined,
						onSome: (cost) => ({ "gen_ai.usage.cost": cost }),
					}),
				}),
			}),
			// A provider failure surfaced as a stream part completes the stream, so the span exit stays
			// green — these are the record of it, and what the session view's failure counting reads.
			// A response the run rejected fails the stream, but it still carries the usage of a call the
			// model completed, and the same counting has to see it as the failure it was.
			...(failed
				? { "error.type": "provider_error", "gen_ai.response.status": "failed" }
				: rejected
					? { "error.type": "invalid_output", "gen_ai.response.status": "failed" }
					: undefined),
			// Seconds by convention. The span's own clock covers the whole stream lifetime, including
			// the consumer draining it, so these two are stamped as parts pass through instead — as each
			// is pulled, which is as close to the model as this side of the stream gets.
			...(timing.firstChunkMs === undefined
				? undefined
				: {
						"gen_ai.response.time_to_first_chunk": Num.divideUnsafe(
							Num.subtract(timing.firstChunkMs, timing.startedMs),
							1000,
						),
					}),
			...Option.match(Option.fromUndefinedOr(finishedMs), {
				onNone: () => undefined,
				onSome: (finishedMs) => ({
					[MAPLE_GENAI_MODEL_DURATION_MS_ATTR]: Num.subtract(finishedMs, timing.startedMs),
				}),
			}),
			...telemetry.sessionAttributes,
		}
		// @effect-diagnostics-next-line preferEffectRecord:off -- not a record type; Rec.toEntries would need a cast
		for (const [key, value] of Object.entries(attributes)) {
			if (value !== undefined) span.attribute(key, value)
		}
	}

/**
 * A model stream that produces nothing for this long is dead. Failing it hands the run to the
 * close-out; left alone, a stalled stream sat past the engine's duration rail until the
 * 15-minute stale sweep marked the investigation failed with nothing filed (seen 2026-09-14).
 * Generous, because a reasoning burst before the first token can run long.
 */
const MODEL_STREAM_IDLE_TIMEOUT = "2 minutes"

/**
 * One model call's whole stream, however steadily it emits. A runaway generation streamed for 577s
 * of a 600s review budget (2026-10-13) and never tripped the idle timeout.
 */
export const MODEL_CALL_TIMEOUT = "4 minutes"

const streamTimeout = (description: string): AiError.AiError =>
	new AiError.AiError({
		module: "Maple",
		method: "streamText",
		reason: new AiError.UnknownError({ description }),
	})

const idleTimeout = (): AiError.AiError =>
	streamTimeout(`Model stream produced nothing for ${MODEL_STREAM_IDLE_TIMEOUT}`)

const callTimeout = (): AiError.AiError =>
	streamTimeout(`Model stream did not finish within ${MODEL_CALL_TIMEOUT}`)

/**
 * How an unattended model call is attempted: past `cap` the call is asked again with `retry`
 * applied while the first attempt keeps going, on whatever is left of {@link MODEL_CALL_TIMEOUT}.
 *
 * A slow call is a long generation, not a stalled one: the 190-231s calls of 2026-10-15 streamed
 * 5-6k reasoning tokens at about 34 per second, first chunk at 14s. Only a retry that reasons less
 * returns sooner, which is why `retry` exists. Each attempt is held until it finishes, because the
 * engine never repeats a call that streamed content; that costs nothing but live streaming.
 */
export interface ModelCallAttempts {
	readonly cap: Duration.Duration
	/** What the retry changes, such as a lower reasoning effort; the identity repeats the call as it was. */
	readonly retry: <A, E, R>(stream: Stream.Stream<A, E, R>) => Stream.Stream<A, E, R>
	/** `gen_ai.request.reasoning.level` of the retry, when `retry` changes it. */
	readonly retryReasoningLevel?: string
}

/** Which attempt a model-call span is; only a retry past the cap carries it. */
const MODEL_CALL_ATTEMPT_ATTR = "maple_ai.model_call.attempt"

/**
 * Build a provider's language model so that every `streamText` call — the only call Maple makes, and
 * the only one effect-agent makes — annotates its own span.
 *
 * The transformer is provided per attempt because two of its numbers are per attempt: the first
 * chunk and the finish are timed as they pass through, and the transformer reads them when Effect AI
 * applies it, as the stream ends, including when it fails.
 */
export const instrumentLanguageModel = <R>(
	make: Effect.Effect<LanguageModel.LanguageModel, never, R>,
	telemetry: ModelCallTelemetry,
	instrumentation: {
		/** Join streamed deltas (see `coalesceDeltas`); for models only unattended runs use. */
		readonly coalesceDeltas?: boolean
		/** Race a retry against a long call (see {@link ModelCallAttempts}); for unattended runs only. */
		readonly attempts?: ModelCallAttempts
	} = {},
): Effect.Effect<LanguageModel.LanguageModel, never, R> =>
	make.pipe(
		Effect.map((service) => {
			const attempt = (
				options: Parameters<LanguageModel.LanguageModel["streamText"]>[0],
				ordinal: number,
			) =>
				Stream.unwrap(
					Effect.clockWith((clock) =>
						Effect.sync(() => {
							const now = () => clock.currentTimeMillisUnsafe()
							const timing: CallTiming = {
								startedMs: now(),
								firstChunkMs: undefined,
								finishedMs: undefined,
								attempt: ordinal,
								now,
							}
							return service.streamText(options).pipe(
								Stream.tap((part) =>
									timing.firstChunkMs === undefined || part.type === "finish"
										? Effect.sync(() => {
												timing.firstChunkMs ??= now()
												if (part.type === "finish") timing.finishedMs = now()
											})
										: Effect.void,
								),
								Stream.timeoutOrElse({
									duration: MODEL_STREAM_IDLE_TIMEOUT,
									orElse: () => Stream.fail(idleTimeout()),
								}),
								// After the idle timeout, which must keep seeing every raw delta.
								(stream) =>
									instrumentation.coalesceDeltas === true ? coalesceDeltas(stream) : stream,
								Stream.provideService(
									Telemetry.CurrentSpanTransformer,
									modelCallTransformer(
										ordinal === 1 ||
											instrumentation.attempts?.retryReasoningLevel === undefined
											? telemetry
											: {
													...telemetry,
													reasoningLevel:
														instrumentation.attempts.retryReasoningLevel,
												},
										timing,
									),
								),
							)
						}),
					),
				)
			const attempts = instrumentation.attempts
			return {
				...service,
				streamText: ((options: Parameters<LanguageModel.LanguageModel["streamText"]>[0]) =>
					(attempts === undefined
						? attempt(options, 1)
						: retriedPastCap(attempt, options, attempts)
					).pipe(
						Stream.interruptWhen(
							Effect.sleep(MODEL_CALL_TIMEOUT).pipe(Effect.andThen(Effect.fail(callTimeout()))),
						),
					)) as LanguageModel.LanguageModel["streamText"],
			}
		}),
	)

/**
 * The first attempt, replayed once it finishes inside the cap. Past the cap the retry starts beside
 * it and whichever answers first is replayed: cutting the first attempt threw away its 90s, and the
 * low-effort retry of an investigation took 83s more at the median (2026-11-16).
 */
/** A collected response whose finish part reports a provider failure. */
const answeredWithError = (parts: ReadonlyArray<unknown>): boolean =>
	Arr.some(
		parts,
		(part) =>
			Predicate.hasProperty(part, "type") &&
			part.type === "finish" &&
			Predicate.hasProperty(part, "reason") &&
			part.reason === "error",
	)

const retriedPastCap = <O, A, E, R>(
	attempt: (options: O, ordinal: number) => Stream.Stream<A, E, R>,
	options: O,
	attempts: ModelCallAttempts,
): Stream.Stream<A, E, R> =>
	Stream.unwrap(
		Effect.forkChild(Stream.runCollect(attempt(options, 1))).pipe(
			Effect.flatMap((first) =>
				Fiber.join(first).pipe(
					Effect.timeoutOption(attempts.cap),
					Effect.flatMap(
						Option.match({
							onSome: Effect.succeed,
							onNone: () =>
								Effect.logWarning("Model call past its attempt cap; racing a retry").pipe(
									Effect.annotateLogs({ capMillis: Duration.toMillis(attempts.cap) }),
									Effect.andThen(
										Effect.forkChild(
											Stream.runCollect(attempts.retry(attempt(options, 2))),
										).pipe(
											Effect.flatMap((retry) =>
												Effect.race(
													// A first attempt that answers with a failure waits for the retry,
													// and is only replayed when the retry fails too.
													Fiber.join(first).pipe(
														Effect.filterOrElse(
															(parts) => !answeredWithError(parts),
															(parts) =>
																Fiber.join(retry).pipe(
																	Effect.orElseSucceed(() => parts),
																),
														),
													),
													Fiber.join(retry),
												).pipe(Effect.ensuring(Fiber.interrupt(retry))),
											),
										),
									),
								),
						}),
					),
					Effect.ensuring(Fiber.interrupt(first)),
				),
			),
			Effect.map((parts) => Stream.fromIterable(parts)),
		),
	)

/**
 * `wrap` of the longest prefix of `text` that holds the tool budget once encoded.
 *
 * Encoding expands a character up to six-fold (a quote or backslash two-fold), so the prefix is re-cut
 * by half the measured excess until it fits: exact for quotes and backslashes, converging otherwise,
 * and never cutting to nothing because the text happened to be escape-heavy.
 */
const withinToolBudget = (text: string, wrap: (prefix: string) => string): string => {
	let prefix = Str.slice(0, TOOL_JSON_BUDGET)(text)
	let out = wrap(prefix)
	while (out.length > TOOL_JSON_BUDGET) {
		prefix = Str.slice(
			0,
			Num.subtract(
				prefix.length,
				Math.ceil(Num.divideUnsafe(Num.subtract(out.length, TOOL_JSON_BUDGET), 2)),
			),
		)(prefix)
		out = wrap(prefix)
	}
	return out
}

/** `{result: text}`, truncated so an oversized string still reads as its text, not an escaped prefix. */
const resultJson = (text: string): string =>
	withinToolBudget(text, (prefix) =>
		encodeJson({ result: prefix.length < text.length ? `${prefix}${TRUNCATION_MARKER}` : prefix }),
	)

/**
 * Bounded JSON for tool arguments and results; always an object or array, because the read side's
 * `json` decoder drops scalars and Maple's own tool results are strings. Exported for tests.
 */
export const toolCallJson = (value: unknown): string => {
	if (Predicate.isString(value)) return resultJson(value)
	if (!Predicate.isObjectOrArray(value)) return encodeJson({ result: value })
	const json = stringify(value)
	if (json === undefined) return resultJson("[unserializable value]")
	if (json.length <= TOOL_JSON_BUDGET) return json
	return withinToolBudget(json, (prefix) => encodeJson({ truncated: true, prefix }))
}

const EXECUTE_TOOL_SPAN_PREFIX = "execute_tool "

/**
 * The engine's `execute_tool` span, found from inside a tool handler.
 *
 * @yielded/agent's tool spans are content-free by design, and it runs a handler under a local span it
 * never exports (`AgentRuntime.toolkit.handle`) whose parent is the canonical `execute_tool` one — so
 * an `annotateCurrentSpan` there would land on a span nobody sees. Matched by the convention's span
 * name, not the engine's internal one, so a handler that already runs directly under the tool span
 * works the same.
 */
const isExecuteToolSpan = (span: Tracer.AnySpan): span is Tracer.Span =>
	span._tag === "Span" && Str.startsWith(EXECUTE_TOOL_SPAN_PREFIX)(span.name)

const executeToolSpan = (span: Tracer.Span): Option.Option<Tracer.Span> =>
	Str.startsWith(EXECUTE_TOOL_SPAN_PREFIX)(span.name)
		? Option.some(span)
		: Option.filter(span.parent, isExecuteToolSpan)

/** Handed back to whoever called the tool: the model, or a `run_code` program (`returned-to-caller`). */
const RETURNED_FAILURES: ReadonlySet<unknown> = new Set(["returned-to-model", "returned-to-caller"])

const isReturnedToolFailure = (span: Tracer.Span, exit: Exit.Exit<unknown, unknown>): boolean =>
	Exit.isFailure(exit) &&
	Str.startsWith(EXECUTE_TOOL_SPAN_PREFIX)(span.name) &&
	RETURNED_FAILURES.has(span.attributes.get("effect_agent.tool.failure_handling"))

/**
 * Export a returned tool failure as `Ok` + `error.type` rather than `Error`, so it stops opening error
 * issues while Agent Sessions still counts it failed (the gateway stamps `maple_ai.error` from
 * `error.type`). Propagated failures keep their Error span.
 */
export const withReturnedToolFailuresOk = (tracer: Tracer.Tracer): Tracer.Tracer =>
	Tracer.make({
		...Option.match(Option.fromUndefinedOr(tracer.context), {
			onNone: () => undefined,
			onSome: (context) => ({ context }),
		}),
		span(options) {
			const span = tracer.span(options)
			if (!Str.startsWith(EXECUTE_TOOL_SPAN_PREFIX)(options.name)) return span
			const end = span.end.bind(span)
			return Object.assign(span, {
				end: (endTime: bigint, exit: Exit.Exit<unknown, unknown>) => {
					if (!isReturnedToolFailure(span, exit)) return end(endTime, exit)
					if (span.attributes.get("error.type") === undefined)
						span.attribute("error.type", "ToolCallFailed")
					end(endTime, Exit.void)
				},
			})
		},
	})

const INVOKE_AGENT_SPAN_PREFIX = "invoke_agent "

/**
 * Stamp one run's session identity on every engine agent and tool span opened under it.
 *
 * The engine labels those spans with the thread they ran on, and a `review_files` child runs on a
 * thread of its own: the gateway filed its `invoke_agent` span (and any tool call it rejected
 * before a handler ran) under that thread, splitting one review across several sessions.
 */
export const withRunSessionAttributes = (
	tracer: Tracer.Tracer,
	sessionAttributes: Readonly<Record<string, string>>,
): Tracer.Tracer =>
	Tracer.make({
		...Option.match(Option.fromUndefinedOr(tracer.context), {
			onNone: () => undefined,
			onSome: (context) => ({ context }),
		}),
		span(options) {
			const span = tracer.span(options)
			if (
				Str.startsWith(INVOKE_AGENT_SPAN_PREFIX)(options.name) ||
				Str.startsWith(EXECUTE_TOOL_SPAN_PREFIX)(options.name)
			) {
				for (const [key, value] of Rec.toEntries(sessionAttributes)) span.attribute(key, value)
			}
			return span
		},
	})

/** Wraps the current tracer; put it over the telemetry layer with `Layer.provideMerge`. */
export const ReturnedToolFailuresOkLive = Layer.effect(
	Tracer.Tracer,
	Effect.map(Effect.tracer, withReturnedToolFailuresOk),
)

/**
 * Untraced on purpose: a span of its own would become the current span, one level further from the
 * `execute_tool` span this looks for.
 */
const annotateExecuteToolSpan = Effect.fnUntraced(function* (
	attributes: Readonly<Record<string, string | boolean>>,
) {
	const currentSpan = yield* Effect.option(Effect.currentSpan)
	const span = Option.flatMap(currentSpan, executeToolSpan)
	if (Option.isNone(span)) return
	for (const [key, value] of Rec.toEntries(attributes)) span.value.attribute(key, value)
})

/**
 * A failure as the span should read it: the message a tool failure carries, or the value itself.
 *
 * Unconstrained because this runs over every handler a toolkit registers, and a handler may also
 * fail with the engine's own `AiError` — which carries a message too, and a value that does not is
 * still better rendered than dropped.
 */
const failureText = (error: unknown): string =>
	Predicate.hasProperty(error, "message") && Predicate.isString(error.message)
		? error.message
		: String(error)

/**
 * Record a tool call's description, arguments and result — or failure — on its `execute_tool` span.
 *
 * `sessionAttributes` is the identity the model-call spans carry (`agentSessionSpanAttributes`). The
 * engine stamps only its thread id on a tool span, so without it the session view has nothing that
 * puts a tool call in the turn of the model call that asked for it.
 */
export const withToolCallContent = <A, E, R>(
	handler: Effect.Effect<A, E, R>,
	call: {
		readonly description?: string | undefined
		readonly params: unknown
		readonly sessionAttributes?: Readonly<Record<string, string>>
		/** Whether the arguments and result go on the span; see {@link GenAiContent}. */
		readonly content: GenAiContent
		/** How a failure reads on the span; a tool whose failure carries more than a message sets it. */
		readonly failureText?: (error: E) => string
	},
): Effect.Effect<A, E, R> => {
	const described = annotateExecuteToolSpan({
		...call.sessionAttributes,
		...(call.description === undefined || call.description === ""
			? undefined
			: { "gen_ai.tool.description": call.description }),
		...(call.content === "redact" ? { [MAPLE_GENAI_CONTENT_REDACTED_ATTR]: true } : undefined),
	})
	if (call.content === "redact") return Effect.andThen(described, handler)
	return described.pipe(
		Effect.andThen(annotateExecuteToolSpan({ "gen_ai.tool.call.arguments": toolCallJson(call.params) })),
		Effect.andThen(handler),
		Effect.tap((result) => annotateExecuteToolSpan({ "gen_ai.tool.call.result": toolCallJson(result) })),
		Effect.tapError((error) =>
			annotateExecuteToolSpan({
				"gen_ai.tool.call.result": toolCallJson((call.failureText ?? failureText)(error)),
			}),
		),
	)
}

/** What `Toolkit.toLayer` registers per tool: the handler and the services it captured. */
const isToolHandler = (entry: unknown): entry is Tool.Handler<string> =>
	Predicate.hasProperty(entry, "handler") &&
	Predicate.isFunction(entry.handler) &&
	Predicate.hasProperty(entry, "context")

/**
 * A handler layer the engine built for `tool` (`run_code`), with that handler recording its own
 * call content: the engine's `toLayer` call is out of `toolHandlersWithContent`'s reach, so the
 * span would carry neither arguments nor result. `failure` renders the tool's own failure type.
 */
/** One text argument of a tool call and how to rewrite it, for a model that often sends it malformed. */
export interface TextArgumentRewrite {
	readonly argument: string
	readonly rewrite: (value: string) => string
}

const rewriteTextArgument = <P>(
	params: P,
	{ argument, rewrite }: TextArgumentRewrite,
): P | Record<string, unknown> => {
	if (!Predicate.isObject(params) || !Predicate.hasProperty(params, argument)) return params
	const value = params[argument]
	return typeof value === "string" ? { ...params, [argument]: rewrite(value) } : params
}

export const toolLayerWithContent = <S extends Schema.Top, A, E, R>(
	tool: { readonly id: string; readonly failureSchema: S },
	layer: Layer.Layer<A, E, R>,
	failure: (failure: S["Type"]) => string,
	content: GenAiContent,
	/** Rewrites one text argument before the handler sees it; the span records the rewritten call. */
	rewrite?: TextArgumentRewrite,
): Layer.Layer<A, E, R> =>
	Layer.flatMap(layer, (context) => {
		const entry: unknown = context.mapUnsafe.get(tool.id)
		if (!isToolHandler(entry)) return Layer.succeedContext(context)
		const isOwnFailure = Schema.is(tool.failureSchema)
		const handler = (sent: unknown, handlerContext: unknown) => {
			const params = rewrite === undefined ? sent : rewriteTextArgument(sent, rewrite)
			const run: Effect.Effect<unknown, unknown> = Effect.suspend(() =>
				entry.handler(params, handlerContext),
			)
			// @effect-diagnostics-next-line anyUnknownInErrorContext:off -- a registered handler is type-erased
			return withToolCallContent(run, {
				params,
				content,
				failureText: (error) => (isOwnFailure(error) ? failure(error) : failureText(error)),
			})
		}
		return Layer.succeedContext(
			Context.makeUnsafe<A>(new Map([...context.mapUnsafe, [tool.id, { ...entry, handler }]])),
		)
	})

/**
 * A toolkit's handler map and its layer, with every handler recording its own call content.
 *
 * The one seam Maple has for this: @yielded/agent's `execute_tool` span is content-free, so a handler
 * registered straight through `toolkit.toLayer` produces a tool call Agent Sessions renders with no
 * arguments and no result. `submit_diagnosis` — whose arguments ARE the diagnosis report — shipped
 * that way. Wrapping is a whole-map operation rather than something each handler remembers, the
 * layer is built here rather than by the caller so there is no unwrapped map to register, and
 * `maple/no-raw-tool-layer` keeps `toLayer` out of every other module.
 *
 * The description comes off the toolkit rather than the caller, so the span records what the model
 * was actually given.
 */
export const toolHandlersWithContent = <
	Tools extends Record<string, Tool.Any>,
	Handlers extends Toolkit.HandlersFrom<Tools>,
>(
	toolkit: Toolkit.Toolkit<Tools>,
	handlers: Handlers,
	content: GenAiContent,
	sessionAttributes?: Readonly<Record<string, string>>,
) => {
	const entries = Rec.toEntries(handlers) as ReadonlyArray<
		readonly [string, (params: never, context: never) => Effect.Effect<unknown, unknown, unknown>]
	>
	const described = Rec.fromEntries(
		Arr.map(entries, ([name, handler]) => [
			name,
			(params: never, context: never) =>
				withToolCallContent(
					// @effect-diagnostics-next-line anyUnknownInErrorContext:off -- each handler keeps its own types; the map is re-typed as `Handlers` below
					Effect.suspend(() => handler(params, context)),
					{
						description: toolkit.tools[name]?.description,
						params,
						content,
						...Option.match(Option.fromUndefinedOr(sessionAttributes), {
							onNone: () => undefined,
							onSome: (sessionAttributes) => ({ sessionAttributes }),
						}),
					},
				),
		]),
	) as Handlers
	// oxlint-disable-next-line maple/no-raw-tool-layer -- the one place that may: the map is wrapped
	return { handlers: described, layer: toolkit.toLayer(described) }
}
