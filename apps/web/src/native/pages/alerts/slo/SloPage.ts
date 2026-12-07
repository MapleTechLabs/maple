// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/alerts/slos/$sloId`: one SLO, its figures, charts, burn rates, alerting and incidents. */
import { Component } from "effect/ui"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AppRoute, hrefOf } from "../../../../route"
import { editSloHref, SLO_NOT_FOUND_CODE, slosTabHref } from "../../../model/alerts/shared/slo-commands"
import {
	formatTarget,
	formatWindow,
	scopeLine,
	type Slo,
	sliDescription,
	sliLabel,
} from "../../../model/alerts/shared/slo-derive"
import { appRequestsLayer } from "../../../app-requests"
import { reportBreadcrumbs } from "../../../chrome"
import { AlertSeverityBadge } from "../../../kit/AlertMarks"
import { DashboardPage } from "../../../kit/DashboardPage"
import { DetailTitle, DetailTitleSkeleton } from "../../../kit/DetailHeader"
import { GatedControl } from "../../../kit/GatedControl"
import { ResourceNotFound } from "../../../kit/ResourceNotFound"
import { AlertDestinationRows, RetrieveSlo } from "../../../queries/alerts"
import {
	AlertDestinationsSnapshot,
	AlertIncidentsSnapshot,
	RefreshAlertsSnapshots,
} from "../../../queries/alerts-snapshot"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import { SyncDegradedBanner } from "../../../kit/SyncDegradedBanner"
import { AlertIncidentRows } from "../../../queries/overview"
import { ReadSessionGrants } from "../../../queries/session-grants"
import {
	RefreshSlo,
	RefreshSloHistory,
	RefreshSloStatus,
	RetrieveSloHistory,
	RetrieveSloStatus,
} from "../../../queries/slo"
import { Callouts, headerSeverity } from "./callouts"
import {
	DELETE_DIALOG_ID,
	destinationsOf,
	ENTRY_MODEL,
	grantsOf,
	incidentsOf,
	type Queries,
	SLO_BREADCRUMBS,
	SloDef,
	sloIdOf,
	valueOf,
} from "./def"
import { DeleteSlo, ReadSloClock, SloMessage as Msg, ToggleSloAlerting } from "./messages"
import { sloUpdate } from "./update"
import { BudgetPanel, Figures, type H, type Read, SliPanel, type SloView } from "./view-charts"
import { AlertingPanel, BurnPanel, IncidentsPanel } from "./view-panels"

const failureOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): LoadFailure | null =>
	AsyncResult.matchWithError(result, {
		onInitial: () => null,
		onError: (failure): LoadFailure | null => failure,
		onDefect: (defect): LoadFailure | null => toLoadFailure(defect),
		onSuccess: () => null,
	})

const readOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): Read<A> => {
	const failure = failureOf(result)
	if (failure !== null) return { _tag: "Failed", failure }
	return AsyncResult.isSuccess(result) ? { _tag: "Loaded", value: result.value } : { _tag: "Loading" }
}

const HeaderActions = (h: H, v: SloView) => {
	const grants = { grants: v.grants }
	return HStack(h, { gap: "2" }).children(
		GatedControl(h, grants, "slos:manage", (isDisabled) => {
			const children = [Icon(h, "PencilIcon"), "Edit"] as const
			return isDisabled
				? Button(h, { size: "sm", variant: "outline", isDisabled }, children)
				: LinkButton(h, { size: "sm", variant: "outline", href: editSloHref(v.slo.id) }, children)
		}),
		GatedControl(h, grants, "slos:manage", (isDisabled) =>
			Button(h, { size: "sm", variant: "destructive-outline", isDisabled }, [
				Icon(h, "TrashIcon"),
				"Delete",
			]).on("click", Msg.ClickedDelete()),
		),
	)
}

const serviceHref = (slo: Slo): string =>
	hrefOf(AppRoute.Service({ serviceName: slo.service_name, search: {} }))

const Body = (h: H, v: SloView) => {
	const { slo } = v
	return [
		v.isIncidentsDegraded && SyncDegradedBanner(h, "incidents", Msg.ClickedRetryIncidents()),
		// The description scrolls with the body: the pinned header stays short on phones.
		slo.description !== null &&
			slo.description !== "" &&
			Typography(h, { size: "sm", tone: "soft", as: "p" }).children(slo.description),
		...(v.status._tag === "Loaded" ? Callouts(h, v.incidents ?? [], slo, v.status.value) : []),
		Figures(h, v),
		h.div
			.class("grid gap-4 lg:grid-cols-[minmax(0,1fr)_340px]")
			.children(
				VStack(h, { gap: "4", shrink: true }).children(BudgetPanel(h, v), SliPanel(h, v)),
				VStack(h, { gap: "4", shrink: true }).children(
					BurnPanel(h, v),
					AlertingPanel(h, v),
					IncidentsPanel(h, v),
				),
			),
	]
}

const NotFound = (h: H, rawSloId: string) =>
	DashboardPage(h, {}, [
		ResourceNotFound(h, {
			title: "SLO not found",
			description: ["No SLO has the id ", h.code.class("font-mono").children(rawSloId), "."],
			back: { href: slosTabHref(), label: "Back to SLOs" },
		}),
	])

const DeleteDialog = (h: H, slo: Slo | null, isOpen: boolean, isDeleting: boolean) =>
	ConfirmDialog(h, {
		id: DELETE_DIALOG_ID,
		open: isOpen,
		onClose: Msg.RequestedCloseDeleteDialog(),
		title: `Delete ${slo?.name ?? "this SLO"}?`,
		description: "Its burn-rate alert rule goes with it and open incidents close. This cannot be undone.",
		confirmLabel: "Delete SLO",
		isPending: isDeleting,
		onConfirm: Msg.ClickedConfirmDelete(),
	})

const chartsOf = (queries: Queries, timeZone: string, nowMs: number | null) => {
	const theme = valueOf(queries.themeColors)
	return theme !== null && AsyncResult.isSuccess(queries.chartRuntime)
		? { theme, timeZone, nowMs: nowMs ?? 0 }
		: null
}

/** The page's init, update, subscriptions and view; tests make it again over a seeded Model. */
export const sloImpl: Parameters<typeof SloDef.make>[0] = {
	init: ($) => $.set(ENTRY_MODEL).run(ReadSloClock.make({})),
	update: sloUpdate,
	subscriptions: () => [reportBreadcrumbs(SLO_BREADCRUMBS)],
	view: (h, model) => {
		const props = h.props
		const slo = valueOf(h.queries.slo)
		const page = (() => {
			if (sloIdOf(props) === null) return NotFound(h, props.sloId)
			const failure = failureOf(h.queries.slo)
			if (failure !== null)
				return failure.code === SLO_NOT_FOUND_CODE
					? NotFound(h, props.sloId)
					: DashboardPage(h, {}, [
							ErrorState(h, {
								failure,
								title: "Couldn't load the SLO",
								onRetry: Msg.ClickedRetry(),
							}),
						])
			if (slo === null)
				return DashboardPage(h, { titleContent: DetailTitleSkeleton(h) }, [
					Skeleton(h, { className: "h-24 w-full" }),
					Skeleton(h, { className: "h-64 w-full" }),
				])
			const incidents = incidentsOf(model, h.queries)
			const v: SloView = {
				model,
				slo,
				status: readOf(h.queries.status),
				history: readOf(h.queries.history),
				destinations: destinationsOf(model, h.queries),
				incidents: incidents.rows,
				isIncidentsDegraded: incidents.isDegraded,
				isIncidentsUnavailable: incidents.isUnavailable,
				charts: chartsOf(h.queries, props.context.timeZone, model.nowMs),
				isChartRuntimeFailed: AsyncResult.isFailure(h.queries.chartRuntime),
				grants: grantsOf(props, h.queries.grants),
				timeZone: props.context.timeZone,
			}
			const severity = headerSeverity(slo, valueOf(h.queries.status), incidents.rows ?? [])
			return DashboardPage(
				h,
				{
					titleContent: DetailTitle(h, {
						kind: ["SLO", sliLabel(slo.sli)],
						title: [slo.name],
						meta: [
							Typography(h, { size: "xs", tone: "muted", mono: true }).children(
								TextLink(h, {
									href: serviceHref(slo),
									tone: "inherit",
									className: "inline",
								}).children(scopeLine(slo)),
								` · ${formatTarget(slo)} over ${formatWindow(slo.window_days)} · ${sliDescription(slo.sli)}`,
							),
						],
						adornment: Option.getOrUndefined(
							Option.map(severity, (level) => AlertSeverityBadge(h, level)),
						),
					}),
					actions: HeaderActions(h, v),
					gap: "md",
				},
				Body(h, v),
			)
		})()
		return h.div
			.class("contents")
			.children(page, DeleteDialog(h, slo, model.isDeleteOpen, model.isDeleting))
	},
}

export const SloPageNoDeps = SloDef.make(sloImpl)

export const SloPage = SloPageNoDeps.pipe(
	Component.provide([
		RetrieveSlo.layer,
		RetrieveSloStatus.layer,
		RetrieveSloHistory.layer,
		AlertDestinationRows.layer,
		AlertIncidentRows.layer,
		AlertIncidentsSnapshot.layer,
		AlertDestinationsSnapshot.layer,
		RefreshAlertsSnapshots.layer,
		ReadSessionGrants.layer,
		LoadChartRuntime.layer,
		ReadThemeColors.layer,
		RefreshSlo.layer,
		RefreshSloStatus.layer,
		RefreshSloHistory.layer,
		ToggleSloAlerting.layer,
		DeleteSlo.layer,
		...appRequestsLayer,
	]),
)
