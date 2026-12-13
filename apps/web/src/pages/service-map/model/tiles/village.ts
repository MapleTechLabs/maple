import { Number as Num, Array as Arr } from "effect"
import * as THREE from "three"
import type { Biome } from "./biome"
import type { TilePalette } from "./palette"
import { gable, moved, part, pickFrom, type Placing, vary, type Vec3 } from "./solid"

// What a settlement is built from: cottages, townhouses, barns, a church, a town hall, market
// stalls, a well and a town wall. Every building stands on y = 0 with its front on +z.

type Parts = ReadonlyArray<THREE.BufferGeometry>

export interface Building {
	/** Walls and roofs: the volumes the ink follows. */
	readonly solid: Parts
	/** Doors, windows, beams and footings: too small to outline. The window panes among them
	 * (`isPane`) are drawn apart, unlit: dark by day and lit at night. */
	readonly trim: Parts
}

/** `building` put somewhere on the tile. */
export const placed = (building: Building, placing: Placing): Building => ({
	solid: moved(building.solid, placing),
	trim: moved(building.trim, placing),
})

const slab = (
	width: number,
	height: number,
	depth: number,
	color: string | THREE.Color,
	at: Vec3,
): THREE.BufferGeometry => part(new THREE.BoxGeometry(width, height, depth), color, { position: at })

/** Height of the stone footing every building stands on. */
const FOOT = 0.04

/** How far a door or a window stands proud of its wall. */
const PROUD = 0.005

/** Every window pane made, so a tile can tell them from the rest of its trim. */
const panes = new WeakSet<THREE.BufferGeometry>()

export const isPane = (geometry: THREE.BufferGeometry): boolean => panes.has(geometry)

/** A window pane. Its colour is the glass material's, the same for every window on the map. */
const pane = (width: number, height: number, depth: number, at: Vec3): THREE.BufferGeometry => {
	const made = slab(width, height, depth, "white", at)
	panes.add(made)
	return made
}

/** A pitched roof on a wall top `width` by `depth` at height `base`: the two gable ends filled in
 * with wall, and two roof planes with thickness that overhang the walls by `eave`. */
const pitched = (
	width: number,
	rise: number,
	depth: number,
	base: number,
	walls: THREE.Color,
	roof: THREE.Color,
	eave: number,
): Parts => {
	const pitch = Math.atan2(rise, Num.divideUnsafe(width, 2))
	const reach = Num.sum(Num.divideUnsafe(width, 2), eave)
	const length = Num.divideUnsafe(reach, Math.cos(pitch))
	const thickness = 0.035
	const plane = (side: number) =>
		part(
			new THREE.BoxGeometry(length, thickness, Num.sum(depth, Num.multiply(eave, 2)))
				.rotateZ(Num.multiply(-side, pitch))
				.translate(
					Num.sum(
						Num.divideUnsafe(Num.multiply(side, reach), 2),
						Num.multiply(Num.multiply(side, Math.sin(pitch)), Num.divideUnsafe(thickness, 2)),
					),
					Num.sum(
						Num.subtract(
							Num.sum(base, rise),
							Num.multiply(Num.divideUnsafe(reach, 2), Math.tan(pitch)),
						),
						Num.multiply(Math.cos(pitch), Num.divideUnsafe(thickness, 2)),
					),
					0,
				),
			roof,
		)
	return [gable(width, rise, depth, walls).translate(0, base, 0), plane(1), plane(-1)]
}

const chimney = (palette: TilePalette, x: number, top: number, z: number): Building => ({
	solid: [slab(0.07, 0.2, 0.07, palette.stone, [x, Num.subtract(top, 0.1), z])],
	trim: [slab(0.09, 0.025, 0.09, palette.steel, [x, Num.sum(top, 0.012), z])],
})

/** Windows along a wall facing +z at depth `z`: `count` of them spread over `width`. */
const windowsAcross = (
	count: number,
	width: number,
	y: number,
	z: number,
	size: readonly [number, number] = [0.06, 0.07],
): Parts =>
	Arr.makeBy(count, (index) =>
		pane(size[0], size[1], 0.014, [
			Num.multiply(
				Num.subtract(index, Num.divideUnsafe(Num.decrement(count), 2)),
				Num.divideUnsafe(width, count),
			),
			y,
			Num.sum(z, PROUD),
		]),
	)

/** A cottage: one storey under a pitched roof, a door between two windows, a chimney. */
export const cottage = (palette: TilePalette, biome: Biome, random: () => number): Building => {
	const width = Num.sum(0.36, Num.multiply(random(), 0.1))
	const depth = Num.sum(0.44, Num.multiply(random(), 0.12))
	const height = Num.sum(0.2, Num.multiply(random(), 0.08))
	const rise = Num.sum(0.17, Num.multiply(random(), 0.07))
	const walls = vary(pickFrom(palette.walls, random, palette.dome), random, 0.03)
	const roof = vary(pickFrom(biome.roofs, random, palette.banner), random)
	const stack = chimney(
		palette,
		Num.multiply(width, 0.2),
		Num.sum(Num.sum(FOOT, height), Num.multiply(rise, 0.95)),
		Num.multiply(-depth, 0.2),
	)
	return {
		solid: [
			slab(width, height, depth, walls, [0, Num.sum(FOOT, Num.divideUnsafe(height, 2)), 0]),
			...pitched(width, rise, depth, Num.sum(FOOT, height), walls, roof, 0.05),
			...stack.solid,
		],
		trim: [
			slab(Num.sum(width, 0.05), FOOT, Num.sum(depth, 0.05), palette.stone, [
				0,
				Num.divideUnsafe(FOOT, 2),
				0,
			]),
			slab(0.08, 0.13, 0.014, palette.timber, [
				0,
				Num.sum(FOOT, 0.065),
				Num.sum(Num.divideUnsafe(depth, 2), PROUD),
			]),
			...Arr.map([-1, 1], (side) =>
				pane(0.06, 0.065, 0.014, [
					Num.multiply(Num.multiply(side, width), 0.31),
					Num.sum(FOOT, Num.multiply(height, 0.6)),
					Num.sum(Num.divideUnsafe(depth, 2), PROUD),
				]),
			),
			...Arr.map([-1, 1], (side) =>
				pane(0.014, 0.065, 0.08, [
					Num.multiply(side, Num.sum(Num.divideUnsafe(width, 2), PROUD)),
					Num.sum(FOOT, Num.multiply(height, 0.6)),
					Num.multiply(-depth, 0.05),
				]),
			),
			...stack.trim,
		],
	}
}

/** A townhouse: a stone ground floor, one or two timber-framed storeys jettied out over it, a
 * steep roof. Towns are built of these. */
export const townhouse = (palette: TilePalette, biome: Biome, random: () => number): Building => {
	const width = Num.sum(0.3, Num.multiply(random(), 0.08))
	const depth = Num.sum(0.36, Num.multiply(random(), 0.1))
	const storey = 0.19
	const upperFloors = random() < 0.4 ? 2 : 1
	const upper = Num.multiply(storey, upperFloors)
	const rise = Num.sum(0.24, Num.multiply(random(), 0.08))
	const jetty = 0.05
	const walls = vary(pickFrom(palette.walls, random, palette.dome), random, 0.03)
	const roof = vary(pickFrom(biome.roofs, random, palette.banner), random)
	const eaves = Num.sum(Num.sum(FOOT, storey), upper)
	const front = Num.divideUnsafe(Num.sum(depth, jetty), 2)
	const stack = chimney(
		palette,
		Num.multiply(-width, 0.22),
		Num.sum(eaves, Num.multiply(rise, 0.95)),
		Num.multiply(-depth, 0.15),
	)
	return {
		solid: [
			slab(width, storey, depth, palette.stoneLight, [
				0,
				Num.sum(FOOT, Num.divideUnsafe(storey, 2)),
				0,
			]),
			slab(Num.sum(width, jetty), upper, Num.sum(depth, jetty), walls, [
				0,
				Num.sum(Num.sum(FOOT, storey), Num.divideUnsafe(upper, 2)),
				0,
			]),
			...pitched(Num.sum(width, jetty), rise, Num.sum(depth, jetty), eaves, walls, roof, 0.04),
			...stack.solid,
		],
		trim: [
			slab(Num.sum(width, 0.05), FOOT, Num.sum(depth, 0.05), palette.stone, [
				0,
				Num.divideUnsafe(FOOT, 2),
				0,
			]),
			slab(0.08, 0.14, 0.014, palette.timber, [
				Num.multiply(-width, 0.2),
				Num.sum(FOOT, 0.07),
				Num.sum(Num.divideUnsafe(depth, 2), PROUD),
			]),
			pane(0.07, 0.07, 0.014, [
				Num.multiply(width, 0.22),
				Num.sum(FOOT, Num.multiply(storey, 0.58)),
				Num.sum(Num.divideUnsafe(depth, 2), PROUD),
			]),
			...Arr.flatMap(Arr.range(0, Num.decrement(upperFloors)), (floor) => {
				const level = Num.sum(Num.sum(FOOT, storey), Num.multiply(floor, storey))
				return [
					...windowsAcross(2, width, Num.sum(level, Num.multiply(storey, 0.55)), front),
					// The frame: a beam under each floor, and posts at the corners and the middle.
					slab(Num.sum(Num.sum(width, jetty), 0.01), 0.018, 0.012, palette.timber, [
						0,
						Num.sum(level, 0.009),
						Num.sum(front, PROUD),
					]),
				]
			}),
			...Arr.map([-1, 0, 1], (post) =>
				slab(0.018, upper, 0.012, palette.timber, [
					Num.divideUnsafe(Num.multiply(post, Num.subtract(Num.sum(width, jetty), 0.018)), 2),
					Num.sum(Num.sum(FOOT, storey), Num.divideUnsafe(upper, 2)),
					Num.sum(front, PROUD),
				]),
			),
			...stack.trim,
		],
	}
}

/** A barn: wide, low, planked, with a door a cart could drive through. */
export const barn = (palette: TilePalette, biome: Biome, random: () => number): Building => {
	const width = Num.sum(0.48, Num.multiply(random(), 0.1))
	const depth = Num.sum(0.56, Num.multiply(random(), 0.12))
	const height = 0.2
	const rise = Num.sum(0.24, Num.multiply(random(), 0.05))
	const planks = vary(palette.plank, random, 0.04)
	const roof = vary(pickFrom(biome.roofs, random, palette.banner), random)
	return {
		solid: [
			slab(width, height, depth, planks, [0, Num.sum(FOOT, Num.divideUnsafe(height, 2)), 0]),
			...pitched(width, rise, depth, Num.sum(FOOT, height), planks, roof, 0.06),
		],
		trim: [
			slab(Num.sum(width, 0.05), FOOT, Num.sum(depth, 0.05), palette.stone, [
				0,
				Num.divideUnsafe(FOOT, 2),
				0,
			]),
			slab(0.2, 0.17, 0.014, palette.timber, [
				0,
				Num.sum(FOOT, 0.085),
				Num.sum(Num.divideUnsafe(depth, 2), PROUD),
			]),
			slab(0.08, 0.07, 0.014, palette.steel, [
				0,
				Num.sum(Num.sum(FOOT, height), Num.multiply(rise, 0.35)),
				Num.sum(Num.divideUnsafe(depth, 2), PROUD),
			]),
		],
	}
}

/** A church: a nave with tall windows and an apse, and a tower with a belfry under a spire.
 * `grand` scales it up for a city. */
export const church = (palette: TilePalette, biome: Biome, random: () => number, grand: number): Building => {
	const roof = vary(pickFrom(biome.roofs, random, palette.banner), random)
	const walls = new THREE.Color(palette.walls[2] ?? palette.dome)
	const [width, height, depth] = [0.5, 0.44, 0.92]
	const tower = 1.02
	const apse = new THREE.CylinderGeometry(
		Num.multiply(width, 0.42),
		Num.multiply(width, 0.42),
		Num.multiply(height, 0.85),
		8,
		1,
		false,
		0,
		Math.PI,
	)
		.rotateY(Num.divideUnsafe(Math.PI, 2))
		.translate(
			0,
			Num.sum(FOOT, Num.divideUnsafe(Num.multiply(height, 0.85), 2)),
			Num.sum(0.1, Num.divideUnsafe(depth, 2)),
		)
	const apseRoof = new THREE.ConeGeometry(Num.multiply(width, 0.46), 0.2, 8, 1, false, 0, Math.PI)
		.rotateY(Num.divideUnsafe(Math.PI, 2))
		.translate(
			0,
			Num.sum(Num.sum(FOOT, Num.multiply(height, 0.85)), 0.1),
			Num.sum(0.1, Num.divideUnsafe(depth, 2)),
		)
	const building: Building = {
		solid: [
			slab(width, height, depth, walls, [0, Num.sum(FOOT, Num.divideUnsafe(height, 2)), 0.1]),
			...Arr.map(pitched(width, 0.28, depth, Num.sum(FOOT, height), walls, roof, 0.04), (piece) =>
				piece.translate(0, 0, 0.1),
			),
			part(apse, walls),
			part(apseRoof, roof),
			slab(0.34, tower, 0.34, palette.walls[0] ?? palette.dome, [
				0,
				Num.sum(FOOT, Num.divideUnsafe(tower, 2)),
				-0.5,
			]),
			part(new THREE.ConeGeometry(0.29, 0.74, 4), roof, {
				position: [0, Num.sum(Num.sum(FOOT, tower), 0.37), -0.5],
				turn: Num.divideUnsafe(Math.PI, 4),
			}),
		],
		trim: [
			slab(Num.sum(width, 0.06), FOOT, Num.sum(depth, 0.06), palette.stone, [
				0,
				Num.divideUnsafe(FOOT, 2),
				0.1,
			]),
			slab(0.4, FOOT, 0.4, palette.stone, [0, Num.divideUnsafe(FOOT, 2), -0.5]),
			// Tall windows down both sides of the nave, and buttresses between them.
			...Arr.flatMap([-1, 1], (side) => [
				...Arr.map([-0.2, 0.08, 0.36], (z) =>
					pane(0.014, 0.2, 0.07, [
						Num.multiply(side, Num.sum(Num.divideUnsafe(width, 2), PROUD)),
						Num.sum(FOOT, Num.multiply(height, 0.55)),
						z,
					]),
				),
				...Arr.map([-0.06, 0.22], (z) =>
					slab(0.05, Num.multiply(height, 0.8), 0.06, palette.stoneLight, [
						Num.multiply(side, Num.sum(Num.divideUnsafe(width, 2), 0.02)),
						Num.sum(FOOT, Num.multiply(height, 0.4)),
						z,
					]),
				),
			]),
			// Belfry openings on every face of the tower, and the west door at its foot.
			...Arr.map([0, 1, 2, 3], (face) =>
				part(new THREE.BoxGeometry(0.1, 0.16, 0.014), palette.steel, {
					position: [
						Num.multiply(
							Math.sin(Num.divideUnsafe(Num.multiply(face, Math.PI), 2)),
							Num.sum(0.17, PROUD),
						),
						Num.subtract(Num.sum(FOOT, tower), 0.16),
						Num.sum(
							-0.5,
							Num.multiply(
								Math.cos(Num.divideUnsafe(Num.multiply(face, Math.PI), 2)),
								Num.sum(0.17, PROUD),
							),
						),
					],
					turn: Num.divideUnsafe(Num.multiply(face, Math.PI), 2),
				}),
			),
			slab(0.1, 0.17, 0.014, palette.timber, [
				0,
				Num.sum(FOOT, 0.085),
				Num.subtract(Num.subtract(-0.5, 0.17), PROUD),
			]),
			slab(0.016, 0.14, 0.016, palette.stoneLight, [0, Num.sum(Num.sum(FOOT, tower), 0.8), -0.5]),
			slab(0.07, 0.016, 0.016, palette.stoneLight, [0, Num.sum(Num.sum(FOOT, tower), 0.82), -0.5]),
		],
	}
	return placed(building, { scale: [grand, grand, grand] })
}

/** How tall a church stands, for the tile's height and the top of its spire. */
export const CHURCH_HEIGHT = 1.9

/** A town hall: an arcade at street level, a row of windows above, a hipped roof and a clock turret. */
export const townHall = (palette: TilePalette, biome: Biome, random: () => number): Building => {
	const [width, height, depth] = [0.66, 0.42, 0.52]
	const roof = vary(pickFrom(biome.roofs, random, palette.banner), random)
	const top = Num.sum(FOOT, height)
	return {
		solid: [
			slab(width, height, depth, palette.walls[2] ?? palette.dome, [
				0,
				Num.sum(FOOT, Num.divideUnsafe(height, 2)),
				0,
			]),
			part(new THREE.ConeGeometry(0.5, 0.26, 4), roof, {
				position: [0, Num.sum(top, 0.13), 0],
				turn: Num.divideUnsafe(Math.PI, 4),
				scale: [1, 1, 0.82],
			}),
			slab(0.17, 0.26, 0.17, palette.walls[0] ?? palette.dome, [0, Num.sum(top, 0.26), 0]),
			part(new THREE.ConeGeometry(0.14, 0.3, 4), roof, {
				position: [0, Num.sum(top, 0.54), 0],
				turn: Num.divideUnsafe(Math.PI, 4),
			}),
		],
		trim: [
			slab(Num.sum(width, 0.08), FOOT, Num.sum(depth, 0.08), palette.stone, [
				0,
				Num.divideUnsafe(FOOT, 2),
				0,
			]),
			...Arr.map([-0.24, -0.08, 0.08, 0.24], (x) =>
				slab(0.09, 0.15, 0.014, palette.steel, [
					x,
					Num.sum(FOOT, 0.075),
					Num.sum(Num.divideUnsafe(depth, 2), PROUD),
				]),
			),
			...windowsAcross(
				4,
				Num.multiply(width, 0.92),
				Num.sum(FOOT, Num.multiply(height, 0.72)),
				Num.divideUnsafe(depth, 2),
			),
			part(
				new THREE.CylinderGeometry(0.05, 0.05, 0.012, 10).rotateX(Num.divideUnsafe(Math.PI, 2)),
				palette.dome,
				{
					position: [0, Num.sum(top, 0.31), Num.sum(0.085, PROUD)],
				},
			),
		],
	}
}

/** A market stall: a counter under a striped awning on four posts. */
export const stall = (palette: TilePalette, random: () => number): Building => {
	const awning = pickFrom(palette.awnings, random, palette.banner)
	return {
		solid: [
			part(new THREE.BoxGeometry(0.28, 0.02, 0.2).rotateX(0.22), awning, { position: [0, 0.2, 0] }),
			slab(0.22, 0.07, 0.1, palette.plank, [0, 0.035, -0.02]),
		],
		trim: Arr.flatMap([-1, 1], (x) =>
			Arr.map([-1, 1], (z) =>
				slab(0.016, 0.2, 0.016, palette.timber, [Num.multiply(x, 0.12), 0.1, Num.multiply(z, 0.08)]),
			),
		),
	}
}

/** The well in the square: a stone ring of water under a small roof. */
export const well = (palette: TilePalette, biome: Biome, random: () => number): Building => ({
	solid: [
		part(new THREE.CylinderGeometry(0.1, 0.11, 0.09, 10), palette.stone, { position: [0, 0.045, 0] }),
		...pitched(
			0.16,
			0.06,
			0.2,
			0.24,
			new THREE.Color(palette.timber),
			vary(pickFrom(biome.roofs, random, palette.banner), random),
			0.03,
		),
	],
	trim: [
		part(new THREE.CylinderGeometry(0.075, 0.075, 0.01, 10), palette.waterDeep, {
			position: [0, 0.092, 0],
		}),
		slab(0.018, 0.24, 0.018, palette.timber, [-0.085, 0.12, 0]),
		slab(0.018, 0.24, 0.018, palette.timber, [0.085, 0.12, 0]),
	],
})

/** Corners in the town wall's ring. */
const WALL_CORNERS = 18

/** A town wall `radius` out from the square: stretches of wall between round towers, open where
 * a road or a railway (`corridors`, radians) leaves the town, and wherever `blocked` says
 * something else lies on its line (a pond). */
export const townWall = (
	palette: TilePalette,
	biome: Biome,
	random: () => number,
	radius: number,
	corridors: ReadonlyArray<number>,
	blocked: (at: readonly [number, number]) => boolean = () => false,
): Building => {
	const roof = vary(pickFrom(biome.roofs, random, palette.banner), random)
	const gate = Math.asin(Num.ReducerMin.combine(1, Num.divideUnsafe(0.55, radius)))
	const corner = (index: number): readonly [number, number] => {
		const angle = Num.multiply(
			Num.multiply(Num.divideUnsafe(Num.remainder(index, WALL_CORNERS), WALL_CORNERS), Math.PI),
			2,
		)
		return [Num.multiply(Math.cos(angle), radius), Num.multiply(Math.sin(angle), radius)]
	}
	/** A stretch stands unless a way out of the town passes through it, or either of its ends
	 * (where a tower may stand) or its middle is blocked. */
	const stands = (index: number): boolean => {
		const middle = Num.multiply(
			Num.multiply(Num.divideUnsafe(Num.sum(index, 0.5), WALL_CORNERS), Math.PI),
			2,
		)
		const ends = [
			corner(index),
			corner(Num.increment(index)),
			[Num.multiply(Math.cos(middle), radius), Num.multiply(Math.sin(middle), radius)] as const,
		]
		if (Arr.some(ends, blocked)) return false
		return !Arr.some(
			corridors,
			(corridor) =>
				Math.abs(
					Math.atan2(
						Math.sin(Num.subtract(middle, corridor)),
						Math.cos(Num.subtract(middle, corridor)),
					),
				) < gate,
		)
	}
	const stretches = Arr.filter(Arr.range(0, Num.decrement(WALL_CORNERS)), stands)
	// A tower at each gate, and one every third corner along an unbroken wall.
	const towers = Arr.filter(
		Arr.range(0, Num.decrement(WALL_CORNERS)),
		(index) =>
			(stands(index) || stands(Num.decrement(Num.sum(index, WALL_CORNERS)))) &&
			(stands(index) !== stands(Num.decrement(Num.sum(index, WALL_CORNERS))) ||
				Num.remainder(index, 3) === 0),
	)
	const along = (index: number, width: number, height: number, depth: number, y: number, color: string) => {
		const [from, to] = [corner(index), corner(Num.increment(index))]
		return part(
			new THREE.BoxGeometry(
				Num.sum(Math.hypot(Num.subtract(to[0], from[0]), Num.subtract(to[1], from[1])), width),
				height,
				depth,
			),
			color,
			{
				position: [
					Num.divideUnsafe(Num.sum(from[0], to[0]), 2),
					y,
					Num.divideUnsafe(Num.sum(from[1], to[1]), 2),
				],
				turn: -Math.atan2(Num.subtract(to[1], from[1]), Num.subtract(to[0], from[0])),
			},
		)
	}
	return {
		solid: [
			...Arr.map(stretches, (index) => along(index, 0, 0.3, 0.09, 0.15, palette.stone)),
			...Arr.flatMap(towers, (index) => {
				const [x, z] = corner(index)
				return [
					part(new THREE.CylinderGeometry(0.11, 0.125, 0.44, 8), palette.stone, {
						position: [x, 0.22, z],
					}),
					part(new THREE.ConeGeometry(0.15, 0.17, 8), roof, { position: [x, 0.525, z] }),
				]
			}),
		],
		trim: Arr.map(stretches, (index) => along(index, 0.02, 0.035, 0.12, 0.3, palette.stoneLight)),
	}
}
