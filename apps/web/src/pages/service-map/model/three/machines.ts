import { cooperage, flywheel, gatehouse, joinery, outfitter, sawmill } from "./machinery"
import { framing, millwork, paving, sashes } from "./millwork"
import { dim, fade, type InkPalette, type MachineKind } from "./appearance"
import { health, HEALTH_COLOR, type SpatialView } from "./spatial-layout"
import type { Node3D } from "./types"
import * as THREE from "three"
import { defaultBuilding } from "../factory/catalog"
import { resolveMachineBadge } from "./badge-art"
import { factoryBadge } from "./brand"
import { lampPool, lantern, logPile, mapleTap, toadstools } from "./decor"
import {
	type Child,
	group,
	inkBox,
	inkLines,
	inkPlate,
	inkSolid,
	type Running,
	type Scope,
	type Vec3,
} from "./kit"
import {
	boardedWindow,
	choppingStump,
	doorSteps,
	flowerBox,
	gableRoof,
	GATE_MARK,
	hipRoof,
	inkParts,
	logWalls,
	mapleGate,
	mapleState,
	type MapleFinish,
	type Pane,
	type Part,
	porch,
	seedOf,
	stoneChimney,
	stoneCourse,
	stovepipe,
	sugarRoof,
	variant,
	vatHoops,
	weathervane,
	windowDressing,
	woodSled,
	yard,
} from "./props"
import { Number as Num, Array as Arr } from "effect"

/** One stacked crate module. Machines are 2×2 modules wide and grow in whole storeys. */
export const MODULE = 0.8

const HALF = MODULE

/** Machines need stone, iron and timber colours beyond the shared finish. */
type Finish = MapleFinish

/** Request volume as 0 to 1 on a log scale (0.1 rps to 1000 rps); exactly idle stays 0. */
function machineActivity(throughput: number) {
	if (!(throughput > 0)) return 0
	return Num.ReducerMin.combine(
		1,
		Num.ReducerMax.combine(0.08, Num.divideUnsafe(Num.increment(Math.log10(throughput)), 4)),
	)
}

/** Request volume adds storeys: 1 below 10 rps, up to 4 for the busiest services. */
export function machineStoreys(node: Pick<Node3D, "throughput">, view: SpatialView) {
	if (view === "cascade") return 2
	return Num.ReducerMin.combine(
		4,
		Num.sum(1, Math.floor(Num.multiply(Math.log10(Num.ReducerMax.combine(1, node.throughput)), 0.9))),
	)
}

/** The cabins' stone footing, which lifts their doors onto a porch. */
const FOOTING = 0.14

/** Ridge height of a cabin roof above its walls. */
const ROOF = 0.56

const range = (count: number) => Array.from({ length: Num.ReducerMax.combine(0, count) }, (_, i) => i)

/** Clapboard siding on the two visible walls of a 2×2-module body. */
function clapboard(height: number) {
	return Arr.flatMap(range(Math.floor(Num.divideUnsafe(height, 0.16))), (i) => {
		const y = Num.multiply(Num.increment(i), 0.16)
		return [
			-HALF,
			y,
			Num.sum(HALF, 0.001),
			Num.sum(HALF, 0.001),
			y,
			Num.sum(HALF, 0.001),
			Num.sum(HALF, 0.001),
			y,
			Num.sum(HALF, 0.001),
			Num.sum(HALF, 0.001),
			y,
			-HALF,
		]
	})
}

/** A valve handwheel standing upright, facing the camera's front wall. */
function wheel([x, y, z]: Vec3, radius: number) {
	return Arr.flatMap(range(10), (i) => {
		const a = Num.divideUnsafe(Num.multiply(i, Math.PI), 5),
			b = Num.divideUnsafe(Num.multiply(Num.increment(i), Math.PI), 5)
		return [
			Num.sum(x, Num.multiply(radius, Math.cos(a))),
			Num.sum(y, Num.multiply(radius, Math.sin(a))),
			z,
			Num.sum(x, Num.multiply(radius, Math.cos(b))),
			Num.sum(y, Num.multiply(radius, Math.sin(b))),
			z,
		]
	})
}

/** Amber falloff on the wall around a lit window. Vertex alpha avoids a
 * texture per building and the soft edge keeps the mullions legible. */
function windowLight(center: Vec3, normal: "x" | "z", color: string) {
	const geometry = new THREE.CircleGeometry(0.63, 12)
	const colors = new Float32Array(Num.multiply(geometry.getAttribute("position").count, 4)).fill(1)
	for (let i = 3; i < colors.length; i = Num.sum(i, 4)) colors[i] = i === 3 ? 0.48 : 0
	geometry.setAttribute("color", new THREE.BufferAttribute(colors, 4))
	const light = new THREE.Mesh(
		geometry,
		new THREE.MeshBasicMaterial({
			color,
			vertexColors: true,
			transparent: true,
			blending: THREE.AdditiveBlending,
			depthWrite: false,
		}),
	)
	light.position.set(...center)
	if (normal === "x") light.rotation.y = Num.divideUnsafe(Math.PI, 2)
	light.translateZ(0.055)
	light.raycast = () => {}
	return light
}

function lamplight(finish: Finish, panes: readonly Pane[]) {
	return [
		finish.night &&
			finish.trouble !== "degraded" &&
			Arr.map(panes, ({ center, normal }) => windowLight(center, normal, finish.glow)),
	]
}

/** Health is the painted door on the machine's lit side wall, reached by a porch or steps. */
function door(scope: Scope, { position, finish }: { position: Vec3; finish: Finish }) {
	const [x, y, z] = position
	// Lantern panes are gifts[2]; a degraded machine's lamp is out.
	const lit = finish.trouble !== "degraded"
	const lamp = lit
		? finish
		: { ...finish, gifts: Arr.map(finish.gifts, (c, i) => (i === 2 ? finish.iron : c)) }
	return group({}, [
		variant(finish.seed, 4, 3) === 0
			? doorSteps(scope, { door: position, finish })
			: porch(scope, { door: position, finish }),
		lantern(scope, { position: [x, y, Num.subtract(z, 0.33)], finish: lamp }),
		// Under the lantern and inside the pad edge, so it never spills over the selection rail.
		finish.night &&
			lit &&
			lampPool({
				position: [Num.sum(x, 0.05), 0.006, Num.subtract(z, 0.3)],
				radius: 0.38,
				color: finish.glow,
			}),
	])
}

function processor(scope: Scope, { height, finish }: { height: number; finish: Finish }) {
	const storeys = Num.round(Num.divideUnsafe(height, MODULE), 0)
	const badgeStorey = Num.decrement(Num.ReducerMin.combine(storeys, 2))
	// The chimney and stovepipe swap back corners per cabin.
	const flip = variant(finish.seed, 3, 2) === 1
	const sides = variant(finish.seed, 9, 3)
	// The badge storey skips its left front window; the ground storey's side wall has the door.
	const panes = Arr.flatMap(range(storeys), (storey) => {
		const y = Num.sum(Num.multiply(storey, MODULE), Num.multiply(MODULE, 0.55))
		const pane = (center: Vec3, normal: "x" | "z"): Pane => ({ center, normal })
		return Arr.filter(
			[
				pane([0.4, y, Num.sum(HALF, 0.002)], "z"),
				...(storey !== badgeStorey ? [pane([-0.4, y, Num.sum(HALF, 0.002)], "z")] : []),
				...(storey > 0
					? [pane([Num.sum(HALF, 0.002), y, 0.4], "x"), pane([Num.sum(HALF, 0.002), y, -0.4], "x")]
					: []),
			],
			({ center, normal }) => normal === "z" || sides === 0 || (sides === 1) === center[2] > 0,
		)
	})
	const front = panes[0]
	const entry: Vec3 = [Num.sum(HALF, 0.002), Num.sum(FOOTING, 0.18), 0.36]
	return group({}, [
		inkBox({
			size: [Num.multiply(HALF, 2), height, Num.multiply(HALF, 2)],
			position: [0, Num.divideUnsafe(height, 2), 0],
			color: finish.face,
			ink: finish.ink,
			cell: MODULE,
		}),
		lamplight(finish, panes),
		millwork(finish, (tools) => {
			framing(tools, finish, height, sides)
			sashes(tools, finish, panes)
			joinery(tools, finish, entry)
		}),
		stoneCourse(scope, { half: HALF, height: FOOTING, finish }),
		windowDressing(scope, { windows: panes, finish }),
		finish.trouble === "degraded" &&
			front !== undefined &&
			boardedWindow(scope, { center: front.center, finish }),
		variant(finish.seed, 6, 2) === 1 &&
			front !== undefined &&
			flowerBox(scope, {
				position: [front.center[0], Num.subtract(front.center[1], 0.2), HALF],
				finish,
			}),
		// Most cabins wear a hip roof; one in three a gable, its ridge along x.
		variant(finish.seed, 11, 3) === 0
			? gableRoof(scope, {
					base: height,
					half: Num.sum(HALF, 0.1),
					rise: ROOF,
					length: Num.sum(Num.multiply(HALF, 2), 0.2),
					finish,
				})
			: hipRoof(scope, {
					base: height,
					half: Num.sum(HALF, 0.1),
					rise: Num.subtract(ROOF, 0.06),
					ridge: 0.3,
					finish,
				}),
		variant(finish.seed, 12, 2) === 0 &&
			weathervane(scope, { position: [flip ? -0.14 : 0.14, Num.sum(height, ROOF), 0], finish }),
		flywheel(scope, finish),
		// Both stacks start inside the roof and clear its ridge.
		stoneChimney(scope, {
			base: [flip ? 0.42 : -0.42, height, -0.42],
			height: 0.86,
			width: 0.26,
			finish,
		}),
		stovepipe(scope, { position: [flip ? -0.38 : 0.36, Num.sum(height, 0.3), -0.38], finish }),
		door(scope, { position: entry, finish }),
		inkLines(clapboard(height), fade(finish.ink, finish.face, 0.34)),
	])
}

function storageTank(scope: Scope, { height, finish }: { height: number; finish: Finish }) {
	const body = new THREE.CylinderGeometry(0.82, 0.82, height, 8)
	const hoops = Arr.map(
		range(Num.decrement(Num.multiply(Num.round(Num.divideUnsafe(height, MODULE), 0), 2))),
		(i) => Num.multiply(Num.increment(i), Num.divideUnsafe(MODULE, 2)),
	)
	// Coopers differ: hoops every half storey, every storey, or doubled bands.
	const hoopStyle = variant(finish.seed, 10, 3)
	const vatHoopHeights =
		hoopStyle === 1
			? Arr.filter(hoops, (_, i) => Num.remainder(i, 2) === 1)
			: hoopStyle === 2
				? Arr.flatMap(hoops, (y) => [Num.subtract(y, 0.045), Num.sum(y, 0.045)])
				: hoops
	const bands = [0.16, ...vatHoopHeights, Num.subtract(height, 0.06)]
	return group({}, [
		group({ rotation: [0, Num.divideUnsafe(Math.PI, 8), 0] }, [
			inkSolid({
				geometry: body,
				position: [0, Num.divideUnsafe(height, 2), 0],
				color: finish.face,
				ink: finish.ink,
			}),
		]),
		vatHoops(scope, { heights: bands, finish }),
		sugarRoof(scope, { height, finish }),
		cooperage(finish, height, bands),
		mapleTap(scope, { position: [0.76, Num.multiply(height, 0.6), -0.12], finish }),
		inkBox({
			size: [0.5, 0.12, 0.12],
			position: [0.95, 0.2, -0.42],
			color: finish.face,
			ink: finish.ink,
		}),
		inkBox({
			size: [0.06, 0.24, 0.24],
			position: [1.12, 0.2, -0.42],
			color: finish.face,
			ink: finish.ink,
		}),
		inkLines([0.95, 0.26, -0.42, 0.95, 0.4, -0.42, ...wheel([0.95, 0.46, -0.42], 0.1)], finish.ink),
		inkBox({
			size: [0.36, 0.4, 0.32],
			position: [0.82, 0.2, 0.2],
			color: finish.signal,
			ink: finish.ink,
		}),
	])
}

function loadingBay(scope: Scope, { height, finish }: { height: number; finish: Finish }) {
	const gantry = Num.sum(height, 0.3)
	const rollers = Arr.flatMap(range(10), (i) => [
		-0.85,
		0.302,
		Num.sum(-0.48, Num.multiply(i, 0.14)),
		0.85,
		0.302,
		Num.sum(-0.48, Num.multiply(i, 0.14)),
	])
	return group({}, [
		inkBox({ size: [1.7, 0.3, 1.7], position: [0, 0.15, 0], color: finish.face, ink: finish.ink }),
		inkLines(rollers, finish.ink),
		inkPlate({
			size: [1.7, 0.1],
			position: [0, 0.23, 0.851],
			normal: "z",
			color: finish.timber,
			ink: finish.ink,
		}),
		choppingStump(scope, { position: [0.68, 0.3, -0.36], finish }),
		woodSled(scope, { position: [-0.52, 0, 1.02], finish }),
		Arr.map([0, 1], (step) =>
			inkBox({
				size: [0.18, Num.multiply(0.1, Num.subtract(2, step)), 0.5],
				position: [
					Num.sum(0.94, Num.multiply(step, 0.18)),
					Num.multiply(0.05, Num.subtract(2, step)),
					0.4,
				],
				color: finish.face,
				ink: finish.ink,
			}),
		),
		Arr.map([-0.72, 0.72], (x) =>
			inkBox({
				size: [0.18, gantry, 0.18],
				position: [x, Num.divideUnsafe(gantry, 2), -0.7],
				color: finish.face,
				ink: finish.ink,
			}),
		),
		inkBox({ size: [1.8, 0.24, 0.3], position: [0, gantry, -0.7], color: finish.face, ink: finish.ink }),
		// A shingled canopy keeps the weather off the hoist. Its front eave stops at the beam face,
		// so it never covers the health plate or the service mark.
		group({ position: [0, 0, -0.75] }, [
			gableRoof(scope, {
				base: Num.sum(gantry, 0.12),
				half: 0.2,
				rise: 0.16,
				length: 2,
				finish,
			}),
		]),
		inkPlate({
			size: [0.5, 0.14],
			position: [0, gantry, -0.549],
			normal: "z",
			color: finish.signal,
			ink: finish.ink,
		}),
		sawmill(scope, finish, gantry),
		inkBox({ size: [1.36, 0.08, 0.7], position: [0, 0.34, 0.25], color: finish.kraft, ink: finish.ink }),
		logPile(scope, { finish, base: 0.38 }),
	])
}

/** An open timber gate over a stepping-stone path, with a striped barrier arm out front. */
function gateway(scope: Scope, { height, finish }: { height: number; finish: Finish }) {
	const posts = Num.ReducerMax.combine(MODULE, Num.subtract(height, 0.5))

	return group({}, [
		mapleGate(scope, { posts, finish }),
		inkParts(scope, {
			parts: Arr.map(range(3), (i): Part => ({
				box: [0.26, 0.03, 0.2],
				at: [Num.remainder(i, 2) === 0 ? -0.05 : 0.06, 0.015, Num.sum(-0.6, Num.multiply(i, 0.5))],
			})),
			color: finish.stone,
			ink: finish.ink,
		}),
		gatehouse(scope, finish, posts),
		lamplight(finish, [
			{ center: [0, Num.sum(posts, 1.08), 0.18], normal: "z" },
			{ center: [0.18, Num.sum(posts, 1.08), 0], normal: "x" },
		]),
	])
}

/** A log cabin with an outside stone chimney, for services beyond the map. */
function shed(scope: Scope, { height, finish }: { height: number; finish: Finish }) {
	const walls = Num.ReducerMax.combine(MODULE, Num.subtract(height, 0.4))
	// Log walls stand proud of the body, so the window and door sit on the logs' outer face.
	const face = 0.862
	const entry: Vec3 = [face, 0.26, 0.36]
	const pane: Pane = { center: [0.4, Num.multiply(walls, 0.55), face], normal: "z" }
	return group({}, [
		inkBox({
			size: [Num.multiply(HALF, 2), walls, Num.multiply(HALF, 2)],
			position: [0, Num.divideUnsafe(walls, 2), 0],
			color: finish.tape,
			ink: finish.ink,
		}),
		logWalls(scope, { walls, finish }),
		gableRoof(scope, {
			base: walls,
			half: Num.sum(HALF, 0.08),
			rise: 0.62,
			length: Num.sum(Num.multiply(HALF, 2), 0.1),
			finish,
		}),
		lamplight(finish, [pane]),
		millwork(finish, (tools) => {
			outfitter(tools, finish, walls)
			sashes(tools, finish, [pane])
			joinery(tools, finish, entry)
		}),
		windowDressing(scope, { windows: [pane], finish }),
		finish.trouble === "degraded" && boardedWindow(scope, { center: pane.center, finish }),
		inkBox({
			size: [0.3, 0.5, 0.42],
			position: [1.01, 0.25, -0.42],
			color: finish.stone,
			ink: finish.ink,
			cell: 0.13,
		}),
		stoneChimney(scope, { base: [0.99, 0.5, -0.42], height: Num.sum(walls, 0.4), width: 0.24, finish }),
		toadstools(scope, { position: [-0.55, -0.06, 0.95], finish }),
		door(scope, { position: entry, finish }),
	])
}

const MACHINE_MODELS = {
	processor,
	tank: storageTank,
	loader: loadingBay,
	gateway,
	shed,
} satisfies Record<MachineKind, (scope: Scope, props: { height: number; finish: Finish }) => THREE.Object3D>

/** Service marks hang on the front wall, facing the isometric camera. */
function badgeMount(kind: MachineKind, height: number): { position: Vec3; rotation: Vec3; scale?: number } {
	switch (kind) {
		case "tank":
			return {
				position: [0, Num.sum(height, 0.301), 0],
				rotation: [Num.divideUnsafe(-Math.PI, 2), 0, 0],
				scale: 0.6,
			}
		case "loader":
			return { position: [0.6, Num.sum(height, 0.3), -0.54], rotation: [0, 0, 0], scale: 0.32 }
		case "gateway":
			// The open gate carries its mark on the header board above the passage.
			return {
				position: [
					0,
					Num.sum(Num.ReducerMax.combine(MODULE, Num.subtract(height, 0.5)), GATE_MARK.y),
					GATE_MARK.z,
				],
				rotation: [0, 0, 0],
				scale: 0.5,
			}
		default:
			return {
				// Sheds wear log walls, so their mark hangs on the logs' outer face.
				position: [
					-0.36,
					Num.subtract(Num.ReducerMin.combine(height, Num.multiply(MODULE, 2)), 0.42),
					kind === "shed" ? 0.885 : Num.sum(HALF, 0.03),
				],
				rotation: [0, 0, 0],
				scale: 0.5,
			}
	}
}

/** A flat shadow cast away from the lit faces (toward +x, -z), longer for taller machines. */
function blobShadow({ height, palette, dimmed }: { height: number; palette: InkPalette; dimmed: boolean }) {
	const [dx, dz] = [Num.multiply(height, 0.5), Num.multiply(-height, 0.3)]
	// The footprint swept along (dx, dz): two corners stay, two move, two do both.
	const outline: ReadonlyArray<readonly [number, number]> = [
		[-HALF, HALF],
		[-HALF, -HALF],
		[Num.sum(-HALF, dx), Num.sum(-HALF, dz)],
		[Num.sum(HALF, dx), Num.sum(-HALF, dz)],
		[Num.sum(HALF, dx), Num.sum(HALF, dz)],
		[HALF, HALF],
	]
	// Shape y becomes world -z once the shape is laid flat.
	const footprint = new THREE.Shape(Arr.map(outline, ([x, z]) => new THREE.Vector2(x, -z)))
	const geometry = new THREE.ShapeGeometry(footprint).rotateX(Num.divideUnsafe(-Math.PI, 2))
	const material = new THREE.MeshBasicMaterial({
		color: palette.night ? "#000000" : palette.ink,
		transparent: true,
		opacity: Num.multiply(palette.night ? 0.34 : 0.16, dimmed ? 0.5 : 1),
		depthWrite: false,
		polygonOffset: true,
		polygonOffsetFactor: -1,
		polygonOffsetUnits: -1,
	})
	const shadow = new THREE.Mesh(geometry, material)
	// Under the pad's top face, so the pad keeps its health colour and the shadow shows past its edge.
	shadow.position.y = 0.01
	// Picking walks every part of a machine; the shadow reaches past the pad, so it must not catch clicks.
	shadow.raycast = () => {}
	return shadow
}

/** A raised rail round the selected machine's pad in the selection colour, inked in a deeper
 * shade so the outline never swallows the colour. */
function selectionFrame(palette: InkPalette): Child {
	const [outer, bar, rise] = [3.0, 0.22, 0.14]
	const reach = Num.divideUnsafe(Num.subtract(outer, bar), 2)
	const color = palette.selected
	const ink = fade(palette.selected, palette.ink, 0.45)
	const long: Vec3 = [outer, rise, bar]
	const short: Vec3 = [bar, rise, Num.subtract(outer, Num.multiply(bar, 2))]
	return [
		inkBox({ size: long, position: [0, Num.divideUnsafe(rise, 2), reach], color, ink }),
		inkBox({ size: long, position: [0, Num.divideUnsafe(rise, 2), -reach], color, ink }),
		inkBox({ size: short, position: [reach, Num.divideUnsafe(rise, 2), 0], color, ink }),
		inkBox({ size: short, position: [-reach, Num.divideUnsafe(rise, 2), 0], color, ink }),
	]
}

/** Name of the group standing on a machine's pad. */
export const MACHINE_BODY = "machine-body"

/** One machine on its pad; the outer group carries `userData.pickId` for the scene's raycast. */
export function factoryMachine(
	scope: Scope,
	{
		node,
		position,
		view,
		dimmed,
		selected,
		palette,
		running,
		wind,
		building,
	}: {
		node: Node3D
		position: Vec3
		view: SpatialView
		dimmed: boolean
		selected: boolean
		palette: InkPalette
		running: Running
		/** The map's wind clock, in seconds. */
		wind: () => number
		/** A customized building type; defaults to the one the node's kind implies. */
		building?: MachineKind | undefined
	},
): THREE.Group {
	const kind = building ?? defaultBuilding(node)
	const badge = resolveMachineBadge(node)
	const height = Num.multiply(machineStoreys(node, view), MODULE)
	const recede = (color: string) => (dimmed ? dim(color, palette.paper, 0.72) : color)
	const trouble = health(node.errorRate)
	// Each homestead draws its roof and shutters from earthy sets, stable per node.
	const seed = seedOf(node.id)
	const slate = fade(palette.stone, palette.iron, 0.45)
	const roofs = [palette.foliage[3], palette.foliage[0], slate, palette.evergreen, palette.trunk]
	const shutters = [palette.evergreen, palette.foliage[0], palette.trunk, palette.foliage[2]]
	const finish: Finish = {
		face: recede(palette.tint[kind]),
		ink: recede(palette.ink),
		signal: recede(HEALTH_COLOR[trouble]),
		kraft: recede(palette.kraft),
		tape: recede(palette.tape),
		// Windows are lamplit, and go dark when the service is degraded.
		glass: recede(
			trouble === "degraded"
				? fade(palette.ink, palette.face, 0.45)
				: fade(palette.glow, palette.face, 0.3),
		),
		hazard: recede(palette.selected),
		gifts: Arr.map(palette.gifts, recede),
		running: () => running() && !dimmed,
		stone: recede(palette.stone),
		iron: recede(palette.iron),
		glow: recede(palette.glow),
		timber: recede(palette.trunk),
		shingle: recede(roofs[variant(seed, 1, roofs.length)] ?? palette.trunk),
		shutter: recede(shutters[variant(seed, 2, shutters.length)] ?? palette.evergreen),
		activity: machineActivity(node.throughput),
		trouble,
		seed,
		soil: recede(palette.soil),
		water: recede(palette.water),
		moss: recede(palette.evergreen),
		night: palette.night,
		wind,
	}
	const pad = recede(trouble === "healthy" ? palette.pad : HEALTH_COLOR[trouble])
	const model = MACHINE_MODELS[kind]
	// Everything standing on the pad; the scene finds it by name to pop a new selection.
	const body = group({ position: [0, 0.06, 0] }, [
		millwork(finish, (tools) => paving(tools, finish, pad)),
		model(scope, { height, finish }),
		mapleState(scope, { kind, selected, finish }),
		yard(scope, { kind, finish }),
		badge && factoryBadge(scope, { ...badgeMount(kind, height), muted: dimmed, badge, palette }),
	])
	body.name = MACHINE_BODY
	const machine = group({ position }, [
		// The pad carries health, big enough to read with the whole map in view.
		inkBox({
			size: [2.5, 0.06, 2.5],
			position: [0, 0.03, 0],
			color: pad,
			ink: finish.ink,
		}),
		blobShadow({ height, palette, dimmed }),
		selected && selectionFrame(palette),
		body,
	])
	machine.userData.pickId = node.id
	return machine
}
