/** A chat thread with every kind of row, for the chat's tests and lab entries. */
import { wrapChatContext } from "@maple/domain/chat-preamble"
import { Number as Num, Array as Arr } from "effect"
import type { ToolPart, UIMessage } from "./ui-message"

export const THREAD_START_MS = Date.UTC(2026, 9, 1, 11, 40)

const tool = (id: string, toolName: string, fields: Partial<ToolPart> = {}): ToolPart => ({
	_tag: "dynamic-tool",
	toolCallId: id,
	toolName,
	state: "output-available",
	input: { service: "checkout" },
	output: { content: [{ type: "text", text: "ok" }] },
	...fields,
})

const ANSWER = Arr.join(
	[
		"Checkout's p95 rose after **deploy 4f1c2a9**.",
		"",
		"| service | p95 | errors |",
		"|---|---|---|",
		"| checkout | 1820ms | 4.5% |",
		"",
		"```ts",
		"await payments.charge({ timeout: 30_000 })",
		"```",
	],
	"\n",
)

/** A seeded start, a question, a reply with tools, a sub-agent and an approval, and a running turn. */
export const FIXTURE_THREAD: ReadonlyArray<UIMessage> = [
	{
		id: "m0",
		role: "user",
		parts: [{ _tag: "text", text: wrapChatContext("Investigation context", ""), state: "done" }],
	},
	{
		id: "m1",
		role: "user",
		parts: [{ _tag: "text", text: "Why is checkout slow?", state: "done" }],
		createdAt: THREAD_START_MS,
	},
	{
		id: "m2",
		role: "assistant",
		createdAt: Num.sum(THREAD_START_MS, 4_000),
		parts: [
			tool("t1", "query_data"),
			tool("t2", "search_logs", { state: "output-error", errorText: "timeout", output: undefined }),
			{ _tag: "text", text: ANSWER, state: "done" },
			{
				_tag: "task",
				toolCallId: "task-1",
				agent: "explorer",
				prompt: "Find where checkout times out",
				status: "completed",
				answer: "The payments call.",
				messages: [],
			},
			tool("t3", "update_alert_rule", {
				state: "proposed",
				input: { ruleId: "rule_1", enabled: false },
				output: undefined,
			}),
		],
	},
	{ id: "m3", role: "assistant", parts: [tool("t4", "list_services")] },
	{
		id: "m4",
		role: "assistant",
		parts: [tool("t5", "query_data", { state: "input-available", output: undefined })],
	},
]

/** Every text body of the thread, for a markdown cache. */
export const FIXTURE_ANSWER = ANSWER
