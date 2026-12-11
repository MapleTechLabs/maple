// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/dashboards/$id/widgets/$widgetId`: one widget's editor, its preview beside the settings rail. */
import { Component } from "effect/ui"
import { appRequestsLayer } from "../../../app-requests"
import { onIslandEvents, reportBlocking, reportBreadcrumbs, reportTopbar } from "../../../chrome"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	LiveWidgetBoard,
	ReadWidgetMetricKeys,
	ReadWidgetMetricUnits,
	ReadWidgetPreview,
	ReadWidgetSuggestions,
	ReadWidgetVariableOptions,
} from "../../../queries/dashboard-widget"
import { ListMetricOptions, ReadAutocompleteLookups } from "../../../queries/rule-editor"
import { ReadWhereKeyValues } from "../../../queries/where-values"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { applyPermission, canApply, isBlockingNavigation } from "./data"
import {
	boardOf,
	ENTRY_MODEL,
	grantsOf,
	statusOf,
	WidgetEditorDef,
	type WidgetEditorModel,
	type WidgetEditorProps,
} from "./def"
import { editorView, viewOf } from "./editor"
import {
	FetchPromqlDiscovery,
	GenerateEditorId,
	GenerateListQueryId,
	ReadWidgetEditorClock,
	SaveDashboardWidget,
	WidgetEditorMessage,
} from "./messages"
import { WidgetTopbarEvents, WidgetTopbarProps } from "./Topbar"
import { update } from "./update"
import { pageView } from "./view"

type Impl = Parameters<typeof WidgetEditorDef.make>[0]
const Msg = WidgetEditorMessage

const breadcrumbsOf = (props: WidgetEditorProps, status: string, boardName: string | null) =>
	boardName !== null && status === "Ready"
		? [
				{ label: "Dashboards", href: "/dashboards" },
				{ label: boardName, href: `/dashboards/${props.dashboardId}` },
				{ label: "Configure widget" },
			]
		: [
				{ label: "Dashboards", href: "/dashboards" },
				{ label: status === "Missing" ? "Not found" : "Loading…" },
			]

const subscriptions: Impl["subscriptions"] = ($) => {
	const status = statusOf($.props, $.model, $.queries)
	const boardName = boardOf($.queries)?.name ?? null
	const grants = grantsOf($.props, $.queries)
	return [
		reportBreadcrumbs(breadcrumbsOf($.props, status, boardName)),
		reportBlocking(isBlockingNavigation($.model)),
		// Cancel and Apply once the widget is open.
		...(status === "Ready"
			? [
					reportTopbar(WidgetTopbarProps, {
						grants,
						permission: applyPermission($.model, grants),
						isSaving: $.model.isSaving,
						canApply: canApply($.model),
					}),
				]
			: []),
		onIslandEvents<WidgetEditorMessage, WidgetTopbarEvents>({
			blockedNavigation: (url) => Msg.BlockedNavigation({ url }),
			topbar: {
				events: WidgetTopbarEvents,
				handle: (event) => (event._tag === "ClickedApply" ? Msg.ClickedApply() : Msg.ClickedCancel()),
			},
		}),
	]
}

const view: Impl["view"] = (h, model) => {
	const props = h.props
	const queries = h.queries
	return pageView(h, {
		status: statusOf(props, model, queries),
		model,
		boardName: boardOf(queries)?.name ?? null,
		widgetId: props.widgetId,
		dashboardHref: `/dashboards/${props.dashboardId}`,
		editor: () => {
			const v = viewOf(props, model, queries)
			return v === null ? null : editorView(h, v)
		},
	})
}

const impl = { update, view, subscriptions } satisfies Omit<Impl, "init">

export const WidgetEditorPageNoDeps = WidgetEditorDef.make({
	...impl,
	init: ($) => $.set(ENTRY_MODEL).run(ReadWidgetEditorClock.make({})),
})

/** The page entered with its Model already moved, for parity tests and the lab. */
export const seededWidgetEditorPage = (seed: Partial<WidgetEditorModel>) =>
	WidgetEditorDef.make({ ...impl, init: ($) => $.set({ ...ENTRY_MODEL, ...seed }) })

export const widgetEditorPageLayers = [
	LiveWidgetBoard.layer,
	ReadWidgetPreview.layer,
	ReadWidgetMetricKeys.layer,
	ReadWidgetMetricUnits.layer,
	ReadWidgetSuggestions.layer,
	ReadWidgetVariableOptions.layer,
	ListMetricOptions.layer,
	ReadAutocompleteLookups.layer,
	ReadWhereKeyValues.layer,
	ReadThemeColors.layer,
	LoadChartRuntime.layer,
	ReadSessionGrants.layer,
	SaveDashboardWidget.layer,
	GenerateListQueryId.layer,
	GenerateEditorId.layer,
	FetchPromqlDiscovery.layer,
] as const

export const WidgetEditorPage = WidgetEditorPageNoDeps.pipe(
	Component.provide([...widgetEditorPageLayers, ...appRequestsLayer]),
)
