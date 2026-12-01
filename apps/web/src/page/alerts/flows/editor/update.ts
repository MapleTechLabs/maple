import type { AlertFlowGraph } from "@maple/domain/alert-flows"
import * as Canvas from "@maple/views/service-map/xyflow/canvas"
import { rowToAlertRuleDocument } from "@maple/web-data/collections/alerts"
import { Array as Arr, Option, Result, Record as Rec, String as Str } from "effect"
import type { AppRoute } from "../../../../route"
import { type PageContext, PageOutMessage, type PageReturn } from "../../../contract"
import { FLOW_NOT_FOUND_CODE, flowHref, flowIdFromUrl } from "../shared/data"
import {
	addNode,
	connect,
	EMPTY_GRAPH,
	moveNode,
	REFUSAL_TEXT,
	removeNode,
	renamePort,
	replaceNode,
	unsetProblems,
	withoutUnset,
} from "../shared/graph"
import { graphFromRule, templateById } from "../shared/templates"
import { SHADOW_MODE } from "../shared/kinds"
import {
	FetchChains,
	FetchFlow,
	FetchLastRun,
	RunBacktest,
	FetchStatusPages,
	RunLayout,
	SaveFlow,
	ValidateGraph,
} from "./command"
import { isGraphChanged, placedNodes, saveBlock } from "./derive"
import { Message, type Model } from "./model"

type Return = PageReturn<Model, Message>
export type FlowEditorRoute = Extract<AppRoute, { readonly _tag: "AlertFlowNew" | "AlertFlow" }>

/** How the canvas frames the flow: legible cards, panning past a large flow. */
export const FLOW_FIT: Canvas.FitRequest = { padding: 0.08, minZoom: 0.35, maxZoom: 1 }

const NEW_NAME = "Untitled flow"

const initCanvas = () => Canvas.init({ minZoom: 0.25, maxZoom: 1.5, fitOnInit: Option.some(FLOW_FIT) })

/** A graph with nodes gets laid out and checked; an empty one waits for its first node. */
const graphCommands = (model: Model): Return["commands"] => {
	if (model.graph.nodes.length === 0) return []
	const validate =
		unsetProblems(model.graph).length === 0
			? [ValidateGraph({ seq: model.validationSeq, graph: model.graph })]
			: []
	return [RunLayout({ graph: model.graph }), ...validate]
}

const base = (route: FlowEditorRoute): Model => ({
	editingId: null,
	search: route._tag === "AlertFlowNew" ? route.search : {},
	load: "Ready",
	loadFailure: null,
	saved: null,
	name: NEW_NAME,
	isRenaming: false,
	mode: SHADOW_MODE,
	enabled: true,
	graph: EMPTY_GRAPH,
	layout: {},
	isSeedPending: false,
	canvas: initCanvas(),
	selectedId: null,
	rules: null,
	destinations: null,
	chains: null,
	statusPages: null,
	validationSeq: 0,
	remote: null,
	overlay: "edit",
	lastRun: null,
	isLastRunLoaded: false,
	backtest: null,
	backtestSeq: null,
	backtestState: "idle",
	isSaving: false,
	saveFailure: null,
	notice: null,
	fieldErrors: {},
})

export const init = (route: FlowEditorRoute, _context: PageContext): Return => {
	const model = base(route)
	const lists = [FetchChains(), FetchStatusPages()]
	if (route._tag === "AlertFlow")
		return Option.match(flowIdFromUrl(route.flowId), {
			onNone: (): Return => ({ model: { ...model, load: "Missing" } }),
			onSome: (flowId): Return => ({
				model: { ...model, editingId: flowId, load: "Loading" },
				commands: [FetchFlow({ flowId }), FetchLastRun({ flowId }), ...lists],
			}),
		})
	const template = templateById(route.search.template ?? "")
	if (route.search.fromRule !== undefined)
		return { model: { ...model, isSeedPending: true }, commands: lists }
	const seeded: Model =
		template === undefined ? model : { ...model, name: template.name, graph: template.graph }
	return { model: seeded, commands: [...lists, ...(graphCommands(seeded) ?? [])] }
}

/** A graph edit: the API's last answer no longer describes it, so ask again after a pause. */
const edited = (model: Model, graph: AlertFlowGraph): Return => {
	const next: Model = { ...model, graph, validationSeq: model.validationSeq + 1, notice: null }
	const isComplete = graph.nodes.length > 0 && unsetProblems(graph).length === 0
	return {
		model: next,
		commands: isComplete ? [ValidateGraph({ seq: next.validationSeq, graph: withoutUnset(graph) })] : [],
	}
}

const fromSaved = (model: Model, flow: NonNullable<Model["saved"]>): Model => ({
	...model,
	load: "Ready",
	loadFailure: null,
	saved: flow,
	name: flow.name,
	mode: flow.mode,
	enabled: flow.enabled,
	graph: flow.graph,
})

const canvasMessage = (model: Model, message: Canvas.Message): Return => {
	switch (message._tag) {
		case "DraggedNode":
		case "EndedNodeDrag":
			// Moving a node changes no decision, so it is not revalidated.
			return { model: { ...model, graph: moveNode(model.graph, message.id, message.position) } }
		case "ConnectedNodes": {
			const result = connect(model.graph, message.source, message.sourceHandle, message.target)
			return result._tag === "Connected"
				? edited(model, result.graph)
				: { model: { ...model, notice: REFUSAL_TEXT[result.reason] } }
		}
		default: {
			const canvas = Canvas.update(model.canvas, message, placedNodes(model))
			// After the first fit the cards re-measure, so handles sit where the fitted zoom draws them.
			return {
				model: {
					...model,
					canvas: canvas.fitsApplied > model.canvas.fitsApplied ? Canvas.remeasure(canvas) : canvas,
				},
			}
		}
	}
}

/** The middle of the visible pane in flow space, nudged per node so new cards do not stack. */
const dropPoint = (model: Model) => {
	const { viewport, pane } = model.canvas
	const nudge = (model.graph.nodes.length % 5) * 24
	return {
		x: Math.round((pane.width / 2 - viewport.x) / viewport.zoom - 112 + nudge),
		y: Math.round((pane.height / 2 - viewport.y) / viewport.zoom - 52 + nudge),
	}
}

const deleted = (model: Model, nodeId: string): Return => {
	const next = edited(model, removeNode(model.graph, nodeId))
	return {
		...next,
		model: { ...next.model, selectedId: model.selectedId === nodeId ? null : model.selectedId },
	}
}

const withoutNodeErrors = (errors: Model["fieldErrors"], nodeId: string) =>
	Rec.filter(errors, (_message, key) => !Str.startsWith(`${nodeId}.`)(key))

export const update = (model: Model, message: Message, context: PageContext): Return =>
	Message.match<Return>(message, {
		CompletedFetchFlow: ({ result }) =>
			Result.match(result, {
				onSuccess: (flow): Return => {
					const next = fromSaved(model, flow)
					return { model: next, commands: graphCommands(next) }
				},
				onFailure: (failure): Return => ({
					model: {
						...model,
						load: failure.code === FLOW_NOT_FOUND_CODE ? "Missing" : "Failed",
						loadFailure: failure,
					},
				}),
			}),
		ClickedRetry: () =>
			model.editingId === null
				? { model }
				: {
						model: { ...model, load: "Loading" },
						commands: [FetchFlow({ flowId: model.editingId })],
					},
		UpdatedRules: ({ orgId, rows }) => {
			if (orgId !== context.orgId) return { model }
			const next: Model = { ...model, rules: rows }
			if (!model.isSeedPending) return { model: next }
			const rule = Option.flatMap(
				Arr.findFirst(rows, (row) => row.id === model.search.fromRule),
				(row) => rowToAlertRuleDocument(row, new Map()),
			)
			const seeded: Model = Option.match(rule, {
				onNone: () => ({ ...next, isSeedPending: false }),
				onSome: (document) => ({
					...next,
					isSeedPending: false,
					name: `${document.name} flow`,
					graph: graphFromRule(document),
				}),
			})
			return { model: seeded, commands: graphCommands(seeded) }
		},
		UpdatedDestinations: ({ orgId, rows }) =>
			orgId === context.orgId ? { model: { ...model, destinations: rows } } : { model },
		CompletedFetchChains: ({ result }) => ({
			model: { ...model, chains: Result.getOrElse(result, () => []) },
		}),
		CompletedFetchStatusPages: ({ result }) => ({
			model: { ...model, statusPages: Result.getOrElse(result, () => []) },
		}),
		CompletedLayout: ({ positions }) => {
			const next: Model = { ...model, layout: positions }
			return {
				model: {
					...next,
					canvas: Canvas.requestFit(
						next.canvas,
						Canvas.placed(next.canvas, placedNodes(next)),
						FLOW_FIT,
					),
				},
			}
		},
		GotCanvasMessage: ({ message: canvas }) => canvasMessage(model, canvas),
		ClickedNode: ({ nodeId }) => ({ model: { ...model, selectedId: nodeId } }),
		ClickedPane: () => ({ model: { ...model, selectedId: null } }),
		ClickedAddNode: ({ kind }) => {
			const added = addNode(model.graph, kind, dropPoint(model))
			const next = edited(model, added.graph)
			return { ...next, model: { ...next.model, selectedId: added.id } }
		},
		ClickedDeleteNode: ({ nodeId }) => deleted(model, nodeId),
		PressedCanvasKey: ({ key }) =>
			(key === "Delete" || key === "Backspace") && model.selectedId !== null && model.overlay === "edit"
				? deleted(model, model.selectedId)
				: { model },
		EditedNode: ({ node }) => {
			const next = edited(model, replaceNode(model.graph, node))
			return {
				...next,
				model: { ...next.model, fieldErrors: withoutNodeErrors(model.fieldErrors, node.id) },
			}
		},
		EnteredInvalidField: ({ key, message: text }) => ({
			model: { ...model, fieldErrors: { ...model.fieldErrors, [key]: text } },
		}),
		RenamedBranchPath: ({ from, to, node }) =>
			edited(model, replaceNode(renamePort(model.graph, node.id, from, to), node)),
		ClickedRename: () => ({ model: { ...model, isRenaming: true } }),
		ChangedName: ({ value }) => ({ model: { ...model, name: value } }),
		FinishedRename: () => ({
			model: {
				...model,
				isRenaming: false,
				name: Str.trim(model.name) === "" ? NEW_NAME : Str.trim(model.name),
			},
		}),
		ChangedMode: ({ mode }) => ({ model: { ...model, mode } }),
		ToggledEnabled: () => ({ model: { ...model, enabled: !model.enabled } }),
		ChangedOverlay: ({ overlay }) =>
			overlay === "backtest" && model.backtestSeq !== model.validationSeq
				? {
						model: { ...model, overlay, backtestState: "loading" },
						commands: [
							RunBacktest({ seq: model.validationSeq, graph: withoutUnset(model.graph) }),
						],
					}
				: { model: { ...model, overlay } },
		CompletedBacktest: ({ seq, result }) =>
			seq !== model.validationSeq
				? { model }
				: Result.match(result, {
						onSuccess: (backtest): Return => ({
							model: { ...model, backtest, backtestSeq: seq, backtestState: "idle" },
						}),
						onFailure: (): Return => ({ model: { ...model, backtestState: "failed" } }),
					}),
		CompletedValidate: ({ seq, result }) =>
			seq !== model.validationSeq
				? { model }
				: Result.match(result, {
						onSuccess: (validation): Return => ({
							model: { ...model, remote: { seq, result: validation } },
						}),
						// Unanswered, the local checks stand in; save validates again anyway.
						onFailure: (): Return => ({ model }),
					}),
		CompletedFetchLastRun: ({ result }) => ({
			model: {
				...model,
				isLastRunLoaded: true,
				lastRun: Option.getOrNull(Arr.head(Result.getOrElse(result, () => []))),
			},
		}),
		ClickedSave: () =>
			saveBlock(model) !== null
				? { model }
				: {
						model: { ...model, isSaving: true, saveFailure: null },
						commands: [
							SaveFlow({
								editingId: model.editingId,
								name: Str.trim(model.name),
								mode: model.mode,
								enabled: model.enabled,
								graph: withoutUnset(model.graph),
								isGraphChanged: isGraphChanged(model),
							}),
						],
					},
		CompletedSave: ({ result }) =>
			Result.match(result, {
				onSuccess: (flow): Return => {
					const next = { ...fromSaved(model, flow), isSaving: false }
					if (model.editingId === null)
						return {
							model: next,
							outMessage: PageOutMessage.RequestedNavigation({
								url: flowHref(flow.id),
								isReplace: true,
								toast: {
									type: "success",
									title: "Alert flow created",
									description:
										flow.mode !== "live"
											? "It records what it would send until you switch it live."
											: "",
								},
							}),
						}
					return {
						model: next,
						outMessage: PageOutMessage.RequestedToast({
							type: "success",
							title: `Saved ${flow.name}`,
							description:
								flow.version === model.saved?.version
									? ""
									: `Now on version ${flow.version}.`,
						}),
					}
				},
				onFailure: (failure): Return => ({
					model: { ...model, isSaving: false, saveFailure: failure },
				}),
			}),
		ClickedFitView: () => canvasMessage(model, Canvas.Message.ClickedFitView()),
	})
