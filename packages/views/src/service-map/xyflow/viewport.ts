import { floor as mathFloor } from "@maple/math"
import { getViewportForBounds } from "@xyflow/system"
import type { PlacedNode, Rect, Viewport } from "./geometry"
import { Number as Num, Array as Arr, Option } from "effect"

/** `getInternalNodesBounds` over measured nodes; unmeasured nodes are left out, as in React Flow. */
export const measuredBounds = (nodes: ReadonlyArray<PlacedNode>): Rect | undefined => {
	let minX = Number.POSITIVE_INFINITY
	let minY = Number.POSITIVE_INFINITY
	let maxX = Number.NEGATIVE_INFINITY
	let maxY = Number.NEGATIVE_INFINITY
	for (const node of nodes) {
		if (node.measured === undefined) continue
		minX = Num.ReducerMin.combine(minX, node.position.x)
		minY = Num.ReducerMin.combine(minY, node.position.y)
		maxX = Num.ReducerMax.combine(maxX, Num.sum(node.position.x, node.measured.width))
		maxY = Num.ReducerMax.combine(maxY, Num.sum(node.position.y, node.measured.height))
	}
	return Number.isFinite(minX)
		? { x: minX, y: minY, width: Num.subtract(maxX, minX), height: Num.subtract(maxY, minY) }
		: undefined
}

export interface FitOptions {
	readonly padding: number
	readonly minZoom: number
	readonly maxZoom: number
	/** The smallest zoom a fit may pick: below it labels stop being legible, so the fit pans instead. */
	readonly readableZoom?: number
	/** The node a panned fit centres on (a trace's root); absent, it centres on the bulk of the nodes. */
	readonly focusNodeId?: string
	/** Never fit below `readableZoom`: an editor's cards are read, so a tall graph pans instead. */
	readonly holdReadable?: boolean
}

/** Below this a whole-graph fit is too small to read; a larger graph opens at the readable zoom. */
const FIT_ALL_FLOOR = 0.5

type Point = { readonly x: number; readonly y: number }

/** The focus node's centre, else the mean of the measured node centres. */
const focusPoint = (nodes: ReadonlyArray<PlacedNode>, focusNodeId: string | undefined): Point | undefined => {
	const centre = (node: PlacedNode) =>
		node.measured === undefined
			? undefined
			: {
					x: Num.sum(node.position.x, Num.divideUnsafe(node.measured.width, 2)),
					y: Num.sum(node.position.y, Num.divideUnsafe(node.measured.height, 2)),
				}
	const point = Option.getOrUndefined(
		Option.flatMapNullishOr(
			Arr.findFirst(nodes, (node) => node.id === focusNodeId),
			centre,
		),
	)
	if (point !== undefined) return point
	const centres = Arr.flatMap(nodes, (node) => {
		const c = centre(node)
		return c === undefined ? [] : [c]
	})
	if (centres.length === 0) return undefined
	const sum = Arr.reduce(centres, { x: 0, y: 0 }, (acc, c) => ({
		x: Num.sum(acc.x, c.x),
		y: Num.sum(acc.y, c.y),
	}))
	return { x: Num.divideUnsafe(sum.x, centres.length), y: Num.divideUnsafe(sum.y, centres.length) }
}

/**
 * A fit held at `zoom`: an axis that fits is centred; one that overflows centres on `focus`, held
 * so neither padded edge of the graph pulls into the pane, and the rest is a pan away.
 */
const readableViewport = (
	bounds: Rect,
	pane: { readonly width: number; readonly height: number },
	zoom: number,
	padding: number,
	focus: Point,
): Viewport => {
	const place = (start: number, size: number, paneSize: number, at: number) => {
		const scaled = Num.multiply(size, zoom)
		if (scaled <= paneSize)
			return Num.subtract(
				Num.divideUnsafe(Num.subtract(paneSize, scaled), 2),
				Num.multiply(start, zoom),
			)
		const leading = Num.subtract(Num.multiply(paneSize, padding), Num.multiply(start, zoom))
		const trailing = Num.subtract(
			Num.multiply(paneSize, Num.subtract(1, padding)),
			Num.multiply(Num.sum(start, size), zoom),
		)
		return Num.ReducerMin.combine(
			leading,
			Num.ReducerMax.combine(
				trailing,
				Num.subtract(Num.divideUnsafe(paneSize, 2), Num.multiply(at, zoom)),
			),
		)
	}
	return {
		x: place(bounds.x, bounds.width, pane.width, focus.x),
		y: place(bounds.y, bounds.height, pane.height, focus.y),
		zoom,
	}
}

/** Whether a measured card straddles the pane's right or bottom edge (cut mid-card). */
const cropsCard = (
	nodes: ReadonlyArray<PlacedNode>,
	viewport: Viewport,
	pane: { readonly width: number; readonly height: number },
): boolean =>
	Arr.some(nodes, (node) => {
		if (node.measured === undefined) return false
		const left = Num.sum(Num.multiply(node.position.x, viewport.zoom), viewport.x)
		const top = Num.sum(Num.multiply(node.position.y, viewport.zoom), viewport.y)
		const right = Num.sum(left, Num.multiply(node.measured.width, viewport.zoom))
		const bottom = Num.sum(top, Num.multiply(node.measured.height, viewport.zoom))
		return (left < pane.width && right > pane.width) || (top < pane.height && bottom > pane.height)
	})

/** Zooms tried around the readable zoom, nearest first, so the far edges fall between cards. */
const nearbyZooms = (zoom: number): ReadonlyArray<number> =>
	Arr.filter(
		Array.from({ length: 30 }, (_, i) => {
			const step = Num.increment(mathFloor(Num.divideUnsafe(i, 2)))
			return Num.multiply(
				zoom,
				Num.sum(1, Num.multiply(Num.multiply(Num.remainder(i, 2) === 0 ? -1 : 1, step), 0.01)),
			)
		}),
		(candidate) => candidate >= FIT_ALL_FLOOR,
	)

/** `fitViewport`: the camera that frames every measured node in a `width` x `height` pane. */
export const fitViewport = (
	nodes: ReadonlyArray<PlacedNode>,
	pane: { readonly width: number; readonly height: number },
	options: FitOptions,
): Viewport | undefined => {
	const bounds = measuredBounds(nodes)
	if (bounds === undefined) return undefined
	const fit = getViewportForBounds(
		bounds,
		pane.width,
		pane.height,
		options.minZoom,
		options.maxZoom,
		options.padding,
	)
	const readable = options.readableZoom
	if (readable === undefined) return fit
	const floor = options.holdReadable === true ? readable : Num.ReducerMin.combine(readable, FIT_ALL_FLOOR)
	if (fit.zoom >= floor) return fit
	const padding = Num.divideUnsafe(options.padding, 2)
	const focus = focusPoint(nodes, options.focusNodeId) ?? { x: bounds.x, y: bounds.y }
	const first = readableViewport(bounds, pane, readable, padding, focus)
	if (!cropsCard(nodes, first, pane)) return first
	return Option.getOrElse(
		Arr.findFirst(
			Arr.map(nearbyZooms(readable), (zoom) => readableViewport(bounds, pane, zoom, padding, focus)),
			(viewport) => !cropsCard(nodes, viewport, pane),
		),
		() => first,
	)
}

/** d3-zoom `scaleBy` around the pane centre (React Flow's `zoomIn` / `zoomOut`, factor 1.2). */
export const scaleViewport = (
	viewport: Viewport,
	factor: number,
	pane: { readonly width: number; readonly height: number },
	limits: { readonly minZoom: number; readonly maxZoom: number },
): Viewport => {
	const zoom = Num.ReducerMax.combine(
		limits.minZoom,
		Num.ReducerMin.combine(limits.maxZoom, Num.multiply(viewport.zoom, factor)),
	)
	const cx = Num.divideUnsafe(pane.width, 2)
	const cy = Num.divideUnsafe(pane.height, 2)
	const flowX = Num.divideUnsafe(Num.subtract(cx, viewport.x), viewport.zoom)
	const flowY = Num.divideUnsafe(Num.subtract(cy, viewport.y), viewport.zoom)
	return {
		x: Num.subtract(cx, Num.multiply(flowX, zoom)),
		y: Num.subtract(cy, Num.multiply(flowY, zoom)),
		zoom,
	}
}

/** The viewport element's transform, exactly as React Flow writes it. */
export const viewportTransform = (viewport: Viewport): string =>
	`translate(${viewport.x}px,${viewport.y}px) scale(${viewport.zoom})`

/** Whether a flow-space rect intersects the visible pane (`onlyRenderVisibleElements`). */
export const isRectVisible = (
	rect: Rect,
	viewport: Viewport,
	pane: { readonly width: number; readonly height: number },
): boolean => {
	const left = Num.divideUnsafe(-viewport.x, viewport.zoom)
	const top = Num.divideUnsafe(-viewport.y, viewport.zoom)
	const right = Num.sum(left, Num.divideUnsafe(pane.width, viewport.zoom))
	const bottom = Num.sum(top, Num.divideUnsafe(pane.height, viewport.zoom))
	return (
		rect.x < right &&
		Num.sum(rect.x, rect.width) > left &&
		rect.y < bottom &&
		Num.sum(rect.y, rect.height) > top
	)
}
