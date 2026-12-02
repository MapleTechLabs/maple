import { Effect } from "effect"
import { Command } from "foldkit"
import { ChartRuntimeLoadError, ChartRuntimeMessage } from "../chart-runtime"

// The Foldkit Command that loads the chart library, for the Foldkit labs and `page/*` modules
// that still run it. Native code loads it with `kit/charts/ChartQueries`; this goes with them.

export const LoadChartRuntime = /* @__PURE__ */ Command.define("LoadChartRuntime", {
	messages: [
		ChartRuntimeMessage.cases.CompletedLoadChartRuntime,
		ChartRuntimeMessage.cases.FailedLoadChartRuntime,
	],
	execute: Effect.tryPromise({
		try: () => import("../chart-host"),
		catch: (cause) => new ChartRuntimeLoadError({ message: String(cause), cause }),
	}).pipe(
		Effect.as(ChartRuntimeMessage.CompletedLoadChartRuntime()),
		Effect.catch((error) =>
			Effect.succeed(ChartRuntimeMessage.FailedLoadChartRuntime({ reason: error.message })),
		),
	),
})
