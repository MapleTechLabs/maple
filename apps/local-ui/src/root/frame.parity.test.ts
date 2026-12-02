// Local's frame (sidebar, mobile header and sheet, connection screens, stale-data notice), each
// state's HTML held to the baseline the Foldkit root drew (`__parity__/<state>.html`).
import { foldkitHtml } from "@maple/views/parity/render"
import { Option } from "effect"
import { fromString } from "foldkit/url"
import { describe, expect, it } from "vitest"
import { init } from "../main"
import type { Model } from "../model"
import { placeholder } from "../page/registry"
import { view } from "../view"
import { FRAME_STATES, type FrameState } from "./frame-fixtures"

const foldkitModel = (state: FrameState): Model => {
	const url = Option.getOrThrow(fromString(`http://localhost/#${state.hash}`))
	const flags = {
		env: state.env,
		rememberedRange: "1h",
		isSidebarOpen: state.isSidebarOpen,
		isMobile: state.isMobile,
		theme: "dark" as const,
		timeFormat: { locale: "en-US", timeZone: "UTC" },
		hasSavedResults: state.hasCache,
	}
	const model = init(flags, url).model
	return {
		...model,
		isSidebarOpenMobile: state.isSidebarOpenMobile,
		maybeServer: state.server,
		hasIngested: state.hasIngested,
		page: placeholder(""),
	}
}

describe("local frame parity", () => {
	it.each(FRAME_STATES)("$name", async (state) => {
		const html = await foldkitHtml((h) => view(foldkitModel(state), h).body)
		await expect(html).toMatchFileSnapshot(`__parity__/${state.name}.html`)
	})
})
