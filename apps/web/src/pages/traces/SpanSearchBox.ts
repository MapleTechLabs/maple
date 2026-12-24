/**
 * The traces list's span name search: root span names containing the text, as Maple Local's traces
 * search; `/` focuses it. It keeps the typed text itself, so a keystroke re-renders the box, not
 * the page, and tells the page the text once the 300 ms pause after the last keystroke ends. A pasted
 * trace id (or `traceparent`) names one trace, never a span, so it opens that trace.
 */
import { Command, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { Kbd } from "@maple/views/kit/Display"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { parseLogSearch } from "@maple/views/logs/explorer/search-query"
import { Number as Num, Array as Arr, Effect, Schema } from "effect"
import { TracesSearch } from "../../route/search"
import type { Search } from "./list-derive"
import { spanSearchTextOf, withSpanSearch } from "./list-edits"

export const SpanSearchBoxProps = Schema.Struct({ search: TracesSearch })
export type SpanSearchBoxProps = typeof SpanSearchBoxProps.Type

export const SpanSearchBoxModel = Schema.Struct({
	/** The typed text, shown while the root span filter is the one it was typed over. */
	draft: Schema.String,
	draftFor: Schema.String,
	version: Schema.Number,
})
export type SpanSearchBoxModel = typeof SpanSearchBoxModel.Type

export const SpanSearchBoxMessage = UiSchema.TaggedEnum({
	ChangedText: { text: Schema.String },
	CompletedDebounce: { version: Schema.Number },
})
export type SpanSearchBoxMessage = typeof SpanSearchBoxMessage.Type

export const SpanSearchBoxEvents = UiSchema.TaggedEnum({
	/** The pause ended on text that changes the filter: the page applies it to its URL. */
	CommittedText: { text: Schema.String },
	/** The text names a trace: the page opens it. */
	PastedTraceId: { traceId: Schema.String },
})
export type SpanSearchBoxEvents = typeof SpanSearchBoxEvents.Type

/** The span name search's 300 ms pause before the typed text reaches the URL. */
export const WaitSpanSearchDebounce = Command.make(
	"traces/WaitSpanSearchDebounce",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.as(Effect.sleep("300 millis"), SpanSearchBoxMessage.CompletedDebounce({ version })),
)

/** The root span filter the typed text replaces: a pick elsewhere drops the draft. */
export const spanFilterKey = (search: Search) =>
	`${Arr.join(search.spanNames ?? [], "\u0000")}|${search.spanNameMatchMode ?? ""}`

/** The box's text: the draft while the filter is the one it was typed over, else the URL's. */
export const spanSearchShown = (model: SpanSearchBoxModel, search: Search): string =>
	model.draftFor === spanFilterKey(search) ? model.draft : spanSearchTextOf(search)

const SpanSearchBoxDef = Html.component({
	name: "SpanSearchBox",
	props: SpanSearchBoxProps,
	model: SpanSearchBoxModel,
	message: SpanSearchBoxMessage,
	events: SpanSearchBoxEvents,
})

export const SpanSearchBox = SpanSearchBoxDef.make({
	init: ({ props }) => ({
		draft: spanSearchTextOf(props.search),
		draftFor: spanFilterKey(props.search),
		version: 0,
	}),
	update: {
		ChangedText: ($, { text }) => {
			const version = Num.increment($.model.version)
			return $.evolve({ draft: text, draftFor: spanFilterKey($.props.search), version }).run(
				WaitSpanSearchDebounce.make({ version }),
			)
		},
		CompletedDebounce: ($, { version }) => {
			if (version !== $.model.version || $.model.draftFor !== spanFilterKey($.props.search))
				return $.model
			const typed = parseLogSearch($.model.draft)
			if (typed?.kind === "trace")
				return $.emit(SpanSearchBoxEvents.PastedTraceId({ traceId: typed.traceId }))
			const next = withSpanSearch($.props.search, $.model.draft)
			// The box keeps showing its own text, and any typed since, once the URL takes it.
			return next === $.props.search
				? $.model
				: $.evolve({ draftFor: spanFilterKey(next) }).emit(
						SpanSearchBoxEvents.CommittedText({ text: $.model.draft }),
					)
		},
	},
	view: (h, model) => {
		const text = spanSearchShown(model, h.props.search)
		return SearchInput(h, {
			id: "traces-span-search",
			className: "w-full max-w-sm",
			placeholder: "Search span names or paste a trace ID…",
			ariaLabel: "Search span names or paste a trace ID",
			value: text,
			onInput: (value) => SpanSearchBoxMessage.ChangedText({ text: value }),
			onClear: SpanSearchBoxMessage.ChangedText({ text: "" }),
			trailing: text === "" ? [Kbd(h).children("/")] : [],
			shortcutFocus: "search",
		})
	},
})
