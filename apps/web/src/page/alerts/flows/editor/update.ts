import {
	type AlertFlowGraph,
	type AlertFlowNodeKind,
	type AlertFlowPosition,
	alertFlowOutputPorts,
	isAlertFlowEntryKind,
} from "@maple/domain/alert-flows"
import * as Canvas from "@maple/views/service-map/xyflow/canvas"
import { rowToAlertRuleDocument } from "@maple/web-data/collections/alerts"
import { Array as Arr, Option, Result, Record as Rec, String as Str } from "effect"
import type { AppRoute } from "../../../../route"
import { type PageContext, PageOutMessage, type PageReturn } from "../../../contract"
import { FLOW_NOT_FOUND_CODE, flowHref, flowIdFromUrl } from "../shared/data"
import {
	addNode,
	addNodeAt,
	connect,
	EMPTY_GRAPH,
	moveNode,
	nodeOf,
	REFUSAL_TEXT,
	removeNode,
	renamePort,
	replaceNode,
	shiftDownstream,
	type StepAnchor,
	unsetProblems,
	wiredPorts,
	withoutUnset,
} from "../shared/graph"
import { graphFromRule, templateById } from "../shared/templates"
import { SHADOW_MODE } from "../shared/kinds"
import {
	CARD_SIZE,
	FetchChains,
	FetchFlow,
	FetchLastRun,
	FocusPicker,
	RunBacktest,
	FetchStatusPages,
	RunLayout,
	SaveFlow,
	ValidateGraph,
} from "./command"
import {
	bestPickerKind,
	fieldId,
	isGraphChanged,
	placedNodes,
	positionOf,
	sameGraph,
	saveBlock,
} from "./derive"
import { Message, type Model } from "./model"

type Return = PageReturn<Model, Message>
export type FlowEditorRoute = Extract<AppRoute, { readonly _tag: "AlertFlowNew" | "AlertFlow" }>

/** Card text is read here, so a fit never goes under this zoom: a tall flow pans instead. */
const READABLE_ZOOM = 0.9
/** A phone-width pane shows two cards side by side at this zoom, still readable. */
const NARROW_READABLE_ZOOM = 0.6
const NARROW_PANE = 640

const FLOW_FIT: Canvas.FitRequest = {
	padding: 0.12,
	minZoom: 0.35,
	maxZoom: 1,
	readableZoom: READABLE_ZOOM,
	holdReadable: true,
}

/** How the canvas frames the flow: legible cards, opening on the step the flow starts at. */
export const flowFit = (graph: AlertFlowGraph, pane: Canvas.Model["pane"]): Canvas.FitRequest => {
	const fit: Canvas.FitRequest =
		pane.width > 0 && pane.width < NARROW_PANE
			? { ...FLOW_FIT, readableZoom: NARROW_READABLE_ZOOM }
			: FLOW_FIT
	return Option.match(
		Arr.findFirst(graph.nodes, (node) => isAlertFlowEntryKind(node.kind)).pipe(
			Option.orElse(() => Arr.head(graph.nodes)),
		),
		{ onNone: () => fit, onSome: (first) => ({ ...fit, focusNodeId: first.id }) },
	)
}

/** The gap ELK leaves between one row of cards and the next. */
const ROW_GAP = 72

const NEW_NAME = "Untitled flow"

const initCanvas = () => Canvas.init({ minZoom: 0.25, maxZoom: 1.5, fitOnInit: Option.some(FLOW_FIT) })

/** A graph with nodes gets laid out and checked; an empty one waits for its first node. */
const graphCommands = (model: Model): Return["commands"] => {
	if (model.graph.nodes.length === 0) return []
	const validate =
		unsetProblems(model.graph).length === 0
			? [ValidateGraph({ seq: model.validationSeq, graph: model.graph })]
			: []
	return [RunLayout({ graph: model.graph, fit: true }), ...validate]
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
	picker: null,
	rules: null,
	destinations: null,
	chains: null,
	statusPages: null,
	failedLists: [],
	pendingSave: null,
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
	fieldText: {},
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

/** The draft is still what the Save in flight sent. */
const sameDraft = (model: Model, sent: Model["pendingSave"]): boolean =>
	sent !== null &&
	model.name === sent.name &&
	model.mode === sent.mode &&
	model.enabled === sent.enabled &&
	sameGraph(model.graph, sent.graph)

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
const DROP_GAP = 32

/** Rings of card-sized steps out from the centre: the centre first, then the 8 around it, and on. */
const DROP_OFFSETS: ReadonlyArray<readonly [number, number]> = Arr.flatMap(Arr.range(0, 4), (ring) =>
	ring === 0
		? [[0, 0] as const]
		: Arr.flatMap(Arr.range(-ring, ring), (dy) =>
				Arr.flatMap(Arr.range(-ring, ring), (dx) =>
					Math.max(Math.abs(dx), Math.abs(dy)) === ring ? [[dx, dy] as const] : [],
				),
			),
)

/** Where a step added with no anchor lands: the view's centre, or the nearest spot no card covers. */
const dropPoint = (model: Model) => {
	const { viewport, pane } = model.canvas
	return freeSpotNear(model, {
		x: Math.round((pane.width / 2 - viewport.x) / viewport.zoom - CARD_SIZE.width / 2),
		y: Math.round((pane.height / 2 - viewport.y) / viewport.zoom - CARD_SIZE.height / 2),
	})
}

/** `center`, or the nearest card-sized step out from it that no placed card covers. */
const freeSpotNear = (model: Model, center: { readonly x: number; readonly y: number }) => {
	const cards = Arr.map(placedNodes(model), ({ id, position }) => ({
		position,
		size: model.canvas.measured[id] ?? CARD_SIZE,
	}))
	const isFree = (point: { readonly x: number; readonly y: number }) =>
		!Arr.some(
			cards,
			({ position, size }) =>
				point.x < position.x + size.width + DROP_GAP &&
				point.x + CARD_SIZE.width + DROP_GAP > position.x &&
				point.y < position.y + size.height + DROP_GAP &&
				point.y + CARD_SIZE.height + DROP_GAP > position.y,
		)
	const candidates = Arr.map(DROP_OFFSETS, ([dx, dy]) => ({
		x: center.x + dx * (CARD_SIZE.width + DROP_GAP),
		y: center.y + dy * (CARD_SIZE.height + DROP_GAP),
	}))
	return Option.getOrElse(Arr.findFirst(candidates, isFree), () => center)
}

const deleted = (model: Model, nodeId: string): Return => {
	const next = edited(model, removeNode(model.graph, nodeId))
	return {
		...next,
		model: {
			...next.model,
			picker: null,
			selectedId: model.selectedId === nodeId ? null : model.selectedId,
		},
	}
}

/** Under the source card, fanned out by which of its outputs the step hangs from. */
const below = (model: Model, anchor: StepAnchor): AlertFlowPosition | undefined => {
	const source = nodeOf(model.graph, anchor.nodeId)
	if (source === undefined) return undefined
	const ports = alertFlowOutputPorts(source)
	const index = Option.getOrElse(
		Arr.findFirstIndex(ports, (port) => port === anchor.port),
		() => 0,
	)
	const sourceIndex = Option.getOrElse(
		Arr.findFirstIndex(model.graph.nodes, (node) => node.id === source.id),
		() => 0,
	)
	const from = positionOf(model, source, sourceIndex)
	const height = model.canvas.measured[source.id]?.height ?? CARD_SIZE.height
	return {
		x: Math.round(from.x + (index - (ports.length - 1) / 2) * (CARD_SIZE.width + 24)),
		y: Math.round(from.y + height + ROW_GAP),
	}
}

/** Pans down just enough that a card at `position` is in view; the zoom stays. */
const revealed = (canvas: Canvas.Model, position: AlertFlowPosition): Canvas.Model => {
	const { viewport, pane } = canvas
	const bottom = (position.y + CARD_SIZE.height) * viewport.zoom + viewport.y
	const over = bottom + 48 - pane.height
	return pane.height === 0 || over <= 0
		? canvas
		: { ...canvas, viewport: { ...viewport, y: viewport.y - over } }
}

/** Centres the camera on a card the pane does not show whole; one already in view stays put. */
const shown = (model: Model, nodeId: string): Canvas.Model => {
	const { viewport, pane } = model.canvas
	const placed = Arr.findFirst(placedNodes(model), (node) => node.id === nodeId)
	if (Option.isNone(placed) || pane.width === 0) return model.canvas
	const size = model.canvas.measured[nodeId] ?? CARD_SIZE
	const left = placed.value.position.x * viewport.zoom + viewport.x
	const top = placed.value.position.y * viewport.zoom + viewport.y
	const isWhole =
		left >= 0 &&
		top >= 0 &&
		left + size.width * viewport.zoom <= pane.width &&
		top + size.height * viewport.zoom <= pane.height
	return isWhole
		? model.canvas
		: {
				...model.canvas,
				viewport: {
					...viewport,
					x: pane.width / 2 - (placed.value.position.x + size.width / 2) * viewport.zoom,
					y: pane.height / 2 - (placed.value.position.y + size.height / 2) * viewport.zoom,
				},
			}
}

/**
 * A step picked for an anchor, wired in. Where the person has placed the cards it lands under its
 * source and pushes what follows down; otherwise the layout runs again and the camera stays.
 */
const addedAt = (model: Model, kind: AlertFlowNodeKind, anchor: StepAnchor): Return | undefined => {
	const source = nodeOf(model.graph, anchor.nodeId)
	const spot = below(model, anchor)
	if (source === undefined || spot === undefined) return undefined
	const target = anchor.before === null ? undefined : nodeOf(model.graph, anchor.before)
	const isPlaced = source.position !== undefined
	const pushed =
		isPlaced && target?.position !== undefined
			? shiftDownstream(model.graph, target.id, CARD_SIZE.height + ROW_GAP)
			: model.graph
	// Inserted on an edge it takes its target's place (the rest moves down); after an output, free space.
	const position = isPlaced ? (target?.position ?? freeSpotNear(model, spot)) : undefined
	const added = addNodeAt(pushed, kind, anchor, position)
	if (added === undefined) return undefined
	const next = edited(model, added.graph)
	const isLaidOut = Arr.every(added.graph.nodes, (node) => node.position !== undefined)
	return {
		model: {
			...next.model,
			selectedId: added.id,
			picker: null,
			// Until the layout answers, the card waits where it will roughly land.
			layout: { ...model.layout, [added.id]: position ?? spot },
			canvas: revealed(model.canvas, position ?? spot),
		},
		commands: [
			...(next.commands ?? []),
			...(isLaidOut ? [] : [RunLayout({ graph: added.graph, fit: false })]),
		],
	}
}

/** The selected step's first free output, so "Add step" carries on from where the person is. */
const anchorOfSelection = (model: Model): StepAnchor | null => {
	const node = model.selectedId === null ? undefined : nodeOf(model.graph, model.selectedId)
	if (node === undefined) return null
	const wired = wiredPorts(model.graph)
	return Option.getOrNull(
		Option.map(
			Arr.findFirst(alertFlowOutputPorts(node), (port) => !wired.has(`${node.id}.${port}`)),
			(port) => ({ nodeId: node.id, port, before: null }),
		),
	)
}

const openedPicker = (model: Model, anchor: StepAnchor | null): Return =>
	model.overlay !== "edit"
		? { model }
		: { model: { ...model, picker: { anchor, query: "" }, notice: null }, commands: [FocusPicker()] }

const pickedKind = (model: Model, kind: AlertFlowNodeKind): Return => {
	const anchor = model.picker?.anchor ?? null
	const wiredIn = anchor === null ? undefined : addedAt(model, kind, anchor)
	if (wiredIn !== undefined) return wiredIn
	const point = dropPoint(model)
	// Pinned only beside cards that are all pinned: otherwise the layout places it clear of the rest,
	// and a pinned card it cannot move would land on what the layout lays out.
	const isAllPinned = Arr.every(model.graph.nodes, (node) => node.position !== undefined)
	const added = addNode(model.graph, kind, isAllPinned ? point : undefined)
	const next = edited(model, added.graph)
	return {
		...next,
		model: {
			...next.model,
			selectedId: added.id,
			picker: null,
			layout: isAllPinned ? next.model.layout : { ...next.model.layout, [added.id]: point },
		},
		commands: [
			...(next.commands ?? []),
			...(isAllPinned ? [] : [RunLayout({ graph: added.graph, fit: false })]),
		],
	}
}

const withoutNodeErrors = (errors: Model["fieldErrors"], nodeId: string) =>
	Rec.filter(errors, (_message, key) => !Str.startsWith(`${nodeId}.`)(key))

const withFailed = (lists: Model["failedLists"], list: Model["failedLists"][number]): Model["failedLists"] =>
	Arr.contains(lists, list) ? lists : Arr.append(lists, list)

/** Typed text belongs to the step it was typed into: another selection reads the graph again. */
export const update = (model: Model, message: Message, context: PageContext): Return => {
	const next = updateMessage(model, message, context)
	return next.model.selectedId === model.selectedId || Rec.isEmptyRecord(next.model.fieldText)
		? next
		: { ...next, model: { ...next.model, fieldText: {} } }
}

const updateMessage = (model: Model, message: Message, context: PageContext): Return =>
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
		CompletedFetchChains: ({ result }) =>
			Result.match(result, {
				onSuccess: (chains): Return => ({
					model: {
						...model,
						chains,
						failedLists: Arr.filter(model.failedLists, (l) => l !== "chains"),
					},
				}),
				onFailure: (): Return => ({
					model: { ...model, failedLists: withFailed(model.failedLists, "chains") },
				}),
			}),
		CompletedFetchStatusPages: ({ result }) =>
			Result.match(result, {
				onSuccess: (statusPages): Return => ({
					model: {
						...model,
						statusPages,
						failedLists: Arr.filter(model.failedLists, (l) => l !== "statusPages"),
					},
				}),
				onFailure: (): Return => ({
					model: { ...model, failedLists: withFailed(model.failedLists, "statusPages") },
				}),
			}),
		ClickedRetryList: ({ list }) => ({
			model: { ...model, failedLists: Arr.filter(model.failedLists, (l) => l !== list) },
			commands:
				list === "chains"
					? [FetchChains()]
					: list === "statusPages"
						? [FetchStatusPages()]
						: model.editingId === null
							? []
							: [FetchLastRun({ flowId: model.editingId })],
		}),
		CompletedLayout: ({ positions, fit }) => {
			// A layout that failed answers nothing: the cards keep the places they had.
			if (Rec.isEmptyRecord(positions)) return { model }
			const next: Model = { ...model, layout: { ...model.layout, ...positions } }
			// A step just added keeps the camera, unless the new layout moved it out of view.
			if (!fit)
				return {
					model:
						next.selectedId === null ? next : { ...next, canvas: shown(next, next.selectedId) },
				}
			return {
				model: {
					...next,
					canvas: Canvas.requestFit(
						next.canvas,
						Canvas.placed(next.canvas, placedNodes(next)),
						flowFit(next.graph, next.canvas.pane),
					),
				},
			}
		},
		GotCanvasMessage: ({ message: canvas }) => canvasMessage(model, canvas),
		// From the outline or a problem's link the step may be off screen: the camera goes to it.
		ClickedNode: ({ nodeId }) => ({
			model: { ...model, selectedId: nodeId, picker: null, canvas: shown(model, nodeId) },
		}),
		ClickedPane: () => ({ model: { ...model, selectedId: null, picker: null } }),
		ClickedAddStep: () => openedPicker(model, anchorOfSelection(model)),
		ClickedAddAt: ({ anchor }) => openedPicker(model, anchor),
		ChangedPickerQuery: ({ value }) => ({
			model: model.picker === null ? model : { ...model, picker: { ...model.picker, query: value } },
		}),
		SubmittedPicker: () =>
			Option.match(model.picker === null ? Option.none() : bestPickerKind(model.picker), {
				onNone: (): Return => ({ model }),
				onSome: (kind) => pickedKind(model, kind),
			}),
		ClosedPicker: () => ({ model: { ...model, picker: null } }),
		CompletedFocusPicker: () => ({ model }),
		ClickedAddNode: ({ kind }) => pickedKind(model, kind),
		ClickedTemplate: ({ templateId }) => {
			const template = templateById(templateId)
			if (template === undefined || model.graph.nodes.length > 0) return { model }
			const seeded = edited(
				{ ...model, name: model.name === NEW_NAME ? template.name : model.name, picker: null },
				template.graph,
			)
			return {
				model: seeded.model,
				commands: [RunLayout({ graph: template.graph, fit: true }), ...(seeded.commands ?? [])],
			}
		},
		ClickedDeleteNode: ({ nodeId }) => deleted(model, nodeId),
		PressedCanvasKey: ({ key }) => {
			switch (key) {
				case "Delete":
				case "Backspace":
					return model.selectedId !== null && model.overlay === "edit"
						? deleted(model, model.selectedId)
						: { model }
				case "n":
				case "N":
					return openedPicker(model, anchorOfSelection(model))
				case "Escape":
					return {
						model: {
							...model,
							picker: null,
							selectedId: model.picker === null ? null : model.selectedId,
						},
					}
				case "1":
					return canvasMessage(model, Canvas.Message.ClickedFitView())
				case "0":
					return {
						model: {
							...model,
							canvas: Canvas.requestFit(
								model.canvas,
								Canvas.placed(model.canvas, placedNodes(model)),
								flowFit(model.graph, model.canvas.pane),
							),
						},
					}
				case "+":
				case "=":
					return canvasMessage(model, Canvas.Message.ClickedZoomIn())
				case "-":
					return canvasMessage(model, Canvas.Message.ClickedZoomOut())
				default:
					return { model }
			}
		},
		EditedNode: ({ node }) => {
			const next = edited(model, replaceNode(model.graph, node))
			// Another control rewrote the step (a gate's type, an operator): its boxes read it again.
			const prefix = fieldId(node.id, "")
			return {
				...next,
				model: {
					...next.model,
					fieldErrors: withoutNodeErrors(model.fieldErrors, node.id),
					fieldText: Rec.filter(model.fieldText, (_, id) => !Str.startsWith(prefix)(id)),
				},
			}
		},
		TypedField: ({ id, text, outcome }) => {
			const typed = { ...model, fieldText: { ...model.fieldText, [id]: text } }
			switch (outcome._tag) {
				case "Edit": {
					// The edit drops the step's typed text; this box keeps what was typed into it.
					const next = update(typed, Message.EditedNode({ node: outcome.node }), context)
					return {
						...next,
						model: { ...next.model, fieldText: { ...next.model.fieldText, [id]: text } },
					}
				}
				case "Invalid":
					return update(
						typed,
						Message.EnteredInvalidField({ key: outcome.key, message: outcome.message }),
						context,
					)
				case "Rename":
					return update(
						typed,
						Message.RenamedBranchPath({ from: outcome.from, to: outcome.to, node: outcome.node }),
						context,
					)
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
						model: { ...model, overlay, picker: null, backtestState: "loading" },
						commands: [
							RunBacktest({ seq: model.validationSeq, graph: withoutUnset(model.graph) }),
						],
					}
				: { model: { ...model, overlay, picker: overlay === "edit" ? model.picker : null } },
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
		CompletedFetchLastRun: ({ result }) =>
			Result.match(result, {
				onSuccess: (runs): Return => ({
					model: {
						...model,
						isLastRunLoaded: true,
						lastRun: Option.getOrNull(Arr.head(runs)),
						failedLists: Arr.filter(model.failedLists, (l) => l !== "lastRun"),
					},
				}),
				onFailure: (): Return => ({
					model: { ...model, failedLists: withFailed(model.failedLists, "lastRun") },
				}),
			}),
		ClickedSave: () =>
			saveBlock(model) !== null
				? { model }
				: {
						model: {
							...model,
							isSaving: true,
							saveFailure: null,
							pendingSave: {
								name: model.name,
								mode: model.mode,
								enabled: model.enabled,
								graph: model.graph,
							},
						},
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
					// Edits made while the save was out stay on top of the saved flow, to save next.
					const editedSince = !sameDraft(model, model.pendingSave)
					const next = editedSince
						? {
								...model,
								load: "Ready" as const,
								saved: flow,
								isSaving: false,
								pendingSave: null,
							}
						: { ...fromSaved(model, flow), isSaving: false, pendingSave: null }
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
					model: { ...model, isSaving: false, pendingSave: null, saveFailure: failure },
				}),
			}),
		ClickedFitView: () => canvasMessage(model, Canvas.Message.ClickedFitView()),
	})
