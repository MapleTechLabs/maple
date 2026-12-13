import { fractionalPart } from "@maple/ui/lib/number"
import * as THREE from "three"
import { FACE_TONE } from "./appearance"
import type { Vec3 } from "./types"
import { Number as Num, Array as Arr, Record as Rec } from "effect"

// The pure half of the scenery kit, so the drawings can be shared outside the 3D scene.

/** Seeded noise in [0, 1): a layout always grows the same forest. */
export const hash = (x: number, z: number) =>
	fractionalPart(
		Math.abs(
			Num.multiply(Math.sin(Num.sum(Num.multiply(x, 12.9898), Num.multiply(z, 78.233))), 43758.5453),
		),
	)

/** The districts' bounding box, plus the ground level outside every zone. */
export interface Bounds {
	minX: number
	maxX: number
	minZ: number
	maxZ: number
	floor: number
}

export interface Pose {
	position: Vec3
	rotation?: Vec3
	scale?: Vec3 | number
	color: string
	/** Fine relief gets its contrast from adjacent faces, without extra ink. */
	outline?: boolean
}

const toneOf = (x: number, y: number, z: number) =>
	y > 0.5 ? FACE_TONE.top : z > 0.5 ? FACE_TONE.front : x > 0.5 ? FACE_TONE.side : FACE_TONE.hidden

/** Collects every static scenery solid into one shaded mesh and one ink draw. */
export function createSketch() {
	const faces: number[] = []
	const colors: number[] = []
	const ink: number[] = []
	const tint = new THREE.Color()
	const matrixOf = ({ position, rotation = [0, 0, 0], scale = 1 }: Pose) =>
		new THREE.Matrix4().compose(
			new THREE.Vector3(...position),
			new THREE.Quaternion().setFromEuler(new THREE.Euler(...rotation)),
			typeof scale === "number" ? new THREE.Vector3(scale, scale, scale) : new THREE.Vector3(...scale),
		)
	// Transform directly into the batch. A workshop has hundreds of small
	// fittings, so avoid cloning a geometry and computing its normals per fitting.
	const a = new THREE.Vector3(),
		b = new THREE.Vector3(),
		c = new THREE.Vector3()
	const ab = new THREE.Vector3(),
		ac = new THREE.Vector3()
	const solid = (geometry: THREE.BufferGeometry, pose: Pose) => {
		const matrix = matrixOf(pose)
		const positions = geometry.getAttribute("position")
		const index = geometry.index
		const count = index?.count ?? positions.count
		const read = (v: THREE.Vector3, i: number) =>
			v.fromBufferAttribute(positions, index?.getX(i) ?? i).applyMatrix4(matrix)
		tint.set(pose.color)
		for (let i = 0; i < count; i = Num.sum(i, 3)) {
			read(a, i)
			read(b, Num.increment(i))
			read(c, Num.sum(i, 2))
			const n = ab.subVectors(b, a).cross(ac.subVectors(c, a)).normalize()
			const tone = toneOf(n.x, n.y, n.z)
			faces.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z)
			for (let j = 0; j < 3; j = Num.increment(j))
				colors.push(
					Num.multiply(tint.r, tone),
					Num.multiply(tint.g, tone),
					Num.multiply(tint.b, tone),
				)
		}
		if (pose.outline === false || geometry instanceof THREE.IcosahedronGeometry) return
		const edges = new THREE.EdgesGeometry(geometry, 20).applyMatrix4(matrix)
		ink.push(...edges.getAttribute("position").array)
		edges.dispose()
	}
	/** Flat triangles facing the sky, e.g. water, already in world space. */
	const flat = (triangles: number[], color: string) => {
		tint.set(color)
		faces.push(...triangles)
		for (let i = 0; i < Num.divideUnsafe(triangles.length, 3); i = Num.increment(i))
			colors.push(tint.r, tint.g, tint.b)
	}
	/** World-space triangles shaded by their own facing, for terrain walls. */
	const facets = (triangles: number[], color: string) => {
		tint.set(color)
		for (let i = 0; Num.sum(i, 8) < triangles.length; i = Num.sum(i, 9)) {
			const [ax = 0, ay = 0, az = 0, bx = 0, by = 0, bz = 0, cx = 0, cy = 0, cz = 0] = triangles.slice(
				i,
				Num.sum(i, 9),
			)
			const normal = new THREE.Vector3(Num.subtract(bx, ax), Num.subtract(by, ay), Num.subtract(bz, az))
				.cross(new THREE.Vector3(Num.subtract(cx, ax), Num.subtract(cy, ay), Num.subtract(cz, az)))
				.normalize()
			const tone = toneOf(normal.x, normal.y, normal.z)
			faces.push(ax, ay, az, bx, by, bz, cx, cy, cz)
			for (let k = 0; k < 3; k = Num.increment(k))
				colors.push(
					Num.multiply(tint.r, tone),
					Num.multiply(tint.g, tone),
					Num.multiply(tint.b, tone),
				)
		}
	}
	const lines = (points: number[]) => ink.push(...points)
	const build = () => {
		const mesh = new THREE.BufferGeometry()
		mesh.setAttribute("position", new THREE.Float32BufferAttribute(faces, 3))
		mesh.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3))
		const outline = new THREE.BufferGeometry()
		outline.setAttribute("position", new THREE.Float32BufferAttribute(ink, 3))
		return { mesh, outline }
	}
	return { solid, flat, facets, lines, build }
}

export type Sketch = ReturnType<typeof createSketch>

/** Unit prototypes shared by every scenery drawing, built per sketch and disposed after. */
export function prototypes() {
	const stock = {
		box: new THREE.BoxGeometry(1, 1, 1),
		crown: new THREE.IcosahedronGeometry(0.36, 0),
		rock: new THREE.DodecahedronGeometry(0.22, 0),
		tier: new THREE.ConeGeometry(1, 1, 7),
		log: new THREE.CylinderGeometry(1, 1, 1, 7),
		cap: new THREE.CylinderGeometry(0.25, 1, 1, 7),
		bud: new THREE.OctahedronGeometry(0.2, 0),
	}
	const dispose = () => Arr.forEach(Rec.values(stock), (piece) => piece.dispose())
	return { ...stock, dispose }
}

export type Prototypes = ReturnType<typeof prototypes>

/** Builds a sketch drawn by `draw` with a fresh set of prototypes; the caller owns the result. */
export function sketchOf(draw: (sketch: Sketch, stock: Prototypes) => void) {
	const sketch = createSketch()
	const stock = prototypes()
	draw(sketch, stock)
	stock.dispose()
	return sketch.build()
}
