// BOUNDARY-FILE: captured message payloads are vendor JSON, walked as `unknown`.

// Prompts and replies an instrumentation captured as EVENTS rather than as span attributes: span
// events on the model call's span, or log records correlated to it by trace and span id.
//
// Read against the GenAI conventions v0.1.0 (`open-telemetry/semantic-conventions-genai`):
//  - `gen_ai.client.inference.operation.details` carries `gen_ai.input.messages`,
//    `gen_ai.output.messages` and `gen_ai.system_instructions`: the current shape, sent when
//    `OTEL_INSTRUMENTATION_GENAI_CAPTURE_CONTENT` is `EVENT_ONLY` or `SPAN_AND_EVENT`.
//  - `gen_ai.{system,user,assistant,tool}.message` and `gen_ai.choice`: one event per message,
//    gone from v0.1.0 and still what many instrumentations send.
//  - `gen_ai.content.prompt` / `gen_ai.content.completion`: the oldest span events.
//
// Everything becomes the attributes `mapAiSpan` already decodes, so one decoder reads a span
// whichever way its content arrived.

import { Array as Arr, Number as Num, Option, Record as Rec, Schema, String as Str } from "effect"
import * as CH from "@maple-dev/effect-orm/expr"
import { from, param } from "@maple-dev/effect-orm/clickhouse"
import * as Datasources from "@maple/domain/tinybird/datasources"
import { AI_GENAI_FIELDS, type AiAgentSpan } from "@maple/domain/gen-ai"
import { formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-engine/datetime"
import { inTraces, orgIdParam, paramTraceWindow } from "@maple/query-engine/ch/tables"
import { isRecord } from "./ai-messages"
import type { AiSessionSpansOutput } from "./ai-sessions"

/** One captured event of a span: a span event, or a log record correlated to the span. */
export interface AiContentEvent {
	readonly name: string
	readonly attributes: Readonly<Record<string, string>>
	/** A log record's body, as the row stores it (a map body is JSON text). Absent on a span event. */
	readonly body?: string | undefined
}

/** The convention's event that carries a whole call's content. */
export const AI_INFERENCE_DETAILS_EVENT = "gen_ai.client.inference.operation.details"

const INPUT_KEY = AI_GENAI_FIELDS.inputMessages.key
const OUTPUT_KEY = AI_GENAI_FIELDS.outputMessages.key
const SYSTEM_KEY = AI_GENAI_FIELDS.systemInstructions.key

/** The per-message events, and the role each stands for when its payload names none. */
const MESSAGE_EVENT_ROLES = {
	"gen_ai.system.message": "system",
	"gen_ai.user.message": "user",
	"gen_ai.assistant.message": "assistant",
	"gen_ai.tool.message": "tool",
}
const CHOICE_EVENT = "gen_ai.choice"
/** The oldest span events, and the attribute each keeps its text in. */
const LEGACY_CONTENT_EVENTS = {
	"gen_ai.content.prompt": "gen_ai.prompt",
	"gen_ai.content.completion": "gen_ai.completion",
}

const decodeJsonOption = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
const encodeJsonOption = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown))
const parseJson = (raw: string): unknown => Option.getOrUndefined(decodeJsonOption(raw))
const toJson = (value: unknown): string | undefined => Option.getOrUndefined(encodeJsonOption(value))

/** A value an attribute may hold as JSON text, decoded; text that is not JSON stays text. */
const decoded = (raw: string): unknown => {
	const text = Str.trimStart(raw)
	return Str.startsWith("{")(text) || Str.startsWith("[")(text) ? (parseJson(raw) ?? raw) : raw
}

/**
 * The message an event describes, wherever the emitter put it: a log record's body (a map, or bare
 * text), the `gen_ai.event.content` attribute some SDKs serialise it into, or plain attributes.
 */
const payloadOf = (event: AiContentEvent): Record<string, unknown> => {
	const body = event.body === undefined || event.body === "" ? undefined : decoded(event.body)
	if (isRecord(body)) return body
	if (typeof body === "string") return { content: body }
	const packed = event.attributes["gen_ai.event.content"]
	const unpacked = Option.getOrUndefined(Option.map(Option.fromUndefinedOr(packed), decoded))
	if (isRecord(unpacked)) return unpacked
	// Plain attributes: `gen_ai.*` keys describe the call, not the message.
	return Rec.map(
		Rec.filter(
			event.attributes,
			(_value, key) => !Str.startsWith("gen_ai.")(key) && key !== "event.name",
		),
		decoded,
	)
}

const hasContent = (message: Record<string, unknown>): boolean =>
	(message.content !== undefined && message.content !== "") ||
	message.tool_calls !== undefined ||
	message.parts !== undefined

/** A per-message event as the chat message it describes, or nothing when it carries no content. */
const inputMessageOf = (event: AiContentEvent, role: string): ReadonlyArray<Record<string, unknown>> => {
	const payload = payloadOf(event)
	const message = {
		...payload,
		role: typeof payload.role === "string" && payload.role !== "" ? payload.role : role,
		// A tool message answers one call: the events name it `id`, readers look for `tool_call_id`.
		...(role === "tool" && typeof payload.id === "string" && payload.tool_call_id === undefined
			? { tool_call_id: payload.id }
			: undefined),
	}
	return hasContent(message) ? [message] : []
}

/** A `gen_ai.choice` event as the reply message it describes, its finish reason kept on it. */
const choiceMessageOf = (event: AiContentEvent): ReadonlyArray<Record<string, unknown>> => {
	const payload = payloadOf(event)
	const inner = isRecord(payload.message) ? payload.message : payload
	const message = {
		...inner,
		role: typeof inner.role === "string" && inner.role !== "" ? inner.role : "assistant",
		...(typeof payload.finish_reason === "string" && payload.finish_reason !== ""
			? { finish_reason: payload.finish_reason }
			: undefined),
	}
	return hasContent(message) ? [message] : []
}

/** The decoder's rule for a content value: blank and JSON `null` both mean nothing was captured. */
const present = (value: string | undefined): value is string => {
	const text = Str.trim(value ?? "")
	return text !== "" && text !== "null"
}

/**
 * The content attributes a span's events stand for, keyed as `mapAiSpan` reads them. Empty when
 * the events carry no content (capture is off, or they are not GenAI events).
 */
export const contentAttributesOf = (events: ReadonlyArray<AiContentEvent>): Record<string, string> => {
	// The current convention wins: one event holds the whole call.
	const details = Arr.filter(events, (event) => event.name === AI_INFERENCE_DETAILS_EVENT)
	const detail = (key: string) =>
		Arr.findFirst(
			Arr.map(details, (event) => event.attributes[key]),
			present,
		)
	const fromDetails = Rec.getSomes({
		[INPUT_KEY]: detail(INPUT_KEY),
		[OUTPUT_KEY]: detail(OUTPUT_KEY),
		[SYSTEM_KEY]: detail(SYSTEM_KEY),
	})
	if (Rec.has(fromDetails, INPUT_KEY) || Rec.has(fromDetails, OUTPUT_KEY)) return fromDetails

	const input = Arr.flatMap(events, (event) =>
		Option.match(Rec.get<string, string>(MESSAGE_EVENT_ROLES, event.name), {
			onNone: () => [],
			onSome: (role) => inputMessageOf(event, role),
		}),
	)
	const output = Arr.flatMap(events, (event) => (event.name === CHOICE_EVENT ? choiceMessageOf(event) : []))
	const fromMessages = Rec.getSomes({
		[INPUT_KEY]: input.length === 0 ? Option.none() : Option.fromUndefinedOr(toJson(input)),
		[OUTPUT_KEY]: output.length === 0 ? Option.none() : Option.fromUndefinedOr(toJson(output)),
	})
	if (!Rec.isEmptyRecord(fromMessages)) return { ...fromDetails, ...fromMessages }

	// The oldest events keep the text under the attribute the span convention once used.
	const legacy = Arr.flatMap(events, (event) =>
		Option.match(Rec.get<string, string>(LEGACY_CONTENT_EVENTS, event.name), {
			onNone: () => [],
			onSome: (key): ReadonlyArray<readonly [string, string]> => {
				const value = event.attributes[key]
				return present(value) ? [[key, value]] : []
			},
		}),
	)
	return { ...fromDetails, ...Rec.fromEntries(legacy) }
}

/**
 * Whether the events hold a prompt or a reply. System instructions alone are not the conversation:
 * the messages of such a call may still be in its log records.
 */
export const holdsConversation = (events: ReadonlyArray<AiContentEvent>): boolean =>
	// Any key but the instructions: the current message keys and the older prompt and completion.
	Arr.some(Rec.keys(contentAttributesOf(events)), (key) => key !== SYSTEM_KEY)

/**
 * A GenAI span whose attributes hold neither prompt nor reply, so its events are worth a read.
 * Tool calls are left out: the conventions put no message event on them.
 */
export const lacksCapturedContent = (span: AiAgentSpan): boolean =>
	span.vendorId !== undefined &&
	span.genAi.inputMessages === undefined &&
	span.genAi.outputMessages === undefined &&
	span.genAi.mapleToolCall !== 1

/**
 * The row with the content its events carry, under the keys it does not already hold. A key the
 * span holds blank or as JSON `null` counts as not held: `mapAiSpan` reads both as absent.
 */
export const withContentEvents = (
	row: AiSessionSpansOutput,
	events: ReadonlyArray<AiContentEvent>,
): AiSessionSpansOutput => {
	const content = Rec.filter(contentAttributesOf(events), (_, key) => !present(row.spanAttributes[key]))
	return Rec.isEmptyRecord(content)
		? row
		: { ...row, spanAttributes: { ...row.spanAttributes, ...content } }
}

// --- the reads ---------------------------------------------------------------------------------

/** Spans of one page whose events are read: past it, later spans keep what their attributes held. */
export const AI_CONTENT_EVENT_MAX_SPANS = 500
/** Log records one read returns: about eight per call at the span cap. */
export const AI_CONTENT_LOG_MAX_ROWS = 4_000

/** A span that may be an event's subject: `traceId` and `spanId` together name it. */
export const contentEventKey = (traceId: string, spanId: string): string => `${traceId}:${spanId}`

const GENAI_EVENT_NAME = "startsWith(n, 'gen_ai.')"

export interface AiContentEventsOpts {
	/** The spans whose events are read. A span is named by its trace id and span id together. */
	readonly spans: ReadonlyArray<{ readonly traceId: string; readonly spanId: string }>
}

const traceIdsOf = (opts: AiContentEventsOpts) => Arr.dedupe(Arr.map(opts.spans, (span) => span.traceId))
const spanIdsOf = (opts: AiContentEventsOpts) => Arr.dedupe(Arr.map(opts.spans, (span) => span.spanId))
/**
 * Exactly the listed spans. The two id lists alone would also take span Y of trace A when the
 * page holds (A, X) and (B, Y); they stay in the read because they are what the indexes seek on.
 */
const isListedSpan = (traceId: CH.Expr<string>, spanId: CH.Expr<string>, opts: AiContentEventsOpts) =>
	CH.inList(
		CH.concat(traceId, CH.lit(":"), spanId),
		Arr.dedupe(Arr.map(opts.spans, (span) => contentEventKey(span.traceId, span.spanId))),
	)

export const aiSpanContentEventsRowSchema = Schema.Struct({
	traceId: Schema.String,
	spanId: Schema.String,
	eventsName: Schema.Array(Schema.String),
	eventsAttributes: Schema.Array(Schema.Record(Schema.String, Schema.String)),
})
export type AiSpanContentEventsOutput = typeof aiSpanContentEventsRowSchema.Type

/**
 * The `gen_ai.*` span events of the listed spans, in the order the span recorded them. Bounded by
 * the spans' own start window and their trace ids (`inTraces` seeks the traces' granules), and it
 * returns a row only for a span that holds such an event.
 */
export function aiSpanContentEventsQuery(opts: AiContentEventsOpts) {
	return from(Datasources.traces)
		.select(($) => ({
			traceId: $.TraceId,
			spanId: $.SpanId,
			eventsName: CH.untypedExpr<ReadonlyArray<string>>(
				`arrayFilter(n -> ${GENAI_EVENT_NAME}, EventsName)`,
			),
			eventsAttributes: CH.untypedExpr<ReadonlyArray<Record<string, string>>>(
				`arrayFilter((a, n) -> ${GENAI_EVENT_NAME}, EventsAttributes, EventsName)`,
			),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(param.dateTime("startTime")),
			$.Timestamp.lte(param.dateTime("endTime")),
			inTraces((id) => CH.inList(id, traceIdsOf(opts)), paramTraceWindow()),
			CH.inList($.SpanId, spanIdsOf(opts)),
			isListedSpan($.TraceId, $.SpanId, opts),
			CH.rawCond(`arrayExists(n -> ${GENAI_EVENT_NAME}, EventsName)`),
		])
		.limit(opts.spans.length)
		.format("JSON")
}

export const aiLogContentEventsRowSchema = Schema.Struct({
	traceId: Schema.String,
	spanId: Schema.String,
	name: Schema.String,
	body: Schema.String,
	attributes: Schema.Record(Schema.String, Schema.String),
	timestamp: Schema.String,
})
export type AiLogContentEventsOutput = typeof aiLogContentEventsRowSchema.Type

/**
 * The `gen_ai.*` log records correlated to the listed spans, oldest first. Never an open scan of
 * `logs`: the read is bounded by the org, the spans' own time window (the sort key's time bucket),
 * their trace ids (the `idx_trace_id` bloom filter) and span ids, and by a row cap.
 *
 * The name is read from the `event.name` attribute, where the gateway stores a record's event
 * name on every schema version (`logs.EventName` is computed from it since migration 0085).
 */
export function aiLogContentEventsQuery(opts: AiContentEventsOpts) {
	return from(Datasources.logs)
		.select(($) => ({
			traceId: $.TraceId,
			spanId: $.SpanId,
			name: $.LogAttributes.get("event.name"),
			body: $.Body,
			attributes: $.LogAttributes,
			timestamp: CH.toString_($.Timestamp),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Timestamp.gte(param.dateTime("startTime")),
			$.Timestamp.lte(param.dateTime("endTime")),
			CH.inList($.TraceId, traceIdsOf(opts)),
			CH.inList($.SpanId, spanIdsOf(opts)),
			isListedSpan($.TraceId, $.SpanId, opts),
			$.LogAttributes.get("event.name").like("gen_ai.%"),
		])
		.orderBy(["timestamp", "asc"])
		.limit(AI_CONTENT_LOG_MAX_ROWS)
		.format("JSON")
}

/** A span row's events, one per kept name, paired with its attributes by position. */
export const spanContentEvents = (row: AiSpanContentEventsOutput): ReadonlyArray<AiContentEvent> =>
	Arr.map(Arr.zip(row.eventsName, row.eventsAttributes), ([name, attributes]) => ({ name, attributes }))

/** A log row as the event it records. */
export const logContentEvent = (row: AiLogContentEventsOutput): AiContentEvent => ({
	name: row.name,
	attributes: row.attributes,
	body: row.body,
})

/** How long after a span ends its log records are still read: an event is stamped as it is emitted. */
const LOG_TRAIL_MS = 60_000
/** Each side of the spans' start times, for the sub-millisecond part the bounds drop. */
const EDGE_MS = 1_000

/**
 * The windows the two reads are bounded by: the spans' own start times for their span events, and
 * from the first start to a minute past the last end for their log records.
 */
export const contentEventWindows = (
	rows: ReadonlyArray<AiSessionSpansOutput>,
): Option.Option<{
	readonly spans: { readonly startTime: string; readonly endTime: string }
	readonly logs: { readonly startTime: string; readonly endTime: string }
}> =>
	Option.map(Arr.head(rows), (first) => {
		const start = parseWarehouseDateTime(first.timestamp)
		const extent = Arr.reduce(rows, { start, lastStart: start, end: start }, (acc, row) => {
			const at = parseWarehouseDateTime(row.timestamp)
			return {
				start: Num.min(acc.start, at),
				lastStart: Num.max(acc.lastStart, at),
				end: Num.max(acc.end, Num.sum(at, Math.ceil(Number(row.durationMs)))),
			}
		})
		const startTime = formatWarehouseDateTime(Num.subtract(extent.start, EDGE_MS))
		return {
			spans: { startTime, endTime: formatWarehouseDateTime(Num.sum(extent.lastStart, EDGE_MS)) },
			logs: { startTime, endTime: formatWarehouseDateTime(Num.sum(extent.end, LOG_TRAIL_MS)) },
		}
	})
