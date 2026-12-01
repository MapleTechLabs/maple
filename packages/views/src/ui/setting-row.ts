import { cn } from "@maple/ui/lib/utils"
import {
	settingRowControlStyles,
	settingRowDescriptionStyles,
	settingRowFramedActiveStyles,
	settingRowFramedStyles,
	settingRowHeaderStyles,
	settingRowIconStyles,
	settingRowLabelSmStyles,
	settingRowLabelStyles,
	settingRowLeadStyles,
	settingRowStyles,
	settingRowTextStyles,
	settingRowTitleStyles,
} from "./setting-row.styles"
import type { Html, HtmlBuilder } from "foldkit/html"
import { Array as Arr } from "effect"

// A settings row: label, description and a control. It is a Base UI `Field`: its label points at the control's input, and the field
// state (`data-filled`, `data-disabled`) is mirrored onto the root, label and description. Ids are
// the caller's (the control uses them too).

export interface SettingRowIds {
	/** The control's form input, the label's `for`. */
	readonly control: string
	readonly label: string
	readonly description: string
}

const isChildList = (
	value: string | Html | ReadonlyArray<Html | string>,
): value is ReadonlyArray<Html | string> => Arr.isArray(value)

const descriptionChildren = (value: string | Html | ReadonlyArray<Html | string>) =>
	isChildList(value) ? value : [value]

export interface SettingRowOptions {
	readonly ids: SettingRowIds
	/** Text, or a node (`label={<span>Google<Badge /></span>}`). */
	readonly label: string | Html
	readonly description?: string | Html | ReadonlyArray<Html | string> | undefined
	/** A status beside the label (a badge), outside it so the control's name stays the label. */
	readonly status?: Html | undefined
	readonly icon?: Html | undefined
	/** The control, with its hidden form input when it has one (a Base UI Switch renders two nodes). */
	readonly control: ReadonlyArray<Html>
	readonly framed?: boolean | undefined
	readonly active?: boolean | undefined
	readonly disabled?: boolean | undefined
	/** Base UI's `data-filled`: the control holds a value (a checked switch). */
	readonly filled?: boolean | undefined
	/** `sm` for a row nested under another row: its label one step smaller. */
	readonly size?: "default" | "sm" | undefined
	readonly className?: string | undefined
}

export const settingRow = <M>(
	h: HtmlBuilder<M>,
	options: SettingRowOptions,
	children: ReadonlyArray<Html> = [],
): Html => {
	const framed = options.framed ?? false
	const fieldState = [
		...((options.disabled ?? false) ? [h.DataAttribute("disabled", "")] : []),
		...((options.filled ?? false) ? [h.DataAttribute("filled", "")] : []),
	]
	const label = h.label(
		[
			h.Class(cn(settingRowLabelStyles, options.size === "sm" && settingRowLabelSmStyles)),
			...fieldState,
			h.For(options.ids.control),
			h.Id(options.ids.label),
		],
		[options.label],
	)
	return h.div(
		[
			...fieldState,
			h.DataAttribute("slot", "setting-row"),
			h.Class(
				cn(
					settingRowStyles,
					framed && settingRowFramedStyles,
					framed && (options.active ?? false) && settingRowFramedActiveStyles,
					options.className,
				),
			),
		],
		[
			h.div(
				[h.Class(settingRowHeaderStyles)],
				[
					h.div(
						[h.Class(settingRowLeadStyles)],
						[
							...(options.icon === undefined
								? []
								: [h.div([h.Class(settingRowIconStyles)], [options.icon])]),
							h.div(
								[h.Class(settingRowTextStyles)],
								[
									...(options.status === undefined
										? [label]
										: [h.div([h.Class(settingRowTitleStyles)], [label, options.status])]),
									...(options.description === undefined
										? []
										: [
												h.p(
													[
														h.Class(
															cn(settingRowDescriptionStyles, "font-prose"),
														),
														...fieldState,
														h.Id(options.ids.description),
													],
													descriptionChildren(options.description),
												),
											]),
								],
							),
						],
					),
					h.div([h.Class(settingRowControlStyles)], options.control),
				],
			),
			...children,
		],
	)
}
