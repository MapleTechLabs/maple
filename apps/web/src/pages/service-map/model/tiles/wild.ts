import { Number as Num, Array as Arr } from "effect"
import * as THREE from "three"
import type { Biome } from "./biome"
import type { TilePalette } from "./palette"
import { creases, fuse, moved, part, pickFrom, seeded, vary } from "./solid"
import { boulder, earthBlock, field, patch, scatter, tree } from "./tile"
import { barn, cottage, isPane, placed } from "./village"

// The open country between and around the services: tiles nobody lives on. Each takes the biome
// of the service nearest to it, so a namespace's country runs on past its last village.

export type Feature = "forest" | "meadow" | "hills" | "mountain" | "farm"

export interface WildSpec {
	/** The cell's key: the same cell is always the same country. */
	readonly key: string
	readonly biome: Biome
	readonly feature: Feature
	readonly palette: TilePalette
}

export interface WildTile {
	readonly geometry: THREE.BufferGeometry
	readonly ink: THREE.BufferGeometry
	/** A farm's window panes, drawn unlit in the map's glass colour; `null` elsewhere. */
	readonly glass: THREE.BufferGeometry | null
}

/** What a cell of open country is. Mountains only stand where no tile can be put (`ring` 2): a
 * cell beside a tile is foothills instead, so a place to build is never hidden under a peak. */
export const featureOf = (key: string, ring: 1 | 2, biome: Biome): Feature => {
	const roll = seeded(`feature:${key}`)()
	// Rocky and snowy country runs to mountains; wooded country to forest.
	const peaks = biome.boulders > 1 ? 0.34 : 0.14
	const woods = Num.sum(0.2, Num.ReducerMin.combine(0.3, Num.multiply(biome.woodland, 0.12)))
	const feature: Feature =
		roll < peaks
			? "mountain"
			: roll < Num.sum(peaks, woods)
				? "forest"
				: roll < Num.sum(Num.sum(peaks, woods), 0.16)
					? "hills"
					: roll < Num.sum(Num.sum(Num.sum(peaks, woods), 0.16), biome.fieldCount > 2 ? 0.26 : 0.1)
						? "farm"
						: "meadow"
	return feature === "mountain" && ring === 1 ? "hills" : feature
}

type Parts = ReadonlyArray<THREE.BufferGeometry>

/** A grassy mound standing on y = 0. */
const mound = (random: () => number, color: THREE.Color): THREE.BufferGeometry => {
	const radius = Num.sum(0.7, Num.multiply(random(), 0.6))
	return part(
		new THREE.SphereGeometry(radius, 7, 3, 0, Num.multiply(Math.PI, 2), 0, Num.divideUnsafe(Math.PI, 2)),
		color,
		{
			turn: Num.multiply(random(), Math.PI),
			scale: [1, Num.sum(0.38, Num.multiply(random(), 0.2)), 1],
		},
	)
}

/** A peak standing on y = 0: a six-sided cone of rock under a cap of snow. */
const peak = (palette: TilePalette, random: () => number): Parts => {
	const radius = Num.sum(0.95, Num.multiply(random(), 0.55))
	const height = Num.sum(1.5, Num.multiply(random(), 1.1))
	const cap = 0.36
	return [
		part(new THREE.ConeGeometry(radius, height, 6), vary(palette.rock, random, 0.05), {
			position: [0, Num.divideUnsafe(height, 2), 0],
			turn: Num.multiply(random(), Math.PI),
		}),
		part(
			new THREE.ConeGeometry(
				Num.multiply(Num.multiply(radius, cap), 1.04),
				Num.multiply(height, cap),
				6,
			),
			palette.snow,
			{
				position: [
					0,
					Num.sum(Num.multiply(height, Num.subtract(1, Num.divideUnsafe(cap, 2))), 0.01),
					0,
				],
				turn: Num.multiply(random(), Math.PI),
			},
		),
	]
}

export const buildWild = ({ key, biome, feature, palette }: WildSpec): WildTile => {
	const random = seeded(`wild:${key}`)
	const taken: Array<readonly [number, number]> = []
	const ground = vary(pickFrom(biome.grounds, random, biome.turf), random, 0.01)
	const on = (parts: Parts, at: readonly [number, number]): Parts =>
		moved(parts, { position: [at[0], 0, at[1]] })
	const trees = (count: number, near: number, far: number): Parts =>
		Arr.flatMap(scatter(random, count, 0.44, near, far, taken), (spot) =>
			on(tree(palette, biome, random), spot.at),
		)
	const rocks = (count: number): Parts =>
		Arr.flatMap(scatter(random, count, 0.5, 0.3, 0.86, taken), (spot) =>
			on(boulder(palette, random), spot.at),
		)
	const flat: Array<THREE.BufferGeometry> = []
	const raised: Array<THREE.BufferGeometry> = []
	const panes: Array<THREE.BufferGeometry> = []
	if (feature === "forest") {
		raised.push(
			...rocks(2),
			...trees(Num.round(Num.sum(36, Num.multiply(biome.woodland, 14)), 0), 0.1, 0.9),
		)
	} else if (feature === "hills") {
		const mounds = Arr.flatMap(scatter(random, 4, 1.3, 0.2, 0.62, taken), (spot) =>
			on([mound(random, ground.clone().offsetHSL(0, 0, -0.03))], spot.at),
		)
		raised.push(
			...mounds,
			...rocks(3),
			...trees(Num.round(Num.sum(6, Num.multiply(biome.woodland, 4)), 0), 0.4, 0.9),
		)
	} else if (feature === "mountain") {
		const peaks = Arr.flatMap(scatter(random, 3, 1.25, 0, 0.5, taken), (spot) =>
			on(peak(palette, random), spot.at),
		)
		raised.push(
			...peaks,
			...rocks(6),
			...trees(Num.round(Num.sum(5, Num.multiply(biome.woodland, 3)), 0), 1.7, 0.92),
		)
	} else if (feature === "farm") {
		const strips = Arr.map(scatter(random, 7, 1.35, 0.9, 0.74, taken), (spot) =>
			field(biome, random)
				.rotateY(Num.multiply(random(), Math.PI))
				.translate(spot.at[0], 0, spot.at[1]),
		)
		const yard = [
			placed(barn(palette, biome, random), {
				position: [0.2, 0, -0.1],
				turn: Num.multiply(random(), Math.PI),
			}),
			placed(cottage(palette, biome, random), {
				position: [-0.45, 0, 0.3],
				turn: Num.multiply(random(), Math.PI),
			}),
		]
		// The barn and the cottage: no tree is planted in either.
		taken.push([0.2, -0.1], [-0.45, 0.3])
		const trim = Arr.flatMap(yard, (built) => built.trim)
		panes.push(...Arr.filter(trim, isPane))
		flat.push(
			patch(random, 0.9, 0.005, biome.yard),
			...strips,
			...Arr.filter(trim, (piece) => !isPane(piece)),
		)
		raised.push(...Arr.flatMap(yard, (built) => built.solid), ...trees(6, 1.2, 0.9))
	} else {
		// A meadow: a few trees, a few rocks and drifts of flowers.
		const flowers = Arr.map(scatter(random, 9, 0.5, 0.2, 0.85, taken), (spot) =>
			patch(
				random,
				Num.sum(0.1, Num.multiply(random(), 0.08)),
				0.012,
				pickFrom(palette.awnings, random, palette.snow),
			).translate(spot.at[0], 0, spot.at[1]),
		)
		flat.push(...flowers)
		raised.push(
			...rocks(2),
			...trees(Num.round(Num.sum(5, Num.multiply(biome.woodland, 4)), 0), 0.3, 0.9),
		)
	}
	const inked = fuse(raised)
	return {
		geometry: fuse([earthBlock(palette, biome.turf, ground.getStyle()), ...flat, inked]),
		ink: creases(inked),
		glass: panes.length === 0 ? null : fuse(panes),
	}
}
