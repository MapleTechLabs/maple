// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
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

/** `ChatComposer(h, { key, props, onEmit: { Submitted, Stopped } })`. */
export const ChatComposer = Html.component({
	name: "ChatComposer",
	props: ChatComposerProps,
	model: Schema.Struct({ draft: Schema.String }),
	message: ChatComposerMessage,
	events: ChatComposerEvents,
}).make({
	init: () => ({ draft: "" }),
	update: {
		ChangedDraft: ($, { text }) => $.evolve({ draft: text }),
		// A running turn refuses the send, so the draft stays until it can go.
		Submitted: ($) =>
			$.props.canSend && ($.props.status === "ready" || $.props.status === "error")
				? $.evolve({ draft: "" }).emit(ChatComposerEvents.Submitted({ text: $.model.draft }))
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
			isDisabled: false,
			onInput: (text) => Msg.ChangedDraft({ text }),
			onSubmit: Msg.Submitted(),
		}),
})
