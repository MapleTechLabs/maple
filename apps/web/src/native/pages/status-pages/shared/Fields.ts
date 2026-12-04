// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import {
	Field,
	FieldDescription,
	FieldError,
	type FieldIds,
	FieldLabel,
	type FieldState,
} from "@maple/views/kit/Field"
import { Icon } from "@maple/views/kit/Icon"
import { Input } from "@maple/views/kit/Input"
import { SelectControl, selectControlId, selectOptions } from "@maple/views/kit/SelectControl"
import { HStack } from "@maple/views/kit/Stack"
import { Textarea } from "@maple/views/kit/Textarea"
import { Typography } from "@maple/views/kit/Typography"

// The labelled inputs the status page forms share: label over control, hint or error under it
// (Effect UI), as `page/status-pages/shared/fields` draws them.

export type FieldFrame<M> = Readonly<{
	id: string
	label: string
	/** Text, or text with links in it; undefined when the field has none. */
	hint?: string | ReadonlyArray<View.Content<M> | string> | undefined
	/** Replaces the hint, in the error colour. */
	error?: string | null | undefined
	className?: string | undefined
	isDisabled?: boolean | undefined
	/** Kept for screen readers when a row already names the control. */
	isLabelHidden?: boolean | undefined
}>

type Common<M> = FieldFrame<M> & Readonly<{ onInput: (value: string) => M }>

/** `controlId`: what the label points at, when the control's focusable element is not `options.id`. */
const frame = <M>(
	h: Html.H<M>,
	options: FieldFrame<M>,
	control: View.Content<M>,
	controlId: string = options.id,
) => {
	const error = options.error ?? null
	const state: FieldState = {
		isInvalid: error !== null,
		isDirty: false,
		isFilled: false,
		isFocused: false,
		isTouched: false,
	}
	const ids: FieldIds = { control: controlId, label: `${options.id}-label`, error: `${options.id}-error` }
	return Field(h, { state, className: cn("items-stretch gap-1.5", options.className) }).children(
		FieldLabel(h, {
			ids,
			state,
			className: options.isLabelHidden === true ? "sr-only" : undefined,
		}).children(options.label),
		control,
		error !== null
			? FieldError(h, { ids, state }).children(error)
			: options.hint === undefined
				? null
				: FieldDescription(h, { ids, state }).children(options.hint),
	)
}

/** A label over a control drawn elsewhere (a dropdown), with the hint or error under it. */
export const LabelledField = <M>(h: Html.H<M>, options: FieldFrame<M>, control: View.Content<M>) =>
	frame(h, options, control)

const invalidAttrs = (
	id: string,
	error: string | null | undefined,
): Readonly<{ "aria-invalid": "true" | undefined; "aria-describedby": string | undefined }> => {
	const isInvalid = (error ?? null) !== null
	return {
		"aria-invalid": isInvalid ? "true" : undefined,
		"aria-describedby": isInvalid ? `${id}-error` : undefined,
	}
}

export const TextField = <M>(
	h: Html.H<M>,
	options: Common<M> &
		Readonly<{
			value: string
			placeholder?: string | undefined
			type?: string | undefined
			isMono?: boolean | undefined
			/** Commits the field: the editor saves as you go. */
			onBlur?: M | undefined
			/** Beside the input, level with it rather than with the label or hint: a submit button. */
			trailing?: View.Content<M> | undefined
		}>,
) => {
	const onBlur = options.onBlur
	const control = Input(h, {
		id: options.id,
		type: options.type,
		isDisabled: options.isDisabled,
		controlClassName: options.isMono === true ? "font-mono" : undefined,
		className: options.trailing === undefined ? undefined : "min-w-0 flex-1",
	})
		.attrs({
			placeholder: options.placeholder,
			...invalidAttrs(options.id, options.error),
		})
		.value(options.value)
		.on("input", ({ value }) => options.onInput(value))
		.on("blur", () => onBlur)
	return frame(
		h,
		options,
		options.trailing === undefined
			? control
			: HStack(h, { gap: "2" }).children(control, options.trailing),
	)
}

export const TextareaField = <M>(
	h: Html.H<M>,
	options: Common<M> &
		Readonly<{
			value: string
			placeholder?: string | undefined
			/** The box's height, as layout: `min-h-30`. */
			controlClassName?: string | undefined
		}>,
) =>
	frame(
		h,
		options,
		Textarea(h, {
			id: options.id,
			isDisabled: options.isDisabled,
			controlClassName: options.controlClassName,
		})
			.attrs({ placeholder: options.placeholder })
			.value(options.value)
			.on("input", ({ value }) => options.onInput(value)),
	)

export const SelectField = <M>(
	h: Html.H<M>,
	options: Common<M> &
		Readonly<{
			value: string
			entries: ReadonlyArray<{ value: string; label: string }>
			/** A mark before the value, such as the picked impact's dot. */
			leading?: View.Content<M> | undefined
		}>,
) =>
	frame(
		h,
		options,
		SelectControl(h, {
			id: options.id,
			value: options.value,
			className: "w-full",
			isDisabled: options.isDisabled,
			isInvalid: (options.error ?? null) !== null,
			describedBy: (options.error ?? null) !== null ? `${options.id}-error` : undefined,
			leading: options.leading === undefined ? undefined : [options.leading],
			entries: selectOptions(options.entries),
			onChange: options.onInput,
		}),
		selectControlId(options.id),
	)

/** A value picked in a dialog: the field shows it, a click opens the dialog. */
export const ButtonField = <M>(
	h: Html.H<M>,
	options: FieldFrame<M> &
		Readonly<{
			value: string
			/** Shown, muted, while there is no value. */
			placeholder: string
			onClick: M
		}>,
) =>
	frame(
		h,
		options,
		Button(
			h,
			{ variant: "outline", isDisabled: options.isDisabled, className: "w-full justify-between" },
			[
				options.value === ""
					? Typography(h, { tone: "muted", truncate: true }).children(options.placeholder)
					: Typography(h, { truncate: true }).children(options.value),
				Icon(h, "ChevronDownIcon", { className: "text-muted-foreground" }),
			],
		)
			.id(options.id)
			.attrs({ "aria-haspopup": "dialog", "aria-labelledby": `${options.id}-label ${options.id}` })
			.on("click", options.onClick),
	)
