import { PI, sin } from "@maple/math"
import type { FlightPhase } from "../scene3d"
import { spotsOf, type IslandSpot } from "./island-spots"
import { flightDeck } from "./flight-deck"
import type { WorldCell, WorldEntity } from "@maple/domain/http"
import { mapPalette } from "./appearance"
import type { District, SpatialView } from "./spatial-layout"
import type { Topology3D } from "./types"
import * as THREE from "three"
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js"
import { type CameraCommand, cameraRig, type Size } from "./camera"
import { type DuckClick, duckClicks } from "./critters"
import { type Child, disposeScope, group, makeScope, type Scope, type Vec3 } from "./kit"
import { MACHINE_BODY } from "./machines"
import { quacker } from "./quack"
import { selectTool, type Tool, type ToolContext, type ToolPointer } from "./tools"
import { moveTool, type Placement } from "./move-tool"
import { canPlace } from "../factory/occupancy"
import { CELL_SIZE, sceneToCell } from "../factory/grid"
import { type Layout, layoutOf, makeWorld, sceneryKey, sceneryOf, type World } from "./world"
import { Number as Num, Array as Arr, Option, Order } from "effect"

// The 3D service map: an orthographic, flat renderer (dpr 1 to 2, antialias, alpha), its demand
// or always frame loop, the camera rig and machine picking. The lazy scene chunk's entry; the view owns all DOM.

export interface SceneInput {
	readonly topology: Topology3D
	readonly selectedId: string | null
	readonly view: SpatialView
	readonly flowing: boolean
	readonly dark: boolean
	readonly command: CameraCommand
	/** The team's placed buildings (optimistic while a save is in flight). */
	readonly entities: ReadonlyArray<WorldEntity>
	/** Customize mode: buildings drag on the grid instead of selecting on click. */
	readonly editing: boolean
	readonly flight: FlightPhase
	readonly sound: boolean
	readonly reducedMotion: boolean
}

export interface SceneHandle {
	readonly update: (input: SceneInput) => void
	readonly stop: () => void
	/** Swaps the pointer tool; the select tool is active from the start. */
	readonly setTool: (tool: Tool) => void
	/** Moves a built machine without a rebuild; `null` restores its layout position. */
	readonly previewMachine: (id: string, position: Vec3 | null) => void
}

interface Built {
	readonly input: SceneInput
	readonly layout: Layout
	readonly sceneryKey: string
	readonly scenery: { readonly scope: Scope; readonly root: THREE.Group; readonly spots: IslandSpot[] }
}

/** A 60 Hz display draws every other frame. Under half the motion's 50 ms step cap, so a skipped
 * frame never costs cargo any distance at any refresh rate. */
const AMBIENT_FRAME_MS = 24

const isGroup = (child: Child): child is THREE.Group => child instanceof THREE.Group

const asGroup = (child: Child): THREE.Group => (isGroup(child) ? child : group({}, [child]))

/** How long a newly selected machine takes to spring and settle. */
const POP_MS = 450

interface Pop {
	readonly id: string
	readonly start: number
}

const noPop = (): Pop | null => null

/** An orthographic camera framed to the canvas size: one unit is one pixel at zoom 1. */
const fitFrustum = (camera: THREE.OrthographicCamera, { width, height }: Size) => {
	camera.left = Num.divideUnsafe(width, -2)
	camera.right = Num.divideUnsafe(width, 2)
	camera.top = Num.divideUnsafe(height, 2)
	camera.bottom = Num.divideUnsafe(height, -2)
	camera.updateProjectionMatrix()
}

const makeOrbit = (camera: THREE.OrthographicCamera, canvas: HTMLCanvasElement) => {
	const orbit = new OrbitControls(camera, canvas)
	// The projection is part of the drawing: pan and zoom, never orbit.
	orbit.enableRotate = false
	orbit.zoomToCursor = true
	orbit.enableDamping = true
	orbit.dampingFactor = 0.12
	orbit.screenSpacePanning = true
	orbit.mouseButtons = { LEFT: THREE.MOUSE.PAN, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN }
	orbit.touches = { ONE: THREE.TOUCH.PAN, TWO: THREE.TOUCH.DOLLY_PAN }
	orbit.minZoom = 0.05
	orbit.maxZoom = 100
	return orbit
}

const aim = (camera: THREE.Camera, event: ToolPointer, size: Size): THREE.Raycaster => {
	const raycaster = new THREE.Raycaster()
	// Ink strokes should only catch clicks close to the visible line.
	raycaster.params.Line.threshold = 0.055
	raycaster.setFromCamera(
		new THREE.Vector2(
			Num.decrement(Num.multiply(Num.divideUnsafe(event.offsetX, size.width), 2)),
			Num.increment(Num.multiply(-Num.divideUnsafe(event.offsetY, size.height), 2)),
		),
		camera,
	)
	return raycaster
}

/** Raycasts the machines, nearest first; ids from `userData.pickId`. */
const pick = (
	camera: THREE.Camera,
	machines: THREE.Object3D,
	event: ToolPointer,
	size: Size,
): ReadonlyArray<string> => {
	const raycaster = aim(camera, event, size)
	return Arr.map(
		Arr.sort(
			Arr.flatMap(
				Arr.filter(machines.children, (node) => typeof node.userData.pickId === "string"),
				(machine: THREE.Object3D) =>
					Arr.map(raycaster.intersectObject(machine, true), (hit) => ({
						id: String(machine.userData.pickId),
						hit,
					})),
			),
			Order.mapInput(Order.Number, (entry: { readonly hit: THREE.Intersection }) => entry.hit.distance),
		),
		({ id }) => id,
	)
}

/** The `duckClicks` entry of the duck hit box under the pointer, if any. Only the boxes are
 * tested: the ink outlines would pick with three's 1-unit line threshold. */
const pickDuck = (
	camera: THREE.Camera,
	scenery: THREE.Object3D,
	event: ToolPointer,
	size: Size,
): (() => DuckClick) | null => {
	const ducks: Array<THREE.Object3D> = []
	scenery.traverse((node) => {
		if (duckClicks.has(node)) ducks.push(node)
	})
	const raycaster = aim(camera, event, size)
	return Option.match(
		Arr.findFirst(ducks, (duck) => raycaster.intersectObject(duck, false).length > 0),
		{ onNone: () => null, onSome: (hit) => duckClicks.get(hit) ?? null },
	)
}

/** A ground plane at y = 0, for placement tools. */
const GROUND = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0)

/** Keeps or rebuilds the scenery under `holder`, then reconciles the world for `input`. */
const build = (
	holder: THREE.Group,
	world: World,
	input: SceneInput,
	previous: Built | null,
	flowing: () => boolean,
): Built => {
	const layout =
		previous !== null &&
		previous.input.topology === input.topology &&
		previous.input.view === input.view &&
		previous.input.entities === input.entities
			? previous.layout
			: layoutOf(input.topology, input.view, input.entities)
	const worldInput = {
		topology: input.topology,
		layout,
		view: input.view,
		selectedId: input.selectedId,
		palette: mapPalette(input.dark),
		flowing,
		buildings: layout.buildings,
	}
	const key = sceneryKey(worldInput)
	const keep = previous !== null && previous.sceneryKey === key
	if (previous !== null && !keep) {
		holder.remove(previous.scenery.root)
		disposeScope(previous.scenery.scope, previous.scenery.root)
	}
	const createScenery = () => {
		const scope = makeScope()
		const root = asGroup(sceneryOf(scope, worldInput))
		holder.add(root)
		const spots = spotsOf(root)
		// Relighting the scene or changing its layout keeps the beacon switch.
		const lit =
			previous && Arr.some(previous.scenery.spots, (s) => s.landmark === "lighthouse" && s.visible)
		if (lit) for (const spot of spots) if (spot.landmark === "lighthouse") spot.visible = true
		return { scope, root, spots }
	}
	const scenery = keep && previous !== null ? previous.scenery : createScenery()
	world.sync(worldInput)
	return { input, layout, sceneryKey: key, scenery }
}

/** Cells of grid beyond the outermost district, so a building can be dragged off the island. */
const GRID_MARGIN = 24

/** Customize mode's floor grid: one line per cell over the districts and a margin, faint ink,
 * just above the meadow. Lines fall on cell edges, since a cell's centre is `cell * CELL_SIZE`. */
const editGrid = (ink: string, districts: ReadonlyArray<District>) => {
	const toCell = (value: number) => Num.round(Num.divideUnsafe(value, CELL_SIZE), 0)
	const minX = Num.ReducerMin.combineAll([
		0,
		...Arr.map(districts, (d) => toCell(Num.subtract(d.position[0], Num.divideUnsafe(d.width, 2)))),
	])
	const maxX = Num.ReducerMax.combineAll([
		0,
		...Arr.map(districts, (d) => toCell(Num.sum(d.position[0], Num.divideUnsafe(d.width, 2)))),
	])
	const minZ = Num.ReducerMin.combineAll([
		0,
		...Arr.map(districts, (d) => toCell(Num.subtract(d.position[2], Num.divideUnsafe(d.depth, 2)))),
	])
	const maxZ = Num.ReducerMax.combineAll([
		0,
		...Arr.map(districts, (d) => toCell(Num.sum(d.position[2], Num.divideUnsafe(d.depth, 2)))),
	])
	const cells = Num.sum(
		Num.ReducerMax.combine(Num.subtract(maxX, minX), Num.subtract(maxZ, minZ)),
		Num.multiply(GRID_MARGIN, 2),
	)
	const grid = new THREE.GridHelper(Num.multiply(cells, CELL_SIZE), cells, ink, ink)
	// An even count puts lines through the centre, so shift the centre half a cell onto an edge.
	const half = Num.remainder(cells, 2) === 0 ? Num.divideUnsafe(CELL_SIZE, 2) : 0
	grid.position.set(
		Num.sum(Num.multiply(Num.round(Num.divideUnsafe(Num.sum(minX, maxX), 2), 0), CELL_SIZE), half),
		0.02,
		Num.sum(Num.multiply(Num.round(Num.divideUnsafe(Num.sum(minZ, maxZ), 2), 0), CELL_SIZE), half),
	)
	Arr.forEach([grid.material].flat(), (material) => {
		material.transparent = true
		material.opacity = 0.12
		material.depthWrite = false
	})
	return grid
}

const gridKeyOf = (dark: boolean, districts: ReadonlyArray<District>) =>
	`${dark}:${Arr.join(
		Arr.map(districts, (d) => `${d.position[0]},${d.position[2]},${d.width},${d.depth}`),
		";",
	)}`

const measure = (element: Element): Size => {
	const { width, height } = element.getBoundingClientRect()
	return { width, height }
}

export interface SceneEvents {
	readonly onFlight: (phase: FlightPhase) => void
	/** A machine click, or `null` for a miss. */
	readonly onSelect: (id: string | null) => void
	/** Customize mode dropped a building on a new, free cell. */
	readonly onMove: (id: string, cell: WorldCell) => void
}

/** Starts the scene on `canvas`, inside two wrapper divs under the `[data-scene-root]` that holds the labels. */
export function startScene(
	canvas: HTMLCanvasElement,
	initial: SceneInput,
	{ onSelect, onMove, onFlight }: SceneEvents,
): SceneHandle {
	const container = canvas.parentElement ?? canvas
	const target = container.parentElement ?? container
	const labelsRoot = canvas.closest("[data-scene-root]") ?? target
	const renderer = new THREE.WebGLRenderer({
		canvas,
		powerPreference: "high-performance",
		antialias: true,
		alpha: true,
	})
	THREE.ColorManagement.enabled = true
	renderer.outputColorSpace = THREE.SRGBColorSpace
	renderer.toneMapping = THREE.NoToneMapping
	const camera = new THREE.OrthographicCamera(0, 0, 0, 0, 0.1, 1000)
	camera.position.z = 5
	camera.lookAt(0, 0, 0)
	const scene = new THREE.Scene()
	// Scenery draws before the world; fixed holders keep that order across rebuilds.
	const sceneryHolder = new THREE.Group()
	const world = makeWorld()
	scene.add(sceneryHolder, world.root)
	const live = { input: initial }
	const flowing = () => live.input.flowing
	const state = {
		size: measure(container),
		pending: 0,
		/** Draw every frame until this time (ms), whatever the demand count. */
		awakeUntil: 0,
		raf: 0,
		last: performance.now(),
		tool: selectTool(),
		/** The machine springing from a fresh selection, and when it started (ms). */
		pop: noPop(),
		built: build(sceneryHolder, world, initial, null, flowing),
	}
	const invalidate = () => {
		state.pending = Num.ReducerMin.combine(60, Num.increment(state.pending))
	}
	const resize = () => {
		state.size = measure(container)
		renderer.setPixelRatio(Num.ReducerMin.combine(Num.ReducerMax.combine(1, window.devicePixelRatio), 2))
		renderer.setSize(state.size.width, state.size.height, true)
		fitFrustum(camera, state.size)
		invalidate()
	}
	resize()
	const orbit = makeOrbit(camera, canvas)
	orbit.addEventListener("change", invalidate)
	const rig = cameraRig(
		camera,
		orbit,
		labelsRoot,
		() => ({
			...live.input,
			flying: live.input.flight !== null,
			layout: state.built.layout,
			previews: world.previews(),
		}),
		() => state.size,
		invalidate,
	)
	let deck: ReturnType<typeof flightDeck> | null = null
	const fly = (input: SceneInput) => {
		if (input.flight === null) {
			deck?.dispose()
			deck = null
			orbit.enabled = true
			return
		}
		orbit.enabled = false
		canvas.style.cursor = ""
		deck ??= flightDeck(canvas, labelsRoot, renderer, onFlight)
		deck.setPhase(input.flight, input.sound)
	}
	fly(initial)
	const squash = (id: string, lift: number) =>
		world
			.machine(id)
			?.getObjectByName(MACHINE_BODY)
			?.scale.set(
				Num.subtract(1, Num.divideUnsafe(lift, 2)),
				Num.sum(1, lift),
				Num.subtract(1, Num.divideUnsafe(lift, 2)),
			)
	const loop = (now: number) => {
		state.raf = requestAnimationFrame(loop)
		const idle = state.pending === 0 && now > state.awakeUntil
		if (
			idle &&
			(deck === null
				? !flowing()
				: live.input.flight === "paused" ||
					(live.input.reducedMotion && live.input.flight !== "playing"))
		)
			return
		// Ambient traffic alone runs at 30 to 40 fps; camera moves and clicks draw every frame.
		if (live.input.flight !== "playing" && idle && Num.subtract(now, state.last) < AMBIENT_FRAME_MS)
			return
		const projectSpots = state.pending > 0
		state.pending = Num.ReducerMax.combine(0, Num.decrement(state.pending))
		const delta = Num.divideUnsafe(Num.subtract(now, state.last), 1000)
		state.last = now
		rig()
		if (deck !== null) {
			deck.paint(
				now,
				state.size,
				scene,
				camera,
				state.built.layout.layout,
				live.input.topology,
				!live.input.reducedMotion,
			)
			return
		}
		Arr.forEach(state.built.scenery.scope.frames, (frame) => frame(delta))
		world.frame(delta)
		if (projectSpots && !live.input.editing) {
			for (const spot of state.built.scenery.spots) {
				spot.project(camera, state.size)
				const button = labelsRoot.querySelector<HTMLElement>(`[data-island="${spot.landmark}"]`)
				if (!button) continue
				const { x, y } = spot.screen
				const inside = x >= 0 && x <= state.size.width && y >= 0 && y <= state.size.height
				button.style.visibility = inside ? "visible" : "hidden"
				if (spot.landmark === "lighthouse") button.setAttribute("aria-pressed", String(spot.visible))
				button.style.transform = `translate(${Num.subtract(x, Num.divideUnsafe(spot.width, 2))}px,${Num.subtract(y, Num.divideUnsafe(spot.height, 2))}px)`
				button.style.width = `${spot.width}px`
				button.style.height = `${spot.height}px`
			}
		}
		const pop = state.pop
		if (pop !== null) {
			// A newly selected machine squashes and springs back once, standing on its pad.
			const t = Num.divideUnsafe(Num.ReducerMax.combine(0, Num.subtract(now, pop.start)), POP_MS)
			squash(
				pop.id,
				t >= 1
					? 0
					: Num.multiply(
							Num.multiply(0.1, sin(Num.multiply(Num.multiply(t, 2.5), PI))),
							Num.subtract(1, t) ** 2,
						),
			)
			if (t >= 1) state.pop = null
		}
		renderer.render(scene, camera)
	}
	state.raf = requestAnimationFrame(loop)
	invalidate()
	const observer = new ResizeObserver(resize)
	observer.observe(container)
	const quacks = quacker()
	const previewed = new Set<string>()
	const previewMachine = (id: string, position: Vec3 | null) => {
		if (position === null) previewed.delete(id)
		else previewed.add(id)
		world.previewMachine(id, position)
		invalidate()
	}
	const placement = (): Placement => {
		const { layout, occupancy } = state.built.layout
		return {
			canPlace: (id, cell) => occupancy !== null && canPlace(occupancy, id, cell),
			cellOf: (id) => {
				const position = layout.positions.get(id)
				return position === undefined ? null : sceneToCell(position)
			},
			onMove,
		}
	}
	const tools = { select: state.tool, move: moveTool(placement) }
	const floor = {
		grid: editGrid(mapPalette(initial.dark).ink, state.built.layout.layout.districts),
		key: gridKeyOf(initial.dark, state.built.layout.layout.districts),
	}
	const disposeGrid = () => {
		scene.remove(floor.grid)
		floor.grid.geometry.dispose()
		Arr.forEach([floor.grid.material].flat(), (material) => material.dispose())
	}
	const toolFor = (input: SceneInput) =>
		input.editing && input.view === "atlas" ? tools.move : tools.select
	const spotAt = (event: ToolPointer) => {
		if (live.input.editing || deck !== null) return null
		for (const spot of state.built.scenery.spots) if (spot.contains(event)) return spot
		return null
	}
	const activate = (spot: IslandSpot | null) => {
		if (!spot || live.input.editing || deck !== null) return false
		if (spot.landmark === "seaplane") onFlight("ready")
		else {
			const duration = spot.trigger(live.input.reducedMotion)
			state.awakeUntil = Num.ReducerMax.combine(state.awakeUntil, Num.sum(performance.now(), duration))
			invalidate()
		}
		return true
	}
	const keyboardSpot = (event: Event) => {
		if (!(event.target instanceof HTMLElement)) return
		const landmark = event.target.dataset.island
		if (landmark === undefined) return
		for (const spot of state.built.scenery.spots) if (spot.landmark === landmark) activate(spot)
	}
	const context: ToolContext = {
		camera,
		size: () => state.size,
		pickMachines: (event) => pick(camera, world.machines, event, state.size),
		activateSpot: (event) => activate(spotAt(event)),
		pickDuck: (event) => pickDuck(camera, state.built.scenery.root, event, state.size),
		pickGround: (event) => aim(camera, event, state.size).ray.intersectPlane(GROUND, new THREE.Vector3()),
		selectedId: () => live.input.selectedId,
		select: onSelect,
		quack: (count) => quacks.quack(count),
		wake: (ms) => {
			state.awakeUntil = Num.ReducerMax.combine(state.awakeUntil, Num.sum(performance.now(), ms))
		},
		invalidate,
		previewMachine,
		holdPan: (held) => {
			orbit.enablePan = !held
		},
	}
	const onPointerDown = (event: PointerEvent) => deck === null && state.tool.pointerDown?.(event, context)
	const onPointerMove = (event: PointerEvent) => {
		if (deck !== null) return
		if (state.tool === tools.select)
			canvas.style.cursor = event.buttons === 0 && spotAt(event) ? "pointer" : state.tool.cursor
		state.tool.pointerMove?.(event, context)
	}
	const onPointerUp = (event: PointerEvent) => deck === null && state.tool.pointerUp?.(event, context)
	const onPointerCancel = () => state.tool.pointerCancel?.(context)
	const onClick = (event: MouseEvent) => deck === null && state.tool.click?.(event, context)
	target.addEventListener("pointerdown", onPointerDown)
	target.addEventListener("pointermove", onPointerMove)
	window.addEventListener("pointerup", onPointerUp)
	window.addEventListener("pointercancel", onPointerCancel)
	target.addEventListener("click", onClick)
	labelsRoot.addEventListener("click", keyboardSpot)
	const handle: SceneHandle = {
		update: (input) => {
			const previous = live.input
			live.input = input
			if (input.flight !== previous.flight || input.sound !== previous.sound) {
				fly(input)
				invalidate()
			}
			const changed =
				previous.topology !== input.topology ||
				previous.view !== input.view ||
				previous.selectedId !== input.selectedId ||
				previous.dark !== input.dark ||
				previous.entities !== input.entities
			if (changed) state.built = build(sceneryHolder, world, input, state.built, flowing)
			// A placed building rebuilds at its cell: the drag's preview has done its job.
			if (previous.entities !== input.entities)
				Arr.forEach([...previewed], (id) => previewMachine(id, null))
			handle.setTool(toolFor(input))
			const districts = state.built.layout.layout.districts
			const gridKey = gridKeyOf(input.dark, districts)
			if (gridKey !== floor.key) {
				disposeGrid()
				floor.grid = editGrid(mapPalette(input.dark).ink, districts)
				floor.key = gridKey
				scene.add(floor.grid)
			}
			floor.grid.visible = input.editing && input.view === "atlas"
			// A pop ends at rest the moment its machine is deselected or the map stops moving.
			const pop = state.pop
			if (pop !== null && (pop.id !== input.selectedId || !input.flowing)) {
				squash(pop.id, 0)
				state.pop = null
			}
			// Motion allowed is `flowing`, so a paused or reduced-motion map selects without the pop.
			if (input.selectedId !== null && input.selectedId !== previous.selectedId && input.flowing) {
				const start = performance.now()
				state.pop = { id: input.selectedId, start }
				state.awakeUntil = Num.ReducerMax.combine(state.awakeUntil, Num.sum(start, POP_MS))
			}
			// A camera command changes no scene prop, but the zoom still needs frames to land.
			if (
				changed ||
				input.flowing !== previous.flowing ||
				input.editing !== previous.editing ||
				input.command.serial !== previous.command.serial
			)
				invalidate()
		},
		setTool: (tool) => {
			if (tool === state.tool) return
			state.tool.deactivate?.(context)
			orbit.enablePan = true
			state.tool = tool
			canvas.style.cursor = tool.cursor
			invalidate()
		},
		previewMachine,
		stop: () => {
			cancelAnimationFrame(state.raf)
			observer.disconnect()
			target.removeEventListener("pointerdown", onPointerDown)
			target.removeEventListener("pointermove", onPointerMove)
			window.removeEventListener("pointerup", onPointerUp)
			window.removeEventListener("pointercancel", onPointerCancel)
			target.removeEventListener("click", onClick)
			labelsRoot.removeEventListener("click", keyboardSpot)
			orbit.removeEventListener("change", invalidate)
			orbit.dispose()
			deck?.dispose()
			quacks.close()
			world.dispose()
			disposeScope(state.built.scenery.scope, state.built.scenery.root)
			disposeGrid()
			renderer.dispose()
			renderer.forceContextLoss()
		},
	}
	scene.add(floor.grid)
	floor.grid.visible = initial.editing && initial.view === "atlas"
	handle.setTool(toolFor(initial))
	return handle
}
