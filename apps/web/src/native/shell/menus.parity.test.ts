// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The shell's open-menu content (user, support, the self-hosted namespace list, a rail section), held to
// what the Foldkit shell draws (`shell/view-menus` `menuContent`): `__parity__/menu-<state>.html`.
import { effectUiHtml, foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Option } from "effect"
import { AsyncData } from "foldkit"
import { describe, expect, it } from "vitest"
import type { Message as ShellMessage } from "../../shell/message"
import type { ShellClerk } from "../../shell/model"
import { shellNavGroups, surfacesOf } from "../../shell/view-nav"
import { pinnedNamespaceOf, userImageOf, userNameOf } from "../../shell/view-sidebar"
import { menuContent } from "../../shell/view-menus"
import { MENU_STATES, type MenuState, modelOf } from "./menus-fixtures"
import { MenuContent, type MenuInputs, type MenuUser } from "./ShellMenus"

describe("shell menus parity", () => {
	Arr.forEach(MENU_STATES, (state) => {
		it(`${state.name}: the Foldkit baseline`, async () => {
			const html = await foldkitHtml<ShellMessage>((h) =>
				h.div([], menuContent(h, modelOf(state), state.menu, state.currentPath, state.clerk)),
			)
			await expect(html).toMatchFileSnapshot(`__parity__/menu-${state.name}.html`)
		})
	})
})

const userOf = (state: MenuState): MenuUser | null =>
	state.clerk === null
		? null
		: { name: userNameOf(state.clerk), email: emailOf(state.clerk), imageUrl: userImageOf(state.clerk) }

const emailOf = (clerk: ShellClerk): string =>
	Option.getOrElse(
		Option.flatMapNullishOr(clerk.maybeUser, (user) => user.email),
		() => "",
	)

const inputsOf = (state: MenuState): MenuInputs<string> => {
	const model = modelOf(state)
	return {
		theme: model.theme,
		user: userOf(state),
		namespaces: {
			pinned: pinnedNamespaceOf(model),
			observed: AsyncData.getOrElse(model.namespaces, (): ReadonlyArray<string> => []),
			isLoading: AsyncData.isIdle(model.namespaces) || AsyncData.isLoading(model.namespaces),
			query: model.namespaceQuery,
		},
		groups: shellNavGroups(state.clerk),
		surfaces: surfacesOf(model),
		currentPath: state.currentPath,
		onHighlight: (id) => `highlight:${id}`,
		onToggleTheme: "theme",
		onLogOut: "log-out",
		onSupportChannel: "support",
		onKeyboardShortcuts: "shortcuts",
		onNamespace: () => "namespace",
		onNamespaceQuery: (value) => `query:${value}`,
	}
}

describe("shell menus parity (Effect UI)", () => {
	Arr.forEach(MENU_STATES, (state) => {
		it(`${state.name}: the Effect UI menu holds it`, async () => {
			const html = await effectUiHtml((h) =>
				h.div.children(...MenuContent(h, state.menu, inputsOf(state))),
			)
			await expect(html).toMatchFileSnapshot(`__parity__/menu-${state.name}.html`)
		})
	})
})
