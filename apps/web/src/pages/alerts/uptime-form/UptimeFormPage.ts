/** `/alerts/uptime/new`: creates an uptime monitor, or edits the one `?monitorId=` names. */
import { VStack } from "@maple/views/kit/Stack"
import { cn } from "@maple/ui/lib/utils"
import { Component } from "effect/ui"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { monitorCostNotice } from "../../../kit/billing/uptime-allowance"
import { MONITOR_NOT_FOUND_CODE, monitorHref, uptimeTabHref } from "../../../kit/uptime/commands"
import { PROBE_LOCATION } from "../../../kit/uptime/derive"
import { formIssues, wireConfig, wirePayload } from "../../../kit/uptime/form-derive"
import { appRequestsLayer, Navigate } from "../../../app-requests"
import { confirmUnsavedEdits, reportBreadcrumbs } from "../../../chrome"
import { DashboardPage } from "../../../kit/DashboardPage"
import { FormActionBar, FormCard, FormScrollArea, ManagersOnlyPage } from "../../../kit/FormSection"
import { pickedDestination } from "../../../kit/PickList"
import { ResourceNotFound } from "../../../kit/ResourceNotFound"
import {
	AlertDestinationRows,
	ReadMonitorAllowance,
	RecentServiceNames,
	RetrieveUptimeMonitor,
	SupportedTimeZones,
} from "../../../queries/alerts"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { RefreshUptimeMonitor } from "../../../queries/uptime"
import {
	canManage,
	decodeDestinationId,
	edited,
	editingIdOf,
	ENTRY_MODEL,
	formOf,
	hasSavedRequestExtras,
	isDirty,
	isSessionLoaded,
	UPTIME_FORM_BREADCRUMBS,
	UptimeFormDef,
	valueOf,
	withForm,
} from "./def"
import { addAssertion, changedText, configKey, mapAssertion, named, retyped, withPatch } from "./edit"
import { AssertionsSection, type Draft, type H, RequestSection, ScheduleSection } from "./fields"
import {
	DnsSection,
	HeartbeatSection,
	MultistepSection,
	NotifySection,
	ServiceSection,
	TcpSection,
} from "./kinds"
import { SaveUptimeDraft, TestUptimeDraft, TrackMonitorCreated, UptimeFormMessage as Msg } from "./messages"
import { AfterSaveNote, KindPicker, MonitorCostCallout, SaveFailureNotice, TestPanel } from "./view"

const KindSections = (h: H, draft: Draft, isAdvancedOpen: boolean) => {
	const form = draft.form
	switch (form.kind) {
		case "http":
			return [
				...RequestSection(h, form, isAdvancedOpen),
				AssertionsSection(h, form),
				ScheduleSection(h, form),
			]
		case "tcp":
			return [...TcpSection(h, form), ScheduleSection(h, form)]
		case "dns":
			return [...DnsSection(h, form), ScheduleSection(h, form)]
		case "multistep":
			return [...MultistepSection(h, form), ScheduleSection(h, form)]
		case "heartbeat":
			return HeartbeatSection(h, draft)
	}
}

/** The page's init, update, subscriptions and view; tests make it again over a seeded Model. */
export const uptimeFormImpl: Parameters<typeof UptimeFormDef.make>[0] = {
	init: ($) => $.set(ENTRY_MODEL),
	update: {
		PickedKind: ($, { kind }) =>
			editingIdOf($.props) !== null
				? $.model
				: $.set({ ...withForm($.model, named({ ...formOf($), kind })), testResult: null }),
		ChangedText: ($, { field, value }) => $.set(edited($, (form) => changedText(form, field, value))),
		ChangedMethod: ($, { method }) => $.set(edited($, (form) => withPatch(form, { method }))),
		ChangedRecordType: ($, { recordType }) => $.set(edited($, (form) => withPatch(form, { recordType }))),
		ChangedScheduleMode: ($, { mode }) =>
			$.set(edited($, (form) => withPatch(form, { scheduleMode: mode }))),
		ChangedEveryUnit: ($, { unit }) => $.set(edited($, (form) => withPatch(form, { everyUnit: unit }))),
		ChangedGraceUnit: ($, { unit }) => $.set(edited($, (form) => withPatch(form, { graceUnit: unit }))),
		PickedInterval: ($, { seconds }) =>
			$.set(edited($, (form) => withPatch(form, { intervalSeconds: seconds }))),
		AddedAssertion: ($) => $.set(edited($, addAssertion)),
		RemovedAssertion: ($, { id }) =>
			$.set(
				edited($, (form) =>
					withPatch(form, { assertions: Arr.filter(form.assertions, (row) => row.id !== id) }),
				),
			),
		ChangedAssertionType: ($, { id, type }) =>
			$.set(edited($, (form) => mapAssertion(form, id, (row) => retyped(row, type)))),
		ChangedAssertion: ($, { id, part, value }) =>
			$.set(edited($, (form) => mapAssertion(form, id, (row) => ({ ...row, [part]: value })))),
		RemovedDestination: ($, { id }) =>
			$.set(
				edited($, (form) =>
					withPatch(form, {
						destinationIds: Arr.filter(form.destinationIds, (existing) => existing !== id),
					}),
				),
			),
		PickedDestination: ($, { id }) => {
			const form = formOf($)
			return Option.match(
				Option.flatMap(
					pickedDestination(id, valueOf($.queries.destinations), form.destinationIds),
					decodeDestinationId,
				),
				{
					onNone: () => $.model,
					onSome: (picked) =>
						$.set(
							withForm($.model, { ...form, destinationIds: [...form.destinationIds, picked] }),
						),
				},
			)
		},
		ClickedRetry: ($) => $.run(RefreshUptimeMonitor.make({})),
		ClickedTest: ($) => {
			const form = formOf($)
			return $.model.isTesting || form.kind !== "http"
				? $.model
				: $.evolve({ isTesting: true, testFailure: null, testedConfig: configKey(form) }).run(
						TestUptimeDraft.make({ config: wireConfig(form) }),
					)
		},
		// An edit since the click made this result about another config: drop it.
		SucceededTest: ($, { result }) =>
			$.model.testedConfig === null
				? $.evolve({ isTesting: false })
				: $.evolve({ isTesting: false, testResult: result, testFailure: null }),
		FailedTest: ($, { failure }) =>
			$.model.testedConfig === null
				? $.evolve({ isTesting: false })
				: $.evolve({ isTesting: false, testResult: null, testFailure: failure }),
		ClickedSave: ($) => {
			const form = formOf($)
			const editingId = editingIdOf($.props)
			return $.model.isSaving || !canManage($.props, $.queries.grants) || formIssues(form).length > 0
				? $.model
				: $.evolve({ isSaving: true, saveFailure: null }).run(
						SaveUptimeDraft.make({ editingId, payload: wirePayload(form, editingId !== null) }),
					)
		},
		SucceededSave: ($, { monitor }) => {
			const isNew = editingIdOf($.props) === null
			const navigate = Navigate.make({
				url: monitorHref(monitor.id),
				isReplace: true,
				toast: {
					type: "success",
					title: isNew ? "Monitor created" : "Changes saved",
					description: "",
				},
			})
			const saved = $.evolve({ isSaving: false })
			return isNew
				? saved.run(TrackMonitorCreated.make({ kind: monitor.kind }), navigate)
				: saved.run(navigate)
		},
		// Inline beside the action bar, never a toast over its buttons.
		FailedSave: ($, { failure }) => $.evolve({ isSaving: false, saveFailure: failure }),
	},
	subscriptions: ($) => [
		reportBreadcrumbs(UPTIME_FORM_BREADCRUMBS),
		confirmUnsavedEdits(
			!$.model.isSaving && isDirty($),
			"This monitor has changes you have not saved. Leave without saving them?",
		),
	],
	view: (h, model) => {
		const editingId = editingIdOf(h.props)
		const isEdit = editingId !== null
		const form = formOf({ model, props: h.props, queries: h.queries })
		const header = {
			title: isEdit ? "Edit monitor" : "New monitor",
			description:
				form.kind === "heartbeat"
					? "Maple records every ping and alerts when one is late or reports a failure."
					: `Maple checks it from ${PROBE_LOCATION} and records every check as a trace.`,
		}
		const mayManage = canManage(h.props, h.queries.grants)
		// Members can read monitors but not create or change them; the API refuses them too.
		if (isSessionLoaded(h.props, h.queries.grants) && !mayManage)
			return ManagersOnlyPage(h, {
				header,
				permission: "uptime_monitors:manage",
				back: isEdit
					? { href: monitorHref(editingId), label: "Back to the monitor" }
					: { href: uptimeTabHref(), label: "Back to uptime" },
			})
		const formPage = () => {
			const draft: Draft = {
				form,
				editingId,
				services: valueOf(h.queries.services) ?? [],
				timeZones: valueOf(h.queries.timeZones) ?? [],
				destinations: valueOf(h.queries.destinations),
			}
			const isHttp = form.kind === "http"
			const widthClass = isHttp ? "max-w-6xl" : "max-w-3xl"
			const issues = formIssues(form)
			const costNotice = isEdit ? null : monitorCostNotice(valueOf(h.queries.allowance) ?? null)
			const card = FormCard(h, [
				KindPicker(h, form, isEdit),
				...KindSections(h, draft, hasSavedRequestExtras(h.queries.existing)),
				ServiceSection(h, draft),
				NotifySection(h, draft),
			])
			const noticeClass = cn("mb-3", widthClass)
			return DashboardPage(h, { ...header, fill: true }, [
				FormScrollArea(h, [
					isHttp
						? h.div
								.class(cn("grid gap-4 lg:grid-cols-[minmax(0,1fr)_320px]", widthClass))
								.children(
									card,
									h.div.class("lg:sticky lg:top-0 lg:self-start").children(
										TestPanel(h, {
											form,
											isTesting: model.isTesting,
											result: model.testResult,
											failure: model.testFailure,
										}),
									),
								)
						: VStack(h, { gap: "2", className: widthClass }).children(
								card,
								!isEdit && AfterSaveNote(h, form.kind),
							),
				]),
				// Pinned under the scroller, outside it, so it never floats over the form.
				FormActionBar(h, {
					issues,
					widthClass,
					notice:
						model.saveFailure !== null
							? SaveFailureNotice(h, model.saveFailure, noticeClass)
							: costNotice === null
								? null
								: MonitorCostCallout(h, costNotice, noticeClass),
					actions: [
						LinkButton(
							h,
							{ variant: "outline", href: isEdit ? monitorHref(editingId) : uptimeTabHref() },
							["Cancel"],
						),
						Button(
							h,
							{
								// Until the session says this is a manager, a click would be dropped by `ClickedSave`.
								// A trial at its cap would only get the 402: the notice's Add card is the way on.
								isDisabled:
									issues.length > 0 || !mayManage || (costNotice?.needsCard ?? false),
								isLoading: model.isSaving,
							},
							[isEdit ? "Save changes" : "Create monitor"],
						).on("click", Msg.ClickedSave()),
					],
				}),
			])
		}
		if (!isEdit) return formPage()
		const failed = (failure: LoadFailure) =>
			DashboardPage(h, header, [
				failure.code === MONITOR_NOT_FOUND_CODE
					? ResourceNotFound(h, {
							title: "Monitor not found",
							description:
								"It may have been deleted. The list shows the ones your organization has now.",
							back: { href: uptimeTabHref(), label: "Back to uptime" },
						})
					: ErrorState(h, {
							failure,
							title: "Couldn't load the monitor",
							onRetry: Msg.ClickedRetry(),
						}),
			])
		return AsyncResult.matchWithError(h.queries.existing, {
			onInitial: () =>
				DashboardPage(h, header, [
					Skeleton(h, { className: "h-24 w-full" }),
					Skeleton(h, { className: "h-80 w-full" }),
				]),
			onError: failed,
			onDefect: (defect) => failed(toLoadFailure(defect)),
			onSuccess: formPage,
		})
	},
}

export const UptimeFormPageNoDeps = UptimeFormDef.make(uptimeFormImpl)

export const UptimeFormPage = UptimeFormPageNoDeps.pipe(
	Component.provide([
		RetrieveUptimeMonitor.layer,
		RecentServiceNames.layer,
		SupportedTimeZones.layer,
		AlertDestinationRows.layer,
		ReadMonitorAllowance.layer,
		ReadSessionGrants.layer,
		RefreshUptimeMonitor.layer,
		SaveUptimeDraft.layer,
		TestUptimeDraft.layer,
		TrackMonitorCreated.layer,
		...appRequestsLayer,
	]),
)
