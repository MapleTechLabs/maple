// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { Number as Num, Array as Arr, Record as Rec, Option } from "effect"
import { styleText } from "./style-text"

// The heatmap, hbar, funnel, drop-off, paths, pie, gauge and stat ghosts of `ChartSkeleton`
// (Effect UI), markup and numbers as `../ui/chart-skeleton-shapes`.

const STROKE = "var(--muted-foreground)"
const HEATMAP_COLS = 8
const HEATMAP_ROWS = 5

const svgAttrs = (entries: Readonly<Record<string, string | number>>): Record<string, string> =>
	Rec.map(entries, (value) => String(value))

const Stub = <M>(h: Html.H<M>, className: string, style?: Readonly<Record<string, string>>) =>
	h.div.attrs({
		class: className,
		style: Option.getOrUndefined(Option.map(Option.fromUndefinedOr(style), styleText)),
	})

export const HeatmapGhost = <M>(h: Html.H<M>) =>
	h.div
		.attrs({
			class: "grid h-full w-full gap-1 p-3",
			style: styleText({
				"grid-template-columns": `repeat(${HEATMAP_COLS},1fr)`,
				"grid-template-rows": `repeat(${HEATMAP_ROWS},1fr)`,
			}),
		})
		.children(
			Arr.makeBy(Num.multiply(HEATMAP_COLS, HEATMAP_ROWS), () =>
				Stub(h, "rounded-sm bg-foreground/10"),
			),
		)

export const HbarGhost = <M>(h: Html.H<M>) =>
	h.div.class("flex h-full w-full flex-col justify-start gap-1.5 px-1").children(
		Arr.map([92, 78, 55, 34, 16], (w, i) =>
			h.div
				.attrs({
					class: "grid max-h-14 min-h-4.5 flex-1 items-center gap-2",
					style: styleText({ "grid-template-columns": "minmax(0, 38%) 1fr 44px" }),
				})
				.children(
					Stub(h, "h-2.5 rounded-xs bg-foreground/10", {
						width: `${[72, 88, 60, 48, 66][i] ?? 0}%`,
					}),
					h.div
						.class("h-3 overflow-hidden rounded-xs bg-foreground/5")
						.children(Stub(h, "h-full rounded-xs bg-foreground/10", { width: `${w}%` })),
					Stub(h, "h-2.5 w-full rounded-xs bg-foreground/10"),
				),
		),
	)

export const FunnelGhost = <M>(h: Html.H<M>) =>
	h.div.class("flex h-full w-full flex-col justify-center gap-2 px-1").children(
		Arr.map([100, 64, 38, 18], (w, i) =>
			h.div.class("flex flex-col gap-1").children(
				h.div.class("flex items-center justify-between").children(
					Stub(h, "h-2.5 rounded-xs bg-foreground/10", {
						width: `${[26, 34, 22, 30][i] ?? 0}%`,
					}),
					Stub(h, "h-2.5 w-12 rounded-xs bg-foreground/10"),
				),
				h.div
					.class("h-2.5 overflow-hidden rounded-xs bg-foreground/5")
					.children(Stub(h, "h-full rounded-xs bg-foreground/10", { width: `${w}%` })),
			),
		),
	)

const PATH_COLUMNS: ReadonlyArray<ReadonlyArray<readonly [number, number]>> = [
	[[0, 92]],
	[
		[0, 54],
		[60, 76],
		[82, 92],
	],
	[
		[0, 32],
		[38, 54],
		[60, 70],
		[76, 82],
	],
	[
		[0, 22],
		[28, 40],
		[46, 54],
		[60, 66],
		[72, 76],
	],
]
const PATH_LINKS: ReadonlyArray<readonly [number, readonly [number, number], readonly [number, number]]> = [
	[0, [0, 54], [0, 54]],
	[0, [54, 70], [60, 76]],
	[0, [70, 80], [82, 92]],
	[1, [0, 32], [0, 32]],
	[1, [32, 48], [38, 54]],
	[1, [60, 70], [60, 70]],
	[1, [70, 76], [76, 82]],
	[1, [82, 92], [46, 54]],
	[2, [0, 22], [0, 22]],
	[2, [22, 32], [28, 40]],
	[2, [38, 46], [46, 54]],
	[2, [60, 66], [60, 66]],
	[2, [76, 82], [72, 76]],
]
const PATH_NODE_W = 1.4
const PATH_LABEL_W = 11
const PATH_LABEL_H = 2.6

export const PathsGhost = <M>(h: Html.H<M>) => {
	const columns = PATH_COLUMNS.length
	const nodeX = (column: number) =>
		Num.divideUnsafe(Num.multiply(column, Num.subtract(100, PATH_NODE_W)), Num.decrement(columns))
	return h.div.class("flex h-full w-full flex-col").children(
		h.div
			.class("flex h-4.5 shrink-0 items-start justify-between")
			.children(Arr.map(PATH_COLUMNS, () => Stub(h, "h-2 w-10 rounded-xs bg-foreground/10"))),
		h.svg
			.attrs({ viewBox: "0 0 100 100", preserveAspectRatio: "none", class: "min-h-0 w-full flex-1" })
			.children(
				Arr.map(PATH_LINKS, ([from, [sy0, sy1], [ty0, ty1]]) => {
					const x0 = Num.sum(nodeX(from), PATH_NODE_W)
					const x1 = nodeX(Num.increment(from))
					const cx = Num.divideUnsafe(Num.sum(x0, x1), 2)
					return h.path.attrs(
						svgAttrs({
							d: `M${x0},${sy0} C${cx},${sy0} ${cx},${ty0} ${x1},${ty0} L${x1},${ty1} C${cx},${ty1} ${cx},${sy1} ${x0},${sy1} Z`,
							fill: STROKE,
							"fill-opacity": 0.08,
						}),
					)
				}),
				Arr.flatMap(PATH_COLUMNS, (column, i) => {
					const last = i === Num.decrement(columns)
					const x = nodeX(i)
					return Arr.map(column, ([y0, y1]) =>
						h.g.children(
							h.rect.attrs(
								svgAttrs({
									x,
									y: y0,
									width: PATH_NODE_W,
									height: Num.subtract(y1, y0),
									fill: STROKE,
									"fill-opacity": 0.3,
								}),
							),
							h.rect.attrs(
								svgAttrs({
									x: last
										? Num.subtract(Num.subtract(x, 1.2), PATH_LABEL_W)
										: Num.sum(Num.sum(x, PATH_NODE_W), 1.2),
									y: Num.sum(y0, 0.6),
									width: PATH_LABEL_W,
									height: PATH_LABEL_H,
									fill: STROKE,
									"fill-opacity": 0.18,
								}),
							),
						),
					)
				}),
			),
	)
}

export const PieGhost = <M>(h: Html.H<M>) =>
	h.svg
		.attrs({
			viewBox: "0 0 100 100",
			preserveAspectRatio: "xMidYMid meet",
			class: "h-full max-h-[88%] w-full",
		})
		.children(
			h.circle.attrs(
				svgAttrs({
					cx: 50,
					cy: 50,
					r: 30,
					fill: "none",
					stroke: STROKE,
					"stroke-opacity": 0.12,
					"stroke-width": 16,
				}),
			),
			h.circle.attrs(
				svgAttrs({
					cx: 50,
					cy: 50,
					r: 30,
					fill: "none",
					stroke: STROKE,
					"stroke-opacity": 0.3,
					"stroke-width": 16,
					pathLength: 100,
					"stroke-dasharray": "34 66",
					transform: "rotate(-90 50 50)",
				}),
			),
		)

const GAUGE_ARC = "M 26 79 A 34 34 0 1 1 74 79"

export const GaugeGhost = <M>(h: Html.H<M>) =>
	h.svg
		.attrs({ viewBox: "0 0 100 100", preserveAspectRatio: "xMidYMid meet", class: "h-full w-full" })
		.children(
			h.path.attrs(
				svgAttrs({
					d: GAUGE_ARC,
					fill: "none",
					stroke: STROKE,
					"stroke-opacity": 0.12,
					"stroke-width": 9,
					"stroke-linecap": "round",
				}),
			),
			h.path.attrs(
				svgAttrs({
					d: GAUGE_ARC,
					fill: "none",
					stroke: STROKE,
					"stroke-opacity": 0.4,
					"stroke-width": 9,
					"stroke-linecap": "round",
					pathLength: 100,
					"stroke-dasharray": "62 100",
				}),
			),
			h.rect.attrs(
				svgAttrs({ x: 36, y: 47, width: 28, height: 13, rx: 3, fill: STROKE, "fill-opacity": 0.12 }),
			),
		)

export const StatGhost = <M>(h: Html.H<M>) =>
	h.div
		.class("flex h-full w-full flex-col items-center justify-center gap-2.5")
		.children(
			Stub(h, "h-8 w-24 rounded-md bg-foreground/10"),
			Stub(h, "h-3 w-14 rounded-sm bg-foreground/10"),
		)

const DROPOFF_HEIGHTS = [100, 44, 20, 8]

export const DropoffGhost = <M>(h: Html.H<M>) =>
	h.div.class("flex h-full w-full flex-col px-1").children(
		h.div.class("flex justify-end pb-2").children(Stub(h, "h-2.5 w-24 rounded-xs bg-foreground/10")),
		h.div.class("grid min-h-0 flex-1 grid-cols-4 gap-3").children(
			Arr.map(DROPOFF_HEIGHTS, (height, i) => {
				const prev = i === 0 ? height : (DROPOFF_HEIGHTS[Num.decrement(i)] ?? height)
				return h.div.class("flex min-w-0 flex-col").children(
					h.div.class("flex flex-col gap-1.5").children(
						Stub(h, "h-2.5 rounded-xs bg-foreground/10", {
							width: `${[60, 72, 56, 64][i] ?? 0}%`,
						}),
						Stub(h, "h-4 w-12 rounded-xs bg-foreground/15"),
						Stub(h, "h-2.5 w-8 rounded-xs bg-foreground/10"),
					),
					h.div.class("relative mt-2.5 min-h-0 flex-1").children(
						i > 0 &&
							Stub(h, "absolute inset-x-0 rounded-sm bg-foreground/[0.04]", {
								bottom: `${height}%`,
								height: `${Num.subtract(prev, height)}%`,
							}),
						Stub(h, "absolute inset-x-0 bottom-0 rounded-sm bg-foreground/10", {
							height: `${height}%`,
						}),
					),
				)
			}),
		),
	)
