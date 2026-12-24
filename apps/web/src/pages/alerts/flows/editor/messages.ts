/** The alert flow editor's messages, and the Commands that answer with them: writes, checks, layout, focus. */
import { parseEdge } from "@maple/alerting-core/flows"
import {
	ALERT_FLOW_NODE_KINDS,
	AlertFlowGraph,
	AlertFlowMode,
	AlertFlowNode,
	AlertFlowPosition,
} from "@maple/domain/alert-flows"
import { AlertFlowId } from "@maple/domain/http"
import { V2AlertFlow, V2AlertFlowBacktest, V2AlertFlowValidation } from "@maple/domain/http/v2"
import { Command, Component, UiSchema } from "effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import * as Canvas from "@maple/views/service-map/xyflow/canvas"
import { layoutTopDown } from "@maple/views/service-map/xyflow/layout"
import { Array as Arr, Duration, Effect, Schema } from "effect"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { backtestFlowGraph, deleteFlow, saveFlow, validateFlowGraphRemote } from "../../model/flows/data"
import { AlertFlowsTag } from "../../../../queries/alert-flows"
import { EscalationChainsTag } from "../../../../queries/escalation"
import { StatusPagesTag } from "../../../../queries/status-pages"
import { FailedList, FieldOutcome, Overlay, StepAnchor } from "./model"

const NodeKind = Schema.Literals(ALERT_FLOW_NODE_KINDS)

export const FlowEditorMessage = UiSchema.TaggedEnum({
	/** The flow's settled read: the first opens the draft; later ones leave the draft alone. */
	LoadedFlow: { flow: V2AlertFlow },
	/** The rules synced (or gave up): a `fromRule` seed takes its rule now. */
	AnsweredRules: {},
	ClickedRetry: {},
	ClickedRetryList: { list: FailedList },
	/** A destination's brand image failed to load: draw its monogram from now on. */
	FailedLoadProviderLogo: { type: Schema.String },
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
	/** The API's check of the graph at `seq`; `null` when it could not answer. */
	CompletedValidate: { seq: Schema.Number, validation: Schema.NullOr(V2AlertFlowValidation) },
	/** The replay of the graph at `seq`; `null` when it could not run. */
	CompletedBacktest: { seq: Schema.Number, backtest: Schema.NullOr(V2AlertFlowBacktest) },
	ClickedSave: {},
	SucceededSave: { flow: V2AlertFlow },
	FailedSave: { failure: LoadFailure },
	ClickedDelete: {},
	RequestedCloseDeleteDialog: {},
	ClickedConfirmDelete: {},
	SucceededDelete: {},
	FailedDelete: { failure: LoadFailure },
	ClickedFitView: {},
	/** Below `lg`: the inspector's trigger, and its sheet's close (button, Escape, backdrop). */
	ClickedOpenInspector: {},
	ClosedInspector: {},
	/** The shell held a navigation while the draft has edits. */
	BlockedNavigation: { url: Schema.String },
	RequestedCloseLeaveDialog: {},
	ClickedDiscard: {},
})
export type FlowEditorMessage = typeof FlowEditorMessage.Type
const Msg = FlowEditorMessage

/** The size ELK lays a card out at: a card is about this big before it is measured. */
export const CARD_SIZE = { width: 240, height: 104 }

/** How long the editor waits after an edit before asking the API to validate. */
export const VALIDATE_PAUSE = Duration.millis(400)

/** The step picker's search: one inspector is drawn at a time, so the id is unique. */
export const PICKER_SEARCH_ID = "alert-flow-step-search"

/** Puts the caret in the step picker's search once it is drawn, so typing filters at once. */
export const FocusStepSearch = Command.make("alertFlowEditor/FocusStepSearch", { mode: "switch" }, () =>
	Effect.callback<typeof Component.noop>((resume) => {
		const handle = requestAnimationFrame(() => {
			document.getElementById(PICKER_SEARCH_ID)?.focus()
			resume(Effect.succeed(Component.noop))
		})
		return Effect.sync(() => cancelAnimationFrame(handle))
	}),
)

/** ELK over every node, top to bottom; a failed layout answers no positions, so cards stay put. */
export const RunFlowLayout = Command.make(
	"alertFlowEditor/Layout",
	{ args: { graph: AlertFlowGraph, fit: Schema.Boolean } },
	({ graph, fit }) =>
		layoutTopDown(
			Arr.map(graph.nodes, (node) => ({ id: node.id, ...CARD_SIZE })),
			Arr.map(graph.edges, (edge) => {
				const parsed = parseEdge(edge)
				return { source: parsed.from, target: parsed.to }
			}),
		).pipe(
			Effect.orElseSucceed(() => ({})),
			Effect.map((positions) => Msg.CompletedLayout({ positions, fit })),
		),
)

/** Waits out a pause in editing, then validates; a newer edit replaces the one waiting. */
export class ValidateFlowGraph extends Command.Service<ValidateFlowGraph>()("alertFlowEditor/Validate", {
	args: { seq: Schema.Number, graph: AlertFlowGraph },
	success: FlowEditorMessage,
	mode: "switch",
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ seq, graph }) =>
					Effect.sleep(VALIDATE_PAUSE).pipe(
						Effect.andThen(validateFlowGraphRemote(graph)),
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: (validation) => Msg.CompletedValidate({ seq, validation }),
							// Unanswered, the local checks stand in; save validates again anyway.
							onFailure: () => Msg.CompletedValidate({ seq, validation: null }),
						}),
					),
		),
	)
}

/** Replays the last 7 days of the graph's rule checks, after the pause an edit's validation takes; `seq` drops an answer for an older graph. */
export class BacktestFlowGraph extends Command.Service<BacktestFlowGraph>()("alertFlowEditor/Backtest", {
	args: { seq: Schema.Number, graph: AlertFlowGraph },
	success: FlowEditorMessage,
	mode: "switch",
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ seq, graph }) =>
					Effect.sleep(VALIDATE_PAUSE).pipe(
						Effect.andThen(backtestFlowGraph(graph)),
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: (backtest) => Msg.CompletedBacktest({ seq, backtest }),
							onFailure: () => Msg.CompletedBacktest({ seq, backtest: null }),
						}),
					),
		),
	)
}

/** Creates the flow, or updates it; the graph goes only when it changed, so a rename keeps the version. */
export class SaveFlow extends Command.Service<SaveFlow>()("alertFlowEditor/Save", {
	args: {
		editingId: Schema.NullOr(AlertFlowId),
		name: Schema.String,
		mode: AlertFlowMode,
		enabled: Schema.Boolean,
		graph: AlertFlowGraph,
		isGraphChanged: Schema.Boolean,
	},
	success: FlowEditorMessage,
	invalidates: () => [AlertFlowsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ editingId, isGraphChanged, ...draft }) =>
					saveFlow(editingId, draft, isGraphChanged).pipe(
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: (flow) => Msg.SucceededSave({ flow }),
							onFailure: (failure) => Msg.FailedSave({ failure }),
						}),
					),
		),
	)
}

export class DeleteFlow extends Command.Service<DeleteFlow>()("alertFlowEditor/Delete", {
	args: { flowId: AlertFlowId },
	success: FlowEditorMessage,
	invalidates: () => [AlertFlowsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleApiV2Client),
			(client) =>
				({ flowId }) =>
					deleteFlow(flowId).pipe(
						Effect.provideService(MapleApiV2Client, client),
						Effect.match({
							onSuccess: () => Msg.SucceededDelete(),
							onFailure: (failure) => Msg.FailedDelete({ failure }),
						}),
					),
		),
	)
}

/** Reads the flow and its last run again (Try again). */
export class RefreshFlowReads extends Command.Service<RefreshFlowReads>()("alertFlowEditor/Refresh", {
	mode: "switch",
	invalidates: () => [AlertFlowsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Reads the escalation chains again for a page step's picker. */
export class RefreshFlowChains extends Command.Service<RefreshFlowChains>()("alertFlowEditor/RefreshChains", {
	mode: "switch",
	invalidates: () => [EscalationChainsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Reads the status pages again for a status page step's pickers. */
export class RefreshFlowStatusPages extends Command.Service<RefreshFlowStatusPages>()(
	"alertFlowEditor/RefreshStatusPages",
	{ mode: "switch", invalidates: () => [StatusPagesTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The page's writes and reloads, as layers. */
export const flowEditorWriteLayers = [
	ValidateFlowGraph.layer,
	BacktestFlowGraph.layer,
	SaveFlow.layer,
	DeleteFlow.layer,
	RefreshFlowReads.layer,
	RefreshFlowChains.layer,
	RefreshFlowStatusPages.layer,
] as const
