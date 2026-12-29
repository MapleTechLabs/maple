/** `/alerts/schedules/new`: creates an on-call schedule, or edits the one `?scheduleId=` names. */
import type { V2OnCallOverride } from "@maple/domain/http/v2"
import { Component, Subscription } from "effect/ui"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { failureMessage, type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Clock, Effect, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { oncallTabHref, scheduleHref } from "../model/shared/oncall-schedules"
import { formIssues } from "../model/shared/schedule-draft"
import { appRequestsLayer } from "../../../app-requests"
import { confirmUnsavedEdits, reportBreadcrumbs } from "../../../chrome"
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
	editingIdOf,
	ENTRY_MODEL,
	formOf,
	isDirty,
	isReady,
	isSessionLoaded,
	overridesStateOf,
	SCHEDULE_FORM_BREADCRUMBS,
	ScheduleFormDef,
	valueOf,
	zoneItems,
} from "./def"
import { LayersSection, NameSection, ZoneSection } from "./fields"
import { ReadScheduleClock, SaveSchedule, ScheduleFormMessage as Msg } from "./messages"
import { LazySchedulePreview } from "./preview"
import { scheduleFormUpdate } from "./update"

const FORM_WIDTH = "max-w-3xl"
const MINUTE_MS = 60_000
const NO_OVERRIDES: ReadonlyArray<V2OnCallOverride> = []

/** The preview's now line follows the clock, on the schedule page's 30-second cadence. */
const CLOCK_TICK = "30 seconds"

const backHref = (editingId: ReturnType<typeof editingIdOf>) =>
	editingId === null ? oncallTabHref() : scheduleHref(editingId)

/** The page's init, update, subscriptions and view; tests make it again over a seeded Model. */
export const scheduleFormImpl: Parameters<typeof ScheduleFormDef.make>[0] = {
	init: ($) => $.set(ENTRY_MODEL).run(ReadScheduleClock.make({})),
	update: scheduleFormUpdate,
	subscriptions: ($) => [
		reportBreadcrumbs(SCHEDULE_FORM_BREADCRUMBS),
		confirmUnsavedEdits(
			!$.model.isSaving && isDirty($),
			"This schedule has changes you have not saved. Leave without saving them?",
		),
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
									LazySchedulePreview(h, {
										timeZone: form.timeZone,
										layers: form.layers,
										members,
										nowMs: Num.multiply(
											Math.floor(Num.divideUnsafe(nowMs, MINUTE_MS)),
											MINUTE_MS,
										),
										isNew: !isEdit,
										weekOffset: model.previewWeekOffset,
										rangeDays: model.previewRange,
										overrides: valueOf(h.queries.overrides) ?? NO_OVERRIDES,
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
