import { Component } from "effect/ui"
import { HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { MAX_CHAT_SEND_TEXT_CHARS } from "@maple/domain/chat-session"
import { Effect, String as Str } from "effect"
import { expect, it } from "vitest"
import { ChatComposer, ChatComposerEvents, ChatComposerMessage as Msg, KeepChatDraft } from "./ChatComposer"

it("sends on Enter, but not on the Enter that confirms an input method's text", async () => {
	await expect(
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(ChatComposer, {
						textareaId: "chat",
						placeholder: "Ask a question",
						status: "ready",
						canStop: false,
						canSend: true,
					})
					const box = Locator.attr("id", "chat")
					s.type(box, "遅い").resolve(KeepChatDraft, Component.noop)
					s.keydown(box, "Enter", { composing: true }).expectIgnored()
					s.keydown(box, "Enter")
						.emitted(ChatComposerEvents.Submitted({ text: "遅い" }))
						.resolve(KeepChatDraft, Component.noop)
				}),
			),
		),
	).resolves.toBeUndefined()
})

it("keeps a message over the limit in the box, and sends it once it fits", async () => {
	const type = (length: number) => Msg.ChangedDraft({ text: Str.repeat(length)("x") })
	await expect(
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const s = yield* Story.make(ChatComposer, {
						textareaId: "chat",
						placeholder: "Ask a question",
						status: "ready",
						canStop: false,
						canSend: true,
					})
					s.send(type(MAX_CHAT_SEND_TEXT_CHARS + 1)).resolve(KeepChatDraft, Component.noop)
					s.send(Msg.Submitted()).expectNone()
					expect(s.model.draft).toHaveLength(MAX_CHAT_SEND_TEXT_CHARS + 1)
					s.send(type(MAX_CHAT_SEND_TEXT_CHARS)).resolve(KeepChatDraft, Component.noop)
					s.send(Msg.Submitted())
						.emitted(
							ChatComposerEvents.Submitted({ text: Str.repeat(MAX_CHAT_SEND_TEXT_CHARS)("x") }),
						)
						.resolve(KeepChatDraft, Component.noop)
					expect(s.model.draft).toBe("")
				}),
			),
		),
	).resolves.toBeUndefined()
})
