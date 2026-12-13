// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { RemovableChip } from "@maple/views/kit/RemovableChip"
import { HStack } from "@maple/views/kit/Stack"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { Number as Num, Array as Arr } from "effect"

// `FilterChipRail` (Effect UI), as `page/infra-integrations/kit/filter-chip-rail`: the active
// filters as removable chips, six until expanded, then Clear all.

const VISIBLE_LIMIT = 6

export type FilterChip = Readonly<{ key: string; value: string; label: string }>

export type FilterChipRailOptions<C extends FilterChip, M> = Readonly<{
	chips: ReadonlyArray<C>
	onRemove: (chip: C) => M
	onClear: M
	isExpanded: boolean
	onExpand: M
}>

/** Nothing without filters. */
export const FilterChipRail = <C extends FilterChip, M>(
	h: Html.H<M>,
	options: FilterChipRailOptions<C, M>,
) => {
	if (options.chips.length === 0) return null
	const visible = options.isExpanded ? options.chips : options.chips.slice(0, VISIBLE_LIMIT)
	const hidden = Num.subtract(options.chips.length, visible.length)
	return HStack(h, { gap: "1.5", wrap: true })
		.attrs({ "aria-label": "Active filters" })
		.children(
			...Arr.map(visible, (chip) =>
				RemovableChip(h, { label: chip.label, onRemove: options.onRemove(chip) }).key(
					`${chip.key}:${chip.value}`,
				),
			),
			hidden > 0
				? TextLinkButton(h, { size: "3xs", tone: "muted", isMono: true })
						.on("click", options.onExpand)
						.children("+", String(hidden), " more")
				: null,
			TextLinkButton(h, { tone: "muted", isMono: true, size: "3xs", className: "ml-1" })
				.on("click", options.onClear)
				.children("Clear all"),
		)
}
