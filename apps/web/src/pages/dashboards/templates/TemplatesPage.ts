// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/dashboards/templates`: the catalogue, and the selection's live preview. Below `lg` the panel is a right sheet. */
import type { DashboardDocument } from "@maple/domain/http"
import type { V2DashboardTemplatePreview } from "@maple/domain/http/v2"
import { resolveTimeRangeWindow } from "@maple/query-client"
import { Component, Subscription, type View } from "effect/ui"
import type { ChartRuntime } from "@maple/views/charts/chart-runtime"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Dialog } from "@maple/views/kit/Dialog"
import { DialogDescription, DialogHeader, DialogPortal, DialogTitle } from "@maple/views/kit/DialogView"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { PageTitle } from "@maple/views/kit/PageLayout"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Record as Rec, Stream, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { planWidget } from "../model/kit/widget-data"
import { appRequestsLayer } from "../../../app-requests"
import { reportBreadcrumbs } from "../../../chrome"
import { DashboardPage } from "../../../kit/DashboardPage"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	ListDashboardTemplates,
	PreviewDashboardTemplate,
	ReadTemplateReadiness,
	ReadTemplateTile,
} from "../../../queries/dashboard-templates"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { BLANK_TEMPLATE_ID, computeReadiness, previewVariableValues } from "./data"
import {
	entryModel,
	grantsOf,
	MAX_PREVIEW_WIDGETS,
	previewWidgetsOf,
	type Queries,
	selectedOf,
	TemplatesDef,
	type TemplatesModel,
	type TemplatesProps,
} from "./def"
import {
	AwaitCreatedDashboard,
	CreateFromTemplate,
	ReadTemplatesClock,
	RetryTemplates,
	TemplatesMessage,
} from "./messages"
import { update } from "./update"
import { templateList } from "./view-list"
import { detailPanel, type PanelInputs, panelRestState } from "./view-panel"

type Impl = Parameters<typeof TemplatesDef.make>[0]
type H = Parameters<Impl["view"]>[0]
const Msg = TemplatesMessage

export const PANEL_SHEET_ID = "dashboard-template-panel"

const summary = (h: H, readyCount: number, catalogueCount: number) =>
	HStack(h, { gap: "2", align: "center", className: "text-xs" }).children(
		Typography(h, { tone: "primary", mono: true }).children(String(readyCount), " ready for your data"),
		Typography(h, { tone: "muted" }).children("·"),
		Typography(h, { tone: "muted", mono: true }).children(String(catalogueCount), " templates"),
	)

const failed = (h: H, failure: LoadFailure) =>
	h.div.class("p-4").children(
		ErrorState(h, {
			failure,
			title: "Couldn't load the templates",
			note: "Nothing you've built is affected.",
			onRetry: Msg.ClickedRetry(),
			secondaryAction: {
				label: "Start blank instead",
				onClick: Msg.ClickedCreate({ templateId: BLANK_TEMPLATE_ID }),
			},
		}),
	)

const chartRuntimeOf = (queries: Queries): ChartRuntime =>
	AsyncResult.isSuccess(queries.chartRuntime)
		? { _tag: "Ready" }
		: AsyncResult.isFailure(queries.chartRuntime)
			? { _tag: "Failed", reason: "The chart library could not load" }
			: { _tag: "Loading" }

/** What each shown preview widget asks for over the preview's own range, its variables at their defaults. */
export const planPreviewGates = (
	options: Readonly<{ orgId: string; timeZone: string; nowMs: number }>,
	preview: V2DashboardTemplatePreview,
	widgets: ReadonlyArray<DashboardDocument["widgets"][number]>,
): PanelInputs["gates"] => {
	const window = resolveTimeRangeWindow(preview.timeRange, {
		timeZone: options.timeZone,
		nowMs: options.nowMs,
	})
	// The preview declares no variables, so nothing waits on one.
	const variables = { names: [], values: previewVariableValues(preview.variables) }
	return Rec.fromEntries(
		Arr.map(widgets.slice(0, MAX_PREVIEW_WIDGETS), (widget) => [
			widget.id,
			planWidget({
				orgId: options.orgId,
				dataSource: widget.dataSource,
				window,
				...Option.match(Option.fromUndefinedOr(widget.timeRange), {
					onNone: () => undefined,
					onSome: (timeRange) => ({ widgetTimeRange: timeRange }),
				}),
				variables,
			}),
		]),
	)
}

/** The gates once the preview answered and the clock was read. */
const gatesOf = (props: TemplatesProps, model: TemplatesModel, queries: Queries): PanelInputs["gates"] =>
	!AsyncResult.isSuccess(queries.preview) || model.nowMs === null
		? {}
		: planPreviewGates(
				{ orgId: props.context.orgId, timeZone: props.context.timeZone, nowMs: model.nowMs },
				queries.preview.value,
				previewWidgetsOf(queries),
			)

const panelInputsOf = (props: TemplatesProps, model: TemplatesModel, queries: Queries): PanelInputs => ({
	parameters: model.parameters,
	isCreating: model.isCreating,
	grants: grantsOf(props, queries),
	nowMs: model.nowMs,
	previewWidth: model.previewWidth,
	isPreviewRequested: model.previewArgs !== null,
	preview: queries.preview,
	previewWidgets: previewWidgetsOf(queries),
	gates: gatesOf(props, model, queries),
	themeColors: AsyncResult.isSuccess(queries.themeColors) ? queries.themeColors.value : null,
	chartRuntime: chartRuntimeOf(queries),
})

/** The right sheet with the sr-only header, around the detail panel. */
const PanelSheet = <R>(h: H, title: string, isOpen: boolean, content: View.Content<TemplatesMessage, R>) =>
	Dialog(h, {
		key: PANEL_SHEET_ID,
		props: { id: PANEL_SHEET_ID, kind: "sheet", open: isOpen, hasTrigger: false },
		onEmit: (event) => (event._tag === "RequestedClose" ? Msg.ClosedPanelSheet() : undefined),
		view: (dialog) =>
			DialogPortal(h, dialog, {
				className: "overflow-y-auto p-0 [--panel-surface:var(--popover)]",
				size: "detail",
				side: "right",
			})?.children(
				DialogHeader(h, "sheet", "sr-only").children(
					DialogTitle(h, "sheet", PANEL_SHEET_ID).children(title),
					DialogDescription(h, "sheet", PANEL_SHEET_ID).children(
						"What this template builds and what it needs.",
					),
				),
				content,
			) ?? h.text(""),
	})

const view: Impl["view"] = (h, model) => {
	const props = h.props
	const queries = h.queries
	const templates = AsyncResult.isSuccess(queries.templates) ? queries.templates.value : null
	const metrics = AsyncResult.isSuccess(queries.metrics) ? queries.metrics.value : null
	const readiness = computeReadiness(templates ?? [], metrics)
	const listed = Arr.filter(templates ?? [], (template) => template.id !== BLANK_TEMPLATE_ID)
	const readyCount = Arr.filter(listed, (template) => readiness.get(template.id)?.ready !== false).length
	const failure = AsyncResult.matchWithError(queries.templates, {
		onInitial: () => null,
		onError: (error): LoadFailure | null => error,
		onDefect: (defect): LoadFailure | null => toLoadFailure(defect),
		onSuccess: () => null,
	})
	const selected = selectedOf(props, queries)
	const isSheet = props.media.isBelowLg
	const panel = (template: NonNullable<typeof selected>) =>
		detailPanel(
			h,
			panelInputsOf(props, model, queries),
			template,
			metrics === null ? undefined : readiness.get(template.id),
			props.context.timeZone,
		)
	const list = templateList(
		h,
		{
			templates,
			query: model.query,
			searchDraft: model.searchDraft,
			filter: model.filter,
			selectedId: props.search.template,
		},
		readiness,
		metrics !== null,
	)
	return h.div.class("contents").children(
		DashboardPage(
			h,
			{
				titleContent: VStack(h, { gap: "1" }).children(
					PageTitle(h, { leading: "row" }).children("Templates"),
					templates !== null && metrics !== null && summary(h, readyCount, listed.length),
				),
				fill: true,
			},
			[
				failure !== null
					? failed(h, failure)
					: HStack(h, { align: "stretch", className: "h-full min-h-0" }).children(
							VStack(h, {
								className:
									"min-h-0 w-full border-border lg:w-[500px] lg:shrink-0 lg:border-r",
							}).children(list),
							!isSheet &&
								h.div
									.class(
										"bg-background min-w-0 grow overflow-y-auto [--panel-surface:var(--background)]",
									)
									.children(selected === null ? panelRestState(h) : panel(selected)),
						),
			],
		),
		isSheet && selected !== null && PanelSheet(h, selected.name, model.isSheetOpen, panel(selected)),
	)
}

const subscriptions: Impl["subscriptions"] = ($) => [
	reportBreadcrumbs([{ label: "Dashboards", href: "/dashboards" }, { label: "Templates" }]),
	Subscription.make("templates-selection", $.props.search.template ?? null, (templateId) =>
		Stream.make(Msg.ReadSelection({ templateId })),
	),
]

const impl = { update, view, subscriptions } satisfies Omit<Impl, "init">

export const TemplatesPageNoDeps = TemplatesDef.make({
	...impl,
	init: ($) => $.set(entryModel($.props.search)).run(ReadTemplatesClock.make({})),
})

/** The page entered with its Model already moved, for parity tests and the lab. */
export const seededTemplatesPage = (seed: Partial<TemplatesModel>) =>
	TemplatesDef.make({ ...impl, init: ($) => $.set({ ...entryModel($.props.search), ...seed }) })

export const templatesPageLayers = [
	ListDashboardTemplates.layer,
	ReadTemplateReadiness.layer,
	PreviewDashboardTemplate.layer,
	ReadTemplateTile.layer,
	ReadThemeColors.layer,
	LoadChartRuntime.layer,
	ReadSessionGrants.layer,
	RetryTemplates.layer,
	CreateFromTemplate.layer,
	AwaitCreatedDashboard.layer,
] as const

export const TemplatesPage = TemplatesPageNoDeps.pipe(
	Component.provide([...templatesPageLayers, ...appRequestsLayer]),
)
