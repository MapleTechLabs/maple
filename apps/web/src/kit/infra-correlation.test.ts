// @effect-diagnostics experimentalApiUsage:off
import { Html } from "effect/ui/html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Array as Arr, Effect, Schema, type Scope } from "effect"
import { describe, it } from "vitest"
import { getActiveInfraCorrelations } from "./infra-correlation/correlations"
import { InfraCorrelationEmpty, InfraCorrelationSection } from "./InfraCorrelation"

const POD = {
	"k8s.pod.name": "payment-svc-7f9c-p0",
	"k8s.namespace.name": "shop",
	"k8s.node.name": "ip-10-0-12-84",
}

const correlationsOf = (attributes: Readonly<Record<string, string>>) =>
	getActiveInfraCorrelations({ ...attributes })

/** The panel's frame for a record: its sections, or the empty state. */
const Panel = Html.component({
	name: "InfraCorrelationPanel",
	props: Schema.Struct({ attributes: Schema.Record(Schema.String, Schema.String) }),
	model: Schema.Struct({}),
	message: Schema.Never,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) => {
		const correlations = correlationsOf(h.props.attributes)
		return correlations.length === 0
			? InfraCorrelationEmpty(h)
			: h.div.children(
					Arr.map(correlations, (correlation) => InfraCorrelationSection(h, correlation, h.div)),
				)
	},
})

/** Runs a scene in its own scope; its steps throw on a failed check, so a resolved run is a passed one. */
const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

describe("infra correlation panel", () => {
	it("each group links to its infra page", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(Panel, { attributes: POD })
				const links = HtmlLocator.role("link", { name: "View in Infrastructure" })
				s.expect(Locator.text("Pod"))
					.toExist()
					.expect(Locator.text("Node"))
					.toExist()
					.expect(links)
					.toHaveCount(2)
					.expect(Locator.text("payment-svc-7f9c-p0"))
					.toExist()
			}),
		))

	it("a record with no infra identity explains which attributes link it", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(Panel, { attributes: { "service.name": "checkout" } })
				s.expect(Locator.text("No Kubernetes, container, or host metadata on this record"))
					.toExist()
					.expect(HtmlLocator.role("link", { name: "Read the docs" }))
					.toExist()
			}),
		))
})
