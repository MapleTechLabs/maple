// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { LockedControl } from "@maple/views/kit/LockedControl"
import { SettingRow } from "@maple/views/kit/SettingRow"
import { SwitchControl } from "@maple/views/kit/Switch"
import { Array as Arr, Option } from "effect"

// `SwitchRow` (Effect UI), as `page/kit/switch-row`: a settings row whose control is a switch, the
// row the switch's field, so a checked switch marks the row, label and description filled.

export type SwitchRowOptions<M> = Readonly<{
	id: string
	label: string
	description?: string | undefined
	/** A status beside the label (a badge); not part of the switch's name. */
	status?: View.Content<M> | undefined
	isChecked: boolean
	isDisabled?: boolean | undefined
	/** Why the viewer may not flip it: the switch draws disabled with this as its tooltip. */
	lockReason?: string | undefined
	onToggle?: M | undefined
	className?: string | undefined
	/** `sm` for a switch nested under another row. */
	size?: "default" | "sm" | undefined
	framed?: boolean | undefined
	icon?: View.Content<M> | undefined
	/** Controls placed before the switch (a Preview button). */
	before?: ReadonlyArray<View.Content<M>> | undefined
}>

export const SwitchRow = <M>(h: Html.H<M>, options: SwitchRowOptions<M>) => {
	const isLocked = options.lockReason !== undefined
	const parts = SwitchControl(h, {
		id: options.id,
		inputId: `${options.id}-input`,
		isChecked: options.isChecked,
		isDisabled: isLocked || options.isDisabled,
		labelledBy: `${options.id}-label`,
		...(options.description !== undefined && { describedBy: `${options.id}-description` }),
		isFilled: options.isChecked,
		onToggle: isLocked ? undefined : options.onToggle,
	})
	// The track takes the lock; the hidden input stays outside the hover target.
	const control =
		options.lockReason === undefined
			? parts
			: Arr.map(parts, (part, index) =>
					index === 0 ? LockedControl(h, options.lockReason ?? "", part) : part,
				)
	return SettingRow(h, {
		ids: {
			control: `${options.id}-input`,
			label: `${options.id}-label`,
			description: `${options.id}-description`,
		},
		label: options.label,
		...Option.match(Option.fromUndefinedOr(options.description), {
			onNone: () => undefined,
			onSome: (description) => ({ description }),
		}),
		...Option.match(Option.fromUndefinedOr(options.className), {
			onNone: () => undefined,
			onSome: (className) => ({ className }),
		}),
		...Option.match(Option.fromUndefinedOr(options.size), {
			onNone: () => undefined,
			onSome: (size) => ({ size }),
		}),
		...Option.match(Option.fromUndefinedOr(options.icon), {
			onNone: () => undefined,
			onSome: (icon) => ({ icon }),
		}),
		...Option.match(Option.fromUndefinedOr(options.status), {
			onNone: () => undefined,
			onSome: (status) => ({ status }),
		}),
		framed: options.framed ?? false,
		filled: options.isChecked,
		disabled: isLocked || options.isDisabled,
		control: [...(options.before ?? []), ...control],
	})
}
