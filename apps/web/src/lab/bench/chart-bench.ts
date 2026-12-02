// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Command, Mount, UiSchema, type View } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as Chart from "@maple/views/kit/charts/Chart"
import {
	ChartRuntime,
	isChartRuntimeReady,
	LoadChartRuntime,
	ResolveThemeColors,
	ThemeColors,
} from "@maple/views/kit/charts/ChartEnv"
import { LinkedCursorMessage } from "@maple/views/charts/linked-cursor"
import { Schema } from "effect"
import type { LabEntry } from "../define"
import { labMount, nativeLab } from "../native-lab"

// The chart benches' shared state (Effect UI): a chart state per id, the chart runtime, the resolved
// theme, and the span a linked-cursor drag zoomed to. Each bench draws its own body over it.

const Range = Schema.Struct({ startMs: Schema.Number, endMs: Schema.Number })

export const BenchProps = Schema.Struct({ nowMs: Schema.Number, timeZone: Schema.String })
export type BenchProps = typeof BenchProps.Type

export const BenchModel = Schema.Struct({
	charts: Schema.Record(Schema.String, Chart.Model),
	/** The span the last drag selected; a bench narrows its rows to it. */
	zoom: Schema.NullOr(Range),
	runtime: ChartRuntime,
	theme: Schema.NullOr(ThemeColors),
})
export type BenchModel = typeof BenchModel.Type

export const BenchMessage = UiSchema.TaggedEnum({
	GotChart: { chartId: Schema.String, message: Chart.Message },
	LoadedChartRuntime: { runtime: ChartRuntime },
	ResolvedThemeColors: { colors: ThemeColors },
	GotLinkedCursor: { message: LinkedCursorMessage },
})
export type BenchMessage = typeof BenchMessage.Type

/** What a bench body draws from. */
export type BenchState = Readonly<{
	model: BenchModel
	props: BenchProps
	isReady: boolean
	/** One chart's state and where its messages go. */
	chart: (chartId: string) => Chart.ChartViewOptions<BenchMessage>
}>

const loadRuntime = LoadChartRuntime.make({}).pipe(
	Command.map((message) =>
		BenchMessage.LoadedChartRuntime({
			runtime:
				message._tag === "CompletedLoadChartRuntime"
					? ChartRuntime.Ready()
					: ChartRuntime.Failed({ reason: message.reason }),
		}),
	),
)

const EMPTY_CHART = Chart.init()

/** A chart bench page: the shared state under `body`, theme tokens resolved on its root. */
export const defineChartBench = (
	title: string,
	options: Readonly<{
		testId: string
		tokens: ReadonlyArray<string>
		attributes?: Readonly<Record<string, string>>
		body: (h: Html.H<BenchMessage>, state: BenchState) => View.Content<BenchMessage>
	}>,
): LabEntry => {
	const Bench = Html.component({
		name: "ChartBench",
		props: BenchProps,
		model: BenchModel,
		message: BenchMessage,
	}).make({
		init: ($) =>
			$.set({ charts: {}, zoom: null, runtime: ChartRuntime.Loading(), theme: null }).run(loadRuntime),
		update: {
			GotChart: ($, { chartId, message }) =>
				$.evolve({
					charts: {
						...$.model.charts,
						[chartId]: Chart.update($.model.charts[chartId] ?? EMPTY_CHART, message),
					},
				}),
			LoadedChartRuntime: ($, { runtime }) => $.evolve({ runtime }),
			ResolvedThemeColors: ($, { colors }) => $.evolve({ theme: colors }),
			GotLinkedCursor: ($, { message }) =>
				LinkedCursorMessage.match(message, {
					CompletedMountLinkedCursor: () => $.model,
					SelectedChartRange: (zoom) => $.evolve({ zoom }),
				}),
		},
		view: (h, model) =>
			h.div
				.attrs({
					...options.attributes,
					"data-testid": options.testId,
					class: "min-h-screen bg-background p-6 text-foreground",
				})
				.onMount(
					ResolveThemeColors({ tokens: [...options.tokens] }).pipe(
						Mount.map((message) => BenchMessage.ResolvedThemeColors({ colors: message.colors })),
					),
				)
				.children(
					options.body(h, {
						model,
						props: h.props,
						isReady: model.theme !== null && isChartRuntimeReady(model.runtime),
						chart: (chartId) => ({
							model: model.charts[chartId] ?? EMPTY_CHART,
							onMessage: (message) => BenchMessage.GotChart({ chartId, message }),
						}),
					}),
				),
	})
	return nativeLab(title, () =>
		labMount("chart-bench", Bench, {
			nowMs: Date.now(),
			timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
		}),
	)
}
