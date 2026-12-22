import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Kbd } from "./Display"
import { Icon } from "./Icon"
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "./InputGroup"

// `SearchInput` (Effect UI): magnifier, input and a clear button while there is a value, as
// `../ui/search-input`. Not debounced: the caller turns each `onInput` into its message.

export type SearchInputOptions<M> = Readonly<{
	id: string
	value: string
	placeholder?: string | undefined
	/** The placeholder when absent. */
	ariaLabel?: string | undefined
	onInput: (value: string) => M
	onClear: M
	clearLabel?: string | undefined
	/** `sm` for in-panel filters; `default` matches the page toolbar's controls. */
	size?: "sm" | "default" | undefined
	className?: string | undefined
	/** `data-shortcut-focus` on the input: the page shortcut (`/`) that focuses it. */
	shortcutFocus?: string | undefined
	/** Focuses the input as it mounts (a filter inside a dialog that just opened). */
	autoFocus?: boolean | undefined
	/** Extra trailing addon content before the clear button. */
	trailing?: ReadonlyArray<View.Content<M>> | undefined
}>

/** The `input-group` div comes back. */
export const SearchInput = <M>(h: Html.H<M>, options: SearchInputOptions<M>) => {
	const trailing = options.trailing ?? []
	const hasValue = options.value !== ""
	const showShortcut = options.shortcutFocus === "search" && !hasValue && trailing.length === 0
	return InputGroup(h, { className: options.className }).children(
		InputGroupAddon(h, { inputId: options.id })
			.attr("aria-hidden", "true")
			.children(Icon(h, "MagnifierIcon")),
		InputGroupInput(h, { id: options.id, size: options.size ?? "sm", type: "text" })
			.attrs({
				placeholder: options.placeholder,
				"aria-label": options.ariaLabel ?? options.placeholder,
				"aria-keyshortcuts": options.shortcutFocus === "search" ? "/" : undefined,
				"data-shortcut-focus": options.shortcutFocus,
				autofocus: options.autoFocus === true ? "" : undefined,
			})
			.value(options.value)
			.on("input", ({ value }) => options.onInput(value)),
		showShortcut &&
			InputGroupAddon(h, {
				inputId: options.id,
				align: "inline-end",
				className:
					"max-sm:hidden pointer-coarse:hidden [[data-slot=input-group]:focus-within_&]:hidden",
			})
				.attr("aria-hidden", "true")
				.children(Kbd(h, "font-mono text-2xs").children("/")),
		(hasValue || trailing.length > 0) &&
			InputGroupAddon(h, { align: "inline-end" }).children(
				trailing,
				hasValue &&
					InputGroupButton(h, {}, [Icon(h, "XmarkIcon")])
						.attr("aria-label", options.clearLabel ?? "Clear search")
						.on("click", options.onClear),
			),
	)
}
