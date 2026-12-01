import { cn } from "@maple/ui/lib/utils"
import type { Html, HtmlBuilder } from "foldkit/html"
import { button } from "../button"
import { icon, type IconName } from "../icon"
import { iconButton } from "../icon-button"
import { Array as Arr } from "effect"

// The filters in effect as removable chips.

const MAX_CHIP_VALUES = 3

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

const summarize = <M>(chip: ActiveFilterChip<M>): string => {
	const labelFor = (value: string) => chip.valueLabel?.(value) ?? value
	const shown = Arr.join(Arr.map(chip.values.slice(0, MAX_CHIP_VALUES), labelFor), ", ")
	const rest = chip.values.length - MAX_CHIP_VALUES
	return rest > 0 ? `${shown} +${rest}` : shown
}

/** The row of applied filters above a result list; nothing when no filter is set. */
export const activeFilterChips = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{ chips: ReadonlyArray<ActiveFilterChip<M>>; onClearAll?: M; className?: string }>,
): Html | null => {
	if (options.chips.length === 0) return null
	return h.div(
		[h.Class(cn("mb-4 flex flex-wrap items-center gap-1.5", options.className))],
		[
			...Arr.map(options.chips, (chip) => {
				const isNegated = chip.isNegated ?? false
				const connector = chip.operator ?? (isNegated ? "is not" : "is")
				const description = Arr.join(
					Arr.filter([chip.label, connector, Arr.join(chip.values, ", ")], (part) => part !== ""),
					" ",
				)
				return h.span(
					[
						h.Key(chip.id),
						h.Title(description),
						h.Class(
							cn(
								"inline-flex max-w-full items-center gap-1.5 rounded-md border py-1 pr-1 pl-2 text-xs",
								isNegated
									? "border-dashed border-destructive-a4 bg-destructive-a1 text-destructive"
									: "border-border-subtle bg-surface-sunken text-foreground",
							),
						),
					],
					[
						...(chip.mark === undefined
							? []
							: [
									icon(h, chip.mark.icon, {
										size: 12,
										className: cn("shrink-0", chip.mark.className),
									}),
								]),
						h.span(
							[h.Class("truncate")],
							[
								h.span([h.Class("text-muted-foreground")], [chip.label]),
								...(connector === ""
									? []
									: [
											" ",
											h.span(
												[
													h.Class(
														cn(
															isNegated
																? "font-medium"
																: "text-muted-foreground",
														),
													),
												],
												[connector],
											),
										]),
								" ",
								h.span([h.Class("font-medium")], [summarize(chip)]),
							],
						),
						iconButton(
							h,
							{
								size: "icon-xs",
								label: `Remove filter: ${description}`,
								className:
									"-my-1 text-current/60 hover:bg-current/10 active:bg-current/10 hover:text-current active:text-current",
								attributes: [h.OnClick(chip.onRemove)],
							},
							[icon(h, "XmarkIcon")],
						),
					],
				)
			}),
			...(options.onClearAll !== undefined && options.chips.length > 1
				? [
						button(
							h,
							{
								variant: "link",
								size: "xs",
								className:
									"ml-1 text-muted-foreground hover:text-foreground active:text-foreground",
								attributes: [h.OnClick(options.onClearAll)],
							},
							["Clear all"],
						),
					]
				: []),
		],
	)
}
