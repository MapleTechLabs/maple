// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Six digits for an email or TOTP code, as `page/settings/account/code-field`. */
import type { Html } from "effect/ui/html"
import { Label } from "@maple/views/kit/Label"
import * as OtpField from "@maple/views/kit/OtpField"
import { Number as Num, Array as Arr, Option } from "effect"

// Slot one carries the field's name through a real label; the others name their position.

const SLOTS = [0, 1, 2, 3, 4, 5]

export const initCode = (id: string): OtpField.Model => OtpField.init({ id, length: SLOTS.length })

export const isCodeComplete = (model: OtpField.Model): boolean =>
	OtpField.valueOf(model).length === SLOTS.length

/** The field after an edit, and the focus move it asks for (`focused` once the slot has focus). */
export const editCode = <M>(model: OtpField.Model, edit: OtpField.OtpEdit, focused: M) => {
	const step = OtpField.applyOtpEdit(model, edit)
	return {
		model: step.model,
		commands: Option.match(step.focus, {
			onNone: () => [],
			onSome: (index) => [OtpField.focusOtpSlot(model.id, index, focused)],
		}),
	}
}

export const CodeField = <M>(
	h: Html.H<M>,
	options: Readonly<{ model: OtpField.Model; label: string; onEdit: (edit: OtpField.OtpEdit) => M }>,
) => {
	const config = { model: options.model, onEdit: options.onEdit, size: "lg" as const }
	return h.div.class("space-y-1.5").children(
		Label(h).attr("for", OtpField.slotId(options.model.id, 0)).children(options.label),
		...OtpField.OtpField(
			h,
			config,
			Arr.map(SLOTS, (slot) =>
				slot === 0
					? OtpField.OtpFieldInput(h, config, slot)
					: OtpField.OtpFieldInput(h, config, slot).attr(
							"aria-label",
							`Digit ${Num.increment(slot)} of 6`,
						),
			),
		),
	)
}
