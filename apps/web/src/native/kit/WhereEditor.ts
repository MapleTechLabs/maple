// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { styleText } from "@maple/views/kit/style-text"
import { Textarea } from "@maple/views/kit/Textarea"
import { Array as Arr, Option } from "effect"
import {
	tokenizeWhereClause,
	WHERE_CLAUSE_TOKEN_COLOR,
} from "../../page/kit/query-builder/where-clause-highlight"
import type { WhereClauseAutocompleteSuggestion } from "../../page/kit/query-builder/where-clause-autocomplete"
import { type AnchorRect, listboxStyle } from "../../page/kit/where-autocomplete"

// The where-clause editor (Effect UI), as `page/kit/query-builder/where-editor`: the highlighted
// textarea, and the suggestion list of `page/kit/where-autocomplete-view`. `WhereEditor` is the
// editor without suggestions (Enter is reported); `WhereField` adds them.

/** The editor's own look and copy, shared by `WhereEditor` and `WhereField`. */
export type WhereEditorFrameOptions = Readonly<{
	id: string
	value: string
	ariaLabel: string
	placeholder: string
	rows?: number | undefined
	/** The wrapper's, after `relative`. */
	className?: string | undefined
	textareaClassName: string
	/** The textarea's own, where `textareaClassName` styles its frame. */
	controlClassName?: string | undefined
	/** The clause does not parse: the textarea reads `aria-invalid` and takes the error border. */
	isInvalid?: boolean | undefined
}>

export type WhereEditorOptions<M> = WhereEditorFrameOptions &
	Readonly<{
		onInput: (value: string) => M
		/** Enter is swallowed and reported. */
		onEnter: M
	}>

/** The textarea builder, which a field chains its caret mount onto. */
export type WhereTextarea<M> = ReturnType<typeof Textarea<M>>

/** The colored tokens drawn over a transparent textarea, matching its box. */
const HighlightOverlay = <M>(h: Html.H<M>, whereClause: string, textareaClassName: string) =>
	whereClause.length === 0
		? null
		: h.div
				.key("where-highlight")
				.attrs({
					"aria-hidden": "true",
					class: cn(
						"pointer-events-none absolute inset-0 overflow-hidden rounded-lg border border-transparent text-base sm:text-ui",
						textareaClassName,
					),
				})
				.children(
					h.div
						.class(
							"px-[calc(--spacing(3)-1px)] py-[calc(--spacing(1.5)-1px)] break-words whitespace-pre-wrap",
						)
						.children(
							Arr.map(tokenizeWhereClause(whereClause), (token) =>
								h.span
									.attr("style", styleText({ color: WHERE_CLAUSE_TOKEN_COLOR[token.type] }))
									.children(token.text),
							),
						),
				)

/**
 * The frame both editors draw: `onKey` gets each keydown and returns the message to send (the key's
 * default is then prevented), `withTextarea` adds to the textarea, `listbox` follows the overlay.
 */
export const WhereEditorFrame = <M>(
	h: Html.H<M>,
	options: WhereEditorFrameOptions &
		Readonly<{
			isOpen: boolean
			onInput: (value: string) => M
			onKey: (key: string) => M | undefined
			withTextarea?: ((textarea: WhereTextarea<M>) => View.Content<M>) | undefined
			listbox?: View.Content<M> | null | undefined
		}>,
) => {
	const isHighlighting = options.value.length > 0
	const textarea = Textarea(h, {
		id: options.id,
		className: cn(options.textareaClassName, isHighlighting && "text-transparent caret-foreground"),
		controlClassName: options.controlClassName,
	})
		.attrs({
			"aria-label": options.ariaLabel,
			"aria-invalid": options.isInvalid === true ? "true" : undefined,
			"aria-expanded": `${options.isOpen}`,
			placeholder: options.placeholder,
			rows: `${options.rows ?? 2}`,
		})
		.value(options.value)
		.on("input", ({ value }) => options.onInput(value))
		// Where clauses are single-line.
		.on("keydown", ({ key }) => options.onKey(key), { preventDefault: true })
	return h.div
		.class(cn("relative", options.className))
		.children(
			options.withTextarea === undefined ? textarea : options.withTextarea(textarea),
			HighlightOverlay(h, options.value, options.textareaClassName),
			options.listbox ?? null,
		)
}

/** The where-clause textarea under its highlight overlay. Enter never inserts a newline. */
export const WhereEditor = <M>(h: Html.H<M>, options: WhereEditorOptions<M>) =>
	WhereEditorFrame(h, {
		...options,
		isOpen: false,
		onKey: (key) => (key === "Enter" ? options.onEnter : undefined),
	})

export type SuggestionListboxOptions<M> = Readonly<{
	suggestions: ReadonlyArray<WhereClauseAutocompleteSuggestion>
	activeIndex: number
	anchor: AnchorRect | null
	onApply: (index: number) => M
	/** Lifted out of a dialog: marked as a nested popup so a press keeps the dialog open. */
	isPortaled?: boolean | undefined
}>

/** The suggestion list, fixed under (or over) the textarea; the caller chains its mount on. */
export const SuggestionListbox = <M>(h: Html.H<M>, options: SuggestionListboxOptions<M>) =>
	h.div
		// Keyed: the highlight overlay beside it comes and goes, and must never be patched into it.
		.key("where-suggestions")
		.attrs({
			role: "listbox",
			"aria-label": "Where clause suggestions",
			class: "fixed z-60 overflow-auto rounded-lg border bg-popover text-popover-foreground shadow-popup",
			style: options.anchor === null ? undefined : styleText(listboxStyle(options.anchor)),
			"data-base-ui-portal": options.isPortaled === true ? "" : undefined,
		})
		.children(
			Arr.map(options.suggestions, (suggestion, index) =>
				h.button
					.key(suggestion.id)
					.attrs({
						type: "button",
						role: "option",
						"aria-selected": `${index === options.activeIndex}`,
						class: cn(
							"flex w-full items-center justify-between gap-2 px-2 py-1 text-left text-xs",
							index === options.activeIndex
								? "bg-accent text-accent-foreground"
								: "hover:bg-surface-sunken active:bg-surface-sunken",
						),
					})
					.on("click", options.onApply(index))
					.children(
						h.span
							.attrs({ class: "min-w-0 truncate font-mono", title: suggestion.label })
							.children(suggestion.label),
						Eyebrow(h, { variant: "mono", className: "shrink-0" }, [suggestion.kind]),
					),
			),
		)

/** `whereKeyHandler` as an Effect UI handler: the message for a key, or nothing to prevent. */
export const whereKeyMessage =
	<M>(handler: (key: string) => Option.Option<M>): ((key: string) => M | undefined) =>
	(key) =>
		Option.getOrUndefined(handler(key))
