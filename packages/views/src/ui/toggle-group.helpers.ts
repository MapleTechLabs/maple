import { Option, Schema } from "effect"
import { defineMessageUnion } from "@maple/views/data/tagged-union"

// The framework-free part of `./toggle-group`: what Effect UI code takes from it.

export const Message = /* @__PURE__ */ defineMessageUnion({
	ClickedItem: { value: Schema.String, index: Schema.Finite },
	PressedArrowKey: { index: Schema.Finite },
	CompletedFocusItem: {},
})
export type Message = typeof Message.Type

export const arrowTarget = (key: string, index: number, count: number): Option.Option<number> => {
	if (key === "ArrowRight" || key === "ArrowDown") return Option.some((index + 1) % count)
	if (key === "ArrowLeft" || key === "ArrowUp") return Option.some((index - 1 + count) % count)
	if (key === "Home") return Option.some(0)
	if (key === "End") return Option.some(count - 1)
	return Option.none()
}
