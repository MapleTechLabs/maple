/** The dashboard view's messages, and the Commands and Mounts that only touch the browser. */
import { DashboardVariableSchema } from "@maple/domain/http"
import { Command, Mount, UiSchema } from "effect/ui"
import * as Chart from "@maple/views/charts/chart"
import { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import { Number as Num, Array as Arr, Clock, Duration, Effect, Queue, Schema, Stream } from "effect"
import { NativeToast } from "../../../outbox"
import { WriteSync } from "../model/kit/store"
import { WidgetFailure } from "../model/kit/widget-data"
import { TimeSearchPatch } from "../../../kit/TimeRangePicker"

export const ViewMessage = UiSchema.TaggedEnum({
	/** The live board sat without an answer past the bounded wait. */
	TimedOutLiveBoard: {},
	/** "Sync again" on the snapshot banner, or Try again on the load error. */
	ClickedRetrySync: {},
	ReadClock: { nowMs: Schema.Number },
	MeasuredGrid: { width: Schema.Number },
	MeasuredTile: { widgetId: Schema.String, widthPx: Schema.Number },
	RevealedTile: { widgetId: Schema.String },
	/** A revealed tile left the viewport: it keeps what it shows and skips refreshes. */
	HidTile: { widgetId: Schema.String },
	ClickedNarrowRange: { widgetId: Schema.String },
	ClickedReload: {},
	/** One auto-refresh tick: a new snapped clock for every tile. */
	TickedAutoRefresh: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedReloadPage: {},
	/** An exemplar dot on a metric tile: its trace opens. */
	ClickedExemplar: { traceId: Schema.String, spanId: Schema.String },
	/** The persistence banner's Try again: editing comes back, the next write tells whether it holds. */
	ClickedRetryPersistence: {},
	CameBackOnline: {},
	/** Edit mode ended (Back to view, or a failed write): a move in progress ends where it began. */
	LeftEditMode: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	PickedRefreshInterval: { seconds: Schema.Number },
	ClickedToggleEdit: {},
	ClickedAddWidget: {},
	PickedMoreAction: { value: Schema.String },
	/** A tile's menu pick (edit, clone, alert, embed, delete, or a "Move to" value). */
	PickedWidgetAction: { widgetId: Schema.String, value: Schema.String },
	ClickedTitle: {},
	ChangedTitleDraft: { value: Schema.String },
	SubmittedTitle: {},
	CancelledTitle: {},
	ToggledImportReport: {},
	ClickedDismissImportReport: {},
	/** A write's outcome: the failure is the message the persistence banner shows. */
	CompletedWrite: {
		result: Schema.Result(WriteSync, Schema.String),
		/** Which held edit (name, tags, variables) this write was. */
		editGeneration: Schema.optionalKey(Schema.Number),
		/** Shown once the write landed, never for one that was refused. */
		savedToast: Schema.optionalKey(NativeToast),
	},
	/** A drop's write: `generation` says which, so a result for an older drop is ignored. */
	ClickedManageVariables: {},
	ChangedVariableDraft: { name: Schema.String, value: Schema.String },
	CommittedVariableDraft: { name: Schema.String },
	PickedVariable: { name: Schema.String, value: Schema.String },
	/** A query variable's options answered for its current request. */
	ReadVariableOptions: {
		name: Schema.String,
		result: Schema.Result(Schema.Array(Schema.String), WidgetFailure),
	},
	ClickedSectionChevron: { sectionId: Schema.String, collapsed: Schema.Boolean },
	ClickedSectionTab: { sectionId: Schema.String, tabId: Schema.String },
	/** A group's "+" or its empty state's "Add widget": the picker, targeting that tab. */
	ClickedAddSectionWidget: { sectionId: Schema.String, tabId: Schema.String },
	PickedSectionAction: { sectionId: Schema.String, value: Schema.String },
	/** Double-click, Enter or F2 on a group or tab title. */
	StartedRename: { sectionId: Schema.String, tabId: Schema.NullOr(Schema.String) },
	ChangedRenameDraft: { value: Schema.String },
	SubmittedRename: {},
	CancelledRename: {},
	ClickedAddTab: { sectionId: Schema.String },
	ClickedDeleteTab: { sectionId: Schema.String, tabId: Schema.String },
	ClosedSectionDialog: {},
	ClosedTabDialog: {},
	ConfirmedDeleteSection: { action: Schema.Literals(["ungroup", "delete"]) },
	ConfirmedDeleteTab: { action: Schema.Literals(["move", "delete"]) },
	SavedTags: { tags: Schema.Array(Schema.String) },
	ClosedTagEditor: {},
	SavedVariables: { variables: Schema.Array(DashboardVariableSchema) },
	ClosedVariablesManager: {},
	ReadShareOrigin: { origin: Schema.String },
	ClosedShareDialog: {},
	ChangedShares: {},
	PickedShareAccess: { value: Schema.String },
	PickedShareExpiry: { value: Schema.String },
	ClickedRetryShares: {},
	ClickedReplaceShare: {},
	ClosedReplaceShare: {},
	ConfirmedReplaceShare: {},
	CompletedShareWrite: { error: Schema.NullOr(Schema.String) },
	ClosedEmbedDialog: {},
	PickedEmbedTab: { value: Schema.String },
	ClickedMakePublic: {},
	ClosedExpandedWidget: {},
	GotLinkedCursor: { message: LinkedCursorMessage },
	ClosedPicker: {},
	PickedPickerTab: { value: Schema.String },
	ClickedWidgetPreset: { presetId: Schema.String },
	ClickedChartStyle: { chartId: Schema.String },
	GotPickerChartMessage: { slot: Schema.String, message: Chart.Message },
	ClickedCloseHistory: {},
	/** Below `lg` the panel is a sheet: closing it uncovers the board and keeps the preview. */
	ClosedHistorySheet: {},
	ClickedRetryVersions: {},
	ClickedVersion: { versionId: Schema.String },
	ClickedCancelPreview: {},
	ClickedRestoreVersion: {},
	ClosedRestoreDialog: {},
	ConfirmedRestore: {},
	CompletedRestore: { versionNumber: Schema.Number, error: Schema.NullOr(Schema.String) },
	PressedGrip: { widgetId: Schema.String, clientX: Schema.Number, clientY: Schema.Number },
	PressedResizeHandle: { widgetId: Schema.String, clientX: Schema.Number, clientY: Schema.Number },
	/** One animation frame of a gesture: the pointer, and where the grid now sits (it scrolls). */
	MovedPointer: {
		clientX: Schema.Number,
		clientY: Schema.Number,
		gridLeft: Schema.Number,
		gridTop: Schema.Number,
	},
	ReleasedPointer: {},
	/** `pointercancel`, Escape or the window losing focus: the gesture ends where it began. */
	CancelledPointer: {},
	PressedGripKey: {
		widgetId: Schema.String,
		label: Schema.String,
		key: Schema.String,
		isShift: Schema.Boolean,
	},
	BlurredGrip: { widgetId: Schema.String },
	/** The live board answered again. */
	ChangedBoard: {},
	CompletedLayoutWrite: { generation: Schema.Number, result: Schema.Result(WriteSync, Schema.String) },
	/** Export JSON's download: `error` is why it could not be written. */
	CompletedExport: { error: Schema.NullOr(Schema.String) },
})
export type ViewMessage = typeof ViewMessage.Type

export const ReadViewClock = Command.make("dashboard-view/ReadClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => ViewMessage.ReadClock({ nowMs })),
)

const RELOAD_SPIN = Duration.millis(600)

/** The Reload spinner's minimum turn; a newer Reload owns the spinner. */
export const CompleteViewReloadSpin = Command.make(
	"dashboard-view/CompleteReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) => Effect.as(Effect.sleep(RELOAD_SPIN), ViewMessage.CompletedReloadSpin({ version })),
)

/** "Reload page" on a chart tile whose chart code failed to load. */
export class ReloadViewPage extends Command.Service<ReloadViewPage>()("dashboard-view/ReloadPage", {}) {
	static readonly layer = this.toLayer(() => Effect.sync(() => window.location.reload()))
}

/** The canvas width now and on every resize: the grid tier follows it. */
export const MeasureViewGrid = Mount.makeStream("MeasureDashboardViewGrid", {}, (element: Element) =>
	Stream.callback<number>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				Queue.offerUnsafe(queue, Num.round(element.getBoundingClientRect().width, 0))
				const observer = new ResizeObserver((entries) => {
					const entry = entries.at(-1)
					if (entry !== undefined) Queue.offerUnsafe(queue, Num.round(entry.contentRect.width, 0))
				})
				observer.observe(element)
				return observer
			}),
			(observer) => Effect.sync(() => observer.disconnect()),
		).pipe(Effect.flatMap(() => Effect.never)),
	),
)

const WIDTH_STEP_PX = 100

/** The tile width on a 100 px grid, so a resize does not re-key every fetch. */
const quantizeWidthPx = (widthPx: number): number | undefined =>
	!Number.isFinite(widthPx) || widthPx <= 0
		? undefined
		: Num.ReducerMax.combine(
				WIDTH_STEP_PX,
				Num.multiply(Math.floor(Num.divideUnsafe(widthPx, WIDTH_STEP_PX)), WIDTH_STEP_PX),
			)

/** What a tile's watcher saw: its quantized width, that it came into view, or that it left. */
export type TileSight =
	| Readonly<{ _tag: "Width"; widthPx: number }>
	| Readonly<{ _tag: "Revealed" }>
	| Readonly<{ _tag: "Hidden" }>

/**
 * A tile's quantized width now and on every resize, and that it came within 200 px of the viewport
 * for 200 ms, and that it left again (it keeps its data, and its refreshes wait until it is back).
 */
export const WatchViewTile = Mount.makeStream("WatchDashboardViewTile", {}, (element: Element) =>
	Stream.callback<TileSight>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const measure = (width: number) => {
					const widthPx = quantizeWidthPx(width)
					if (widthPx !== undefined) Queue.offerUnsafe(queue, { _tag: "Width", widthPx })
				}
				measure(element.getBoundingClientRect().width)
				const resizes = new ResizeObserver((entries) =>
					Arr.forEach(entries, (entry) => measure(entry.contentRect.width)),
				)
				resizes.observe(element)
				const reveal = { timer: 0, isShown: false }
				const intersections = new IntersectionObserver(
					(entries) => {
						const isIntersecting = Arr.some(entries, (entry) => entry.isIntersecting)
						if (isIntersecting && !reveal.isShown && reveal.timer === 0) {
							reveal.timer = window.setTimeout(() => {
								reveal.timer = 0
								reveal.isShown = true
								Queue.offerUnsafe(queue, { _tag: "Revealed" })
							}, 200)
						} else if (!isIntersecting) {
							window.clearTimeout(reveal.timer)
							reveal.timer = 0
							if (reveal.isShown) Queue.offerUnsafe(queue, { _tag: "Hidden" })
							reveal.isShown = false
						}
					},
					{ rootMargin: "200px" },
				)
				intersections.observe(element)
				return { resizes, intersections, reveal }
			}),
			({ resizes, intersections, reveal }) =>
				Effect.sync(() => {
					window.clearTimeout(reveal.timer)
					resizes.disconnect()
					intersections.disconnect()
				}),
		).pipe(Effect.flatMap(() => Effect.never)),
	),
)
