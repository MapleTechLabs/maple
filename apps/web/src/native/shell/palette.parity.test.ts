// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The command palette, held to what the Foldkit shell draws (`shell/palette/view` `paletteView`) for browse
// mode, a search with and without results, the services read and each audience:
// `__parity__/palette-<state>.html`.
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import * as Palette from "../../shell/palette/model"
import { paletteView } from "../../shell/palette/view"
import { PALETTE_STATES, type PaletteState } from "./palette-fixtures"

const foldkitModel = (state: PaletteState): Palette.Model => {
	const model = Palette.init()
	return { ...model, list: { ...model.list, inputValue: state.query }, serviceNames: state.serviceNames }
}

const foldkit = (state: PaletteState) =>
	foldkitHtml<Palette.Message>((h) =>
		paletteView(
			h,
			foldkitModel(state),
			{ context: state.context, visibleFlagged: [], audience: state.audience },
			(message) => message,
		),
	)

describe("command palette parity", () => {
	Arr.forEach(PALETTE_STATES, (state) => {
		it(`${state.name}: the Foldkit baseline`, async () => {
			await expect(await foldkit(state)).toMatchFileSnapshot(`__parity__/palette-${state.name}.html`)
		})
	})
})
