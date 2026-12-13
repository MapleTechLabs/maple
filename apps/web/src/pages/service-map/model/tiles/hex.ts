import { PI, abs, cos, sin, sqrt as mathSqrt } from "@maple/math"
import { Number as Num, Array as Arr, Schema } from "effect"

// The board: pointy-top hexes in axial coordinates. One service's tile lies on one cell.

export const Cell = Schema.Struct({ q: Schema.Number, r: Schema.Number })

export type Cell = typeof Cell.Type

/** A point on the ground plane: world x and z. */
export type Point = readonly [number, number]

/** Centre to corner, in world units. Neighbouring centres are `HEX_SIZE * sqrt(3)` apart. */
export const HEX_SIZE = 4

export const NEIGHBOUR_DISTANCE = Num.multiply(HEX_SIZE, mathSqrt(3))

export const ORIGIN: Cell = { q: 0, r: 0 }

export const cellKey = (cell: Cell): string => `${cell.q},${cell.r}`

export const sameCell = (a: Cell, b: Cell): boolean => a.q === b.q && a.r === b.r

const DIRECTIONS: ReadonlyArray<Cell> = [
	{ q: 1, r: 0 },
	{ q: 1, r: -1 },
	{ q: 0, r: -1 },
	{ q: -1, r: 0 },
	{ q: -1, r: 1 },
	{ q: 0, r: 1 },
]

export const neighbours = (cell: Cell): ReadonlyArray<Cell> =>
	Arr.map(DIRECTIONS, (step) => ({ q: Num.sum(cell.q, step.q), r: Num.sum(cell.r, step.r) }))

/** Steps between two cells; 1 means they share a side. */
export const hexDistance = (a: Cell, b: Cell): number => {
	const dq = Num.subtract(a.q, b.q)
	const dr = Num.subtract(a.r, b.r)
	return Num.divideUnsafe(Num.sum(Num.sum(abs(dq), abs(dr)), abs(Num.sum(dq, dr))), 2)
}

export const cellToPoint = (cell: Cell): Point => [
	Num.multiply(NEIGHBOUR_DISTANCE, Num.sum(cell.q, Num.divideUnsafe(cell.r, 2))),
	Num.multiply(Num.multiply(HEX_SIZE, 1.5), cell.r),
]

/** The cell a point on the ground falls in. */
export const pointToCell = ([x, z]: Point): Cell => {
	const r = Num.divideUnsafe(z, Num.multiply(HEX_SIZE, 1.5))
	const q = Num.subtract(Num.divideUnsafe(x, NEIGHBOUR_DISTANCE), Num.divideUnsafe(r, 2))
	const s = Num.subtract(-q, r)
	const rounded = { q: Num.round(q, 0), r: Num.round(r, 0), s: Num.round(s, 0) }
	const drift = {
		q: abs(Num.subtract(rounded.q, q)),
		r: abs(Num.subtract(rounded.r, r)),
		s: abs(Num.subtract(rounded.s, s)),
	}
	// The three cube coordinates sum to zero: the one that rounded furthest is recomputed.
	if (drift.q > drift.r && drift.q > drift.s)
		return { q: Num.subtract(-rounded.r, rounded.s), r: rounded.r }
	if (drift.r > drift.s) return { q: rounded.q, r: Num.subtract(-rounded.q, rounded.s) }
	return { q: rounded.q, r: rounded.r }
}

/** A cell's six corners, counter-clockwise from the lower right. */
export const corners = (cell: Cell): ReadonlyArray<Point> => {
	const [x, z] = cellToPoint(cell)
	return Arr.makeBy(6, (index) => {
		const angle = Num.multiply(Num.divideUnsafe(PI, 180), Num.subtract(Num.multiply(60, index), 30))
		return [
			Num.sum(x, Num.multiply(HEX_SIZE, cos(angle))),
			Num.sum(z, Num.multiply(HEX_SIZE, sin(angle))),
		] as const
	})
}

/** Every cell within `radius` steps of `centre`. */
export const disc = (centre: Cell, radius: number): ReadonlyArray<Cell> =>
	Arr.flatMap(Arr.range(-radius, radius), (dq) =>
		Arr.map(
			Arr.range(
				Num.ReducerMax.combine(-radius, Num.subtract(-dq, radius)),
				Num.ReducerMin.combine(radius, Num.sum(-dq, radius)),
			),
			(dr) => ({
				q: Num.sum(centre.q, dq),
				r: Num.sum(centre.r, dr),
			}),
		),
	)
