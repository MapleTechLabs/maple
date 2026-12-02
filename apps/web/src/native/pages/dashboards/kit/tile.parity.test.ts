// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The widget tile (Effect UI) held to the Foldkit `widgetTile` it ports, case by case. The Foldkit tile
// stays while the dashboard view and the share page draw it; each port has to keep this at zero.
import * as Chart from "@maple/views/charts/chart"
import { effectUiHtml, firstDifference, foldkitHtml } from "@maple/views/parity/render"
import { String as Str } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import {
	type TileContext as FoldkitTileContext,
	widgetTile as foldkitTile,
} from "../../../../page/dashboards/kit/tiles"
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
 * with CSS `blur(3px)` (the same Gaussian) instead of an SVG filter. The Foldkit dial is compared with
 * exactly that swap applied.
 */
const withCssGlow = (html: string): string =>
	Str.replace(
		/filter="url\(#glow-[^"]*\)" opacity="0\.7"/,
		'opacity="0.7" style="filter: blur(3px)"',
	)(Str.replace(/<filter [^>]*><feGaussianBlur [^>]*><\/feGaussianBlur><\/filter>/, "")(html))

describe("widget tile parity", () => {
	it.each(TILE_CASES)("draws %s as the Foldkit tile does", async (name, c) => {
		const [want, got] = await Promise.all([
			foldkitHtml((h: HtmlBuilder<unknown>) => {
				const ctx: FoldkitTileContext<unknown> = { h, ...shared(c) }
				return foldkitTile(h, ctx, c.widget)
			}),
			effectUiHtml((h) => {
				const ctx: TileContext<unknown> = { h, ...shared(c) }
				return widgetTile(h, ctx, c.widget)
			}),
		])
		expect(firstDifference(name === "gauge" ? withCssGlow(want) : want, got)).toBeNull()
	})
})
