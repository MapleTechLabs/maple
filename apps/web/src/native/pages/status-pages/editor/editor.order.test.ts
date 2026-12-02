// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Components under Settings > Monitors: their order, grips and rows, as the Foldkit scene tests drove them.
import { Component } from "@effect/ui"
import { Locator } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, Order, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { groupedOrder } from "../../../../page/status-pages/shared/component-order"
import { component, componentId, statusPage } from "../../../../page/status-pages/shared/test-pages"
import { MEMBER } from "../editor-states"
import { FocusEditorElement, RefreshEditorReads } from "./commands-local"
import { ReorderEditorComponents, SaveEditorComponent } from "./commands-writes"
import { componentGripId } from "./components"
import { drawn, entered, type Fixture, pendingNames, propsOf, role, run, text } from "./editor-test-kit"
import { EditorMessage as Msg } from "./messages"
import { canvasDocument } from "./view-canvas"

const MONITORS = { tab: "settings", section: "monitors" } as const

type Drawn = Effect.Success<ReturnType<typeof drawn>>

/** The rows' grips, top to bottom. */
const gripOrder = (s: Drawn): ReadonlyArray<string> =>
	Arr.flatMap(s.all(Locator.attr("aria-label", /^Reorder /u)), (node) => {
		const label = node.attrs?.["aria-label"]
		return label === undefined ? [] : [label]
	})

/** The `srcdoc` of the preview frame titled `title`; "" without one. */
const srcdocOf = (s: Drawn, title: string): string =>
	Arr.head(s.all(Locator.attr("frame-title", title))).pipe(
		Option.flatMap((node) => Option.fromNullishOr(node.attrs?.srcdoc)),
		Option.getOrElse(() => ""),
	)

/** Settings > Monitors with one component open. */
const selected = (n: number, fixture: Fixture = {}) =>
	entered({ ...MONITORS, ...fixture }).send(Msg.ClickedComponent({ componentId: componentId(n) }))

const ctxOf = (s: ReturnType<typeof entered>) => ({
	model: s.model,
	props: propsOf(MONITORS),
	queries: s.queries,
})

describe("components under Settings > Monitors: the order", () => {
	it("a drop moves the row at once and sends nothing until Save, which sends the whole order once", () => {
		const s = entered(MONITORS)
		const before = s.pending.length
		s.send(Msg.DroppedComponent({ componentId: componentId(1), index: 2 }))
		expect(s.pending.length).toBe(before)
		const dropped = s.model
		s.send(Msg.ClickedSaveMonitors())
		const saving = Arr.findLast(s.pending, (p) => p.command.name === "statusPageEditor/Reorder")
		expect(Option.map(saving, (p) => p.command.args)).toEqual(
			Option.some({
				pageId: statusPage().id,
				componentIds: [componentId(2), componentId(3), componentId(1)],
			}),
		)
		// One order save at a time: a drop while it is in flight moves nothing.
		const pendingOrder = s.model.pendingOrder
		s.keepPending(ReorderEditorComponents).send(
			Msg.DroppedComponent({ componentId: componentId(2), index: 0 }),
		)
		expect(s.model.pendingOrder).toEqual(pendingOrder)
		s.resolve(ReorderEditorComponents, Msg.SucceededReorder())
		expect(pendingNames(s)).toContain("statusPageEditor/Refresh")
		return expect(
			run(
				Effect.gen(function* () {
					const first = yield* drawn(dropped, MONITORS)
					expect(gripOrder(first)).toEqual([
						"Reorder Component 2",
						"Reorder Component 3",
						"Reorder Component 1",
					])
					first.expect(text("Unsaved changes")).toExist()
					first.expect(text("New order")).toExist()
					// Kept as saved until the read brings the server's order.
					const done = yield* drawn(s.model, MONITORS)
					expect(gripOrder(done)).toEqual([
						"Reorder Component 2",
						"Reorder Component 3",
						"Reorder Component 1",
					])
					done.expect(text("Unsaved changes")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a drop on the slot it came from, past the end it is already at, or back where it was saved leaves nothing to save", () => {
		const model = entered(MONITORS).model
		expect(
			entered(MONITORS).send(Msg.DroppedComponent({ componentId: componentId(2), index: 1 })).model,
		).toEqual(model)
		expect(
			entered(MONITORS).send(Msg.DroppedComponent({ componentId: componentId(3), index: 9 })).model,
		).toEqual(model)
		const back = entered(MONITORS)
			.send(Msg.DroppedComponent({ componentId: componentId(1), index: 2 }))
			.send(Msg.DroppedComponent({ componentId: componentId(1), index: 0 }))
		const before = back.pending.length
		back.send(Msg.ClickedSaveMonitors())
		expect(back.pending.length).toBe(before)
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(back.model, MONITORS)
					s.expect(text("Unsaved changes")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Discard puts the saved order back", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered(MONITORS).model, MONITORS)
					s.keydown(role("button", { name: "Reorder Component 1" }), "ArrowDown")
					s.resolve(FocusEditorElement, Component.noop)
					s.click(role("button", { name: "Discard" }))
					s.expectNone()
					expect(gripOrder(s)).toEqual([
						"Reorder Component 1",
						"Reorder Component 2",
						"Reorder Component 3",
					])
					s.expect(text("Unsaved changes")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("the page preview follows the unsaved order; the live page keeps the saved one", () => {
		const dropped = entered(MONITORS).send(
			Msg.DroppedComponent({ componentId: componentId(3), index: 0 }),
		)
		/** The components' names in the order a document first mentions them. */
		const namesIn = (document: string) =>
			Arr.sortBy(
				Order.mapInput(Order.Number, (name: string) =>
					Option.getOrElse(Str.indexOf(name)(document), () => -1),
				),
			)(["Component 1", "Component 2", "Component 3"])
		expect(namesIn(canvasDocument(ctxOf(dropped), statusPage()))).toEqual([
			"Component 1",
			"Component 2",
			"Component 3",
		])
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(dropped.model, MONITORS)
					expect(namesIn(srcdocOf(s, "Acme Status with these settings"))).toEqual([
						"Component 3",
						"Component 1",
						"Component 2",
					])
				}),
			),
		).resolves.toBeUndefined()
	})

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

	it("an unsaved order belongs to no row: opening another one or leaving Monitors keeps it without asking", () => {
		const s = selected(1)
			.send(Msg.DroppedComponent({ componentId: componentId(3), index: 0 }))
			.send(Msg.ClickedComponent({ componentId: componentId(2) }))
		expect(s.model.isDiscardOpen).toBe(false)
		expect(s.model.panel).toEqual({ _tag: "Component", componentId: componentId(2) })
		s.props(propsOf({})).send(Msg.ReadLocation({ tab: "page", section: "basic" }))
		s.props(propsOf(MONITORS)).send(Msg.ReadLocation({ tab: "settings", section: "monitors" }))
		return expect(
			run(
				Effect.gen(function* () {
					const back = yield* drawn(s.model, MONITORS)
					back.expect(text("New order")).toExist()
					expect(gripOrder(back)[0]).toBe("Reorder Component 3")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("each row's grip says what it reorders and how; a member sees it locked", () =>
		expect(
			run(
				Effect.gen(function* () {
					const admin = yield* drawn(entered(MONITORS).model, MONITORS)
					admin
						.expect(role("button", { name: "Reorder Component 1" }))
						.toHaveAttribute("aria-describedby", "status-page-reorder-hint")
					admin
						.expect(
							text("Drag, or press the up and down arrow keys, to move it within its group."),
						)
						.toExist()
					const member = yield* drawn(entered({ ...MONITORS, grants: MEMBER }).model, {
						...MONITORS,
						grants: MEMBER,
					})
					member.expect(text("Component 1")).toExist()
					member.expect(role("button", { name: "Reorder Component 1" })).toBeDisabled()
					member
						.expect(role("button", { name: "Reorder Component 1" }))
						.toHaveAttribute("aria-describedby", false)
				}),
			),
		).resolves.toBeUndefined())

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

	it("the first row's grip cannot go up and the last's cannot go down", () => {
		const fixture = { ...MONITORS, components: [component(1), component(2)] }
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered(fixture).model, fixture)
					s.keydown(role("button", { name: "Reorder Component 1" }), "ArrowUp")
					s.expectNone()
					s.keydown(role("button", { name: "Reorder Component 2" }), "ArrowDown")
					s.expectNone()
					expect(gripOrder(s)).toEqual(["Reorder Component 1", "Reorder Component 2"])
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a component opens in its row with its fields, and a second click closes it", () => {
		const target = component(2, { name: "API", group: "Core", manual_status: "degraded" })
		const fixture = { ...MONITORS, components: [component(1), target] }
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered(fixture).model, fixture)
					s.click(role("button", { name: /^API/u }))
					s.expect(role("button", { name: /^API/u })).toHaveAttribute("aria-expanded", "true")
					s.expect(role("textbox", { name: "Shown as" })).toHaveValue("API")
					s.expect(role("combobox", { name: "Group: Core" })).toExist()
					s.expect(text("Degraded, set under Override status.")).toExist()
					s.click(role("button", { name: /^API/u }))
					s.resolve(FocusEditorElement, Component.noop)
					s.expect(role("textbox", { name: "Shown as" })).toBeAbsent()
					s.expect(role("button", { name: /^API/u })).toHaveAttribute("aria-expanded", "false")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("groups list where their first member is, as on the public page, ungrouped ones too", () => {
		// The page opens on an ungrouped component, so "No group" leads.
		const rows = [
			component(1),
			component(2, { group: "Core" }),
			component(3),
			component(4, { group: "Core" }),
		]
		expect(Arr.map(groupedOrder(rows), (row) => row.id)).toEqual([
			componentId(1),
			componentId(3),
			componentId(2),
			componentId(4),
		])
		const fixture = { ...MONITORS, components: rows }
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered(fixture).model, fixture)
					expect(s.all(role("list")).length).toBe(2)
					s.expect(role("list", { name: "No group" })).toExist()
					// Each group's last row stops at its end rather than joining the next group.
					s.keydown(role("button", { name: "Reorder Component 3" }), "ArrowDown")
					s.expectNone()
					s.keydown(role("button", { name: "Reorder Component 2" }), "ArrowUp")
					s.expectNone()
				}),
			),
		).resolves.toBeUndefined()
	})
})
