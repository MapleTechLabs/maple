import { Command, Mount } from "effect/ui"
import { Effect, Schema } from "effect"
import { ChartRuntimeLoadError, ChartRuntimeMessage } from "../../charts/chart-runtime"
import { themeColorsStream } from "../../charts/theme-colors"
import { toLoadFailure } from "../../data/load-failure"

// What a page with charts keeps beside its data (Effect UI), as `../../charts/chart-env`: the
// chart library's load state (`LoadChartRuntime`) and the theme colours its canvases draw with
// (`ResolveThemeColors`). Both answer with the Foldkit modules' messages; the owner maps them.

export { ChartEnvFields } from "../../charts/chart-env"
export { ChartRuntime, ChartRuntimeMessage, isChartRuntimeReady } from "../../charts/chart-runtime"
export { resolveColor, ThemeColors, ThemeMessage } from "../../charts/theme-colors"

/** Loads `../../charts/chart-host` (and `@tanstack/charts`) once, so the chart Mounts find it cached. */
export const LoadChartRuntime = Command.make("LoadChartRuntime", {}, () =>
	Effect.tryPromise({
		try: () => import("../../charts/chart-host"),
		catch: (cause) => {
			const failure = toLoadFailure(cause)
			return new ChartRuntimeLoadError({ message: failure.message, cause, failure })
		},
	}).pipe(
		Effect.as(ChartRuntimeMessage.CompletedLoadChartRuntime()),
		Effect.catch((error) =>
			Effect.succeed(ChartRuntimeMessage.FailedLoadChartRuntime({ reason: error.message })),
		),
	),
)

/** Reads `tokens` off the element now and on every light/dark flip of `<html>`'s class. */
export const ResolveThemeColors = Mount.makeStream(
	"ResolveThemeColors",
	{ args: { tokens: Schema.Array(Schema.String) } },
	(element: HTMLElement, { tokens }) => themeColorsStream(element, tokens),
)
