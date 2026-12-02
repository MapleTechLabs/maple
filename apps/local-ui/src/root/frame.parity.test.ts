// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Local's frame (sidebar, mobile header and sheet, connection screens, stale-data notice), each
// state's HTML held to the baseline the Foldkit root drew (`__parity__/<state>.html`).
// Baselines updated once for one intended difference: the Foldkit root drew two empty toast
// regions first; nothing in Local toasts (no page sends one), so the native frame has none.
import { effectUiHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { parseLocation, parseRoute } from "../route"
import { Frame, type FrameInputs, sectionQuery } from "./frame/Frame"
import { FRAME_STATES, type FrameState } from "./frame-fixtures"

const inputsOf = (state: FrameState): FrameInputs<unknown> => {
	const location = parseLocation(state.hash)
	return {
		route: parseRoute(location.path),
		location,
		linkQuery: sectionQuery(location, "1h"),
		rememberedRange: "1h",
		timeFormat: { locale: "en-US", timeZone: "UTC" },
		env: state.env,
		server: state.server,
		isSidebarOpen: state.isSidebarOpen,
		isMobile: state.isMobile,
		isSidebarOpenMobile: state.isSidebarOpenMobile,
		hasIngested: state.hasIngested,
		hasCache: state.hasCache,
		isConnectOpen: false,
		installMethod: "homebrew",
		onConnectOpenChange: () => "connect",
		onToggleSidebar: "toggle",
		onSelectInstall: () => "install",
		onRetryConnection: "retry",
		onRetryStaleData: "retry-stale",
		onDismissMobileNav: "dismiss",
	}
}

describe("local frame parity", () => {
	it.each(FRAME_STATES)("$name", async (state) => {
		const html = await effectUiHtml((h) => Frame(h, inputsOf(state), h.div))
		await expect(html).toMatchFileSnapshot(`__parity__/${state.name}.html`)
	})
})
