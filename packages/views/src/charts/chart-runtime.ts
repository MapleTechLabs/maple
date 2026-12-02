import { Effect, Schema } from "effect"
import { Command } from "foldkit"
import { defineMessageUnion } from "foldkit/message"
import { defineTaggedUnion } from "foldkit/schema"

/**
 * The lazily loaded chart library (`./chart-host` and `@tanstack/charts`). A page loads it once and
 * renders its charts when it is `Ready`, so each chart Mount finds the module cached and draws
 * before the first paint that shows the card. Without it the
 * cards paint empty and the canvases arrive frames later.
 */
export const ChartRuntime = defineTaggedUnion({
	Loading: {},
	Ready: {},
	Failed: { reason: Schema.String },
})
export type ChartRuntime = typeof ChartRuntime.Type

export const ChartRuntimeMessage = /* @__PURE__ */ defineMessageUnion({
	CompletedLoadChartRuntime: {},
	FailedLoadChartRuntime: { reason: Schema.String },
})
export type ChartRuntimeMessage = typeof ChartRuntimeMessage.Type

export class ChartRuntimeLoadError extends Schema.TaggedError<ChartRuntimeLoadError>()(
	"@maple/web/ChartRuntimeLoadError",
	{ message: Schema.String, cause: Schema.Defect() },
) {}

export const LoadChartRuntime = /* @__PURE__ */ Command.define("LoadChartRuntime", {
	messages: [ChartRuntimeMessage.CompletedLoadChartRuntime, ChartRuntimeMessage.FailedLoadChartRuntime],
	execute: Effect.tryPromise({
		try: () => import("./chart-host"),
		catch: (cause) => new ChartRuntimeLoadError({ message: String(cause), cause }),
	}).pipe(
		Effect.as(ChartRuntimeMessage.CompletedLoadChartRuntime()),
		Effect.catch((error) =>
			Effect.succeed(ChartRuntimeMessage.FailedLoadChartRuntime({ reason: error.message })),
		),
	),
})

export const isChartRuntimeReady = (runtime: ChartRuntime): boolean => runtime._tag === "Ready"
