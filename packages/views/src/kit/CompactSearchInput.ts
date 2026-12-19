import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Icon } from "./Icon"
// `CompactSearchInput` (Effect UI): a 24px mono filter field (magnifier, search input, clear
// button) for a panel toolbar, as `../ui/compact-search-input`.

const COMPACT_SEARCH_FRAME =
	"flex h-6 items-center gap-1.5 rounded-sm border border-border-subtle bg-surface-well px-2 focus-within:border-ring has-focus-visible:ring-[3px] has-focus-visible:ring-ring/24"

const COMPACT_SEARCH_INPUT =
	"min-w-0 flex-1 bg-transparent font-mono text-base sm:text-2xs text-foreground placeholder:text-foreground-subtle focus-visible:outline-none [&::-webkit-search-cancel-button]:hidden"

const COMPACT_SEARCH_CLEAR =
	"relative inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground outline-none hover:text-foreground active:text-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:after:absolute pointer-coarse:after:size-full pointer-coarse:after:min-h-11 pointer-coarse:after:min-w-11 [&_svg]:size-3"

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
