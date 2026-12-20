import { WORLD_OPS_MAX, WorldDocument, WorldEntity, WorldOp } from "@maple/domain/http"
import { Number as Num, Option, Result, Schema, Array as Arr } from "effect"
import { defineMessageUnion } from "@maple/views/data/tagged-union"
import { LoadFailure } from "@maple/views/data/load-failure"
import * as ToggleGroup from "@maple/views/kit/toggle-group.helpers"
import {
	applyEdit,
	BatchOutcome,
	EditCommand,
	type EditResult,
	initialEdits,
	MoveBuilding,
	outstandingOps,
	settleBatch,
	redo,
	undo,
	type WorldEdits,
} from "./factory/edits"
import type { SceneEvents, SceneHandle, SceneInput } from "./three/scene"

// The 3D viewport's own state: the Atlas or
// Cascade perspective, the traffic toggle and the camera command. The scene itself runs in a
// Mount that `import()`s `./three/scene`, so three never reaches the startup bundle.

/** The scene chunk failed to load, or WebGL failed to start. */
export class SceneStartError extends Schema.TaggedError<SceneStartError>()(
	"@maple/web/service-map/SceneStartError",
	{ message: Schema.String, cause: Schema.Defect() },
) {}

/** `WorldEdits` holds Maps, so the model carries it boxed, as the page boxes its bundles. */
export class WorldEditsBox {
	constructor(readonly value: WorldEdits) {}
}

export const Perspective = Schema.Literals(["atlas", "cascade"])

export type Perspective = typeof Perspective.Type

export const CameraCommand = Schema.Struct({
	action: Schema.Literals(["reset", "in", "out"]),
	serial: Schema.Number,
})

export type CameraCommand = typeof CameraCommand.Type

export const FlightPhase = Schema.NullOr(Schema.Literals(["ready", "playing", "paused", "won", "lost"]))
export type FlightPhase = typeof FlightPhase.Type

export const Model = Schema.Struct({
	perspective: Perspective,
	flight: FlightPhase,
	sound: Schema.Boolean,
	night: Schema.NullOr(Schema.Boolean),
	showLabels: Schema.Boolean,
	perspectiveGroup: ToggleGroup.Model,
	/** The traffic toggle; `null` until clicked, so it follows the system's reduced-motion setting. */
	traffic: Schema.NullOr(Schema.Boolean),
	command: CameraCommand,
	/** The `<html>` theme, read by a Mount; `null` until it ran. */
	isDark: Schema.NullOr(Schema.Boolean),
	/** WebGL could not start: the fallback shows instead. */
	isFailed: Schema.Boolean,
	/** The org's shared factory: what the server confirmed, the optimistic edits and history. */
	world: Schema.instanceOf(WorldEditsBox),
	/** The world is requested once the theme resolves; the canvas waits for it. */
	worldState: Schema.Literals(["idle", "loading", "ready", "failed"]),
	/** Customize mode: buildings drag on the grid and the edit panel shows. */
	isEditing: Schema.Boolean,
	/** A batch is in flight; later edits wait and go out as the next one. */
	isSaving: Schema.Boolean,
	/** Retained across transport failures until the server confirms the batch's outcome. */
	pendingSave: Schema.NullOr(Schema.Struct({ ops: Schema.Array(WorldOp), retry: Schema.Boolean })),
	/** The last batch failed in transport; the edits stay on screen until a retry lands. */
	isSaveFailed: Schema.Boolean,
	/** Serial of the batch in flight: a late answer to an older one is ignored. */
	batch: Schema.Number,
	/** Why the server refused the last batch for good; cleared by the next edit. */
	rejection: Schema.NullOr(Schema.String),
	/** The last batch hit a teammate's newer change, now on screen; cleared by the next edit. */
	isConflicted: Schema.Boolean,
})

export type Model = typeof Model.Type

export const Message = defineMessageUnion({
	GotPerspectiveMessage: { message: ToggleGroup.Message },
	ChangedFlight: { phase: FlightPhase },
	ClickedSound: {},
	ClickedLight: {},
	ClickedLabels: {},
	/** `isFlowing`: what the button showed, since the default depends on reduced motion. */
	ClickedTraffic: { isFlowing: Schema.Boolean },
	ClickedCamera: { action: Schema.Literals(["reset", "in", "out"]) },
	/** A machine, sign or belt tag picked (already toggled), or `null` for empty paper. */
	PickedNode: { nodeId: Schema.NullOr(Schema.String) },
	FailedScene: {},
	ResolvedTheme: { isDark: Schema.Boolean },
	ClickedCustomize: {},
	ClickedDoneCustomizing: {},
	ClickedUndo: {},
	ClickedRedo: {},
	ClickedRetrySave: {},
	ClickedRetryLoad: {},
	/** A drop on the canvas or a choice in the edit panel. */
	EditedWorld: { command: EditCommand },
	/** The parent's answer to `RequestedWorld`. */
	LoadedWorld: { result: Schema.Result(WorldDocument, LoadFailure) },
	/** The parent's answer to `SavedWorldOps`, for the batch with that serial. */
	SettledWorldOps: { batch: Schema.Number, result: Schema.Result(BatchOutcome, LoadFailure) },
})

export type Message = typeof Message.Type

/** The parent owns the transport (the page calls the API, the lab keeps the world in memory). */
export const OutMessage = defineMessageUnion({
	Selected: { nodeId: Schema.NullOr(Schema.String) },
	RequestedWorld: {},
	SavedWorldOps: { batch: Schema.Number, ops: Schema.Array(WorldOp) },
})

export type OutMessage = typeof OutMessage.Type

// Scene input: the Mount reads it from data attributes, so a re-render patches, never remounts.

const Node3D = Schema.Struct({
	id: Schema.String,
	label: Schema.String,
	kind: Schema.Literals(["edge", "service", "database", "queue", "external"]),
	namespace: Schema.String,
	platform: Schema.Literals(["kubernetes", "cloudflare", "gcp", "lambda", "web", "unknown"]),
	runtime: Schema.optional(Schema.String),
	throughput: Schema.Number,
	errorRate: Schema.Number,
	hasSampling: Schema.optional(Schema.Boolean),
	dimmed: Schema.optional(Schema.Boolean),
	p95LatencyMs: Schema.optional(Schema.Number),
	system: Schema.optional(Schema.String),
})

const Edge3D = Schema.Struct({
	source: Schema.String,
	target: Schema.String,
	callsPerSecond: Schema.Number,
	errorRate: Schema.Number,
	hasSampling: Schema.optional(Schema.Boolean),
	dimmed: Schema.optional(Schema.Boolean),
	avgLatencyMs: Schema.Number,
	maxLatencyMs: Schema.optional(Schema.Number),
	relation: Schema.optional(Schema.Literal("hyperdrive-origin")),
	p95LatencyMs: Schema.optional(Schema.Number),
})

export const Topology = Schema.Struct({ nodes: Schema.Array(Node3D), edges: Schema.Array(Edge3D) })

export const SceneState = Schema.Struct({
	selectedId: Schema.NullOr(Schema.String),
	view: Perspective,
	flowing: Schema.Boolean,
	dark: Schema.Boolean,
	editing: Schema.Boolean,
	flight: FlightPhase,
	sound: Schema.Boolean,
	reducedMotion: Schema.Boolean,
})

/** What the scene draws of the world: the optimistic entities. Customize is in `SceneState`, so
 * toggling it keeps the entities (and the layout built from them) as they are. */
export const SceneWorld = Schema.Struct({ entities: Schema.Array(WorldEntity) })

export type SceneWorld = typeof SceneWorld.Type

export const TOPOLOGY_ATTRIBUTE = "data-scene-topology"

export const WORLD_ATTRIBUTE = "data-scene-world"

export const STATE_ATTRIBUTE = "data-scene-state"

export const COMMAND_ATTRIBUTE = "data-scene-command"

const decodeTopology = Schema.decodeUnknownOption(Schema.fromJsonString(Topology))

const decodeState = Schema.decodeUnknownOption(Schema.fromJsonString(SceneState))

const decodeCommand = Schema.decodeUnknownOption(Schema.fromJsonString(CameraCommand))

const decodeWorld = Schema.decodeUnknownOption(Schema.fromJsonString(SceneWorld))

/** The last raw attribute and what it decoded to: an unchanged string keeps its object. */
interface Decoded<A> {
	raw: string | null
	value: Option.Option<A>
}

/** Decodes `raw` only when it changed since the last read. */
const decodeOnce = <A>(memo: Decoded<A>, raw: string | null, decode: (raw: string) => Option.Option<A>) => {
	if (raw !== memo.raw || Option.isNone(memo.value)) {
		memo.raw = raw
		memo.value = decode(raw ?? "")
	}
	return memo.value
}

interface InputMemo {
	readonly topology: Decoded<typeof Topology.Type>
	readonly world: Decoded<SceneWorld>
}

const inputMemo = (): InputMemo => ({
	topology: { raw: null, value: Option.none() },
	world: { raw: null, value: Option.none() },
})

/** The four attributes as one `SceneInput`; `None` while any is missing or malformed. A selection
 * or zoom re-reads only the small state and command: the topology and world decode on change, and
 * keep their objects otherwise, since the scene compares them by reference. */
const readInput = (element: Element, memo: InputMemo): Option.Option<SceneInput> =>
	Option.all({
		topology: decodeOnce(memo.topology, element.getAttribute(TOPOLOGY_ATTRIBUTE), decodeTopology),
		state: decodeState(element.getAttribute(STATE_ATTRIBUTE) ?? ""),
		command: decodeCommand(element.getAttribute(COMMAND_ATTRIBUTE) ?? ""),
		world: decodeOnce(memo.world, element.getAttribute(WORLD_ATTRIBUTE), decodeWorld),
	}).pipe(
		Option.map(({ topology, state, command, world }) => ({
			topology,
			...state,
			command,
			entities: world.entities,
		})),
	)

export const init = (): Model => ({
	perspective: "atlas",
	flight: null,
	sound: false,
	night: null,
	showLabels: true,
	perspectiveGroup: ToggleGroup.init({ label: "Map perspective", values: ["atlas"] }),
	traffic: null,
	command: { action: "reset", serial: 0 },
	isDark: null,
	isFailed: false,
	world: new WorldEditsBox(initialEdits([])),
	worldState: "idle",
	isEditing: false,
	isSaving: false,
	pendingSave: null,
	isSaveFailed: false,
	batch: 0,
	rejection: null,
	isConflicted: false,
})

/** Entering 3D again starts the view over. The world is fetched again (teammates may have
 * changed it) unless edits are unsent or a batch is in flight: those survive a trip to 2D, so a
 * late answer never lands on an empty world. */
export const reenter = (previous: Model): Model =>
	previous.pendingSave === null && outstandingOps(previous.world.value).length === 0
		? init()
		: {
				...init(),
				world: previous.world,
				worldState: previous.worldState,
				isSaving: previous.isSaving,
				pendingSave: previous.pendingSave,
				isSaveFailed: previous.isSaveFailed,
				batch: previous.batch,
				rejection: previous.rejection,
				isConflicted: previous.isConflicted,
			}

const decodePerspective = Schema.decodeUnknownOption(Perspective)

export const update = (model: Model, message: Message): Step =>
	Message.match<Step>(message, {
		// The newly pressed value, if it is a perspective; a release changes nothing.
		GotPerspectiveMessage: ({ message: inner }) => {
			const next = ToggleGroup.update(model.perspectiveGroup, inner)
			const picked = Option.flatMap(
				Arr.findFirst(next.values, (value) => value !== model.perspective),
				decodePerspective,
			)
			const perspective = Option.getOrElse(picked, () => model.perspective)
			return {
				model: {
					...model,
					perspective,
					perspectiveGroup: { ...next, values: [perspective] },
					// Cascade is never customized: leaving Atlas ends Customize.
					isEditing: model.isEditing && perspective === "atlas",
				},
			}
		},
		ClickedLabels: () => ({ model: { ...model, showLabels: !model.showLabels } }),
		ClickedLight: () => ({ model: { ...model, night: !(model.night ?? model.isDark) } }),
		ClickedSound: () => ({ model: { ...model, sound: !model.sound } }),
		ChangedFlight: ({ phase }) => ({
			model:
				model.isEditing || model.isFailed || (model.flight === null && phase !== "ready")
					? model
					: { ...model, flight: phase },
		}),
		ClickedTraffic: ({ isFlowing }) => ({ model: { ...model, traffic: !isFlowing } }),
		ClickedCamera: ({ action }) => ({
			model: { ...model, command: { action, serial: Num.increment(model.command.serial) } },
		}),
		PickedNode: ({ nodeId }) => ({ model, outMessage: OutMessage.Selected({ nodeId }) }),
		FailedScene: () => ({ model: { ...model, flight: null, isFailed: true } }),
		// The theme resolving is the viewport's first moment: ask for the world once.
		ResolvedTheme: ({ isDark }) =>
			model.worldState === "idle"
				? {
						model: { ...model, isDark, worldState: "loading" },
						outMessage: OutMessage.RequestedWorld(),
					}
				: { model: { ...model, isDark } },
		ClickedCustomize: () =>
			model.worldState !== "ready" || model.isFailed || model.flight !== null
				? { model }
				: { model: { ...withPerspective(model, "atlas"), isEditing: true } },
		ClickedDoneCustomizing: () => ({ model: { ...model, isEditing: false } }),
		ClickedUndo: () => editStep(model, undo(model.world.value)),
		ClickedRedo: () => editStep(model, redo(model.world.value)),
		ClickedRetrySave: () => flush({ ...model, isSaveFailed: false }),
		ClickedRetryLoad: () =>
			model.worldState === "failed"
				? { model: { ...model, worldState: "loading" }, outMessage: OutMessage.RequestedWorld() }
				: { model },
		EditedWorld: ({ command }) =>
			model.worldState !== "ready" || !model.isEditing
				? { model }
				: editStep(model, applyEdit(model.world.value, command)),
		// Only the answer to a pending load: a late one would replace a world already being edited.
		LoadedWorld: ({ result }) =>
			model.worldState !== "loading"
				? { model }
				: Result.match(result, {
						onSuccess: (document) => ({
							model: {
								...model,
								world: new WorldEditsBox(initialEdits(document.entities)),
								worldState: "ready" as const,
							},
						}),
						// The map still draws the automatic layout; Customize stays off.
						onFailure: () => ({ model: { ...model, worldState: "failed" as const } }),
					}),
		SettledWorldOps: ({ batch, result }) =>
			batch !== model.batch || !model.isSaving
				? { model }
				: Result.match(result, {
						onSuccess: (outcome) => {
							const settled = settleBatch(
								model.world.value,
								outcome,
								model.pendingSave?.retry ? model.pendingSave.ops : [],
							)
							return flush({
								...model,
								world: new WorldEditsBox(settled.state),
								isSaving: false,
								pendingSave: null,
								rejection: outcome._tag === "Rejected" ? outcome.message : model.rejection,
								isConflicted: settled.conflicted || model.isConflicted,
							})
						},
						onFailure: () => ({ model: { ...model, isSaving: false, isSaveFailed: true } }),
					}),
	})

/** A step: the next model and, when the page must act, what for. Focus moves are the page's. */
export type Step = Readonly<{ model: Model; outMessage?: OutMessage }>

/** Sends what is on screen but not yet stored, one batch at a time. */
const flush = (model: Model): Step => {
	if (model.worldState !== "ready" || model.isSaving || model.isSaveFailed) return { model }
	// Resolve an uncertain write before diffing newer edits, even when Undo
	// brought the screen back to the last confirmed state.
	const ops = model.pendingSave?.ops ?? Arr.take(outstandingOps(model.world.value), WORLD_OPS_MAX)
	if (ops.length === 0) return { model }
	const batch = Num.increment(model.batch)
	return {
		model: { ...model, isSaving: true, pendingSave: { ops, retry: model.pendingSave !== null }, batch },
		outMessage: OutMessage.SavedWorldOps({ batch, ops }),
	}
}

const editStep = (model: Model, result: EditResult): Step =>
	// A new edit is also a retry of a failed save.
	result.state === model.world.value
		? { model }
		: flush({
				...model,
				world: new WorldEditsBox(result.state),
				isSaveFailed: false,
				rejection: null,
				isConflicted: false,
			})

const withPerspective = (model: Model, perspective: Perspective): Model => ({
	...model,
	perspective,
	perspectiveGroup: { ...model.perspectiveGroup, values: [perspective] },
})

export type SceneMessage =
	| ReturnType<typeof Message.ChangedFlight>
	| ReturnType<typeof Message.PickedNode>
	| ReturnType<typeof Message.FailedScene>
	| ReturnType<typeof Message.EditedWorld>

export type StartScene = (canvas: HTMLCanvasElement, initial: SceneInput, events: SceneEvents) => SceneHandle

/** Starts the scene and feeds it attribute changes; a topology string that did not change keeps its object. */
export const attach = (
	canvas: HTMLCanvasElement,
	startScene: StartScene,
	emit: (message: SceneMessage) => void,
	memo: InputMemo = inputMemo(),
): Option.Option<() => void> =>
	Option.map(readInput(canvas, memo), (initial) => {
		const handle = startScene(canvas, initial, {
			onFlight: (phase) => emit(Message.ChangedFlight({ phase })),
			onSelect: (nodeId) => emit(Message.PickedNode({ nodeId })),
			onMove: (nodeId, cell) =>
				emit(Message.EditedWorld({ command: MoveBuilding.make({ nodeId, cell }) })),
		})
		const observer = new MutationObserver(() =>
			Option.map(readInput(canvas, memo), (input) => handle.update(input)),
		)
		observer.observe(canvas, {
			attributes: true,
			attributeFilter: [TOPOLOGY_ATTRIBUTE, STATE_ATTRIBUTE, COMMAND_ATTRIBUTE, WORLD_ATTRIBUTE],
		})
		return () => {
			observer.disconnect()
			handle.stop()
		}
	})
