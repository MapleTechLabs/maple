// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { INPUT_GROUP_COPY_CLASS, maskKey } from "../ui/copyable-field.helpers"
import {
	copyableFieldInputStyles,
	copyableFieldLabelStyles,
	copyableFieldRevealVisibleStyles,
	copyableFieldStyles,
} from "../ui/copyable-field.styles"
import { CopyButton } from "./CopyButton"
import { Icon } from "./Icon"
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "./InputGroup"

// `CopyableField` (Effect UI): a read-only value with a copy button, optionally masked, as
// `../ui/copyable-field`. The copy button owns its status; for `masked` the owner keeps whether
// the value is revealed.

export { maskKey } from "../ui/copyable-field.helpers"

export type CopyableFieldOptions<M> = Readonly<{
	/** The input's id (Base UI's `useId`); also the copy button's key. */
	id: string
	value: string
	label?: string | undefined
	copyLabel?: string | undefined
	/** Set for a secret: the reveal toggle and whether it is showing. */
	masked?: Readonly<{ isVisible: boolean; onToggle: M }> | undefined
}>

const nonEmpty = (text: string | undefined): string | undefined => (text === "" ? undefined : text)

export const CopyableField = <M>(h: Html.H<M>, options: CopyableFieldOptions<M>) => {
	const { masked } = options
	const isHidden = masked !== undefined && !masked.isVisible
	return h.div.class(copyableFieldStyles).children(
		options.label !== undefined &&
			h.label.attrs({ class: copyableFieldLabelStyles, for: options.id }).children(options.label),
		InputGroup(h).children(
			InputGroupInput(h, { id: options.id, className: copyableFieldInputStyles })
				.attr("readonly", "")
				.value(isHidden ? maskKey(options.value) : options.value),
			InputGroupAddon(h, { align: "inline-end" }).children(
				masked !== undefined &&
					InputGroupButton(h, {}, [
						Icon(h, "EyeIcon", {
							size: 14,
							className: masked.isVisible ? copyableFieldRevealVisibleStyles : undefined,
						}),
					])
						.attr("aria-label", masked.isVisible ? "Hide key" : "Reveal key")
						.on("click", masked.onToggle),
				CopyButton(h, {
					key: options.id,
					props: {
						value: options.value,
						label: nonEmpty(options.copyLabel) ?? nonEmpty(options.label) ?? "Value",
						className: INPUT_GROUP_COPY_CLASS,
					},
				}),
			),
		),
	)
}
