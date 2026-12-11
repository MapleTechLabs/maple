// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The layers a timeseries tile draws over its plot: the deploy markers the service charts draw
// (`MarkerLayer`) and the exemplar dots the metric page draws (`ExemplarOverlay`).
import type { MetricExemplarRow } from "@maple/domain/http"
import type * as Chart from "@maple/views/charts/chart"
import { ExemplarOverlay } from "@maple/views/kit/charts/ExemplarOverlay"
import { Array as Arr, Option, Record as Rec } from "effect"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { MarkerLayer } from "../../../kit/ServiceMetricsGrid"
import { commitMarkers } from "../../../kit/service-metrics/markers"
import type { CommitData } from "../../../kit/service-metrics/points"
import type { TileDeploy } from "../../../queries/dashboard-overlays"
import {
	bucketMs,
	chartExemplars,
	exemplarDots,
	exemplarKey,
	exemplarSoftMax,
	lineValuesByMs,
	valueFormat,
} from "../../metrics/exemplars"
import { releasePoints } from "./tile-overlays"

/** What a surface read for one tile's plot; empty lists draw nothing. */
export type TileOverlays<M> = Readonly<{
	deploys: ReadonlyArray<TileDeploy>
	/** The marker labels' and hover card's commits, by sha. */
	commits: Readonly<Record<string, CommitData>>
	exemplars: ReadonlyArray<MetricExemplarRow>
	onExemplar: (exemplar: Readonly<{ traceId: string; spanId: string }>) => M
}>

type Rows = ReadonlyArray<Readonly<Record<string, string | number | boolean>>>

const bucketsOf = (rows: ReadonlyArray<Readonly<Record<string, unknown>>>): ReadonlyArray<string> =>
	Arr.flatMap(rows, (row) => (typeof row["bucket"] === "string" ? [row["bucket"]] : []))

/** The tile's deploy markers over its own buckets, labelled with the commits resolved so far. */
export const tileMarkers = (
	deploys: ReadonlyArray<TileDeploy>,
	rows: ReadonlyArray<Readonly<Record<string, unknown>>>,
	commits: Readonly<Record<string, CommitData>>,
) => {
	const buckets = bucketsOf(rows)
	return commitMarkers(releasePoints(deploys, buckets), buckets, commits)
}

// Deploy labels sit in a gutter above the plot (18px label, 10px gap), as on the API tab's chart.
const MARKER_LABEL_GAP = 10
const MARKER_GUTTER = 32

const lineTop = (rows: Rows): number =>
	Math.max(
		0,
		...Arr.flatMap(rows, (row) =>
			Arr.filter(Rec.values(row), (value): value is number => typeof value === "number"),
		),
	)

type Input<M> = Readonly<{
	overlays: TileOverlays<M>
	rows: Rows
	/** The overlay's scope: its marker trigger ids and its card's id. */
	scope: string
	unit: string | undefined
	timeZone: string
	nowMs: number
}>

export type PlottedOverlays<M> = Readonly<{
	/** Room the chart leaves above its plot for the deploy labels. */
	marginTop: number | undefined
	/** The y axis's soft top, stretched so the exemplars stay on the plot. */
	softMax: number | undefined
	/** Drawn beside the chart, in a box the chart fills, once it reported its plot. */
	layers: (chart: Chart.Model) => ReadonlyArray<View.Content<M> | null>
}>

/** What the tile's chart reserves and draws for its overlays, or null when there is nothing to draw. */
export const plottedOverlays = <M>(h: Html.H<M>, input: Input<M>): PlottedOverlays<M> | null => {
	const { overlays, rows } = input
	const markers = tileMarkers(overlays.deploys, rows, overlays.commits)
	const exemplars = chartExemplars(overlays.exemplars)
	if (markers.length === 0 && exemplars.length === 0) return null
	return {
		marginTop: markers.length === 0 ? undefined : MARKER_GUTTER,
		softMax: exemplars.length === 0 ? undefined : exemplarSoftMax(exemplars, lineTop(rows)),
		layers: (chart) => [
			MarkerLayer<M>(h, {
				markers,
				plot: chart.plot,
				labelGap: MARKER_LABEL_GAP,
				scope: `markers-${input.scope}`,
				card: { commits: overlays.commits, clock: { nowMs: input.nowMs, timeZone: input.timeZone } },
			}),
			exemplars.length === 0
				? null
				: Option.match(chart.plot, {
						onNone: () => null,
						onSome: (plot) =>
							ExemplarOverlay<M>(h, {
								plot,
								dots: exemplarDots(
									exemplars,
									valueFormat(input.unit),
									input.timeZone,
									lineValuesByMs(rows),
								),
								activeMs: Option.getOrUndefined(Option.map(chart.activeKey, bucketMs)),
								// A key always names one of the dots drawn from these rows.
								onSelect: (key) =>
									overlays.onExemplar(
										Option.getOrElse(
											Arr.findFirst(exemplars, (row) => exemplarKey(row) === key),
											() => ({ traceId: "", spanId: "" }),
										),
									),
							}),
					}),
		],
	}
}
