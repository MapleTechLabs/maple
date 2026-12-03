// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "@effect/ui"
import { Schema } from "effect"

/**
 * The lazily loaded chart library (`./chart-host` and `@tanstack/charts`). A page loads it once and
 * renders its charts when it is `Ready`, so each chart Mount finds the module cached and draws
 * before the first paint that shows the card. Without it the
 * cards paint empty and the canvases arrive frames later. Native pages load it with
 * `kit/charts/ChartQueries` `LoadChartRuntime`.
 */
export const ChartRuntime = UiSchema.TaggedEnum({
	Loading: {},
	Ready: {},
	Failed: { reason: Schema.String },
})
export type ChartRuntime = typeof ChartRuntime.Type

export const ChartRuntimeMessage = UiSchema.TaggedEnum({
	CompletedLoadChartRuntime: {},
	FailedLoadChartRuntime: { reason: Schema.String },
})
export type ChartRuntimeMessage = typeof ChartRuntimeMessage.Type

export class ChartRuntimeLoadError extends Schema.TaggedError<ChartRuntimeLoadError>()(
	"@maple/web/ChartRuntimeLoadError",
	{ message: Schema.String, cause: Schema.Defect() },
) {}

export const isChartRuntimeReady = (runtime: ChartRuntime): boolean => runtime._tag === "Ready"
