// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The shell's open-menu content (user, support, the self-hosted namespace list, a rail section), held to
// what the Foldkit shell draws (`shell/view-menus` `menuContent`): `__parity__/menu-<state>.html`.
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import type { Message as ShellMessage } from "../../shell/message"
import { menuContent } from "../../shell/view-menus"
import { MENU_STATES, modelOf } from "./menus-fixtures"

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
