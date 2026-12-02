// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The widget lab's tiles (Effect UI): the View/Edit toggle, every tile section and the standalone
 * sparklines, painted in one go once the theme, the chart runtime and the clock are in.
 */
import { Component, Query, UiSchema, type View } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { AsyncResult } from "effect/reactivity"
import type { ChartRuntime } from "@maple/views/charts/chart-runtime"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { ToggleGroup } from "@maple/views/kit/ToggleGroup"
import { Array as Arr, Clock, Option, Schema } from "effect"
import { nativeLabPage } from "../../native/lab"
import { LoadChartRuntime, ReadThemeColors } from "../../native/queries/chart-env"
import { ALL_CELLS, type Cell, LATER_SECTIONS, type Section, SECTIONS } from "./catalog"
import { makeLabTile } from "./LabTile"
import { SparklineSection } from "./LabSparklines"
import { THEME_TOKENS } from "./tokens"

/** The clock at entry: relative times in the tiles read against it. */
class ReadWidgetLabClock extends Query.Service<ReadWidgetLabClock>()("maple/ReadWidgetLabClock", {
	success: Schema.Number,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(() => Clock.currentTimeMillis)
}

const cellOf = (id: string): Cell => Option.getOrThrow(Arr.findFirst(ALL_CELLS, (cell) => cell.id === id))

const LabTile = makeLabTile(cellOf)

const MODES = ["view", "edit"] as const

const LabTilesMessage = UiSchema.TaggedEnum({
	PickedMode: { isEdit: Schema.Boolean },
	/** A standalone sparkline's chart message: nothing to keep. */
	GotSparklineMessage: {},
})

type Msg = typeof LabTilesMessage.Type

const LabTilesDef = Html.component({
	name: "WidgetLabTiles",
	props: Schema.Struct({ timeZone: Schema.String }),
	model: Schema.Struct({ isEdit: Schema.Boolean }),
	message: LabTilesMessage,
	queries: {
		themeColors: { query: ReadThemeColors, args: () => ({ tokens: THEME_TOKENS }) },
		chartRuntime: { query: LoadChartRuntime, args: () => ({}) },
		nowMs: { query: ReadWidgetLabClock, args: () => ({}) },
	},
})
type Impl = Parameters<typeof LabTilesDef.make>[0]
type H = Parameters<Impl["view"]>[0]

const section = (h: H, entry: Section, children: ReadonlyArray<View.Content<Msg>>) =>
	h.section
		.class("flex flex-col gap-3 scroll-mt-20")
		.attr("id", entry.id)
		.children(
			h.div
				.class("flex flex-col gap-0.5")
				.children(
					h.h2.class("text-lg font-semibold").children(entry.title),
					h.p.class("text-xs text-muted-foreground").children(entry.description),
				),
			h.div
				.class("grid gap-4")
				.attr("style", `grid-template-columns: repeat(auto-fill,minmax(${entry.minColWidth}px,1fr))`)
				.children(children),
		)

export const scenarioCell = <M>(h: Html.H<M>, label: string, height: number, child: View.Content<M>) =>
	h.div
		.class("flex flex-col gap-1.5")
		.children(
			Eyebrow(h, { variant: "mono" }, [label]),
			h.div.class("w-full").attr("style", `height: ${height}px`).children(child),
		)

const LabTilesNoDeps = LabTilesDef.make({
	init: ($) => $.set({ isEdit: false }),
	update: {
		PickedMode: ($, { isEdit }) => $.evolve({ isEdit }),
		GotSparklineMessage: ($) => $.model,
	},
	view: (h, model) => {
		const q = h.queries
		const themeOf = q.themeColors
		const clock = q.nowMs
		if (!AsyncResult.isSuccess(themeOf) || !AsyncResult.isSuccess(clock)) return h.div
		const runtime: ChartRuntime = AsyncResult.isSuccess(q.chartRuntime)
			? { _tag: "Ready" }
			: AsyncResult.isFailure(q.chartRuntime)
				? { _tag: "Failed", reason: "The chart library could not load" }
				: { _tag: "Loading" }
		if (runtime._tag === "Loading") return h.div
		const themeColors = themeOf.value
		const nowMs = clock.value
		const tiles = (entry: Section) =>
			section(
				h,
				entry,
				Arr.map(entry.cells, (cell) =>
					scenarioCell(
						h,
						cell.label,
						cell.height,
						LabTile(h, {
							key: `${cell.id}:${model.isEdit ? "edit" : "view"}`,
							props: {
								cellId: cell.id,
								isEdit: model.isEdit,
								themeColors,
								chartRuntime: runtime,
								nowMs,
								timeZone: h.props.timeZone,
							},
						}),
					),
				),
			)
		const mode = model.isEdit ? "edit" : "view"
		return h.div.class("flex flex-col gap-8").children(
			h.div.class("flex justify-end").children(
				ToggleGroup(h, {
					label: "Mode",
					values: [mode],
					highlightedIndex: model.isEdit ? 1 : 0,
					onClick: (value) => LabTilesMessage.PickedMode({ isEdit: value === "edit" }),
					onArrow: (index) => LabTilesMessage.PickedMode({ isEdit: MODES[index] === "edit" }),
					items: [
						{ value: "view", label: "View" },
						{ value: "edit", label: "Edit" },
					],
					variant: "outline",
					size: "sm",
				}),
			),
			...Arr.map(SECTIONS, tiles),
			SparklineSection(h, {
				themeColors,
				cell: (label, height, child) => scenarioCell(h, label, height, child),
				onChart: () => LabTilesMessage.GotSparklineMessage(),
			}),
			...Arr.map(LATER_SECTIONS, tiles),
		)
	},
})

const LabTiles = LabTilesNoDeps.pipe(
	Component.provide([ReadThemeColors.layer, LoadChartRuntime.layer, ReadWidgetLabClock.layer]),
)

/** The tiles part of `/lab/widgets`, mounted inside its Foldkit shell. */
export const labTiles = nativeLabPage("widget-lab-tiles", LabTiles, {
	timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
})
