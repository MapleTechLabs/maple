// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The rules form's text fields and lenses (Effect UI). */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Checkbox, labelId as checkboxLabelId } from "@maple/views/kit/Checkbox"
import { Field, FieldDescription, FieldLabel } from "@maple/views/kit/Field"
import { Input } from "@maple/views/kit/Input"
import { Label } from "@maple/views/kit/Label"
import { SwitchControl } from "@maple/views/kit/Switch"
import { Textarea } from "@maple/views/kit/Textarea"
import { Typography } from "@maple/views/kit/Typography"
import type { FieldIds, FieldState } from "@maple/views/kit/field.helpers"
import { vstackClass } from "@maple/views/kit/stack.helpers"
import { Array as Arr, Option } from "effect"
import { CATEGORY_LABELS } from "../model/kit/code-review-format"
import { RULES_COPY } from "./copy"
import {
	parentCategories,
	type RulesFormMessage,
	RulesFormMessage as Msg,
	type RulesFormView,
	type TextField,
} from "./form"
import { ALL_CATEGORIES } from "./state"

/** The form's messages lifted to the page's. */
export type Wrap<M> = (message: RulesFormMessage) => M

export const idsOf = (formId: string, name: string): FieldIds => ({
	control: `${formId}-${name}`,
	label: `${formId}-${name}-label`,
	error: `${formId}-${name}-error`,
	description: `${formId}-${name}-description`,
})

/** The field state of a text control: dirty against what it was built with. */
export const textState = (form: RulesFormView, name: TextField): FieldState => ({
	isInvalid: false,
	isDirty: form.state[name] !== form.saved[name],
	isFilled: form.state[name] !== "",
	isFocused: form.model.focused === name,
	isTouched: form.model.touched.includes(name),
})

/** Field state of a select or switch: filled while it holds a value. */
export const valueState = (isFilled: boolean): FieldState => ({
	isInvalid: false,
	isDirty: false,
	isFilled,
	isFocused: false,
	isTouched: false,
})

const stateAttrs = (state: FieldState) => ({
	"data-dirty": state.isDirty ? "" : undefined,
	"data-filled": state.isFilled ? "" : undefined,
	"data-focused": state.isFocused ? "" : undefined,
	"data-touched": state.isTouched ? "" : undefined,
})

export type TextFieldOptions<M> = Readonly<{
	name: TextField
	slug: string
	label: string
	placeholder: string
	controlClassName: string
	maxLength?: number | undefined
	description: ReadonlyArray<View.Content<M> | string>
}>

export const TextareaField = <M>(
	h: Html.H<M>,
	form: RulesFormView,
	wrap: Wrap<M>,
	options: TextFieldOptions<M>,
) => {
	const ids = idsOf(form.model.id, options.slug)
	const state = textState(form, options.name)
	return Field(h, { className: "items-stretch", state }).children(
		FieldLabel(h, { ids, state }).children(options.label),
		Textarea(h, {
			id: ids.control,
			size: "sm",
			controlClassName: options.controlClassName,
			isDisabled: form.model.isSaving,
		})
			.attrs({
				"aria-describedby": ids.description ?? "",
				"aria-labelledby": ids.label,
				...stateAttrs(state),
				maxlength: Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(options.maxLength), String),
				),
				placeholder: options.placeholder,
			})
			.value(form.state[options.name])
			.on("input", ({ value }) => wrap(Msg.ChangedText({ field: options.name, value })))
			.on("focus", wrap(Msg.FocusedText({ field: options.name })))
			.on("blur", wrap(Msg.BlurredText({ field: options.name }))),
		FieldDescription(h, { ids, state }).children(options.description),
	)
}

export type NumberFieldOptions<M> = Readonly<{
	name: TextField
	slug: string
	label: string
	max: number
	placeholder: string
	description: ReadonlyArray<View.Content<M> | string>
}>

export const NumberField = <M>(
	h: Html.H<M>,
	form: RulesFormView,
	wrap: Wrap<M>,
	options: NumberFieldOptions<M>,
) => {
	const ids = idsOf(form.model.id, options.slug)
	const state = textState(form, options.name)
	return Field(h, { className: "items-stretch", state }).children(
		FieldLabel(h, { ids, state }).children(options.label),
		Input(h, { id: ids.control, type: "number", fieldState: state, isDisabled: form.model.isSaving })
			.attrs({
				"aria-describedby": ids.description ?? "",
				"aria-labelledby": ids.label,
				inputmode: "numeric",
				max: String(options.max),
				min: "1",
				placeholder: options.placeholder,
				step: "1",
			})
			.value(form.state[options.name])
			.on("input", ({ value }) => wrap(Msg.ChangedText({ field: options.name, value })))
			.on("focus", wrap(Msg.FocusedText({ field: options.name })))
			.on("blur", wrap(Msg.BlurredText({ field: options.name }))),
		FieldDescription(h, { ids, state }).children(options.description),
	)
}

/** The lenses: a checkbox per category, or the organization's while the switch inherits them. */
export const Lenses = <M>(h: Html.H<M>, form: RulesFormView, wrap: Wrap<M>) => {
	const { id, isSaving } = form.model
	const isInherited = form.state.categories === null
	const current = form.state.categories ?? parentCategories(form)
	return h.fieldset.class(vstackClass({ gap: "2" })).children(
		h.legend.class("mb-2 flex w-full items-center justify-between gap-3 text-sm font-medium").children(
			"Lenses",
			form.model.mode === "repository" &&
				Label(h, { className: "flex text-xs font-normal text-muted-foreground sm:text-xs" })
					.attr("id", `${id}-inherit-lenses-label`)
					.children(
						"Use the organization's",
						SwitchControl(h, {
							id: `${id}-inherit-lenses`,
							inputId: `${id}-inherit-lenses-input`,
							isChecked: isInherited,
							isDisabled: isSaving,
							labelledBy: `${id}-inherit-lenses-label`,
							onToggle: wrap(Msg.ToggledInheritCategories()),
						}),
					),
		),
		h.div.class("grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3").children(
			Arr.map(ALL_CATEGORIES, (category) => {
				const inputId = `${id}-lens-${category}`
				return Label(h, {
					className: "flex text-sm font-normal has-disabled:text-muted-foreground sm:text-sm",
				})
					.key(category)
					.attr("id", checkboxLabelId(inputId))
					.children(
						Checkbox(h, {
							id: `${inputId}-root`,
							inputId,
							isChecked: current.includes(category),
							isDisabled: isInherited || isSaving,
							onToggle: wrap(Msg.ToggledCategory({ category })),
						}),
						CATEGORY_LABELS[category],
					)
			}),
		),
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children(RULES_COPY.lensesHint),
	)
}
