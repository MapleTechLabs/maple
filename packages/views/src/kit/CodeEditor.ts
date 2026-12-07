// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, String as Str } from "effect"
import { type CodeSuggestion, type CodeToken, markedTokens } from "../ui/code-editor.helpers"

// `CodeEditor` (Effect UI): a textarea whose text is drawn, syntax-highlighted, by a `<pre>` laid
// under it, with an optional suggestion list, as `../ui/code-editor`. The owner keeps the value,
// the tokens and the completion; key handlers get Effect UI's key payload (key, modifiers, caret).

export type { CodeSuggestion, CodeToken } from "../ui/code-editor.helpers"

/** The open completion list: the caret it hangs under, its items and the highlighted one. */
export type CodeCompletion<M> = Readonly<{
	caret: number
	items: ReadonlyArray<CodeSuggestion>
	activeIndex: number
	/** A pointer press on an item (mousedown, before the textarea blurs). */
	onPick: (index: number) => M
}>

export type CodeEditorOptions<M> = Readonly<{
	id: string
	/** Accessible name ("SQL query"). */
	label: string
	value: string
	tokens: ReadonlyArray<CodeToken>
	placeholder?: string | undefined
	/** `tall` from 200px, scrolling as one past 60vh; `auto` from 8rem. */
	size?: "tall" | "auto" | undefined
	describedBy?: string | undefined
	/** The span `[from, to)` a parse error points at, underlined; `aria-invalid` with it. */
	error?: Readonly<{ from: number; to: number }> | null | undefined
	/** Present makes the textarea a combobox; null is a closed list. */
	completion?: CodeCompletion<M> | null | undefined
	onInput: (value: string) => M
	/** Keys the editor takes over (the list's arrows, Enter, Tab, Esc); a message prevents the default. */
	onKeyDown?: ((key: Html.KeyPayload) => M | undefined) | undefined
	/** Every key release, for a host that tracks the caret. */
	onKeyUp?: ((key: Html.KeyPayload) => M) | undefined
	onClick?: M | undefined
	onBlur?: M | undefined
}>

const SURFACE = "whitespace-pre-wrap wrap-break-word rounded-lg border px-2 py-1.5 leading-5"
const ERROR_MARK = "underline decoration-wavy decoration-destructive underline-offset-4"

const suggestionListId = (id: string): string => `${id}-suggestions`
const suggestionId = (id: string, index: number): string => `${id}-suggestion-${index}`

const Highlighted = <M>(h: Html.H<M>, options: CodeEditorOptions<M>) => {
	const error = options.error ?? null
	return h.pre
		.attrs({
			"aria-hidden": "true",
			class: cn("pointer-events-none absolute inset-0 m-0 overflow-hidden border-transparent", SURFACE),
		})
		.children(
			h.code.class("font-mono").children(
				Arr.map(markedTokens(options.tokens, error), (token) => {
					const className = cn(token.className, token.isError && ERROR_MARK)
					return h.span
						.attrs({ class: className === "" ? undefined : className })
						.children(token.text)
				}),
				// An error past the last character (an unclosed call) marks a no-break space after it.
				error !== null &&
					error.from >= options.value.length &&
					h.span.class(ERROR_MARK).children("\u00a0"),
				"\n",
			),
		)
}

const Item = <M>(
	h: Html.H<M>,
	id: string,
	completion: CodeCompletion<M>,
	suggestion: CodeSuggestion,
	index: number,
) =>
	h.li
		.attrs({
			id: suggestionId(id, index),
			role: "option",
			"aria-selected": index === completion.activeIndex ? "true" : "false",
			"data-highlighted": index === completion.activeIndex ? "true" : "false",
			class: "flex min-h-7 cursor-default select-none items-center gap-2 rounded-sm px-2 py-1 text-xs data-[highlighted=true]:bg-accent data-[highlighted=true]:text-accent-foreground",
		})
		.on("mousedown", completion.onPick(index))
		.children(
			h.span
				.attrs({
					"aria-hidden": "true",
					class: "w-14 shrink-0 font-sans text-2xs text-foreground-subtle",
				})
				.children(suggestion.kind),
			h.span.class("min-w-0 truncate font-mono").children(suggestion.label),
		)

/** The highlighted item's signature and doc, under the list. */
const ItemDoc = <M>(h: Html.H<M>, suggestion: CodeSuggestion | undefined) =>
	suggestion !== undefined &&
	(suggestion.detail !== undefined || suggestion.doc !== undefined) &&
	h.div
		.class("border-t px-3 py-2 font-sans text-2xs leading-4 text-muted-foreground")
		.children(
			suggestion.detail !== undefined &&
				h.div.class("font-mono text-foreground").children(suggestion.detail),
			suggestion.doc !== undefined && h.div.children(suggestion.doc),
		)

/** The list, hung under the caret: the text before it is laid out invisibly to find where that is. */
const SuggestionLayer = <M>(h: Html.H<M>, options: CodeEditorOptions<M>, completion: CodeCompletion<M>) =>
	h.div.class(cn("pointer-events-none absolute inset-0 z-10 border-transparent", SURFACE)).children(
		h.span
			.attrs({ "aria-hidden": "true", class: "text-transparent" })
			.children(Str.slice(0, completion.caret)(options.value)),
		h.span.class("relative inline-block w-0").children(
			h.div
				.class(
					"pointer-events-auto absolute top-1.5 left-0 w-max min-w-64 max-w-[min(32rem,80vw)] overflow-hidden rounded-lg border bg-popover text-foreground shadow-popup",
				)
				.children(
					h.ul
						.attrs({
							id: suggestionListId(options.id),
							role: "listbox",
							"aria-label": `${options.label} suggestions`,
							class: "max-h-60 overflow-y-auto p-1",
						})
						.children(
							Arr.map(completion.items, (suggestion, index) =>
								Item(h, options.id, completion, suggestion, index),
							),
						),
					ItemDoc(h, completion.items[completion.activeIndex]),
				),
		),
	)

const Textarea = <M>(h: Html.H<M>, options: CodeEditorOptions<M>) => {
	const completion = options.completion
	const isCombobox = completion !== undefined
	const isOpen = completion !== undefined && completion !== null && completion.items.length > 0
	const textarea = h.textarea
		.attrs({
			id: options.id,
			"aria-label": options.label,
			spellcheck: "false",
			placeholder: options.placeholder,
			"aria-describedby": options.describedBy,
			"aria-invalid": options.error === undefined || options.error === null ? undefined : "true",
			role: isCombobox ? "combobox" : undefined,
			"aria-autocomplete": isCombobox ? "list" : undefined,
			"aria-expanded": isCombobox ? (isOpen ? "true" : "false") : undefined,
			"aria-controls": isCombobox ? suggestionListId(options.id) : undefined,
			"aria-activedescendant": isOpen ? suggestionId(options.id, completion.activeIndex) : undefined,
			class: cn(
				"relative block w-full bg-transparent text-transparent caret-foreground placeholder:text-foreground-subtle border-input outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/24 aria-invalid:border-destructive-a4 focus-visible:aria-invalid:border-destructive/64 focus-visible:aria-invalid:ring-destructive-a2 dark:aria-invalid:ring-destructive-a3",
				SURFACE,
				"resize-none field-sizing-content",
				options.size === "auto" ? "min-h-32" : "min-h-50",
			),
		})
		.value(options.value)
		.on("input", ({ value }) => options.onInput(value))
	const { onKeyDown, onKeyUp, onClick, onBlur } = options
	const keyed =
		onKeyDown === undefined ? textarea : textarea.on("keydown", onKeyDown, { preventDefault: true })
	const released = onKeyUp === undefined ? keyed : keyed.on("keyup", onKeyUp)
	const clicked = onClick === undefined ? released : released.on("click", onClick)
	return onBlur === undefined ? clicked : clicked.on("blur", onBlur)
}

export const CodeEditor = <M>(h: Html.H<M>, options: CodeEditorOptions<M>) => {
	const completion = options.completion ?? null
	const editor = h.div
		.attrs({ class: "relative w-full text-xs font-mono leading-5", "data-slot": "code-editor" })
		.children(
			Highlighted(h, options),
			Textarea(h, options),
			completion !== null && completion.items.length > 0 && SuggestionLayer(h, options, completion),
		)
	// One scrolling surface for both layers; the auto editor never needs one, so its list is not clipped.
	return options.size === "auto"
		? editor
		: h.div.class("max-h-[60vh] w-full overflow-y-auto").children(editor)
}
