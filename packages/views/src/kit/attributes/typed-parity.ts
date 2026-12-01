// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Layer, Schema } from "effect"
import { AttributesPanelMessage } from "./AttributesPanelMessage"
import type { Html as FoldkitHtml, HtmlBuilder } from "foldkit/html"
import { componentHtml, firstDifference, foldkitHtml } from "../../parity/render"

// Test-only: `parityDifference` for a view typed by its component's message (a row that raises the
// panel's messages), which an `Html.H<unknown>` cannot draw.

/** The Foldkit view and its Effect UI port, drawn in a probe with the panel's messages: `null` when equal. */
export const panelParityDifference = async (
	foldkit: (h: HtmlBuilder<unknown>) => FoldkitHtml,
	effectUi: (h: Html.H<AttributesPanelMessage>) => View.Content<AttributesPanelMessage>,
): Promise<string | null> => {
	const Probe = Html.component({
		name: "PanelParityProbe",
		model: Schema.Struct({}),
		message: AttributesPanelMessage,
	}).make({ init: () => ({}), update: ($) => $.model, view: (h) => effectUi(h) })
	const [want, got] = await Promise.all([foldkitHtml(foldkit), componentHtml(Probe, {}, Layer.empty)])
	return firstDifference(want, got)
}
