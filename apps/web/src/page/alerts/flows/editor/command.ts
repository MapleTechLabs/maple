import { AlertFlowGraph, AlertFlowMode } from "@maple/domain/alert-flows"
import { AlertFlowId } from "@maple/domain/http"
import { layoutTopDown } from "@maple/views/service-map/xyflow/layout"
import { Array as Arr, Duration, Effect, Schema } from "effect"
import { Command, Dom } from "foldkit"
import { listEscalationChains } from "../../shared/escalation-chains"
import {
	listFlowRuns,
	backtestFlowGraph,
	listStatusPageTargets,
	retrieveFlow,
	saveFlow,
	validateFlowGraphRemote,
} from "../shared/data"
import { parseEdge } from "@maple/alerting-core/flows"
import { Message } from "./model"

/** The size ELK lays a card out at: a card is about this big before it is measured. */
export const CARD_SIZE = { width: 240, height: 104 }

/** The inspector is drawn twice (the side panel, and under the canvas below lg); one shows. */
export type InspectorSlot = "side" | "below"

export const pickerSearchId = (slot: InspectorSlot): string => `alert-flow-step-search-${slot}`

/** Puts the caret in the step picker's search as it opens, so typing filters at once. */
export const FocusPicker = Command.define("FocusAlertFlowStepPicker", {
	messages: [Message.CompletedFocusPicker],
	// Focusing the hidden copy does nothing, so asking both leaves the caret in the shown one.
	execute: Dom.focus(`#${pickerSearchId("below")}`).pipe(
		Effect.ignore,
		Effect.andThen(Dom.focus(`#${pickerSearchId("side")}`)),
		Effect.ignore,
		Effect.as(Message.CompletedFocusPicker()),
	),
})

/** How long the editor waits after an edit before asking the API to validate. */
export const VALIDATE_PAUSE = Duration.millis(400)

export const FetchFlow = Command.define("FetchAlertFlowForEditor", {
	args: { flowId: AlertFlowId },
	messages: [Message.CompletedFetchFlow],
	execute: ({ flowId }) =>
		retrieveFlow(flowId).pipe(
			Effect.result,
			Effect.map((result) => Message.CompletedFetchFlow({ result })),
		),
})

export const FetchChains = Command.define("FetchAlertFlowEditorChains", {
	messages: [Message.CompletedFetchChains],
	execute: listEscalationChains.pipe(
		Effect.result,
		Effect.map((result) => Message.CompletedFetchChains({ result })),
	),
})

export const FetchStatusPages = Command.define("FetchAlertFlowEditorStatusPages", {
	messages: [Message.CompletedFetchStatusPages],
	execute: listStatusPageTargets.pipe(
		Effect.result,
		Effect.map((result) => Message.CompletedFetchStatusPages({ result })),
	),
})

/** ELK over every node, top to bottom; a failed layout leaves the fallback grid. */
export const RunLayout = Command.define("LayoutAlertFlowGraph", {
	args: { graph: AlertFlowGraph, fit: Schema.Boolean },
	messages: [Message.CompletedLayout],
	execute: ({ graph, fit }) =>
		layoutTopDown(
			Arr.map(graph.nodes, (node) => ({ id: node.id, ...CARD_SIZE })),
			Arr.map(graph.edges, (edge) => {
				const parsed = parseEdge(edge)
				return { source: parsed.from, target: parsed.to }
			}),
		).pipe(
			Effect.orElseSucceed(() => ({})),
			Effect.map((positions) => Message.CompletedLayout({ positions, fit })),
		),
})

/** Waits out a pause in editing, then validates; `seq` lets the page drop a stale answer. */
export const ValidateGraph = Command.define("ValidateAlertFlowGraph", {
	args: { seq: Schema.Number, graph: AlertFlowGraph },
	messages: [Message.CompletedValidate],
	execute: ({ seq, graph }) =>
		Effect.sleep(VALIDATE_PAUSE).pipe(
			Effect.andThen(validateFlowGraphRemote(graph)),
			Effect.result,
			Effect.map((result) => Message.CompletedValidate({ seq, result })),
		),
})

/** Replays the last 7 days of the graph's rule checks; `seq` drops an answer for an older graph. */
export const RunBacktest = Command.define("BacktestAlertFlowGraph", {
	args: { seq: Schema.Number, graph: AlertFlowGraph },
	messages: [Message.CompletedBacktest],
	execute: ({ seq, graph }) =>
		backtestFlowGraph(graph).pipe(
			Effect.result,
			Effect.map((result) => Message.CompletedBacktest({ seq, result })),
		),
})

export const FetchLastRun = Command.define("FetchAlertFlowLastRun", {
	args: { flowId: AlertFlowId },
	messages: [Message.CompletedFetchLastRun],
	execute: ({ flowId }) =>
		listFlowRuns(flowId, 1).pipe(
			Effect.result,
			Effect.map((result) => Message.CompletedFetchLastRun({ result })),
		),
})

export const SaveFlow = Command.define("SaveAlertFlow", {
	args: {
		editingId: Schema.NullOr(AlertFlowId),
		name: Schema.String,
		mode: AlertFlowMode,
		enabled: Schema.Boolean,
		graph: AlertFlowGraph,
		isGraphChanged: Schema.Boolean,
	},
	messages: [Message.CompletedSave],
	execute: ({ editingId, isGraphChanged, ...draft }) =>
		saveFlow(editingId, draft, isGraphChanged).pipe(
			Effect.result,
			Effect.map((result) => Message.CompletedSave({ result })),
		),
})
