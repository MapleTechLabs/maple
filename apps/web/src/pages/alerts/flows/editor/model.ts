/** The alert flow editor's Model: the draft and what the viewer did; fetched lists live in its queries. */
import { AlertFlowGraph, AlertFlowMode, AlertFlowNode, AlertFlowPosition } from "@maple/domain/alert-flows"
import { V2AlertFlow, V2AlertFlowBacktest, V2AlertFlowValidation } from "@maple/domain/http/v2"
import { LoadFailure } from "@maple/views/data/load-failure"
import * as Canvas from "@maple/views/service-map/xyflow/canvas"
import { Schema } from "effect"

export const NEW_NAME = "Untitled flow"

/** What the canvas draws over the graph: nothing, the last run, or a replay of the last 7 days. */
export const Overlay = Schema.Literals(["edit", "last_run", "backtest"])
export type Overlay = typeof Overlay.Type

/** Where a picked step goes: after `nodeId`'s `port`, or with `before` on the edge into that node. */
export const StepAnchor = Schema.Struct({
	nodeId: Schema.String,
	port: Schema.String,
	before: Schema.NullOr(Schema.String),
})

/** The open step picker: its anchor (`null` adds the step unwired) and the search text. */
export const StepPicker = Schema.Struct({ anchor: Schema.NullOr(StepAnchor), query: Schema.String })
export type StepPicker = typeof StepPicker.Type

export const RemoteValidation = Schema.Struct({ seq: Schema.Number, result: V2AlertFlowValidation })

/** What Save sends: the draft's name, mode, switch and graph. */
export const Draft = Schema.Struct({
	name: Schema.String,
	mode: AlertFlowMode,
	enabled: Schema.Boolean,
	graph: AlertFlowGraph,
})
export type Draft = typeof Draft.Type

export const FailedList = Schema.Literals(["chains", "statusPages", "lastRun"])
export type FailedList = typeof FailedList.Type

export const FlowEditorModel = Schema.Struct({
	/** The flow as last read or saved; the draft opens from its first read. */
	saved: Schema.NullOr(V2AlertFlow),
	/** The draft holds the flow (or a new flow's seed); until then an edited flow is loading. */
	isOpened: Schema.Boolean,
	/** A `fromRule` seed waiting for the rules to sync. */
	isSeedPending: Schema.Boolean,
	/** The rules sync gave up before the seed: the editor opened, and their first rows still seed it. */
	isSeedLate: Schema.Boolean,
	name: Schema.String,
	isRenaming: Schema.Boolean,
	mode: AlertFlowMode,
	enabled: Schema.Boolean,
	graph: AlertFlowGraph,
	/** Where ELK put each node that has no stored position. */
	layout: Schema.Record(Schema.String, AlertFlowPosition),
	canvas: Canvas.Model,
	selectedId: Schema.NullOr(Schema.String),
	picker: Schema.NullOr(StepPicker),
	/** Below `lg` the inspector is a sheet: open on a selection, the picker, or its trigger. */
	isInspectorOpen: Schema.Boolean,
	/** What the Save in flight sent, so its answer keeps edits made while it was out. */
	pendingSave: Schema.NullOr(Draft),
	/** Bumped by every graph edit; a validation answer for an older seq is dropped. */
	validationSeq: Schema.Number,
	remote: Schema.NullOr(RemoteValidation),
	overlay: Overlay,
	/** The replay of the graph as it stood at `backtestSeq`; stale once the graph changes. */
	backtest: Schema.NullOr(V2AlertFlowBacktest),
	backtestSeq: Schema.NullOr(Schema.Number),
	backtestState: Schema.Literals(["idle", "loading", "failed"]),
	isSaving: Schema.Boolean,
	saveFailure: Schema.NullOr(LoadFailure),
	/** A one-line note under the toolbar: why a connection was refused. */
	notice: Schema.NullOr(Schema.String),
	/** Inputs whose text is not a valid value yet, by `<node>.<field>`. */
	fieldErrors: Schema.Record(Schema.String, Schema.String),
	/** What each inspector input shows while it is edited, by input id: `0.` or `a,` mid-typing. */
	fieldText: Schema.Record(Schema.String, Schema.String),
	/** Destination types whose brand image failed to load: their monogram shows instead. */
	brokenLogos: Schema.Array(Schema.String),
	/** "Delete flow?" and its write; `isDeleting` stays on until the page is gone. */
	isDeleteOpen: Schema.Boolean,
	isDeleting: Schema.Boolean,
	deleteFailure: Schema.NullOr(LoadFailure),
	/** "Unsaved changes": a navigation held while the draft has edits, and where it was going. */
	isLeaveOpen: Schema.Boolean,
	pendingLeaveUrl: Schema.NullOr(Schema.String),
})
export type FlowEditorModel = typeof FlowEditorModel.Type

/** What a keystroke in an inspector input means: a node edit, a field error, or a path rename. */
export const FieldOutcome = Schema.Union([
	Schema.TaggedStruct("Edit", { node: AlertFlowNode }),
	Schema.TaggedStruct("Invalid", { key: Schema.String, message: Schema.String }),
	Schema.TaggedStruct("Rename", { from: Schema.String, to: Schema.String, node: AlertFlowNode }),
])
export type FieldOutcome = typeof FieldOutcome.Type
