// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML (its top bar actions, then the page) is held to the baseline the Foldkit widget
// editor drew (`../__parity__/widget-<state>.html`).
import { Html } from "@effect/ui/html"
import { componentHtml } from "@maple/views/parity/render"
import { Schema, String as Str } from "effect"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { EDITOR, WIDGET_STATES, type WidgetCase } from "../widget-states"
import { applyPermission, canApply } from "./data"
import { seedOf, widgetFixtureLayer, widgetFixtureProps } from "./fixtures"
import { WidgetTopbar } from "./Topbar"
import { seededWidgetEditorPage } from "./WidgetEditorPage"

/** The shell's two mounts side by side: the top bar's actions (once the widget is open), then the page. */
const framed = (c: WidgetCase) => {
	const model = seedOf(c)
	const Page = seededWidgetEditorPage(model)
	const grants = c.grants ?? EDITOR
	const isOpen = c.isPending !== true && model.state !== null
	return Html.component({
		name: "WidgetParityFrame",
		model: Schema.Struct({}),
		message: Schema.Unknown,
	}).make({
		init: ($) => $.set({}),
		update: ($) => $.model,
		view: (h) =>
			h.div.children(
				isOpen &&
					WidgetTopbar(h, {
						key: "topbar",
						props: {
							grants,
							permission: applyPermission(model, grants),
							isSaving: c.isSaving === true,
							canApply: canApply(model),
						},
					}),
				Page(h, { key: "page", props: widgetFixtureProps("org_parity", c) }),
			),
	})
}

// A route widget opens as builder drafts with `crypto.randomUUID` ids: count them instead.
beforeEach(() => {
	let next = 0
	vi.spyOn(crypto, "randomUUID").mockImplementation(() => {
		next += 1
		return `00000000-0000-4000-8000-${Str.padStart(12, "0")(String(next))}`
	})
})

describe("widget editor parity", () => {
	it.each(WIDGET_STATES)("draws %s", async (name, c) => {
		const html = await componentHtml(framed(c), {}, widgetFixtureLayer(c))
		await expect(html).toMatchFileSnapshot(`../__parity__/widget-${name}.html`)
	})
})
