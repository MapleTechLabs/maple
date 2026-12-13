// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The schedule form's update: each message's edit of the draft, the preview and the save. */
import { Number as Num, Array as Arr, Option } from "effect"
import { scheduleHref } from "../model/shared/oncall-schedules"
import { type Form, payloadOf } from "../model/shared/schedule-draft"
import { Navigate } from "../../../app-requests"
import { FocusCoverageGap } from "../../../kit/CoveragePreview"
import { RefreshOnCallSchedule, RefreshScheduleOverrides } from "../../../queries/oncall"
import {
	canManage,
	type Context,
	editingIdOf,
	formOf,
	PREVIEW_SCOPE,
	type ScheduleFormDef,
	valueOf,
	zoneItems,
} from "./def"
import {
	addLayer,
	addParticipant,
	addRestriction,
	editLayer,
	editRestriction,
	swapIndex,
	withZone,
} from "./edit"
import { SaveSchedule } from "./messages"

/** The form with `edit` over it; nothing happens before the form exists (still loading). */
const edited = ($: Context, edit: (form: Form) => Form) => {
	const form = formOf($)
	return form === null ? $.model : { ...$.model, form: edit(form) }
}

export const scheduleFormUpdate: Parameters<typeof ScheduleFormDef.make>[0]["update"] = {
	// The preview's now line and the gaps counted from it follow the clock while the editor is open.
	ReadClock: ($, { nowMs }) => $.evolve({ nowMs, openedAtMs: (opened) => opened ?? nowMs }),
	ClickedRetryExisting: ($) => $.run(RefreshOnCallSchedule.make({})),
	ClickedRetryOverrides: ($) => $.run(RefreshScheduleOverrides.make({})),
	ChangedName: ($, { value }) => $.set(edited($, (form) => ({ ...form, name: value }))),
	ChangedDescription: ($, { value }) => $.set(edited($, (form) => ({ ...form, description: value }))),
	PickedZone: ($, { zone }) => {
		const form = formOf($)
		const zones = valueOf($.queries.zones) ?? []
		return form === null || !Arr.contains(zoneItems(zones, form.timeZone), zone)
			? $.model
			: $.evolve({ form: withZone(form, zone) })
	},
	ClickedAddLayer: ($) => $.set(edited($, (form) => addLayer(form, $.model.nowMs ?? 0))),
	ClickedRemoveLayer: ($, { key }) =>
		$.set(
			edited($, (form) => ({
				...form,
				layers: Arr.filter(form.layers, (layer) => layer.key !== key),
			})),
		),
	// Layers are stored bottom first and drawn top first: "up" raises a layer over the next one.
	ClickedMoveLayer: ($, { key, direction }) =>
		$.set(
			edited($, (form) => ({
				...form,
				layers: swapIndex(
					form.layers,
					(layer) => layer.key === key,
					direction === "up" ? "down" : "up",
				),
			})),
		),
	ChangedLayerText: ($, { key, field, value }) =>
		$.set(
			edited($, (form) =>
				editLayer(form, key, (layer) =>
					field === "startsAt"
						? { ...layer, startsAt: value, startsAtMs: null }
						: { ...layer, [field]: value },
				),
			),
		),
	PickedRotation: ($, { key, rotation }) =>
		$.set(edited($, (form) => editLayer(form, key, (layer) => ({ ...layer, rotation })))),
	PickedHandoffWeekday: ($, { key, weekday }) =>
		$.set(edited($, (form) => editLayer(form, key, (layer) => ({ ...layer, handoffWeekday: weekday })))),
	PickedParticipant: ($, { key, value }) => $.set(edited($, (form) => addParticipant(form, key, value))),
	ClickedRemoveParticipant: ($, { key, userId }) =>
		$.set(
			edited($, (form) =>
				editLayer(form, key, (layer) => ({
					...layer,
					participants: Arr.filter(layer.participants, (id) => id !== userId),
				})),
			),
		),
	ClickedMoveParticipant: ($, { key, userId, direction }) =>
		$.set(
			edited($, (form) =>
				editLayer(form, key, (layer) => ({
					...layer,
					participants: swapIndex(layer.participants, (id) => id === userId, direction),
				})),
			),
		),
	ClickedAddRestriction: ($, { key }) => $.set(edited($, (form) => addRestriction(form, key))),
	ClickedRemoveRestriction: ($, { key, restrictionKey }) =>
		$.set(
			edited($, (form) =>
				editLayer(form, key, (layer) => ({
					...layer,
					restrictions: Arr.filter(
						layer.restrictions,
						(restriction) => restriction.key !== restrictionKey,
					),
				})),
			),
		),
	ToggledRestrictionDay: ($, { key, restrictionKey, weekday }) =>
		$.set(
			edited($, (form) =>
				editRestriction(form, key, restrictionKey, (restriction) => ({
					...restriction,
					weekdays: Arr.contains(restriction.weekdays, weekday)
						? Arr.filter(restriction.weekdays, (day) => day !== weekday)
						: [...restriction.weekdays, weekday],
				})),
			),
		),
	ChangedRestrictionTime: ($, { key, restrictionKey, edge, value }) =>
		$.set(
			edited($, (form) =>
				editRestriction(form, key, restrictionKey, (restriction) =>
					edge === "start"
						? { ...restriction, startTime: value }
						: { ...restriction, endTime: value },
				),
			),
		),
	// A draft has no past: the preview never steps back from today.
	ClickedPreviewPrevious: ($) =>
		$.evolve({ previewWeekOffset: (offset) => Num.ReducerMax.combine(0, Num.decrement(offset)) }),
	ClickedPreviewNext: ($) => $.evolve({ previewWeekOffset: (offset) => Num.increment(offset) }),
	ClickedPreviewToday: ($) => $.evolve({ previewWeekOffset: 0 }),
	PickedPreviewRange: ($, { days }) => $.evolve({ previewRange: days }),
	ClickedPreviewGap: ($, { index }) => $.run(FocusCoverageGap.make({ scope: PREVIEW_SCOPE, index })),
	ClickedSave: ($) => {
		const form = formOf($)
		if (form === null || $.model.isSaving || !canManage($.props, $.queries.grants)) return $.model
		return Option.match(payloadOf(form), {
			onNone: () => $.evolve({ form, isShowingErrors: true }),
			onSome: (payload) =>
				$.evolve({ form, isSaving: true, isShowingErrors: true, saveFailure: null }).run(
					SaveSchedule.make({ editingId: editingIdOf($.props), payload }),
				),
		})
	},
	SucceededSave: ($, { schedule }) =>
		$.evolve({ isSaving: false }).run(
			Navigate.make({
				url: scheduleHref(schedule.id),
				isReplace: true,
				toast: {
					type: "success",
					title: editingIdOf($.props) === null ? "Schedule created" : "Changes saved",
					description: "",
				},
			}),
		),
	FailedSave: ($, { failure }) => $.evolve({ isSaving: false, saveFailure: failure }),
}
