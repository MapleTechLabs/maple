// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr } from "effect"
import { Mount } from "foldkit"
import { describe, expect, it } from "vitest"
import { MountMessageScroller } from "../../../../page/investigations/conversation/kit/scroller"
import { init as foldkitInit } from "../../../../page/investigations/conversation/update"
import { conversationView, emptyNotice } from "../../../../page/investigations/conversation/view"
import type { ChatModel } from "./chat-model"
import { chatInitModel } from "./chat-update"
import { ChatView, EmptyNotice } from "./chat-view"
import { FIXTURE_THREAD, THREAD_START_MS } from "./fixture-thread"
import { differences, nulls, pair } from "./parity-pairs"

/** The fields both Models share, set on each side's entry Model. */
type Shared = Partial<
	Pick<
		ChatModel,
		| "readOnly"
		| "historyReady"
		| "historyError"
		| "messages"
		| "status"
		| "error"
		| "failedSend"
		| "draft"
		| "openPanels"
	>
>

type Case = Readonly<{ shared: Shared; gate?: "trial"; canReply?: boolean; fallback?: boolean }>

const READY: Shared = { historyReady: true }

const CASES: ReadonlyArray<Case> = [
	{ shared: {} },
	{ shared: { historyError: "boom" } },
	{ shared: READY },
	{ shared: READY, gate: "trial" },
	{ shared: { ...READY, messages: FIXTURE_THREAD, draft: "next?", openPanels: ["tool:t1"] } },
	{ shared: { ...READY, messages: FIXTURE_THREAD, status: "streaming" } },
	{ shared: { ...READY, messages: FIXTURE_THREAD, failedSend: { message: "hi", error: "offline" } } },
	{ shared: { ...READY, messages: FIXTURE_THREAD, status: "error", error: "The chat turn failed." } },
	{ shared: { ...READY, readOnly: "transcript", messages: FIXTURE_THREAD } },
	{ shared: { ...READY, readOnly: "resolved" } },
	{ shared: { ...READY, readOnly: "transcript" } },
	{ shared: { ...READY, messages: FIXTURE_THREAD }, canReply: false, fallback: true },
]

const SUGGESTIONS = ["What changed?", "Which customers are affected?"]
const NOW = THREAD_START_MS + 60_000

describe("chat view parity", () => {
	it("draws the thread, its notices and composer in each state", async () => {
		expect(
			await differences(
				Arr.map(CASES, ({ shared, gate, canReply, fallback }) =>
					pair(
						(h) =>
							conversationView(
								h,
								{ ...foldkitInit("org:inv-1").model, ...shared },
								{
									toMessage: (message) => ({ message }),
									timeZone: "UTC",
									textareaId: "chat-1",
									placeholder: "Ask about this investigation",
									emptyState: () => emptyNotice(h, "Ready", "Ask a question."),
									scrollerMount: Mount.mapMessage(
										MountMessageScroller({ focusMessageId: null }),
										() => ({ s: 1 }),
									),
									knownServices: new Set(["checkout"]),
									nowMs: NOW,
									suggestions: { items: SUGGESTIONS, onSelect: (text) => ({ text }) },
									...(gate === undefined ? {} : { aiCardGate: gate }),
									...(canReply === undefined ? {} : { canReply }),
									...(fallback === true ? { fallback: h.p([], ["Report"]) } : {}),
								},
							),
						(h) =>
							ChatView(
								h,
								{ ...chatInitModel("org:inv-1"), ...shared },
								{
									onChat: (message) => ({ message }),
									timeZone: "UTC",
									textareaId: "chat-1",
									placeholder: "Ask about this investigation",
									emptyState: () => EmptyNotice(h, "Ready", "Ask a question."),
									knownServices: new Set(["checkout"]),
									nowMs: NOW,
									theme: null,
									isChartRuntimeReady: false,
									suggestions: SUGGESTIONS,
									...(gate === undefined ? {} : { aiCardGate: gate }),
									...(canReply === undefined ? {} : { canReply }),
									...(fallback === true ? { fallback: h.p("Report") } : {}),
								},
							),
					),
				),
			),
		).toEqual(nulls(CASES.length))
	})
})
