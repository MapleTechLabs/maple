import { Number as Num, Option, Schema, Array as Arr, String as Str } from "effect"
import { ChatMessage } from "@maple/domain/chat-session"

/** How much of one tool's output the close-out turn is shown. */
const CLOSE_OUT_TOOL_OUTPUT_CHARS = 20_000

/**
 * All the evidence the close-out is shown, about 50k tokens. The newest message is replayed whole
 * and compaction cannot split it, so an unbounded transcript fails the close-out before its first call.
 *
 * At 200k an investigation's close-out opened at 123k tokens (tool output runs about 2.4 characters
 * a token, over a 39k system prompt), and the round after `submit_diagnosis` no longer fit the
 * 128k limit (2026-11-16). This leaves that round room.
 */
export const CLOSE_OUT_EVIDENCE_CHARS = 120_000

/**
 * The transcript as the close-out sees it: the same messages, with each assistant message's tool
 * calls and results rendered into its text. `promptFromHistory` replays prose only, and a pass
 * that gathered evidence through tools and wrote nothing would otherwise close out blind.
 *
 * Past the budget the oldest calls are dropped and counted, newest kept: they are where the pass
 * was when it stopped.
 */
export const withToolTranscript = (history: ReadonlyArray<ChatMessage>): ReadonlyArray<ChatMessage> => {
	let budget = CLOSE_OUT_EVIDENCE_CHARS
	let full = false
	const rendered = new Map<number, { readonly calls: ReadonlyArray<string>; readonly omitted: number }>()
	for (let index = Num.decrement(history.length); index >= 0; index = Num.decrement(index)) {
		const message = history[index]
		if (message === undefined || message.role !== "assistant" || message.toolCalls.length === 0) continue
		const kept: Array<string> = []
		for (const { name, input, output } of Arr.reverse(message.toolCalls)) {
			const text = `[${name} ${renderToolValue(input)}]\n${output === undefined ? "(no result)" : renderToolValue(output)}`
			if (full || text.length > budget) {
				full = true
				break
			}
			budget = Num.subtract(budget, text.length)
			kept.unshift(text)
		}
		rendered.set(index, { calls: kept, omitted: Num.subtract(message.toolCalls.length, kept.length) })
	}
	return Arr.map(history, (message, index) => {
		const evidence = rendered.get(index)
		if (evidence === undefined) return message
		return new ChatMessage({
			...message,
			text: Arr.join(
				Arr.filter(
					[
						message.text,
						"Evidence gathered so far:",
						...(evidence.omitted > 0
							? [`(${evidence.omitted} earlier tool calls left out for length.)`]
							: []),
						...evidence.calls,
					],
					(part) => part !== "",
				),
				"\n\n",
			),
		})
	})
}

// A result with a UI payload is stored as `{ text, ui }` (`events.ts`); only the text is for a model.
const UiResult = Schema.Struct({ text: Schema.String, ui: Schema.Unknown })
const modelText = Schema.decodeUnknownOption(UiResult)
const encodeJson = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown))

const renderToolValue = (value: unknown): string => {
	const text =
		typeof value === "string"
			? value
			: Option.match(modelText(value), {
					onNone: () => Option.getOrElse(encodeJson(value), () => String(value)),
					onSome: (result) => result.text,
				})
	return text.length > CLOSE_OUT_TOOL_OUTPUT_CHARS
		? `${Str.slice(0, CLOSE_OUT_TOOL_OUTPUT_CHARS)(text)}…`
		: text
}
