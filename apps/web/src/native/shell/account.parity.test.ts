// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The sidebar's self-hosted header and its footer, held to what the Foldkit shell draws (`shell/view-sidebar`
// `shellSidebarHeader`, `shellSidebarFooter`): `__parity__/account-<state>.html`. The rail's shared tooltip
// trigger is a plain one in both, as for the nav groups.
import { initialsFrom } from "@maple/ui/lib/initials"
import { effectUiHtml } from "@maple/views/parity/render"
import { Array as Arr, Option } from "effect"
import { describe, expect, it } from "vitest"
import { isSameMenu } from "./menu"
import { Menu } from "./menu"
import {
	initShell as init,
	type ShellState as Model,
	type ShellClerk,
	shellAudience,
} from "../root/shell/state"
import { pinnedNamespaceOf, userImageOf, userNameOf } from "../root/shell/state"
import { clerkUser } from "./menus-fixtures"
import { NO_TIP, plainTip, type RailTip } from "./OnCallPill"
import { SearchRow, SelfHostedOrgSwitcher, ShellSidebarFooter, ShellSidebarHeader } from "./ShellAccount"

interface State {
	readonly name: string
	readonly part: "header" | "footer"
	readonly clerk: ShellClerk | null
	readonly currentPath: string
	readonly model: Partial<Model>
}

const STATES: ReadonlyArray<State> = [
	{ name: "header", part: "header", clerk: null, currentPath: "/", model: {} },
	{
		name: "header-pinned",
		part: "header",
		clerk: null,
		currentPath: "/",
		model: { maybeOrgId: Option.some("org_1"), pinnedNamespaces: { org_1: "checkout" } },
	},
	{
		name: "header-menu-open",
		part: "header",
		clerk: null,
		currentPath: "/",
		model: { openMenu: Option.some({ menu: Menu.Org(), maybePosition: Option.none() }) },
	},
	{ name: "header-rail", part: "header", clerk: null, currentPath: "/", model: { isSidebarOpen: false } },
	{ name: "footer-self-hosted", part: "footer", clerk: null, currentPath: "/", model: {} },
	{
		name: "footer-clerk",
		part: "footer",
		clerk: clerkUser("jane@acme.com"),
		currentPath: "/sources/new",
		model: {},
	},
	{
		name: "footer-integrations",
		part: "footer",
		clerk: null,
		currentPath: "/integrations/github",
		model: {},
	},
	{
		name: "footer-user-menu-open",
		part: "footer",
		clerk: null,
		currentPath: "/",
		model: { openMenu: Option.some({ menu: Menu.User(), maybePosition: Option.none() }) },
	},
	{
		name: "footer-rail",
		part: "footer",
		clerk: null,
		currentPath: "/settings",
		model: { isSidebarOpen: false },
	},
]

const modelOf = (state: State): Model => ({
	...init({
		isMobile: false,
		theme: "light",
		pinnedNamespaces: {},
		dashboardFavorites: [],
		// The iPhone prompt is held by its own baselines: dismissed here.
		iosPromptDismissedUsers: ["user_1"],
	}),
	...state.model,
})

const isRail = (model: Model) => !model.isSidebarOpen && !model.isMobile

const effectUi = (state: State) => {
	const model = modelOf(state)
	const tip: RailTip = isRail(model) ? plainTip : NO_TIP
	const trigger = {
		isOpen: (menu: Menu) => Option.exists(model.openMenu, (open) => isSameMenu(open.menu, menu)),
		onToggle: (menu: Menu) => menu._tag,
	}
	const name = userNameOf(state.clerk)
	return effectUiHtml((h) =>
		state.part === "header"
			? ShellSidebarHeader(
					h,
					SelfHostedOrgSwitcher(h, Option.getOrNull(pinnedNamespaceOf(model)), trigger),
					SearchRow(h, tip, "search"),
				)
			: ShellSidebarFooter(h, {
					currentPath: state.currentPath,
					isOperator: shellAudience(state.clerk) === "operator",
					tip,
					trigger,
					user: {
						name,
						initials: state.clerk === null ? "RT" : initialsFrom(name),
						imageUrl: userImageOf(state.clerk),
					},
					iosPrompt: [],
					onCall: [],
				}),
	)
}

describe("sidebar account parity", () => {
	Arr.forEach(STATES, (state) => {
		it(`${state.name}: the Effect UI view holds it`, async () => {
			await expect(await effectUi(state)).toMatchFileSnapshot(`__parity__/account-${state.name}.html`)
		})
	})
})
