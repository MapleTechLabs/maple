/** `/alerts/slos/new`: creates an SLO, or edits the one `?sloId=` names. */
import type { SloId } from "@maple/domain"
import { AlertDestinationId } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Component } from "effect/ui"
import { Html } from "effect/ui/html"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { failureMessage, LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Equal, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { SLO_NOT_FOUND_CODE, sloHref, sloIdFromUrl, slosTabHref } from "../model/shared/slo-commands"
import { formFromSlo, formIssues, wirePayload } from "./derive"
import { emptyForm, Form, type Tier } from "./form"
import { AlertsSloNewSearch } from "../../../route/search"
import { appRequestsLayer, Navigate } from "../../../app-requests"
import { confirmUnsavedEdits, reportBreadcrumbs } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage } from "../../../kit/DashboardPage"
import { FormActionBar, FormCard, FormScrollArea, ManagersOnlyPage } from "../../../kit/FormSection"
import { pickedDestination } from "../../../kit/PickList"
import { ResourceNotFound } from "../../../kit/ResourceNotFound"
import { AlertDestinationRows, RecentServiceNames, RetrieveSlo } from "../../../queries/alerts"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { RefreshSlo } from "../../../queries/slo"
import { RetryServices, SaveSlo, SloFormMessage as Msg, TrackSloCreated } from "./messages"
import {
	AlertingSection,
	IndicatorSection,
	NameSection,
	ServiceSection,
	TargetSection,
	WindowSection,
} from "./view"

export const SloFormProps = nativePageProps({ search: AlertsSloNewSearch })
type SloFormProps = typeof SloFormProps.Type

const FORM_WIDTH = "max-w-3xl"

export const SLO_FORM_BREADCRUMBS = [
	{ label: "Alerts", href: "/alerts" },
	{ label: "SLOs", href: slosTabHref() },
]

/** The SLO the route edits; `null` creates. */
export const editingIdOf = (props: SloFormProps): SloId | null =>
	Option.getOrNull(Option.flatMap(Option.fromNullishOr(props.search.sloId), sloIdFromUrl))

export const SloFormDef = Html.component({
	name: "SloFormPage",
	props: SloFormProps,
	model: Schema.Struct({
		/** The form once edited; until then it reads from the route or the edited SLO. */
		form: Schema.NullOr(Form),
		isSaving: Schema.Boolean,
		/** The last save's failure, shown beside the action bar. */
		saveFailure: Schema.NullOr(LoadFailure),
	}),
	message: Msg,
	queries: {
		existing: {
			query: RetrieveSlo,
			args: ({ props }) => {
				const sloId = editingIdOf(props)
				return sloId === null ? undefined : { orgId: props.context.orgId, sloId }
			},
		},
		services: { query: RecentServiceNames, args: ({ props }) => ({ orgId: props.context.orgId }) },
		destinations: { query: AlertDestinationRows, args: ({ props }) => ({ orgId: props.context.orgId }) },
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
	},
})

type Queries = Parameters<Parameters<typeof SloFormDef.view>[0]>[0]["queries"]

/** The form as it stands: edited, else the edited SLO's once it loads, else a new one. */
const currentForm = (form: Form | null, props: SloFormProps, existing: Queries["existing"]): Form =>
	form ??
	(AsyncResult.isSuccess(existing)
		? formFromSlo(existing.value)
		: emptyForm({ serviceName: props.search.serviceName ?? "" }))

/** The session answered; until then a member is not yet told the form is admin-only. */
const isSessionLoaded = (props: SloFormProps, grants: Queries["grants"]) =>
	!props.context.requiresSession || AsyncResult.isSuccess(grants)

const canManage = (props: SloFormProps, grants: Queries["grants"]) =>
	!props.context.requiresSession ||
	(AsyncResult.isSuccess(grants) && Policy.can(grants.value ?? [], "slos:manage"))

const destinationsOf = (destinations: Queries["destinations"]) =>
	AsyncResult.isSuccess(destinations) ? destinations.value : null

const idsOf = (form: Form, tier: Tier) =>
	tier === "critical" ? form.criticalDestinationIds : form.warningDestinationIds

const withIds = (tier: Tier, ids: ReadonlyArray<AlertDestinationId>): Partial<Form> =>
	tier === "critical" ? { criticalDestinationIds: ids } : { warningDestinationIds: ids }

const decodeDestinationId = Schema.decodeUnknownOption(AlertDestinationId)

type Context = Readonly<{
	model: Readonly<{ form: Form | null }>
	props: SloFormProps
	queries: Readonly<{ existing: Queries["existing"] }>
}>

/** The current form with `patch` over it. */
const patched = ({ model, props, queries }: Context, patch: Partial<Form>): Form => ({
	...currentForm(model.form, props, queries.existing),
	...patch,
})

/** The form differs from the one it opened with. */
const isDirty = ({ model, props, queries }: Context): boolean =>
	model.form !== null && !Equal.equals(model.form, currentForm(null, props, queries.existing))

export type SloFormModel = Parameters<Parameters<typeof SloFormDef.view>[0]>[1]

export const ENTRY_MODEL: SloFormModel = { form: null, isSaving: false, saveFailure: null }

/** The page's init, update, subscriptions and view; tests make it again over a seeded Model. */
export const sloFormImpl: Parameters<typeof SloFormDef.make>[0] = {
	init: ($) => $.set(ENTRY_MODEL),
	update: {
		ChangedText: ($, { field, value }) => $.evolve({ form: patched($, { [field]: value }) }),
		PickedSliType: ($, { sliType }) => $.evolve({ form: patched($, { sliType }) }),
		PickedThreshold: ($, { thresholdMs }) => $.evolve({ form: patched($, { thresholdMs }) }),
		PickedTarget: ($, { target }) => $.evolve({ form: patched($, { target }) }),
		PickedWindow: ($, { windowDays }) => $.evolve({ form: patched($, { windowDays }) }),
		ToggledAlerting: ($) => {
			const form = currentForm($.model.form, $.props, $.queries.existing)
			return $.evolve({ form: { ...form, alertingEnabled: !form.alertingEnabled } })
		},
		RemovedDestination: ($, { tier, id }) => {
			const form = currentForm($.model.form, $.props, $.queries.existing)
			return $.evolve({
				form: {
					...form,
					...withIds(
						tier,
						Arr.filter(idsOf(form, tier), (existing) => existing !== id),
					),
				},
			})
		},
		PickedDestination: ($, { tier, id }) => {
			const form = currentForm($.model.form, $.props, $.queries.existing)
			const ids = idsOf(form, tier)
			return Option.match(
				Option.flatMap(
					pickedDestination(id, destinationsOf($.queries.destinations), ids),
					decodeDestinationId,
				),
				{
					onNone: () => $.model,
					onSome: (picked) => $.evolve({ form: { ...form, ...withIds(tier, [...ids, picked]) } }),
				},
			)
		},
		ClickedRetry: ($) => $.run(RefreshSlo.make({})),
		ClickedRetryServices: ($) => $.run(RetryServices.make({})),
		ClickedSave: ($) => {
			const form = currentForm($.model.form, $.props, $.queries.existing)
			return $.model.isSaving || !canManage($.props, $.queries.grants) || formIssues(form).length > 0
				? $.model
				: $.evolve({ isSaving: true, saveFailure: null }).run(
						SaveSlo.make({ editingId: editingIdOf($.props), payload: wirePayload(form) }),
					)
		},
		SucceededSave: ($, { slo }) => {
			const isNew = editingIdOf($.props) === null
			const navigate = Navigate.make({
				url: sloHref(slo.id),
				isReplace: true,
				toast: { type: "success", title: isNew ? "SLO created" : "Changes saved", description: "" },
			})
			const saved = $.evolve({ isSaving: false })
			return isNew ? saved.run(TrackSloCreated.make({}), navigate) : saved.run(navigate)
		},
		// Inline beside the action bar, never a toast over its buttons.
		FailedSave: ($, { failure }) => $.evolve({ isSaving: false, saveFailure: failure }),
	},
	subscriptions: ($) => [
		reportBreadcrumbs(SLO_FORM_BREADCRUMBS),
		confirmUnsavedEdits(
			!$.model.isSaving && isDirty($),
			"This SLO has changes you have not saved. Leave without saving them?",
		),
	],
	view: (h, model) => {
		const editingId = editingIdOf(h.props)
		const header = {
			title: editingId === null ? "New SLO" : "Edit SLO",
			description:
				"The share of a service's requests that must be good, and the error budget that leaves.",
		}
		if (isSessionLoaded(h.props, h.queries.grants) && !canManage(h.props, h.queries.grants))
			return ManagersOnlyPage(h, {
				header,
				permission: "slos:manage",
				back:
					editingId === null
						? { href: slosTabHref(), label: "Back to SLOs" }
						: { href: sloHref(editingId), label: "Back to the SLO" },
			})
		const formPage = () => {
			const form = currentForm(model.form, h.props, h.queries.existing)
			const destinations = destinationsOf(h.queries.destinations)
			const issues = formIssues(form)
			return DashboardPage(h, { ...header, fill: true }, [
				FormScrollArea(h, [
					FormCard(
						h,
						[
							NameSection(h, form),
							ServiceSection(h, form, h.queries.services),
							IndicatorSection(h, form),
							TargetSection(h, form),
							WindowSection(h, form),
							AlertingSection(h, form, destinations),
						],
						FORM_WIDTH,
					),
				]),
				FormActionBar(h, {
					issues,
					widthClass: FORM_WIDTH,
					notice:
						model.saveFailure === null
							? null
							: Alert(h, {
									variant: "crit",
									size: "sm",
									className: `mb-3 ${FORM_WIDTH}`,
								}).children(
									Icon(h, "CircleXmarkIcon"),
									AlertTitle(h).children("Couldn't save the SLO"),
									AlertDescription(h).children(failureMessage(model.saveFailure)),
								),
					actions: [
						LinkButton(
							h,
							{
								variant: "outline",
								href: editingId === null ? slosTabHref() : sloHref(editingId),
							},
							["Cancel"],
						),
						Button(
							h,
							{
								// Until the session says this is a manager, a click would be dropped by `ClickedSave`.
								isDisabled: issues.length > 0 || !canManage(h.props, h.queries.grants),
								isLoading: model.isSaving,
							},
							[editingId === null ? "Create SLO" : "Save changes"],
						).on("click", Msg.ClickedSave()),
					],
				}),
			])
		}
		if (editingId === null) return formPage()
		const failed = (failure: LoadFailure) =>
			DashboardPage(h, header, [
				failure.code === SLO_NOT_FOUND_CODE
					? ResourceNotFound(h, {
							title: "SLO not found",
							description:
								"It may have been deleted. The list shows the ones your organization has now.",
							back: { href: slosTabHref(), label: "Back to SLOs" },
						})
					: ErrorState(h, {
							failure,
							title: "Couldn't load the SLO",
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

export const SloFormPageNoDeps = SloFormDef.make(sloFormImpl)

export const SloFormPage = SloFormPageNoDeps.pipe(
	Component.provide([
		RetrieveSlo.layer,
		RecentServiceNames.layer,
		AlertDestinationRows.layer,
		ReadSessionGrants.layer,
		RefreshSlo.layer,
		RetryServices.layer,
		SaveSlo.layer,
		TrackSloCreated.layer,
		...appRequestsLayer,
	]),
)
