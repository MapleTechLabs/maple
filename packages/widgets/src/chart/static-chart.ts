import { abs as mathAbs, ceil, floor as mathFloor, log10 } from "@maple/math"
import { Number as Num, DateTime, Array as Arr, Option, String as Str } from "effect"
/**
 * Chart rendering with no DOM, no React and no chart library — for images that
 * are rasterised server-side and pasted into Slack, Discord or an email.
 *
 * Two things make this different from the interactive charts in `@maple/views`:
 *
 *   - **It emits an SVG string, not elements.** The consumers are Workers, not
 *     browsers. `apps/web` rasterises the string with the takumi wasm it
 *     already ships for OG cards.
 *   - **It draws no text.** takumi decodes SVG through usvg, whose font
 *     database is separate from the one `Renderer.registerFont` populates, so
 *     every glyph inside an SVG image node renders as nothing — registering a
 *     font changes the output not at all (verified: byte-identical PNGs).
 *     Type has to be composed as takumi nodes *around* this SVG, so
 *     {@link renderChartSvg} returns the strings to draw and where, and draws
 *     none of them itself.
 *
 * Fixed to the Maple dark theme: a PNG has no theme, and the product default
 * is dark. Colors are the `.dark` values from `styles/tokens.css`, converted
 * oklch → hex because usvg has no oklch parser.
 *
 * It lives in `@maple/widgets` rather than `@maple/views` because both consumers
 * are Workers: `packages/backend` needs {@link sparkline} for message text and
 * `apps/web` needs {@link renderChartSvg} for the image. `@maple/views` is the
 * browser Foldkit kit.
 */

export type ChartKind = "line" | "area" | "bar"

export type ChartUnit = "number" | "percent" | "duration_ms" | "bytes" | "requests_per_sec"

/** `[epochMillis, value]`. Rendering sorts, so order is not a precondition. */
export type ChartPoint = readonly [number, number]

/** Which side of the threshold counts as breaching, for the shaded band. */
export type BreachSide = "above" | "below" | "none"

/**
 * A string the caller must draw as its own text node, and where to put it.
 *
 * `yFraction` is a fraction of the plot height from the top, so a caller that
 * scales the SVG to a different box still lands the label on the rule.
 */
export interface PlotLabel {
	readonly text: string
	readonly yFraction: number
}

/** The same, along the time axis: a fraction of the plot width from the left. */
export interface TimeLabel {
	readonly text: string
	readonly xFraction: number
}

/** One named line/area/bar. A chart carries one or several. */
export interface NamedSeries {
	readonly name: string
	readonly points: ReadonlyArray<ChartPoint>
}

/**
 * One chart, whatever produced it.
 *
 * An alert chart is this with a single series and a threshold; a chart out of
 * an agent's reply is this with several and none. They were two renderers
 * once, which bought nothing: the threshold is the only thing a second series
 * cannot have, and it is already optional.
 */
export interface ChartSpec {
	readonly kind: ChartKind
	readonly unit: ChartUnit
	readonly series: ReadonlyArray<NamedSeries>
	/** Drawn as a dashed rule, and kept inside the y domain so it cannot fall off. */
	readonly threshold?: number | null
	/**
	 * Shades the breaching side of the threshold. `"none"` for comparators
	 * where "beyond" is not a half-plane (`between`, `eq`, …) — the rule still
	 * draws, the band does not.
	 */
	readonly breachSide?: BreachSide
	/**
	 * One colour for the whole chart, instead of the per-series palette.
	 *
	 * What makes an alert chart look like an alert chart: it is about a single
	 * measured quantity, so it takes that unit's semantic colour rather than
	 * "the first one in the palette".
	 */
	readonly color?: string
}

/** A series as the caller has to label it — the colour is drawn, the words are not. */
export interface LegendEntry {
	readonly name: string
	readonly color: string
	/** Latest value, formatted — where the series ended, which the axis cannot say. */
	readonly latest: string
}

export interface ChartRender {
	/** Self-contained SVG, `PLOT_WIDTH`×`PLOT_HEIGHT` viewBox, no `<text>`. */
	readonly svg: string
	/** One entry per drawn series, biggest first. */
	readonly legend: ReadonlyArray<LegendEntry>
	/** Series left undrawn by {@link MAX_PLOT_SERIES}, for the caller to note. */
	readonly hidden: number
	/** Threshold rule label, `null` when the spec carries no threshold. */
	readonly threshold: PlotLabel | null
	/** Value labels on the grid lines the plot drew, largest first. */
	readonly yAxis: ReadonlyArray<PlotLabel>
	/** Time labels across the range, earliest first. The last one names the zone. */
	readonly xAxis: ReadonlyArray<TimeLabel>
}

// Maple dark-theme tokens, oklch → hex (usvg has no oklch parser). Sources are
// the `.dark` values in `packages/ui/src/styles/tokens.css`.
const COLORS = {
	/** --card oklch(0.224 0.009 75) — charts sit on cards in the product. */
	surface: "#1e1b17",
	/** --border oklch(0.268 0.012 67); the grid uses it at 50% like the web. */
	border: "#2a2520",
	/** --destructive, for the threshold rule and its breach band. */
	danger: "#ef2e43",
} as const

/**
 * Series color per unit, mirroring the web dashboards' semantic tokens:
 * latency → --chart-p95 amber, throughput → --chart-throughput purple,
 * error-rate percent → --chart-error red, bytes → --chart-4 teal,
 * plain counts → --chart-p50 blue.
 */
const SERIES_COLORS: Record<ChartUnit, string> = {
	duration_ms: "#e8872a",
	requests_per_sec: "#9281e1",
	percent: "#ef2e43",
	bytes: "#00aa9a",
	number: "#4a9eff",
} satisfies Record<ChartUnit, string>

/**
 * Colors for a chart of several series, where the unit says nothing about which
 * line is which. The `--chart-1..5` dark slots in order, which is the same
 * sequence the web plots hand out.
 */
const SERIES_PALETTE = ["#e8872a", "#4a9eff", "#49a866", "#00aa9a", "#b589d6"] as const

/**
 * Series a multi-series plot draws before it starts hiding them.
 *
 * The palette's length, and about what a 720px card can carry: six lines share
 * one 280px box and the reader is left matching colours rather than reading a
 * chart. The ones dropped are the smallest, and the caller says how many.
 */
export const MAX_PLOT_SERIES = SERIES_PALETTE.length

/**
 * The color a single-series chart draws in, for callers that lay out their own
 * marks — a ranking's bars are takumi nodes, because its labels are type this
 * module cannot draw.
 */
export const unitColor = (unit: ChartUnit): string => SERIES_COLORS[unit]

export const PLOT_WIDTH = 720
export const PLOT_HEIGHT = 280

// No PAD_LEFT for the axis: its labels are type, so they are the caller's
// nodes in the caller's gutter, and the marks keep the whole box. A small inset
// keeps them off the card's stroke.
export const PLOT_PAD = 12

/** Decimals a label may grow to before the number stops being the point of it. */
const MAX_DIGITS = 6

const round = (n: number, digits = 1): string => {
	const abs = mathAbs(n)
	// `toFixed` rounds anything at or under half a place away, which is how a
	// 0.031% rate became a header reading "0" and a 0.005% threshold a chip
	// reading "0.01%". Below that floor, decimals are added until the first
	// significant digit shows, capped so a denormal cannot mint a 300-character
	// label.
	if (abs !== 0 && abs <= Num.divideUnsafe(0.5, 10 ** digits)) {
		return String(Number(n.toFixed(Num.ReducerMin.combine(MAX_DIGITS, Num.increment(ceil(-log10(abs)))))))
	}
	const s = n.toFixed(digits)
	return Str.endsWith(".0")(s) ? Str.slice(0, -2)(s) : s
}

/**
 * Formats a value for labels, unit-aware.
 *
 * `digits` overrides the decimal count this would pick from the value's own
 * magnitude, for a caller formatting a set of values that have to read as one
 * scale — see {@link axisDigits}. It is the count *after* the unit switch, so
 * it means the same thing whether a duration comes out in ms or in minutes.
 */
export function formatValue(value: number, unit: ChartUnit, digits?: number): string {
	switch (unit) {
		case "percent":
			// Zero takes the coarse precision so a `0%` baseline reads beside `2%`
			// and `4%` rather than as `0.00%` under them.
			return `${round(value, digits ?? (value !== 0 && mathAbs(value) < 1 ? 2 : 1))}%`
		case "duration_ms":
			if (mathAbs(value) >= 60_000) return `${round(Num.divideUnsafe(value, 60_000), digits)} min`
			if (mathAbs(value) >= 1000) return `${round(Num.divideUnsafe(value, 1000), digits)} s`
			return `${round(value, digits)} ms`
		case "bytes": {
			const abs = mathAbs(value)
			if (abs >= 1024 ** 3) return `${round(Num.divideUnsafe(value, 1024 ** 3), digits)} GiB`
			if (abs >= 1024 ** 2) return `${round(Num.divideUnsafe(value, 1024 ** 2), digits)} MiB`
			if (abs >= 1024) return `${round(Num.divideUnsafe(value, 1024), digits)} KiB`
			return `${round(value, digits)} B`
		}
		case "requests_per_sec":
			return `${formatValue(value, "number", digits)}/s`
		case "number": {
			const abs = mathAbs(value)
			if (abs >= 1_000_000) return `${round(Num.divideUnsafe(value, 1_000_000), digits)}M`
			if (abs >= 1000) return `${round(Num.divideUnsafe(value, 1000), digits)}k`
			return round(value, digits ?? (abs < 10 && !Number.isInteger(value) ? 1 : 0))
		}
	}
}

const pad2 = (n: number): string => Str.padStart(2, "0")(String(n))

export function formatTimestamp(ms: number, rangeMs: number): string {
	const d = DateTime.toDateUtc(DateTime.makeUnsafe(ms))
	const hhmm = `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`
	if (rangeMs <= Num.multiply(36, 3_600_000)) return hhmm
	return `${Num.increment(d.getUTCMonth())}/${d.getUTCDate()} ${hhmm}`
}

/** "Nice" tick values covering [0|min, max] — the grid, and the y domain. */
export function niceTicks(min: number, max: number, count = 4): number[] {
	const lo = Num.ReducerMin.combine(0, min)
	const hi = max <= lo ? Num.increment(lo) : max
	const rawStep = Num.divideUnsafe(Num.subtract(hi, lo), count)
	const mag = 10 ** mathFloor(log10(rawStep))
	const step = Option.getOrElse(
		Arr.findFirst(
			Arr.map([1, 2, 2.5, 5, 10], (m) => Num.multiply(m, mag)),
			(s) => s >= rawStep,
		),
		() => Num.multiply(10, mag),
	)
	const ticks: number[] = []
	const start = Num.multiply(mathFloor(Num.divideUnsafe(lo, step)), step)
	const end = Num.multiply(ceil(Num.divideUnsafe(hi, step)), step)
	for (let t = start; t <= Num.sum(end, Num.multiply(step, 1e-9)); t = Num.sum(t, step)) {
		ticks.push(mathAbs(t) < Num.multiply(step, 1e-9) ? 0 : t)
	}
	return ticks
}

/**
 * Labels on an axis, at most this many.
 *
 * The plot is 696×256 and a chat client renders it at about half that, so
 * density is the whole question. Four labels of the widest thing the formatter
 * emits ("510.3 KiB", 9 characters of 7.3px Geist Mono ≈ 66px) occupy 264px of
 * 696px across the bottom, and four rows 15px tall sit 85px apart up the side.
 * Five would still fit and read as a texture; three or four read as a scale.
 */
const AXIS_LABELS = 4

/**
 * The decimal count every label on one axis shares: the fewest that keep its
 * ticks apart.
 *
 * Precision per value is the wrong rule here, because it is read off each
 * value's own magnitude and an axis can be finer than that. A domain topping
 * out at 0.012% has ticks 0.005 apart and printed `0% | 0.01% | 0.01% |
 * 0.01%` — three labels naming different lines with the same number, which is
 * worse than no axis. Counting digits off the step would be the direct rule
 * and does not survive the unit switch (2000 ms is "2 s"), so the labels
 * themselves are the test: widen until they differ.
 */
const axisDigits = (ticks: ReadonlyArray<number>, unit: ChartUnit): number => {
	for (let digits = 0; digits < MAX_DIGITS; digits = Num.increment(digits)) {
		const labels = Arr.map(ticks, (tick) => formatValue(tick, unit, digits))
		if (new Set(labels).size === labels.length) return digits
	}
	return MAX_DIGITS
}

/** The grid ticks that get a label: every one, thinned to {@link AXIS_LABELS}. */
const labelledTicks = (ticks: ReadonlyArray<number>): ReadonlyArray<number> => {
	const stride = Num.ReducerMax.combine(
		1,
		ceil(Num.divideUnsafe(Num.decrement(ticks.length), Num.decrement(AXIS_LABELS))),
	)
	const kept = Arr.filter(ticks, (_, index) => Num.remainder(index, stride) === 0)
	const top = ticks.at(-1)
	// The top of the domain is the one tick a reader needs most; the stride only
	// lands on it when it divides evenly.
	return top === undefined || kept.at(-1) === top ? kept : [...kept, top]
}

/**
 * Times across the range, evenly spaced.
 *
 * A short span formats several of them identically — four copies of `10:00`
 * say less than one does — so a repeat is dropped rather than drawn. The
 * surviving labels keep their true positions, so a gap in them is a gap.
 */
const timeAxis = (tMin: number, tMax: number, tRange: number): ReadonlyArray<TimeLabel> => {
	const count = tMax === tMin ? 1 : AXIS_LABELS
	const labels: Array<TimeLabel> = []
	for (let i = 0; i < count; i = Num.increment(i)) {
		const xFraction = count === 1 ? 0 : Num.divideUnsafe(i, Num.decrement(count))
		const text = formatTimestamp(Num.sum(tMin, Num.multiply(xFraction, Num.subtract(tMax, tMin))), tRange)
		if (labels.at(-1)?.text !== text) {
			labels.push({ text, xFraction })
			continue
		}
		// A repeat slides right rather than being dropped where it stands, so the
		// label that ends the axis is always the one at the end of the range.
		if (i === Num.decrement(count)) labels[Num.decrement(labels.length)] = { text, xFraction }
	}
	const last = labels.at(-1)
	if (last === undefined) return labels
	// The zone is named once, on the label that ends the range. A lone label
	// names no end — there is one time on the chart — so it sits at the left,
	// where the first label always does, whether it got there by collapse or by
	// the series holding a single instant.
	labels[Num.decrement(labels.length)] = {
		text: `${last.text} UTC`,
		xFraction: labels.length === 1 ? 0 : last.xFraction,
	}
	return labels
}

/**
 * At most `max` points, keeping the first and last and the most extreme value
 * in each stride.
 *
 * Averaging would be the obvious downsample and is the wrong one here: the
 * whole reason to look at an alert chart is to see the excursion, and a mean
 * is exactly the operation that hides it. Which extreme to keep follows the
 * breaching side, so a spike survives on a `gt` rule and a collapse survives
 * on a `lt` one.
 */
export function downsample(
	points: ReadonlyArray<ChartPoint>,
	max: number,
	breachSide: BreachSide = "above",
): ReadonlyArray<ChartPoint> {
	if (points.length <= max || max < 3) return points
	const sorted = [...points].sort((a, b) => Num.subtract(a[0], b[0]))
	const first = sorted[0]
	const last = sorted.at(-1)
	// `points.length <= max` returned above and `max >= 3`, so both ends exist.
	if (first === undefined || last === undefined) return points
	const inner = sorted.slice(1, -1)
	const buckets = Num.subtract(max, 2)
	const size = ceil(Num.divideUnsafe(inner.length, buckets))
	const kept: ChartPoint[] = [first]
	for (let i = 0; i < inner.length; i = Num.sum(i, size)) {
		const slice = inner.slice(i, Num.sum(i, size))
		if (!Arr.isReadonlyArrayNonEmpty(slice)) continue
		const pick = Arr.reduce(slice, Arr.headNonEmpty(slice), (best, p) =>
			breachSide === "below" ? (p[1] < best[1] ? p : best) : p[1] > best[1] ? p : best,
		)
		kept.push(pick)
	}
	kept.push(last)
	return kept
}

/** Where a value and a time land in the plot box, and the ticks the grid draws. */
interface PlotScales {
	readonly x: (t: number) => number
	readonly y: (v: number) => number
	readonly ticks: ReadonlyArray<number>
	readonly yMin: number
	readonly plotW: number
	readonly plotH: number
}

const plotScales = (domain: ReadonlyArray<number>, tMin: number, tRange: number): PlotScales => {
	const ticks = niceTicks(Num.ReducerMin.combineAll(domain), Num.ReducerMax.combineAll(domain))
	// `niceTicks` always returns at least a `[min, max]` pair.
	const yMin = ticks[0] ?? 0
	const yMax = ticks.at(-1) ?? yMin
	const plotW = Num.subtract(PLOT_WIDTH, Num.multiply(PLOT_PAD, 2))
	const plotH = Num.subtract(PLOT_HEIGHT, Num.multiply(PLOT_PAD, 2))
	return {
		x: (t) => Num.sum(PLOT_PAD, Num.multiply(Num.divideUnsafe(Num.subtract(t, tMin), tRange), plotW)),
		y: (v) =>
			Num.subtract(
				Num.sum(PLOT_PAD, plotH),
				Num.multiply(
					Num.divideUnsafe(
						Num.subtract(v, yMin),
						Num.ReducerMax.combine(1e-9, Num.subtract(yMax, yMin)),
					),
					plotH,
				),
			),
		ticks,
		yMin,
		plotW,
		plotH,
	}
}

const SVG_OPEN = [
	`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${PLOT_WIDTH} ${PLOT_HEIGHT}" width="${PLOT_WIDTH}" height="${PLOT_HEIGHT}">`,
	// Card canvas: --radius 8px + hairline --border, like a dashboard widget. A
	// chat client composes PNGs on light and dark backdrops alike; the border
	// keeps the card edge legible on both.
	`<rect x="0.5" y="0.5" width="${Num.decrement(PLOT_WIDTH)}" height="${Num.decrement(PLOT_HEIGHT)}" rx="8" fill="${COLORS.surface}" stroke="${COLORS.border}"/>`,
] as const

/**
 * Web charts fill areas with a vertical series gradient (`verticalGradient` in
 * packages/views/src/charts/definitions/fixed-metric-axes.ts), not a flat tint.
 */
const areaGradient = (id: string, color: string, top = 0.8, bottom = 0.1): string =>
	`<linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="5%" stop-color="${color}" stop-opacity="${top}"/><stop offset="95%" stop-color="${color}" stop-opacity="${bottom}"/></linearGradient>`

/**
 * Recessive gridlines (border at 50%, matching the web's stroke-border/50; the
 * baseline gets the full border). Their labels are the caller's nodes; this
 * draws the lines they sit on and reports them as `yAxis`.
 */
const gridLines = (scales: PlotScales): ReadonlyArray<string> =>
	Arr.map(scales.ticks, (tick) => {
		const ty = scales.y(tick)
		const isBaseline = tick === scales.yMin
		return `<line x1="${PLOT_PAD}" y1="${ty}" x2="${Num.subtract(PLOT_WIDTH, PLOT_PAD)}" y2="${ty}" stroke="${COLORS.border}"${isBaseline ? "" : ' stroke-opacity="0.5"'} stroke-width="1"/>`
	})

/**
 * Where one series' bars sit: `slots` buckets across the plot, each split into
 * `bands` so several series stand side by side rather than on top of each other.
 */
interface BarPlacement {
	readonly slots: number
	readonly bands: number
	readonly band: number
}

/** A ≥2px surface gap between bars, and no overflow past the plot. */
const barMarks = (
	bars: ReadonlyArray<{ readonly slot: number; readonly value: number }>,
	color: string,
	scales: PlotScales,
	placement: BarPlacement,
): ReadonlyArray<string> => {
	const slot = Num.divideUnsafe(scales.plotW, placement.slots)
	const band = Num.divideUnsafe(slot, placement.bands)
	const barW = Num.ReducerMax.combine(1, Num.ReducerMin.combine(Num.subtract(band, 2), 40))
	const baseline = scales.y(scales.yMin)
	return Arr.map(bars, ({ slot: index, value }) => {
		const bx = Num.subtract(
			Num.sum(
				Num.sum(PLOT_PAD, Num.multiply(slot, index)),
				Num.multiply(band, Num.sum(placement.band, 0.5)),
			),
			Num.divideUnsafe(barW, 2),
		)
		const by = scales.y(Num.ReducerMax.combine(value, scales.yMin))
		const bh = Num.ReducerMax.combine(1, Num.subtract(baseline, by))
		const r = Num.ReducerMin.combineAll([4, Num.divideUnsafe(barW, 2), bh])
		return `<path d="M ${bx.toFixed(1)} ${Num.sum(by, bh).toFixed(1)} V ${Num.sum(by, r).toFixed(1)} Q ${bx.toFixed(1)} ${by.toFixed(1)} ${Num.sum(bx, r).toFixed(1)} ${by.toFixed(1)} H ${Num.subtract(Num.sum(bx, barW), r).toFixed(1)} Q ${Num.sum(bx, barW).toFixed(1)} ${by.toFixed(1)} ${Num.sum(bx, barW).toFixed(1)} ${Num.sum(by, r).toFixed(1)} V ${Num.sum(by, bh).toFixed(1)} Z" fill="${color}"/>`
	})
}

/**
 * One line, optionally filled, ending in a dot.
 *
 * The area closes on the series' own ends rather than the plot's, so a series
 * that starts late in a multi-series chart does not drag a fill back to the
 * left edge.
 */
const lineMarks = (
	points: ReadonlyArray<ChartPoint>,
	options: {
		readonly filled: boolean
		readonly color: string
		readonly fillId: string
		readonly scales: PlotScales
	},
): ReadonlyArray<string> => {
	const { color, scales } = options
	const first = points[0]
	const last = points.at(-1)
	if (first === undefined || last === undefined) return []

	const linePath = Arr.join(
		Arr.map(
			points,
			([t, v], i) => `${i === 0 ? "M" : "L"} ${scales.x(t).toFixed(1)} ${scales.y(v).toFixed(1)}`,
		),
		" ",
	)
	const baseline = scales.y(scales.yMin).toFixed(1)
	return [
		...(options.filled
			? [
					`<path d="${linePath} L ${scales.x(last[0]).toFixed(1)} ${baseline} L ${scales.x(first[0]).toFixed(1)} ${baseline} Z" fill="url(#${options.fillId})"/>`,
				]
			: []),
		`<path d="${linePath}" fill="none" stroke="${color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`,
		// The latest value gets a dot with a 2px surface ring; its *number* is a
		// label the caller draws, because this SVG cannot.
		`<circle cx="${scales.x(last[0]).toFixed(1)}" cy="${scales.y(last[1]).toFixed(1)}" r="4" fill="${color}" stroke="${COLORS.surface}" stroke-width="2"/>`,
	]
}

const byTime = (a: ChartPoint, b: ChartPoint): number => Num.subtract(a[0], b[0])

/**
 * A chart as an SVG string, plus the type the caller has to draw.
 *
 * One function for both kinds of chart this repo draws. An alert's is a single
 * series with a threshold; an agent's is several with none — and the threshold
 * was already optional, so keeping them apart bought a second copy of the
 * scales, the grid and the marks in exchange for nothing.
 *
 * Series compete for the {@link MAX_PLOT_SERIES} slots on peak magnitude, so
 * what a reader loses on a crowded chart is the flattest lines on it. A chart
 * with one series loses nothing.
 *
 * Throws on a spec with nothing in it: a chart with no points is a bug at the
 * call site, and silently returning an empty card would ship it to a reader.
 */
export function renderChartSvg(spec: ChartSpec): ChartRender {
	const threshold = spec.threshold ?? null
	const breachSide = spec.breachSide ?? "none"

	const ranked = Arr.flatMap(spec.series, (series) => {
		const points = [...series.points].sort(byTime)
		const last = points.at(-1)
		if (last === undefined) return []
		return [
			{
				name: series.name,
				points,
				latest: last[1],
				peak: Arr.reduce(points, 0, (max, [, v]) => Num.ReducerMax.combine(max, mathAbs(v))),
			},
		]
	}).sort((a, b) => Num.subtract(b.peak, a.peak))

	const drawn = Arr.map(ranked.slice(0, MAX_PLOT_SERIES), (series, index) => ({
		...series,
		color: spec.color ?? SERIES_PALETTE[index] ?? SERIES_PALETTE[0],
	}))
	if (drawn.length === 0) throw new Error("renderChartSvg needs at least one data point.")

	const times = Arr.flatMap(drawn, (series) => Arr.map(series.points, (point) => point[0]))
	const tMin = Num.ReducerMin.combineAll(times)
	const tMax = Num.ReducerMax.combineAll(times)
	const tRange = Num.ReducerMax.combine(1, Num.subtract(tMax, tMin))
	// The threshold joins the domain so its rule is always on the canvas — a
	// chart whose breach line sits off the top edge is worse than no chart.
	const values = Arr.flatMap(drawn, (series) => Arr.map(series.points, (point) => point[1]))
	const scales = plotScales(threshold === null ? values : [...values, threshold], tMin, tRange)

	// Bars stand side by side inside one bucket, so every series has to agree on
	// what the buckets are — the union of the times drawn, left to right.
	const buckets = [...new Set(times)].sort((a, b) => Num.subtract(a, b))
	const slotOf = new Map(Arr.map(buckets, (time, index) => [time, index]))

	const parts: string[] = [...SVG_OPEN]
	if (spec.kind === "area") {
		// Faint where several areas overlap: one series at the 0.8 top stop paints
		// over every series drawn under it.
		const [top, bottom] = drawn.length === 1 ? [0.8, 0.1] : [0.3, 0.04]
		parts.push(
			`<defs>${Arr.join(
				Arr.map(drawn, (series, i) => areaGradient(`areaFill${i}`, series.color, top, bottom)),
				"",
			)}</defs>`,
		)
	}
	parts.push(...gridLines(scales))

	// Breach band under the threshold rule, so the eye finds the excursion
	// before it reads a single number.
	if (threshold !== null && breachSide !== "none") {
		const ty = scales.y(threshold)
		const bandTop = breachSide === "above" ? PLOT_PAD : ty
		const bandHeight =
			breachSide === "above"
				? Num.ReducerMax.combine(0, Num.subtract(ty, PLOT_PAD))
				: Num.ReducerMax.combine(0, Num.subtract(Num.sum(PLOT_PAD, scales.plotH), ty))
		if (bandHeight > 0) {
			parts.push(
				`<rect x="${PLOT_PAD}" y="${bandTop.toFixed(1)}" width="${scales.plotW}" height="${bandHeight.toFixed(1)}" fill="${COLORS.danger}" fill-opacity="0.06"/>`,
			)
		}
	}

	for (const [index, series] of drawn.entries()) {
		parts.push(
			...(spec.kind === "bar"
				? barMarks(
						Arr.map(series.points, ([time, value]) => ({ slot: slotOf.get(time) ?? 0, value })),
						series.color,
						scales,
						{ slots: buckets.length, bands: drawn.length, band: index },
					)
				: lineMarks(series.points, {
						filled: spec.kind === "area",
						color: series.color,
						fillId: `areaFill${index}`,
						scales,
					})),
		)
	}

	// Threshold rule last, so it reads above the marks.
	if (threshold !== null) {
		const ty = scales.y(threshold)
		parts.push(
			`<line x1="${PLOT_PAD}" y1="${ty.toFixed(1)}" x2="${Num.subtract(PLOT_WIDTH, PLOT_PAD)}" y2="${ty.toFixed(1)}" stroke="${COLORS.danger}" stroke-width="1.5" stroke-dasharray="6 4"/>`,
		)
	}

	parts.push("</svg>")

	// Read off the scales the marks were drawn with rather than recomputed, so a
	// label cannot land anywhere but on the line it names, and formatted at one
	// precision so no two of them can read alike.
	const ticks = labelledTicks(scales.ticks)
	const digits = axisDigits(ticks, spec.unit)
	const yAxis = Arr.map(ticks, (tick) => ({
		text: formatValue(tick, spec.unit, digits),
		yFraction: Num.divideUnsafe(Num.subtract(scales.y(tick), PLOT_PAD), scales.plotH),
	})).reverse()

	return {
		svg: Arr.join(parts, "\n"),
		legend: Arr.map(drawn, (series) => ({
			name: series.name,
			color: series.color,
			latest: formatValue(series.latest, spec.unit),
		})),
		hidden: Num.subtract(ranked.length, drawn.length),
		threshold:
			threshold === null
				? null
				: {
						text: formatValue(threshold, spec.unit),
						yFraction: Num.divideUnsafe(
							Num.subtract(scales.y(threshold), PLOT_PAD),
							scales.plotH,
						),
					},
		yAxis,
		xAxis: timeAxis(tMin, tMax, tRange),
	}
}

const SPARK_LEVELS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const

/**
 * Unicode sparkline, for the places an image cannot go: a phone's lock screen,
 * a push preview, and every degrade path where rendering or the series read
 * failed. Downsamples to at most `maxBuckets` by averaging — unlike
 * {@link downsample}, this one is smoothing 24 glyphs, not a plot.
 */
export function sparkline(values: readonly number[], maxBuckets = 24): string {
	if (values.length === 0) return ""
	const buckets: number[] = []
	const size = ceil(Num.divideUnsafe(values.length, maxBuckets))
	for (let i = 0; i < values.length; i = Num.sum(i, size)) {
		const slice = values.slice(i, Num.sum(i, size))
		buckets.push(
			Num.divideUnsafe(
				Arr.reduce(slice, 0, (a, b) => Num.sum(a, b)),
				slice.length,
			),
		)
	}
	const min = Num.ReducerMin.combineAll(buckets)
	const max = Num.ReducerMax.combineAll(buckets)
	const range = Num.subtract(max, min)
	return Arr.join(
		Arr.map(buckets, (v) => {
			const idx =
				range === 0
					? 3
					: Num.ReducerMin.combine(
							Num.decrement(SPARK_LEVELS.length),
							mathFloor(
								Num.multiply(
									Num.divideUnsafe(Num.subtract(v, min), range),
									SPARK_LEVELS.length,
								),
							),
						)
			return SPARK_LEVELS[idx] ?? ""
		}),
		"",
	)
}
