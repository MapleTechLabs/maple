// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/dashboards/$id`: one board, its toolbar, its grid of tiles, groups, and the dialogs around it. */
import { containerKeyFor, type DashboardDocument, ROOT_CONTAINER_KEY } from "@maple/domain/http"
import { Component, Subscription, type View } from "@effect/ui"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Array as Arr, Duration, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { pollTicks } from "../../../../data/poll"
import { resolveRefreshIntervalSeconds } from "../../../../route/dashboard-controls"
import { appRequestsLayer } from "../../../app-requests"
import { reportBreadcrumbs } from "../../../chrome"
import { DashboardPage } from "../../../kit/DashboardPage"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	DashboardBoardSnapshot,
	LiveDashboardBoard,
	LiveOrgDashboardTags,
	ReadDashboardShares,
} from "../../../queries/dashboard-view"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { ReadTemplateTile } from "../../../queries/dashboard-templates"
import { ReadVariableOptions } from "../../../queries/dashboard-view"
import {
	boardOf,
	breadcrumbLabelOf,
	chartRuntimeOf,
	entryModel,
	type Queries,
	ViewDef,
	type ViewModel,
	type ViewProps,
	type WriteGate,
	writeGateOf,
} from "./def"
import { ReadViewClock, ReloadViewPage, ViewMessage } from "./messages"
import { ShareDialog } from "./view-share"
import { WidgetPicker } from "./view-picker"
import { ReadShareOrigin, WriteBoardShare } from "./share-writes"
import { viewerTimeRangeOf, gateOf, planContextOf, slotOf, sparkGateOf, timeRangeOf, windowOf } from "./plan"
import { VariableSelects } from "./view-variables"
import { optionsByNameOf } from "../../../../page/dashboards/kit/variables"
import { update } from "./update"
import {
	BlankDashboard,
	BoardTitle,
	ImportReportNotice,
	NotFound,
	PersistenceBanner,
	SnapshotBanner,
	ViewSkeleton,
} from "./view-body"
import { TagEditor, TagEditorEvents } from "../kit/TagEditor"
import { type CanvasContext, DashboardCanvas, DashboardGrid } from "./view-grid"
import type { CanvasGrid } from "./grid"
import { SectionDialogs, SectionView } from "./view-sections"
import { resolveSectionView } from "../../../../page/dashboards/kit/section-view-state"
import { Toolbar } from "./view-toolbar"
import { ViewTile, ViewTileEvents } from "./ViewTile"
import {
	AddBoardWidget,
	AutoLayoutBoard,
	CloneBoardWidget,
	DismissBoardImportReport,
	RemoveBoardWidget,
	RenameBoard,
	SaveBoardRefreshInterval,
	SaveBoardTags,
	SaveBoardTimeRange,
	SaveBoardVariables,
} from "./writes"
import { EditBoardSections, ExportBoard, UpdateBoardLayouts } from "./writes-more"

type Impl = Parameters<typeof ViewDef.make>[0]
type H = Parameters<Impl["view"]>[0]
type Widget = DashboardDocument["widgets"][number]

/** Everything the canvas reads besides the document. */
type Frame = Readonly<{ props: ViewProps; model: ViewModel; queries: Queries; gate: WriteGate }>

const variablesOf = (props: ViewProps, model: ViewModel, document: DashboardDocument, gate: WriteGate) =>
	planContextOf(props, model, document, timeRangeOf(props, document, gate.isEditing), model.variableOptions)
		.variables

const tileOf = (h: H, frame: Frame, document: DashboardDocument) => {
	const { props, model, queries, gate } = frame
	const ctx = planContextOf(
		props,
		model,
		document,
		timeRangeOf(props, document, gate.isEditing),
		model.variableOptions,
	)
	const themeColors = AsyncResult.isSuccess(queries.themeColors) ? queries.themeColors.value : null
	const chartRuntime = chartRuntimeOf(queries)
	return (widget: Widget) => {
		const slot = slotOf(model, widget.id)
		return ViewTile(h, {
			key: widget.id,
			props: {
				widget,
				gate: gateOf(ctx, slot, widget),
				sparkGate: sparkGateOf(ctx, slot, widget),
				isEdit: gate.isEditing,
				grants: gate.grants,
				sections: gate.isEditing ? (document.sections ?? []) : [],
				isSharesLoaded: AsyncResult.isSuccess(queries.shares),
				nowMs: model.nowMs,
				timeZone: props.context.timeZone,
				themeColors,
				chartRuntime,
				variables: ctx.variables.values,
				isMenuInitiallyOpen: model.initialWidgetMenu === widget.id,
			},
			onEmit: (event) =>
				ViewTileEvents.match(event, {
					PickedAction: ({ value }) => ViewMessage.PickedWidgetAction({ widgetId: widget.id, value }),
					NarrowedRange: () => ViewMessage.ClickedNarrowRange({ widgetId: widget.id }),
					RequestedReloadPage: () => ViewMessage.ClickedReloadPage(),
				}),
		})
	}
}

/** Each group in order; a collapsed one draws its header, an expanded one its active tab's grid. */
const Sections = <R>(
	h: H,
	frame: Frame,
	document: DashboardDocument,
	gridOf: (key: string) => CanvasGrid | null,
	tile: (widget: Widget) => View.Content<ViewMessage, R>,
) => {
	const { props, model, gate } = frame
	const sections = document.sections ?? []
	const sectionView = resolveSectionView(sections, document.widgets, props.search)
	const isEditable = gate.isEditing && gridOf(ROOT_CONTAINER_KEY)?.tier.canonical === true
	return Arr.map(sections, (section, index) => {
		const activeTabId = sectionView.activeTabs.get(section.id) ?? section.tabs[0]?.id ?? section.id
		const grid = gridOf(containerKeyFor({ sectionId: section.id, tabId: activeTabId }))
		return SectionView(h, {
			section,
			index,
			sectionCount: sections.length,
			activeTabId,
			isCollapsed: sectionView.collapsed.has(section.id),
			isEditable,
			rename: model.rename,
			grid:
				grid === null || grid.widgets.length === 0
					? null
					: DashboardGrid(h, canvasOf(frame, document, tile), grid),
		})
	})
}

const canvasOf = <R>(
	frame: Frame,
	document: DashboardDocument,
	tile: (widget: Widget) => View.Content<ViewMessage, R>,
): CanvasContext<R> => ({
	document,
	gridWidth: frame.model.gridWidth,
	isEditing: frame.gate.isEditing,
	tile,
	shownLayout: (grid) => grid.layout,
	gridAnnouncement: "",
	sections: () => [],
})

const Board = (h: H, frame: Frame, document: DashboardDocument) => {
	const isBlank = document.widgets.length === 0 && (document.sections?.length ?? 0) === 0
	const { model, gate } = frame
	const tile = tileOf(h, frame, document)
	return [
		ImportReportNotice(h, document, {
			isOpen: model.isImportReportOpen,
			canDismiss: !gate.isWriteBlocked,
			onToggle: ViewMessage.ToggledImportReport(),
			onDismiss: ViewMessage.ClickedDismissImportReport(),
		}),
		isBlank
			? BlankDashboard(h, {
					grants: gate.grants,
					canEdit: gate.canEdit,
					isReadOnly: gate.isWriteBlocked,
					onAddWidget: ViewMessage.ClickedAddWidget(),
				})
			: DashboardCanvas(h, {
					document,
					gridWidth: model.gridWidth,
					isEditing: gate.isEditing,
					tile,
					shownLayout: (grid) => grid.layout,
					gridAnnouncement: "",
					sections: (gridOf) => Sections(h, frame, document, gridOf, tile),
				}),
	]
}

const view: Impl["view"] = (h, model) => {
	const props = h.props
	const queries = h.queries
	const board = boardOf(model, queries)
	const gate = writeGateOf(props, model, queries)
	const frame: Frame = { props, model, queries, gate }
	const body =
		board._tag === "Loading"
			? [ViewSkeleton(h)]
			: board._tag === "Failed"
				? [
						ErrorState(h, {
							// Reading the board again is always worth offering: live sync may be back.
							failure: { ...board.failure, recovery: "retry" },
							title: "Couldn't load dashboard",
							onRetry: ViewMessage.ClickedRetrySync(),
							className: "min-h-64",
						}),
					]
				: board._tag === "Missing"
					? [NotFound(h, props.dashboardId)]
					: [
							model.persistenceError !== null &&
								PersistenceBanner(h, model.persistenceError, ViewMessage.ClickedRetryPersistence()),
							board.isSnapshot && SnapshotBanner(h, ViewMessage.ClickedRetrySync()),
							...Board(h, frame, board.document),
						]
	const document = board._tag === "Ready" ? board.document : null
	const isReadOnly = gate.isWriteBlocked
	return h.div.class("contents").children(
		DashboardPage(
			h,
			document === null
				? { width: "full" }
				: {
						width: "full",
						titleContent: BoardTitle(h, {
							name: document.name,
							draft: model.titleDraft,
							isReadOnly: !gate.canEdit || isReadOnly,
							messages: {
								onClick: ViewMessage.ClickedTitle(),
								onDraft: (value) => ViewMessage.ChangedTitleDraft({ value }),
								onSubmit: ViewMessage.SubmittedTitle(),
								onCancel: ViewMessage.CancelledTitle(),
							},
						}),
						actions: Toolbar(h, {
							gate,
							isReadOnly,
							timeRange: timeRangeOf(props, document, gate.isEditing),
							timeZone: props.context.timeZone,
							nowMs: model.nowMs,
							refresh: props.search.refresh,
							savedRefresh: document.refreshIntervalSeconds,
							isReloading: model.isReloading,
							isMoreMenuInitiallyOpen: model.isMoreMenuInitiallyOpen,
							variables: VariableSelects(h, {
								orgId: props.context.orgId,
								variables: document.variables ?? [],
								values: variablesOf(props, model, document, gate).values,
								optionsByName: optionsByNameOf(
									props.context.orgId,
									document.variables ?? [],
									model.variableOptions,
									windowOf(model, timeRangeOf(props, document, gate.isEditing), props.context.timeZone),
								),
								window: windowOf(model, timeRangeOf(props, document, gate.isEditing), props.context.timeZone),
								drafts: model.variableDrafts,
								canManage: gate.isEditing && !isReadOnly,
							}),
						}),
					},
			body,
		),
		document !== null &&
			WidgetPicker(h, {
				open: model.isPickerOpen,
				tab: model.pickerTab,
				charts: model.pickerCharts,
				themeColors: AsyncResult.isSuccess(queries.themeColors) ? queries.themeColors.value : null,
				chartRuntime: chartRuntimeOf(queries),
				nowMs: model.nowMs,
			}),
		document !== null &&
			TagEditor(h, {
				key: `dashboard-view-tag-editor-${model.tagEditorOpening}`,
				props: {
					id: "dashboard-view-tags-dialog",
					open: model.isTagEditorOpen,
					name: document.name,
					tags: document.tags ?? [],
					allTags: AsyncResult.isSuccess(queries.orgTags) ? queries.orgTags.value : [],
				},
				onEmit: (event) =>
					TagEditorEvents.match(event, {
						Saved: ({ tags }) => ViewMessage.SavedTags({ tags }),
						Closed: () => ViewMessage.ClosedTagEditor(),
					}),
			}),
		document !== null &&
			ShareDialog(h, {
				open: model.isShareOpen,
				isReplaceOpen: model.isReplaceOpen && !model.isEmbedOpen,
				document,
				shares: AsyncResult.isSuccess(queries.shares) ? queries.shares.value : [],
				origin: model.shareOrigin,
				pendingAccess: model.pendingAccess,
				isBusy: model.isShareBusy,
				error: model.shareError,
				link: { range: viewerTimeRangeOf(props, gate.isEditing), timeZone: props.context.timeZone },
				nowMs: model.nowMs,
			}),
		...(document === null
			? []
			: SectionDialogs(h, {
					document,
					pendingSectionDelete: model.pendingSectionDelete,
					isSectionDialogOpen: model.isSectionDialogOpen,
					pendingTabDelete: model.pendingTabDelete,
					isTabDialogOpen: model.isTabDialogOpen,
				})),
	)
}

/** Paused in edit mode and before the board is in; paused while hidden or offline. */
const autoRefreshSecondsOf = (props: ViewProps, model: ViewModel, queries: Queries): number => {
	const board = boardOf(model, queries)
	return board._tag !== "Ready" || writeGateOf(props, model, queries).isEditing
		? 0
		: resolveRefreshIntervalSeconds(props.search.refresh, board.document.refreshIntervalSeconds)
}

const subscriptions: Impl["subscriptions"] = ($) => [
	reportBreadcrumbs([
		{ label: "Dashboards", href: "/dashboards" },
		{ label: breadcrumbLabelOf(boardOf($.model, $.queries)) },
	]),
	Subscription.make("dashboard-auto-refresh", autoRefreshSecondsOf($.props, $.model, $.queries), (seconds) =>
		seconds <= 0
			? Stream.empty
			: pollTicks(Duration.seconds(seconds)).pipe(Stream.map(() => ViewMessage.TickedAutoRefresh())),
	),
	// While a write failure blocks editing: the browser's return online lifts it.
	Subscription.make("dashboard-online", $.model.persistenceError !== null, (isBlocked) =>
		!isBlocked || typeof window === "undefined"
			? Stream.empty
			: Stream.map(Stream.fromEventListener(window, "online"), () => ViewMessage.CameBackOnline()),
	),
]

const impl = { update, view, subscriptions } satisfies Omit<Impl, "init">

/** On entry: the clock; the board, grants and tiles are queries. */
export const ViewPageNoDeps = ViewDef.make({
	...impl,
	init: ($) => $.set(entryModel).run(ReadViewClock.make({})),
})

/** The page entered with its Model already moved (a menu open, a fixed clock), for parity tests and the lab. */
export const seededViewPage = (seed: Partial<ViewModel>) =>
	ViewDef.make({ ...impl, init: ($) => $.set({ ...entryModel, ...seed }) })

/** Every Command and query the page runs; fixtures replace the reads and writes. */
export const viewPageLayers = [
	LiveDashboardBoard.layer,
	DashboardBoardSnapshot.layer,
	ReadDashboardShares.layer,
	LiveOrgDashboardTags.layer,
	ReadSessionGrants.layer,
	ReadThemeColors.layer,
	LoadChartRuntime.layer,
	ReadTemplateTile.layer,
	ReadVariableOptions.layer,
	SaveBoardTimeRange.layer,
	SaveBoardRefreshInterval.layer,
	RenameBoard.layer,
	SaveBoardTags.layer,
	SaveBoardVariables.layer,
	RemoveBoardWidget.layer,
	AutoLayoutBoard.layer,
	DismissBoardImportReport.layer,
	CloneBoardWidget.layer,
	AddBoardWidget.layer,
	EditBoardSections.layer,
	UpdateBoardLayouts.layer,
	ExportBoard.layer,
	ReloadViewPage.layer,
	ReadShareOrigin.layer,
	WriteBoardShare.layer,
] as const

export const ViewPage = ViewPageNoDeps.pipe(Component.provide([...viewPageLayers, ...appRequestsLayer]))
