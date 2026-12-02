// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The sidebar's nav groups, held to what the Foldkit shell draws (`shell/view-nav` `navGroupSections`):
// `__parity__/nav-<state>.html`. The rail's shared tooltip trigger is a plain one in both.
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"
import { effectUiHtml, foldkitHtml } from "@maple/views/parity/render"
import { tooltipTrigger as foldkitTooltipTrigger } from "@maple/views/ui/tooltip-host"
import { Array as Arr, Option } from "effect"
import { childAttributes } from "foldkit/html"
import { describe, expect, it } from "vitest"
import { Menu, type Message as ShellMessage } from "../../shell/message"
import { init, type Model } from "../../shell/model"
import { NO_TIP as FOLDKIT_NO_TIP, type RailTip as FoldkitRailTip } from "../../shell/view-sidebar"
import { navGroupSections, shellNavGroups, surfacesOf } from "../../shell/view-nav"
import { NavGroups } from "./NavGroups"
import { NO_TIP } from "./OnCallPill"

interface State {
	readonly name: string
	readonly currentPath: string
	readonly model: Partial<Model>
}

const STATES: ReadonlyArray<State> = [
	{ name: "overview", currentPath: "/", model: {} },
	{ name: "explore-logs", currentPath: "/logs", model: {} },
	{ name: "alerts-inbox", currentPath: "/alerts/inbox", model: { alertsInboxCount: 3 } },
	{ name: "folded-group", currentPath: "/logs", model: { collapsedNavGroups: ["analyze", "monitor"] } },
	{ name: "rail", currentPath: "/logs", model: { isSidebarOpen: false } },
	{
		name: "rail-menu-open",
		currentPath: "/logs",
		model: {
			isSidebarOpen: false,
			openMenu: Option.some({
				menu: Menu.NavSection({ title: "Explore" }),
				maybePosition: Option.none(),
			}),
		},
	},
	{ name: "mobile", currentPath: "/services", model: { isMobile: true, isSidebarOpen: false } },
]

const modelOf = (state: State): Model => ({
	...init({ isMobile: false, theme: "dark", pinnedNamespaces: {}, dashboardFavorites: [] }),
	...state.model,
})

const isRail = (model: Model) => !model.isSidebarOpen && !model.isMobile

describe("nav groups parity", () => {
	Arr.forEach(STATES, (state) => {
		it(`${state.name}: the Foldkit baseline`, async () => {
			const model = modelOf(state)
			const html = await foldkitHtml<ShellMessage>((h) => {
				const tip: FoldkitRailTip = (title) => childAttributes(foldkitTooltipTrigger(h, title))
				return h.div(
					[],
					navGroupSections(h, model, state.currentPath, isRail(model) ? tip : FOLDKIT_NO_TIP),
				)
			})
			await expect(html).toMatchFileSnapshot(`__parity__/nav-${state.name}.html`)
		})
		it(`${state.name}: the Effect UI nav holds it`, async () => {
			const model = modelOf(state)
			const html = await effectUiHtml((h) =>
				h.div.children(
					NavGroups(h, {
						groups: shellNavGroups(null),
						currentPath: state.currentPath,
						isSidebarOpen: model.isSidebarOpen,
						isMobile: model.isMobile,
						collapsedNavGroups: model.collapsedNavGroups,
						surfaces: surfacesOf(model),
						alertsInboxCount: model.alertsInboxCount,
						tip: isRail(model) ? (title) => tooltipTrigger(title) : NO_TIP,
						openSectionMenu: Option.match(model.openMenu, {
							onNone: () => null,
							onSome: ({ menu }) => (menu._tag === "NavSection" ? menu.title : null),
						}),
						onToggleGroup: (groupId) => `group:${groupId}`,
						onToggleSectionMenu: (title) => `menu:${title}`,
					}),
				),
			)
			await expect(html).toMatchFileSnapshot(`__parity__/nav-${state.name}.html`)
		})
	})
})
