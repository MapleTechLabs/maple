// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Layer, Schema } from "effect"
import { AttributesPanelMessage } from "./AttributesPanelMessage"
import { baselineHtml } from "../../parity/baseline"
import { componentHtml, firstDifference } from "../../parity/render"

// Test-only: `baselineDifference` for a view typed by its component's message (a row that raises the
// panel's messages), which an `Html.H<unknown>` cannot draw.

/** The stored Foldkit markup against the Effect UI port, drawn with the panel's messages: `null` when equal. */
export const panelParityDifference = async (
	effectUi: (h: Html.H<AttributesPanelMessage>) => View.Content<AttributesPanelMessage>,
): Promise<string | null> => {
	const Probe = Html.component({
		name: "PanelParityProbe",
		model: Schema.Struct({}),
		message: AttributesPanelMessage,
	}).make({ init: () => ({}), update: ($) => $.model, view: (h) => effectUi(h) })
	const want = baselineHtml()
	const got = componentHtml(Probe, {}, Layer.empty)
	return firstDifference(await want, await got)
}
