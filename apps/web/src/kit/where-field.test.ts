import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"

import { Effect, type Scope } from "effect"
import { expect, it } from "vitest"
import {
	FollowWhereCaret,
	PlaceWhereCaret,
	TrackWhereCaret,
	WhereFieldEvents,
	WhereFieldMessage,
	WhereFieldNoDeps,
	type WhereFieldProps,
} from "./WhereField"

const ANCHOR = { left: 12, top: 100, bottom: 132, width: 400, viewportHeight: 900 }
const TEXTAREA = "min-h-16 font-mono text-xs"

const BASE = {
	id: "where",
	ariaLabel: "Where clause",
	placeholder: 'service.name = "checkout"',
	textareaClassName: TEXTAREA,
}

const PROPS: WhereFieldProps = {
	...BASE,
	value: "service.name = ",
	dataSource: "traces",
	values: { services: ["checkout", "payments"] },
	lookups: { attr: null, resource: null },
}

/** Runs a scene in its own scope; its steps throw on a failed check, so a resolved run is a passed one. */
const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const textarea = HtmlLocator.role("textbox", { name: "Where clause" })
const listbox = HtmlLocator.role("listbox", { name: "Where clause suggestions" })
/** A row by its label; the kind eyebrow follows it in the accessible name. */
const option = (label: string) => HtmlLocator.role("option", { name: `${label}value` })

/** The field focused with the caret at the end of `text`, as the textarea reports it. */
const focusedAt = (text: string) =>
	WhereFieldMessage.FocusedEditor({ cursor: text.length, anchor: ANCHOR, text })

it("where field scene", async () => {
	// focus opens the services; ArrowDown and Enter apply the second, caret placed after it
	await expectSteps(
		Effect.gen(function* () {
			const s = yield* HtmlScene.make(WhereFieldNoDeps, PROPS)
			s.expectMount(TrackWhereCaret({}))
				.mounted(TrackWhereCaret, focusedAt(PROPS.value))
				.expect(listbox)
				.toExist()
				.expect(option("checkout"))
				.toHaveAttribute("aria-selected", "true")
				.expect(textarea)
				.toHaveAttribute("aria-expanded", "true")
				.expectMount(FollowWhereCaret({ textareaId: "where", isPortaled: false, anchor: ANCHOR }))
				.keydown(textarea, "ArrowDown")
				.expectDefaultPrevented()
				.expect(option("payments"))
				.toHaveAttribute("aria-selected", "true")
				.keydown(textarea, "Enter")
				.emitted(WhereFieldEvents.RequestedExpression({ expression: 'service.name = "payments" ' }))
				.resolve(
					PlaceWhereCaret.make({
						id: "where",
						value: 'service.name = "payments" ',
						cursor: 26,
					}),
					undefined,
				)
		}),
	)

	// Escape dismisses the list and its keyup does not reopen it; Enter then asks the owner to apply
	await expectSteps(
		Effect.gen(function* () {
			const s = yield* HtmlScene.make(WhereFieldNoDeps, PROPS)
			s.expectMount(TrackWhereCaret({}))
				.mounted(TrackWhereCaret, focusedAt(PROPS.value))
				.expectMount(FollowWhereCaret({ textareaId: "where", isPortaled: false, anchor: ANCHOR }))
				.keydown(textarea, "Escape")
				.expect(listbox)
				.toBeAbsent()
				.mounted(
					TrackWhereCaret,
					WhereFieldMessage.MovedCaret({
						cursor: PROPS.value.length,
						anchor: ANCHOR,
						text: PROPS.value,
						keyUp: "Escape",
					}),
				)
				.expect(listbox)
				.toBeAbsent()
				.keydown(textarea, "Enter")
				.expectDefaultPrevented()
				.expectNone()
				.emitted(WhereFieldEvents.PressedEnterWithoutList())
		}),
	)

	// an empty field stays closed on focus and on the keyup that brought it, and opens on Ctrl+Space
	await expectSteps(
		Effect.gen(function* () {
			const moved = (keyUp: string) =>
				WhereFieldMessage.MovedCaret({ cursor: 0, anchor: ANCHOR, text: "", keyUp })
			const s = yield* HtmlScene.make(WhereFieldNoDeps, { ...PROPS, value: "" })
			s.expectMount(TrackWhereCaret({}))
				.mounted(TrackWhereCaret, focusedAt(""))
				.expect(listbox)
				.toBeAbsent()
				.mounted(TrackWhereCaret, moved("Enter"))
				.expect(listbox)
				.toBeAbsent()
				.mounted(TrackWhereCaret, moved(" "))
				.expect(listbox)
				.toExist()
				.expectMount(FollowWhereCaret({ textareaId: "where", isPortaled: false, anchor: ANCHOR }))
			const arrows = yield* HtmlScene.make(WhereFieldNoDeps, { ...PROPS, value: "" })
			arrows
				.expectMount(TrackWhereCaret({}))
				.mounted(TrackWhereCaret, focusedAt(""))
				.mounted(TrackWhereCaret, moved("ArrowDown"))
				.expect(listbox)
				.toExist()
				.expectMount(FollowWhereCaret({ textareaId: "where", isPortaled: false, anchor: ANCHOR }))
		}),
	)

	// a caret in an attribute's value reads its values through the field's lookup, only with one
	await expectSteps(
		Effect.gen(function* () {
			const value = "attr.http.route = "
			const window = { startTime: "2026-10-01 11:00:00", endTime: "2026-10-01 12:00:00" }
			const s = yield* HtmlScene.make(WhereFieldNoDeps, {
				...PROPS,
				value,
				lookups: { attr: { _tag: "Span", ...window }, resource: null },
			})
			s.expectMount(TrackWhereCaret({}))
				.mounted(TrackWhereCaret, focusedAt(value))
				.loaded("attrValues", ["/cart", "/checkout"])
				.expectMount(FollowWhereCaret({ textareaId: "where", isPortaled: false, anchor: ANCHOR }))
				.expect(option("/cart"))
				.toExist()
				.check((current) =>
					expect(current.queryInfo()).toContainEqual(
						expect.objectContaining({
							name: "attrValues",
							args: { request: { _tag: "Span", ...window, attributeKey: "http.route" } },
						}),
					),
				)
			// The resource lookup is absent, so its query never runs.
			expect(() => s.loaded("resourceValues", ["x"])).toThrow()
		}),
	)
})
