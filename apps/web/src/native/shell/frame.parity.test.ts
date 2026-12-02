// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The shell frame (sidebar, inset, top bar, page body, update pill and the mobile sheet and open-menu
// layers), held to what the Foldkit shell draws (`shell/view` `frameView`, `sheetLayerView`,
// `menuLayerView`): `__parity__/frame-<state>.html`.
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr } from "effect"
import { withViewInputs } from "foldkit/scene"
import { describe, expect, it } from "vitest"
import type { Message as ShellMessage } from "../../shell/message"
import { frameView, menuLayerView, sheetLayerView } from "../../shell/view"
import { BREADCRUMBS, FRAME_STATES, type FrameState, frameModelOf, pageAttributesOf } from "./frame-fixtures"

const foldkit = (state: FrameState) => {
	const model = frameModelOf(state)
	return foldkitHtml<ShellMessage>((h) => {
		const overlay = { currentPath: state.currentPath, clerk: state.clerk }
		return h.div(
			[],
			[
				withViewInputs(frameView, {
					currentPath: state.currentPath,
					clerk: state.clerk,
					breadcrumbs: BREADCRUMBS,
					page: () =>
						h.main(
							Arr.map(pageAttributesOf(state), ([name, value]) => h.Attribute(name, value)),
							["Page"],
						),
					topbarActions: () => h.div([h.DataAttribute("slot", "page-actions")], []),
				})()(model, h),
				withViewInputs(sheetLayerView, overlay)()(model, h),
				withViewInputs(menuLayerView, overlay)()(model, h),
			],
		)
	})
}

describe("shell frame parity", () => {
	Arr.forEach(FRAME_STATES, (state) => {
		it(`${state.name}: the Foldkit baseline`, async () => {
			await expect(await foldkit(state)).toMatchFileSnapshot(`__parity__/frame-${state.name}.html`)
		})
	})
})
