import { Command, Component, Mount, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { QUERY_BUILDER_DATA_SOURCES, QUERY_BUILDER_METRIC_TYPES } from "@maple/query-model"
import { liftPlacedToTopLayer } from "@maple/views/kit/overlay/top-layer"
import { Number as Num, Effect, Option, Predicate, Result, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	getWhereClauseAutocomplete,
	type WhereClauseAutocompleteResult,
	type WhereClauseAutocompleteValues,
} from "./query-builder/where-clause-autocomplete"
import {
	AnchorRect,
	applied,
	type CaretMessage,
	caretEvents,
	initWhereCaret,
	isOpenOf,
	listboxEvents,
	listboxStyle,
	placeCaret,
	syncedCaret,
	WhereCaret,
} from "./where-autocomplete"
import { whereKeyHandler } from "./where-autocomplete-view"
import type { WhereValuesRequest } from "./where-field-command"
import { ReadWhereKeyValues } from "../queries/where-values"
import { SuggestionListbox, WhereEditorFrame, whereKeyMessage } from "./WhereEditor"

// One where editor with suggestions (Effect UI), the per-field part of `page/kit/where-field*`:
// the caret, the open list and the active key's values (a query) live here; the expression is the
// owner's, and each edit or applied suggestion asks for a new one.

/** Where an active key's values are read from; the key itself is filled in from the caret. */
export const WhereKeyLookup = Schema.Union([
	Schema.TaggedStruct("Span", {
		startTime: Schema.String,
		endTime: Schema.String,
		/** `logs`: a log record's attributes. A span's when absent. */
		source: Schema.optional(Schema.Literals(["traces", "logs"])),
	}),
	Schema.TaggedStruct("Resource", {
		startTime: Schema.String,
		endTime: Schema.String,
		/** The signal whose resources hold the key; traces when absent. */
		source: Schema.optional(Schema.Literals(["traces", "logs"])),
	}),
	Schema.TaggedStruct("Metric", {
		metricName: Schema.String,
		metricType: Schema.Literals(QUERY_BUILDER_METRIC_TYPES),
	}),
])
export type WhereKeyLookup = typeof WhereKeyLookup.Type

/** The editor's `values`: the vocabulary the owner already holds. */
const AutocompleteValues = Schema.declare((input: unknown): input is WhereClauseAutocompleteValues =>
	Predicate.isObject(input),
)

export const WhereFieldProps = Schema.Struct({
	/** The textarea's id. */
	id: Schema.String,
	value: Schema.String,
	ariaLabel: Schema.String,
	placeholder: Schema.String,
	rows: Schema.optional(Schema.Number),
	className: Schema.optional(Schema.String),
	textareaClassName: Schema.String,
	controlClassName: Schema.optional(Schema.String),
	isInvalid: Schema.optional(Schema.Boolean),
	dataSource: Schema.Literals(QUERY_BUILDER_DATA_SOURCES),
	scope: Schema.optional(
		Schema.Literals([
			"default",
			"trace_search",
			"log_search",
			"product_events",
			"product_event_attributes",
		]),
	),
	values: AutocompleteValues,
	/** The reads for an `attr.*` and a `resource.*` key's values, `null` where none is needed. */
	lookups: Schema.Struct({ attr: Schema.NullOr(WhereKeyLookup), resource: Schema.NullOr(WhereKeyLookup) }),
	/** Inside a dialog: the list rises to the top layer so the popup's transform does not offset it. */
	isPortaled: Schema.optional(Schema.Boolean),
})
export type WhereFieldProps = typeof WhereFieldProps.Type

/** The textarea's caret report; `text` is its value as the event fired, ahead of the owner's. */
const caretFields = { cursor: Schema.Number, anchor: AnchorRect, text: Schema.String }

export const WhereFieldMessage = UiSchema.TaggedEnum({
	TypedExpression: { value: Schema.String },
	MovedCaret: { ...caretFields, keyUp: Schema.NullOr(Schema.String) },
	FocusedEditor: caretFields,
	BlurredEditor: {},
	/** The open list re-measured its textarea (resize or scroll). */
	MeasuredAnchor: { anchor: AnchorRect },
	MovedSuggestion: { step: Schema.Number },
	DismissedSuggestions: {},
	ClickedSuggestion: { index: Schema.Number },
	PressedTab: {},
	/** Enter never inserts a newline: it applies an open list's active row. */
	PressedEnter: {},
})
export type WhereFieldMessage = typeof WhereFieldMessage.Type

export const WhereFieldEvents = UiSchema.TaggedEnum({
	/** Typed, or a suggestion applied: the owner sets the field's text. */
	RequestedExpression: { expression: Schema.String },
	/** Enter with no list open: an owner whose clause is one line applies it. */
	PressedEnterWithoutList: {},
})
export type WhereFieldEvents = typeof WhereFieldEvents.Type

/** The textarea's caret, focus and blur, read off its native events. */
export const TrackWhereCaret = Mount.makeStream("TrackWhereCaret", {}, (node: Element) =>
	Stream.map(caretEvents(node), (message: CaretMessage): WhereFieldMessage => {
		const text = node instanceof HTMLTextAreaElement ? node.value : ""
		switch (message._tag) {
			case "MovedCaret":
				return WhereFieldMessage.MovedCaret({ ...message, text })
			case "FocusedEditor":
				return WhereFieldMessage.FocusedEditor({ ...message, text })
			case "BlurredEditor":
				return WhereFieldMessage.BlurredEditor()
			case "MeasuredAnchor":
				return WhereFieldMessage.MeasuredAnchor({ anchor: message.anchor })
		}
	}),
)

/** In the top layer the list's coordinates are set from `listboxStyle`, every side, on every move. */
const placeLifted = (node: Element, anchor: AnchorRect | null) => {
	if (!(node instanceof HTMLElement) || anchor === null) return
	const style = listboxStyle(anchor)
	node.style.setProperty("left", style["left"] ?? "auto")
	node.style.setProperty("right", "auto")
	node.style.setProperty("top", style["top"] ?? "auto")
	node.style.setProperty("bottom", style["bottom"] ?? "auto")
	node.style.setProperty("width", style["width"] ?? "auto")
	node.style.setProperty("max-height", style["max-height"] ?? "none")
}

/**
 * The open list: the textarea keeps focus while a row is pressed, and the list follows it.
 * `isPortaled` lifts it into the top layer, out of a dialog popup whose transform would offset it.
 */
export const FollowWhereCaret = Mount.makeStream(
	"FollowWhereCaret",
	{ args: { textareaId: Schema.String, isPortaled: Schema.Boolean, anchor: Schema.NullOr(AnchorRect) } },
	(node: Element, { textareaId, isPortaled, anchor }, changes) => {
		// The list reports only re-measures; its pressed rows keep the textarea focused.
		const events = Stream.filterMap(listboxEvents(node, textareaId), (message) =>
			message._tag === "MeasuredAnchor"
				? Result.succeed(WhereFieldMessage.MeasuredAnchor({ anchor: message.anchor }))
				: Result.failVoid,
		)
		if (!isPortaled) return events
		const placed = Stream.drain(
			Stream.mapEffect(changes, (next) => Effect.sync(() => placeLifted(node, next.anchor))),
		)
		return Stream.unwrap(
			Effect.as(
				liftPlacedToTopLayer(node, () => placeLifted(node, anchor)),
				Stream.merge(events, placed),
			),
		)
	},
)

/** The applied text in the textarea and the caret after the insert. */
export const PlaceWhereCaret = Command.make(
	"PlaceWhereCaret",
	{ args: { id: Schema.String, value: Schema.String, cursor: Schema.Number } },
	({ id, value, cursor }) => placeCaret(id, value, cursor),
)

type Queries = Readonly<{
	attrValues: AsyncResult.AsyncResult<ReadonlyArray<string>, unknown>
	resourceValues: AsyncResult.AsyncResult<ReadonlyArray<string>, unknown>
}>

const valuesOf = (result: Queries["attrValues"]): Array<string> =>
	AsyncResult.isSuccess(result) ? [...result.value] : []

/** The field's suggestions at its caret, over `expression` (the owner's, or the one just typed). */
export const autocompleteAt = (
	props: WhereFieldProps,
	caret: WhereCaret,
	queries: Queries,
	expression: string = props.value,
): WhereClauseAutocompleteResult =>
	getWhereClauseAutocomplete({
		expression,
		cursor: caret.cursor,
		dataSource: props.dataSource,
		scope: props.scope,
		// A key's values exist only while the caret is in its value.
		values: {
			...props.values,
			attributeValues: caret.activeAttributeKey === null ? [] : valuesOf(queries.attrValues),
			resourceAttributeValues:
				caret.activeResourceAttributeKey === null ? [] : valuesOf(queries.resourceValues),
		},
	})

/** The read for an active key, or nothing without a key or a lookup. */
export const requestOf = (
	lookup: WhereKeyLookup | null,
	key: string | null,
): WhereValuesRequest | undefined =>
	lookup === null || key === null ? undefined : { ...lookup, attributeKey: key }

const WhereFieldDef = Html.component({
	name: "WhereField",
	props: WhereFieldProps,
	model: WhereCaret,
	message: WhereFieldMessage,
	events: WhereFieldEvents,
	queries: {
		attrValues: {
			query: ReadWhereKeyValues,
			args: ({ props, model }) => {
				const request = requestOf(props.lookups.attr, model.activeAttributeKey)
				return Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(request), (request) => ({ request })),
				)
			},
		},
		resourceValues: {
			query: ReadWhereKeyValues,
			args: ({ props, model }) => {
				const request = requestOf(props.lookups.resource, model.activeResourceAttributeKey)
				return Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(request), (request) => ({ request })),
				)
			},
		},
	},
})

export const WhereFieldNoDeps = WhereFieldDef.make({
	init: ($) => initWhereCaret($.props.value),
	update: ($, message) => {
		const caret = $.model
		const props = $.props
		const isOpen = () => isOpenOf(caret, autocompleteAt(props, caret, $.queries))
		/** The text changes like typing, the caret lands after the insert. */
		const apply = (index: number) =>
			Option.match(applied(autocompleteAt(props, caret, $.queries), props.value, index), {
				onNone: () => $.model,
				onSome: ({ expression, cursor }) =>
					$.set({
						...syncedCaret(caret, expression, cursor, props.dataSource),
						activeIndex: caret.activeIndex,
					})
						.run(
							PlaceWhereCaret.make({ id: props.id, value: expression, cursor }).pipe(
								Command.asNoop,
							),
						)
						.emit(WhereFieldEvents.RequestedExpression({ expression })),
			})
		switch (message._tag) {
			case "TypedExpression":
				return $.emit(WhereFieldEvents.RequestedExpression({ expression: message.value }))
			case "FocusedEditor":
				return {
					...syncedCaret(
						{ ...caret, isFocused: true, anchor: message.anchor },
						message.text,
						message.cursor,
						props.dataSource,
					),
					// An empty field waits for a click, a key or Ctrl+Space, so the list never covers the form it opens in.
					isDismissed: message.text === "",
				}
			case "BlurredEditor":
				return { ...caret, isFocused: false }
			case "MeasuredAnchor":
				return { ...caret, anchor: message.anchor }
			case "MovedCaret": {
				// Arrows that moved through an open list leave the caret alone, and the keyup of the
				// Escape that dismissed it does not reopen it.
				const isArrow = message.keyUp === "ArrowDown" || message.keyUp === "ArrowUp"
				if ((isArrow && isOpen()) || message.keyUp === "Escape") return caret
				// The keyup of the Enter or Tab that brought the focus here does not open an empty field.
				const isArrival = message.keyUp !== null && message.keyUp !== " " && !isArrow
				if (caret.isDismissed && message.text === "" && isArrival) return caret
				return syncedCaret(
					{ ...caret, anchor: message.anchor },
					message.text,
					message.cursor,
					props.dataSource,
				)
			}
			case "MovedSuggestion": {
				if (!isOpen()) return caret
				const count = autocompleteAt(props, caret, $.queries).suggestions.length
				return {
					...caret,
					activeIndex: Num.remainder(
						Num.sum(Num.sum(caret.activeIndex, message.step), count),
						count,
					),
				}
			}
			case "DismissedSuggestions":
				return isOpen() ? { ...caret, isDismissed: true } : caret
			case "ClickedSuggestion":
				return apply(message.index)
			case "PressedEnter":
				return isOpen()
					? apply(caret.activeIndex)
					: $.emit(WhereFieldEvents.PressedEnterWithoutList())
			case "PressedTab":
				// A key accepts the active row: the caret and keys move, the text does not.
				return isOpen()
					? Option.match(
							applied(autocompleteAt(props, caret, $.queries), props.value, caret.activeIndex),
							{
								onNone: () => caret,
								onSome: ({ expression, cursor }) => ({
									...syncedCaret(caret, expression, cursor, props.dataSource),
									activeIndex: caret.activeIndex,
								}),
							},
						)
					: caret
		}
	},
	view: (h, caret) => {
		const props = h.props
		const autocomplete = autocompleteAt(props, caret, h.queries)
		const isOpen = isOpenOf(caret, autocomplete)
		const isPortaled = props.isPortaled === true
		return WhereEditorFrame(h, {
			...props,
			isOpen,
			onInput: (value) => WhereFieldMessage.TypedExpression({ value }),
			onKey: whereKeyMessage(
				whereKeyHandler<WhereFieldMessage>(isOpen, {
					enter: WhereFieldMessage.PressedEnter(),
					move: (step) => WhereFieldMessage.MovedSuggestion({ step }),
					tab: WhereFieldMessage.PressedTab(),
					dismiss: WhereFieldMessage.DismissedSuggestions(),
				}),
			),
			withTextarea: (textarea) => textarea.onMount(TrackWhereCaret({})),
			listbox: isOpen
				? SuggestionListbox(h, {
						suggestions: autocomplete.suggestions,
						activeIndex: caret.activeIndex,
						anchor: caret.anchor,
						onApply: (index) => WhereFieldMessage.ClickedSuggestion({ index }),
						isPortaled,
					}).onMount(FollowWhereCaret({ textareaId: props.id, isPortaled, anchor: caret.anchor }))
				: null,
		})
	},
})

/** `WhereFieldNoDeps` with its values query. */
export const WhereField = WhereFieldNoDeps.pipe(Component.provide([ReadWhereKeyValues.layer]))

/** `WhereFieldNoDeps` for a field whose `lookups` are both `null`: no key's values are ever read. */
export const WhereFieldWithoutLookups = WhereFieldNoDeps.pipe(
	Component.provide([ReadWhereKeyValues.toLayer(() => Effect.succeed([]))]),
)
