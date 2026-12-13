// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr } from "effect"
import { Button } from "../Button"
import { Icon } from "../Icon"
import { IconButton } from "../IconButton"
import type { IconName } from "../icons.generated"

// The filters in effect as removable chips (Effect UI).

export type ActiveFilterChip<M> = Readonly<{
	id: string
	label: string
	values: ReadonlyArray<string>
	isNegated?: boolean
	onRemove: M
	/** Stored value to display text: a trace id shows its short form. */
	valueLabel?: ((value: string) => string) | undefined
	/** The connector in place of is / is not (`contains`, `>`, `is set`); empty shows none. */
	operator?: string | undefined
	/** A mark before the label: the value's provider, vendor or kind. */
	mark?: Readonly<{ icon: IconName; className?: string | undefined }> | undefined
}>

const MAX_CHIP_VALUES = 3

const summarize = <M>(chip: ActiveFilterChip<M>): string => {
	const labelFor = (value: string) => chip.valueLabel?.(value) ?? value
	const shown = Arr.join(Arr.map(chip.values.slice(0, MAX_CHIP_VALUES), labelFor), ", ")
	const rest = Num.subtract(chip.values.length, MAX_CHIP_VALUES)
	return rest > 0 ? `${shown} +${rest}` : shown
}

const Chip = <M>(h: Html.H<M>, chip: ActiveFilterChip<M>) => {
	const isNegated = chip.isNegated ?? false
	const connector = chip.operator ?? (isNegated ? "is not" : "is")
	const description = Arr.join(
		Arr.filter([chip.label, connector, Arr.join(chip.values, ", ")], (part) => part !== ""),
		" ",
	)
	return h.span
		.key(chip.id)
		.attrs({
			title: description,
			class: cn(
				"inline-flex max-w-full items-center gap-1.5 rounded-md border py-1 pr-1 pl-2 text-xs",
				isNegated
					? "border-dashed border-destructive-a4 bg-destructive-a1 text-destructive"
					: "border-border-subtle bg-surface-sunken text-foreground",
			),
		})
		.children(
			chip.mark !== undefined &&
				Icon(h, chip.mark.icon, { size: 12, className: cn("shrink-0", chip.mark.className) }),
			h.span
				.class("truncate")
				.children(
					h.span.class("text-muted-foreground").children(chip.label),
					connector !== "" && " ",
					connector !== "" &&
						h.span
							.class(cn(isNegated ? "font-medium" : "text-muted-foreground"))
							.children(connector),
					" ",
					h.span.class("font-medium").children(summarize(chip)),
				),
			IconButton(
				h,
				{
					size: "icon-xs",
					label: `Remove filter: ${description}`,
					className:
						"-my-1 text-current/60 hover:bg-current/10 active:bg-current/10 hover:text-current active:text-current",
				},
				[Icon(h, "XmarkIcon")],
			).on("click", chip.onRemove),
		)
}

/** The row of applied filters above a result list; `null` when no filter is set. */
export const ActiveFilterChips = <M>(
	h: Html.H<M>,
	options: Readonly<{
		chips: ReadonlyArray<ActiveFilterChip<M>>
		onClearAll?: M | undefined
		className?: string | undefined
	}>,
) => {
	const { onClearAll } = options
	if (options.chips.length === 0) return null
	return h.div.class(cn("mb-4 flex flex-wrap items-center gap-1.5", options.className)).children(
		...Arr.map(options.chips, (chip) => Chip(h, chip)),
		onClearAll !== undefined &&
			options.chips.length > 1 &&
			Button(
				h,
				{
					variant: "link",
					size: "xs",
					className: "ml-1 text-muted-foreground hover:text-foreground active:text-foreground",
				},
				["Clear all"],
			).on("click", onClearAll),
	)
}
