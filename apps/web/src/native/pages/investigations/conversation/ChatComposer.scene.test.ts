// @effect-diagnostics experimentalApiUsage:off
// The chat composer keeps its own draft: typing stays inside it, Enter hands the text up once.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Effect, type Scope } from "effect"
import { describe, it } from "vitest"
import { ChatComposer, ChatComposerEvents, type ChatComposerProps, KeepChatDraft } from "./ChatComposer"
import { keepDraft } from "./chat-drafts"

const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const props = (overrides: Partial<ChatComposerProps> = {}): ChatComposerProps => ({
	textareaId: "chat",
	placeholder: "Ask about this error...",
	status: "ready",
	canStop: false,
	canSend: true,
	...overrides,
})

const input = HtmlLocator.role("textbox")

describe("chat composer", () => {
	it("Enter hands the typed text up once and empties the box", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(ChatComposer, props())
				s.type(input, "Why is checkout slow?")
					.resolve(KeepChatDraft, Component.noop)
					.expect(input)
					.toHaveValue("Why is checkout slow?")
					.keydown(input, "Enter")
					.emitted(ChatComposerEvents.Submitted({ text: "Why is checkout slow?" }))
					.resolve(KeepChatDraft, Component.noop)
					.expect(input)
					.toHaveValue("")
			}),
		))

	it("before the thread is read Enter keeps the draft and hands nothing up", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(ChatComposer, props({ canSend: false }))
				s.type(input, "Hi")
					.resolve(KeepChatDraft, Component.noop)
					.keydown(input, "Enter")
					.expect(input)
					.toHaveValue("Hi")
			}),
		))

	it("while a turn runs Enter keeps the draft and hands nothing up", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(ChatComposer, props({ status: "streaming", canStop: true }))
				s.type(input, "And the DB?")
					.resolve(KeepChatDraft, Component.noop)
					.keydown(input, "Enter")
					.expect(input)
					.toHaveValue("And the DB?")
			}),
		))

	it("while a turn runs the button stops it", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(ChatComposer, props({ status: "streaming", canStop: true }))
				s.click(HtmlLocator.role("button", { name: "Stop generating" })).emitted(
					ChatComposerEvents.Stopped(),
				)
			}),
		))

	it("a mount shows the draft kept for its textarea, as after switching tabs and back", () =>
		expectSteps(
			Effect.gen(function* () {
				keepDraft("remount", "Half a thought")
				const s = yield* HtmlScene.make(ChatComposer, props({ textareaId: "remount" }))
				s.expect(input).toHaveValue("Half a thought")
				keepDraft("remount", "")
			}),
		))
})
