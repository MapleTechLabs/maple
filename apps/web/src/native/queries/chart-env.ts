// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * What a native page with charts reads beside its data, as queries: the chart library loaded once,
 * and the theme colours its charts draw with. Queries (not a Command and a Mount) so a server
 * render and a test answer them with fixture layers, as they answer the page's data.
 */
import { Query } from "@effect/ui"
import { ChartRuntimeLoadError } from "@maple/views/charts/chart-runtime"
import { ThemeColors, themeColorsStream } from "@maple/views/charts/theme-colors"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema, Stream } from "effect"

/** Loads the chart host (and `@tanstack/charts`) once, so the chart Mounts find it cached. */
export class LoadChartRuntime extends Query.Service<LoadChartRuntime>()("maple/LoadChartRuntime", {
	success: Schema.Struct({}),
	error: LoadFailure,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(() =>
		Effect.tryPromise({
			try: () => import("@maple/views/charts/chart-host"),
			catch: (cause) => new ChartRuntimeLoadError({ message: String(cause), cause }),
		}).pipe(
			Effect.as({}),
			Effect.mapError((error): LoadFailure => toLoadFailure(error)),
		),
	)
}

/**
 * The colours `tokens` name, read off `<html>` (where the theme's custom properties live) now and
 * again on every light/dark flip of its class.
 */
export class ReadThemeColors extends Query.StreamService<ReadThemeColors>()("maple/ReadThemeColors", {
	args: { tokens: Schema.Array(Schema.String) },
	success: ThemeColors,
}) {
	static readonly layer = this.toLayer(({ tokens }) =>
		Stream.map(themeColorsStream(document.documentElement, tokens), (message) => message.colors),
	)
}
