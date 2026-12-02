// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The keyboard shortcuts dialog, held to what the Foldkit shell draws (`shell/palette/shortcuts-view`) on
// each platform: `__parity__/shortcuts-<platform>.html`.
import { Html } from "@effect/ui/html"
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr, Layer, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { Platform } from "../../shell/palette/shortcuts"
import { ShortcutsDialog } from "./ShortcutsDialog"

const PLATFORMS: ReadonlyArray<Platform> = ["mac", "windows"]

const Probe = Html.component({
	name: "ShortcutsProbe",
	props: Schema.Struct({ platform: Platform }),
	model: Schema.Struct({}),
	message: Schema.String,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) => ShortcutsDialog(h, { open: true, platform: h.props.platform, onClose: "close" }),
})

describe("shortcuts dialog parity", () => {
	Arr.forEach(PLATFORMS, (platform) => {
		it(`${platform}: the Effect UI dialog holds it`, async () => {
			await expect(await componentHtml(Probe, { platform }, Layer.empty)).toMatchFileSnapshot(
				`__parity__/shortcuts-${platform}.html`,
			)
		})
	})
})
