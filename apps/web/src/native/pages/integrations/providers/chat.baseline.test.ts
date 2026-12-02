// Baselines: the Foldkit chat card's HTML per state (the card under the header), written while it still renders.
import { toLoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { ChatMessage } from "../../../../page/integrations/chat"
import { Message } from "../../../../page/integrations/message"
import { cardView } from "../../../../page/integrations/view"
import { foldkitModelOf, sendAll, withDetailState } from "../detail/foldkit-model"
import { CHAT_SAVE_ERROR, CHAT_STATES, CHAT_WORKSPACE, type ChatCase } from "./chat-states"

const chat = (message: ChatMessage) => Message.GotChatMessage({ message })

const toggled = chat(ChatMessage.ToggledFeature({ workspaceId: CHAT_WORKSPACE, flag: "assistantEnabled" }))
const failedSave = chat(ChatMessage.CompletedFeatures({ failure: toLoadFailure(new Error(CHAT_SAVE_ERROR)) }))

const afterOf = (c: ChatCase): ReadonlyArray<Message> => [
	...(c.busy === "install" ? [chat(ChatMessage.ClickedInstall())] : []),
	...(c.busy === "identity" ? [chat(ChatMessage.ClickedIdentity())] : []),
	...(c.dialog === undefined ? [] : [chat(ChatMessage.ClickedDisconnect({ workspaceId: CHAT_WORKSPACE }))]),
	...(c.save === undefined ? [] : c.save === "saving" ? [toggled] : [toggled, failedSave]),
]

const modelOf = (c: ChatCase) => {
	const model = withDetailState(
		foldkitModelOf({
			integration: "chat-hazel",
			statuses: c.status === undefined ? {} : { chat: c.status },
			...(c.grants !== undefined && { grants: c.grants }),
			after: afterOf(c),
		}),
		c.dialog === undefined ? {} : { dialog: "open" },
	)
	return c.dialog === "pending" ? sendAll(model, [Message.ConfirmedDisconnect()]) : model
}

describe("chat card baselines", () => {
	it.each(CHAT_STATES)("draws %s", async (name, c) => {
		const html = await foldkitHtml<Message>(
			(h) => cardView(h, modelOf(c), "chat-hazel", "UTC")[0] ?? h.empty,
		)
		await expect(html).toMatchFileSnapshot(`__parity__/chat-${name}.html`)
	})
})
