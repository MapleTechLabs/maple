import * as Policy from "@maple/domain/policy"
import { effectUiHtml } from "@maple/views/testing/render"
import { expect, test } from "vitest"
import type { ChatModel } from "./chat-model"
import { chatInit } from "./chat-step"
import { ChatView } from "./chat-view"
import { TextPart } from "./ui-message"

const failed = { ...chatInit("org_acme:default").model, historyError: "Offline" }
const messages: ChatModel["messages"] = [
	{
		id: "question",
		role: "user",
		parts: [TextPart.make({ text: "Why is checkout slow?", state: "done" })],
	},
]

const render = (model: ChatModel, canReply = true) =>
	effectUiHtml((h) =>
		ChatView(h, model, {
			onChat: (message) => message,
			timeZone: "UTC",
			textareaId: "chat",
			placeholder: "Ask a question",
			emptyState: () => h.p("Start a conversation"),
			knownServices: new Set(),
			nowMs: 0,
			theme: null,
			isChartRuntimeReady: false,
			canReply,
			grants: Policy.allPermissions,
		}),
	)

test("a failed refresh keeps the transcript and explains how to resume sending", async () => {
	const html = await render({ ...failed, messages })
	expect(html).toContain("Why is checkout slow?")
	expect(html).toContain("load the latest messages. Refresh this conversation to reply.")
	expect(html).toContain(">Refresh</button>")
	expect(html).not.toContain("load this conversation")
	expect(html).toMatch(/<button[^>]*aria-label="Submit"[^>]* disabled=""/)
	expect(html).not.toMatch(/<textarea[^>]* disabled=""/)

	const recovered = await render({ ...failed, messages, historyError: null, historyReady: true })
	expect(recovered).not.toContain("Refresh this conversation")
	expect(recovered).toContain('aria-label="Submit"')
	expect(recovered).not.toMatch(/<button[^>]*aria-label="Submit"[^>]* disabled=""/)
})

test("a reply cut at the step limit offers to go on", async () => {
	const cut = { ...failed, messages, historyError: null, historyReady: true, isCutShort: true }
	const html = await render(cut)
	expect(html).toContain("Stopped at the step limit.")
	expect(html).toContain(">Continue</button>")
	expect(await render({ ...cut, isCutShort: false })).not.toContain("step limit")
	// A viewer who cannot reply still learns the answer is not whole.
	const viewer = await render(cut, false)
	expect(viewer).toContain("Stopped at the step limit.")
	expect(viewer).not.toContain("Continue")
})

test("a message that was not sent offers a retry only to a viewer who may reply", async () => {
	const unsent = {
		...failed,
		messages,
		historyError: null,
		historyReady: true,
		failedSend: { message: "And the database?", error: "Offline" },
	}
	expect(await render(unsent)).toContain(">Try again</button>")
	const viewer = await render(unsent, false)
	expect(viewer).toContain("Message not sent: ")
	expect(viewer).not.toContain("Try again")
})

test("viewers can refresh without being prompted to reply", async () => {
	const html = await render({ ...failed, messages }, false)
	expect(html).toMatch(/<div class="mx-auto w-full max-w-3xl shrink-0 px-4"><div[^<]*role="alert"/)
	expect(html).toContain("load the latest messages.")
	expect(html).toContain(">Refresh</button>")
	expect(html).not.toContain("to reply")
})

test("an initial history failure still offers to load the saved conversation", async () => {
	const html = await render(failed)
	expect(html).toContain("load this conversation")
	expect(html).toContain("The conversation is saved.")
	expect(html).not.toContain("Start a conversation")
	expect(html).not.toContain("load the latest messages")
})
