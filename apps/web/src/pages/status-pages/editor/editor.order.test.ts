// Components under Settings > Monitors: their order, grips and rows, as the Foldkit scene tests drove them.
import { Component } from "effect/ui"
import { Locator } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect } from "effect"
import { describe, expect, it } from "vitest"

import { component, componentId, statusPage } from "../model/shared/test-pages"

import { FocusEditorElement, RefreshEditorReads } from "./commands-local"
import { ReorderEditorComponents, SaveEditorComponent } from "./commands-writes"
import { componentGripId } from "./components"
import { drawn, entered, type Fixture, pendingNames, role, run, text } from "./editor-test-kit"
import { EditorMessage as Msg } from "./messages"

const MONITORS = { tab: "settings", section: "monitors" } as const

type Drawn = Effect.Success<ReturnType<typeof drawn>>

/** The rows' grips, top to bottom. */
const gripOrder = (s: Drawn): ReadonlyArray<string> =>
	Arr.flatMap(s.all(Locator.attr("aria-label", /^Reorder /u)), (node) => {
		const label = node.attrs?.["aria-label"]
		return label === undefined ? [] : [label]
	})

/** Settings > Monitors with one component open. */
const selected = (n: number, fixture: Fixture = {}) =>
	entered({ ...MONITORS, ...fixture }).send(Msg.ClickedComponent({ componentId: componentId(n) }))

describe("components under Settings > Monitors: the order", () => {
	it("an unsaved order saves with the open component's edits, each write on its own", () => {
		const s = selected(2)
			.send(Msg.DroppedComponent({ componentId: componentId(2), index: 0 }))
			.send(Msg.ChangedComponentField({ field: "name", value: "Payments" }))
		const both = s.model
		s.send(Msg.ClickedSaveMonitors())
		const writes = Arr.filter(s.pending, (p) =>
			["statusPageEditor/Reorder", "statusPageEditor/SaveComponent"].includes(p.command.name),
		)
		expect(Arr.map(writes, (p) => p.command)).toMatchObject([
			{
				name: "statusPageEditor/Reorder",
				args: { componentIds: [componentId(2), componentId(1), componentId(3)] },
			},
			{
				name: "statusPageEditor/SaveComponent",
				args: { componentId: componentId(2), payload: { name: "Payments" } },
			},
		])
		// The component lands; the order is refused and stays pending with why.
		s.resolve(
			SaveEditorComponent,
			Msg.SucceededSaveComponent({ component: component(2, { name: "Payments" }) }),
		)
		s.resolve(
			ReorderEditorComponents,
			Msg.FailedReorder({ failure: toLoadFailure(new Error("refused")) }),
		)
		const settled = s.model
		// Save tries the order again, alone.
		s.send(Msg.ClickedSaveMonitors())
		expect(Arr.filter(pendingNames(s), (name) => name === "statusPageEditor/SaveComponent")).toEqual([])
		expect(pendingNames(s)).toContain("statusPageEditor/Reorder")
		return expect(
			run(
				Effect.gen(function* () {
					const first = yield* drawn(both, MONITORS)
					first.expect(text("New order, Component 2")).toExist()
					const after = yield* drawn(settled, MONITORS)
					after.expect(text("Couldn't save the order")).toExist()
					after.expect(text("New order")).toExist()
					expect(gripOrder(after)).toEqual([
						"Reorder Payments",
						"Reorder Component 1",
						"Reorder Component 3",
					])
				}),
			),
		).resolves.toBeUndefined()
	})

	it("ArrowDown on a grip moves its row one slot and keeps focus on that grip; Save sends the order", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered(MONITORS).model, MONITORS)
					s.keydown(role("button", { name: "Reorder Component 1" }), "ArrowDown")
					s.expectExact(FocusEditorElement.make({ id: componentGripId(componentId(1)) }))
					expect(gripOrder(s)).toEqual([
						"Reorder Component 2",
						"Reorder Component 1",
						"Reorder Component 3",
					])
					s.resolve(FocusEditorElement, Component.noop)
					s.click(role("button", { name: "Save" }))
					s.expectExact(
						ReorderEditorComponents.make({
							pageId: statusPage().id,
							componentIds: [componentId(2), componentId(1), componentId(3)],
						}),
					)
					s.resolve(ReorderEditorComponents, Msg.SucceededReorder())
					s.resolve(RefreshEditorReads, Component.noop)
					// The saved order reads back as shown.
					expect(gripOrder(s)).toEqual([
						"Reorder Component 2",
						"Reorder Component 1",
						"Reorder Component 3",
					])
					s.expect(text("Unsaved changes")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())
})
