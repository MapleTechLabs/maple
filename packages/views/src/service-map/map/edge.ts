import { getSmoothStepPath, Position } from "@xyflow/system"
import { Array as Arr } from "effect"
import type { Rect, XY } from "../xyflow/geometry"

export const arrowColor = "color-mix(in oklab, var(--foreground) 88%, var(--muted-foreground))"

/** Keep the source hue while adjusting contrast against light and dark canvases. */
export const trafficAccent = (color: string, foreground = "var(--foreground)") =>
	`color-mix(in oklab, ${color} 72%, ${foreground})`

/** The shaft stops at the back of the arrow. Leave a small gap before the card. */
export const arrowBase = (target: XY): XY => ({ x: target.x - 10, y: target.y })
// Tuck the shaft into the notch, keeping the tip and swept wings clear of the card.
export const arrowPath = (base: XY) =>
	`M${base.x},${base.y} l-1.6,-3.6 q-.3,-.8 .5,-.5 L${base.x + 7},${base.y} l-8.1,4.1 q-.8,.3 -.5,-.5 Z`

interface Column {
	left: number
	right: number
	blocked: Array<{ top: number; bottom: number }>
}

/** Group aligned cards once per layout. A long link can travel horizontally through
 * the gaps in each intervening column and change height in the open space between. */
export const routingColumns = (cards: ReadonlyArray<Rect>) => {
	const columns: Array<Column> = []
	for (const card of [...cards].sort((a, b) => a.x - b.x)) {
		let column = columns[columns.length - 1]
		if (!column || card.x > column.right + 32) {
			column = { left: card.x, right: card.x + card.width, blocked: [] }
			columns.push(column)
		}
		column.right = Math.max(column.right, card.x + card.width)
		column.blocked.push({ top: card.y - 14, bottom: card.y + card.height + 14 })
	}
	for (const column of columns) column.blocked.sort((a, b) => a.top - b.top)
	return columns
}

const nearestGap = (column: Column, desired: number) => {
	let above = desired
	let below = desired
	for (const interval of column.blocked) {
		if (interval.top >= below) break
		below = Math.max(below, interval.bottom)
	}
	for (let i = column.blocked.length - 1; i >= 0; i--) {
		const interval = column.blocked[i]
		if (interval && interval.bottom > above) above = Math.min(above, interval.top)
	}
	return desired - above < below - desired ? above : below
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
		const center = (from.x + to.x) / 2
		if (from.y === to.y) return center
		const top = Math.min(from.y, to.y)
		const bottom = Math.max(from.y, to.y)
		const room = Math.max(0, (to.x - from.x) / 2 - 28)
		const slots = Math.floor(room / step)
		for (let i = 0; i <= 2 * slots; i++) {
			const x = center + Math.ceil(i / 2) * (i % 2 === 1 ? -step : step)
			const bucket = Math.floor(x / step)
			const runs = lanes.get(bucket) ?? []
			if (Arr.some(runs, (run) => run.bottom + 5 > top && run.top - 5 < bottom)) continue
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
	const gap = height / 2 + 7
	return {
		x: (from.x + to.x) / 2 - (from.y === to.y ? 0 : 9),
		y: below ? Math.max(from.y, to.y) + gap : Math.min(from.y, to.y) - gap,
	}
}

const radius = (from: XY, to: XY) => Math.min(16, (to.x - from.x) / 2, Math.abs(to.y - from.y) / 2)

/** Reserve the two runs and the upright, including the corner arcs. */
export const markBend = ({ from, to, middle: mid }: Bend, mark: (rect: Rect) => void) => {
	const r = radius(from, to)
	mark({ x: from.x - 3, y: from.y - 3, width: mid - from.x + 6, height: 6 })
	mark({ x: mid - 3, y: to.y - 3, width: to.x - mid + 6, height: 6 })
	if (r > 0)
		mark({
			x: mid - r - 3,
			y: Math.min(from.y, to.y) - 3,
			width: 2 * r + 6,
			height: Math.abs(to.y - from.y) + 6,
		})
}

export const edgeGeometry = (
	source: XY,
	target: XY,
	columns: ReadonlyArray<Column>,
	lane = verticalLanes(),
) => {
	const dx = target.x - source.x
	const bends: Array<Bend> = []
	if (dx < 24) {
		const [path] = getSmoothStepPath({
			sourceX: source.x,
			sourceY: source.y,
			targetX: target.x,
			targetY: target.y,
			sourcePosition: Position.Right,
			targetPosition: Position.Left,
			borderRadius: 16,
		})
		return { path, bends }
	}
	let path = `M${source.x},${source.y}`
	let from = source
	const routeTo = (to: XY) => {
		const middle = lane(from, to)
		const r = radius(from, to)
		if (r > 0) {
			const step = Math.sign(to.y - from.y) * r
			path += ` H${middle - r} Q${middle},${from.y} ${middle},${from.y + step}`
			path += ` V${to.y - step} Q${middle},${to.y} ${middle + r},${to.y}`
		}
		path += ` H${to.x}`
		bends.push({ from, to, middle })
	}
	for (const column of columns) {
		if (column.left >= target.x - 24) break
		if (column.left <= source.x + 24 || column.right >= target.x - 24) continue
		const t = ((column.left + column.right) / 2 - source.x) / dx
		const y = nearestGap(column, source.y + (target.y - source.y) * t)
		const entry = { x: column.left - 10, y }
		routeTo(entry)
		from = { x: column.right + 10, y }
		bends.push({ from: entry, to: from, middle: (entry.x + from.x) / 2 })
		path += ` H${from.x}`
	}
	routeTo(target)
	return { path, bends }
}
