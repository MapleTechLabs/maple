// @effect-diagnostics experimentalApiUsage:off
import { Mount } from "@effect/ui"
import { BrowserHost, Html } from "@effect/ui/html"
import { Effect, Fiber, Layer, Schema, Stream } from "effect"
import { afterEach, describe, expect, test, vi } from "vitest"
import { liftPlacedToTopLayer } from "../ui/overlay/top-layer"
import { Dialog } from "./Dialog"
import { DialogHeader, DialogPortal, DialogTitle } from "./DialogView"

// A suggestion list inside an open dialog, in Chromium on the real browser host: the list is
// lifted out of the transformed popup to the top layer and placed under its field, as the where
// editor's list is. Lifted as a portal root (`liftToTopLayer`), it drew as a 0x0 box at the
// viewport's left edge, outside the dialog.

const GAP = 4

/** The list's coordinates from its field, as the where editor's `listboxStyle` sets them. */
const placeUnder = (list: HTMLElement) => {
	const field = document.getElementById("field")
	if (field === null) return
	const rect = field.getBoundingClientRect()
	list.style.setProperty("left", `${rect.left}px`)
	list.style.setProperty("right", "auto")
	list.style.setProperty("top", `${rect.bottom + GAP}px`)
	list.style.setProperty("bottom", "auto")
	list.style.setProperty("width", `${rect.width}px`)
	list.style.setProperty("max-height", "208px")
}

const LiftList = Mount.makeStream("LiftTestList", {}, (list: HTMLElement) =>
	Stream.unwrap(
		Effect.as(
			liftPlacedToTopLayer(list, () => placeUnder(list)),
			Stream.never,
		),
	),
)

// The popup is transformed, as the dialog's entry animation leaves it: a fixed child inside it
// would be placed from the popup, not the viewport.
const CSS = `
[data-slot="dialog-popup"] { position: fixed; left: 300px; top: 120px; width: 600px; transform: scale(0.98); }
#field { display: block; width: 560px; height: 160px; }
* { box-sizing: border-box; }
.list { position: fixed; overflow: auto; background: white; border: 1px solid black; }
`

const Host = Html.component({ name: "LiftedListHost", model: Schema.Struct({}), message: Schema.Never }).make(
	{
		init: () => ({}),
		update: ($) => $.model,
		view: (h) =>
			Dialog(h, {
				props: { id: "advanced", kind: "dialog", open: true, hasTrigger: false },
				onEmit: { RequestedOpen: () => undefined, RequestedClose: () => undefined },
				view: (dialog) =>
					DialogPortal(h, dialog)?.children(
						DialogHeader(h, "dialog").children(
							DialogTitle(h, "dialog", "advanced").children("Advanced filter"),
						),
						h.textarea.attrs({ id: "field", "aria-label": "Where clause" }),
						h.div
							.attrs({
								id: "list",
								role: "listbox",
								"aria-label": "Suggestions",
								class: "list",
							})
							.onMount(LiftList())
							.children(h.div.attrs({ role: "option" }).children("service.name")),
					) ?? h.text(""),
			}),
	},
)

const launched: Array<Fiber.Fiber<unknown, unknown>> = []

afterEach(async () => {
	await Effect.runPromise(Effect.forEach(launched.splice(0), Fiber.interrupt, { discard: true }))
	document.body.replaceChildren()
	document.head.querySelectorAll("style").forEach((style) => style.remove())
})

const rectOf = (id: string) => document.getElementById(id)?.getBoundingClientRect()

describe("a suggestion list lifted out of a dialog", () => {
	test("sits under its field, as wide as it, inside the dialog, above the page", async () => {
		const style = document.createElement("style")
		style.textContent = CSS
		document.head.append(style)
		const root = document.createElement("div")
		document.body.append(root)
		launched.push(Effect.runFork(Layer.launch(BrowserHost.mount(Host, {}, root, { head: false }))))
		await vi.waitFor(() => expect(document.getElementById("list")?.matches(":popover-open")).toBe(true))
		await vi.waitFor(() => {
			const field = rectOf("field")
			const list = rectOf("list")
			const popup = document.querySelector('[data-slot="dialog-popup"]')?.getBoundingClientRect()
			expect(field).toBeDefined()
			expect(list?.left).toBeCloseTo(field?.left ?? Number.NaN, 0)
			expect(list?.top).toBeCloseTo((field?.bottom ?? Number.NaN) + GAP, 0)
			expect(list?.width).toBeCloseTo(field?.width ?? Number.NaN, 0)
			expect(list?.height).toBeGreaterThan(0)
			expect(list?.left).toBeGreaterThanOrEqual(popup?.left ?? Number.NaN)
			expect(list?.right).toBeLessThanOrEqual(popup?.right ?? Number.NaN)
		})
	})
})
