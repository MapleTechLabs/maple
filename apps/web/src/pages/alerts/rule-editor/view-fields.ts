// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The editor's small fields: a number inside a sentence row, and the "was" line under an edited one. */
import { cn } from "@maple/ui/lib/utils"
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from "@maple/views/kit/InputGroup"
import { Typography } from "@maple/views/kit/Typography"
import type { FieldIds } from "@maple/views/kit/field.helpers"
import type { FieldState } from "@maple/views/kit/input.helpers"
import { Array as Arr } from "effect"
import { RuleEditorMessage as Msg } from "./messages"
import type { H } from "./view-state"

export const NUMERIC_CONTROL_CLASS =
	"tabular-nums [appearance:textfield] [&::-webkit-inner-spin-button]:m-0 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"

/** The field state from the value and the value the field mounted with. */
export const fieldStateOf = (value: string, mounted: string | undefined): FieldState => ({
	isInvalid: false,
	isDirty: mounted !== undefined && value !== mounted,
	isFilled: value !== "",
	isFocused: false,
	isTouched: false,
})

export const idsOf = (id: string, hasDescription: boolean): FieldIds => {
	const ids = { control: id, label: `${id}-label`, error: `${id}-error` }
	return hasDescription ? { ...ids, description: `${id}-description` } : ids
}

export type InlineNumberOptions = Readonly<{
	id: string
	/** The field's name: a sentence row has no label element, the words around it are its label. */
	ariaLabel: string
	value: string
	mounted: string | undefined
	/** A unit read as part of the number ("%", "ms"); a word unit is written after the field. */
	unit?: string | null | undefined
	onInput: (value: string) => Msg
	placeholder?: string | undefined
	inputMode?: "decimal" | "numeric" | undefined
	min?: string | undefined
	/** The saved value when it differs: the border warns. */
	previous?: string | null | undefined
	isInvalid?: boolean | undefined
	className?: string | undefined
}>

/** A number inside a sentence row: about 96px wide, 32px tall (36px on a phone). */
export const InlineNumber = (h: H, options: InlineNumberOptions) => {
	const unit = options.unit ?? null
	const state = { ...fieldStateOf(options.value, options.mounted), isInvalid: options.isInvalid ?? false }
	return InputGroup(h, {
		className: cn(
			"h-9 w-24 shrink-0 sm:h-8",
			options.className,
			(options.previous ?? null) !== null && "border-severity-warn/60",
		),
	}).children(
		InputGroupInput(h, {
			id: options.id,
			type: "number",
			controlClassName: NUMERIC_CONTROL_CLASS,
			fieldState: state,
		})
			.attrs({
				"aria-label": options.ariaLabel,
				"aria-invalid": state.isInvalid ? "true" : undefined,
				inputmode: options.inputMode ?? "decimal",
				min: options.min,
				placeholder: options.placeholder,
			})
			.value(options.value)
			.on("input", ({ value }) => options.onInput(value))
			.on("blur", () => Msg.BlurredField({ id: options.id })),
		unit !== null &&
			InputGroupAddon(h, { align: "inline-end" }).children(InputGroupText(h).children(unit)),
	)
}

/** Under a sentence row: what each changed field was before the edit ("Threshold was 5%"). */
export const WasLine = (
	h: H,
	changes: ReadonlyArray<
		Readonly<{ label: string; previous: string | null; unit?: string | null | undefined }>
	>,
) =>
	Arr.flatMap(changes, (change) => {
		const previous = change.previous
		if (previous === null) return []
		const unit = change.unit ?? null
		const suffix = previous.length > 0 && unit !== null ? (unit === "%" ? "%" : ` ${unit}`) : ""
		return [
			Typography(h, { size: "xs", tone: "warning", as: "p" }).children(
				`${change.label} was `,
				Typography(h, { mono: true }).children(previous.length > 0 ? `${previous}${suffix}` : "none"),
			),
		]
	})
