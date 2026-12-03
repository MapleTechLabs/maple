import { Effect, Fiber, Stream } from "effect"
import { describe, expect, test } from "vitest"
import { Message, resizeDrags } from "../ui/resizable.helpers"

/** A 200px-wide group: panel, handle, panel; and a nested group's handle that is not its own. */
const setUp = () => {
	const group = document.createElement("div")
	group.style.cssText = "position:fixed;left:0;top:0;width:200px;height:100px;display:flex"
	group.innerHTML = `<div></div><div data-separator="inactive" id="own"></div><div><div data-separator="inactive" id="nested"></div></div>`
	document.body.append(group)
	const at = (id: string) => group.querySelector(`#${id}`) ?? group
	return { group, own: at("own"), nested: at("nested") }
}

const pointer = (type: string, clientX: number) =>
	new PointerEvent(type, { clientX, clientY: 10, bubbles: true, cancelable: true, pointerId: 1 })

describe("resize drags in a browser", () => {
	test("a press on the group's own handle, a move and a release report the drag in percent of the group", () =>
		Effect.runPromise(
			Effect.gen(function* () {
				const { group, own, nested } = setUp()
				const fiber = yield* Effect.forkChild(
					Stream.runCollect(Stream.take(resizeDrags(group, "horizontal"), 3)),
				)
				yield* Effect.sleep(10)
				// A nested group's handle starts no drag here, and a move without a press reports nothing.
				nested.dispatchEvent(pointer("pointerdown", 20))
				document.dispatchEvent(pointer("pointermove", 30))
				const press = pointer("pointerdown", 50)
				own.dispatchEvent(press)
				document.dispatchEvent(pointer("pointermove", 100))
				document.dispatchEvent(pointer("pointerup", 100))
				const messages = yield* Fiber.join(fiber)
				group.remove()
				expect(press.defaultPrevented).toBe(true)
				expect(messages).toEqual([
					Message.StartedDrag({ handleIndex: 0 }),
					Message.Dragged({ deltaPercent: 25 }),
					Message.EndedDrag(),
				])
			}),
		))
})
