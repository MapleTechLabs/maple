// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Number as Num, Duration, Effect, Schema, String as Str } from "effect"
import { SEARCH_DEBOUNCE } from "../data/timing.helpers"
import { SearchInput } from "./SearchInput"

// `DebouncedSearchInput` (Effect UI): a `SearchInput` that owns what is typed and reports it, trimmed,
// once typing pauses. Keystrokes stay in this small component, so a page with a long list re-renders
// once per search, not once per key.

export const DebouncedSearchInputProps = Schema.Struct({
	id: Schema.String,
	/** The draft it starts from. A change from outside (Back, a saved view) re-keys the box. */
	value: Schema.String,
	/** The pause before a report; `SEARCH_DEBOUNCE` when absent. */
	delayMs: Schema.optional(Schema.Number),
	placeholder: Schema.optional(Schema.String),
	ariaLabel: Schema.optional(Schema.String),
	size: Schema.optional(Schema.Literals(["sm", "default"])),
	className: Schema.optional(Schema.String),
	shortcutFocus: Schema.optional(Schema.String),
})
export type DebouncedSearchInputProps = typeof DebouncedSearchInputProps.Type

const Model = Schema.Struct({ draft: Schema.String, generation: Schema.Number })

export const DebouncedSearchInputMessage = UiSchema.TaggedEnum({
	ChangedDraft: { value: Schema.String },
	ClickedClear: {},
	CompletedDebounce: { generation: Schema.Number },
})
const Msg = DebouncedSearchInputMessage

const delayOf = (props: DebouncedSearchInputProps) => props.delayMs ?? Duration.toMillis(SEARCH_DEBOUNCE)

export const DebouncedSearchInputEvents = UiSchema.TaggedEnum({
	/** Typing paused: the draft, trimmed. */
	ChangedSearch: { value: Schema.String },
})

/** The pause after the last keystroke before the draft is reported. */
export const WaitSearchDebounce = Command.make(
	"DebouncedSearchInput/Wait",
	{ args: { generation: Schema.Number, delayMs: Schema.Number } },
	({ generation, delayMs }) =>
		Effect.as(Effect.sleep(Duration.millis(delayMs)), Msg.CompletedDebounce({ generation })),
)

/**
 * One search box: `DebouncedSearchInput(h, { key, props, onEmit })`. The page's echo of a report
 * leaves the draft alone; to replace it (and drop a pending report), change the key.
 */
export const DebouncedSearchInput = Html.component({
	name: "DebouncedSearchInput",
	props: DebouncedSearchInputProps,
	model: Model,
	message: Msg,
	events: DebouncedSearchInputEvents,
}).make({
	init: ({ props }) => ({ draft: props.value, generation: 0 }),
	update: {
		ChangedDraft: ($, { value }) => {
			const generation = Num.increment($.model.generation)
			return $.evolve({ draft: value, generation }).run(
				WaitSearchDebounce.make({ generation, delayMs: delayOf($.props) }),
			)
		},
		ClickedClear: ($) => {
			const generation = Num.increment($.model.generation)
			return $.evolve({ draft: "", generation }).run(
				WaitSearchDebounce.make({ generation, delayMs: delayOf($.props) }),
			)
		},
		CompletedDebounce: ($, { generation }) => {
			if (generation !== $.model.generation) return $.model
			return $.emit(DebouncedSearchInputEvents.ChangedSearch({ value: Str.trim($.model.draft) }))
		},
	},
	view: (h, model) =>
		SearchInput(h, {
			id: h.props.id,
			value: model.draft,
			placeholder: h.props.placeholder,
			ariaLabel: h.props.ariaLabel,
			size: h.props.size,
			className: h.props.className,
			shortcutFocus: h.props.shortcutFocus,
			onInput: (value) => Msg.ChangedDraft({ value }),
			onClear: Msg.ClickedClear(),
		}),
})
