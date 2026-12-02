// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The sidebar's iPhone app card, held to what the Foldkit shell draws (`shell/ios-app-prompt`):
// `__parity__/ios-prompt-<state>.html`.
import { effectUiHtml, foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Option } from "effect"
import { describe, expect, it } from "vitest"
import { iosAppPrompt, iosPromptUser } from "../../shell/ios-app-prompt"
import type { Message as ShellMessage } from "../../shell/message"
import { init, type ShellClerk } from "../../shell/model"
import { IosAppPrompt } from "./IosAppPrompt"

const clerkFor = (userId: string): ShellClerk => ({
	maybeUserId: Option.some(userId),
	maybeUser: Option.none(),
	maybeOrganization: Option.none(),
	memberships: [],
	customer: undefined,
	customerReadAtMs: 0,
	maybeGrants: Option.none(),
})

interface State {
	readonly name: string
	readonly isMobile: boolean
	readonly clerk: ShellClerk | null
	readonly dismissed: ReadonlyArray<string>
}

const STATES: ReadonlyArray<State> = [
	{ name: "desktop", isMobile: false, clerk: clerkFor("user_a"), dismissed: [] },
	{ name: "mobile", isMobile: true, clerk: clerkFor("user_a"), dismissed: [] },
	{ name: "dismissed", isMobile: false, clerk: clerkFor("user_a"), dismissed: ["user_a"] },
	{ name: "self-hosted", isMobile: false, clerk: null, dismissed: [] },
]

const shellModel = (state: State) =>
	init({
		isMobile: state.isMobile,
		theme: "dark",
		pinnedNamespaces: {},
		dashboardFavorites: [],
		iosPromptDismissedUsers: state.dismissed,
	})

describe("iPhone app prompt baselines (Foldkit)", () => {
	Arr.forEach(STATES, (state) => {
		it(state.name, async () => {
			const html = await foldkitHtml<ShellMessage>((h) =>
				h.div([], iosAppPrompt(h, shellModel(state), state.clerk)),
			)
			await expect(html).toMatchFileSnapshot(`__parity__/ios-prompt-${state.name}.html`)
		})
	})
})

describe("IosAppPrompt (Effect UI) holds the baselines", () => {
	Arr.forEach(STATES, (state) => {
		it(state.name, async () => {
			const userId = Option.getOrNull(iosPromptUser(shellModel(state), state.clerk))
			const html = await effectUiHtml((h) =>
				h.div.children(
					IosAppPrompt(h, { userId, isMobile: state.isMobile, onDismiss: (id) => `dismiss:${id}` }),
				),
			)
			await expect(html).toMatchFileSnapshot(`__parity__/ios-prompt-${state.name}.html`)
		})
	})
})
