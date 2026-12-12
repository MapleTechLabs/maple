import { millwork, shakes } from "./millwork"
import * as THREE from "three"
import { bunting } from "./decor"
import {
	type Child,
	group,
	inkBox,
	inkLines,
	inkOutline,
	inkPlate,
	inkSolid,
	mesh,
	paperMaterial,
	type Scope,
	type Vec3,
} from "./kit"
import { breeze, grain, inkParts, type MapleFinish, mapleSmoke, type Part, range, variant } from "./props-kit"
import { Array as Arr } from "effect"

export { inkParts, type MachineFinish, type MapleFinish, type Part, seedOf, variant } from "./props-kit"

export { boardedWindow, doorSteps, flowerBox, mapleState, yard } from "./props-life"

/** A low fieldstone footing round a cabin, joints staggered in two courses. */
export function stoneCourse(
	_scope: Scope,
	{ half, height, finish }: { half: number; height: number; finish: MapleFinish },
): Child {
	const edge = half + 0.03
	const face = edge + 0.001
	const joints = Arr.flatMap([0, 1], (row) =>
		Arr.flatMap(
			Arr.filter(
				Arr.map(range(6), (i) => -edge + 0.15 + row * 0.15 + i * 0.3),
				(s) => s < edge - 0.06,
			),
			(s: number) => {
				const [y0, y1] = [(row * height) / 2, ((row + 1) * height) / 2]
				return [s, y0, face, s, y1, face, face, y0, s, face, y1, s]
			},
		),
	)
	const bed = [
		-edge,
		height / 2,
		face,
		face,
		height / 2,
		face,
		face,
		height / 2,
		face,
		face,
		height / 2,
		-edge,
	]
	return [
		inkBox({
			size: [edge * 2, height, edge * 2],
			position: [0, height / 2, 0],
			color: finish.stone,
			ink: finish.ink,
		}),
		inkLines([...joints, ...bed], finish.ink),
	]
}

/** A coursed stone stack with a capstone, a clay flue pot and wood smoke. */
export function stoneChimney(
	scope: Scope,
	{ base, height, width, finish }: { base: Vec3; height: number; width: number; finish: MapleFinish },
): THREE.Group {
	return group({ position: base }, [
		inkBox({
			size: [width, height, width],
			position: [0, height / 2, 0],
			color: finish.stone,
			ink: finish.ink,
			cell: 0.13,
		}),
		inkBox({
			size: [width + 0.08, 0.06, width + 0.08],
			position: [0, height + 0.03, 0],
			color: finish.stone,
			ink: finish.ink,
		}),
		inkBox({
			size: [width * 0.45, 0.1, width * 0.45],
			position: [0, height + 0.11, 0],
			color: finish.shingle,
			ink: finish.ink,
		}),
		mapleSmoke(scope, { position: [0, height + 0.24, 0], finish }),
	])
}

/** An iron stovepipe through the roof with a collar and a coolie-hat cap. */
export function stovepipe(
	scope: Scope,
	{ position, finish }: { position: Vec3; finish: MapleFinish },
): Child {
	const [x, y, z] = position
	const parts: Part[] = [
		{ prism: [0.08, 0.08, 0.04, 8], at: [x, y + 0.02, z] },
		{ prism: [0.045, 0.045, 0.42, 8], at: [x, y + 0.21, z] },
		{ prism: [0, 0.12, 0.07, 8], at: [x, y + 0.48, z] },
	]
	return inkParts(scope, { parts, color: finish.iron, ink: finish.ink })
}

/** A timber porch at an x-facing door: decking, a step, two posts and a shingled canopy. */
export function porch(scope: Scope, { door, finish }: { door: Vec3; finish: MapleFinish }): Child {
	const [x, y, z] = door
	const floor = y - 0.18
	const top = y + 0.32
	const lean = -0.32
	const [cx, cy] = [x + 0.13, top + 0.03]
	const timber: Part[] = [
		{ box: [0.24, floor - 0.004, 0.62], at: [x + 0.12, (floor - 0.004) / 2, z] },
		{ box: [0.08, floor / 2, 0.42], at: [x + 0.28, floor / 4, z] },
		...Arr.map([-1, 1], (side): Part => ({
			box: [0.05, top - floor, 0.05],
			at: [x + 0.22, (top + floor) / 2, z + side * 0.27],
		})),
	]
	// Shingle courses run across the canopy, drawn on its upper face.
	const courses = Arr.flatMap([-0.07, 0.04], (s) => {
		const px = cx + s * Math.cos(lean) - 0.019 * Math.sin(lean)
		const py = cy + s * Math.sin(lean) + 0.019 * Math.cos(lean)
		return [px, py, z - 0.36, px, py, z + 0.36]
	})
	const planks = Arr.flatMap([-0.15, 0, 0.15], (dz) => [
		x,
		floor - 0.003,
		z + dz,
		x + 0.24,
		floor - 0.003,
		z + dz,
	])
	return [
		inkParts(scope, { parts: timber, color: finish.timber, ink: finish.ink }),
		inkParts(scope, {
			parts: [{ box: [0.34, 0.035, 0.72], at: [cx, cy, z], turn: [0, 0, lean] }],
			color: finish.shingle,
			ink: finish.ink,
		}),
		inkLines([...courses, ...planks], finish.ink),
	]
}

export type Pane = { center: Vec3; normal: "x" | "z" }

/** Batten shutters either side of each window and a sill below, two batches for all of them. */
export function windowDressing(
	scope: Scope,
	{ windows, finish }: { windows: readonly Pane[]; finish: MapleFinish },
): Child {
	const shutters = Arr.flatMap(windows, ({ center: [x, y, z], normal }) =>
		Arr.map([-1, 1], (side): Part =>
			normal === "z"
				? { box: [0.1, 0.28, 0.02], at: [x + side * 0.23, y, z + 0.01] }
				: { box: [0.02, 0.28, 0.1], at: [x + 0.01, y, z + side * 0.23] },
		),
	)
	const sills = Arr.map(windows, ({ center: [x, y, z], normal }): Part =>
		normal === "z"
			? { box: [0.44, 0.035, 0.07], at: [x, y - 0.15, z + 0.03] }
			: { box: [0.07, 0.035, 0.44], at: [x + 0.03, y - 0.15, z] },
	)
	// A diagonal brace on each shutter, like a board-and-batten door.
	const braces = Arr.flatMap(windows, ({ center: [x, y, z], normal }) =>
		Arr.flatMap([-1, 1], (side) =>
			normal === "z"
				? [x + side * 0.18, y - 0.1, z + 0.021, x + side * 0.28, y + 0.1, z + 0.021]
				: [x + 0.021, y - 0.1, z + side * 0.18, x + 0.021, y + 0.1, z + side * 0.28],
		),
	)
	return [
		inkParts(scope, { parts: shutters, color: finish.shutter, ink: finish.ink }),
		inkParts(scope, { parts: sills, color: finish.timber, ink: finish.ink }),
		braces.length > 0 && inkLines(braces, finish.ink),
	]
}

/** How a pitched slope catches the light: brightest falling to the front, then to the side. */
const SLOPE_TONE = { front: 0.97, side: 0.88, away: 0.8 } as const

/** A shingled hip roof over a square cabin: a short ridge along x, eaves proud of the walls on a
 * timber fascia. */
export function hipRoof(
	scope: Scope,
	{
		base,
		half,
		rise,
		ridge,
		finish,
	}: { base: number; half: number; rise: number; ridge: number; finish: MapleFinish },
): Child {
	const fascia = 0.06
	const frontLeft: Vec3 = [-half, 0, half]
	const frontRight: Vec3 = [half, 0, half]
	const backRight: Vec3 = [half, 0, -half]
	const backLeft: Vec3 = [-half, 0, -half]
	const ridgeLeft: Vec3 = [-ridge, rise, 0]
	const ridgeRight: Vec3 = [ridge, rise, 0]
	const slopes: ReadonlyArray<{ tone: number; corners: ReadonlyArray<Vec3> }> = [
		{
			tone: SLOPE_TONE.front,
			corners: [frontLeft, frontRight, ridgeRight, frontLeft, ridgeRight, ridgeLeft],
		},
		{ tone: SLOPE_TONE.side, corners: [frontRight, backRight, ridgeRight] },
		{
			tone: SLOPE_TONE.away,
			corners: [backRight, backLeft, ridgeLeft, backRight, ridgeLeft, ridgeRight],
		},
		{ tone: SLOPE_TONE.away, corners: [backLeft, frontLeft, ridgeLeft] },
	]
	const geometry = new THREE.BufferGeometry()
	geometry.setAttribute(
		"position",
		new THREE.Float32BufferAttribute(
			Arr.flatMap(slopes, (slope) => Arr.flatten(slope.corners)),
			3,
		),
	)
	geometry.setAttribute(
		"color",
		new THREE.Float32BufferAttribute(
			Arr.flatMap(slopes, (slope) =>
				Arr.flatMap(slope.corners, () => [slope.tone, slope.tone, slope.tone]),
			),
			3,
		),
	)
	const roof = millwork(finish, ({ sketch, box }) => {
		shakes(sketch, finish, finish.shingle, 5, frontLeft, frontRight, ridgeLeft, ridgeRight)
		shakes(sketch, finish, finish.shingle, 5, frontRight, backRight, ridgeRight, ridgeRight)
		box([0, rise + 0.04, 0], [ridge * 2 + 0.13, 0.088, 0.12], finish.timber, [0, 0, 0], true)
	})
	roof.position.y = base + fascia
	return [
		inkParts(scope, {
			parts: [{ box: [half * 2, fascia, half * 2], at: [0, base + fascia / 2, 0] }],
			color: finish.timber,
			ink: finish.ink,
		}),
		group({ position: [0, base + fascia, 0] }, [
			mesh(geometry, paperMaterial(finish.shingle)),
			inkOutline(new THREE.EdgesGeometry(geometry, 20), finish.ink),
		]),
		roof,
	]
}

/** An iron weathervane on a ridge, its arrow veering slowly with the breeze. */
export function weathervane(
	scope: Scope,
	{ position, finish }: { position: Vec3; finish: MapleFinish },
): Child {
	const [x, y, z] = position
	const arrow = group({ position: [x, y + 0.3, z] }, [
		inkParts(scope, {
			parts: [
				{ box: [0.34, 0.025, 0.025], at: [0, 0, 0] },
				{ prism: [0, 0.05, 0.1, 4], at: [0.2, 0, 0], turn: [0, 0, -Math.PI / 2] },
				{ box: [0.1, 0.1, 0.012], at: [-0.15, 0, 0] },
			],
			color: finish.iron,
			ink: finish.ink,
		}),
	])
	const phase = variant(finish.seed, 13, 628) / 100
	breeze(scope, finish, (seconds) => {
		arrow.rotation.y =
			0.6 + Math.sin(seconds * 0.5 + phase) * 0.45 + Math.sin(seconds * 1.3 + phase) * 0.1
	})
	return [
		inkParts(scope, {
			parts: [
				{ prism: [0.012, 0.012, 0.3, 6], at: [x, y + 0.15, z] },
				{ prism: [0.035, 0.035, 0.03, 6], at: [x, y + 0.015, z] },
			],
			color: finish.iron,
			ink: finish.ink,
		}),
		arrow,
	]
}

/** Iron hoops round an octagonal sugaring vat, standing a hair proud of the staves. */
export function vatHoops(
	scope: Scope,
	{ heights, finish }: { heights: readonly number[]; finish: MapleFinish },
): Child {
	const parts = Arr.map(heights, (y): Part => ({
		prism: [0.85, 0.85, 0.07, 8],
		at: [0, y, 0],
		turn: [0, Math.PI / 8, 0],
	}))
	return [
		inkParts(scope, { parts, color: finish.iron, ink: finish.ink }),
		inkParts(scope, {
			parts: [{ prism: [0.9, 0.94, 0.1, 8], at: [0, 0.05, 0], turn: [0, Math.PI / 8, 0] }],
			color: finish.stone,
			ink: finish.ink,
		}),
	]
}

/** A shingled hip roof over the vat, flat on top for the service mark, with a steam cupola. */
export function sugarRoof(scope: Scope, { height, finish }: { height: number; finish: MapleFinish }): Child {
	const vent: Vec3 = [-0.46, height, -0.46]
	return [
		inkParts(scope, {
			parts: [{ prism: [0.44, 0.98, 0.3, 8], at: [0, height + 0.15, 0], turn: [0, Math.PI / 8, 0] }],
			color: finish.shingle,
			ink: finish.ink,
		}),
		inkBox({
			size: [0.18, 0.34, 0.18],
			position: [vent[0], height + 0.27, vent[2]],
			color: finish.face,
			ink: finish.ink,
		}),
		inkLines(
			[vent[0] + 0.091, height + 0.36, vent[2] - 0.05, vent[0] + 0.091, height + 0.36, vent[2] + 0.05],
			finish.ink,
		),
		inkParts(scope, {
			parts: [
				{
					prism: [0, 0.17, 0.1, 4],
					at: [vent[0], height + 0.49, vent[2]],
					turn: [0, Math.PI / 4, 0],
				},
			],
			color: finish.shingle,
			ink: finish.ink,
		}),
		mapleSmoke(scope, { position: [vent[0], height + 0.6, vent[2]], finish }),
	]
}

/** A chopping block with an axe bitten into its top. */
export function choppingStump(
	scope: Scope,
	{ position, finish }: { position: Vec3; finish: MapleFinish },
): Child {
	const [x, y, z] = position
	const lean = -0.6
	const top = y + 0.2
	// The handle leans toward the camera's right from where the bit sinks in.
	const [hx, hy] = [x - Math.sin(lean) * 0.17, top + Math.cos(lean) * 0.17]
	return [
		inkParts(scope, {
			parts: [{ prism: [0.12, 0.135, 0.2, 8], at: [x, y + 0.1, z] }],
			color: finish.timber,
			ink: finish.ink,
		}),
		inkParts(scope, {
			parts: [{ prism: [0.11, 0.11, 0.012, 8], at: [x, top + 0.006, z] }],
			color: finish.kraft,
			ink: finish.ink,
		}),
		inkLines([...grainTop([x, top + 0.013, z], 0.06)], finish.ink),
		inkParts(scope, {
			parts: [{ box: [0.028, 0.3, 0.028], at: [hx, hy, z], turn: [0, 0, lean] }],
			color: finish.kraft,
			ink: finish.ink,
		}),
		inkParts(scope, {
			parts: [{ box: [0.13, 0.07, 0.025], at: [x - 0.01, top + 0.02, z], turn: [0, 0, lean] }],
			color: finish.iron,
			ink: finish.ink,
		}),
	]
}

/** A ring of end grain lying flat on a sawn top. */
function grainTop([x, y, z]: Vec3, radius: number) {
	const at = (k: number) => [
		x + radius * Math.sin((k * Math.PI) / 4),
		y,
		z + radius * Math.cos((k * Math.PI) / 4),
	]
	return Arr.flatMap(range(8), (k) => [...at(k), ...at(k + 1)])
}

/** A wood sled on bent runners, loaded with three split logs. */
export function woodSled(scope: Scope, { position, finish }: { position: Vec3; finish: MapleFinish }): Child {
	const [x, y, z] = position
	const runners = Arr.flatMap([-0.12, 0.12], (dz): Part[] => [
		{ box: [0.6, 0.035, 0.03], at: [x, y + 0.018, z + dz] },
		{ box: [0.14, 0.03, 0.03], at: [x + 0.34, y + 0.06, z + dz], turn: [0, 0, 0.75] },
		{ box: [0.03, 0.05, 0.03], at: [x - 0.2, y + 0.06, z + dz] },
		{ box: [0.03, 0.05, 0.03], at: [x + 0.16, y + 0.06, z + dz] },
	])
	const deck = y + 0.095
	const logs: Part[] = Arr.map(
		[
			[-0.075, 0],
			[0.075, 0],
			[0, 1],
		] as const,
		([dz, row]): Part => ({
			prism: [0.07, 0.07, 0.44, 8],
			at: [x - 0.02, deck + 0.085 + row * 0.12, z + dz],
			turn: [0, 0, Math.PI / 2],
		}),
	)
	const ends = Arr.flatMap(logs, (log) => grain([x + 0.201, log.at[1], log.at[2]], "x", 0.035))
	const slats = Arr.flatMap([-0.15, 0, 0.15], (dx) => [
		x + dx,
		deck + 0.016,
		z - 0.15,
		x + dx,
		deck + 0.016,
		z + 0.15,
	])
	return [
		inkParts(scope, { parts: runners, color: finish.timber, ink: finish.ink }),
		inkParts(scope, {
			parts: [{ box: [0.5, 0.03, 0.3], at: [x - 0.02, deck, z] }],
			color: finish.face,
			ink: finish.ink,
		}),
		inkParts(scope, { parts: logs, color: finish.kraft, ink: finish.ink }),
		inkLines([...slats, ...ends], finish.ink),
	]
}

/** A shingled gable roof, ridge along x, with board siding in the camera-facing gable end. */
export function gableRoof(
	_scope: Scope,
	{
		base,
		half,
		rise,
		length,
		color,
		finish,
	}: {
		base: number
		half: number
		rise: number
		length: number
		/** Defaults to the red shingle; light cedar shakes keep small roofs from reading as a barn. */
		color?: string
		finish: MapleFinish
	},
): Child {
	const gable = new THREE.Shape()
	gable.moveTo(-half, 0)
	gable.lineTo(half, 0)
	gable.lineTo(0, rise)
	gable.closePath()
	const geometry = new THREE.ExtrudeGeometry(gable, { depth: length, bevelEnabled: false })
	geometry.translate(0, 0, -length / 2)
	const trim = millwork(finish, ({ box, sketch }) => {
		const w = length / 2
		shakes(
			sketch,
			finish,
			color ?? finish.shingle,
			Math.max(2, Math.ceil(half * 6)),
			[-w, base, half],
			[w, base, half],
			[-w, base + rise, 0],
			[w, base + rise, 0],
		)
		box([0, base + rise + 0.042, 0], [length + 0.1, 0.085, 0.11], finish.timber, [0, 0, 0], true)
		box([0, base, half], [length + 0.05, 0.052, 0.065], finish.timber)
		for (const side of [-1, 1]) {
			box(
				[w + 0.02, base + rise / 2, (side * half) / 2],
				[0.069, 0.07, Math.hypot(half, rise) + 0.07],
				finish.tape,
				[side * Math.atan2(rise, half), 0, 0],
			)
		}
	})
	const end = length / 2 + 0.002
	const boards = Arr.flatMap(
		Arr.filter([-0.5, -0.25, 0, 0.25, 0.5], (z) => Math.abs(z) < half - 0.1),
		(z: number) => [end, base, z, end, base + rise * (1 - Math.abs(z) / half), z],
	)
	return [
		inkSolid({
			geometry,
			position: [0, base, 0],
			rotation: [0, Math.PI / 2, 0],
			color: color ?? finish.shingle,
			ink: finish.ink,
		}),
		inkLines(boards, finish.ink),
		trim,
	]
}

/** An inn sign on a bracket arm, swinging from two short chains, a maple leaf painted on. */
export function hangingSign(
	scope: Scope,
	{
		position,
		board: cut = 0,
		finish,
	}: {
		position: Vec3
		/** 0 a wide board, 1 a tall board, 2 a round one. */
		board?: number
		finish: MapleFinish
	},
): Child {
	const [x, y, z] = position
	const drop = ([0.25, 0.29, 0.27][cut % 3] ?? 0.25) - 0.02
	const sign: Part =
		cut % 3 === 2
			? { prism: [0.13, 0.13, 0.03, 8], at: [0.01, -drop, 0], turn: [Math.PI / 2, 0, 0] }
			: { box: cut % 3 === 1 ? [0.2, 0.26, 0.03] : [0.3, 0.18, 0.03], at: [0.01, -drop, 0] }
	// Each chain zigzags a little so it reads as links rather than a rod.
	const chain = (cx: number) =>
		Arr.flatMap(range(4), (i) => {
			const [a, b] = [-i * 0.035, -(i + 1) * 0.035]
			const [za, zb] = [i % 2 === 0 ? -0.012 : 0.012, i % 2 === 0 ? 0.012 : -0.012]
			return [cx, a, za, cx, b, zb]
		})
	// Chains and board hang from the arm and swing about it.
	const swing = group({ position: [x, y - 0.02, z] }, [
		inkLines([...chain(-0.08), ...chain(0.1)], finish.ink),
		inkParts(scope, { parts: [sign], color: finish.kraft, ink: finish.ink }),
		inkParts(scope, {
			parts: [{ box: [0.08, 0.08, 0.01], at: [0.01, -drop, 0.018], turn: [0, 0, Math.PI / 4] }],
			color: finish.gifts[0] ?? finish.signal,
			ink: finish.ink,
		}),
	])
	const phase = variant(finish.seed, 14, 628) / 100
	breeze(scope, finish, (seconds) => {
		swing.rotation.x = Math.sin(seconds * 1.6 + phase) * 0.12
	})
	return [
		inkParts(scope, {
			parts: [
				{ box: [0.36, 0.04, 0.04], at: [x, y, z] },
				{ box: [0.2, 0.04, 0.04], at: [x - 0.1, y - 0.07, z], turn: [0, 0, 0.8] },
			],
			color: finish.timber,
			ink: finish.ink,
		}),
		swing,
	]
}

/** Hewn log walls on the two visible faces, crossing at notched corners with end grain showing. */
export function logWalls(scope: Scope, { walls, finish }: { walls: number; finish: MapleFinish }): Child {
	const courses = (start: number) =>
		Arr.map(range(Math.floor((walls - 0.06 - start) / 0.14) + 1), (i) => start + i * 0.14)
	const front = Arr.map(courses(0.06), (y): Part => ({ box: [1.78, 0.12, 0.12], at: [0, y, 0.8] }))
	const side = Arr.map(courses(0.13), (y): Part => ({ box: [0.12, 0.12, 1.78], at: [0.8, y, 0] }))
	const ends = [
		...Arr.flatMap(front, (log) => grain([0.891, log.at[1], 0.8], "x", 0.04)),
		...Arr.flatMap(side, (log) => grain([0.8, log.at[1], 0.891], "z", 0.04)),
	]
	return [
		inkParts(scope, { parts: [...front, ...side], color: finish.face, ink: finish.ink }),
		inkLines(ends, finish.ink),
	]
}

/** Height of the gate's header board centre above the post tops, where the service mark hangs. */
export const GATE_MARK = { y: 0.26, z: 0.497 } as const

/** An open timber gate: four posts on stone footings, braced beams, a header board for the
 * mark and health plates, and a light shake roof, so the passage stays see-through. */
export function mapleGate(scope: Scope, { posts, finish }: { posts: number; finish: MapleFinish }): Child {
	const top = posts + 0.56
	// Each gate strings its leaves in its own order and picks a sign shape.
	const turn = variant(finish.seed, 7, Math.max(1, finish.gifts.length))
	const garland = { ...finish, gifts: [...finish.gifts.slice(turn), ...finish.gifts.slice(0, turn)] }
	const corners = Arr.flatMap([-0.6, 0.6], (x) => Arr.map([-0.45, 0.45], (z) => [x, z] as const))
	const timber: Part[] = [
		...Arr.map(corners, ([x, z]): Part => ({
			box: [0.18, top - 0.14, 0.18],
			at: [x, (top + 0.14) / 2, z],
		})),
		{ box: [1.5, 0.08, 0.14], at: [0, posts, 0.45] },
		{ box: [1.5, 0.12, 0.14], at: [0, top - 0.06, -0.45] },
		...Arr.map([-0.6, 0.6], (x): Part => ({ box: [0.14, 0.12, 1.1], at: [x, top - 0.06, 0] })),
		// Knee braces from each post up into the lintels, front and back.
		...Arr.map(corners, ([x, z]): Part => ({
			box: [0.22, 0.05, 0.05],
			at: [x > 0 ? 0.43 : -0.43, posts - 0.08, z],
			turn: [0, 0, x > 0 ? -Math.PI / 4 : Math.PI / 4],
		})),
	]
	const footings = Arr.map(corners, ([x, z]): Part => ({ box: [0.28, 0.14, 0.28], at: [x, 0.07, z] }))
	return [
		inkParts(scope, { parts: footings, color: finish.stone, ink: finish.ink }),
		inkParts(scope, { parts: timber, color: finish.timber, ink: finish.ink }),
		inkBox({
			size: [1.3, 0.44, 0.06],
			position: [0, posts + GATE_MARK.y, 0.45],
			color: finish.face,
			ink: finish.ink,
		}),
		Arr.map([-0.365, 0.365], (x) =>
			inkPlate({
				size: [0.2, 0.3],
				position: [x, posts + GATE_MARK.y, 0.481],
				normal: "z",
				color: finish.signal,
				ink: finish.ink,
			}),
		),
		gableRoof(scope, { base: top, half: 0.56, rise: 0.28, length: 1.62, color: finish.kraft, finish }),
		bunting(scope, { from: [-0.5, posts - 0.05, 0.56], to: [0.5, posts - 0.05, 0.56], finish: garland }),
		hangingSign(scope, {
			position: [0.87, posts - 0.12, 0.45],
			board: variant(finish.seed, 8, 3),
			finish,
		}),
	]
}
