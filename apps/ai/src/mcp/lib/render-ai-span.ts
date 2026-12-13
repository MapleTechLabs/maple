// The decoded view of one AI agent span: what it was, the messages it captured
// and the tool calls it made or executed.
//
// `inspect_span` prints this above the raw attribute maps when the span it
// looked up carries AI signal, so an agent reaches an LLM call's conversation
// with the span id it already has — no second tool, and no second vocabulary.

import { AI_PROMPT_VARIABLE_PREFIX } from "@maple/domain/gen-ai"
import type { AiSessionSpan } from "@maple/domain/http"
import {
	AI_NON_SIGNAL_FIELDS,
	aiFieldSourceKeys,
	aiSpanAttributeKeys,
} from "@maple/query-engine-integrations/ai"
import { sessionToolResults, spanMessages, spanToolCalls } from "@maple/agent-sessions"
import { clipPayload, spanCategoryLabel } from "./agent-sessions"
import type { SpanMessage } from "@maple/agent-sessions"
import { Number as Num, Array as Arr, Record as Rec, String as Str } from "effect"

/** Input-history messages kept; a long conversation re-sends its whole history
 *  on every call, and the reader asked about THIS call. */
const INPUT_HISTORY_KEPT = 6

/**
 * The attribute keys that mark a span as an AI span, as the span mapper reads
 * them: the union over every integration (the vendor stamp that would pick one
 * integration is itself one of the keys being looked for), minus the keys of
 * `AI_NON_SIGNAL_FIELDS` — the mapper's own rule, so the two cannot disagree.
 */
const AI_SIGNAL_KEYS: ReadonlySet<string> = (() => {
	const core = new Set(Arr.flatMap([...AI_NON_SIGNAL_FIELDS], (field) => aiFieldSourceKeys(field)))
	return new Set(Arr.filter(aiSpanAttributeKeys, (key) => !core.has(key)))
})()

/** Whether a raw span attribute map is worth decoding as an AI span. */
export function hasAiSignal(attributes: Record<string, string>): boolean {
	return Arr.some(
		Rec.keys(attributes),
		(key) => AI_SIGNAL_KEYS.has(key) || Str.startsWith(AI_PROMPT_VARIABLE_PREFIX)(key),
	)
}

const messageParts = (message: SpanMessage, payloadChars: number): string[] =>
	Arr.map(message.parts, (part) => {
		switch (part.kind) {
			case "text":
				return clipPayload(part.text, payloadChars)
			case "tool_call":
				return `→ calls ${part.name ?? "?"}${part.id === undefined ? "" : ` (${part.id})`}: ${clipPayload(
					part.argumentsText ?? "",
					payloadChars,
				)}`
			case "tool_result":
				return `← result${part.id === undefined ? "" : ` (${part.id})`}: ${clipPayload(
					part.resultText,
					payloadChars,
				)}`
			case "reasoning":
				return part.redacted
					? `(reasoning redacted by the provider)`
					: `(reasoning) ${clipPayload(part.text ?? "", payloadChars)}`
		}
	})

const messageLines = (message: SpanMessage, payloadChars: number): string[] => {
	const head = `- **${message.origin}/${message.role}**`
	const parts = messageParts(message, payloadChars)
	return parts.length === 0 ? [`${head} (no content)`] : [head, ...Arr.map(parts, (part) => `  ${part}`)]
}

/**
 * The decoded sections, and the session the span ran in.
 *
 * `traceSpans` is the rest of the span's trace: a model span's output only ever
 * MAKES its tool calls, and what each returned is captured on the tool span
 * that ran it, which `sessionToolResults` indexes by call id. `partialTrace`
 * says those spans are only the trace's FIRST — a call whose tool span is past
 * them reads as "not captured", which is indistinguishable from a result the
 * span never recorded unless the view says so.
 */
export function renderAiSpan(
	span: AiSessionSpan,
	traceSpans: readonly AiSessionSpan[],
	payloadChars: number,
	partialTrace: boolean,
): { readonly lines: string[]; readonly sessionId: string | undefined } {
	const messages = spanMessages(span)
	const inputs = Arr.filter(messages, (message) => message.origin === "input")
	const earlier = Num.ReducerMax.combine(0, Num.subtract(inputs.length, INPUT_HISTORY_KEPT))
	const keptInputs = new Set(inputs.slice(earlier))
	const shown = Arr.filter(messages, (message) => message.origin !== "input" || keptInputs.has(message))
	const toolCalls = spanToolCalls(span, sessionToolResults(traceSpans))

	const lines: string[] = [
		``,
		`### AI agent span — ${spanCategoryLabel(span)}`,
		`Vendor ${span.vendorId ?? "—"} · session ${span.sessionId ?? `trace:${span.traceId}`} · ${
			span.spanName
		}`,
		...(partialTrace
			? [
					`Only the first ${traceSpans.length} spans of the trace were read; a tool result recorded later in the trace is shown as not captured.`,
				]
			: []),
		``,
		`#### Messages (${messages.length})`,
	]

	if (messages.length === 0) {
		lines.push(`This span captured no message content.`)
	} else {
		if (earlier > 0) lines.push(`(${earlier} earlier input messages omitted)`)
		for (const message of shown) lines.push(...messageLines(message, payloadChars))
	}

	if (toolCalls.length > 0) {
		lines.push(``, `#### Tool calls (${toolCalls.length})`)
		for (const call of toolCalls) {
			lines.push(
				`- **${call.name ?? "?"}**${call.id === undefined ? "" : ` (${call.id})`} — ${
					call.own ? "executed by this span" : "requested by this span"
				}`,
				`  args: ${call.argumentsText === undefined ? "—" : clipPayload(call.argumentsText, payloadChars)}`,
				`  result: ${call.resultText === undefined ? "not captured" : clipPayload(call.resultText, payloadChars)}`,
			)
		}
	}

	return { lines, sessionId: span.sessionId }
}
