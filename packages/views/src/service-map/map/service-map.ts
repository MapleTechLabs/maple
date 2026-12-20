import {
	computeNodePositions,
	DEFAULT_LAYOUT_CONFIG,
	isNsAggregateId,
	NS_AGGREGATE_PREFIX,
} from "../graph/service-map-utils"
import {
	Number as Num,
	Effect,
	Option,
	Queue,
	Schema,
	Stream,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { modifyFields } from "../../data/struct"
import { defineMessageUnion, defineTaggedUnion } from "../../data/tagged-union"
import * as Resizable from "../../kit/resizable.helpers"
import * as Canvas from "../xyflow/canvas"
import { Point, Viewport } from "../xyflow/geometry"
import {
	declutterGraph,
	type EffectiveGraph,
	EffectiveGraphSchema,
	type SourceGraph,
	SourceGraphSchema,
} from "./graph"
import {
	ColorMode,
	DEFAULT_VIEW_PREFS,
	Focus,
	LayoutStatus,
	Positions,
	sameFocus,
	Snapshot,
	snapshotFor,
	upsert,
} from "./state"
import { namespaceBoxRects } from "./namespace-group"

/**
 * `ServiceMapFlowCanvas` as plain state: declutter (traffic, focus, collapsed namespaces), ELK layout
 * in a worker with the synchronous layout as a 2 s fallback, drags and camera per layout signature,
 * selection with the detail split, toolbar picks and legend. `update` returns the next Model and the
 * work it asks for as `MapEffect` data, which the owner runs (`kit/service-map/MapCommands`). The
 * host reads `focus`, the prefs and `snapshots` back to persist them.
 */

export { ColorMode, Focus, Positions, Snapshot } from "./state"

export const Model = Schema.Struct({
	source: SourceGraphSchema,
	graph: EffectiveGraphSchema,
	focus: Schema.Option(Focus),
	minTrafficPct: Schema.Number,
	collapsedNamespaces: Schema.Array(Schema.String),
	/** ELK's answer, or the synchronous stand-in it is replaced by after the grace period. */
	layout: Schema.Struct({ status: LayoutStatus, positions: Positions }),
	/** The signature's synchronous layout, anchored on what was on screen when it became live. */
	fallback: Schema.Struct({ signature: Schema.String, positions: Positions }),
	/** The first final or fallback layout has been shown; later recomputes keep the map visible. */
	revealed: Schema.Boolean,
	selectedId: Schema.Option(Schema.String),
	colorMode: ColorMode,
	/** `prefers-reduced-motion`; the particle canvas is not rendered while it applies. */
	reducedMotion: Schema.Boolean,
	canvas: Canvas.Model,
	/** `ServiceMapLayout`: drags and camera per layout signature, most recent first. */
	snapshots: Schema.Array(Snapshot),
	/** The first automatic fit snaps; every later one animates. */
	hasFitted: Schema.Boolean,
	/** Whether to frame the first reveal when namespace boxes are present. */
	isFirstBoxedFitKept: Schema.Boolean,
	/** The live signature had a saved camera when it became live: no auto-fit. */
	hasSavedCamera: Schema.Boolean,
	/** Where nodes are drawn: the layout, the signature's saved drags, then a drag in progress. */
	positions: Positions,
	drag: Schema.Option(Schema.Struct({ id: Schema.String, position: Point })),
	/**
	 * A new signature's bridged layout (known nodes kept, new ones placed by the fallback) until it
	 * has been measured and painted: it is drawn for a frame before the layout worker answers.
	 */
	bridge: Schema.Option(Schema.Struct({ signature: Schema.String, isAwaitingPaint: Schema.Boolean })),
	/** ELK's answer, held while the bridge is not yet on screen. */
	heldLayout: Schema.Option(
		Schema.Struct({ signature: Schema.String, status: LayoutStatus, positions: Positions }),
	),
	/** Debounces camera writes (`VIEWPORT_PERSIST_DEBOUNCE_MS`). */
	cameraWrite: Schema.Number,
	pendingViewport: Schema.NullOr(Viewport),
	/** The legend's "+N more" popover; its owner keeps `open`. */
	isLegendOpen: Schema.Boolean,
	split: Resizable.Model,
})
export type Model = typeof Model.Type

export const Message = /* @__PURE__ */ defineMessageUnion({
	GotCanvasMessage: { message: Canvas.Message },
	SucceededElkLayout: { signature: Schema.String, positions: Positions },
	FailedElkLayout: { signature: Schema.String },
	ElapsedLayoutGrace: { signature: Schema.String },
	ClickedNode: { nodeId: Schema.String },
	/** The 3D scene's `onSelect`: a machine, label or belt picked, or `null` for empty paper. */
	PickedNode: { nodeId: Schema.NullOr(Schema.String) },
	ClickedPane: {},
	ClickedResort: {},
	ChangedReducedMotion: { reduced: Schema.Boolean },
	CompletedMountParticles: {},
	ClickedCollapseNamespace: { namespace: Schema.String },
	ClickedClearFocus: {},
	ClickedToggleHideRest: {},
	ClickedShowAllTraffic: {},
	ClickedResetFilters: {},
	ClickedCloseDetail: {},
	ClickedFocusSelected: {},
	ElapsedCameraWrite: { version: Schema.Number },
	PaintedBridge: { signature: Schema.String },
	/** The toolbar's picks. */
	PickedFocusService: { serviceId: Schema.String },
	PickedTrafficThreshold: { value: Schema.String },
	PickedColorMode: { value: Schema.String },
	PickedFocusDepth: { value: Schema.String },
	/** The legend's "+N more" popover asks to open or close. */
	ChangedLegendOpen: { isOpen: Schema.Boolean },
	GotSplitMessage: { message: Resizable.Message },
})
export type Message = typeof Message.Type

/** The work a map step asks for; the owner runs each as a Command that answers with a `Message`. */
export const MapEffect = defineTaggedUnion({
	/** ELK in its worker (`layoutServiceMapWithElk`): `SucceededElkLayout` or `FailedElkLayout`. */
	RunElkLayout: {
		signature: Schema.String,
		graph: EffectiveGraphSchema,
		previous: Schema.Option(Positions),
	},
	/** The 2 s after which the synchronous layout is revealed if ELK has not answered. */
	WaitLayoutGrace: { signature: Schema.String },
	/** Two frames: the bridge's patch, then the paint that shows it (`PaintedBridge`). */
	WaitBridgePaint: { signature: Schema.String },
	/** Coalesces a burst of camera changes into one write (`ElapsedCameraWrite`). */
	WaitCameraWrite: { version: Schema.Number },
})
export type MapEffect = typeof MapEffect.Type

/** A map step: the next Model and the work it asks for. */
export type MapStep = Readonly<{ model: Model; effects?: ReadonlyArray<MapEffect> }>
type Return = MapStep

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)"

/**
 * `useMediaQuery("(prefers-reduced-motion: reduce)")`, which gates the particle canvas: the current
 * value, then every change. The model starts reduced, so every host must subscribe to this or the
 * edges never animate.
 */
export const reducedMotionChanges: Stream.Stream<Message> = Stream.callback<Message>((queue) =>
	Effect.acquireRelease(
		Effect.sync(() => {
			const query = window.matchMedia(REDUCED_MOTION_QUERY)
			const emit = (reduced: boolean) =>
				Queue.offerUnsafe(queue, Message.ChangedReducedMotion({ reduced }))
			const onChange = (event: MediaQueryListEvent) => emit(event.matches)
			emit(query.matches)
			query.addEventListener("change", onChange)
			return { query, onChange }
		}),
		({ query, onChange }) => Effect.sync(() => query.removeEventListener("change", onChange)),
	).pipe(Effect.flatMap(() => Effect.never)),
)

/** XYFlow takes numeric padding in pixels. Leave space around the outermost cards and groups. */
export const MAP_FIT: Canvas.FitRequest = { padding: 36, minZoom: 0.05, maxZoom: 2 }

export class ElkLayoutError extends Schema.TaggedError<ElkLayoutError>()("@maple/web/ElkLayoutError", {
	message: Schema.String,
	cause: Schema.Defect(),
}) {}

type Prefs = Pick<Model, "minTrafficPct" | "focus" | "collapsedNamespaces">

const declutterState = (prefs: Prefs) => ({
	minTrafficPct: prefs.minTrafficPct,
	focus: Option.getOrNull(prefs.focus),
	collapsedNamespaces: [...prefs.collapsedNamespaces],
})

const exemptIds = (selectedId: Option.Option<string>): ReadonlySet<string> =>
	Option.match(selectedId, { onNone: () => new Set<string>(), onSome: (id) => new Set([id]) })

const graphOf = (model: Model): EffectiveGraph =>
	declutterGraph(model.source, declutterState(model), exemptIds(model.selectedId))

/** Where a node sits: the given positions, else the node's own position. */
export const positionOf = (
	positions: Positions,
	node: { readonly id: string; readonly position: { x: number; y: number } },
) => positions[node.id] ?? node.position

/** Layout positions, overridden by the live signature's saved drags and a drag in progress. */
const withPositions = (model: Model): Model => {
	const saved = Option.match(snapshotFor(model.snapshots, model.graph.signature), {
		onNone: () => ({}),
		onSome: (snapshot) => snapshot.positions,
	})
	const dragged = Option.match(model.drag, {
		onNone: () => ({}),
		onSome: (drag) => ({ [drag.id]: drag.position }),
	})
	return { ...model, positions: { ...model.layout.positions, ...saved, ...dragged } }
}

export const placedNodes = (model: Model) =>
	Arr.map(model.graph.nodes, (node) => ({ id: node.id, position: positionOf(model.positions, node) }))

/** The namespace boxes as React Flow nodes: `fitView` frames them with the services. */
const boxTargets = (model: Model) => (canvas: Canvas.Model) =>
	Arr.map(namespaceBoxRects(model.graph, model.positions, canvas.measured), (rect) => ({
		id: rect.id,
		position: rect.position,
		measured: { id: rect.id, width: rect.width, height: rect.height, handles: [] },
	}))

/** `fitView()`, or `fitView({ duration: 300 })` for the moves of a map already on screen. */
const requestMapFit = (model: Model, isAnimated: boolean): Model =>
	modifyFields(model, {
		canvas: () =>
			Canvas.requestFit(
				model.canvas,
				[...Canvas.placed(model.canvas, placedNodes(model)), ...boxTargets(model)(model.canvas)],
				isAnimated ? { ...MAP_FIT, duration: FIT_DURATION_MS } : MAP_FIT,
			),
	})

const FIT_DURATION_MS = 300

/**
 * The first fit of a grouped graph includes the surrounding namespace boxes.
 */
export const hasNamespaceBoxes = (graph: EffectiveGraph): boolean =>
	Arr.some(graph.nodes, (node) => Boolean(node.data.namespace))

/** The automatic fit of a new layout: preserve saved cameras and explicit first-fit opt-outs. */
const autoFit = (model: Model, isFirstReveal: boolean): Model => {
	if (model.hasSavedCamera) return model
	const fitted = { ...model, hasFitted: true }
	return isFirstReveal && hasNamespaceBoxes(model.graph) && !model.isFirstBoxedFitKept
		? modifyFields(fitted, { canvas: (canvas) => ({ ...canvas, pendingFit: Option.none() }) })
		: requestMapFit(fitted, model.hasFitted)
}

/** The synchronous layered layout (`computeNodePositions`), anchored on what is on screen. */
const fallbackPositions = (graph: EffectiveGraph, anchor: Positions): Positions =>
	Rec.fromEntries(
		computeNodePositions(
			[...graph.nodes],
			[...graph.edges],
			{ ...DEFAULT_LAYOUT_CONFIG },
			Rec.keys(anchor).length === 0 ? undefined : new Map(Rec.toEntries(anchor)),
		),
	)

/** A layout landed: show it, framed unless the signature brought its own camera. */
const reveal = (model: Model, status: LayoutStatus, positions: Positions): Model =>
	autoFit(withPositions({ ...model, layout: { status, positions }, revealed: true }), !model.revealed)

const fallBack = (model: Model, signature: string): Model =>
	signature === model.graph.signature && model.layout.status === "pending"
		? reveal(
				model,
				"fallback",
				model.fallback.signature === signature
					? model.fallback.positions
					: fallbackPositions(model.graph, model.layout.positions),
			)
		: model

const savedCameraOf = (snapshots: ReadonlyArray<Snapshot>, signature: string) =>
	Option.flatMap(snapshotFor(snapshots, signature), (snapshot) => Option.fromNullishOr(snapshot.viewport))

/** The 65 / 35 split when a node opens the panel (as react-resizable-panels lays it out). */
const DETAIL_SPLIT = [64.999, 35.001]

const withSelection = (model: Model, selectedId: Option.Option<string>): Model => {
	const wasOpen = Option.isSome(model.selectedId)
	const isOpen = Option.isSome(selectedId)
	const layout = wasOpen === isOpen ? model.split.layout : isOpen ? DETAIL_SPLIT : [100]
	return { ...model, selectedId, split: { ...model.split, layout } }
}

/** Store a camera against the layout that owns it before switching signatures. */
const flushCamera = (model: Model, viewport = model.pendingViewport): Model => {
	if (viewport === null) return model
	return {
		...model,
		pendingViewport: null,
		snapshots: upsert(model.snapshots, model.graph.signature, (snapshot) => ({ ...snapshot, viewport })),
	}
}

/**
 * A new effective graph. Same signature: metrics or dimming changed, positions stay. New signature:
 * keep every known node where it is and place new ones by the anchored fallback while ELK runs
 * (the bridge), restoring that signature's saved camera if it has one.
 */
const applyGraph = (current: Model, graph: EffectiveGraph, keepCamera: boolean): Return => {
	if (graph.signature === current.graph.signature) return { model: withPositions({ ...current, graph }) }
	// A wiring change can interrupt a pan before move-end has queued its write.
	const model = flushCamera(current, keepCamera ? current.canvas.viewport : current.pendingViewport)
	// An overlay can change the layout while the user is looking at the same trace graph.
	// Carry the live camera into that layout and suppress its automatic fit.
	const snapshots = keepCamera
		? upsert(model.snapshots, graph.signature, (snapshot) => ({
				...snapshot,
				viewport: model.canvas.viewport,
			}))
		: model.snapshots
	const savedCamera = savedCameraOf(snapshots, graph.signature)
	const anchor = model.layout.positions
	// One synchronous layout per signature: the bridge places
	// new nodes by it, and it is the layout shown if ELK fails or is late.
	const fallback = fallbackPositions(graph, anchor)
	const positions = model.revealed ? { ...fallback, ...anchor } : anchor
	const next = withPositions({
		...model,
		graph,
		snapshots,
		drag: Option.none(),
		layout: { status: "pending", positions },
		fallback: { signature: graph.signature, positions: fallback },
		hasSavedCamera: Option.isSome(savedCamera),
		canvas: Option.match(savedCamera, {
			onNone: () => model.canvas,
			onSome: (viewport) => ({ ...model.canvas, viewport }),
		}),
	})
	// The bridge is not fitted: ELK's answer lands a frame later and only that one frames.
	const bridged = next.revealed
		? awaitBridgePaint({
				...next,
				bridge: Option.some({ signature: graph.signature, isAwaitingPaint: false }),
				canvas: { ...next.canvas, pendingFit: Option.none() },
			})
		: { model: next, effects: [] }
	return {
		model: bridged.model,
		effects: [
			...(bridged.effects ?? []),
			MapEffect.RunElkLayout({
				signature: graph.signature,
				graph,
				previous: Rec.keys(anchor).length === 0 ? Option.none() : Option.some(anchor),
			}),
			MapEffect.WaitLayoutGrace({ signature: graph.signature }),
		],
	}
}

/**
 * Declutter again after an input changed. A focus target that left the graph clears, and a
 * selected node that collapse or focus-hide removed is deselected.
 */
const redeclutter = (model: Model, keepCamera = false): Return => {
	const first = graphOf(model)
	const unfocused =
		first.declutter.focusMissing && !model.source.isPartial && Option.isSome(model.focus)
			? { ...model, focus: Option.none() }
			: model
	const graph = unfocused === model ? first : graphOf(unfocused)
	const isSelectionGone = Option.match(unfocused.selectedId, {
		onNone: () => false,
		onSome: (id) => !Arr.some(graph.nodes, (node) => node.id === id),
	})
	if (!isSelectionGone) return applyGraph(unfocused, graph, keepCamera)
	const deselected = withSelection(unfocused, Option.none())
	return applyGraph(deselected, graphOf(deselected), keepCamera)
}

export interface MapConfig {
	readonly minTrafficPct: number
	readonly focus: Option.Option<Focus>
	readonly collapsedNamespaces?: ReadonlyArray<string>
	/** Persisted drags and cameras. */
	readonly snapshots?: ReadonlyArray<Snapshot>
	/** Fit the first reveal even with namespace boxes (see `hasNamespaceBoxes`); default true. */
	readonly isFirstBoxedFitKept?: boolean
}

export const init = (source: SourceGraph, config: MapConfig): Return => {
	const prefs: Prefs = {
		minTrafficPct: config.minTrafficPct,
		focus: config.focus,
		collapsedNamespaces: config.collapsedNamespaces ?? DEFAULT_VIEW_PREFS.collapsedNamespaces,
	}
	const graph = declutterGraph(source, declutterState(prefs), new Set())
	const snapshots = config.snapshots ?? []
	const savedCamera = savedCameraOf(snapshots, graph.signature)
	const canvas = Canvas.init({ minZoom: 0.05, maxZoom: 2, fitOnInit: Option.none() })
	const model: Model = {
		source,
		graph,
		...prefs,
		layout: { status: "pending", positions: {} },
		fallback: { signature: "", positions: {} },
		revealed: false,
		selectedId: Option.none(),
		colorMode: "service",
		reducedMotion: true,
		canvas: Option.match(savedCamera, {
			onNone: () => canvas,
			onSome: (viewport) => ({ ...canvas, viewport }),
		}),
		snapshots,
		hasFitted: false,
		isFirstBoxedFitKept: config.isFirstBoxedFitKept ?? true,
		hasSavedCamera: Option.isSome(savedCamera),
		positions: {},
		drag: Option.none(),
		bridge: Option.none(),
		heldLayout: Option.none(),
		cameraWrite: 0,
		pendingViewport: null,
		isLegendOpen: false,
		split: Resizable.init("service-map-split", "horizontal", [100]),
	}
	// A focus target missing from the first graph clears like any later one.
	const settled =
		graph.declutter.focusMissing && !source.isPartial && Option.isSome(prefs.focus)
			? redeclutter(model).model
			: model
	return {
		model: withPositions(settled),
		effects: [
			MapEffect.RunElkLayout({
				signature: settled.graph.signature,
				graph: settled.graph,
				previous: Option.none(),
			}),
			MapEffect.WaitLayoutGrace({ signature: settled.graph.signature }),
		],
	}
}

/** The URL's focus (the route owns it); a no-op when it already matches. */
export const setFocus = (model: Model, focus: Option.Option<Focus>): Return =>
	sameFocus(model.focus, focus) ? { model } : redeclutter({ ...model, focus })

/** New rows from a refresh or an overlay landing: same nodes refine in place, new topology relayouts. */
export const setSource = (model: Model, source: SourceGraph): Return =>
	redeclutter(
		{ ...model, source },
		model.revealed &&
			source.baseLayoutKey !== undefined &&
			source.baseLayoutKey === model.source.baseLayoutKey,
	)

const toggleSelection = (model: Model, nodeId: string): Return =>
	redeclutter(
		withSelection(model, Option.contains(model.selectedId, nodeId) ? Option.none() : Option.some(nodeId)),
	)

/** A node click: a collapsed namespace expands back into its services, anything else toggles selection. */
const clickedNode = (model: Model, nodeId: string): Return => {
	if (!isNsAggregateId(nodeId)) return toggleSelection(model, nodeId)
	const namespace = decodeURIComponent(Str.slice(NS_AGGREGATE_PREFIX.length)(nodeId))
	return redeclutter({
		...model,
		collapsedNamespaces: Arr.filter(model.collapsedNamespaces, (name) => name !== namespace),
	})
}

/** `onSelect` of the 3D view: a collapsed namespace expands, anything else becomes the selection. */
const pickedNode = (model: Model, nodeId: string | null): Return => {
	if (nodeId !== null && isNsAggregateId(nodeId)) return clickedNode(model, nodeId)
	if (Option.getOrNull(model.selectedId) === nodeId) return { model }
	return redeclutter(withSelection(model, nodeId === null ? Option.none() : Option.some(nodeId)))
}

const canvasMessage = (model: Model, message: Canvas.Message): Return =>
	Canvas.Message.match<Return>(message, {
		// The window listener can outlive the layout where the pointer went down.
		DraggedNode: ({ id, position, layout }) => ({
			model:
				layout !== undefined && layout !== model.graph.signature
					? model
					: withPositions({ ...model, drag: Option.some({ id, position }) }),
		}),
		EndedNodeDrag: ({ id, position, layout }) => ({
			model: withPositions({
				...model,
				drag: Option.none(),
				snapshots: upsert(model.snapshots, layout ?? model.graph.signature, (snapshot) => ({
					...snapshot,
					positions: { ...snapshot.positions, [id]: position },
				})),
			}),
		}),
		// Freeze the handoff camera. Late frames and move-end belong to the previous layout.
		EndedViewportMove: ({ layout }) =>
			layout !== undefined && layout !== model.graph.signature
				? { model }
				: scheduleCameraWrite({ model }),
		ChangedViewport: ({ layout }) =>
			layout !== undefined && layout !== model.graph.signature
				? { model }
				: passToCanvas(model, message),
		ResizedPane: () => passToCanvas(model, message),
		MeasuredNodes: () => {
			const measured = passToCanvas(model, message)
			const waiting = awaitBridgePaint(measured.model)
			return {
				model: waiting.model,
				effects: [...(measured.effects ?? []), ...(waiting.effects ?? [])],
			}
		},
		// Zoom buttons update the viewport directly, without a move-end event.
		ClickedZoomIn: () => scheduleCameraWrite(passToCanvas(model, message)),
		ClickedZoomOut: () => scheduleCameraWrite(passToCanvas(model, message)),
		ClickedFitView: () => ({ model: requestMapFit(model, false) }),
		// The map's handles are not connectable.
		MovedConnection: () => ({ model }),
		EndedConnection: () => ({ model }),
		ConnectedNodes: () => ({ model }),
	})

/** Once every node of the bridge is measured, wait for the frame that paints it. */
const awaitBridgePaint = (model: Model): Return => {
	if (Option.isNone(model.bridge) || model.bridge.value.isAwaitingPaint) return { model }
	const isMeasured = Arr.every(model.graph.nodes, (node) => model.canvas.measured[node.id] !== undefined)
	if (!isMeasured) return { model }
	const { signature } = model.bridge.value
	return {
		model: { ...model, bridge: Option.some({ signature, isAwaitingPaint: true }) },
		effects: [MapEffect.WaitBridgePaint({ signature })],
	}
}

const passToCanvas = (model: Model, message: Canvas.Message): Return => ({
	model: modifyFields(model, {
		canvas: () => Canvas.update(model.canvas, message, placedNodes(model), boxTargets(model)),
	}),
})

/** `onMoveEnd`: the last camera of a burst is written 400 ms later. */
const scheduleCameraWrite = (result: Return): Return => {
	const version = Num.increment(result.model.cameraWrite)
	return {
		model: { ...result.model, cameraWrite: version, pendingViewport: result.model.canvas.viewport },
		effects: [...(result.effects ?? []), MapEffect.WaitCameraWrite({ version })],
	}
}

/** A fit moved the camera: React Flow reports that as a move end too. */
const afterFits = (before: Model, result: Return): Return =>
	result.model.canvas.fitsApplied === before.canvas.fitsApplied ? result : scheduleCameraWrite(result)

const isColorMode = Schema.is(ColorMode)

const withFocus = (model: Model, focus: Option.Option<Focus>): Return => redeclutter({ ...model, focus })

const step = (model: Model, message: Message): Return =>
	Message.match<Return>(message, {
		GotCanvasMessage: ({ message: inner }) => canvasMessage(model, inner),
		SucceededElkLayout: ({ signature, positions }) => ({
			model:
				signature !== model.graph.signature
					? model
					: Option.exists(model.bridge, (bridge) => bridge.signature === signature)
						? {
								...model,
								heldLayout: Option.some({ signature, status: "ready" as const, positions }),
							}
						: reveal(model, "ready", positions),
		}),
		// A failure lands after the bridge's frame too; the signature's fallback shows then.
		FailedElkLayout: ({ signature }) =>
			Option.exists(model.bridge, (bridge) => bridge.signature === signature) &&
			model.fallback.signature === signature
				? {
						model: {
							...model,
							heldLayout: Option.some({
								signature,
								status: "fallback" as const,
								positions: model.fallback.positions,
							}),
						},
					}
				: { model: fallBack(model, signature) },
		ElapsedLayoutGrace: ({ signature }) => ({ model: fallBack(model, signature) }),
		PaintedBridge: ({ signature }) => {
			if (!Option.exists(model.bridge, (bridge) => bridge.signature === signature)) return { model }
			const cleared = { ...model, bridge: Option.none(), heldLayout: Option.none() }
			return {
				model: Option.match(model.heldLayout, {
					onNone: () => cleared,
					onSome: (held) =>
						held.signature === model.graph.signature
							? reveal(cleared, held.status, held.positions)
							: cleared,
				}),
			}
		},
		ClickedNode: ({ nodeId }) => clickedNode(model, nodeId),
		PickedNode: ({ nodeId }) => pickedNode(model, nodeId),
		ClickedPane: () =>
			Option.isNone(model.selectedId) ? { model } : redeclutter(withSelection(model, Option.none())),
		// "Re-sort": drop this signature's drags and camera, snap back to the layout and fit it.
		ClickedResort: () => {
			const reset = withPositions({
				...model,
				hasSavedCamera: false,
				pendingViewport: null,
				snapshots: Arr.filter(model.snapshots, (s) => s.signature !== model.graph.signature),
			})
			return { model: requestMapFit(reset, true) }
		},
		ChangedReducedMotion: ({ reduced }) => ({ model: { ...model, reducedMotion: reduced } }),
		CompletedMountParticles: () => ({ model }),
		ClickedCollapseNamespace: ({ namespace }) =>
			model.collapsedNamespaces.includes(namespace)
				? { model }
				: redeclutter({ ...model, collapsedNamespaces: [...model.collapsedNamespaces, namespace] }),
		// The combobox comes back fresh.
		ClickedClearFocus: () => withFocus(model, Option.none()),
		ClickedToggleHideRest: () =>
			withFocus(
				model,
				Option.map(model.focus, (focus) => ({
					...focus,
					mode: focus.mode === "hide" ? "dim" : "hide",
				})),
			),
		ClickedShowAllTraffic: () => redeclutter({ ...model, minTrafficPct: 0 }),
		ClickedResetFilters: () => redeclutter({ ...model, minTrafficPct: 0, focus: Option.none() }),
		ClickedCloseDetail: () => redeclutter(withSelection(model, Option.none())),
		ClickedFocusSelected: () =>
			withFocus(
				model,
				Option.map(model.selectedId, (serviceId) => ({ serviceId, hops: 1, mode: "dim" })),
			),
		ElapsedCameraWrite: ({ version }) => ({
			model: version === model.cameraWrite ? flushCamera(model) : model,
		}),
		PickedFocusService: ({ serviceId }) =>
			serviceId.length === 0
				? { model }
				: withFocus(model, Option.some({ serviceId, hops: 1, mode: "dim" })),
		PickedTrafficThreshold: ({ value }) => redeclutter({ ...model, minTrafficPct: Number(value) }),
		PickedColorMode: ({ value }) => ({
			model: isColorMode(value) ? { ...model, colorMode: value } : model,
		}),
		PickedFocusDepth: ({ value }) =>
			withFocus(
				model,
				Option.map(model.focus, (focus) => ({ ...focus, hops: Number(value) === 2 ? 2 : 1 })),
			),
		ChangedLegendOpen: ({ isOpen }) => ({ model: { ...model, isLegendOpen: isOpen } }),
		GotSplitMessage: ({ message: inner }) => ({
			model: { ...model, split: Resizable.update(model.split, inner).model },
		}),
	})

export const update = (model: Model, message: Message): Return => afterFits(model, step(model, message))
