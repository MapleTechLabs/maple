import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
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
// A settings row (Effect UI): label, description and a control, as `../ui/setting-row`: a Base
// UI `Field`, its state (`data-filled`, `data-disabled`) mirrored onto the root, label and
// description. Ids are the caller's. The builder comes back: children follow the header.

// A settings row: label, description and a control. It is a Base UI `Field`: its label points at the control's input, and the field
// state (`data-filled`, `data-disabled`) is mirrored onto the root, label and description. Ids are
// the caller's (the control uses them too).

export interface SettingRowIds {
	/** The control's form input, the label's `for`. */
	readonly control: string
	readonly label: string
	readonly description: string
}

export type SettingRowOptions<M> = Readonly<{
	ids: SettingRowIds
	label: View.Content<M> | string
	description?: View.Content<M> | string | ReadonlyArray<View.Content<M> | string> | undefined
	/** A status beside the label (a badge), outside it so the control's name stays the label. */
	status?: View.Content<M> | undefined
	icon?: View.Content<M> | undefined
	/** The control, with its hidden form input when it has one. */
	control: ReadonlyArray<View.Content<M>>
	framed?: boolean | undefined
	active?: boolean | undefined
	disabled?: boolean | undefined
	/** Base UI's `data-filled`: the control holds a value. */
	filled?: boolean | undefined
	/** `sm` for a row nested under another row. */
	size?: "default" | "sm" | undefined
	className?: string | undefined
}>

const isChildList = <M>(
	value: View.Content<M> | string | ReadonlyArray<View.Content<M> | string>,
): value is ReadonlyArray<View.Content<M> | string> =>
	// @effect-diagnostics-next-line preferEffectArray:off -- Arr.isArray narrows to a mutable Array and loses the ReadonlyArray branch
	Array.isArray(value)

export const SettingRow = <M>(h: Html.H<M>, options: SettingRowOptions<M>) => {
	const framed = options.framed ?? false
	const fieldState = {
		"data-disabled": (options.disabled ?? false) ? "" : undefined,
		"data-filled": (options.filled ?? false) ? "" : undefined,
	}
	const label = h.label
		.attrs({
			class: cn(settingRowLabelStyles, options.size === "sm" && settingRowLabelSmStyles),
			...fieldState,
			for: options.ids.control,
			id: options.ids.label,
		})
		.children(options.label)
	const description = options.description
	return h.div
		.attrs({
			...fieldState,
			"data-slot": "setting-row",
			class: cn(
				settingRowStyles,
				framed && settingRowFramedStyles,
				framed && (options.active ?? false) && settingRowFramedActiveStyles,
				options.className,
			),
		})
		.children(
			h.div.class(settingRowHeaderStyles).children(
				h.div.class(settingRowLeadStyles).children(
					options.icon !== undefined && h.div.class(settingRowIconStyles).children(options.icon),
					h.div.class(settingRowTextStyles).children(
						options.status === undefined
							? label
							: h.div.class(settingRowTitleStyles).children(label, options.status),
						description !== undefined &&
							h.p
								.attrs({
									class: cn(settingRowDescriptionStyles, "font-prose"),
									...fieldState,
									id: options.ids.description,
								})
								.children(isChildList(description) ? description : [description]),
					),
				),
				h.div.class(settingRowControlStyles).children(options.control),
			),
		)
}
