// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The rule templates picker held to the Foldkit picker's HTML, and what each tile asks for.
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { componentHtml } from "@maple/views/parity/render"
import { Dialog, DialogEvents } from "@maple/views/kit/Dialog"
import { Array as Arr, Effect, Layer, Schema, type Scope, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { ALERT_TEMPLATES } from "../../page/alerts/shared/templates"
import { RULE_TEMPLATES_ID, RuleTemplates } from "./RuleTemplates"

const Msg = UiSchema.TaggedEnum({
	Closed: {},
	Picked: { id: Schema.String },
	StartedBlank: {},
})

/** An opener that records what the picker asked for. */
const Host = Html.component({
	name: "RuleTemplatesHost",
	props: Schema.Struct({ open: Schema.Boolean }),
	model: Schema.Struct({ asked: Schema.Array(Schema.String) }),
	message: Msg,
}).make({
	init: () => ({ asked: [] }),
	update: {
		Closed: ($) => $.evolve({ asked: [...$.model.asked, "closed"] }),
		Picked: ($, { id }) => $.evolve({ asked: [...$.model.asked, id] }),
		StartedBlank: ($) => $.evolve({ asked: [...$.model.asked, "blank"] }),
	},
	view: (h, model) =>
		h.div.children(
			h.output.children(Arr.join(model.asked, ",")),
			RuleTemplates(h, {
				open: h.props.open,
				onClose: Msg.Closed(),
				onPick: (id) => Msg.Picked({ id }),
				onStartBlank: Msg.StartedBlank(),
			}),
		),
})

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

describe("rule templates picker", () => {
	it("draws as the Foldkit picker did", async () => {
		const html = await componentHtml(Host, { open: true }, Layer.empty)
		// The host's own output wraps the picker: drop it to compare the picker alone.
		const picker = Str.replace(/<\/div>$/, "")(Str.replace(/^<div><output><\/output>/, "")(html))
		await expect(picker).toMatchFileSnapshot("__parity__/rule-templates.html")
	})

	it("a tile picks its template, Start blank starts blank", async () => {
		const [first] = ALERT_TEMPLATES
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Host, { open: true })
					s.click(HtmlLocator.role("button", { name: new RegExp(`^${first?.title ?? ""}`) }))
					s.click(HtmlLocator.role("button", { name: /^Start blank/ }))
					s.childEmit(Dialog, RULE_TEMPLATES_ID, DialogEvents.RequestedClose())
					s.expect(HtmlLocator.role("status")).toHaveText(`${first?.id ?? ""},blank,closed`)
				}),
			),
		).resolves.toBeUndefined()
	})
})
