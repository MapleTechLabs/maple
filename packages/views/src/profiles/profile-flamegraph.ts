import { Option, Schema } from "effect"
import { Mount, type Update } from "foldkit"
import { defineMessageUnion } from "@maple/views/data/tagged-union"
import { flameChartStream } from "./flame-chart-binding"
import { FrameScope } from "./profile-tree"

/**
 * The profile flame chart as a Submodel: a zoomable icicle of a window's call stacks, navigated
 * like Chrome's performance panel. Zoom, pan and hover stay inside the canvas (`flame-chart.ts`);
 * the Model holds what the rest of the page reads: the selected frame, the search, the scope and
 * whether the chart is zoomed. The stacks themselves are the parent's data.
 */

export { FrameScope } from "./profile-tree"

export const Model = Schema.Struct({
	id: Schema.String,
	selectedNodeId: Schema.Option(Schema.String),
	search: Schema.String,
	/** Every frame, or only the service's own code with libraries and the runtime folded away. */
	scope: FrameScope,
	isZoomed: Schema.Boolean,
	/** Bumped by Reset: the canvas returns to the whole profile when it changes. */
	resetToken: Schema.Number,
})
export type Model = typeof Model.Type

export const init = (id: string): Model => ({
	id,
	selectedNodeId: Option.none(),
	search: "",
	scope: "all",
	isZoomed: false,
	resetToken: 0,
})

/**
 * The view for a new profile in the same place (another range or service): back to the whole
 * profile, with no selection or search. The scope is the reader's choice and stays.
 */
export const reset = (model: Model): Model => ({
	...model,
	selectedNodeId: Option.none(),
	search: "",
	resetToken: model.resetToken + 1,
})

export const Message = /* @__PURE__ */ defineMessageUnion({
	SelectedFrame: { nodeId: Schema.NullOr(Schema.String) },
	ChangedZoom: { isZoomed: Schema.Boolean },
	ClickedReset: {},
	ChangedSearch: { value: Schema.String },
	ChangedScope: { scope: FrameScope },
	ClearedSearch: {},
})
export type Message = typeof Message.Type

export const update = (model: Model, message: Message): Update.Return<Model, Message> =>
	Message.match<Update.Return<Model, Message>>(message, {
		SelectedFrame: ({ nodeId }) => ({ model: { ...model, selectedNodeId: Option.fromNullOr(nodeId) } }),
		// Every new chart reports its zoom once, usually what the Model already holds.
		ChangedZoom: ({ isZoomed }) => ({
			model: model.isZoomed === isZoomed ? model : { ...model, isZoomed },
		}),
		ClickedReset: () => ({ model: { ...model, resetToken: model.resetToken + 1 } }),
		ChangedSearch: ({ value }) => ({ model: { ...model, search: value } }),
		// The two scopes are different trees: a selection in one names nothing in the other.
		ChangedScope: ({ scope }) => ({ model: { ...model, scope, selectedNodeId: Option.none() } }),
		ClearedSearch: () => ({ model: { ...model, search: "" } }),
	})

export {
	FLAME_REVISION_ATTRIBUTE,
	forgetFlameProps,
	publishedFlameProps,
	publishFlameProps,
	releaseFlameProps,
	retainFlameProps,
} from "./flame-chart-binding"

const ChartMessage = Schema.Union([Message.SelectedFrame, Message.ChangedZoom])
type ChartMessage = typeof ChartMessage.Type

/** Builds the canvas chart inside the element and keeps it on the props published for `chartId`. */
export const MountFlameChart = /* @__PURE__ */ Mount.defineStream("MountProfileFlameChart", {
	args: { chartId: Schema.String, maxRows: Schema.Number },
	messages: [Message.SelectedFrame, Message.ChangedZoom],
	execute: ({ element, chartId, maxRows }) =>
		flameChartStream<ChartMessage>(element, chartId, maxRows, (report) =>
			report._tag === "SelectedFrame"
				? Message.SelectedFrame({ nodeId: report.nodeId })
				: Message.ChangedZoom({ isZoomed: report.isZoomed }),
		),
})
