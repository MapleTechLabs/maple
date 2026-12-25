/**
 * The entity cards a model may embed in a reply, and the parser that lifts them out of its prose.
 *
 * The agent is taught to write `<<maple:trace|service|error|log:{…}>>` inline (see the chat
 * prompt); every consumer of a reply — the web transcript, a chat-platform bot — has to take them
 * back out before rendering the rest as markdown. The contract lives here so those renderings
 * cannot disagree about what counts as a card.
 *
 * The payloads are model output, not tool output, so each one is structurally checked before it
 * reaches a card — a payload missing a field, or with the wrong type in one, renders as text
 * rather than crashing the transcript. The *values* are still whatever the model wrote: a trace
 * id that decodes here may well name no trace.
 */
import { Number as Num, Option, Schema, String as Str } from "effect"

export const InlineTraceData = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	durationMs: Schema.Number,
	hasError: Schema.optionalKey(Schema.Boolean),
	spanCount: Schema.optionalKey(Schema.Number),
	services: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type InlineTraceData = typeof InlineTraceData.Type

export const InlineServiceData = Schema.Struct({
	name: Schema.String,
	/** Requests per minute — the unit every service-metric tool reports. */
	throughputRpm: Schema.optionalKey(Schema.Number),
	/** Percent, not a fraction: 45.45 means 45.45%. */
	errorRate: Schema.optionalKey(Schema.Number),
	/** Whichever percentile the tool returned; the card labels the one it was given. */
	p95Ms: Schema.optionalKey(Schema.Number),
	p99Ms: Schema.optionalKey(Schema.Number),
})
export type InlineServiceData = typeof InlineServiceData.Type

export const InlineErrorData = Schema.Struct({
	errorType: Schema.String,
	count: Schema.optionalKey(Schema.Number),
	affectedServices: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type InlineErrorData = typeof InlineErrorData.Type

export const InlineLogData = Schema.Struct({
	severity: Schema.String,
	body: Schema.String,
	serviceName: Schema.optionalKey(Schema.String),
	timestamp: Schema.optionalKey(Schema.String),
	traceId: Schema.optionalKey(Schema.String),
})
export type InlineLogData = typeof InlineLogData.Type

/** One run of prose, or one card, in the order the model wrote them. */
export type AnnotationSegment =
	| { type: "text"; content: string }
	| { type: "trace"; data: InlineTraceData }
	| { type: "service"; data: InlineServiceData }
	| { type: "error"; data: InlineErrorData }
	| { type: "log"; data: InlineLogData }

/**
 * Openers are deliberately loose. The prompt asks for `<<maple:type:{…}>>` on its
 * own line, but models routinely emit a single angle bracket, several cards on one
 * line, or a card mid-sentence — and anything the parser misses reaches the
 * markdown renderer, where `<maple:service:…>` reads as an unknown HTML tag and is
 * dropped. Accept every shape the model actually produces.
 */
const OPENER_RE = /<{1,2}maple:(trace|service|error|log):\s*/g

// `fromJsonString` folds the parse and the shape check into one decode, so a
// truncated or hallucinated payload comes back as `None` instead of throwing.
const decodeTrace = Schema.decodeUnknownOption(Schema.fromJsonString(InlineTraceData))
const decodeService = Schema.decodeUnknownOption(Schema.fromJsonString(InlineServiceData))
const decodeError = Schema.decodeUnknownOption(Schema.fromJsonString(InlineErrorData))
const decodeLog = Schema.decodeUnknownOption(Schema.fromJsonString(InlineLogData))

/** Scans a balanced `{…}` starting at `start`, string- and escape-aware. */
function scanJsonObject(text: string, start: number): number | null {
	if (text[start] !== "{") return null
	let depth = 0
	let inString = false
	let escaped = false

	for (let i = start; i < text.length; i = Num.increment(i)) {
		const ch = text[i]
		if (escaped) {
			escaped = false
			continue
		}
		if (ch === "\\") {
			if (inString) escaped = true
			continue
		}
		if (ch === '"') {
			inString = !inString
			continue
		}
		if (inString) continue
		if (ch === "{") depth = Num.increment(depth)
		else if (ch === "}") {
			depth = Num.decrement(depth)
			if (depth === 0) return Num.increment(i)
		}
	}
	return null
}

function decodeSegment(type: string, raw: string): AnnotationSegment | null {
	switch (type) {
		case "trace": {
			const decoded = decodeTrace(raw)
			return Option.isSome(decoded) ? { type: "trace", data: decoded.value } : null
		}
		case "service": {
			const decoded = decodeService(raw)
			return Option.isSome(decoded) ? { type: "service", data: decoded.value } : null
		}
		case "error": {
			const decoded = decodeError(raw)
			return Option.isSome(decoded) ? { type: "error", data: decoded.value } : null
		}
		case "log": {
			const decoded = decodeLog(raw)
			return Option.isSome(decoded) ? { type: "log", data: decoded.value } : null
		}
		default:
			return null
	}
}

/**
 * Split a reply into prose and cards. Safe on a partial reply: a card whose payload has not
 * finished streaming is held back as nothing at all, and the next token re-parses from scratch.
 */
export function parseAnnotations(text: string): AnnotationSegment[] {
	const segments: AnnotationSegment[] = []
	let lastIndex = 0

	const pushText = (content: string) => {
		if (!content) return
		const previous = segments[Num.decrement(segments.length)]
		if (previous?.type === "text") previous.content = `${previous.content}${content}`
		else segments.push({ type: "text", content })
	}

	OPENER_RE.lastIndex = 0
	let match: RegExpExecArray | null = OPENER_RE.exec(text)
	while (match !== null) {
		const matchStart = match.index
		const jsonStart = Num.sum(matchStart, match[0].length)
		// Something other than a payload follows, so no later token can make this a card: it is prose.
		if (jsonStart < text.length && text[jsonStart] !== "{") {
			pushText(Str.slice(lastIndex, jsonStart)(text))
			lastIndex = jsonStart
			match = OPENER_RE.exec(text)
			continue
		}
		const jsonEnd = scanJsonObject(text, jsonStart)

		if (jsonEnd === null) {
			// Still streaming: the JSON body has not arrived yet. Hold the partial
			// opener back rather than flashing raw markup — the next token re-parses
			// the whole message anyway.
			pushText(Str.slice(lastIndex, matchStart)(text))
			return finish(segments, text)
		}

		let end = jsonEnd
		while (text[end] === ">") end = Num.increment(end)
		const segment = decodeSegment(match[1] ?? "", Str.slice(jsonStart, jsonEnd)(text))

		if (segment === null) {
			// A payload that does not match its card stays visible as text, so a bad
			// shape is debuggable instead of silently missing.
			pushText(Str.slice(lastIndex, end)(text))
		} else {
			pushText(Str.slice(lastIndex, matchStart)(text))
			segments.push(segment)
			// Swallow one trailing newline so a card on its own line leaves no empty
			// paragraph behind it.
			if (text[end] === "\n") end = Num.increment(end)
		}

		lastIndex = end
		OPENER_RE.lastIndex = end
		match = OPENER_RE.exec(text)
	}

	pushText(Str.slice(lastIndex)(text))
	return finish(segments, text)
}

function finish(segments: AnnotationSegment[], text: string): AnnotationSegment[] {
	if (segments.length === 0) segments.push({ type: "text", content: text })
	return segments
}
