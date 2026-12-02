// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The sidebar's pinned dashboards, held to what the Foldkit shell draws (`shell/view-nav` `pinnedGroup`):
// `__parity__/pinned-<state>.html`.
import { effectUiHtml, foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import type { PinnedDashboardRow } from "../../shell/dashboards-shape"
import type { Message as ShellMessage } from "../../shell/message"
import { DashboardsData, init } from "../../shell/model"
import { pinnedGroup } from "../../shell/view-nav"
import { PinnedDashboards } from "./PinnedDashboards"

const row = (index: number): PinnedDashboardRow => ({
	id: `dash_${index}`,
	name: `Checkout latency by region and deployment ${index}`,
	updated_at: `2026-11-${10 + index}T12:00:00.000Z`,
})

const ROWS = Arr.makeBy(8, row)

interface State {
	readonly name: string
	readonly dashboards: ReadonlyArray<PinnedDashboardRow> | null
	readonly favorites: ReadonlyArray<string>
	readonly currentPath: string
}

const STATES: ReadonlyArray<State> = [
	{ name: "loading", dashboards: null, favorites: ["dash_1"], currentPath: "/" },
	{ name: "none-pinned", dashboards: ROWS, favorites: [], currentPath: "/" },
	{ name: "two", dashboards: ROWS, favorites: ["dash_1", "dash_3"], currentPath: "/dashboards/dash_3" },
	{
		name: "overflow",
		dashboards: ROWS,
		favorites: Arr.map(ROWS, (dashboard) => dashboard.id),
		currentPath: "/dashboards",
	},
]

describe("pinned dashboards parity", () => {
	Arr.forEach(STATES, (state) => {
		it(`${state.name}: the Foldkit baseline`, async () => {
			const model = {
				...init({
					isMobile: false,
					theme: "dark",
					pinnedNamespaces: {},
					dashboardFavorites: state.favorites,
				}),
				dashboards:
					state.dashboards === null
						? DashboardsData.Loading()
						: DashboardsData.Success({ data: state.dashboards }),
			}
			const html = await foldkitHtml<ShellMessage>((h) =>
				h.div([], pinnedGroup(h, model, state.currentPath)),
			)
			await expect(html).toMatchFileSnapshot(`__parity__/pinned-${state.name}.html`)
		})
		it(`${state.name}: the Effect UI group holds it`, async () => {
			const html = await effectUiHtml((h) =>
				h.div.children(
					PinnedDashboards(h, {
						dashboards: state.dashboards,
						favorites: state.favorites,
						currentPath: state.currentPath,
					}),
				),
			)
			await expect(html).toMatchFileSnapshot(`__parity__/pinned-${state.name}.html`)
		})
	})
})
