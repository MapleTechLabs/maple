// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The keyboard shortcuts dialog, held to what the Foldkit shell draws (`shell/palette/shortcuts-view`) on
// each platform: `__parity__/shortcuts-<platform>.html`.
import { Html } from "@effect/ui/html"
import { componentHtml, foldkitHtml } from "@maple/views/parity/render"
import * as FoldkitDialog from "@maple/views/ui/dialog"
import { Array as Arr, Layer, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { Platform } from "../../shell/palette/shortcuts"
import { shortcutsDialogView } from "../../shell/palette/shortcuts-view"
import { SHORTCUTS_DIALOG_ID, ShortcutsDialog } from "./ShortcutsDialog"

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
		it(`${platform}: the Foldkit baseline`, async () => {
			const html = await foldkitHtml<unknown>((h) =>
				shortcutsDialogView(
					h,
					// Settled open: the native dialog draws no entry frame in a static render.
					FoldkitDialog.init(SHORTCUTS_DIALOG_ID, "dialog", { isOpen: true }),
					platform,
					(message) => message,
					"measured",
				),
			)
			await expect(html).toMatchFileSnapshot(`__parity__/shortcuts-${platform}.html`)
		})
		it(`${platform}: the Effect UI dialog holds it`, async () => {
			await expect(await componentHtml(Probe, { platform }, Layer.empty)).toMatchFileSnapshot(
				`__parity__/shortcuts-${platform}.html`,
			)
		})
	})
})
