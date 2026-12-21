import type {
	AlertCheckDocument,
	AlertEvaluationStatus,
	AlertRulePreviewResponse,
	AlertRulePreviewPoint,
} from "@maple/domain/http"
import { Number as Num, DateTime, Array as Arr, Option } from "effect"
import { normalizeTimestampInput } from "@maple/ui/lib/timezone-format"
import { parseEpochMs } from "../lib/parse-epoch-ms"

/**
 * Everything the alert rule chart *decides* before it draws anything: which
 * time domain to frame, which of the two signal sources wins, how the wire
 * response becomes plottable rows, and where the shaded bands fall.
 *
 * It lives outside the component because all of it is pure and none of it is
 * about rendering. Inside, each rule was a `useMemo` in a thousand-line file,
 * reachable from a test only by mounting a chart in jsdom and reading captions
 * — so the interesting cases (a truncated preview, an empty-but-successful
 * query, two sources disagreeing) were effectively untested and every new rule
 * had to be wedged in as one more memo.
 */

/** The plot's x window in epoch ms. */
export interface ChartDomain {
	readonly min: number
	readonly max: number
}

/** One plotted bucket: its instant plus a value per series key. */
export type ChartPoint = { t: number } & Record<string, number | null>

/** The single-series key, used whenever the chart draws one line. */
export const SINGLE_KEY = "value"
/** The unselected source, drawn dashed behind the selected one for comparison. */
export const GHOST_KEY = "__ghost"

export type SignalSource = "preview" | "checks"
export type ResolvedSource = SignalSource | "none"

export const SIGNAL_SOURCE_LABEL: Record<SignalSource, string> = {
	preview: "Query",
	checks: "Evaluated",
} satisfies Record<SignalSource, string>

/** A shaded horizontal region — no-data, incident, or would-fire. */
export interface Band {
	readonly x1: number
	readonly x2: number
}

/**
 * Per-bucket facts the tooltip shows but the line does not carry. One record
 * per instant rather than the three parallel maps this used to be — they were
 * always written together and always read together.
 */
export interface BucketMeta {
	readonly sampleCount: number
	readonly status: AlertEvaluationStatus
	readonly provisional: boolean
}

// Reconciliation cost is linear in plotted points, and beyond ~1 point per 2
// horizontal pixels extra points are invisible at our widths. Tooltip, rail and
// band data stay computed from the full series.
const MAX_PLOTTED_POINTS = 720

/**
 * Min/max bucket downsampling: the series is cut into equal buckets and each
 * keeps the rows holding its lowest and highest value across every series key,
 * in time order, plus the first and last row. A plain stride kept arbitrary
 * aligned samples, so a one-window spike or breach — the exact point an alert
 * chart exists to show — could vanish once the series exceeded the budget.
 */
export function downsample(rows: ReadonlyArray<ChartPoint>): ChartPoint[] {
	// The guard proves non-emptiness once, so head/last below are total.
	if (!Arr.isReadonlyArrayNonEmpty(rows) || rows.length <= MAX_PLOTTED_POINTS) return [...rows]
	// Two survivors per bucket keeps the output within the point budget.
	const bucketCount = Math.floor(Num.divideUnsafe(MAX_PLOTTED_POINTS, 2))
	const out: ChartPoint[] = []
	const push = (row: ChartPoint) => {
		if (out[Num.decrement(out.length)] !== row) out.push(row)
	}
	push(Arr.headNonEmpty(rows))
	for (let bucket = 0; bucket < bucketCount; bucket = Num.increment(bucket)) {
		const start = Math.floor(Num.divideUnsafe(Num.multiply(bucket, rows.length), bucketCount))
		const end = Math.floor(
			Num.divideUnsafe(Num.multiply(Num.increment(bucket), rows.length), bucketCount),
		)
		let minRow: Option.Option<ChartPoint> = Option.none()
		let maxRow: Option.Option<ChartPoint> = Option.none()
		let min = Number.POSITIVE_INFINITY
		let max = Number.NEGATIVE_INFINITY
		for (let i = start; i < end; i = Num.increment(i)) {
			const row = rows[i]
			for (const key in row) {
				if (key === "t") continue
				const value = row[key]
				if (typeof value !== "number") continue
				if (value < min) {
					min = value
					minRow = Option.some(row)
				}
				if (value > max) {
					max = value
					maxRow = Option.some(row)
				}
			}
		}
		if (Option.isNone(minRow) || Option.isNone(maxRow)) {
			// Entirely valueless bucket — keep one row so the gap still renders.
			if (end > start) Option.match(Arr.get(rows, start), { onNone: () => undefined, onSome: push })
			continue
		}
		if (minRow.value === maxRow.value) push(minRow.value)
		else if (minRow.value.t <= maxRow.value.t) {
			push(minRow.value)
			push(maxRow.value)
		} else {
			push(maxRow.value)
			push(minRow.value)
		}
	}
	push(Arr.lastNonEmpty(rows))
	return out
}

/** Clip bands to the visible domain and drop the ones entirely outside it. */
export const clipToDomain = <T extends Band>(bands: ReadonlyArray<T>, domain: ChartDomain): Array<T & Band> =>
	Arr.map(
		Arr.filter(
			bands,
			(band) =>
				Number.isFinite(band.x1) &&
				Number.isFinite(band.x2) &&
				band.x2 >= domain.min &&
				band.x1 <= domain.max,
		),
		(band) => ({
			...band,
			x1: Num.ReducerMax.combine(band.x1, domain.min),
			x2: Num.ReducerMin.combine(band.x2, domain.max),
		}),
	)

/**
 * The domain to actually frame the plot on.
 *
 * A preview that hit the server's evaluation-window cap covers only the tail of
 * the requested range. Framing on the range the user picked then squeezes the
 * whole series against the right edge of an empty grid, which reads as missing
 * data rather than as a clamp — so frame on what was evaluated instead.
 *
 * Only when the preview is the *sole* thing on the axis. The checks rail and
 * the incident lane are capped by nothing and share this domain, so re-framing
 * for the preview's sake would hide evaluations the rail's own coverage line
 * claims to cover.
 */
export const resolveChartDomain = (
	requested: ChartDomain,
	truncatedToStart: string | null | undefined,
	options: { readonly hasOverlays: boolean },
): { readonly domain: ChartDomain; readonly clampedToPreview: boolean } => {
	if (truncatedToStart == null || options.hasOverlays) {
		return { domain: requested, clampedToPreview: false }
	}
	const truncatedStart = parseEpochMs(truncatedToStart)
	if (!Number.isFinite(truncatedStart)) return { domain: requested, clampedToPreview: false }
	const min = Num.ReducerMax.combine(requested.min, truncatedStart)
	return min < requested.max
		? { domain: { min, max: requested.max }, clampedToPreview: true }
		: { domain: requested, clampedToPreview: false }
}

export interface PreviewProjection {
	readonly rows: ChartPoint[]
	readonly seriesKeys: string[]
	readonly isMultiSeries: boolean
	readonly hasPoints: boolean
	readonly meta: Map<number, BucketMeta>
	/** Merged spans where NO group observed data — hatched on the chart. */
	readonly noDataBands: Band[]
}

const EMPTY_PREVIEW: PreviewProjection = {
	rows: [],
	seriesKeys: [SINGLE_KEY],
	isMultiSeries: false,
	hasPoints: false,
	meta: new Map(),
	noDataBands: [],
}

/** Worst-first, so a bucket where any group breached reads as breached. */
const STATUS_RANK = { healthy: 0, skipped: 1, breached: 2 } satisfies Record<AlertEvaluationStatus, number>

/**
 * Project the preview wire response onto the plot's row shape.
 *
 * Points plot at the window CLOSE — the moment the evaluator observes the
 * window — which is what makes them line up with check timestamps and reach the
 * axis edge. The trailing in-progress window is shorter than a full step, so it
 * closes at the domain edge instead of overshooting it.
 */
export const projectPreview = (
	preview: AlertRulePreviewResponse | null,
	domainMax: number,
): PreviewProjection => {
	const previewSeries = preview?.series ?? []
	// An entirely valueless preview (every window no-data) charts nothing useful
	// — the caller falls through to checks or to the placeholder instead of
	// drawing an empty grid.
	if (!Arr.some(previewSeries, (s) => Arr.some(s.points, (p) => p.value != null))) return EMPTY_PREVIEW

	const keys = Arr.map(previewSeries, (s) => s.groupKey)
	const single = keys.length === 1
	const stepMs = Num.multiply(preview?.bucketSeconds ?? 60, 1000)
	const byT = new Map<number, ChartPoint>()
	const meta = new Map<number, BucketMeta>()
	/** t → how many of the bucket's points across groups carried data. */
	const coverage = new Map<number, { x1: number; x2: number; points: number; withData: number }>()

	const closeOf = (point: AlertRulePreviewPoint, open: number) =>
		point.provisional ? Num.ReducerMin.combine(Num.sum(open, stepMs), domainMax) : Num.sum(open, stepMs)

	for (const series of previewSeries) {
		const key = single ? SINGLE_KEY : series.groupKey
		for (const point of series.points) {
			const open = parseEpochMs(point.bucket)
			if (!Number.isFinite(open)) continue
			const t = closeOf(point, open)

			let row = byT.get(t)
			if (!row) {
				row = { t }
				byT.set(t, row)
			}
			row[key] = point.value

			const previous = meta.get(t)
			meta.set(t, {
				sampleCount: Num.sum(previous?.sampleCount ?? 0, point.sampleCount),
				status:
					previous != null && STATUS_RANK[previous.status] >= STATUS_RANK[point.status]
						? previous.status
						: point.status,
				provisional: (previous?.provisional ?? false) || point.provisional === true,
			})

			let bucket = coverage.get(t)
			if (!bucket) {
				bucket = { x1: open, x2: t, points: 0, withData: 0 }
				coverage.set(t, bucket)
			}
			bucket.points = Num.increment(bucket.points)
			if (point.value != null) bucket.withData = Num.increment(bucket.withData)
		}
	}

	// Runs of windows where every group came back empty → merged hatched bands.
	const noDataBands: Band[] = []
	const empty = Arr.filter(Array.from(coverage.values()), (b) => b.points > 0 && b.withData === 0).sort(
		(a, b) => Num.subtract(a.x1, b.x1),
	)
	for (const bucket of empty) {
		const last = noDataBands[Num.decrement(noDataBands.length)]
		if (last != null && bucket.x1 <= Num.increment(last.x2))
			noDataBands[Num.decrement(noDataBands.length)] = { ...last, x2: bucket.x2 }
		else noDataBands.push({ x1: bucket.x1, x2: bucket.x2 })
	}

	return {
		rows: downsample(Array.from(byT.values()).sort((a, b) => Num.subtract(a.t, b.t))),
		seriesKeys: single ? [SINGLE_KEY] : keys,
		isMultiSeries: !single,
		hasPoints: true,
		meta,
		noDataBands,
	}
}

/** The values the evaluator actually recorded, one point per check. */
export const projectChecks = (
	checks: ReadonlyArray<AlertCheckDocument>,
): { readonly rows: ChartPoint[]; readonly hasPoints: boolean } => {
	const rows: ChartPoint[] = Arr.filter(
		Arr.map(checks, (check) => ({
			t:
				Option.getOrUndefined(DateTime.make(normalizeTimestampInput(check.timestamp)))
					?.epochMilliseconds ?? Number.NaN,
			[SINGLE_KEY]: check.observedValue,
		})),
		(row) => Number.isFinite(row.t),
	).sort((a, b) => Num.subtract(a.t, b.t))
	return { rows: downsample(rows), hasPoints: Arr.some(rows, (r) => r[SINGLE_KEY] != null) }
}

/**
 * Which series to draw. The requested source wins when it has points, otherwise
 * the other one is drawn — and `fellBack` says so, because the chart used to
 * make that swap silently and change what it meant with no indication at all.
 */
export const resolveSource = (
	requested: SignalSource | undefined,
	available: { readonly preview: boolean; readonly checks: boolean },
): {
	readonly source: ResolvedSource
	readonly fellBack: boolean
	readonly bothAvailable: boolean
} => {
	const source: ResolvedSource = available.preview
		? requested === "checks" && available.checks
			? "checks"
			: "preview"
		: available.checks
			? "checks"
			: "none"
	return {
		source,
		fellBack: requested != null && source !== "none" && source !== requested,
		bothAvailable: available.preview && available.checks,
	}
}

/**
 * Fold the unselected source onto the selected series' own timestamps, so the
 * comparison ghost can share one dataset instead of shredding the primary line
 * with nulls at every instant it doesn't cover.
 *
 * `divergence` is the widest gap between the two at a shared instant — the
 * number behind "the query says one thing, the evaluator recorded another".
 */
export const mergeGhost = (
	primary: ReadonlyArray<ChartPoint>,
	ghostRows: ReadonlyArray<ChartPoint>,
	fallbackSpacing: number,
): { readonly rows: ChartPoint[]; readonly divergence: number | null } => {
	const ghostPoints = Arr.filter(
		Arr.map(ghostRows, (row) => ({ t: row.t, v: row[SINGLE_KEY] })),
		(p): p is { t: number; v: number } => typeof p.v === "number",
	)
	if (!Arr.isReadonlyArrayNonEmpty(ghostPoints)) return { rows: [...primary], divergence: null }

	// Close enough to be the same window, far enough that a coarser summary
	// bucket still lands on its neighbour.
	const [firstRow, secondRow] = primary
	const spacing =
		firstRow !== undefined && secondRow !== undefined
			? Math.abs(Num.subtract(secondRow.t, firstRow.t))
			: fallbackSpacing
	const tolerance = Num.ReducerMax.combine(spacing, 1)
	let cursor = 0
	let maxGap: number | null = null

	const rows = Arr.map(primary, (row) => {
		let candidate = ghostPoints[cursor] ?? Arr.headNonEmpty(ghostPoints)
		for (
			let next = ghostPoints[Num.increment(cursor)];
			next !== undefined &&
			Math.abs(Num.subtract(next.t, row.t)) <= Math.abs(Num.subtract(candidate.t, row.t));
			next = ghostPoints[Num.increment(cursor)]
		) {
			cursor = Num.increment(cursor)
			candidate = next
		}
		if (Math.abs(Num.subtract(candidate.t, row.t)) > tolerance) return row
		const own = row[SINGLE_KEY]
		if (typeof own === "number") {
			const gap = Math.abs(Num.subtract(own, candidate.v))
			if (maxGap == null || gap > maxGap) maxGap = gap
		}
		return { ...row, [GHOST_KEY]: candidate.v }
	})
	return { rows, divergence: maxGap }
}
