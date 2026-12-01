// @effect-diagnostics experimentalApiUsage:off
import { inertHtml as ih } from "foldkit/html"
import { describe, expect, it } from "vitest"
import { effectUiHtml, firstDifference, foldkitHtml } from "../parity/render"
import { init, Message, update, view } from "../ui/resizable"
import { Resizable } from "./Resizable"

const states = [
	init("split", "horizontal", [40, 60]),
	init("stack", "vertical", [20, 30, 50]),
	update(init("split", "horizontal", [40, 60]), Message.StartedDrag({ handleIndex: 0 })).model,
	update(init("split", "horizontal", [40, 60]), Message.FocusedHandle({ handleIndex: 0 })).model,
	init("single", "horizontal", [100]),
]

describe("resizable parity", () => {
	it("each orientation, drag and focus state, with and without grips", async () => {
		for (const model of states) {
			const count = model.layout.length
			const withHandle = Array.from({ length: count - 1 }, (_, index) => index % 2 === 0)
			const want = await foldkitHtml<Message>((h) =>
				view(
					model,
					{
						withHandle,
						className: "rounded-md border",
						toPanels: () =>
							Array.from({ length: count }, (_, index) => [ih.div([], [`Panel ${index}`])]),
					},
					h,
				),
			)
			const got = await effectUiHtml((h) =>
				Resizable(
					h,
					{ model, onMessage: (message) => message, withHandle, className: "rounded-md border" },
					Array.from({ length: count }, (_, index) => [h.div.children(`Panel ${index}`)]),
				),
			)
			expect(firstDifference(want, got)).toBeNull()
		}
	})
})
