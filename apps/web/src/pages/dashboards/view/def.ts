/** The dashboard view's props, Model, queries and what the view and update read from them. */
import type { DashboardDocument } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Html } from "effect/ui/html"
import * as Chart from "@maple/views/charts/chart"
import type { ChartRuntime } from "@maple/views/charts/chart-runtime"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { KeyedSchema } from "@maple/views/data/keyed"
import { Array as Arr, Option, Schema } from "effect"
import { WidgetFailure, WidgetGate } from "../model/kit/widget-data"
import { Access } from "./lib/share"
import type { VersionRow } from "./lib/history"
import { AsyncResult } from "effect/reactivity"
import { WIDGET_CHART_TOKENS } from "../kit/chart-tokens"
import { DashboardSearch } from "../../../route/search"
import { nativePageProps } from "../../../context"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	DashboardBoardSnapshot,
	type LiveBoard,
	LiveDashboardBoard,
	LiveOrgDashboardTags,
	ReadDashboardShares,
	ReadDashboardVersions,
	ReadDashboardVersionSnapshot,
} from "../../../queries/dashboard-view"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { GridGesture, KeyboardMove, LayoutWrite } from "./layout"
import { ViewMessage } from "./messages"
import { UnsavedEdit } from "./unsaved-edit"

const SectionTarget = Schema.Struct({ sectionId: Schema.String, tabId: Schema.String })

export const ViewProps = nativePageProps({ dashboardId: Schema.String, search: DashboardSearch })
export type ViewProps = typeof ViewProps.Type

/** What a tile reads: its gates and the refresh generation they were planned on. */
export const TilePlan = Schema.Struct({
	gate: Schema.NullOr(WidgetGate),
	sparkGate: Schema.NullOr(WidgetGate),
	generation: Schema.Number,
})
export type TilePlan = typeof TilePlan.Type

/** One tile: revealed once in view, its quantized width, and the viewer's narrowing. */
export const TileSlot = Schema.Struct({
	isRevealed: Schema.Boolean,
	widthPx: Schema.NullOr(Schema.Number),
	isNarrowed: Schema.optionalKey(Schema.Boolean),
	/** Scrolled out of view: the plan it last read, kept until it is back, so refreshes skip it. */
	held: Schema.optionalKey(TilePlan),
})
export type TileSlot = typeof TileSlot.Type

export const ViewModel = Schema.Struct({
	/** The clock the window resolves against: read on entry, a range change, Reload and each tick. */
	nowMs: Schema.NullOr(Schema.Number),
	/** Only an explicit Reload leaves the window unsnapped, so every tile reads "now". */
	clockRead: Schema.Literals(["Navigation", "AutoRefresh", "Reload"]),
	/** Bumped by every Reload and tick; the spinner ends on its own version. */
	refreshVersion: Schema.Number,
	/** Bumped by every explicit Reload: tiles read their window again even when its key holds. */
	reloadGeneration: Schema.Number,
	isReloading: Schema.Boolean,
	/** Keys the live read: Sync again starts a fresh bounded wait. */
	syncAttempt: Schema.Number,
	/** Keys the snapshot read: Sync again reads it afresh, as does a wait that ends without one. */
	snapshotAttempt: Schema.Number,
	/** The live board never answered in time: the HTTP snapshot is read. */
	isSnapshotRequested: Schema.Boolean,
	/** The canvas width; 0 until measured, and nothing draws on the wrong tier before. */
	gridWidth: Schema.Number,
	tiles: Schema.Record(Schema.String, TileSlot),
	/** A failed write turns the board read-only with this reason. */
	persistenceError: Schema.NullOr(Schema.String),
	/** The last saved name, tags or variables until the write lands; Try again sends it again. */
	unsavedEdit: Schema.NullOr(UnsavedEdit),
	titleDraft: Schema.NullOr(Schema.String),
	isImportReportOpen: Schema.Boolean,
	/** Menus a state starts open (the lab and parity); a menu keeps its own open state after. */
	initialWidgetMenu: Schema.NullOr(Schema.String),
	isMoreMenuInitiallyOpen: Schema.Boolean,
	/** Keys the share links read: a share write reads them again. */
	sharesGeneration: Schema.Number,
	/** Each query variable's options, by name, as its chip read them (inline lists need none). */
	variableOptions: Schema.Record(Schema.String, KeyedSchema(Schema.Array(Schema.String), WidgetFailure)),
	/** A textbox variable's text while typed, committed on blur or Enter. */
	variableDrafts: Schema.Record(Schema.String, Schema.String),
	/** The widget picker, and which grid its next widget lands in (a group's own "+"). */
	isPickerOpen: Schema.Boolean,
	/** The picker's section tab; the choice outlives a close. */
	pickerTab: Schema.String,
	/** The picker's chart thumbnails' interaction state, by slot. */
	pickerCharts: Schema.Record(Schema.String, Chart.Model),
	pickerTarget: Schema.NullOr(SectionTarget),
	/** The group (or tab) title being renamed, and its draft. */
	rename: Schema.NullOr(
		Schema.Struct({
			sectionId: Schema.String,
			tabId: Schema.NullOr(Schema.String),
			draft: Schema.String,
		}),
	),
	/** What the delete group and delete tab dialogs would delete; each stays while its dialog closes. */
	pendingSectionDelete: Schema.NullOr(Schema.String),
	isSectionDialogOpen: Schema.Boolean,
	pendingTabDelete: Schema.NullOr(SectionTarget),
	isTabDialogOpen: Schema.Boolean,
	/** The tag editor; each opening keys a fresh editor. */
	isTagEditorOpen: Schema.Boolean,
	tagEditorOpening: Schema.Number,
	/** The variables manager; each opening keys a fresh session of drafts. */
	isVariablesOpen: Schema.Boolean,
	variablesOpening: Schema.Number,
	/** The share dialog: links are built on the page origin, read when it opens. */
	isShareOpen: Schema.Boolean,
	shareOrigin: Schema.String,
	/** The access picked while its write runs; cleared once the list agrees. */
	pendingAccess: Schema.NullOr(Access),
	isShareBusy: Schema.Boolean,
	shareError: Schema.NullOr(Schema.String),
	isReplaceOpen: Schema.Boolean,
	/** "Make dashboard public" runs two writes; the chart link is minted after the board's. */
	queuedChart: Schema.NullOr(Schema.String),
	/** The embed dialog: its chart, snippet tab, and the clock its from/to example reads. */
	isEmbedOpen: Schema.Boolean,
	embedWidgetId: Schema.NullOr(Schema.String),
	embedTab: Schema.Literals(["html", "react"]),
	embedNowMs: Schema.Number,
	/** A single tile opened full-width for closer inspection. */
	expandedWidgetId: Schema.NullOr(Schema.String),
	/** The history panel; each opening reads the version list again. */
	isHistoryOpen: Schema.Boolean,
	versionsGeneration: Schema.Number,
	/** The version the canvas previews, read-only, with its own local group state. */
	previewedVersionId: Schema.NullOr(Schema.String),
	previewSectionView: Schema.Struct({
		collapsed: Schema.optionalKey(Schema.String),
		expanded: Schema.optionalKey(Schema.String),
		tab: Schema.optionalKey(Schema.String),
	}),
	isRestoreOpen: Schema.Boolean,
	isRestoring: Schema.Boolean,
	gesture: Schema.NullOr(GridGesture),
	keyboardMove: Schema.NullOr(KeyboardMove),
	/** The grid's polite live region: what the keyboard session just did. */
	gridAnnouncement: Schema.String,
	layoutWrite: Schema.NullOr(LayoutWrite),
	/** The generation the next layout write takes. */
	nextLayoutGeneration: Schema.Number,
})
export type ViewModel = typeof ViewModel.Type

export const entryModel: ViewModel = {
	nowMs: null,
	clockRead: "Navigation",
	refreshVersion: 0,
	reloadGeneration: 0,
	isReloading: false,
	syncAttempt: 0,
	snapshotAttempt: 0,
	isSnapshotRequested: false,
	gridWidth: 0,
	tiles: {},
	persistenceError: null,
	unsavedEdit: null,
	titleDraft: null,
	isImportReportOpen: false,
	initialWidgetMenu: null,
	isMoreMenuInitiallyOpen: false,
	sharesGeneration: 0,
	variableOptions: {},
	variableDrafts: {},
	isPickerOpen: false,
	pickerTab: "all",
	pickerCharts: {},
	pickerTarget: null,
	rename: null,
	pendingSectionDelete: null,
	isSectionDialogOpen: false,
	pendingTabDelete: null,
	isTabDialogOpen: false,
	isTagEditorOpen: false,
	tagEditorOpening: 0,
	isVariablesOpen: false,
	variablesOpening: 0,
	isShareOpen: false,
	shareOrigin: "",
	pendingAccess: null,
	isShareBusy: false,
	shareError: null,
	isReplaceOpen: false,
	queuedChart: null,
	isEmbedOpen: false,
	embedWidgetId: null,
	embedTab: "html",
	embedNowMs: 0,
	expandedWidgetId: null,
	isHistoryOpen: false,
	versionsGeneration: 0,
	previewedVersionId: null,
	previewSectionView: {},
	isRestoreOpen: false,
	isRestoring: false,
	gesture: null,
	keyboardMove: null,
	gridAnnouncement: "",
	layoutWrite: null,
	nextLayoutGeneration: 0,
}

type Args = { readonly props: ViewProps; readonly model: ViewModel }

/** The live board said what it is (or that there is none); nothing read over HTTP replaces that. */
const hasLiveAnswer = (live: AsyncResult.AsyncResult<LiveBoard>): boolean =>
	AsyncResult.isSuccess(live) && live.value._tag !== "Unavailable"

export const ViewDef = Html.component({
	name: "DashboardView",
	props: ViewProps,
	model: ViewModel,
	message: ViewMessage,
	queries: {
		board: {
			query: LiveDashboardBoard,
			args: ({ props, model }: Args) => ({
				orgId: props.context.orgId,
				dashboardId: props.dashboardId,
				attempt: model.syncAttempt,
			}),
			// Nothing within the bounded wait: the snapshot is read meanwhile.
			onChange: (result) =>
				!AsyncResult.isSuccess(result)
					? undefined
					: result.value._tag === "Unavailable"
						? ViewMessage.TimedOutLiveBoard()
						: ViewMessage.ChangedBoard(),
		},
		snapshot: {
			query: DashboardBoardSnapshot,
			// Raced with the live board until that answers. An edit session waits for live: it needs
			// the writable board.
			args: ({ props, model, queries }) =>
				model.isSnapshotRequested || (props.search.mode !== "edit" && !hasLiveAnswer(queries.board))
					? { dashboardId: props.dashboardId, attempt: model.snapshotAttempt }
					: undefined,
		},
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }: { readonly props: ViewProps }) =>
				props.context.requiresSession ? { orgId: props.context.orgId } : undefined,
		},
		// Once read, every widget menu offers "Embed chart"; the share dialog reads them too.
		shares: {
			query: ReadDashboardShares,
			args: ({ props, model }: Args) => ({
				dashboardId: props.dashboardId,
				generation: model.sharesGeneration,
			}),
			onChange: (result) => (AsyncResult.isSuccess(result) ? ViewMessage.ChangedShares() : undefined),
		},
		// The tag editor's suggestions: every tag on the org's boards.
		orgTags: {
			query: LiveOrgDashboardTags,
			args: ({ props, model }: Args) =>
				model.isTagEditorOpen ? { orgId: props.context.orgId } : undefined,
		},
		versions: {
			query: ReadDashboardVersions,
			args: ({ props, model }: Args) =>
				// A preview finds its version in this list, with the panel closed too.
				model.isHistoryOpen || model.previewedVersionId !== null
					? { dashboardId: props.dashboardId, generation: model.versionsGeneration }
					: undefined,
		},
		versionSnapshot: {
			query: ReadDashboardVersionSnapshot,
			args: ({ props, model }: Args) =>
				model.previewedVersionId === null
					? undefined
					: { dashboardId: props.dashboardId, versionId: model.previewedVersionId },
		},
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: WIDGET_CHART_TOKENS }) },
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
	},
})

export type Queries = Parameters<Parameters<typeof ViewDef.view>[0]>[0]["queries"]

export const grantsOf = (props: ViewProps, queries: Queries): ReadonlyArray<Policy.Permission> =>
	!props.context.requiresSession
		? Policy.allPermissions
		: AsyncResult.isSuccess(queries.grants)
			? (queries.grants.value ?? [])
			: []

/** What the board read came to: still reading, failed, no such board, or the board. */
export type BoardState =
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "Failed"; failure: LoadFailure }>
	| Readonly<{ _tag: "Missing" }>
	/** `isSnapshot`: read over HTTP before live sync answered, drawn read-only. */
	| Readonly<{ _tag: "Ready"; document: DashboardDocument; isSnapshot: boolean }>

/**
 * The live board wins; the snapshot stands in only while live sync has not answered. A failed
 * snapshot counts only once the bounded wait passed: until then live may still answer.
 */
export const boardOf = (model: ViewModel, queries: Queries): BoardState => {
	const live = queries.board
	if (AsyncResult.isSuccess(live) && live.value._tag === "Document")
		return { _tag: "Ready", document: live.value.document, isSnapshot: false }
	if (AsyncResult.isSuccess(live) && live.value._tag === "Missing") return { _tag: "Missing" }
	if (!model.isSnapshotRequested && !AsyncResult.isSuccess(queries.snapshot)) return { _tag: "Loading" }
	return AsyncResult.matchWithError(queries.snapshot, {
		onInitial: (): BoardState => ({ _tag: "Loading" }),
		onSuccess: ({ value }): BoardState => ({ _tag: "Ready", document: value, isSnapshot: true }),
		// A board the API does not know is not found, as the live board's missing row is.
		onError: (failure): BoardState =>
			failure.code === "dashboard_not_found" ? { _tag: "Missing" } : { _tag: "Failed", failure },
		onDefect: (): BoardState => ({ _tag: "Failed", failure: SNAPSHOT_DEFECT }),
	})
}

const SNAPSHOT_DEFECT: LoadFailure = toLoadFailure(new Error("The dashboard could not be read"))

export const documentOf = (model: ViewModel, queries: Queries): DashboardDocument | null => {
	const board = boardOf(model, queries)
	return board._tag === "Ready" ? board.document : null
}

/** The board's breadcrumb: its name, or what kept it from loading. */
export const breadcrumbLabelOf = (board: BoardState): string =>
	board._tag === "Loading"
		? "Loading…"
		: board._tag === "Failed"
			? "Couldn't load"
			: board._tag === "Missing"
				? "Not found"
				: board.document.name

export const chartRuntimeOf = (queries: Queries): ChartRuntime =>
	AsyncResult.isSuccess(queries.chartRuntime)
		? { _tag: "Ready" }
		: AsyncResult.isFailure(queries.chartRuntime)
			? { _tag: "Failed", reason: "The chart library could not load" }
			: { _tag: "Loading" }

/** The facts the edit gates read: who may edit, and whether writes are off. */
export type WriteGate = Readonly<{
	grants: ReadonlyArray<Policy.Permission>
	canEdit: boolean
	/** A write failed, or the board is an HTTP snapshot. */
	isWriteBlocked: boolean
	/** Edit mode in the URL, for a role that may edit, with writes on. */
	isEditing: boolean
}>

export const writeGateOf = (props: ViewProps, model: ViewModel, queries: Queries): WriteGate => {
	const grants = grantsOf(props, queries)
	const canEdit = Policy.can(grants, "dashboards:edit")
	const board = boardOf(model, queries)
	const isWriteBlocked = model.persistenceError !== null || (board._tag === "Ready" && board.isSnapshot)
	return {
		grants,
		canEdit,
		isWriteBlocked,
		isEditing:
			props.search.mode === "edit" && canEdit && !isWriteBlocked && model.previewedVersionId === null,
	}
}

/** The version list, newest first, once read. */
export const versionsOf = (queries: Queries): ReadonlyArray<VersionRow> =>
	AsyncResult.isSuccess(queries.versions) ? queries.versions.value.rows : []

/** The previewed version's row, while one is previewed. */
export const previewedOf = (model: ViewModel, queries: Queries): VersionRow | null =>
	model.previewedVersionId === null
		? null
		: Option.getOrNull(Arr.findFirst(versionsOf(queries), (row) => row.id === model.previewedVersionId))

/** What the canvas draws: a previewed version's snapshot once read, else the live board. */
export const shownDocumentOf = (model: ViewModel, queries: Queries): DashboardDocument | null =>
	model.previewedVersionId === null
		? documentOf(model, queries)
		: AsyncResult.isSuccess(queries.versionSnapshot)
			? queries.versionSnapshot.value
			: null
