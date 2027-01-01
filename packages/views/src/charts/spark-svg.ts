import { area, curveLinear, curveMonotoneX, line } from "d3-shape"
import { Number as Num, Array as Arr, Record } from "effect"

// The sparkline as one small SVG that draws its own hover: the crosshair and dot sit on the hovered
// point, and the series dims around a clipped band that stays bright. Everything lands in the frame
// it changes. Imported lazily by `MountSparkline`.

export interface SparkData {
	/** `null` breaks the line. */
	readonly values: ReadonlyArray<number | null>
	readonly color: string
	readonly curve: "linear" | "monotone"
	readonly fillStart: number
	readonly fillEnd: number
}

interface SparkPoint {
	readonly x: number
	readonly y: number
}

interface SparkLayout {
	readonly points: ReadonlyArray<SparkPoint>
	readonly baselineY: number
}

const SVG_NS = "http://www.w3.org/2000/svg"
const PADDING = { top: 4, right: 3, bottom: 2, left: 3 }
const STROKE_WIDTH = 1.5
const INACTIVE_OPACITY = 0.5
/** The bright band never narrows below this, so a dense series in a small cell still shows it. */
const MIN_BAND_WIDTH = 12

const isFiniteValue = (value: number | null): value is number => Number.isFinite(value)

/**
 * From zero (or the lowest negative value) to the highest, so the area reads as an amount and a
 * series that stays at zero lies on the baseline rather than across the cell.
 */
const domainOf = (values: SparkData["values"]): readonly [number, number] => {
	const finite = Arr.filter(values, isFiniteValue)
	const min = Num.ReducerMin.combineAll([0, ...finite])
	const max = Num.ReducerMax.combineAll([0, ...finite])
	return min === max ? [min, Num.increment(min)] : [min, max]
}

const layoutOf = (values: SparkData["values"], width: number, height: number): SparkLayout => {
	const [d0, d1] = domainOf(values)
	const innerWidth = Num.ReducerMax.combine(
		0,
		Num.subtract(Num.subtract(width, PADDING.left), PADDING.right),
	)
	const innerHeight = Num.ReducerMax.combine(
		0,
		Num.subtract(Num.subtract(height, PADDING.top), PADDING.bottom),
	)
	const yOf = (value: number) =>
		Num.subtract(
			Num.sum(PADDING.top, innerHeight),
			Num.multiply(Num.divideUnsafe(Num.subtract(value, d0), Num.subtract(d1, d0)), innerHeight),
		)
	const step = values.length > 1 ? Num.divideUnsafe(innerWidth, Num.decrement(values.length)) : 0
	return {
		points: Arr.map(values, (value, index) => ({
			x: Num.sum(
				PADDING.left,
				values.length > 1 ? Num.multiply(step, index) : Num.divideUnsafe(innerWidth, 2),
			),
			y: isFiniteValue(value) ? yOf(value) : Number.NaN,
		})),
		baselineY: yOf(Num.ReducerMin.combine(Num.ReducerMax.combine(0, d0), d1)),
	}
}

const svgElement = <K extends keyof SVGElementTagNameMap>(
	tag: K,
	attributes: Record<string, string | number>,
): SVGElementTagNameMap[K] => {
	const element = document.createElementNS(SVG_NS, tag)
	Arr.forEach(Record.toEntries(attributes), ([name, value]) => element.setAttribute(name, String(value)))
	return element
}

let nextId = 0

interface SparkState {
	data: SparkData
	width: number
	height: number
	layout: SparkLayout | null
	hoverIndex: number | null
	/** Where the pointer last was, so a redraw under a still pointer re-picks its point. */
	pointerX: number | null
}

export interface SparkSvg {
	readonly update: (data: SparkData) => void
	readonly destroy: () => void
}

/** `onHover` hears the hovered point's index, and `null` when the pointer leaves. */
export const createSparkSvg = (
	root: HTMLElement,
	initial: SparkData,
	onHover: (index: number | null) => void,
): SparkSvg => {
	nextId = Num.increment(nextId)
	const id = `spark-svg-${nextId}`
	const svg = svgElement("svg", { width: "100%", height: "100%", "aria-hidden": "true" })
	svg.style.display = "block"
	svg.style.overflow = "visible"
	svg.style.touchAction = "pan-y"

	const gradient = svgElement("linearGradient", { id: `${id}-fill`, x1: 0, y1: 0, x2: 0, y2: 1 })
	const stopTop = svgElement("stop", { offset: 0 })
	const stopBottom = svgElement("stop", { offset: 1 })
	gradient.append(stopTop, stopBottom)
	const clip = svgElement("clipPath", { id: `${id}-band` })
	const band = svgElement("rect", { y: -STROKE_WIDTH, height: 0, width: 0 })
	clip.append(band)
	const defs = svgElement("defs", {})
	defs.append(gradient, clip)

	const series = svgElement("g", {})
	const areaPath = svgElement("path", { fill: `url(#${id}-fill)` })
	const linePath = svgElement("path", {
		fill: "none",
		"stroke-width": STROKE_WIDTH,
		"stroke-linecap": "round",
		"stroke-linejoin": "round",
	})
	series.append(areaPath, linePath)

	const highlight = svgElement("path", {
		fill: "none",
		"stroke-width": STROKE_WIDTH,
		"stroke-linecap": "round",
		"stroke-linejoin": "round",
		"clip-path": `url(#${id}-band)`,
		"pointer-events": "none",
	})
	highlight.style.opacity = "0"

	const crosshair = svgElement("line", {
		x1: 0,
		x2: 0,
		stroke: "var(--muted-foreground)",
		"stroke-opacity": 0.55,
		"stroke-width": 1,
		"stroke-dasharray": "2 2",
		"pointer-events": "none",
	})
	const dot = svgElement("circle", {
		r: 3,
		stroke: "var(--background)",
		"stroke-width": 1.5,
		"pointer-events": "none",
	})
	const hoverMarks = svgElement("g", {})
	hoverMarks.style.display = "none"
	hoverMarks.append(crosshair, dot)

	svg.append(defs, series, highlight, hoverMarks)
	root.append(svg)

	const state: SparkState = {
		data: initial,
		width: 0,
		height: 0,
		layout: null,
		hoverIndex: null,
		pointerX: null,
	}

	const pathsOf = (layout: SparkLayout) => {
		const curve = state.data.curve === "monotone" ? curveMonotoneX : curveLinear
		const defined = (point: SparkPoint) => Number.isFinite(point.y)
		const linePathOf = line<SparkPoint>()
			.x((point) => point.x)
			.y((point) => point.y)
			.defined(defined)
			.curve(curve)
		const areaPathOf = area<SparkPoint>()
			.x((point) => point.x)
			.y0(layout.baselineY)
			.y1((point) => point.y)
			.defined(defined)
			.curve(curve)
		return { line: linePathOf([...layout.points]) ?? "", area: areaPathOf([...layout.points]) ?? "" }
	}

	const paint = (layout: SparkLayout) => {
		state.layout = layout
		const paths = pathsOf(layout)
		linePath.setAttribute("d", paths.line)
		highlight.setAttribute("d", paths.line)
		areaPath.setAttribute("d", paths.area)
	}

	const paintColors = () => {
		const { color, fillStart, fillEnd } = state.data
		stopTop.setAttribute("stop-color", color)
		stopTop.setAttribute("stop-opacity", String(fillStart))
		stopBottom.setAttribute("stop-color", color)
		stopBottom.setAttribute("stop-opacity", String(fillEnd))
		linePath.setAttribute("stroke", color)
		highlight.setAttribute("stroke", color)
		dot.setAttribute("fill", color)
	}

	const showHover = (index: number | null) => {
		const layout = state.layout
		const point = index === null || layout === null ? undefined : layout.points[index]
		if (point === undefined || layout === null || index === null) {
			if (state.hoverIndex !== null) onHover(null)
			state.hoverIndex = null
			series.style.opacity = "1"
			highlight.style.opacity = "0"
			hoverMarks.style.display = "none"
			return
		}
		if (state.hoverIndex !== index) onHover(index)
		state.hoverIndex = index
		const neighbourStart = layout.points[Num.ReducerMax.combine(0, Num.decrement(index))]?.x ?? point.x
		const neighbourEnd =
			layout.points[Num.ReducerMin.combine(Num.decrement(layout.points.length), Num.increment(index))]
				?.x ?? point.x
		const bandStart = Num.ReducerMin.combine(
			neighbourStart,
			Num.subtract(point.x, Num.divideUnsafe(MIN_BAND_WIDTH, 2)),
		)
		const bandEnd = Num.ReducerMax.combine(
			neighbourEnd,
			Num.sum(point.x, Num.divideUnsafe(MIN_BAND_WIDTH, 2)),
		)
		const y = Number.isFinite(point.y) ? point.y : layout.baselineY
		dot.style.display = Number.isFinite(point.y) ? "" : "none"
		series.style.opacity = String(INACTIVE_OPACITY)
		highlight.style.opacity = "1"
		hoverMarks.style.display = ""
		// Bleeds by the stroke width so strokes at the min and max keep their full width.
		band.setAttribute("height", String(Num.sum(state.height, Num.multiply(STROKE_WIDTH, 2))))
		crosshair.setAttribute("y1", String(Num.divideUnsafe(PADDING.top, 2)))
		crosshair.setAttribute("y2", String(Num.subtract(state.height, Num.divideUnsafe(PADDING.bottom, 2))))
		hoverMarks.setAttribute("transform", `translate(${point.x} 0)`)
		dot.setAttribute("cy", String(y))
		band.setAttribute("x", String(bandStart))
		band.setAttribute("width", String(Num.subtract(bandEnd, bandStart)))
	}

	const indexAt = (clientX: number) => {
		const count = state.data.values.length
		const innerWidth = Num.subtract(Num.subtract(state.width, PADDING.left), PADDING.right)
		if (count === 0 || innerWidth <= 0) return null
		const x = Num.subtract(clientX, svg.getBoundingClientRect().left)
		const t = Num.divideUnsafe(Num.subtract(x, PADDING.left), innerWidth)
		return Num.ReducerMin.combine(
			Num.decrement(count),
			Num.ReducerMax.combine(0, Num.round(Num.multiply(t, Num.decrement(count)), 0)),
		)
	}

	const onPointerMove = (event: PointerEvent) => {
		state.pointerX = event.clientX
		const index = indexAt(event.clientX)
		if (index !== state.hoverIndex) showHover(index)
	}
	const onPointerLeave = () => {
		state.pointerX = null
		showHover(null)
	}
	svg.addEventListener("pointermove", onPointerMove)
	svg.addEventListener("pointerleave", onPointerLeave)

	const render = () => {
		if (state.width <= 0 || state.height <= 0) return
		paint(layoutOf(state.data.values, state.width, state.height))
		// New data or a new size moves the points: re-pick the one under a pointer still over the
		// sparkline, including when data returns after an empty series cleared the hover.
		if (state.pointerX !== null) showHover(indexAt(state.pointerX))
	}

	const resizeObserver = new ResizeObserver((entries) => {
		const box = entries[0]?.contentRect
		const width = Num.round(box?.width ?? 0, 0)
		const height = Num.round(box?.height ?? 0, 0)
		if (width === state.width && height === state.height) return
		state.width = width
		state.height = height
		render()
	})
	resizeObserver.observe(root)
	paintColors()

	return {
		update: (data) => {
			state.data = data
			paintColors()
			render()
		},
		destroy: () => {
			// A sparkline torn down under the pointer still reports the leave, so no page keeps its point.
			if (state.hoverIndex !== null) onHover(null)
			resizeObserver.disconnect()
			svg.removeEventListener("pointermove", onPointerMove)
			svg.removeEventListener("pointerleave", onPointerLeave)
			svg.remove()
		},
	}
}
