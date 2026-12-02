// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The rules form's selects, switches and footer (Effect UI). */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Field, FieldDescription, FieldLabel } from "@maple/views/kit/Field"
import { LockedControl } from "@maple/views/kit/LockedControl"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { SettingRow } from "@maple/views/kit/SettingRow"
import { HStack } from "@maple/views/kit/Stack"
import { SwitchControl } from "@maple/views/kit/Switch"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import { denialReason } from "../../../../page/kit/session-grants"
import { RulesFormMessage as Msg, type RulesFormView, type SelectField, type SwitchField } from "./form"
import { INHERIT, sameState, validate } from "./state"
import { idsOf, valueState, type Wrap } from "./view-fields"

const entries = (items: ReadonlyArray<readonly [string, string]>): ReadonlyArray<SelectEntry> =>
	Arr.map(items, ([value, label]) => ({ _tag: "Item", item: { value, label } }))

/** The control as it is, or drawn locked with who may use it when `reason` is set. */
const Locked = <M>(h: Html.H<M>, reason: string | undefined, control: View.Content<M>, className?: string) =>
	reason === undefined
		? control
		: LockedControl(h, reason, control, className === undefined ? {} : { className })

export type ChoiceFieldOptions = Readonly<{
	name: SelectField
	slug: string
	label: string
	items: ReadonlyArray<readonly [string, string]>
	className: string
	description?: string | undefined
	lockReason?: string | undefined
}>

export const ChoiceField = <M>(
	h: Html.H<M>,
	form: RulesFormView,
	wrap: Wrap<M>,
	options: ChoiceFieldOptions,
) => {
	const ids = idsOf(form.model.id, options.slug)
	const state = valueState(true)
	const id = `${form.model.id}-${options.name}`
	const items = entries(options.items)
	const value = form.state[options.name]
	return Field(h, { className: "items-stretch", state }).children(
		FieldLabel(h, { ids, state }).children(options.label),
		Locked(
			h,
			options.lockReason,
			Select(h, {
				key: id,
				props: { id, value, entries: items },
				onEmit: {
					ChangedValue: ({ value: picked }) =>
						wrap(Msg.PickedSelect({ field: options.name, value: picked })),
				},
				view: (select) =>
					h.div.class("contents").children(
						SelectView(h, select, {
							entries: items,
							// Locked, the wrapper takes the width and the select fills it.
							className: options.lockReason === undefined ? options.className : "w-full",
							labelledBy: ids.label,
							describedBy: options.description === undefined ? undefined : ids.description,
							isDisabled: options.lockReason !== undefined,
						}),
					),
			}),
			options.className,
		),
		options.description !== undefined &&
			FieldDescription(h, { ids, state }).children(options.description),
	)
}

export type SwitchRowOptions = Readonly<{
	name: SwitchField
	slug: string
	label: string
	description: string
	lockReason?: string | undefined
}>

export const SwitchRow = <M>(h: Html.H<M>, form: RulesFormView, wrap: Wrap<M>, options: SwitchRowOptions) => {
	const ids = {
		control: `${form.model.id}-${options.slug}`,
		label: `${form.model.id}-${options.slug}-label`,
		description: `${form.model.id}-${options.slug}-description`,
	}
	const isChecked = form.state[options.name] === "on"
	const parts = SwitchControl(h, {
		id: `${ids.control}-switch`,
		inputId: ids.control,
		isChecked,
		isDisabled: form.model.isSaving || options.lockReason !== undefined,
		labelledBy: ids.label,
		describedBy: ids.description,
		isFilled: isChecked,
		onToggle: wrap(Msg.ToggledSwitch({ field: options.name })),
	})
	return SettingRow(h, {
		ids,
		label: options.label,
		description: options.description,
		filled: isChecked,
		// The track takes the lock; the hidden input stays outside the hover target.
		control: Arr.map(parts, (part, index) => (index === 0 ? Locked(h, options.lockReason, part) : part)),
	})
}

export type ToggleSettingOptions = SwitchRowOptions &
	Readonly<{
		inherited: boolean
		/** Off whatever is saved (a public repository's Maple tools): every option reads "Off". */
		forcedOff?: boolean | undefined
	}>

/** A switch for the organization, a select that can inherit for a repository. */
export const ToggleSetting = <M>(
	h: Html.H<M>,
	form: RulesFormView,
	wrap: Wrap<M>,
	options: ToggleSettingOptions,
) =>
	form.model.mode === "organization"
		? SwitchRow(h, form, wrap, options)
		: ChoiceField(h, form, wrap, {
				name: options.name,
				slug: options.slug,
				label: options.label,
				className: "w-full sm:w-1/2",
				description: options.description,
				lockReason: options.lockReason,
				items:
					options.forcedOff === true
						? [
								[INHERIT, "Off"],
								["on", "Off"],
								["off", "Off"],
							]
						: [
								[INHERIT, `Organization default (${options.inherited ? "On" : "Off"})`],
								["on", "On"],
								["off", "Off"],
							],
			})

export const Footer = <M>(h: Html.H<M>, form: RulesFormView, wrap: Wrap<M>, canEdit: boolean) => {
	const { model } = form
	const problem = validate(form.state)
	const isDirty = !sameState(form.state, form.saved)
	const save = (isLocked: boolean) =>
		Button(h, { isLoading: model.isSaving, isDisabled: isLocked || !isDirty || problem !== null }, [
			"Save",
		]).on("click", wrap(Msg.ClickedSave()))
	return [
		model.error !== null
			? Typography(h, { size: "xs", tone: "error", as: "p" })
					.attr("role", "alert")
					.children(model.error)
			: problem !== null &&
				isDirty &&
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children(problem),
		HStack(h, { gap: "3", align: "center", justify: "end", className: "border-t pt-4" }).children(
			Button(h, { variant: "outline", isDisabled: !isDirty || model.isSaving }, ["Reset"]).on(
				"click",
				wrap(Msg.ClickedReset()),
			),
			canEdit ? save(false) : LockedControl(h, denialReason("code_review:configure"), save(true)),
		),
	]
}
