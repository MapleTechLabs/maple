import { PI, SQRT2, abs, tan } from "@maple/math"
import { encodeJson } from "@maple/views/data/request-key"
import { Number as Num, Array as Arr, String as Str, Option, Order } from "effect"
import { connectedIds, type SpatialView } from "./spatial-layout"
import type { Topology3D } from "./types"
import * as THREE from "three"
import type { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js"
import type { Vec3 } from "./kit"
import type { Layout } from "./world"

// The camera rig. The camera and HTML labels share
// one projection; labels are the `[data-scene-label]` elements under the scene root.

export interface CameraCommand {
	readonly action: "reset" | "in" | "out"
	readonly serial: number
}

export interface RigInput {
	readonly topology: Topology3D
	readonly layout: Layout
	readonly view: SpatialView
	readonly selectedId: string | null
	readonly command: CameraCommand
	readonly flying: boolean
	/** Machines dragged in Customize, where they stand now: their labels follow the drag. */
	readonly previews?: ReadonlyMap<string, Vec3>
}

export interface Size {
	readonly width: number
	readonly height: number
}

const vector = (p: Vec3) => new THREE.Vector3(...p)

/** 2:1 isometric, the pixel-art convention: 45° azimuth, about 30° elevation. */
const ISOMETRIC = new THREE.Vector3(1, Num.multiply(SQRT2, tan(Num.divideUnsafe(PI, 6))), 1)
	.normalize()
	.multiplyScalar(400)

/** Frame a little meadow around the zones, so a small topology still shows the
 * forest edge on reset without shrinking a large map much. */
const FRAME_MARGIN = 2.5

const LABEL_ATTRIBUTE = "data-scene-label"

const boundsOf = (layout: Layout["layout"]) => {
	const points = Arr.flatMap(layout.districts, (district) =>
		Arr.flatMap([-1, 1], (x) =>
			Arr.map(
				[-1, 1],
				(z) =>
					new THREE.Vector3(
						Num.sum(
							district.position[0],
							Num.multiply(x, Num.sum(Num.divideUnsafe(district.width, 2), FRAME_MARGIN)),
						),
						district.position[1],
						Num.sum(
							district.position[2],
							Num.multiply(z, Num.sum(Num.divideUnsafe(district.depth, 2), FRAME_MARGIN)),
						),
					),
			),
		),
	)
	for (const point of layout.positions.values()) points.push(vector(point).add(new THREE.Vector3(0, 4, 0)))
	return { points, center: new THREE.Box3().setFromPoints(points).getCenter(new THREE.Vector3()) }
}

/** Fit a separate camera for the flight so exiting restores the analyst's view. */
export function flightCamera(base: THREE.OrthographicCamera, layout: Layout["layout"], size: Size) {
	const camera = base.clone()
	fitCamera(camera, boundsOf(layout), size.width)
	camera.updateMatrixWorld()
	return camera
}

function fitCamera(camera: THREE.OrthographicCamera, bounds: ReturnType<typeof boundsOf>, width: number) {
	const probe = new THREE.Vector3()
	camera.position.copy(bounds.center).add(ISOMETRIC)
	camera.lookAt(bounds.center)
	camera.zoom = 1
	camera.updateProjectionMatrix()
	camera.updateMatrixWorld()
	let left = Infinity,
		right = -Infinity,
		top = -Infinity,
		bottom = Infinity
	for (const point of bounds.points) {
		probe.copy(point).project(camera)
		left = Num.ReducerMin.combine(left, probe.x)
		right = Num.ReducerMax.combine(right, probe.x)
		top = Num.ReducerMax.combine(top, probe.y)
		bottom = Num.ReducerMin.combine(bottom, probe.y)
	}
	const shift = new THREE.Vector3()
		.setFromMatrixColumn(camera.matrixWorld, 0)
		.multiplyScalar(
			Num.divideUnsafe(Num.multiply(Num.sum(left, right), Num.subtract(camera.right, camera.left)), 4),
		)
		.addScaledVector(
			new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1),
			Num.divideUnsafe(Num.multiply(Num.sum(top, bottom), Num.subtract(camera.top, camera.bottom)), 4),
		)
	camera.position.add(shift)
	const framing = width < 600 ? 1.63 : 1.66
	camera.zoom = Num.ReducerMin.combine(
		Num.divideUnsafe(framing, Num.subtract(right, left)),
		Num.divideUnsafe(framing, Num.subtract(top, bottom)),
	)
	const target = bounds.center.clone().add(shift)
	camera.updateProjectionMatrix()
	return target
}

/** The rig's memo, rebuilt when the topology or the layout changes. */
const derive = (input: RigInput) => ({
	input,
	linksById: new Map(Arr.map(input.layout.links, (link) => [link.id, link])),
	nodesById: new Map(Arr.map(input.topology.nodes, (node) => [node.id, node])),
	labelRevision: encodeJson([
		Arr.map(input.topology.nodes, (node) => [node.id, node.label, node.throughput, node.dimmed]),
		Arr.map(input.layout.links, (link) => [link.id, link.edge.callsPerSecond]),
	]),
	layoutKey: encodeJson([...input.layout.layout.positions]),
	/** Which nodes the frame must fit: moving a building in Customize keeps the user's camera. */
	fitKey: encodeJson(Arr.sort([...input.layout.layout.positions.keys()], Order.String)),
	bounds: boundsOf(input.layout.layout),
})

/** What the rig remembers between frames to decide whether the camera may move on its own. */
export interface FrameMemory {
	readonly view: string
	readonly fitKey: string
	readonly size: Size
	readonly selectedId: string | null
	/** The user took the view: panned, zoomed, or picked a node (from the canvas, a label or a key). */
	readonly userMoved: boolean
}

export interface FrameNext {
	readonly view: string
	readonly fitKey: string
	readonly size: Size
	readonly selectedId: string | null
	readonly reset: boolean
}

/** `fit` frames the whole map; `shift` keeps the top-left corner over a resize; `none` leaves it.
 * The first frame, a view switch and Reset always fit. A resize or a new node set fits only
 * until the user takes the view; a selection counts, since its panel resizes the canvas. */
export const frameStep = (
	memory: FrameMemory | null,
	next: FrameNext,
): { readonly step: "fit" | "shift" | "none"; readonly memory: FrameMemory } => {
	const settled = { view: next.view, fitKey: next.fitKey, size: next.size, selectedId: next.selectedId }
	if (memory === null || next.reset || memory.view !== next.view)
		return { step: "fit", memory: { ...settled, userMoved: false } }
	const userMoved = memory.userMoved || memory.selectedId !== next.selectedId
	const resized = memory.size.width !== next.size.width || memory.size.height !== next.size.height
	if (!userMoved && (resized || memory.fitKey !== next.fitKey))
		return { step: "fit", memory: { ...settled, userMoved: false } }
	return { step: resized ? "shift" : "none", memory: { ...settled, userMoved } }
}

/** The camera move that keeps the view's top-left corner in place when the canvas goes from
 * `from` to `to`: the frustum is centred on the camera and one unit is one pixel at zoom 1. */
export const anchorShift = (camera: THREE.OrthographicCamera, from: Size, to: Size): THREE.Vector3 =>
	new THREE.Vector3()
		.setFromMatrixColumn(camera.matrixWorld, 0)
		.multiplyScalar(
			Num.divideUnsafe(Num.divideUnsafe(Num.subtract(to.width, from.width), 2), camera.zoom),
		)
		.addScaledVector(
			new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1),
			Num.divideUnsafe(Num.divideUnsafe(-Num.subtract(to.height, from.height), 2), camera.zoom),
		)

interface RigState {
	frame: FrameMemory | null
	lastCommand: number
	lastProjection: string
	memo: ReturnType<typeof derive>
}

/** The rig's frame: fit or shift by `frameStep`, zoom on a command, then place labels. */
export const cameraRig = (
	camera: THREE.OrthographicCamera,
	orbit: OrbitControls,
	labelsRoot: Element,
	read: () => RigInput,
	size: () => Size,
	invalidate: () => void,
): (() => void) => {
	const state: RigState = { frame: null, lastCommand: -1, lastProjection: "", memo: derive(read()) }
	const probe = new THREE.Vector3()
	const takeView = () => {
		if (state.frame !== null) state.frame = { ...state.frame, userMoved: true }
	}
	orbit.addEventListener("start", takeView)
	return () => {
		const input = read()
		if (state.memo.input.topology !== input.topology || state.memo.input.layout !== input.layout)
			state.memo = derive(input)
		const { bounds, layoutKey, fitKey, linksById, nodesById, labelRevision } = state.memo
		const { view, command, selectedId, topology } = input
		if (input.flying) {
			state.lastProjection = ""
			return
		}
		const { layout } = input.layout
		const { width, height } = size()
		const frameKey = `${view}:${width}:${height}:${fitKey}`
		const newCommand = state.lastCommand !== command.serial
		const previousSize = state.frame?.size ?? { width, height }
		const decided = frameStep(state.frame, {
			view,
			fitKey,
			size: { width, height },
			selectedId,
			reset: newCommand && command.action === "reset",
		})
		state.frame = decided.memory
		if (decided.step === "fit") {
			orbit.target.copy(fitCamera(camera, bounds, width))
			invalidate()
		} else if (decided.step === "shift") {
			const shift = anchorShift(camera, previousSize, { width, height })
			camera.position.add(shift)
			orbit.target.add(shift)
			invalidate()
		}
		if (newCommand && command.action !== "reset" && decided.step !== "fit") {
			takeView()
			camera.zoom = THREE.MathUtils.clamp(
				Num.multiply(camera.zoom, command.action === "in" ? 1.25 : 0.8),
				0.05,
				100,
			)
			camera.updateProjectionMatrix()
		}
		state.lastCommand = command.serial
		orbit.update()
		camera.updateMatrixWorld()
		const labels = Arr.flatMap([...labelsRoot.querySelectorAll(`[${LABEL_ATTRIBUTE}]`)], (element) =>
			element instanceof HTMLElement
				? [[element.getAttribute(LABEL_ATTRIBUTE) ?? "", element] as const]
				: [],
		)
		const previews = input.previews ?? new Map<string, Vec3>()
		const previewKey = Arr.join(
			Arr.map([...previews], ([id, p]) => `${id}@${p[0]},${p[1]},${p[2]}`),
			";",
		)
		const projectionKey = `${frameKey}:${layoutKey}:${previewKey}:${selectedId}:${labelRevision}:${labels.length}:${camera.zoom}:${Arr.join(Arr.map(camera.matrixWorld.elements, String), ",")}`
		if (state.lastProjection === projectionKey) return
		state.lastProjection = projectionKey
		projectLabels({
			camera,
			probe,
			labels,
			topology,
			layout,
			previews,
			selectedId,
			linksById,
			nodesById,
			width,
			height,
		})
	}
}

type Memo = ReturnType<typeof derive>

/** Declutter labels in screen space. The selected service wins every collision, namespace
 * signs outrank rate tags; the full keyboard-accessible inventory stays in the inspector. */
const projectLabels = ({
	camera,
	probe,
	labels,
	topology,
	layout,
	previews,
	selectedId,
	linksById,
	nodesById,
	width: sizeWidth,
	height: sizeHeight,
}: {
	camera: THREE.OrthographicCamera
	probe: THREE.Vector3
	labels: ReadonlyArray<readonly [string, HTMLElement]>
	topology: Topology3D
	layout: Layout["layout"]
	previews: ReadonlyMap<string, Vec3>
	selectedId: string | null
	linksById: Memo["linksById"]
	nodesById: Memo["nodesById"]
	width: number
	height: number
}) => {
	const related = connectedIds(topology, selectedId)
	const occupied = Arr.map(
		Arr.filter(labels, ([id]) => Str.startsWith("overlay:")(id)),
		([, element]) => ({
			x: Num.sum(element.offsetLeft, Num.divideUnsafe(element.offsetWidth, 2)),
			y: Num.sum(element.offsetTop, Num.divideUnsafe(element.offsetHeight, 2)),
			width: element.offsetWidth,
			height: element.offsetHeight,
		}),
	)
	const priority = (id: string) =>
		id === selectedId
			? 4
			: related?.has(id)
				? 3
				: nodesById.has(id)
					? nodesById.get(id)?.dimmed
						? 1
						: 2
					: Str.startsWith("district:")(id)
						? 1.5
						: linksById.has(id)
							? 0.5
							: 0
	const entries = Arr.map(
		Arr.sort(
			labels,
			Order.combine(
				Order.flip(Order.mapInput(Order.Number, ([id]: (typeof labels)[number]) => priority(id))),
				Order.flip(
					Order.mapInput(
						Order.Number,
						([id]: (typeof labels)[number]) => nodesById.get(id)?.throughput ?? 0,
					),
				),
			),
		),
		([id, element]) => ({ id, element, width: element.offsetWidth, height: element.offsetHeight }),
	)
	for (const { id, element, width, height } of entries) {
		const position = previews.get(id) ?? layout.positions.get(id)
		const link = linksById.get(id)
		const district = position
			? undefined
			: Option.getOrUndefined(Arr.findFirst(layout.districts, (item) => `district:${item.id}` === id))
		if (position) probe.set(position[0], position[1], Num.sum(position[2], 1.3))
		else if (district)
			probe.set(
				Num.sum(Num.subtract(district.position[0], Num.divideUnsafe(district.width, 2)), 0.35),
				district.position[1],
				Num.sum(district.position[2], Num.divideUnsafe(district.depth, 2)),
			)
		else if (link) probe.copy(link.signPosition)
		else continue
		probe.project(camera)
		const x = Num.multiply(Num.sum(Num.multiply(probe.x, 0.5), 0.5), sizeWidth)
		const y = Num.sum(
			Num.multiply(Num.sum(Num.multiply(-probe.y, 0.5), 0.5), sizeHeight),
			district ? 8 : link ? -height : 4,
		)
		const hidden =
			(Boolean(position) && related !== null && !related.has(id)) ||
			probe.z < -1 ||
			probe.z > 1 ||
			x < 20 ||
			x > Num.subtract(sizeWidth, 20) ||
			y < 20 ||
			y > Num.subtract(sizeHeight, 25) ||
			Arr.some(
				occupied,
				(other) =>
					abs(Num.subtract(other.x, x)) <
						Num.sum(Num.divideUnsafe(Num.sum(other.width, width), 2), 6) &&
					abs(Num.subtract(other.y, Num.sum(y, Num.divideUnsafe(height, 2)))) <
						Num.sum(Num.divideUnsafe(Num.sum(other.height, height), 2), 4),
			)
		element.style.cssText = `transform:translate3d(${x}px,${y}px,0) translateX(-50%);visibility:${hidden ? "hidden" : "visible"};opacity:${element.style.opacity};background-color:${element.style.backgroundColor};color:${element.style.color}`
		if (!hidden) occupied.push({ x, y: Num.sum(y, Num.divideUnsafe(height, 2)), width, height })
	}
}
