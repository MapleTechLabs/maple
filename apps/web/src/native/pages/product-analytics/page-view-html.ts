// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// For the tests: the page's view rendered on the server, outside the page's own mount.
import { Html } from "@effect/ui/html"
import { componentHtml } from "@maple/views/parity/render"
import { Layer, Schema } from "effect"
import { ProductAnalyticsMessage } from "./messages"
import type { ViewState } from "./Parts"
import { PageView } from "./ProductAnalyticsPage"

/**
 * The page's view for a state it cannot mount into (the Events tab's own controls set, a refetch in
 * flight), rendered on the server as the page would draw it.
 */
export const pageViewHtml = (state: ViewState, window: Readonly<{ startTime: string; endTime: string }>) =>
	componentHtml(
		Html.component({
			name: "ProductAnalyticsViewProbe",
			model: Schema.Struct({}),
			message: ProductAnalyticsMessage,
		}).make({ init: () => ({}), update: ($) => $.model, view: (h) => PageView(h, state, window) }),
		{},
		Layer.empty,
	)
