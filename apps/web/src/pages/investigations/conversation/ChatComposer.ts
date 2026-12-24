import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { MAX_CHAT_SEND_TEXT_CHARS } from "@maple/domain/chat-session"
import { Effect, Schema, String as Str } from "effect"
import { draftOf, keepDraft } from "./chat-drafts"
import { ChatStatus } from "./ui-message"
import { Composer } from "./view-composer"

// The chat's composer as its own component: a keystroke changes its draft and redraws only the
// input, not the page and thread around it. The host hears the text once, on submit.

export const ChatComposerProps = Schema.Struct({
	textareaId: Schema.String,
	placeholder: Schema.String,
	status: ChatStatus,
	/** A turn runs and can be stopped: the send button becomes a stop button. */
	canStop: Schema.Boolean,
	/** The thread is read: a submit before then keeps the draft, as a send would drop the history. */
	canSend: Schema.Boolean,
})
export type ChatComposerProps = typeof ChatComposerProps.Type

export const ChatComposerMessage = UiSchema.TaggedEnum({
	ChangedDraft: { text: Schema.String },
	Submitted: {},
	ClickedStop: {},
})

export const ChatComposerEvents = UiSchema.TaggedEnum({
	Submitted: { text: Schema.String },
	Stopped: {},
})

const Msg = ChatComposerMessage

/** The server refuses a longer message, so it is said while the text is still in the box. */
export const draftProblem = (draft: string): string | undefined => {
	const length = Str.trim(draft).length
	return length <= MAX_CHAT_SEND_TEXT_CHARS
		? undefined
		: `Too long to send: ${length.toLocaleString("en-US")} characters, the limit is ${MAX_CHAT_SEND_TEXT_CHARS.toLocaleString("en-US")}.`
}

/** Keeps the composer's draft for its next mount; an empty draft is forgotten. */
export const KeepChatDraft = Command.make(
	"KeepChatDraft",
	{ args: { textareaId: Schema.String, text: Schema.String } },
	({ textareaId, text }) =>
		Effect.sync(() => {
			keepDraft(textareaId, text)
			return Component.noop
		}),
)

/** `ChatComposer(h, { key, props, onEmit: { Submitted, Stopped } })`. */
export const ChatComposer = Html.component({
	name: "ChatComposer",
	props: ChatComposerProps,
	model: Schema.Struct({ draft: Schema.String }),
	message: ChatComposerMessage,
	events: ChatComposerEvents,
}).make({
	init: ($) => ({ draft: draftOf($.props.textareaId) }),
	update: {
		ChangedDraft: ($, { text }) =>
			$.evolve({ draft: text }).run(KeepChatDraft.make({ textareaId: $.props.textareaId, text })),
		// A running turn refuses the send, so the draft stays until it can go.
		Submitted: ($) =>
			$.props.canSend &&
			draftProblem($.model.draft) === undefined &&
			($.props.status === "ready" || $.props.status === "error")
				? $.evolve({ draft: "" })
						.run(KeepChatDraft.make({ textareaId: $.props.textareaId, text: "" }))
						.emit(ChatComposerEvents.Submitted({ text: $.model.draft }))
				: $.model,
		ClickedStop: ($) => $.emit(ChatComposerEvents.Stopped()),
	},
	view: (h, model) =>
		Composer(h, {
			textareaId: h.props.textareaId,
			draft: model.draft,
			placeholder: h.props.placeholder,
			status: h.props.status,
			onStop: h.props.canStop ? Msg.ClickedStop() : undefined,
			problem: draftProblem(model.draft),
			isDisabled: !h.props.canSend && !h.props.canStop,
			onInput: (text) => Msg.ChangedDraft({ text }),
			onSubmit: Msg.Submitted(),
		}),
})
