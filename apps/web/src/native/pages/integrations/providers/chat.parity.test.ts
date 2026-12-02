// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state of the chat card held to the baseline the Foldkit card drew (`__parity__/chat-<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { chatLayer, chatProps, seededChatCard } from "./chat-fixtures"
import { CHAT_STATES } from "./chat-states"

describe("chat card parity", () => {
	it.each(CHAT_STATES)("draws %s", async (name, c) => {
		const html = await componentHtml(seededChatCard(c), chatProps(c), chatLayer(c))
		await expect(html).toMatchFileSnapshot(`__parity__/chat-${name}.html`)
	})
})
