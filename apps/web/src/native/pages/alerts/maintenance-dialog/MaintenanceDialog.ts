// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The "New maintenance window" / "Edit maintenance window" dialog (Effect UI), as
 * `page/alerts/maintenance-dialog`: name, what it covers, when it runs, and its options. The opener
 * keys it per opening, holds `open`, and hears `Closed` and `Saved`.
 */
import { AlertRuleId } from "@maple/domain/http"
import { Component } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { FormDialog } from "@maple/views/kit/FormDialog"
import { Icon } from "@maple/views/kit/Icon"
import { Array as Arr, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { SupportedTimeZones } from "../../../queries/alerts"
import { CoversSection, OptionsSection, ScheduleSection, shown, textField } from "./fields"
import { editForm, Form, inZone, nameError, newForm, reasonError, requestOf, zoneItems } from "./form"
import {
	MaintenanceDialogEvents,
	MaintenanceDialogMessage as Msg,
	MaintenanceDialogProps,
	SaveMaintenanceWindow,
} from "./messages"

export { MaintenanceDialogEvents, MaintenanceDialogProps } from "./messages"

export const MaintenanceDialogDef = Html.component({
	name: "MaintenanceDialog",
	props: MaintenanceDialogProps,
	model: Schema.Struct({
		form: Form,
		isSaving: Schema.Boolean,
		/** A save was tried: every field shows what is wrong with it. */
		isShowingErrors: Schema.Boolean,
		saveError: Schema.NullOr(Schema.String),
	}),
	message: Msg,
	events: MaintenanceDialogEvents,
	queries: { zones: { query: SupportedTimeZones, args: () => ({}) } },
})

type Model = Parameters<Parameters<typeof MaintenanceDialogDef.view>[0]>[1]

const isRuleId = Schema.is(AlertRuleId)

const toggled = <A>(values: ReadonlyArray<A>, value: A): ReadonlyArray<A> =>
	values.includes(value) ? Arr.filter(values, (existing) => existing !== value) : [...values, value]

/** The model with `edit` over its form, unless a save is in flight: the saved window is what shows. */
const edited = (model: Model, edit: (form: Form) => Form): Model =>
	model.isSaving ? model : { ...model, form: edit(model.form) }

export const maintenanceDialogImpl: Parameters<typeof MaintenanceDialogDef.make>[0] = {
	init: ($) =>
		$.set({
			form:
				$.props.window === null
					? newForm($.props.nowMs, $.props.timeZone)
					: editForm($.props.window, $.props.nowMs, $.props.timeZone),
			isSaving: false,
			isShowingErrors: false,
			saveError: null,
		}),
	update: {
		RequestedClose: ($) => ($.model.isSaving ? $.model : $.emit(MaintenanceDialogEvents.Closed())),
		ChangedName: ($, { value }) => edited($.model, (form) => ({ ...form, name: value })),
		ChangedReason: ($, { value }) => edited($.model, (form) => ({ ...form, reason: value })),
		ChangedMatcher: ($, { field, value }) =>
			edited($.model, (form) => ({ ...form, typed: { ...form.typed, [field]: value } })),
		PickedRule: ($, { value }) =>
			isRuleId(value)
				? edited($.model, (form) =>
						form.ruleIds.includes(value) ? form : { ...form, ruleIds: [...form.ruleIds, value] },
					)
				: $.model,
		ClickedRemoveRule: ($, { ruleId }) =>
			edited($.model, (form) => ({
				...form,
				ruleIds: Arr.filter(form.ruleIds, (id) => id !== ruleId),
			})),
		ChangedKind: ($, { kind }) => edited($.model, (form) => ({ ...form, kind })),
		ChangedStartsAt: ($, { value }) => edited($.model, (form) => ({ ...form, startsAt: value })),
		ChangedEndsAt: ($, { value }) => edited($.model, (form) => ({ ...form, endsAt: value })),
		ToggledDay: ($, { day }) => edited($.model, (form) => ({ ...form, days: toggled(form.days, day) })),
		ChangedStartTime: ($, { value }) => edited($.model, (form) => ({ ...form, startTime: value })),
		ChangedDuration: ($, { value }) => edited($.model, (form) => ({ ...form, durationMinutes: value })),
		// A zone picked from the list; anything typed that is not a zone leaves the form's zone alone.
		PickedZone: ($, { value }) => {
			const zones = AsyncResult.isSuccess($.queries.zones) ? $.queries.zones.value : []
			return zoneItems(zones, $.model.form.timeZone).includes(value) && value !== $.model.form.timeZone
				? edited($.model, (form) => inZone(form, value))
				: $.model
		},
		ToggledExcludeFromBaselines: ($) =>
			edited($.model, (form) => ({ ...form, excludeFromBaselines: !form.excludeFromBaselines })),
		ToggledEnabled: ($) => edited($.model, (form) => ({ ...form, enabled: !form.enabled })),
		ClickedSave: ($) =>
			$.model.isSaving
				? $.model
				: Option.match(requestOf($.model.form), {
						onNone: () => $.evolve({ isShowingErrors: true }),
						onSome: (request) =>
							$.evolve({ isSaving: true, isShowingErrors: true, saveError: null }).run(
								SaveMaintenanceWindow.make({ request }),
							),
					}),
		SucceededSave: ($) =>
			$.evolve({ isSaving: false }).emit(
				MaintenanceDialogEvents.Saved({ isNew: $.model.form.editing === null }),
			),
		FailedSave: ($, { message }) => $.evolve({ isSaving: false, saveError: message }),
	},
	view: (h, model) => {
		const props = h.props
		const isEditing = model.form.editing !== null
		const s = {
			id: props.id,
			form: model.form,
			isSaving: model.isSaving,
			isShowingErrors: model.isShowingErrors,
			zones: AsyncResult.isSuccess(h.queries.zones) ? h.queries.zones.value : [],
			rules: props.rules,
		}
		return FormDialog(h, {
			id: props.id,
			open: props.open,
			onClose: Msg.RequestedClose(),
			className: "sm:max-w-xl",
			title: isEditing ? "Edit maintenance window" : "New maintenance window",
			description:
				"Each occurrence silences the rules it covers. Rules keep checking and incidents still open, but no one is paged.",
			panelClassName: "space-y-5",
			fields: [
				textField(h, s, {
					name: "name",
					label: "Name",
					value: model.form.name,
					placeholder: "Weekend database maintenance",
					onInput: (value) => Msg.ChangedName({ value }),
					error: shown(s, nameError(model.form.name)),
				}),
				CoversSection(h, s),
				ScheduleSection(h, s),
				textField(h, s, {
					name: "reason",
					label: "Reason (optional)",
					value: model.form.reason,
					placeholder: "Vacuum and index rebuilds",
					onInput: (value) => Msg.ChangedReason({ value }),
					error: shown(s, reasonError(model.form.reason)),
				}),
				OptionsSection(h, s),
				...(model.saveError === null
					? []
					: [
							Alert(h, { variant: "crit", size: "sm" }).children(
								Icon(h, "CircleXmarkIcon"),
								AlertTitle(h).children(
									isEditing ? "Couldn't save window" : "Couldn't create window",
								),
								AlertDescription(h).children(model.saveError),
							),
						]),
			],
			onSubmit: Msg.ClickedSave(),
			submitLabel: isEditing ? "Save window" : "Create window",
			isPending: model.isSaving,
		})
	},
}

export const MaintenanceDialogNoDeps = MaintenanceDialogDef.make(maintenanceDialogImpl)

export const MaintenanceDialog = MaintenanceDialogNoDeps.pipe(
	Component.provide([SupportedTimeZones.layer, SaveMaintenanceWindow.layer]),
)
