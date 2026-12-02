// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/alerts/schedules/new`: creates an on-call schedule, or edits the one `?scheduleId=` names. */
import { Component, Subscription } from "@effect/ui"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { failureMessage, type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Clock, Effect, Option, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { oncallTabHref, scheduleHref } from "../../../../page/alerts/shared/oncall-schedules"
import { type Form, formIssues, payloadOf } from "../../../../page/alerts/schedule-form/form"
import { appRequestsLayer, Navigate } from "../../../app-requests"
import { reportBreadcrumbs } from "../../../chrome"
import { FocusCoverageGap } from "../../../kit/CoveragePreview"
import { DashboardPage } from "../../../kit/DashboardPage"
import { FormActionBar, FormCard, FormScrollArea, ManagersOnlyPage } from "../../../kit/FormSection"
import { SupportedTimeZones } from "../../../queries/alerts"
import {
	BrowserTimeZone,
	ListOrgMembers,
	ListScheduleOverrides,
	RefreshOnCallSchedule,
	RefreshScheduleOverrides,
	RetrieveOnCallSchedule,
} from "../../../queries/oncall"
import { ReadSessionGrants } from "../../../queries/session-grants"
import {
	canManage,
	type Context,
	editingIdOf,
	ENTRY_MODEL,
	formOf,
	isReady,
	isSessionLoaded,
	overridesStateOf,
	PREVIEW_SCOPE,
	SCHEDULE_FORM_BREADCRUMBS,
	ScheduleFormDef,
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
import { LayersSection, NameSection, ZoneSection } from "./fields"
import { ReadScheduleClock, SaveSchedule, ScheduleFormMessage as Msg } from "./messages"
import { SchedulePreview } from "./preview"

const FORM_WIDTH = "max-w-3xl"
const MINUTE_MS = 60_000

/** The preview's now line follows the clock, on the schedule page's 30-second cadence. */
const CLOCK_TICK = "30 seconds"

/** The form with `edit` over it; nothing happens before the form exists (still loading). */
const edited = ($: Context, edit: (form: Form) => Form) => {
	const form = formOf($)
	return form === null ? $.model : { ...$.model, form: edit(form) }
}

const backHref = (editingId: ReturnType<typeof editingIdOf>) =>
	editingId === null ? oncallTabHref() : scheduleHref(editingId)

/** The page's init, update, subscriptions and view; tests make it again over a seeded Model. */
export const scheduleFormImpl: Parameters<typeof ScheduleFormDef.make>[0] = {
	init: ($) => $.set(ENTRY_MODEL).run(ReadScheduleClock.make({})),
	update: {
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
			$.set(
				edited($, (form) => editLayer(form, key, (layer) => ({ ...layer, handoffWeekday: weekday }))),
			),
		PickedParticipant: ($, { key, value }) =>
			$.set(edited($, (form) => addParticipant(form, key, value))),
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
		ClickedPreviewPrevious: ($) => $.evolve({ previewWeekOffset: (offset) => Math.max(0, offset - 1) }),
		ClickedPreviewNext: ($) => $.evolve({ previewWeekOffset: (offset) => offset + 1 }),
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
	},
	subscriptions: () => [
		reportBreadcrumbs(SCHEDULE_FORM_BREADCRUMBS),
		Subscription.make("schedule-form-clock", true, () =>
			Stream.tick(CLOCK_TICK).pipe(
				Stream.drop(1),
				Stream.mapEffect(() =>
					Effect.map(Clock.currentTimeMillis, (nowMs) => Msg.ReadClock({ nowMs })),
				),
			),
		),
	],
	view: (h, model) => {
		const editingId = editingIdOf(h.props)
		const isEdit = editingId !== null
		const header = {
			title: isEdit ? "Edit schedule" : "New schedule",
			description: "Who is on call when: people take turns in layers, in one time zone.",
		}
		const mayManage = canManage(h.props, h.queries.grants)
		if (isSessionLoaded(h.props, h.queries.grants) && !mayManage)
			return ManagersOnlyPage(h, {
				header,
				permission: "oncall:manage",
				back: {
					href: backHref(editingId),
					label: isEdit ? "Back to the schedule" : "Back to on-call",
				},
			})
		const failed = (failure: LoadFailure) =>
			DashboardPage(h, header, [
				ErrorState(h, {
					failure,
					title: "Couldn't load the schedule",
					onRetry: Msg.ClickedRetryExisting(),
				}),
			])
		const loadFailure = AsyncResult.matchWithError(h.queries.existing, {
			onInitial: () => null,
			onError: (failure): LoadFailure | null => failure,
			onDefect: (defect): LoadFailure | null => toLoadFailure(defect),
			onSuccess: () => null,
		})
		if (isEdit && loadFailure !== null) return failed(loadFailure)
		const form = formOf({ model, props: h.props, queries: h.queries })
		const nowMs = model.nowMs
		if (!isReady(model, h.queries) || form === null || nowMs === null)
			return DashboardPage(h, header, [
				Skeleton(h, { className: "h-24 w-full" }),
				Skeleton(h, { className: "h-80 w-full" }),
			])
		const members = valueOf(h.queries.members)
		const membersError = AsyncResult.matchWithError(h.queries.members, {
			onInitial: () => null,
			onError: (error) => error,
			onDefect: () => "",
			onSuccess: () => null,
		})
		const issues = formIssues(form)
		return DashboardPage(h, { ...header, fill: true }, [
			FormScrollArea(
				h,
				[
					// From 60rem of room the form keeps a narrow column and the preview takes the rest, held in
					// view. Under that it follows the form.
					h.div
						.class(
							"grid gap-4 @min-[60rem]/scroll:grid-cols-[26rem_minmax(0,1fr)] @min-[60rem]/scroll:items-start",
						)
						.children(
							FormCard(
								h,
								[
									NameSection(h, form, model.isShowingErrors),
									ZoneSection(h, {
										timeZone: form.timeZone,
										items: zoneItems(valueOf(h.queries.zones) ?? [], form.timeZone),
										isShowingErrors: model.isShowingErrors,
									}),
									LayersSection(h, form, {
										members,
										membersError,
										timeZone: form.timeZone,
										isShowingErrors: model.isShowingErrors,
										count: form.layers.length,
									}),
								],
								FORM_WIDTH,
							),
							h.div
								.class(
									"min-w-0 rounded-md border bg-card p-4 @min-[60rem]/scroll:sticky @min-[60rem]/scroll:top-0 @min-[60rem]/scroll:max-h-[100cqh] @min-[60rem]/scroll:overflow-y-auto",
								)
								.children(
									SchedulePreview(h, {
										timeZone: form.timeZone,
										layers: form.layers,
										members,
										nowMs: Math.floor(nowMs / MINUTE_MS) * MINUTE_MS,
										isNew: !isEdit,
										weekOffset: model.previewWeekOffset,
										rangeDays: model.previewRange,
										overrides: valueOf(h.queries.overrides) ?? [],
										overridesState: overridesStateOf(isEdit, h.queries.overrides),
									}),
								),
						),
				],
				// A size container: the columns read its width and the preview's height limit its height.
				"@container-[size]/scroll",
			),
			FormActionBar(h, {
				issues,
				widthClass: FORM_WIDTH,
				notice:
					model.saveFailure === null
						? null
						: Alert(h, { variant: "crit", size: "sm", className: `mb-3 ${FORM_WIDTH}` }).children(
								Icon(h, "CircleXmarkIcon"),
								AlertTitle(h).children(
									isEdit ? "Couldn't save the schedule" : "Couldn't create the schedule",
								),
								AlertDescription(h).children(failureMessage(model.saveFailure)),
							),
				actions: [
					LinkButton(h, { variant: "outline", href: backHref(editingId) }, ["Cancel"]),
					Button(h, { isDisabled: !mayManage, isLoading: model.isSaving }, [
						isEdit ? "Save changes" : "Create schedule",
					]).on("click", Msg.ClickedSave()),
				],
			}),
		])
	},
}

export const ScheduleFormPageNoDeps = ScheduleFormDef.make(scheduleFormImpl)

export const ScheduleFormPage = ScheduleFormPageNoDeps.pipe(
	Component.provide([
		RetrieveOnCallSchedule.layer,
		ListScheduleOverrides.layer,
		ListOrgMembers.layer,
		BrowserTimeZone.layer,
		SupportedTimeZones.layer,
		ReadSessionGrants.layer,
		RefreshOnCallSchedule.layer,
		RefreshScheduleOverrides.layer,
		SaveSchedule.layer,
		...appRequestsLayer,
	]),
)
