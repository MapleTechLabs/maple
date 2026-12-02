import { Schema } from "effect"
import { Mount } from "foldkit"
import { ThemeMessage, themeColorsStream } from "../theme-colors"

// The Foldkit theme colour Mount, for the Foldkit labs and `page/*` modules that still issue it.
// Native code reads the colours with `kit/charts/ChartQueries` `ReadThemeColors`; this goes with them.

/**
 * Reads `tokens` off the element (custom properties inherit from `<html>`) now and again on every
 * light/dark flip of the `<html>` class, like `usePlotColors` re-resolving on `useTheme`.
 */
export const ResolveThemeColors = /* @__PURE__ */ Mount.defineStream("ResolveThemeColors", {
	args: { tokens: Schema.Array(Schema.String) },
	messages: [ThemeMessage.cases.ResolvedThemeColors],
	execute: ({ element, tokens }) => themeColorsStream(element, tokens),
})
