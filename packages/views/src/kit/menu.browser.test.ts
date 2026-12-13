// @effect-diagnostics experimentalApiUsage:off
import { abs } from "@maple/math"
import { UiSchema } from "effect/ui"
import { BrowserHost, Html } from "effect/ui/html"
import { Effect, Schema } from "effect"
import { describe, expect, test } from "vitest"
import { ContextMenu } from "./ContextMenu"
import { ContextMenuView } from "./ContextMenuView"
import { Menu } from "./Menu"
import { type MenuEntry, MenuView } from "./MenuView"

const HostMessage = UiSchema.TaggedEnum({ Picked: { value: Schema.String } })
type HostMessage = typeof HostMessage.Type

const ENTRIES: ReadonlyArray<MenuEntry<HostMessage>> = [
	{ _tag: "Item", value: "edit", label: "Edit" },
	{ _tag: "Item", value: "export", label: "Export" },
	{ _tag: "Item", value: "delete", label: "Delete" },
	{
		_tag: "Item",
		value: "archive",
		label: "Archive",
		isDisabled: true,
		tooltip: { content: ["Needs admin"] },
	},
]

/** A page with one menu, its trigger lower down, and the last pick shown. */
const Host = Html.component({
	name: "MenuHost",
	model: Schema.Struct({ picked: Schema.String }),
	message: HostMessage,
}).make({
	init: () => ({ picked: "" }),
	update: ($, { value }) => $.evolve({ picked: value }),
	view: (h, model) =>
		h.div.attr("style", "padding: 120px 40px").children(
			Menu(h, {
				props: { id: "bm" },
				onEmit: (event) =>
					event._tag === "ChangedOpen" ? undefined : HostMessage.Picked({ value: event.value }),
				view: (menu) =>
					MenuView(h, menu, {
						entries: ENTRIES,
						toView: ({ trigger, withTrigger }) =>
							h.span.children(
								withTrigger(trigger(h.button.attr("type", "button").children("Actions"))),
							),
					}),
			}),
			h.output.children(model.picked),
		),
})

const frame = Effect.promise(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))

/** Waits a frame at a time until `check` holds, for up to about two seconds. */
const waitFor = (check: () => boolean, label: string, framesLeft = 120): Effect.Effect<void> =>
	check()
		? Effect.void
		: framesLeft === 0
			? Effect.die(`timed out waiting for ${label}`)
			: Effect.andThen(
					frame,
					Effect.suspend(() => waitFor(check, label, framesLeft - 1)),
				)

const press = (key: string) =>
	(document.activeElement ?? document.body).dispatchEvent(
		new KeyboardEvent("keydown", { key, bubbles: true }),
	)

const byId = (id: string) => document.getElementById(id)

describe("menu in a browser", () => {
	test("opens in the top layer under its trigger, moves real focus, picks, and gives focus back", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const container = document.createElement("div")
					document.body.append(container)
					yield* BrowserHost.mountEffect(Host, {}, container)
					const trigger = container.querySelector("button")
					trigger?.focus()
					trigger?.click()
					yield* waitFor(
						() => byId("bm-popup") !== null && document.activeElement === byId("bm-popup"),
						"focus on the popup",
					)
					const portal = byId("bm-portal")
					// The portal stays where the view drew it, raised above the page.
					expect(container.contains(portal)).toBe(true)
					expect(portal?.matches(":popover-open")).toBe(true)
					const isBelow = () =>
						(byId("bm-popup")?.getBoundingClientRect().top ?? 0) >=
						(trigger?.getBoundingClientRect().bottom ?? 0)
					yield* waitFor(isBelow, "placement below the trigger")
					press("ArrowDown")
					yield* waitFor(
						() => document.activeElement?.id === "bm-item-0",
						"focus on the first item",
					)
					expect(byId("bm-item-0")?.hasAttribute("data-highlighted")).toBe(true)
					press("e")
					yield* waitFor(() => document.activeElement?.id === "bm-item-1", "typeahead focus")
					press("Enter")
					yield* waitFor(() => byId("bm-portal") === null, "the portal to go")
					expect(container.querySelector("output")?.textContent).toBe("export")
					expect(document.activeElement).toBe(trigger)
					// Escape from a reopened menu hands focus back too.
					trigger?.click()
					yield* waitFor(
						() => byId("bm-popup") !== null && document.activeElement === byId("bm-popup"),
						"reopened",
					)
					press("Escape")
					yield* waitFor(() => byId("bm-portal") === null, "closed by Escape")
					expect(document.activeElement).toBe(trigger)
					container.remove()
				}),
			),
		))
})

describe("a disabled menu item's tooltip in a browser", () => {
	test("resting the pointer on the item opens the Tooltip in the top layer; leaving closes it", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const container = document.createElement("div")
					document.body.append(container)
					yield* BrowserHost.mountEffect(Host, {}, container)
					container.querySelector("button")?.click()
					yield* waitFor(() => byId("bm-item-3-tooltip") !== null, "the menu to open")
					const wrapper = byId("bm-item-3-tooltip")
					wrapper?.dispatchEvent(new PointerEvent("pointerenter"))
					// Base UI's 600 ms rest, then the popup.
					yield* waitFor(() => byId("bm-item-tooltip-popup") !== null, "the tooltip", 180)
					expect(byId("bm-item-tooltip-popup")?.textContent).toBe("Needs admin")
					expect(wrapper?.contains(byId("bm-item-tooltip-portal"))).toBe(true)
					expect(byId("bm-item-tooltip-portal")?.matches(":popover-open")).toBe(true)
					expect(wrapper?.hasAttribute("data-popup-open")).toBe(true)
					wrapper?.dispatchEvent(new PointerEvent("pointerleave"))
					yield* waitFor(() => byId("bm-item-tooltip-popup") === null, "the tooltip to close")
					container.remove()
				}),
			),
		))
})

/** A page with a context menu area. */
const ContextHost = Html.component({
	name: "ContextMenuHost",
	model: Schema.Struct({ picked: Schema.String }),
	message: HostMessage,
}).make({
	init: () => ({ picked: "" }),
	update: ($, { value }) => $.evolve({ picked: value }),
	view: (h, model) =>
		h.div.children(
			ContextMenu(h, {
				props: { id: "cx" },
				onEmit: (event) => HostMessage.Picked({ value: String(event.index) }),
				view: (contextMenu) =>
					ContextMenuView(h, contextMenu, {
						entries: [
							{ _tag: "Item", label: "Filter" },
							{ _tag: "Item", label: "Hide" },
						],
						triggerClassName: "block h-40 w-80",
						triggerContent: ["Right-click here"],
					}),
			}),
			h.output.children(model.picked),
		),
})

describe("context menu in a browser", () => {
	test("opens at the pointer in the top layer, takes focus, picks by keyboard and closes", () =>
		Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const container = document.createElement("div")
					document.body.append(container)
					yield* BrowserHost.mountEffect(ContextHost, {}, container)
					const area = container.querySelector("[data-slot=context-menu-trigger]")
					area?.dispatchEvent(
						new MouseEvent("contextmenu", {
							bubbles: true,
							cancelable: true,
							clientX: 60,
							clientY: 50,
							button: 2,
						}),
					)
					yield* waitFor(
						() => byId("cx-popup") !== null && document.activeElement === byId("cx-popup"),
						"focus on the popup",
					)
					expect(byId("cx-portal")?.matches(":popover-open")).toBe(true)
					const isAtPointer = () => {
						const box = byId("cx-popup")?.getBoundingClientRect()
						return box !== undefined && abs(box.left - 60) <= 8 && abs(box.top - 50) <= 8
					}
					yield* waitFor(isAtPointer, "placement at the pointer")
					press("ArrowDown")
					press("ArrowDown")
					yield* waitFor(
						() => document.activeElement?.id === "cx-item-1",
						"focus on the second item",
					)
					press("Enter")
					yield* waitFor(() => byId("cx-portal") === null, "the portal to go")
					expect(container.querySelector("output")?.textContent).toBe("1")
					container.remove()
				}),
			),
		))
})
