// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The widget tile (Effect UI) held to the HTML the Foldkit `widgetTile` drew, case by case
// (`__parity__/tile-<case>.html`).
import * as Chart from "@maple/views/charts/chart"
import { effectUiHtml, withStableNumbers } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { TILE_CASES, TILE_NOW, type TileCase } from "./tile-cases"
import { type TileContext, widgetTile } from "./tiles"

const shared = (c: TileCase) => ({
	state: c.state,
	isEdit: c.isEdit ?? false,
	menu: null,
	isMenuOpen: false,
	hasGrip: c.isEdit ?? false,
	chart: Chart.init(),
	themeColors: {},
	chartRuntime: c.chartRuntime ?? { _tag: "Ready" as const },
	nowMs: TILE_NOW,
	timeZone: "UTC",
	tableSort: { key: null, dir: "desc" as const },
	onChart: () => "Chart",
	onSort: () => "Sort",
	configure: c.hasActions === true ? "Configure" : null,
	narrowRange: c.hasActions === true ? "Narrow" : null,
	reloadPage: "Reload",
})

/**
 * Intended difference: Effect UI's SVG tags have no `feGaussianBlur`, so the gauge's glow layer blurs
 * with CSS `blur(3px)` (the same Gaussian) instead of an SVG filter. The gauge baseline was stored
 * with exactly that swap applied to the Foldkit dial.
 */
describe("widget tile parity", () => {
	it.each(TILE_CASES)("draws %s as the Foldkit tile did", async (name, c) => {
		const got = await effectUiHtml((h) => {
			const ctx: TileContext<unknown> = { h, ...shared(c) }
			return widgetTile(h, ctx, c.widget)
		})
		await expect(withStableNumbers(got)).toMatchFileSnapshot(`../__parity__/tile-${name}.html`)
	})
})
