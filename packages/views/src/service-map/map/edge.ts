import { abs, ceil, floor, sign } from "@maple/math"
import { getSmoothStepPath, Position } from "@xyflow/system"
import { Number as Num, Array as Arr } from "effect"
import type { Rect, XY } from "../xyflow/geometry"

export const arrowColor = "color-mix(in oklab, var(--foreground) 88%, var(--muted-foreground))"

/** Keep the source hue while adjusting contrast against light and dark canvases. */
export const trafficAccent = (color: string, foreground = "var(--foreground)") =>
	`color-mix(in oklab, ${color} 72%, ${foreground})`

/** The shaft stops at the back of the arrow. Leave a small gap before the card. */
export const arrowBase = (target: XY): XY => ({ x: Num.subtract(target.x, 10), y: target.y })
// Tuck the shaft into the notch, keeping the tip and swept wings clear of the card.
export const arrowPath = (base: XY) =>
	`M${base.x},${base.y} l-1.6,-3.6 q-.3,-.8 .5,-.5 L${Num.sum(base.x, 7)},${base.y} l-8.1,4.1 q-.8,.3 -.5,-.5 Z`

const clearance = 14

interface Column {
	left: number
	right: number
	blocked: Array<{ left: number; right: number; top: number; bottom: number }>
}

/** Group aligned cards once per layout. A long link can travel horizontally through
 * the gaps in each intervening column and change height in the open space between. */
export const routingColumns = (cards: ReadonlyArray<Rect>) => {
	const columns: Array<Column> = []
	for (const card of [...cards].sort((a, b) => Num.subtract(a.x, b.x))) {
		let column = columns[Num.decrement(columns.length)]
		if (!column || card.x > Num.sum(column.right, 32)) {
			column = { left: card.x, right: Num.sum(card.x, card.width), blocked: [] }
			columns.push(column)
		}
		column.right = Num.ReducerMax.combine(column.right, Num.sum(card.x, card.width))
		column.blocked.push({
			left: card.x,
			right: Num.sum(card.x, card.width),
			top: Num.subtract(card.y, clearance),
			bottom: Num.sum(Num.sum(card.y, card.height), clearance),
		})
	}
	for (const column of columns) column.blocked.sort((a, b) => Num.subtract(a.top, b.top))
	return columns
}

/** Dragged neighbors can share an endpoint's column but extend into the route.
 * Keep just the obstacles between the ports, preserving the vertical sort. */
const betweenPorts = (column: Column, start: number, end: number): Column | undefined => {
	if (column.right <= start || column.left >= end) return undefined
	if (column.left > start && column.right < end) return column
	const blocked = Arr.filter(column.blocked, (card) => card.right > start && card.left < end)
	if (blocked.length === 0) return undefined
	return {
		left: Arr.reduce(blocked, end, (x, card) => Num.ReducerMin.combine(x, card.left)),
		right: Arr.reduce(blocked, start, (x, card) => Num.ReducerMax.combine(x, card.right)),
		blocked,
	}
}

const nearestGap = (column: Column, desired: number) => {
	let above = desired
	let below = desired
	for (const interval of column.blocked) {
		if (interval.top >= below) break
		below = Num.ReducerMax.combine(below, interval.bottom)
	}
	for (let i = Num.decrement(column.blocked.length); i >= 0; i = Num.decrement(i)) {
		const interval = column.blocked[i]
		if (interval && interval.bottom > above) above = Num.ReducerMin.combine(above, interval.top)
	}
	return Num.subtract(desired, above) < Num.subtract(below, desired) ? above : below
}

interface Bend {
	readonly from: XY
	readonly to: XY
	readonly middle: number
}

/** Separate overlapping vertical runs in the same gap. Keep disjoint elbows
 * centered and leave room for a horizontal lead at both ends. */
export const verticalLanes = () => {
	const lanes = new Map<number, Array<{ top: number; bottom: number }>>()
	const step = 16
	return (from: XY, to: XY) => {
		const center = Num.divideUnsafe(Num.sum(from.x, to.x), 2)
		if (from.y === to.y) return center
		const top = Num.ReducerMin.combine(from.y, to.y)
		const bottom = Num.ReducerMax.combine(from.y, to.y)
		const room = Num.ReducerMax.combine(
			0,
			Num.subtract(Num.divideUnsafe(Num.subtract(to.x, from.x), 2), 28),
		)
		const slots = floor(Num.divideUnsafe(room, step))
		for (let i = 0; i <= Num.multiply(2, slots); i = Num.increment(i)) {
			const x = Num.sum(
				center,
				Num.multiply(ceil(Num.divideUnsafe(i, 2)), Num.remainder(i, 2) === 1 ? -step : step),
			)
			const bucket = floor(Num.divideUnsafe(x, step))
			const runs = lanes.get(bucket) ?? []
			if (Arr.some(runs, (run) => Num.sum(run.bottom, 5) > top && Num.subtract(run.top, 5) < bottom))
				continue
			runs.push({ top, bottom })
			lanes.set(bucket, runs)
			return x
		}
		return center
	}
}

/** Keep the rate outside both horizontal runs, away from the rounded corners. */
export const labelPoint = ({ from, to }: Bend, flip: boolean, height: number) => {
	const below = to.y < from.y !== flip
	const gap = Num.sum(Num.divideUnsafe(height, 2), 7)
	return {
		x: Num.subtract(Num.divideUnsafe(Num.sum(from.x, to.x), 2), from.y === to.y ? 0 : 9),
		y: below
			? Num.sum(Num.ReducerMax.combine(from.y, to.y), gap)
			: Num.subtract(Num.ReducerMin.combine(from.y, to.y), gap),
	}
}

const radius = (from: XY, to: XY) =>
	Num.ReducerMin.combineAll([
		16,
		Num.divideUnsafe(Num.subtract(to.x, from.x), 2),
		Num.divideUnsafe(abs(Num.subtract(to.y, from.y)), 2),
	])

/** Reserve the two runs and the upright, including the corner arcs. */
export const markBend = ({ from, to, middle: mid }: Bend, mark: (rect: Rect) => void) => {
	const r = radius(from, to)
	mark({
		x: Num.subtract(from.x, 3),
		y: Num.subtract(from.y, 3),
		width: Num.sum(Num.subtract(mid, from.x), 6),
		height: 6,
	})
	mark({
		x: Num.subtract(mid, 3),
		y: Num.subtract(to.y, 3),
		width: Num.sum(Num.subtract(to.x, mid), 6),
		height: 6,
	})
	if (r > 0)
		mark({
			x: Num.subtract(Num.subtract(mid, r), 3),
			y: Num.subtract(Num.ReducerMin.combine(from.y, to.y), 3),
			width: Num.sum(Num.multiply(2, r), 6),
			height: Num.sum(abs(Num.subtract(to.y, from.y)), 6),
		})
}

export const edgeGeometry = (
	source: XY,
	target: XY,
	columns: ReadonlyArray<Column>,
	lane = verticalLanes(),
) => {
	const dx = Num.subtract(target.x, source.x)
	const bends: Array<Bend> = []
	if (dx < 24) {
		const offset = 20
		const [path, middle, y] = getSmoothStepPath({
			offset,
			sourceX: source.x,
			sourceY: source.y,
			targetX: target.x,
			targetY: target.y,
			sourcePosition: Position.Right,
			targetPosition: Position.Left,
			borderRadius: 16,
		})
		// XYFlow turns back via a horizontal run between two offset vertical legs.
		// Store these segments left-to-right for the shared label collision checks.
		const left = { x: Num.subtract(target.x, offset), y }
		const right = { x: Num.sum(source.x, offset), y }
		bends.push(
			{ from: left, to: right, middle },
			{ from: left, to: target, middle: left.x },
			{ from: source, to: right, middle: right.x },
		)
		return { path, bends }
	}
	let path = `M${source.x},${source.y}`
	let from = source
	const routeTo = (to: XY) => {
		const middle = lane(from, to)
		const r = radius(from, to)
		if (r > 0) {
			const step = Num.multiply(sign(Num.subtract(to.y, from.y)), r)
			path += ` H${Num.subtract(middle, r)} Q${middle},${from.y} ${middle},${Num.sum(from.y, step)}`
			path += ` V${Num.subtract(to.y, step)} Q${middle},${to.y} ${Num.sum(middle, r)},${to.y}`
		}
		path += ` H${to.x}`
		bends.push({ from, to, middle })
	}
	for (const group of columns) {
		if (group.left >= target.x) break
		const column = betweenPorts(group, source.x, target.x)
		if (!column) continue
		// A dragged card can leave too little room for the usual clearance.
		// Keep a clear port-height run, or squeeze the turn into the gap.
		const before = Num.ReducerMax.combine(0, Num.subtract(column.left, source.x))
		const after = Num.ReducerMax.combine(0, Num.subtract(target.x, column.right))
		// If a single group spans both ports, keep the direct elbow. A horizontal
		// detour here would leave no room to reach a target at a different height.
		if (before === 0 && after === 0) continue
		const clear = (y: number) =>
			Arr.every(
				column.blocked,
				(card) =>
					y <= Num.subtract(Num.sum(card.top, clearance), 3) ||
					y >= Num.sum(Num.subtract(card.bottom, clearance), 3),
			)
		const t = Num.divideUnsafe(
			Num.subtract(Num.divideUnsafe(Num.sum(column.left, column.right), 2), source.x),
			dx,
		)
		const y =
			before === 0 || (before < 24 && after > 0 && clear(source.y))
				? source.y
				: after === 0 || (after < 24 && clear(target.y))
					? target.y
					: nearestGap(column, Num.sum(source.y, Num.multiply(Num.subtract(target.y, source.y), t)))
		const entry = {
			x: Num.ReducerMax.combine(
				source.x,
				Num.subtract(column.left, Num.ReducerMin.combine(10, Num.divideUnsafe(before, 2))),
			),
			y,
		}
		if (entry.x > from.x) routeTo(entry)
		from = {
			x: Num.ReducerMin.combine(
				target.x,
				Num.sum(column.right, Num.ReducerMin.combine(10, Num.divideUnsafe(after, 2))),
			),
			y,
		}
		bends.push({ from: entry, to: from, middle: Num.divideUnsafe(Num.sum(entry.x, from.x), 2) })
		path += ` H${from.x}`
	}
	if (from.x < target.x) routeTo(target)
	return { path, bends }
}
