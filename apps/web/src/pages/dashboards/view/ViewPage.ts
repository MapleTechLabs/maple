/** `/dashboards/$id`: one board, its toolbar, its grid of tiles, groups, and the dialogs around it. */
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { SnapshotBanner } from "../kit/SnapshotBanner"
import { containerKeyFor, type DashboardDocument, ROOT_CONTAINER_KEY } from "@maple/domain/http"
import { Component, Subscription, type View } from "effect/ui"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Dialog } from "@maple/views/kit/Dialog"
import { DialogHeader, DialogPortal, DialogTitle } from "@maple/views/kit/DialogView"
import { Number as Num, Array as Arr, Duration, Option, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { pollTicks } from "../../../data/poll"
import { resolveRefreshIntervalSeconds, variableValuesFromSearch } from "../../../route/dashboard-controls"
import { appRequestsLayer } from "../../../app-requests"
import { reportBreadcrumbs } from "../../../chrome"
import { DashboardPage } from "../../../kit/DashboardPage"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	DashboardBoardSnapshot,
	LiveDashboardBoard,
	LiveOrgDashboardTags,
	ReadDashboardShares,
	ReadDashboardVersions,
	ReadDashboardVersionSnapshot,
	ReadVariableOptions,
	RefreshDashboardShares,
	RefreshDashboardVersions,
} from "../../../queries/dashboard-view"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { ReadTemplateTile } from "../../../queries/dashboard-templates"
import { ReadTileDeploys, ReadTileExemplars } from "../../../queries/dashboard-overlays"
import { GetCommitDetail } from "../../../kit/CommitCard"
import {
	boardOf,
	previewedOf,
	breadcrumbLabelOf,
	chartRuntimeOf,
	entryModel,
	type Queries,
	shownDocumentOf,
	ViewDef,
	type ViewModel,
	type ViewProps,
	type WriteGate,
	writeGateOf,
} from "./def"
import { ReadViewClock, ReloadViewPage, ViewMessage } from "./messages"
import { ShareDialog } from "./view-share"
import { EmbedDialog } from "./view-embed"
import { HistoryPanel, PreviewBanner, type VersionsState } from "./view-history"
import type { VersionRow } from "./lib/history"
import { WidgetPicker } from "./view-picker"
import { ReadShareOrigin, RestoreBoardVersion, WriteBoardShare } from "./share-writes"
import { viewerTimeRangeOf, planContextOf, slotOf, tilePlanOf, timeRangeOf, windowOf } from "./plan"
import { VariableSelects } from "./view-variables"
import { optionsByNameOf } from "../model/kit/variables"
import { update } from "./update"
import { shownLayoutOf } from "./gestures"
import { pointerEvents } from "./grid-dom"
import {
	BlankDashboard,
	BoardTitle,
	ImportReportNotice,
	NotFound,
	PersistenceBanner,
	ViewSkeleton,
} from "./view-body"
import { TagEditor, TagEditorEvents } from "../kit/TagEditor"
import { VariablesManagerEvents } from "../kit/variables-manager/def"
import { VariablesManager } from "../kit/variables-manager/VariablesManager"
import { type CanvasContext, DashboardCanvas, DashboardGrid } from "./view-grid"
import type { CanvasGrid } from "./grid"
import { SectionDialogs, SectionView } from "./view-sections"
import { resolveSectionView } from "../kit/section-view-state"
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

const tileOf = (h: H, frame: Frame, document: DashboardDocument, isExpanded = false) => {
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
		const baseSlot = slotOf(model, widget.id)
		const slot = isExpanded
			? {
					isRevealed: true,
					widthPx: Num.ReducerMax.combine(baseSlot.widthPx ?? 0, 800),
					...Option.match(Option.fromUndefinedOr(baseSlot.isNarrowed), {
						onNone: () => undefined,
						onSome: (isNarrowed) => ({ isNarrowed }),
					}),
				}
			: baseSlot
		const plan = tilePlanOf(ctx, model, slot, widget)
		return ViewTile(h, {
			key: isExpanded ? `expanded-${widget.id}` : widget.id,
			props: {
				orgId: props.context.orgId,
				widget,
				gate: plan.gate,
				sparkGate: plan.sparkGate,
				generation: plan.generation,
				isEdit: gate.isEditing,
				grants: gate.grants,
				sections: gate.isEditing ? (document.sections ?? []) : [],
				isSharesLoaded: AsyncResult.isSuccess(queries.shares) && model.previewedVersionId === null,
				nowMs: model.nowMs,
				timeZone: props.context.timeZone,
				themeColors,
				chartRuntime,
				variables: ctx.variables.values,
				isMenuInitiallyOpen: !isExpanded && model.initialWidgetMenu === widget.id,
				...(isExpanded ? { isExpanded: true } : undefined),
			},
			onEmit: (event) =>
				ViewTileEvents.match(event, {
					PickedAction: ({ value }) =>
						ViewMessage.PickedWidgetAction({ widgetId: widget.id, value }),
					NarrowedRange: () => ViewMessage.ClickedNarrowRange({ widgetId: widget.id }),
					RequestedReloadPage: () => ViewMessage.ClickedReloadPage(),
					RequestedReload: () => ViewMessage.ClickedReload(),
					OpenedTrace: (exemplar) => ViewMessage.ClickedExemplar(exemplar),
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
	// A preview browses its groups locally, from the URL's other controls.
	const { collapsed: _c, expanded: _e, tab: _t, widget: _w, ...controls } = props.search
	const sectionView = resolveSectionView(
		sections,
		document.widgets,
		model.previewedVersionId === null ? props.search : { ...controls, ...model.previewSectionView },
	)
	const isEditable = gate.isEditing && gridOf(ROOT_CONTAINER_KEY)?.tier.canonical === true
	return Arr.map(sections, (section, index) => {
		const activeTabId = sectionView.activeTabs.get(section.id) ?? section.tabs[0]?.id ?? section.id
		const grid = gridOf(containerKeyFor({ sectionId: section.id, tabId: activeTabId }))
		const widgetCount = Arr.filter(document.widgets, (w) => w.sectionId === section.id).length
		return SectionView(h, {
			section,
			index,
			sectionCount: sections.length,
			widgetCount,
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
	timeZone: frame.props.context.timeZone,
	isEditing: frame.gate.isEditing,
	tile,
	shownLayout: (grid) => shownLayoutOf(frame.model, grid),
	gridAnnouncement: frame.model.gridAnnouncement,
	gesture: frame.model.gesture,
	keyboardMove: frame.model.keyboardMove,
	sections: () => [],
})

const EXPAND_DIALOG_ID = "dashboard-expanded-widget"

const ExpandedWidgetDialog = (h: H, frame: Frame, document: DashboardDocument) => {
	const widget = Option.getOrUndefined(
		Arr.findFirst(document.widgets, (candidate) => candidate.id === frame.model.expandedWidgetId),
	)
	const tile = widget === undefined ? null : tileOf(h, frame, document, true)(widget)
	return Dialog(h, {
		key: EXPAND_DIALOG_ID,
		props: { id: EXPAND_DIALOG_ID, kind: "dialog", open: widget !== undefined, hasTrigger: false },
		onEmit: (event) => (event._tag === "RequestedClose" ? ViewMessage.ClosedExpandedWidget() : undefined),
		view: (dialog) =>
			DialogPortal(h, dialog, { className: "sm:max-w-5xl" })?.children(
				DialogHeader(h, "dialog", "sr-only").children(
					DialogTitle(h, "dialog", EXPAND_DIALOG_ID).children(
						widget?.display.title ?? "Expanded widget",
					),
				),
				h.div.class("h-[70dvh] min-h-80 p-4").children(tile),
			) ?? h.text(""),
	})
}

const versionsStateOf = (queries: Queries): VersionsState =>
	AsyncResult.matchWithError(queries.versions, {
		onInitial: (): VersionsState => ({ _tag: "Loading" }),
		onSuccess: ({ value }): VersionsState => ({
			_tag: "Ready",
			versions: value.rows,
			hasMore: value.hasMore,
		}),
		onError: (failure): VersionsState => ({ _tag: "Failed", failure }),
		onDefect: (defect): VersionsState => ({ _tag: "Failed", failure: toLoadFailure(defect) }),
	})

/** The history list's clock: never before the list was read, as the Foldkit view drew it. */
const listClockOf = (queries: Queries, clock: Readonly<{ nowMs: number; timeZone: string }>) =>
	AsyncResult.isSuccess(queries.versions)
		? { ...clock, nowMs: Num.ReducerMax.combine(clock.nowMs, queries.versions.value.listedAtMs) }
		: clock

/** A previewed version: its banner, then its snapshot through the sectioned canvas, read-only. */
const Preview = (h: H, frame: Frame, version: VersionRow) => {
	const { model, queries, gate } = frame
	const clock = { nowMs: model.nowMs ?? 0, timeZone: frame.props.context.timeZone }
	const canvas = (document: DashboardDocument) => {
		const tile = tileOf(h, frame, document)
		return DashboardCanvas(h, {
			...canvasOf(frame, document, tile),
			sections: (gridOf) => Sections(h, frame, document, gridOf, tile),
		})
	}
	const snapshotFailed = (failure: LoadFailure) =>
		ErrorState(h, { failure, title: "Couldn't load version snapshot" })
	return h.div.children(
		...PreviewBanner(h, {
			version,
			clock,
			grants: gate.grants,
			isRestoreBlocked: gate.isWriteBlocked,
			isRestoreOpen: model.isRestoreOpen,
			isRestoring: model.isRestoring,
		}),
		AsyncResult.matchWithError(queries.versionSnapshot, {
			onInitial: () => ViewSkeleton(h),
			onSuccess: ({ value }) => canvas(value),
			onError: snapshotFailed,
			onDefect: (defect) => snapshotFailed(toLoadFailure(defect)),
		}),
	)
}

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
					...canvasOf(frame, document, tile),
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
	const previewed = previewedOf(model, queries)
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
								PersistenceBanner(
									h,
									model.persistenceError,
									Arr.some(model.unsavedEdits, (held) => held.isFailed) ||
										model.layoutWrite?._tag === "Failed",
									ViewMessage.ClickedRetryPersistence(),
								),
							// Only once live sync is late: on entry the snapshot is just the first answer.
							board.isSnapshot &&
								model.isSnapshotRequested &&
								SnapshotBanner(h, "this dashboard", ViewMessage.ClickedRetrySync()),
							...(previewed === null
								? Board(h, frame, board.document)
								: [Preview(h, frame, previewed)]),
						]
	const document = board._tag === "Ready" ? board.document : null
	const displayedDocument = shownDocumentOf(model, queries)
	// The controls follow what the canvas draws: a previewed version has its own variables and range.
	const controlled = displayedDocument ?? document
	const isReadOnly = gate.isWriteBlocked || model.previewedVersionId !== null
	const clock = { nowMs: model.nowMs ?? 0, timeZone: props.context.timeZone }
	return h.div.class("contents").children(
		DashboardPage(
			h,
			document === null || controlled === null
				? { width: "full" }
				: {
						width: "full",
						unpinHeaderOnMobile: true,
						...(model.isHistoryOpen
							? {
									rightPanel: HistoryPanel(
										h,
										versionsStateOf(queries),
										model.previewedVersionId,
										listClockOf(queries, clock),
										props.media.isBelowLg,
									),
									rightPanelWidth: "w-80",
									rails: {
										isSheet: props.media.isBelowLg,
										open: "right" as const,
										onClose: ViewMessage.ClosedHistorySheet(),
									},
								}
							: undefined),
						titleContent: BoardTitle(h, {
							name: document.name,
							description: document.description,
							tags: document.tags,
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
							timeRange: timeRangeOf(props, controlled, gate.isEditing),
							timeZone: props.context.timeZone,
							nowMs: model.nowMs,
							refresh: props.search.refresh,
							savedRefresh: controlled.refreshIntervalSeconds,
							isReloading: model.isReloading,
							isMoreMenuInitiallyOpen: model.isMoreMenuInitiallyOpen,
						}),
						sticky: VariableSelects(h, {
							orgId: props.context.orgId,
							variables: controlled.variables ?? [],
							values: variablesOf(props, model, controlled, gate).values,
							optionsByName: optionsByNameOf(
								props.context.orgId,
								controlled.variables ?? [],
								model.variableOptions,
								windowOf(
									model,
									timeRangeOf(props, controlled, gate.isEditing),
									props.context.timeZone,
								),
							),
							window: windowOf(
								model,
								timeRangeOf(props, controlled, gate.isEditing),
								props.context.timeZone,
							),
							drafts: model.variableDrafts,
							canManage: gate.isEditing && !isReadOnly,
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
			VariablesManager(h, {
				key: `dashboard-variables-manager-${model.variablesOpening}`,
				props: {
					id: "dashboard-variables-dialog",
					open: model.isVariablesOpen,
					variables: document.variables ?? [],
				},
				onEmit: (event) =>
					VariablesManagerEvents.match(event, {
						SavedVariables: ({ variables }) => ViewMessage.SavedVariables({ variables }),
						RequestedClose: () => ViewMessage.ClosedVariablesManager(),
					}),
			}),
		document !== null &&
			ShareDialog(h, {
				open: model.isShareOpen,
				isReplaceOpen: model.isReplaceOpen && !model.isEmbedOpen,
				document,
				shares: queries.shares,
				origin: model.shareOrigin,
				pendingAccess: model.pendingAccess,
				isBusy: model.isShareBusy,
				error: model.shareError,
				link: {
					range: viewerTimeRangeOf(props, gate.isEditing),
					timeZone: props.context.timeZone,
					variables: variableValuesFromSearch(props.search),
				},
				nowMs: model.nowMs,
			}),
		document !== null &&
			EmbedDialog(h, {
				open: model.isEmbedOpen,
				isReplaceOpen: model.isReplaceOpen && model.isEmbedOpen,
				widgetId: model.embedWidgetId ?? "",
				shares: AsyncResult.isSuccess(queries.shares) ? queries.shares.value : [],
				listError: AsyncResult.matchWithError(queries.shares, {
					onInitial: () => null,
					onSuccess: () => null,
					onError: (failure) => failure.message,
					onDefect: () => null,
				}),
				error: model.shareError,
				isBusy: model.isShareBusy,
				origin: model.shareOrigin,
				link: { range: viewerTimeRangeOf(props, gate.isEditing), timeZone: props.context.timeZone },
				tab: model.embedTab,
				nowMs: model.embedNowMs,
				variables: document.variables ?? [],
				values: variablesOf(props, model, document, gate).values,
				optionsByName: optionsByNameOf(
					props.context.orgId,
					document.variables ?? [],
					model.variableOptions,
					windowOf(model, timeRangeOf(props, document, gate.isEditing), props.context.timeZone),
				),
			}),
		displayedDocument !== null && ExpandedWidgetDialog(h, frame, displayedDocument),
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
	// Paused in edit mode and while a version is previewed, as the Foldkit view did.
	return board._tag !== "Ready" ||
		writeGateOf(props, model, queries).isEditing ||
		model.previewedVersionId !== null
		? 0
		: resolveRefreshIntervalSeconds(props.search.refresh, board.document.refreshIntervalSeconds)
}

const subscriptions: Impl["subscriptions"] = ($) => [
	reportBreadcrumbs([
		{ label: "Dashboards", href: "/dashboards" },
		{ label: breadcrumbLabelOf(boardOf($.model, $.queries)) },
	]),
	Subscription.make(
		"dashboard-auto-refresh",
		autoRefreshSecondsOf($.props, $.model, $.queries),
		(seconds) =>
			seconds <= 0
				? Stream.empty
				: pollTicks(Duration.seconds(seconds)).pipe(
						Stream.map(() => ViewMessage.TickedAutoRefresh()),
					),
	),
	// Leaving edit mode is a props change, which never reaches `update`: this hears it.
	Subscription.make(
		"dashboard-edit-mode",
		writeGateOf($.props, $.model, $.queries).isEditing,
		(isEditing) => (isEditing ? Stream.empty : Stream.make(ViewMessage.LeftEditMode())),
	),
	// A gesture's window listeners and per-frame pointer step, while it lasts.
	Subscription.make("dashboard-gesture", $.model.gesture?.widgetId ?? null, (widgetId) =>
		widgetId === null || typeof window === "undefined"
			? Stream.empty
			: Stream.map(pointerEvents(widgetId), (event) =>
					event._tag === "MovedPointer"
						? ViewMessage.MovedPointer(event)
						: event._tag === "ReleasedPointer"
							? ViewMessage.ReleasedPointer()
							: ViewMessage.CancelledPointer(),
				),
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
	ReadTileDeploys.layer,
	ReadTileExemplars.layer,
	GetCommitDetail.layer,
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
	RestoreBoardVersion.layer,
	ReadDashboardVersions.layer,
	ReadDashboardVersionSnapshot.layer,
	RefreshDashboardShares.layer,
	RefreshDashboardVersions.layer,
] as const

export const ViewPage = ViewPageNoDeps.pipe(Component.provide([...viewPageLayers, ...appRequestsLayer]))
