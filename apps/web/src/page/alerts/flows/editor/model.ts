import {
	ALERT_FLOW_NODE_KINDS,
	AlertFlowGraph,
	AlertFlowMode,
	AlertFlowNode,
	AlertFlowPosition,
} from "@maple/domain/alert-flows"
import { AlertFlowId } from "@maple/domain/http"
import {
	V2AlertFlow,
	V2AlertFlowBacktest,
	V2AlertFlowRun,
	V2AlertFlowValidation,
	V2EscalationChain,
} from "@maple/domain/http/v2"
import { LoadFailure } from "@maple/views/data/load-failure"
import * as Canvas from "@maple/views/service-map/xyflow/canvas"
import { AlertDestinationRowSchema, AlertRuleRowSchema } from "@maple/web-data/collections/alerts"
import { Schema } from "effect"
import { defineMessageUnion } from "foldkit/message"
import { AlertFlowNewSearch } from "../../../../route/search"
import { LiveRows, LoadOutcome } from "../../../kit/load-schemas"

// `/alerts/flows/new` and `/alerts/flows/:flowId`: the alert flow canvas editor.

export const NodeKind = Schema.Literals(ALERT_FLOW_NODE_KINDS)

/** What the canvas draws over the graph: nothing, the last run, or a replay of the last 7 days. */
export const Overlay = Schema.Literals(["edit", "last_run", "backtest"])
export type Overlay = typeof Overlay.Type

export const StatusPageTarget = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	components: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
})
export type StatusPageTarget = typeof StatusPageTarget.Type

/** Where a picked step goes: after `nodeId`'s `port`, or with `before` on the edge into that node. */
export const StepAnchor = Schema.Struct({
	nodeId: Schema.String,
	port: Schema.String,
	before: Schema.NullOr(Schema.String),
})

/** The open step picker: its anchor (`null` adds the step unwired) and the search text. */
export const StepPicker = Schema.Struct({ anchor: Schema.NullOr(StepAnchor), query: Schema.String })
export type StepPicker = typeof StepPicker.Type

export const Load = Schema.Literals(["Loading", "Ready", "Failed", "Missing"])
export type Load = typeof Load.Type

/** The API's answer for the graph as it was at `seq`; a later edit makes it stale. */
export const RemoteValidation = Schema.Struct({ seq: Schema.Number, result: V2AlertFlowValidation })
export type RemoteValidation = typeof RemoteValidation.Type

/** What a keystroke in an inspector input means: a node edit, a field error, or a path rename. */
export const FieldOutcome = Schema.Union([
	Schema.TaggedStruct("Edit", { node: AlertFlowNode }),
	Schema.TaggedStruct("Invalid", { key: Schema.String, message: Schema.String }),
	Schema.TaggedStruct("Rename", { from: Schema.String, to: Schema.String, node: AlertFlowNode }),
])
export type FieldOutcome = typeof FieldOutcome.Type

export const Model = Schema.Struct({
	/** The flow being edited; `null` creates. */
	editingId: Schema.NullOr(AlertFlowId),
	search: AlertFlowNewSearch,
	load: Load,
	loadFailure: Schema.NullOr(LoadFailure),
	/** The flow as last read or saved. */
	saved: Schema.NullOr(V2AlertFlow),
	name: Schema.String,
	isRenaming: Schema.Boolean,
	mode: AlertFlowMode,
	enabled: Schema.Boolean,
	graph: AlertFlowGraph,
	/** Where ELK put each node that has no stored position. */
	layout: Schema.Record(Schema.String, AlertFlowPosition),
	/** A `fromRule` seed waiting for the rules to sync. */
	isSeedPending: Schema.Boolean,
	canvas: Canvas.Model,
	selectedId: Schema.NullOr(Schema.String),
	picker: Schema.NullOr(StepPicker),
	rules: LiveRows(AlertRuleRowSchema),
	destinations: LiveRows(AlertDestinationRowSchema),
	chains: Schema.NullOr(Schema.Array(V2EscalationChain)),
	statusPages: Schema.NullOr(Schema.Array(StatusPageTarget)),
	/** Picker lists that failed to load, so they read as a failure with a retry, not as empty. */
	failedLists: Schema.Array(Schema.Literals(["chains", "statusPages", "lastRun"])),
	/** What the Save in flight sent, so its answer keeps edits made while it was out. */
	pendingSave: Schema.NullOr(
		Schema.Struct({
			name: Schema.String,
			mode: AlertFlowMode,
			enabled: Schema.Boolean,
			graph: AlertFlowGraph,
		}),
	),
	/** Bumped by every graph edit; a validation answer for an older seq is dropped. */
	validationSeq: Schema.Number,
	remote: Schema.NullOr(RemoteValidation),
	overlay: Overlay,
	lastRun: Schema.NullOr(V2AlertFlowRun),
	isLastRunLoaded: Schema.Boolean,
	/** The replay of the graph as it stood at `backtestSeq`; stale once the graph changes. */
	backtest: Schema.NullOr(V2AlertFlowBacktest),
	backtestSeq: Schema.NullOr(Schema.Number),
	backtestState: Schema.Literals(["idle", "loading", "failed"]),
	isSaving: Schema.Boolean,
	saveFailure: Schema.NullOr(LoadFailure),
	/** A one-line note under the palette: why a connection was refused. */
	notice: Schema.NullOr(Schema.String),
	/** Inputs whose text is not a valid value yet, by `<node>.<field>`. */
	fieldErrors: Schema.Record(Schema.String, Schema.String),
	/** What each inspector input shows while it is edited, by input id: `0.` or `a,` mid-typing. */
	fieldText: Schema.Record(Schema.String, Schema.String),
})
export type Model = typeof Model.Type

const rows = <S extends Schema.Top>(row: S) => ({ orgId: Schema.String, rows: Schema.Array(row) })

export const Message = defineMessageUnion({
	CompletedFetchFlow: { result: LoadOutcome(V2AlertFlow) },
	ClickedRetry: {},
	UpdatedRules: rows(AlertRuleRowSchema),
	UpdatedDestinations: rows(AlertDestinationRowSchema),
	CompletedFetchChains: { result: LoadOutcome(Schema.Array(V2EscalationChain)) },
	CompletedFetchStatusPages: { result: LoadOutcome(Schema.Array(StatusPageTarget)) },
	ClickedRetryList: { list: Schema.Literals(["chains", "statusPages", "lastRun"]) },
	/** `fit` frames the flow afterwards: on load, not when a step is added to a flow in view. */
	CompletedLayout: { positions: Schema.Record(Schema.String, AlertFlowPosition), fit: Schema.Boolean },
	GotCanvasMessage: { message: Canvas.Message },
	ClickedNode: { nodeId: Schema.String },
	ClickedPane: {},
	/** Opens the step picker with no anchor, or after the selected step's free output. */
	ClickedAddStep: {},
	/** The "+" under a free output, or on an edge (`before` is the edge's target). */
	ClickedAddAt: { anchor: StepAnchor },
	ChangedPickerQuery: { value: Schema.String },
	/** Enter in the picker's search: takes the best name match (exact, then prefix). */
	SubmittedPicker: {},
	ClosedPicker: {},
	CompletedFocusPicker: {},
	/** A step picked: it lands at the picker's anchor, wired, or unwired in view. */
	ClickedAddNode: { kind: NodeKind },
	ClickedTemplate: { templateId: Schema.String },
	ClickedDeleteNode: { nodeId: Schema.String },
	PressedCanvasKey: { key: Schema.String },
	/** One edit to a node from the inspector. */
	EditedNode: { node: AlertFlowNode },
	/** A text input whose value does not parse; the node keeps its last valid value. */
	EnteredInvalidField: { key: Schema.String, message: Schema.String },
	/** A branch path renamed: its edges follow the new port name. */
	RenamedBranchPath: { from: Schema.String, to: Schema.String, node: AlertFlowNode },
	/** Text typed into an inspector input, kept as typed, and what it does to the graph. */
	TypedField: { id: Schema.String, text: Schema.String, outcome: FieldOutcome },
	ClickedRename: {},
	ChangedName: { value: Schema.String },
	FinishedRename: {},
	ChangedMode: { mode: AlertFlowMode },
	ToggledEnabled: {},
	ChangedOverlay: { overlay: Overlay },
	CompletedValidate: { seq: Schema.Number, result: LoadOutcome(V2AlertFlowValidation) },
	CompletedFetchLastRun: { result: LoadOutcome(Schema.Array(V2AlertFlowRun)) },
	CompletedBacktest: { seq: Schema.Number, result: LoadOutcome(V2AlertFlowBacktest) },
	ClickedSave: {},
	CompletedSave: { result: LoadOutcome(V2AlertFlow) },
	ClickedFitView: {},
})
export type Message = typeof Message.Type
