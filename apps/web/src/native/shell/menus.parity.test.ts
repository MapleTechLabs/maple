// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The shell's open-menu content (user, support, the self-hosted namespace list, a rail section), held to
// what the Foldkit shell draws (`shell/view-menus` `menuContent`): `__parity__/menu-<state>.html`.
import { Html } from "@effect/ui/html"
import { componentHtml, foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Layer, Option, Schema } from "effect"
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

/** The open menu's content for a given state. */
const Probe = Html.component({
	name: "MenuProbe",
	props: Schema.Struct({ state: Schema.String }),
	model: Schema.Struct({}),
	message: Schema.String,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		Option.match(
			Arr.findFirst(MENU_STATES, (state) => state.name === h.props.state),
			{
				onNone: () => h.text(""),
				onSome: (state) => h.div.children(...MenuContent(h, state.menu, inputsOf(state))),
			},
		),
})

describe("shell menus parity (Effect UI)", () => {
	Arr.forEach(MENU_STATES, (state) => {
		it(`${state.name}: the Effect UI menu holds it`, async () => {
			const html = await componentHtml(Probe, { state: state.name }, Layer.empty)
			await expect(html).toMatchFileSnapshot(`__parity__/menu-${state.name}.html`)
		})
	})
})
