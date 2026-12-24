/** The alert flow editor's init and update: graph edits, the picker, the canvas, checks and the save. */
import {
	type AlertFlowGraph,
	type AlertFlowNodeKind,
	type AlertFlowPosition,
	alertFlowOutputPorts,
	isAlertFlowEntryKind,
} from "@maple/domain/alert-flows"
import * as Canvas from "@maple/views/service-map/xyflow/canvas"
import { rowToAlertRuleDocument } from "@maple/web-data/collections/alerts"
import { Number as Num, Array as Arr, Option, Record as Rec, String as Str } from "effect"
import { FLOW_NOT_FOUND_CODE, flowHref, flowsHref } from "../../model/flows/data"
import {
	bestPickerKind,
	fieldId,
	isGraphChanged,
	placedNodes,
	positionOf,
	saveBlock,
} from "../../model/flows/editor-derive"
import {
	addNode,
	addNodeAt,
	connect,
	EMPTY_GRAPH,
	isGraphComplete,
	moveNode,
	nodeOf,
	REFUSAL_TEXT,
	removeNode,
	renamePort,
	replaceNode,
	shiftDownstream,
	type StepAnchor,
	wiredPorts,
	withoutUnset,
} from "../../model/flows/graph"
import { SHADOW_MODE } from "../../model/flows/kinds"
import { graphFromRule, templateById } from "../../model/flows/templates"
import { CloseRailSheet, LeavePage, Navigate, ShowToast } from "../../../../app-requests"
import { type FlowEditorDef, isUnavailable, mayEditOf, rowsOf, sameDraft, stateOf } from "./def"
import {
	BacktestFlowGraph,
	DeleteFlow,
	CARD_SIZE,
	FocusStepSearch,
	RefreshFlowChains,
	RefreshFlowReads,
	RefreshFlowStatusPages,
	RunFlowLayout,
	SaveFlow,
	ValidateFlowGraph,
} from "./messages"
import { type FlowEditorModel, NEW_NAME } from "./model"

type Impl = Parameters<typeof FlowEditorDef.make>[0]
type Handlers = Extract<Impl["update"], { readonly ClickedPane: unknown }>
type $Step = Parameters<Handlers["ClickedPane"]>[0]

type FlowCommand =
	| ReturnType<typeof RunFlowLayout.make>
	| ReturnType<typeof ValidateFlowGraph.make>
	| ReturnType<typeof BacktestFlowGraph.make>
	| ReturnType<typeof SaveFlow.make>
	| ReturnType<typeof DeleteFlow.make>
	| ReturnType<typeof FocusStepSearch.make>
	| ReturnType<typeof RefreshFlowReads.make>
	| ReturnType<typeof RefreshFlowChains.make>
	| ReturnType<typeof RefreshFlowStatusPages.make>
	| ReturnType<typeof Navigate.make>
	| ReturnType<typeof ShowToast.make>
	| ReturnType<typeof LeavePage.make>
	| ReturnType<typeof CloseRailSheet.make>

/** A Model and the Commands that go with it, as the Foldkit editor's update returned them. */
export type Step = Readonly<{ model: FlowEditorModel; commands: ReadonlyArray<FlowCommand> }>

const only = (model: FlowEditorModel): Step => ({ model, commands: [] })

/** Below `lg` the inspector is the right rail's sheet: closing the inspector closes it too. */
const closeSheetOf = ($: $Step): ReadonlyArray<ReturnType<typeof CloseRailSheet.make>> =>
	$.props.openRail === "right" ? [CloseRailSheet.make({})] : []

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

/** A new, empty flow in Shadow mode; an edited flow opens once its read answers. */
export const ENTRY_MODEL: FlowEditorModel = {
	saved: null,
	isOpened: true,
	isSeedPending: false,
	isSeedLate: false,
	name: NEW_NAME,
	isRenaming: false,
	mode: SHADOW_MODE,
	enabled: true,
	graph: EMPTY_GRAPH,
	layout: {},
	canvas: Canvas.init({ minZoom: 0.25, maxZoom: 1.5, fitOnInit: Option.some(FLOW_FIT) }),
	selectedId: null,
	picker: null,
	isInspectorOpen: false,
	pendingSave: null,
	validationSeq: 0,
	remote: null,
	overlay: "edit",
	backtest: null,
	backtestSeq: null,
	backtestState: "idle",
	isSaving: false,
	saveFailure: null,
	notice: null,
	fieldErrors: {},
	fieldText: {},
	brokenLogos: [],
	isDeleteOpen: false,
	isDeleting: false,
	deleteFailure: null,
	isLeaveOpen: false,
	pendingLeaveUrl: null,
}

/** A graph with nodes gets laid out and checked; an empty one waits for its first node. */
export const graphCommands = (model: FlowEditorModel): ReadonlyArray<FlowCommand> => {
	if (model.graph.nodes.length === 0) return []
	const validate = isGraphComplete(model.graph)
		? [ValidateFlowGraph.make({ seq: model.validationSeq, graph: model.graph })]
		: []
	return [RunFlowLayout.make({ graph: model.graph, fit: true }), ...validate]
}

/** The Model a route opens on: an edited flow waits for its read, a `fromRule` seed for the rules. */
export const openingModel = (
	props: Readonly<{
		flowId: string | null
		search: { readonly template?: string | undefined; readonly fromRule?: string | undefined }
	}>,
): FlowEditorModel => {
	if (props.flowId !== null) return { ...ENTRY_MODEL, isOpened: false }
	if (props.search.fromRule !== undefined) return { ...ENTRY_MODEL, isSeedPending: true }
	const template = templateById(props.search.template ?? "")
	return template === undefined
		? ENTRY_MODEL
		: { ...ENTRY_MODEL, name: template.name, graph: template.graph }
}

/** Asks for the graph's backtest; one with a step still to fill in has no checks to replay. */
const replayed = (model: FlowEditorModel): Step =>
	isGraphComplete(model.graph)
		? {
				model: { ...model, backtestState: "loading" },
				commands: [
					BacktestFlowGraph.make({ seq: model.validationSeq, graph: withoutUnset(model.graph) }),
				],
			}
		: only({ ...model, backtestState: "idle" })

/** A graph edit: the API's last answer no longer describes it, so ask again after a pause. */
const edited = (model: FlowEditorModel, graph: AlertFlowGraph): Step => {
	const isComplete = isGraphComplete(graph)
	const next: FlowEditorModel = {
		...model,
		graph,
		validationSeq: Num.increment(model.validationSeq),
		notice: null,
	}
	const replay = model.overlay === "backtest" ? replayed(next) : only(next)
	return {
		model: replay.model,
		commands: isComplete
			? [
					ValidateFlowGraph.make({ seq: next.validationSeq, graph: withoutUnset(graph) }),
					...replay.commands,
				]
			: [],
	}
}

/** The draft opened from a read or saved flow. */
export const openedFrom = (
	model: FlowEditorModel,
	flow: NonNullable<FlowEditorModel["saved"]>,
): FlowEditorModel => ({
	...model,
	isOpened: true,
	saved: flow,
	name: flow.name,
	mode: flow.mode,
	enabled: flow.enabled,
	graph: flow.graph,
})

const canvasMessage = (model: FlowEditorModel, message: Canvas.Message, mayEdit: boolean): Step => {
	switch (message._tag) {
		case "DraggedNode":
		case "EndedNodeDrag":
			// Moving a node changes no decision, so it is not revalidated.
			return only(
				mayEdit ? { ...model, graph: moveNode(model.graph, message.id, message.position) } : model,
			)
		case "ConnectedNodes": {
			if (!mayEdit) return only(model)
			const result = connect(model.graph, message.source, message.sourceHandle, message.target)
			return result._tag === "Connected"
				? edited(model, result.graph)
				: only({ ...model, notice: REFUSAL_TEXT[result.reason] })
		}
		default: {
			const canvas = Canvas.update(model.canvas, message, placedNodes(model))
			// After the first fit the cards re-measure, so handles sit where the fitted zoom draws them.
			return only({
				...model,
				canvas: canvas.fitsApplied > model.canvas.fitsApplied ? Canvas.remeasure(canvas) : canvas,
			})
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
					Num.ReducerMax.combine(Math.abs(dx), Math.abs(dy)) === ring ? [[dx, dy] as const] : [],
				),
			),
)

/** `center`, or the nearest card-sized step out from it that no placed card covers. */
const freeSpotNear = (model: FlowEditorModel, center: { readonly x: number; readonly y: number }) => {
	const cards = Arr.map(placedNodes(model), ({ id, position }) => ({
		position,
		size: model.canvas.measured[id] ?? CARD_SIZE,
	}))
	const isFree = (point: { readonly x: number; readonly y: number }) =>
		!Arr.some(
			cards,
			({ position, size }) =>
				point.x < Num.sum(Num.sum(position.x, size.width), DROP_GAP) &&
				Num.sum(Num.sum(point.x, CARD_SIZE.width), DROP_GAP) > position.x &&
				point.y < Num.sum(Num.sum(position.y, size.height), DROP_GAP) &&
				Num.sum(Num.sum(point.y, CARD_SIZE.height), DROP_GAP) > position.y,
		)
	const candidates = Arr.map(DROP_OFFSETS, ([dx, dy]) => ({
		x: Num.sum(center.x, Num.multiply(dx, Num.sum(CARD_SIZE.width, DROP_GAP))),
		y: Num.sum(center.y, Num.multiply(dy, Num.sum(CARD_SIZE.height, DROP_GAP))),
	}))
	return Option.getOrElse(Arr.findFirst(candidates, isFree), () => center)
}

/** Where a step added with no anchor lands: the view's centre, or the nearest spot no card covers. */
const dropPoint = (model: FlowEditorModel) => {
	const { viewport, pane } = model.canvas
	return freeSpotNear(model, {
		x: Num.round(
			Num.subtract(
				Num.divideUnsafe(Num.subtract(Num.divideUnsafe(pane.width, 2), viewport.x), viewport.zoom),
				Num.divideUnsafe(CARD_SIZE.width, 2),
			),
			0,
		),
		y: Num.round(
			Num.subtract(
				Num.divideUnsafe(Num.subtract(Num.divideUnsafe(pane.height, 2), viewport.y), viewport.zoom),
				Num.divideUnsafe(CARD_SIZE.height, 2),
			),
			0,
		),
	})
}

const deleted = (model: FlowEditorModel, nodeId: string): Step => {
	const next = edited(model, removeNode(model.graph, nodeId))
	return {
		...next,
		model: {
			...next.model,
			picker: null,
			selectedId: model.selectedId === nodeId ? null : model.selectedId,
			fieldErrors: withoutNodeErrors(model.fieldErrors, nodeId),
		},
	}
}

/** Under the source card, fanned out by which of its outputs the step hangs from. */
const below = (model: FlowEditorModel, anchor: StepAnchor): AlertFlowPosition | undefined => {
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
		x: Num.round(
			Num.sum(
				from.x,
				Num.multiply(
					Num.subtract(index, Num.divideUnsafe(Num.decrement(ports.length), 2)),
					Num.sum(CARD_SIZE.width, 24),
				),
			),
			0,
		),
		y: Num.round(Num.sum(Num.sum(from.y, height), ROW_GAP), 0),
	}
}

/** Pans down just enough that a card at `position` is in view; the zoom stays. */
const revealed = (canvas: Canvas.Model, position: AlertFlowPosition): Canvas.Model => {
	const { viewport, pane } = canvas
	const bottom = Num.sum(Num.multiply(Num.sum(position.y, CARD_SIZE.height), viewport.zoom), viewport.y)
	const over = Num.subtract(Num.sum(bottom, 48), pane.height)
	return pane.height === 0 || over <= 0
		? canvas
		: { ...canvas, viewport: { ...viewport, y: Num.subtract(viewport.y, over) } }
}

/** Centres the camera on a card the pane does not show whole; one already in view stays put. */
const shown = (model: FlowEditorModel, nodeId: string): Canvas.Model => {
	const { viewport, pane } = model.canvas
	const placed = Arr.findFirst(placedNodes(model), (node) => node.id === nodeId)
	if (Option.isNone(placed) || pane.width === 0) return model.canvas
	const size = model.canvas.measured[nodeId] ?? CARD_SIZE
	const left = Num.sum(Num.multiply(placed.value.position.x, viewport.zoom), viewport.x)
	const top = Num.sum(Num.multiply(placed.value.position.y, viewport.zoom), viewport.y)
	const isWhole =
		left >= 0 &&
		top >= 0 &&
		Num.sum(left, Num.multiply(size.width, viewport.zoom)) <= pane.width &&
		Num.sum(top, Num.multiply(size.height, viewport.zoom)) <= pane.height
	return isWhole
		? model.canvas
		: {
				...model.canvas,
				viewport: {
					...viewport,
					x: Num.subtract(
						Num.divideUnsafe(pane.width, 2),
						Num.multiply(
							Num.sum(placed.value.position.x, Num.divideUnsafe(size.width, 2)),
							viewport.zoom,
						),
					),
					y: Num.subtract(
						Num.divideUnsafe(pane.height, 2),
						Num.multiply(
							Num.sum(placed.value.position.y, Num.divideUnsafe(size.height, 2)),
							viewport.zoom,
						),
					),
				},
			}
}

/**
 * A step picked for an anchor, wired in. Where the person has placed the cards it lands under its
 * source and pushes what follows down; otherwise the layout runs again and the camera stays.
 */
const addedAt = (model: FlowEditorModel, kind: AlertFlowNodeKind, anchor: StepAnchor): Step | undefined => {
	const source = nodeOf(model.graph, anchor.nodeId)
	const spot = below(model, anchor)
	if (source === undefined || spot === undefined) return undefined
	const target = anchor.before === null ? undefined : nodeOf(model.graph, anchor.before)
	const isPlaced = source.position !== undefined
	const pushed =
		isPlaced && target?.position !== undefined
			? shiftDownstream(model.graph, target.id, Num.sum(CARD_SIZE.height, ROW_GAP))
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
			...next.commands,
			...(isLaidOut ? [] : [RunFlowLayout.make({ graph: added.graph, fit: false })]),
		],
	}
}

/** The selected step's first free output, so "Add step" carries on from where the person is. */
const anchorOfSelection = (model: FlowEditorModel): StepAnchor | null => {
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

const openedPicker = (model: FlowEditorModel, anchor: StepAnchor | null): Step =>
	model.overlay !== "edit"
		? only(model)
		: {
				model: { ...model, picker: { anchor, query: "" }, notice: null, isInspectorOpen: true },
				commands: [FocusStepSearch.make({})],
			}

const pickedKind = (model: FlowEditorModel, kind: AlertFlowNodeKind): Step => {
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
		model: {
			...next.model,
			selectedId: added.id,
			picker: null,
			isInspectorOpen: true,
			layout: isAllPinned ? next.model.layout : { ...next.model.layout, [added.id]: point },
		},
		commands: [
			...next.commands,
			...(isAllPinned ? [] : [RunFlowLayout.make({ graph: added.graph, fit: false })]),
		],
	}
}

const withoutNodeErrors = (errors: FlowEditorModel["fieldErrors"], nodeId: string) =>
	Rec.filter(errors, (_message, key) => !Str.startsWith(`${nodeId}.`)(key))

const editedNode = (
	model: FlowEditorModel,
	node: Parameters<typeof replaceNode>[1],
	graph: AlertFlowGraph = model.graph,
): Step => {
	const next = edited(model, replaceNode(graph, node))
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
}

const invalidField = (model: FlowEditorModel, key: string, message: string): Step =>
	only({ ...model, fieldErrors: { ...model.fieldErrors, [key]: message } })

const renamedPath = (
	model: FlowEditorModel,
	from: string,
	to: string,
	node: Parameters<typeof replaceNode>[1],
): Step => editedNode(model, node, renamePort(model.graph, node.id, from, to))

const canvasKey = (model: FlowEditorModel, key: string, mayEdit: boolean): Step => {
	switch (key) {
		case "Delete":
		case "Backspace":
			return model.selectedId !== null && model.overlay === "edit" && mayEdit
				? deleted(model, model.selectedId)
				: only(model)
		case "n":
		case "N":
			return mayEdit ? openedPicker(model, anchorOfSelection(model)) : only(model)
		case "Escape":
			return only({
				...model,
				picker: null,
				selectedId: model.picker === null ? null : model.selectedId,
			})
		case "1":
			return canvasMessage(model, Canvas.Message.ClickedFitView(), mayEdit)
		case "0":
			return only({
				...model,
				canvas: Canvas.requestFit(
					model.canvas,
					Canvas.placed(model.canvas, placedNodes(model)),
					flowFit(model.graph, model.canvas.pane),
				),
			})
		case "+":
		case "=":
			return canvasMessage(model, Canvas.Message.ClickedZoomIn(), mayEdit)
		case "-":
			return canvasMessage(model, Canvas.Message.ClickedZoomOut(), mayEdit)
		default:
			return only(model)
	}
}

/** Typed text and its error belong to the step they were typed into: another selection reads the graph again. */
const settled = (before: FlowEditorModel, after: FlowEditorModel): FlowEditorModel =>
	after.selectedId === before.selectedId ? after : { ...after, fieldText: {}, fieldErrors: {} }

const apply = ($: $Step, step: Step) => $.set(settled($.model, step.model)).run(...step.commands)

/** An edit, applied only for a viewer who may change flows, and never during a new flow's create. */
const editing = ($: $Step, edit: (model: FlowEditorModel) => Step) =>
	mayEditOf($) ? apply($, edit($.model)) : $.model

/** The seed still applies: its rules have not synced, or came late to a draft nobody has touched. */
const awaitsSeed = (model: FlowEditorModel): boolean =>
	model.isSeedPending ||
	(model.isSeedLate && model.graph.nodes.length === 0 && model.name === NEW_NAME && model.saved === null)

/** The rule `fromRule` names, as a draft flow, once the rules have synced. */
const seededFromRule = ($: $Step): Step => {
	const rows = rowsOf($.queries.rules)
	// A sync that gave up opens the editor empty; the rows still seed it when they come.
	if (rows === null)
		return only(
			isUnavailable($.queries.rules) ? { ...$.model, isSeedPending: false, isSeedLate: true } : $.model,
		)
	const rule = Option.flatMap(
		Arr.findFirst(rows, (row) => row.id === $.props.search.fromRule),
		(row) => rowToAlertRuleDocument(row, new Map()),
	)
	return Option.match(rule, {
		onNone: () => only({ ...$.model, isSeedPending: false, isSeedLate: false }),
		onSome: (document) => {
			const seeded: FlowEditorModel = {
				...$.model,
				isSeedPending: false,
				isSeedLate: false,
				name: `${document.name} flow`,
				graph: graphFromRule(document),
			}
			return { model: seeded, commands: graphCommands(seeded) }
		},
	})
}

const saved = ($: $Step, flow: NonNullable<FlowEditorModel["saved"]>) => {
	const model = $.model
	// Edits made while an edited flow's save was out stay on top of it, to save next.
	const next: FlowEditorModel = sameDraft(model, model.pendingSave)
		? { ...openedFrom(model, flow), isSaving: false, pendingSave: null }
		: { ...model, isOpened: true, saved: flow, isSaving: false, pendingSave: null }
	// A new flow stays saving until the page is gone, so its guard stays down on the way out.
	if (stateOf($).editingId === null)
		return $.set({ ...next, isSaving: true }).run(
			Navigate.make({
				url: flowHref(flow.id),
				isReplace: true,
				toast: {
					type: "success",
					title: "Alert flow created",
					description:
						flow.mode !== "live" ? "It records what it would send until you switch it live." : "",
				},
			}),
		)
	return $.set(next).run(
		ShowToast.make({
			type: "success",
			title: `Saved ${flow.name}`,
			description: flow.version === model.saved?.version ? "" : `Now on version ${flow.version}.`,
		}),
	)
}

const DELETED = Navigate.make({
	url: flowsHref(),
	isReplace: true,
	toast: { type: "success", title: "Alert flow deleted", description: "" },
})

export const flowEditorInit: Impl["init"] = ($) => {
	const model = openingModel($.props)
	return $.set(model).run(...(model.isOpened && !model.isSeedPending ? graphCommands(model) : []))
}

export const flowEditorUpdate: Handlers = {
	// The first read opens the draft; a later one (after a save) leaves the draft as it is.
	LoadedFlow: ($, { flow }) => {
		if ($.model.isOpened) return $.model
		const next = openedFrom($.model, flow)
		return $.set(next).run(...graphCommands(next))
	},
	AnsweredRules: ($) => (awaitsSeed($.model) ? apply($, seededFromRule($)) : $.model),
	ClickedRetry: ($) => $.run(RefreshFlowReads.make({})),
	FailedLoadProviderLogo: ($, { type }) =>
		Arr.contains($.model.brokenLogos, type)
			? $.model
			: $.evolve({ brokenLogos: (logos) => [...logos, type] }),
	ClickedRetryList: ($, { list }) =>
		$.run(
			list === "chains"
				? RefreshFlowChains.make({})
				: list === "statusPages"
					? RefreshFlowStatusPages.make({})
					: RefreshFlowReads.make({}),
		),
	CompletedLayout: ($, { positions, fit }) => {
		// A layout that failed answers nothing: the cards keep the places they had.
		if (Rec.isEmptyRecord(positions)) return $.model
		const next: FlowEditorModel = { ...$.model, layout: { ...$.model.layout, ...positions } }
		// A step just added keeps the camera, unless the new layout moved it out of view.
		if (!fit)
			return $.set(next.selectedId === null ? next : { ...next, canvas: shown(next, next.selectedId) })
		return $.set({
			...next,
			canvas: Canvas.requestFit(
				next.canvas,
				Canvas.placed(next.canvas, placedNodes(next)),
				flowFit(next.graph, next.canvas.pane),
			),
		})
	},
	GotCanvasMessage: ($, { message }) => apply($, canvasMessage($.model, message, mayEditOf($))),
	// From the outline or a problem's link the step may be off screen: the camera goes to it.
	ClickedNode: ($, { nodeId }) =>
		apply(
			$,
			only({
				...$.model,
				selectedId: nodeId,
				picker: null,
				isInspectorOpen: true,
				canvas: shown($.model, nodeId),
			}),
		),
	ClickedPane: ($) =>
		apply($, {
			model: { ...$.model, selectedId: null, picker: null, isInspectorOpen: false },
			commands: closeSheetOf($),
		}),
	ClickedAddStep: ($) => editing($, (model) => openedPicker(model, anchorOfSelection(model))),
	ClickedAddAt: ($, { anchor }) => editing($, (model) => openedPicker(model, anchor)),
	ChangedPickerQuery: ($, { value }) =>
		$.model.picker === null ? $.model : $.evolve({ picker: { ...$.model.picker, query: value } }),
	SubmittedPicker: ($) =>
		editing($, (model) =>
			Option.match(model.picker === null ? Option.none() : bestPickerKind(model.picker), {
				onNone: () => only(model),
				onSome: (kind) => pickedKind(model, kind),
			}),
		),
	ClosedPicker: ($) => $.evolve({ picker: null }),
	ClickedAddNode: ($, { kind }) => editing($, (model) => pickedKind(model, kind)),
	ClickedTemplate: ($, { templateId }) =>
		editing($, (model) => {
			const template = templateById(templateId)
			if (template === undefined || model.graph.nodes.length > 0) return only(model)
			const seeded = edited(
				{ ...model, name: model.name === NEW_NAME ? template.name : model.name, picker: null },
				template.graph,
			)
			return {
				model: seeded.model,
				commands: [RunFlowLayout.make({ graph: template.graph, fit: true }), ...seeded.commands],
			}
		}),
	ClickedDeleteNode: ($, { nodeId }) => editing($, (model) => deleted(model, nodeId)),
	PressedCanvasKey: ($, { key }) => apply($, canvasKey($.model, key, mayEditOf($))),
	EditedNode: ($, { node }) => editing($, (model) => editedNode(model, node)),
	TypedField: ($, { id, text, outcome }) =>
		editing($, (model) => {
			const typed = { ...model, fieldText: { ...model.fieldText, [id]: text } }
			// An edit drops the step's typed text; this box keeps what was typed into it.
			const keepingText = (next: Step): Step => ({
				...next,
				model: { ...next.model, fieldText: { ...next.model.fieldText, [id]: text } },
			})
			switch (outcome._tag) {
				case "Edit":
					return keepingText(editedNode(typed, outcome.node))
				case "Invalid":
					return invalidField(typed, outcome.key, outcome.message)
				case "Rename":
					return keepingText(renamedPath(typed, outcome.from, outcome.to, outcome.node))
			}
		}),
	EnteredInvalidField: ($, { key, message }) => editing($, (model) => invalidField(model, key, message)),
	RenamedBranchPath: ($, { from, to, node }) => editing($, (model) => renamedPath(model, from, to, node)),
	ClickedRename: ($) => editing($, (model) => only({ ...model, isRenaming: true })),
	ChangedName: ($, { value }) => editing($, (model) => only({ ...model, name: value })),
	FinishedRename: ($) =>
		$.evolve({
			isRenaming: false,
			name: Str.trim($.model.name) === "" ? NEW_NAME : Str.trim($.model.name),
		}),
	ChangedMode: ($, { mode }) => editing($, (model) => only({ ...model, mode })),
	ToggledEnabled: ($) => editing($, (model) => only({ ...model, enabled: !model.enabled })),
	ChangedOverlay: ($, { overlay }) => {
		const model = $.model
		if (overlay !== "backtest" || model.backtestSeq === model.validationSeq)
			return $.evolve({ overlay, picker: overlay === "edit" ? model.picker : null })
		const next = replayed({ ...model, overlay, picker: null })
		return $.evolve(next.model).run(...next.commands)
	},
	CompletedBacktest: ($, { seq, backtest }) =>
		seq !== $.model.validationSeq
			? $.model
			: backtest === null
				? $.evolve({ backtestState: "failed" })
				: $.evolve({ backtest, backtestSeq: seq, backtestState: "idle" }),
	// An answer for an older graph is dropped; unanswered, the local checks stand in.
	CompletedValidate: ($, { seq, validation }) =>
		seq !== $.model.validationSeq || validation === null
			? $.model
			: $.evolve({ remote: { seq, result: validation } }),
	ClickedSave: ($) => {
		const model = $.model
		if (!mayEditOf($) || saveBlock(stateOf($)) !== null) return model
		return $.evolve({
			isSaving: true,
			saveFailure: null,
			pendingSave: { name: model.name, mode: model.mode, enabled: model.enabled, graph: model.graph },
		}).run(
			SaveFlow.make({
				editingId: stateOf($).editingId,
				name: Str.trim(model.name),
				mode: model.mode,
				enabled: model.enabled,
				graph: withoutUnset(model.graph),
				isGraphChanged: isGraphChanged(model),
			}),
		)
	},
	SucceededSave: ($, { flow }) => saved($, flow),
	FailedSave: ($, { failure }) => $.evolve({ isSaving: false, pendingSave: null, saveFailure: failure }),
	ClickedDelete: ($) => $.evolve({ isDeleteOpen: true, deleteFailure: null }),
	RequestedCloseDeleteDialog: ($) => ($.model.isDeleting ? $.model : $.evolve({ isDeleteOpen: false })),
	ClickedConfirmDelete: ($) => {
		const flowId = stateOf($).editingId
		if (flowId === null || $.model.isDeleting || $.model.isSaving || !mayEditOf($)) return $.model
		return $.evolve({ isDeleting: true, deleteFailure: null }).run(DeleteFlow.make({ flowId }))
	},
	SucceededDelete: ($) => $.run(DELETED),
	// Someone else deleted it first: the outcome the viewer asked for.
	FailedDelete: ($, { failure }) =>
		failure.code === FLOW_NOT_FOUND_CODE
			? $.run(DELETED)
			: $.evolve({ isDeleting: false, deleteFailure: failure }),
	ClickedFitView: ($) => apply($, canvasMessage($.model, Canvas.Message.ClickedFitView(), mayEditOf($))),
	ClickedOpenInspector: ($) => $.evolve({ isInspectorOpen: true }),
	ClosedInspector: ($) => $.evolve({ isInspectorOpen: false, picker: null }).run(...closeSheetOf($)),
	BlockedNavigation: ($, { url }) => $.evolve({ isLeaveOpen: true, pendingLeaveUrl: url }),
	RequestedCloseLeaveDialog: ($) => $.evolve({ isLeaveOpen: false, pendingLeaveUrl: null }),
	ClickedDiscard: ($) =>
		$.evolve({ isLeaveOpen: false }).run(
			LeavePage.make({ url: $.model.pendingLeaveUrl ?? flowsHref(), isReplace: false }),
		),
}
