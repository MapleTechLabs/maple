// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { FlowNode } from "./FlowCanvas"
import { EdgeAddButton, EdgeLabel, PortNodeCard } from "./PortNodeCard"

/** Runs a scene; its `expect` steps throw on a failed check, so a resolved run is a passed one. */
const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const Message = UiSchema.TaggedEnum({ Added: { port: Schema.String }, Inserted: {} })

/** A branch card with two outputs, the first still free, and a "+" on an edge, editable or not. */
const Host = Html.component({
	name: "PortNodeHost",
	props: Schema.Struct({ isConnectable: Schema.Boolean }),
	model: Schema.Struct({ last: Schema.String }),
	message: Message,
}).make({
	init: ($) => $.set({ last: "" }),
	update: {
		Added: ($, { port }) => $.evolve({ last: `added ${port}` }),
		Inserted: ($) => $.evolve({ last: "inserted" }),
	},
	view: (h, model) =>
		h.main.children(
			FlowNode(h, { id: "route", type: "flowStep", position: { x: 0, y: 0 }, measured: true }).children(
				...PortNodeCard(h, {
					nodeId: "route",
					tone: "info",
					icon: "BranchForkIcon",
					label: "Branch",
					clause: "On the diagnosis",
					hasInput: true,
					outputs: [
						{ id: "upstream", label: "upstream", onAdd: Message.Added({ port: "upstream" }) },
						{ id: "otherwise", label: "otherwise", isTaken: true },
					],
					isSelected: false,
					isConnectable: h.props.isConnectable,
					problem: { severity: "error", message: "Pick a rule", count: 2 },
				}),
			),
			EdgeAddButton(h, {
				key: "add",
				x: 10,
				y: 20,
				label: "Add a step here",
				onClick: Message.Inserted(),
			}),
			EdgeLabel(h, { key: "count", x: 30, y: 40, text: "12 runs", isTaken: true }),
			h.output.children(model.last),
		),
})

const handle = (id: string) => Locator.attr("data-id", id)

describe("port node card", () => {
	it("an editable card's outputs connect by id, and a free output's + adds after it", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Host, { isConnectable: true })
					s.expect(handle("1-route-upstream-source"))
						.toHaveAttribute("class", /connectable connectionindicator/u)
						.expect(handle("1-route-upstream-source"))
						.toHaveAttribute("data-handleid", "upstream")
						.expect(handle("1-route-null-target"))
						.toHaveAttribute("class", /connectable$/u)
						.expect(Locator.text("Pick a rule (+1 more)"))
						.toExist()
						.click(HtmlLocator.role("button", { name: "Add a step after Branch: upstream" }))
						.expect(Locator.text("added upstream"))
						.toExist()
						.click(HtmlLocator.role("button", { name: "Add a step here" }))
						.expect(Locator.text("inserted"))
						.toExist()
						.expect(Locator.text("12 runs"))
						.toHaveStyle({ transform: "translate(-50%, -50%) translate(30px, 40px)" })
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a read-only card neither connects nor offers a +", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Host, { isConnectable: false })
					s.expect(handle("1-route-upstream-source"))
						.toHaveAttribute("class", /connectableend$/u)
						.expect(HtmlLocator.role("button", { name: /^Add a step after/u }))
						.toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})
})
