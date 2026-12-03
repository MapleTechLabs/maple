// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// A completing step filter: the field completes the customer's own keys with `=` only, and what it
// asks for (a new clause, Enter with no list open) reaches the owner.
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Layer, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { StepFilterLine } from "./FunnelSteps"
import { WhereFieldEvents, WhereFieldWithoutLookups } from "./WhereField"

const Msg = UiSchema.TaggedEnum({
	Typed: { value: Schema.String },
	Entered: {},
})

const FILTER_ID = "step-filter"

/** An owner that records what the filter asked for. */
const Host = Html.component({
	name: "StepFilterHost",
	props: Schema.Struct({ value: Schema.String, completes: Schema.Boolean }),
	model: Schema.Struct({ asked: Schema.Array(Schema.String) }),
	message: Msg,
}).make({
	init: () => ({ asked: [] }),
	update: {
		Typed: ($, { value }) => $.evolve({ asked: [...$.model.asked, value] }),
		Entered: ($) => $.evolve({ asked: [...$.model.asked, "enter"] }),
	},
	view: (h, model) =>
		h.div.children(
			h.output.children(Arr.join(model.asked, "|")),
			StepFilterLine(h, {
				id: FILTER_ID,
				index: 1,
				value: h.props.value,
				error: undefined,
				onInput: (value) => Msg.Typed({ value }),
				onEnter: Msg.Entered(),
				completes: h.props.completes,
			}),
		),
})

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const asked = HtmlLocator.role("status")

describe("a completing step filter", () => {
	it("draws the plain filter's markup until a list opens", async () => {
		const plain = await componentHtml(Host, { value: "plan ", completes: false }, Layer.empty)
		const completing = await componentHtml(Host, { value: "plan ", completes: true }, Layer.empty)
		expect(completing).toBe(plain)
		expect(completing).toContain('aria-label="Step 2 attribute filter"')
	})

	it("a completed clause and Enter with no list open reach the owner", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Host, { value: "plan ", completes: true })
					s.childEmit(
						WhereFieldWithoutLookups,
						FILTER_ID,
						WhereFieldEvents.RequestedExpression({ expression: "plan = " }),
					)
					s.childEmit(
						WhereFieldWithoutLookups,
						FILTER_ID,
						WhereFieldEvents.PressedEnterWithoutList(),
					)
					s.expect(asked).toHaveText("plan = |enter")
				}),
			),
		).resolves.toBeUndefined())
})
