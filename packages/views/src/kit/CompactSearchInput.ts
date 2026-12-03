// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import {
	COMPACT_SEARCH_CLEAR,
	COMPACT_SEARCH_FRAME,
	COMPACT_SEARCH_INPUT,
} from "../ui/compact-search-input.helpers"
import { Icon } from "./Icon"

// `CompactSearchInput` (Effect UI): a 24px mono filter field (magnifier, search input, clear
// button) for a panel toolbar, as `../ui/compact-search-input`.

export type CompactSearchInputOptions<M> = Readonly<{
	value: string
	placeholder?: string | undefined
	ariaLabel: string
	onInput: (value: string) => M
	onClear: M
	/** Enter in the field: for a field that applies its value rather than filtering as you type. */
	onEnter?: M | undefined
	clearLabel?: string | undefined
	className?: string | undefined
}>

/** The `label` frame comes back. */
export const CompactSearchInput = <M>(h: Html.H<M>, options: CompactSearchInputOptions<M>) => {
	const input = h.input
		.attrs({
			type: "search",
			placeholder: options.placeholder,
			"aria-label": options.ariaLabel,
			class: COMPACT_SEARCH_INPUT,
		})
		.value(options.value)
		.on("input", ({ value }) => options.onInput(value))
	const { onEnter } = options
	return h.label.class(cn(COMPACT_SEARCH_FRAME, options.className)).children(
		Icon(h, "MagnifierIcon", { size: 12, className: "shrink-0 text-muted-foreground" }),
		onEnter === undefined
			? input
			: input.on("keydown", ({ key }) => (key === "Enter" ? onEnter : undefined), {
					preventDefault: true,
				}),
		options.value !== "" &&
			h.button
				.attrs({
					type: "button",
					"aria-label": options.clearLabel ?? "Clear filter",
					class: COMPACT_SEARCH_CLEAR,
				})
				.on("click", options.onClear)
				.children(Icon(h, "XmarkIcon")),
	)
}
