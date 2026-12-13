import { PI } from "@maple/math"
import { createSketch, type Sketch } from "./maple-scenery-sketch"
import { FACE_TONE } from "./palette"
import * as THREE from "three"
import { Number as Num, Array as Arr } from "effect"

// Scene parts as plain three construction. Only the lazy scene chunk imports this folder.
// A part returns `Child`: its children in declaration order, so materials are created in a
// fixed order.

export type Vec3 = readonly [number, number, number]

export type Child = THREE.Object3D | null | undefined | false | ReadonlyArray<Child>

export interface Transform {
	readonly position?: Vec3
	readonly rotation?: Vec3
	readonly scale?: Vec3 | number
}

/** A live flag a frame callback reads: `running` props become getters, so a pause needs no rebuild. */
export type Running = () => boolean

export type FrameCallback = (delta: number) => void

/** What one build of the scene shares: frame callbacks and canvas textures. */
export interface Scope {
	readonly frames: Array<FrameCallback>
	/** Textures this build owns (a belt's route data), freed with it. */
	readonly textures: Map<string, THREE.Texture>
	/** Painted textures reused across builds (parcels, buckets, logs). An entity layer passes one
	 * map shared by all its entities; a lone scope uses its own `textures`. */
	readonly shared: Map<string, THREE.Texture>
}

export const makeScope = (): Scope => {
	const textures = new Map<string, THREE.Texture>()
	return { frames: [], textures, shared: textures }
}

const flatten = (children: ReadonlyArray<Child>): Array<THREE.Object3D> =>
	Arr.flatMap(children, (child): Array<THREE.Object3D> => {
		if (child === null || child === undefined || child === false) return []
		if (child instanceof THREE.Object3D) return [child]
		return flatten(child)
	})

export const place = <T extends THREE.Object3D>(object: T, transform: Transform = {}): T => {
	if (transform.position !== undefined) object.position.set(...transform.position)
	if (transform.rotation !== undefined) object.rotation.set(...transform.rotation)
	if (transform.scale !== undefined) {
		if (typeof transform.scale === "number") object.scale.setScalar(transform.scale)
		else object.scale.set(...transform.scale)
	}
	return object
}

export const group = (transform: Transform, children: ReadonlyArray<Child>): THREE.Group => {
	const node = place(new THREE.Group(), transform)
	const objects = flatten(children)
	if (objects.length > 0) node.add(...objects)
	return node
}

// A guard keeps the default generics; a bare `instanceof` narrows to `Mesh<any, any>`.
const isDrawable = (object: THREE.Object3D): object is THREE.Mesh | THREE.LineSegments =>
	object instanceof THREE.Mesh || object instanceof THREE.LineSegments

/** Frees a tree's geometry and materials. Textures in `shared` belong to someone longer-lived
 * (a layer's cache other entities still draw with), so they are left alone. */
export const disposeTree = (root: THREE.Object3D, shared: ReadonlySet<THREE.Texture> = new Set()): void => {
	root.traverse((object) => {
		if (!isDrawable(object)) return
		object.geometry.dispose()
		// An instanced mesh also holds per-instance buffers that only its own dispose frees.
		if (object instanceof THREE.InstancedMesh) object.dispose()
		const materials: ReadonlyArray<THREE.Material> = Arr.isArray(object.material)
			? object.material
			: [object.material]
		Arr.forEach(materials, (material) => {
			const map = material instanceof THREE.MeshBasicMaterial ? material.map : null
			if (map !== null && !shared.has(map)) map.dispose()
			material.dispose()
		})
	})
}

/** Frees one build: its tree, its canvas textures, and drops its frame callbacks. */
export const disposeScope = (scope: Scope, root: THREE.Object3D): void => {
	disposeTree(root)
	scope.textures.forEach((texture) => texture.dispose())
	scope.textures.clear()
	scope.frames.length = 0
}

/** Bake the isometric face tones into vertex colors so materials stay unlit. */
export function shadeFaces(geometry: THREE.BufferGeometry) {
	const normal = geometry.getAttribute("normal")
	const colors = new Float32Array(Num.multiply(normal.count, 3))
	for (let i = 0; i < normal.count; i = Num.increment(i)) {
		const [x, y, z] = [normal.getX(i), normal.getY(i), normal.getZ(i)]
		const tone =
			y > 0.5 ? FACE_TONE.top : z > 0.5 ? FACE_TONE.front : x > 0.5 ? FACE_TONE.side : FACE_TONE.hidden
		colors.set([tone, tone, tone], Num.multiply(i, 3))
	}
	geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3))
	return geometry
}

/** Panel seams on the three faces the isometric camera sees, one cell apart. */
function seams([w, h, d]: Vec3, cell: number) {
	const points: number[] = []
	const steps = (length: number) =>
		Array.from(
			{
				length: Num.ReducerMax.combine(
					0,
					Num.decrement(Num.round(Num.divideUnsafe(length, cell), 0)),
				),
			},
			(_, i) =>
				Num.sum(
					Num.divideUnsafe(-length, 2),
					Num.multiply(
						Num.increment(i),
						Num.divideUnsafe(length, Num.round(Num.divideUnsafe(length, cell), 0)),
					),
				),
		)
	for (const y of steps(h))
		points.push(
			Num.divideUnsafe(-w, 2),
			y,
			Num.divideUnsafe(d, 2),
			Num.divideUnsafe(w, 2),
			y,
			Num.divideUnsafe(d, 2),
			Num.divideUnsafe(w, 2),
			y,
			Num.divideUnsafe(d, 2),
			Num.divideUnsafe(w, 2),
			y,
			Num.divideUnsafe(-d, 2),
		)
	for (const x of steps(w))
		points.push(
			x,
			Num.divideUnsafe(-h, 2),
			Num.divideUnsafe(d, 2),
			x,
			Num.divideUnsafe(h, 2),
			Num.divideUnsafe(d, 2),
			x,
			Num.divideUnsafe(h, 2),
			Num.divideUnsafe(-d, 2),
			x,
			Num.divideUnsafe(h, 2),
			Num.divideUnsafe(d, 2),
		)
	for (const z of steps(d))
		points.push(
			Num.divideUnsafe(w, 2),
			Num.divideUnsafe(-h, 2),
			z,
			Num.divideUnsafe(w, 2),
			Num.divideUnsafe(h, 2),
			z,
			Num.divideUnsafe(-w, 2),
			Num.divideUnsafe(h, 2),
			z,
			Num.divideUnsafe(w, 2),
			Num.divideUnsafe(h, 2),
			z,
		)
	return points
}

/** Faces sit a hair behind their outlines so ink never flickers into paper. */
export const paperMaterial = (color: string) =>
	new THREE.MeshBasicMaterial({
		color,
		vertexColors: true,
		polygonOffset: true,
		polygonOffsetFactor: 1,
		polygonOffsetUnits: 1,
	})

/** A mesh of `geometry`; pass the material inline so it is built first. */
export const mesh = (
	geometry: THREE.BufferGeometry,
	material: THREE.Material | Array<THREE.Material>,
	transform?: Transform,
): THREE.Mesh => place(new THREE.Mesh(geometry, material), transform)

export const inkOutline = (geometry: THREE.BufferGeometry, ink: string): THREE.LineSegments =>
	new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color: ink }))

export interface InkBoxProps {
	readonly size: Vec3
	readonly position?: Vec3
	readonly color: string
	readonly ink: string
	/** Draw module seams every `cell` units, like stacked crates. */
	readonly cell?: number
}

export function inkBox({ size, position = [0, 0, 0], color, ink, cell }: InkBoxProps): THREE.Group {
	const [w, h, d] = size
	const faces = shadeFaces(new THREE.BoxGeometry(w, h, d))
	const edges = new THREE.EdgesGeometry(faces)
	const points = [
		...edges.getAttribute("position").array,
		...(cell !== undefined && cell > 0 ? seams(size, cell) : []),
	]
	edges.dispose()
	const lines = new THREE.BufferGeometry()
	lines.setAttribute("position", new THREE.Float32BufferAttribute(points, 3))
	return group({ position }, [mesh(faces, paperMaterial(color)), inkOutline(lines, ink)])
}

export interface InkSolidProps {
	readonly geometry: THREE.BufferGeometry
	readonly position?: Vec3
	readonly rotation?: Vec3
	readonly color: string
	readonly ink: string
}

/** Any solid outlined at its creases. Flat normals per facet. */
export function inkSolid({
	geometry,
	position = [0, 0, 0],
	rotation = [0, 0, 0],
	color,
	ink,
}: InkSolidProps): THREE.Group {
	const faces = geometry.index ? geometry.toNonIndexed() : geometry.clone()
	faces.computeVertexNormals()
	shadeFaces(faces)
	const lines = new THREE.EdgesGeometry(geometry, 20)
	return group({ position, rotation }, [mesh(faces, paperMaterial(color)), inkOutline(lines, ink)])
}

export interface InkPlateProps {
	readonly size: readonly [number, number]
	readonly position: Vec3
	readonly normal: "x" | "y" | "z"
	readonly color: string
	readonly ink: string
}

/** A flat outlined plate lying on a face, for doors, windows and decals. */
export function inkPlate({ size, position, normal, color, ink }: InkPlateProps): THREE.Group {
	const rotation: Vec3 =
		normal === "y"
			? [Num.divideUnsafe(-PI, 2), 0, 0]
			: normal === "x"
				? [0, Num.divideUnsafe(PI, 2), 0]
				: [0, 0, 0]
	const faces = new THREE.PlaneGeometry(size[0], size[1])
	const lines = new THREE.EdgesGeometry(faces)
	return group({ position, rotation }, [
		mesh(
			faces,
			new THREE.MeshBasicMaterial({
				color,
				polygonOffset: true,
				polygonOffsetFactor: -1,
				polygonOffsetUnits: -1,
			}),
		),
		inkOutline(lines, ink),
	])
}

/** Free ink strokes as point pairs. */
export function inkLines(points: ReadonlyArray<number>, ink: string): THREE.LineSegments {
	const lines = new THREE.BufferGeometry()
	lines.setAttribute("position", new THREE.Float32BufferAttribute([...points], 3))
	return inkOutline(lines, ink)
}

/** A sketch drawing: one shaded mesh and one ink draw. */
export function sketchDrawing(draw: (sketch: Sketch) => void, ink: string): THREE.Group {
	const sketch = createSketch()
	draw(sketch)
	const built = sketch.build()
	return group({}, [
		mesh(
			built.mesh,
			new THREE.MeshBasicMaterial({
				vertexColors: true,
				polygonOffset: true,
				polygonOffsetFactor: 1,
				polygonOffsetUnits: 1,
			}),
		),
		built.outline.getAttribute("position").count > 0 && inkOutline(built.outline, ink),
	])
}
