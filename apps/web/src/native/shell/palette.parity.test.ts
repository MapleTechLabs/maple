// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The command palette, held to what the Foldkit shell draws (`shell/palette/view` `paletteView`) for browse
// mode, a search with and without results, the services read and each audience:
// `__parity__/palette-<state>.html`.
import { Html } from "@effect/ui/html"
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Option, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { CommandPaletteNoDeps, ReadPaletteServices } from "./CommandPalette"
import { PALETTE_STATES, type PaletteState } from "./palette-fixtures"

/** The palette for a state, its services answered from the fixture. */
const servicesFor = (state: PaletteState) =>
	ReadPaletteServices.toLayer(() =>
		Effect.succeed({ data: Arr.map(state.serviceNames, (name) => ({ name, count: 1 })) }),
	)

const Probe = Html.component({
	name: "PaletteProbe",
	props: Schema.Struct({ state: Schema.String }),
	model: Schema.Struct({}),
	message: Schema.String,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		Option.match(
			Arr.findFirst(PALETTE_STATES, (state) => state.name === h.props.state),
			{
				onNone: () => h.text(""),
				onSome: (state) =>
					CommandPaletteNoDeps(h, {
						key: "palette",
						props: {
							orgId: "org_1",
							dashboards: state.context.dashboards,
							favorites: state.context.favorites,
							theme: state.context.theme,
							visibleFlagged: [],
							audience: state.audience,
							initialQuery: state.query,
						},
					}),
			},
		),
})

describe("command palette parity (Effect UI)", () => {
	Arr.forEach(PALETTE_STATES, (state) => {
		it(`${state.name}: the Effect UI palette holds it`, async () => {
			await expect(
				await componentHtml(Probe, { state: state.name }, servicesFor(state)),
			).toMatchFileSnapshot(`__parity__/palette-${state.name}.html`)
		})
	})
})
