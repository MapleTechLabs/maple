// The standardised Maple AI-agent span — field catalog, value types, schema.
//
// Every AI framework speaks a different attribute dialect, but the dashboard
// wants one shape. This module owns that shape: a flat catalog of the GenAI
// attributes Maple reads (`AI_GENAI_FIELDS`), the value type each one decodes
// to, and the `AiAgentSpan` an integration produces. The mapping itself lives
// in `@maple/query-engine-integrations`; this file is data plus types, so the
// catalog is the single source of truth for field names, source keys and value
// types, and the wire schema is generated from it.
//
// Warehouse attributes arrive as `Map(String, String)`: `1234`, `true` and
// `["stop"]` are all strings on the wire, and a missing key reads back as `''`
// rather than as absent. The `type` tag on each field is what tells the decoder
// how to turn that string back into a value.

import { Schema, Array as Arr, Record as Rec, String as Str } from "effect"

/**
 * Row ceiling for one page of a session's spans. The handler asks the query for
 * one row past it, so an exactly-full page is distinguishable from one with a
 * page after it.
 */
export const AI_SESSION_SPANS_MAX_SPANS = 2_000

/** Vendor slug the ingest gateway stamped on the span. */
export const MAPLE_AI_VENDOR_ID_ATTR = "maple_ai.vendor.id"
/** Version of the vendor detection that produced the stamp, currently `"0"`. */
export const MAPLE_AI_VENDOR_VERSION_ATTR = "maple_ai.vendor.version"
/** The vendor's own session id, verbatim. */
export const MAPLE_AI_SESSION_ID_ATTR = "maple_ai.session.id"

/**
 * Prefix of the session id Maple synthesizes for a GenAI trace that carries no
 * {@link MAPLE_AI_SESSION_ID_ATTR}.
 *
 * The gateway stamps the session id only where the span carries a session key.
 * haystack, litellm, llamaindex, semantic_kernel, effect_ai and the `unknown:*`
 * buckets have none of their own and read only `gen_ai.conversation.id`, so a
 * trace whose emitter never sets it has no session to belong to. Each one IS
 * its own session: `trace:<TraceId>`, with the single trace as the whole
 * context. The prefix is what keeps the two id spaces apart, and it
 * is a colon-bearing shape no framework's own key is: read the id back with
 * {@link traceSessionTraceId} rather than testing the prefix by hand.
 */
export const MAPLE_AI_TRACE_SESSION_PREFIX = "trace:"

/** A W3C trace id as the warehouse stores it — 32 lowercase hex characters. */
const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/

/**
 * The trace id a synthesized session id names, or `undefined` when the id is a
 * vendor's own.
 *
 * A prefixed id that is not shaped like a trace id is `undefined` too. This
 * value reaches a warehouse `param.*`, so "looks like a trace id" is the
 * boundary check that keeps a forged one out of the trace-keyed read — it falls
 * through to the session-attribute read instead, where nothing carries it and
 * the caller gets the empty-session answer.
 */
export const traceSessionTraceId = (sessionId: string): string | undefined => {
	if (!Str.startsWith(MAPLE_AI_TRACE_SESSION_PREFIX)(sessionId)) return undefined
	const traceId = Str.slice(MAPLE_AI_TRACE_SESSION_PREFIX.length)(sessionId)
	return TRACE_ID_PATTERN.test(traceId) ? traceId : undefined
}

// Maple's native convention — the one dialect an app opts into deliberately
// rather than inheriting from a framework. These are ordinary span attributes
// an emitter writes itself, and Maple's own agents (`apps/ai` chat +
// investigations) are the first emitter.
//
// The whole AI surface sits under `maple_ai.`, these included. The session id
// used to be a bare `maple.session.id` — the browser-session/replay SDK's own
// key, which the replay read routes annotate their spans with, so every replay
// read surfaced as an agent session. The rule that avoids a repeat: `maple_*`
// is Maple-internal (like `maple_org_id`), `maple.*` belongs to the SDKs.
//
// The gateway strips `maple_ai.*` on the way in and re-stamps its own verdict,
// with the exceptions it does not own and lets through: the turn id, the
// dropped-messages counter and the model-duration clock (`PRESERVED_ATTRS` in
// `apps/ingest/src/ai_session.rs`).

/**
 * Groups every span of one conversation/investigation into one agent session.
 * The one key an emitter both writes and reads back: the gateway strips it with
 * the rest of the namespace, then re-stamps it verbatim as
 * {@link MAPLE_AI_SESSION_ID_ATTR}, which is why they are the same string.
 */
export const MAPLE_NATIVE_SESSION_ID_ATTR = "maple_ai.session.id"
/** Groups one turn's spans inside a session; lifted into `conversationId` read-side. */
export const MAPLE_NATIVE_TURN_ID_ATTR = "maple_ai.turn.id"

// `gen_ai.operation.name` is an open set. These group the semantic convention's
// operation names — plus `agent_step`, which the Vercel AI SDK emits and
// production data carries — into the five readings the product distinguishes.
// The ingest gateway counts calls; the page reads these to name a span's
// operation and to tell retrieval and memory work apart.
export const AI_INFERENCE_OPERATIONS = [
	"chat",
	"generate_content",
	"text_completion",
	"fetch_response",
] as const
/** Inference-shaped work that is not a model turn: an embedding is never an "llm call". */
export const AI_RETRIEVAL_OPERATIONS = ["embeddings", "retrieval"] as const
export const AI_TOOL_OPERATIONS = ["execute_tool"] as const
export const AI_AGENT_OPERATIONS = [
	"invoke_agent",
	"create_agent",
	"invoke_workflow",
	"plan",
	"agent_step",
] as const
/** The convention's memory-store operations: the agent's own bookkeeping, never
 *  a model turn or a tool call (`KNOWN_OPS` in `apps/ingest/src/ai_session/usage.rs`).
 *  A memory span never opens a turn. */
export const AI_MEMORY_OPERATIONS = [
	"search_memory",
	"create_memory",
	"update_memory",
	"upsert_memory",
	"delete_memory",
	"create_memory_store",
	"delete_memory_store",
] as const
/**
 * Count of whole oldest messages dropped from `gen_ai.input.messages` to fit
 * the emitter's attribute budget. Write-only diagnostics: nothing decodes it,
 * it is visible in raw span attributes.
 */
export const MAPLE_GENAI_INPUT_MESSAGES_DROPPED_ATTR = "maple_ai.input_messages_dropped"
/**
 * Wall-clock milliseconds from request start to the terminal stream event —
 * the model's actual latency. The span's own duration cannot carry this: the
 * span stays open while downstream consumers (SSE, durable writes) drain the
 * stream, so it systematically overstates the model. Write-only diagnostics.
 * Emitter-written like the two above, so it must appear in `PRESERVED_ATTRS`
 * or the gateway's namespace strip drops it.
 */
export const MAPLE_GENAI_MODEL_DURATION_MS_ATTR = "maple_ai.model_duration_ms"
/**
 * `true` on a Maple agent span whose prompts, completions and tool payloads were left out because
 * the run served a customer org. Outside `maple_ai.`, so the gateway's namespace strip keeps it.
 */
export const MAPLE_GENAI_CONTENT_REDACTED_ATTR = "maple.genai.content_redacted"

/**
 * Every fact Agent Sessions aggregates or filters on, as the ingest gateway
 * decided it for one span (`apps/ingest/src/ai_session/facts.rs`, `usage.rs`).
 * `ai_trace_index_mv` projects these and holds no vendor rule, and the detail
 * page reads the same ones, so the list and the page cannot disagree.
 *
 * - `llmCall`: `"1"` on the model call, `"0"` on every other stamped span. Its
 *   presence is what says the gateway decided the rest; a span without it is
 *   not agent work to any count.
 * - `toolCall`, `error`: `"1"` where they hold, absent otherwise. `toolCall`
 *   is `"0"` on the copy a call paused for a human's approval leaves, by its
 *   framework's explicit mark (Google ADK, OpenAI Agents up to 0.22.0,
 *   pydantic-ai, LlamaIndex's own tracer): that copy is neither a call nor a
 *   failure, and a call rejected after it counts none.
 * - `model`, `agentName`, `toolName`, `responseId`: the first non-empty value
 *   across the dialects' keys; `responseId` on model calls.
 * - `toolDescription` (on tool calls) and `toolErrorResult` (a failed tool
 *   call's result), cut by the gateway.
 * - The usage buckets, on the model call alone: `inputTokens` the uncached
 *   prompt, `outputTokens` the visible completion, a span's total the plain
 *   sum of the five; `cost` in USD as the emitter priced the call. An agent or
 *   workflow wrapper repeating its calls' usage carries none.
 *
 * Gateway-owned: stripped from customer input with the rest of the namespace.
 */
export const MAPLE_AI_STAMP_ATTRS = {
	llmCall: "maple_ai.llm_call",
	toolCall: "maple_ai.tool_call",
	error: "maple_ai.error",
	model: "maple_ai.model",
	agentName: "maple_ai.agent.name",
	toolName: "maple_ai.tool.name",
	responseId: "maple_ai.response.id",
	toolDescription: "maple_ai.tool.description",
	toolErrorResult: "maple_ai.tool.error_result",
	inputTokens: "maple_ai.usage.input_tokens",
	cacheReadTokens: "maple_ai.usage.cache_read_tokens",
	cacheWriteTokens: "maple_ai.usage.cache_write_tokens",
	outputTokens: "maple_ai.usage.output_tokens",
	reasoningTokens: "maple_ai.usage.reasoning_tokens",
	cost: "maple_ai.usage.cost",
} as const

/**
 * `gen_ai.system` values that were renamed when the attribute became `gen_ai.provider.name`.
 * Values not listed (`openai`, `anthropic`, ...) survived the rename unchanged. Read by the span
 * mapper and by the `ai_trace_index` view, so a provider reads the same in the list and the page.
 */
export const GENAI_LEGACY_SYSTEM_VALUES = {
	vertex_ai: "gcp.vertex_ai",
	gemini: "gcp.gemini",
	"az.ai.inference": "azure.ai.inference",
	"az.ai.openai": "azure.ai.openai",
	xai: "x_ai",
} as const satisfies Record<string, string>

export interface AiFieldDef {
	/** Primary source attribute key (the semconv key where one exists). */
	readonly key: string
	readonly type: "string" | "number" | "boolean" | "stringArray" | "json"
}

/**
 * The GenAI attributes Maple decodes, keyed by a camelCase field name that
 * mirrors the semconv path. `key` is the primary source key only — legacy
 * aliases are an integration concern and live in `ai-integrations.ts`, because
 * an alias is a statement about instrumentation, not about the convention.
 */
export const AI_GENAI_FIELDS = {
	operationName: { key: "gen_ai.operation.name", type: "string" },
	providerName: { key: "gen_ai.provider.name", type: "string" },

	requestModel: { key: "gen_ai.request.model", type: "string" },
	requestMaxTokens: { key: "gen_ai.request.max_tokens", type: "number" },
	requestChoiceCount: { key: "gen_ai.request.choice.count", type: "number" },
	requestTemperature: { key: "gen_ai.request.temperature", type: "number" },
	requestTopP: { key: "gen_ai.request.top_p", type: "number" },
	requestTopK: { key: "gen_ai.request.top_k", type: "number" },
	requestStopSequences: { key: "gen_ai.request.stop_sequences", type: "stringArray" },
	requestFrequencyPenalty: { key: "gen_ai.request.frequency_penalty", type: "number" },
	requestPresencePenalty: { key: "gen_ai.request.presence_penalty", type: "number" },
	requestEncodingFormats: { key: "gen_ai.request.encoding_formats", type: "stringArray" },
	requestSeed: { key: "gen_ai.request.seed", type: "number" },
	requestStream: { key: "gen_ai.request.stream", type: "boolean" },
	requestReasoningLevel: { key: "gen_ai.request.reasoning.level", type: "string" },
	requestPreviousResponseId: { key: "gen_ai.request.previous_response.id", type: "string" },
	requestStreamCursor: { key: "gen_ai.request.stream_cursor", type: "string" },

	responseId: { key: "gen_ai.response.id", type: "string" },
	responseModel: { key: "gen_ai.response.model", type: "string" },
	responseFinishReasons: { key: "gen_ai.response.finish_reasons", type: "stringArray" },
	responseStatus: { key: "gen_ai.response.status", type: "string" },
	responseTimeToFirstChunk: { key: "gen_ai.response.time_to_first_chunk", type: "number" },
	outputType: { key: "gen_ai.output.type", type: "string" },

	// usage: the emitter's cache keys, read only to tell a call that reported a
	// zero cache bucket (the gateway writes no zero bucket) from one that
	// reported none.
	usageCacheReadInputTokens: { key: "gen_ai.usage.cache_read.input_tokens", type: "number" },
	usageCacheCreationInputTokens: { key: "gen_ai.usage.cache_creation.input_tokens", type: "number" },
	// The gateway's verdicts and disjoint usage buckets — see
	// `MAPLE_AI_STAMP_ATTRS`.
	mapleLlmCall: { key: MAPLE_AI_STAMP_ATTRS.llmCall, type: "number" },
	mapleToolCall: { key: MAPLE_AI_STAMP_ATTRS.toolCall, type: "number" },
	mapleError: { key: MAPLE_AI_STAMP_ATTRS.error, type: "number" },
	mapleInputTokens: { key: MAPLE_AI_STAMP_ATTRS.inputTokens, type: "number" },
	mapleCacheReadTokens: { key: MAPLE_AI_STAMP_ATTRS.cacheReadTokens, type: "number" },
	mapleCacheWriteTokens: { key: MAPLE_AI_STAMP_ATTRS.cacheWriteTokens, type: "number" },
	mapleOutputTokens: { key: MAPLE_AI_STAMP_ATTRS.outputTokens, type: "number" },
	mapleReasoningTokens: { key: MAPLE_AI_STAMP_ATTRS.reasoningTokens, type: "number" },
	mapleCost: { key: MAPLE_AI_STAMP_ATTRS.cost, type: "number" },

	conversationId: { key: "gen_ai.conversation.id", type: "string" },
	conversationCompacted: { key: "gen_ai.conversation.compacted", type: "boolean" },

	agentId: { key: "gen_ai.agent.id", type: "string" },
	agentName: { key: "gen_ai.agent.name", type: "string" },
	agentDescription: { key: "gen_ai.agent.description", type: "string" },
	agentVersion: { key: "gen_ai.agent.version", type: "string" },

	toolName: { key: "gen_ai.tool.name", type: "string" },
	toolCallId: { key: "gen_ai.tool.call.id", type: "string" },
	toolDescription: { key: "gen_ai.tool.description", type: "string" },
	toolType: { key: "gen_ai.tool.type", type: "string" },
	toolCallArguments: { key: "gen_ai.tool.call.arguments", type: "json" },
	toolCallResult: { key: "gen_ai.tool.call.result", type: "json" },
	toolDefinitions: { key: "gen_ai.tool.definitions", type: "json" },

	systemInstructions: { key: "gen_ai.system_instructions", type: "json" },
	inputMessages: { key: "gen_ai.input.messages", type: "json" },
	outputMessages: { key: "gen_ai.output.messages", type: "json" },

	dataSourceId: { key: "gen_ai.data_source.id", type: "string" },
	retrievalQueryText: { key: "gen_ai.retrieval.query.text", type: "string" },
	retrievalTopK: { key: "gen_ai.retrieval.top_k", type: "number" },
	retrievalDocuments: { key: "gen_ai.retrieval.documents", type: "json" },

	memoryStoreId: { key: "gen_ai.memory.store.id", type: "string" },
	memoryRecordId: { key: "gen_ai.memory.record.id", type: "string" },
	memoryRecordCount: { key: "gen_ai.memory.record.count", type: "number" },
	memoryQueryText: { key: "gen_ai.memory.query.text", type: "string" },
	memoryRecords: { key: "gen_ai.memory.records", type: "json" },

	embeddingsDimensionCount: { key: "gen_ai.embeddings.dimension.count", type: "number" },

	evaluationName: { key: "gen_ai.evaluation.name", type: "string" },
	evaluationScoreValue: { key: "gen_ai.evaluation.score.value", type: "number" },
	evaluationScoreLabel: { key: "gen_ai.evaluation.score.label", type: "string" },
	evaluationExplanation: { key: "gen_ai.evaluation.explanation", type: "string" },

	promptName: { key: "gen_ai.prompt.name", type: "string" },
	promptVersion: { key: "gen_ai.prompt.version", type: "string" },

	workflowName: { key: "gen_ai.workflow.name", type: "string" },

	// gateway routing — a gateway that tries several upstream providers for one
	// generation (OpenRouter Broadcast) emits one child span per attempt, with the
	// provider it went to and the HTTP status that sent it to the next one. A
	// failed attempt whose generation succeeded is a retry, not a failure.
	attemptIndex: { key: "span.metadata.attempt_index", type: "number" },
	attemptStatusCode: { key: "span.metadata.status_code", type: "number" },
	attemptProvider: { key: "trace.metadata.openrouter.provider_name", type: "string" },

	// core semconv attributes AI spans carry — see `AI_CORE_FIELDS`
	errorType: { key: "error.type", type: "string" },
	serverAddress: { key: "server.address", type: "string" },
	serverPort: { key: "server.port", type: "number" },
} as const satisfies Record<string, AiFieldDef>

export type AiGenAiField = keyof typeof AI_GENAI_FIELDS

/**
 * Attributes AI spans happen to carry that are not AI signal: the plain
 * core-semconv keys every ordinary HTTP client span in the trace has too, and
 * a gateway's un-namespaced routing metadata, whose generic `span.metadata.*`
 * keys any instrumentation might stamp. The mapper refuses to treat one as
 * evidence that a span is an AI span.
 */
export const AI_CORE_FIELDS: ReadonlySet<AiGenAiField> = new Set([
	"errorType",
	"serverAddress",
	"serverPort",
	"attemptIndex",
	"attemptStatusCode",
	"attemptProvider",
])

/**
 * `gen_ai.prompt.variable.<name>` is a TEMPLATED attribute: the key carries the
 * variable name, so there is no single key to look up and it cannot live in
 * `AI_GENAI_FIELDS` alongside the fixed keys. The mapper collects it by prefix.
 */
export const AI_PROMPT_VARIABLE_PREFIX = "gen_ai.prompt.variable."

/** Value a field of the given `type` decodes to. */
export type AiFieldValue<T extends AiFieldDef["type"]> = T extends "string"
	? string
	: T extends "number"
		? number
		: T extends "boolean"
			? boolean
			: T extends "stringArray"
				? readonly string[]
				: unknown

/** Every catalog field, optional, typed from its `type` tag. */
export type AiGenAiValues = {
	readonly [F in AiGenAiField]?: AiFieldValue<(typeof AI_GENAI_FIELDS)[F]["type"]>
}

/** The same, writable — what an integration's `refine` hook mutates. */
export type MutableAiGenAiValues = {
	-readonly [F in AiGenAiField]?: AiFieldValue<(typeof AI_GENAI_FIELDS)[F]["type"]>
}

export interface AiAgentSpan {
	readonly traceId: string
	readonly spanId: string
	readonly parentSpanId: string
	readonly spanName: string
	readonly spanKind: string
	readonly serviceName: string
	readonly timestamp: string
	readonly durationMs: number
	readonly statusCode: string
	readonly statusMessage: string
	/** Maple AI envelope, stamped by the ingest gateway. */
	readonly sessionId?: string
	readonly vendorId?: string
	readonly vendorVersion?: string
	/**
	 * True when the span carried any recognised AI signal. False for the
	 * ordinary infrastructure spans that share an agent trace — they are
	 * returned rather than dropped, because the session view shows the whole
	 * agent context.
	 */
	readonly isAiSpan: boolean
	readonly genAi: AiGenAiValues
}

/** Schema per `type` tag, so the catalog also generates the schema. */
interface AiFieldValueSchemas {
	readonly string: Schema.String
	readonly number: Schema.Finite
	readonly boolean: Schema.Boolean
	readonly stringArray: Schema.$Array<Schema.String>
	readonly json: Schema.Unknown
}

const aiFieldValueSchemas: AiFieldValueSchemas = {
	string: Schema.String,
	number: Schema.Finite,
	boolean: Schema.Boolean,
	stringArray: Schema.Array(Schema.String),
	json: Schema.Unknown,
}

type AiGenAiFieldSchemas = {
	readonly [F in AiGenAiField]: Schema.optionalKey<AiFieldValueSchemas[(typeof AI_GENAI_FIELDS)[F]["type"]]>
}

// Generated from the catalog rather than written out, so the wire schema cannot
// drift from the field list. `Rec.fromEntries` erases the key/value
// correlation, hence the cast back to the mapped type above.
const aiGenAiFieldSchemas = Rec.fromEntries(
	Arr.map(Rec.toEntries(AI_GENAI_FIELDS), ([field, def]) => [
		field,
		Schema.optionalKey(aiFieldValueSchemas[def.type]),
	]),
) as AiGenAiFieldSchemas

export const AiGenAiValuesSchema = Schema.Struct(aiGenAiFieldSchemas)

export const AiAgentSpanSchema = Schema.Struct({
	traceId: Schema.String,
	spanId: Schema.String,
	parentSpanId: Schema.String,
	spanName: Schema.String,
	spanKind: Schema.String,
	serviceName: Schema.String,
	/** Warehouse datetime literal, e.g. `2026-08-19 10:33:25.825000000`. */
	timestamp: Schema.String,
	durationMs: Schema.Finite,
	statusCode: Schema.String,
	statusMessage: Schema.String,
	/** Maple AI envelope, stamped by the ingest gateway. */
	sessionId: Schema.optionalKey(Schema.String),
	vendorId: Schema.optionalKey(Schema.String),
	vendorVersion: Schema.optionalKey(Schema.String),
	/**
	 * False for the ordinary infrastructure spans that share an agent trace.
	 * They are returned rather than dropped: the session view shows the whole
	 * agent context, not only the spans carrying AI signal.
	 */
	isAiSpan: Schema.Boolean,
	genAi: AiGenAiValuesSchema,
})
